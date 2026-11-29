import Foundation

@MainActor
final class DocumentService {
    let visualizations = VisualizationMemoryCache()
    private let slots = ImageTransferSlots(limit: 2)
    private var active = Set<String>()
    private var pins = [String: Int]()
    private var generation = 0
    private func key(_ scope: String, _ source: String) -> String { DocumentCache.digest(scope) + "/" + DocumentCache.digest(source) }
    func pin(scope: String, source: String) { pins[key(scope, source), default: 0] += 1 }
    func unpin(scope: String, source: String) {
        let id = key(scope, source)
        if let value = pins[id], value > 1 { pins[id] = value - 1 } else { pins[id] = nil }
    }
    func clear(scope: String?) async throws {
        generation += 1 // In-flight chunks cannot repopulate a cleared cache.
        try await DocumentCache.shared.clear(scope: scope)
        visualizations.invalidate(scope: scope)
    }
    func fetch(_ document: RemoteDocument, app: AppModel, scope: String, refresh: Bool = false,
               imageOnly: Bool = false, maxBytes: Int64 = .max, progress: @escaping (Int64, Int64) -> Void = { _, _ in }) async throws -> CachedDocument {
        let epoch = generation
        let id = key(scope, document.source)
        while active.contains(id) { try await Task.sleep(for: .milliseconds(100)) }
        try Task.checkCancellation()
        guard epoch == generation else { throw CancellationError() }
        active.insert(id)
        var acquired = false
        defer {
            Task { @MainActor in
                await DocumentCache.shared.releaseReservation(scope: scope, source: document.source)
                active.remove(id)
                if acquired { slots.release() }
            }
        }
        if !refresh, let cached = await DocumentCache.shared.cached(scope: scope, source: document.source) {
            guard cached.info.size <= maxBytes else { throw PocketError("请打开完整图表") }
            return cached
        }
        await slots.acquire(); acquired = true
        try Task.checkCancellation()
        guard epoch == generation else { throw CancellationError() }
        if document.isWeb {
            guard let url = URL(string: document.source), url.scheme == "https" else { throw PocketError("文件下载仅支持 HTTPS 链接") }
            let transfer = WebDocumentDownload(limit: maxBytes) { received, total in
                Task { @MainActor in progress(received, total) }
            }
            let downloaded = try await transfer.download(url)
            defer { try? FileManager.default.removeItem(at: downloaded.0) }
            try Task.checkCancellation()
            guard epoch == generation else { throw CancellationError() }
            try await DocumentCache.shared.reserve(scope: scope, source: document.source, bytes: downloaded.1, protected: Set(pins.keys).union(active), alreadyDownloaded: true)
            let file = try await DocumentCache.shared.importWeb(downloaded.0, scope: scope, source: document.source,
                info: DocumentInfo(size: downloaded.1, version: UUID().uuidString, name: document.name, mime: downloaded.2))
            if refresh { visualizations.invalidate(scope: scope, source: document.source) }
            return file
        }
        let info = try await app.request(["op": "file_stat", "path": document.path], as: DocumentInfo.self)
        guard info.size <= maxBytes else { throw PocketError("请打开完整图表") }
        if refresh, let cached = await DocumentCache.shared.cached(scope: scope, source: document.source), cached.info.version == info.version {
            return cached
        }
        try Task.checkCancellation()
        guard epoch == generation else { throw CancellationError() }
        var offset = try await DocumentCache.shared.prepare(scope: scope, source: document.source, info: info)
        try Task.checkCancellation()
        guard epoch == generation else { throw CancellationError() }
        try await DocumentCache.shared.reserve(scope: scope, source: document.source, bytes: info.size, protected: Set(pins.keys).union(active))
        progress(offset, info.size)
        while offset < info.size {
            try Task.checkCancellation()
            guard epoch == generation else { throw CancellationError() }
            let chunk = try await app.request(["op": "file_chunk", "path": document.path,
                "version": info.version, "offset": String(offset)], as: DocumentChunk.self)
            try Task.checkCancellation()
            guard epoch == generation else { throw CancellationError() }
            offset = try await DocumentCache.shared.append(scope: scope, source: document.source, chunk: chunk, info: info)
            progress(offset, info.size)
        }
        try Task.checkCancellation()
        guard epoch == generation else { throw CancellationError() }
        let file = try await DocumentCache.shared.complete(scope: scope, source: document.source, info: info)
        if refresh { visualizations.invalidate(scope: scope, source: document.source) }
        return file
    }
}

/// URLSession writes HTTP responses directly to disk, including unknown-length
/// responses. Cancellation never closes the SSH connection used by chat.
final class WebDocumentDownload: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var session: URLSession?
    private var task: URLSessionDownloadTask?
    private var cancelled = false
    private var continuation: CheckedContinuation<(URL, Int64, String), Error>?
    private var result: Result<(URL, Int64, String), Error>?
    private var lastProgress = Date.distantPast
    private var lastSpaceCheck = Date.distantPast
    let limit: Int64
    let progress: @Sendable (Int64, Int64) -> Void
    init(limit: Int64, progress: @escaping @Sendable (Int64, Int64) -> Void) { self.limit = limit; self.progress = progress }
    func download(_ url: URL) async throws -> (URL, Int64, String) {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                lock.lock(); defer { lock.unlock() }
                if cancelled { continuation.resume(throwing: CancellationError()); return }
                self.continuation = continuation
                let configuration = URLSessionConfiguration.ephemeral
                configuration.timeoutIntervalForRequest = 30
                configuration.timeoutIntervalForResource = 3600
                let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
                self.session = session
                let task = session.downloadTask(with: url); self.task = task; task.resume()
            }
        } onCancel: {
            self.lock.lock(); self.cancelled = true; self.task?.cancel(); self.lock.unlock()
        }
    }
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        if Date().timeIntervalSince(lastSpaceCheck) >= 1 {
            lastSpaceCheck = Date()
            let available = (try? FileManager.default.temporaryDirectory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage) ?? Int64.max
            let remaining = max(0, totalBytesExpectedToWrite - totalBytesWritten)
            if available < 32 * 1024 * 1024 || remaining > available - 32 * 1024 * 1024 {
                result = .failure(PocketError("手机存储空间不足，请先清理缓存")); downloadTask.cancel(); return
            }
        }
        if totalBytesWritten > limit || totalBytesExpectedToWrite > limit {
            result = .failure(PocketError("文件超过下载大小限制")); downloadTask.cancel(); return
        }
        if Date().timeIntervalSince(lastProgress) >= 0.1 || totalBytesWritten == totalBytesExpectedToWrite {
            lastProgress = Date(); progress(totalBytesWritten, totalBytesExpectedToWrite)
        }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(request.url?.scheme == "https" ? request : nil)
    }
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        do {
            guard let response = downloadTask.response as? HTTPURLResponse, (200...299).contains(response.statusCode) else { throw PocketError("文件服务器返回错误") }
            let size = Int64(try location.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0)
            guard size <= limit else { throw PocketError("文件超过下载大小限制") }
            let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.moveItem(at: location, to: temp)
            result = .success((temp, size, response.mimeType ?? "application/octet-stream"))
        } catch { result = .failure(error) }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let continuation = self.continuation; self.continuation = nil
        let wasCancelled = cancelled
        lock.unlock()
        if wasCancelled {
            if case .success(let value) = result { try? FileManager.default.removeItem(at: value.0) }
            continuation?.resume(throwing: CancellationError())
        } else { continuation?.resume(with: result ?? .failure(error ?? PocketError("下载未完成"))) }
        session.finishTasksAndInvalidate()
        self.session = nil
    }
}
