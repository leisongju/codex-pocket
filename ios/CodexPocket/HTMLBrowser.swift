import Foundation
import Network
import UIKit

/// Hands a downloaded HTML document to the default browser. Only the selected
/// file is served, on loopback, under a fresh unguessable URL for each opening.
@MainActor
final class HTMLBrowser {
    static let shared = HTMLBrowser()
    private var current: HTMLFileTransfer?
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid

    func open(_ file: URL, visualization: Bool = false) async throws {
        finish()
        let transfer = try HTMLFileTransfer(file: file, visualization: visualization)
        current = transfer
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Open HTML in browser") { [weak self] in
            self?.finish()
        }
        do {
            let url = try await transfer.start { [weak self, weak transfer] in
                Task { @MainActor in
                    if let transfer, self?.current === transfer { self?.finish() }
                }
            }
            guard current === transfer else { throw CancellationError() }
            guard await UIApplication.shared.open(url) else { throw PocketError("无法打开默认浏览器") }
        } catch {
            if current === transfer { finish() }
            throw error
        }
    }

    private func finish() {
        current?.cancel()
        current = nil
        if backgroundTask != .invalid {
            UIApplication.shared.endBackgroundTask(backgroundTask)
            backgroundTask = .invalid
        }
    }
}

private final class HTMLFileTransfer: @unchecked Sendable {
    private let preamble: Data
    private let file: URL
    private let listener: NWListener
    private let directory = "/\(UUID().uuidString)/"
    private let queue = DispatchQueue(label: "dev.codexpocket.html-transfer", qos: .userInitiated)
    private var connections: [ObjectIdentifier: NWConnection] = [:]
    private var ready: CheckedContinuation<URL, Error>?
    private var finished: (() -> Void)?
    private var scoped = false
    private var stopped = false

    init(file: URL, visualization: Bool) throws {
        // The desktop viewer supplies the document shell for UTF-8 HTML fragments.
        // Supply it only for those fragments and keep streaming the original file.
        preamble = visualization ? Data(VisualizationSnapshot.header.utf8) : Data()
        self.file = file
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    func start(finished: @escaping () -> Void) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            queue.async { [self] in
                guard !self.stopped else { continuation.resume(throwing: CancellationError()); return }
                self.ready = continuation
                self.finished = finished
                self.scoped = self.file.startAccessingSecurityScopedResource()
                guard FileManager.default.isReadableFile(atPath: self.file.path) else {
                    self.stop(PocketError("无法读取此 HTML 文件")); return
                }
                self.listener.stateUpdateHandler = { [weak self] state in
                    guard let self else { return }
                    switch state {
                    case .ready:
                        if let port = self.listener.port,
                           let url = URL(string: "http://127.0.0.1:\(port.rawValue)\(self.directory)open") {
                            self.ready?.resume(returning: url)
                            self.ready = nil
                        }
                    case .failed(let error): self.stop(error)
                    default: break
                    }
                }
                self.listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
                self.listener.start(queue: self.queue)
                self.queue.asyncAfter(deadline: .now() + 90) { [weak self] in self?.stop(URLError(.timedOut)) }
            }
        }
    }

    func cancel() { queue.async { self.stop(CancellationError()) } }

    private func stop(_ error: Error) {
        guard !stopped else { return }
        stopped = true
        ready?.resume(throwing: error)
        ready = nil
        listener.cancel()
        for connection in connections.values { connection.cancel() }
        connections.removeAll()
        if scoped { file.stopAccessingSecurityScopedResource() }
        finished?()
        finished = nil
    }

    private func accept(_ connection: NWConnection) {
        guard !stopped, connections.count < 8 else { connection.cancel(); return }
        connections[ObjectIdentifier(connection)] = connection
        connection.start(queue: queue)
        receive(connection, header: Data())
    }

    private func close(_ connection: NWConnection) {
        connections.removeValue(forKey: ObjectIdentifier(connection))
        connection.cancel()
    }

    private func receive(_ connection: NWConnection, header: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192 - header.count) { data, _, eof, error in
            guard error == nil, let data, !data.isEmpty else { self.close(connection); return }
            let bytes = header + data
            if let end = bytes.range(of: Data("\r\n\r\n".utf8)) {
                let headers = String(decoding: bytes[..<end.lowerBound], as: UTF8.self)
                let request = headers.components(separatedBy: "\r\n")[0].split(separator: " ")
                guard request.count == 3, request[0] == "GET" || request[0] == "HEAD" else {
                    self.reply("404 Not Found", to: connection); return
                }
                let head = request[0] == "HEAD"
                switch String(request[1]) {
                case self.directory + "open":
                    self.send(Self.bootstrap, type: "text/html; charset=utf-8", to: connection, headOnly: head)
                case self.directory + "reader":
                    let title = self.file.lastPathComponent.replacingOccurrences(of: "&", with: "&amp;")
                        .replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
                    self.send(Self.reader.replacingOccurrences(of: "<title>HTML 报告</title>", with: "<title>\(title)</title>"), type: "text/html; charset=utf-8", to: connection, headOnly: head)
                case self.directory + "worker.js":
                    self.send(Self.worker, type: "text/javascript", to: connection, headOnly: head)
                case self.directory + "saved":
                    self.reply("204 No Content", to: connection, finish: true)
                case self.directory + "report.html":
                    self.sendFile(to: connection, headOnly: head)
                default: self.reply("404 Not Found", to: connection)
                }
            } else if bytes.count < 8192 && !eof {
                self.receive(connection, header: bytes)
            } else { self.close(connection) }
        }
    }

    // Install the browser-owned copy before leaving the bootstrap page. Each
    // registration controls only the unguessable directory of this document.
    private static let bootstrap = """
        <!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>打开文件</title><body style="font:1rem system-ui"><p>正在准备离线阅读…</p>
        <script>
        (async () => {
          try {
            const reg = await navigator.serviceWorker.register('./worker.js');
            const w = reg.installing || reg.waiting || reg.active;
            if (!w) throw Error();
            await new Promise((ok, fail) => {
              const status = () => {
                if (w.state === 'activated') ok();
                if (w.state === 'redundant') fail();
              };
              w.addEventListener('statechange', status); status();
            });
            await navigator.serviceWorker.ready;
            // Once active the registration handles navigations within its scope,
            // including a fresh tab after the app has been suspended or killed.
            fetch('./saved').catch(() => {});
            location.replace('./report.html');
          } catch {
            document.querySelector('p').textContent = '浏览器未能保存离线副本。';
            const a = document.createElement('a'); a.href = './report.html';
            a.textContent = '继续在线阅读'; document.body.append(a);
          }
        })();
        </script>
        """
    // Keep the durable tab on the worker's origin. The actual report runs in
    // an opaque sandbox, without access to other documents in browser storage.
    private static let reader = """
        <!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <meta name="referrer" content="no-referrer"><title>HTML 报告</title>
        <style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}</style>
        <iframe title="HTML 报告" sandbox="allow-scripts allow-forms allow-popups allow-downloads allow-modals"></iframe>
        <script>
        (async () => {
          const scope = new URL('./', location.href).href;
          const copy = await (await caches.open('pocket:' + scope)).match(scope + 'report.html');
          if (!copy) throw Error();
          document.querySelector('iframe').src = URL.createObjectURL(await copy.blob());
        })().catch(() => { document.body.textContent = '浏览器已清理此副本，请从聊天中重新打开。'; });
        </script>
        """
    private static let worker = """
        const url = new URL('report.html', self.registration.scope).href;
        const name = 'pocket:' + self.registration.scope;
        self.addEventListener('install', event => event.waitUntil((async () => {
          const cache = await caches.open(name);
          await cache.addAll([url, self.registration.scope + 'reader'].map(path => new Request(path, {cache:'no-store'})));
          await self.skipWaiting();
        })()));
        self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
        self.addEventListener('fetch', event => {
          const target = new URL(event.request.url); target.hash = '';
          if (event.request.method !== 'GET' || target.href !== url) return;
          event.respondWith((async () => {
            const reader = await (await caches.open(name)).match(self.registration.scope + 'reader');
            return reader ? new Response(reader.body, {headers: reader.headers}) : fetch(event.request);
          })());
        });
        """

    private func send(_ body: String, type: String, to connection: NWConnection, headOnly: Bool) {
        let bytes = Data(body.utf8)
        let header = "HTTP/1.1 200 OK\r\nContent-Type: \(type)\r\nContent-Length: \(bytes.count)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
        connection.send(content: Data(header.utf8) + (headOnly ? Data() : bytes),
                        completion: .contentProcessed { _ in self.close(connection) })
    }

    private func reply(_ status: String, to connection: NWConnection, finish: Bool = false) {
        connection.send(content: Data("HTTP/1.1 \(status)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8),
                        completion: .contentProcessed { _ in
                            self.close(connection)
                            if finish { self.stop(CancellationError()) }
                        })
    }

    private func sendFile(to connection: NWConnection, headOnly: Bool) {
        do {
            let input = try FileHandle(forReadingFrom: file)
            let size = try input.seekToEnd()
            try input.seek(toOffset: 0)
            let headers = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-downloads allow-modals\r\nContent-Length: \(size + UInt64(preamble.count))\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n"
            connection.send(content: Data(headers.utf8) + (headOnly ? Data() : preamble), completion: .contentProcessed { error in
                if headOnly || error != nil { self.close(connection); return }
                self.sendChunk(input, to: connection)
            })
        } catch { reply("404 Not Found", to: connection) }
    }

    private func sendChunk(_ input: FileHandle, to connection: NWConnection) {
        do {
            guard !stopped else { return }
            guard let chunk = try input.read(upToCount: 128 * 1024), !chunk.isEmpty else {
                // Wait for the TCP send to finish before ending background time.
                connection.send(content: nil, contentContext: .finalMessage, isComplete: true,
                                completion: .contentProcessed { _ in self.close(connection) })
                return
            }
            connection.send(content: chunk, completion: .contentProcessed { error in
                if error != nil { self.close(connection) } else { self.sendChunk(input, to: connection) }
            })
        } catch { close(connection) }
    }
}
