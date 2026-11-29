import Foundation
import Citadel
import Crypto
import NIOSSH
import NIOCore

@MainActor
final class SSHBridge {
    private var client: SSHClient?
    private var path = ""
    private var reconnectSettings: SSHClientSettings?
    private var recovery: Task<SSHClient, Error>?
    private var generation = UUID()
    private var adapterUpdate: Task<Void, Never>?
    var adapterUpdateNotice: ((String?) -> Void)?
    var adapterUpdateActivity: ((Bool) -> Void)?
    private let imageSlots = ImageTransferSlots(limit: 2)
    static func canRetryRead(_ operation: String?) -> Bool {
        ["image_file", "file_stat", "file_chunk", "queue_list", "reset_cards", "image", "usage", "status", "models", "threads", "thread_activity", "history", "history_v2", "goal_get", "panes", "screen"].contains(operation ?? "")
    }
    private func recover() async throws -> SSHClient {
        if let recovery { return try await recovery.value }
        guard let settings = reconnectSettings else { throw PocketError("SSH 已断开，请重新连接。") }
        let version = generation
        let old = client
        let task = Task { try await SSHClient.connect(to: settings) }
        recovery = task
        do {
            let replacement = try await task.value
            guard version == generation else {
                try? await replacement.close()
                throw CancellationError()
            }
            client = replacement
            recovery = nil
            try? await old?.close()
            return replacement
        } catch {
            if version == generation { recovery = nil }
            throw error
        }
    }
    nonisolated static func quote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
    func connect(_ profile: ServerProfile, password: String) async throws {
        adapterUpdate?.cancel(); adapterUpdate = nil
        adapterUpdateNotice?(nil)
        generation = UUID()
        let version = generation
        recovery?.cancel(); recovery = nil
        reconnectSettings = nil
        let old = client; client = nil
        try? await old?.close()
        guard version == generation, !Task.isCancelled else { throw CancellationError() }
        guard !profile.host.isEmpty, !profile.username.isEmpty,
              let port = Int(profile.port), (1...65535).contains(port) else {
            throw PocketError("请填写服务器地址、用户名和有效端口。")
        }
        let publicKey: NIOSSHPublicKey
        do {
            publicKey = try NIOSSHPublicKey(openSSHPublicKey: profile.hostPublicKey.trimmingCharacters(in: .whitespacesAndNewlines))
        } catch {
            throw PocketError("服务器主机公钥格式无效，请粘贴完整的公钥行。\(String(describing: error))")
        }
        let key = try Secrets.deviceKey()
        let username = profile.username
        let keyAuth = profile.auth == "key"
        var settings = SSHClientSettings(
            host: profile.host, port: port,
            authenticationMethod: {
                if keyAuth { return .ed25519(username: username, privateKey: key) }
                return .passwordBased(username: username, password: password)
            },
            hostKeyValidator: .trustedKeys([publicKey])
        )
        settings.connectTimeout = .seconds(15)
        do {
            let connected = try await SSHClient.connect(to: settings)
            guard version == generation, !Task.isCancelled else {
                try? await connected.close()
                throw CancellationError()
            }
            client = connected
        } catch is CancellationError { throw CancellationError() }
        catch { throw PocketError("SSH 连接失败：\(String(describing: error))") }
        reconnectSettings = settings
        path = profile.bridgePath
    }
    func ensureServerInstalled() async throws {
        let pending = try await prepareServer()
        if pending { scheduleAdapterUpdate() }
    }
    private func prepareServer() async throws -> Bool {
        guard let client else { throw PocketError("SSH 未连接") }
        let version = generation
        adapterUpdateActivity?(true)
        defer { if version == generation { adapterUpdateActivity?(false) } }
        let bridgePath = path
        for install in [false, true] {
            try Task.checkCancellation()
            let command = try await Task.detached(priority: .utility) { try ServerBootstrap.command(path: bridgePath, install: install) }.value
            let response: ByteBuffer
            do { response = try await client.executeCommand(command, maxResponseSize: 16 * 1024) }
            catch { throw PocketError("服务器准备失败，请确认服务器已安装 Python 3.9+ 和 Codex CLI：" + error.localizedDescription) }
            guard version == generation else { throw CancellationError() }
            let result = try await Self.decodeResponse(Data(response.readableBytesView), as: ServerBootstrap.Result.self)
            adapterUpdateNotice?(result.note)
            if result.state == "installed" || result.state == "external" { return false }
            if result.shouldRetry { return true }
            guard !install && ["missing", "update"].contains(result.state) else { throw PocketError("服务器安装结果无法确认，请重新连接") }
        }
        return false
    }
    private func scheduleAdapterUpdate() {
        guard adapterUpdate == nil else { return }
        let version = generation
        adapterUpdate = Task { [weak self] in
            // Only a staged/failed update retries. Normal chatting adds no poll.
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                guard let self, self.generation == version else { return }
                do {
                    if try await !self.prepareServer() { self.adapterUpdate = nil; return }
                } catch {
                    guard self.generation == version, !Task.isCancelled else { return }
                    self.adapterUpdateNotice?("适配层更新暂未完成，正在使用原版，稍后自动重试")
                }
            }
        }
    }
    func disconnect() async {
        adapterUpdateActivity?(false)
        adapterUpdate?.cancel(); adapterUpdate = nil
        adapterUpdateNotice?(nil)
        generation = UUID()
        recovery?.cancel(); recovery = nil
        reconnectSettings = nil
        let old = client
        client = nil
        try? await old?.close()
    }
    func request<T: Decodable>(_ fields: [String: String], as: T.Type) async throws -> T {
        let imageRead = fields["op"] == "image"
        let version = generation
        if imageRead { await imageSlots.acquire() }
        defer { if imageRead { imageSlots.release() } }
        try Task.checkCancellation()
        guard version == generation else { throw CancellationError() }
        let retryRead = Self.canRetryRead(fields["op"])
        let connection: SSHClient
        if let client, client.isConnected { connection = client }
        // Reconnecting before any command was sent is safe for writes too.
        // After execution starts, mutations still must never be auto-replayed.
        else { connection = try await recover() }
        var request = fields
        request["protocolVersion"] = "1"
        let payload = try JSONEncoder().encode(request).base64EncodedString()
        let remotePath: String
        if path.hasPrefix("~/") {
            remotePath = "\"$HOME\"/" + Self.quote(String(path.dropFirst(2)))
        } else {
            guard path.hasPrefix("/") else { throw PocketError("桥接脚本路径必须以 ~/ 或 / 开头。") }
            remotePath = Self.quote(path)
        }
        let command = "python3 \(remotePath) \(Self.quote(payload))"
        let buffer: ByteBuffer
        if imageRead {
            buffer = try await readImage(command: "bash -lc \(Self.quote(command))", version: version)
        } else {
        do {
            buffer = try await connection.executeCommand("bash -lc \(Self.quote(command))", maxResponseSize: 16 * 1024 * 1024)
        } catch CitadelError.channelCreationFailed {
            guard retryRead else {
                throw PocketError("SSH 请求通道暂不可用。请等待聊天记录恢复后确认结果，避免重复发送。")
            }
            // A busy SSH server can reject a channel on a healthy connection.
            // Replacing that connection would interrupt a concurrent submission.
            try await Task.sleep(for: .milliseconds(300))
            guard version == generation else { throw CancellationError() }
            let replacement: SSHClient
            if let client, client.isConnected { replacement = client }
            else { replacement = try await recover() }
            buffer = try await replacement.executeCommand("bash -lc \(Self.quote(command))", maxResponseSize: 16 * 1024 * 1024)
        } catch CitadelError.channelFailure {
            throw PocketError("服务器暂时无法打开请求通道，请稍后重试。若刚发送了消息，请先查看聊天记录，避免重复发送。")
        }
        }
        return try await Self.decodeResponse(Data(buffer.readableBytesView), as: T.self)
    }

    static func transientImageError(_ error: Error) -> Bool {
        if let error = error as? NIOSSHError {
            return [.channelSetupRejected, .creatingChannelAfterClosure, .tcpShutdown].contains(error.type)
        }
        if let error = error as? CitadelError {
            switch error { case .channelCreationFailed, .channelFailure: return true; default: return false }
        }
        if let error = error as? ChannelError {
            switch error { case .ioOnClosedChannel, .eof: return true; default: return false }
        }
        return false
    }

    private func readImage(command: String, version: UUID) async throws -> ByteBuffer {
        for attempt in 0..<3 {
            try Task.checkCancellation()
            guard version == generation else { throw CancellationError() }
            let connection: SSHClient
            if let client, client.isConnected { connection = client }
            else { connection = try await recover() }
            do {
                return try await connection.executeCommand(command, maxResponseSize: 16 * 1024 * 1024)
            } catch {
                guard Self.transientImageError(error) else { throw error }
                guard attempt < 2 else { throw PocketError("图片传输连接暂时中断，请重试") }
                // A rejected channel may mean MaxSessions, not a broken SSH
                // connection. Do not tear down concurrent history/send requests.
                try await Task.sleep(for: .milliseconds(300 * (attempt + 1)))
                guard version == generation else { throw CancellationError() }
                if let sshError = error as? NIOSSHError,
                   [.creatingChannelAfterClosure, .tcpShutdown].contains(sshError.type),
                   client === connection {
                    _ = try await recover()
                }
            }
        }
        throw PocketError("图片传输暂时失败，请重试")
    }

    // Large history responses must not decode on the UI actor. Keep the SSH
    // connection state isolated above; only immutable response bytes leave it.
    nonisolated static func decodeResponse<T: Decodable>(_ data: Data, as: T.Type) async throws -> T {
        try Task.checkCancellation()
        // Ignore login banners emitted before the single JSON response.
        let output = String(decoding: data, as: UTF8.self)
        guard let line = output.split(separator: "\n").last else { throw PocketError("服务器没有返回数据。") }
        do {
            let envelope = try JSONDecoder().decode(BridgeEnvelope<T>.self, from: Data(line.utf8))
            try Task.checkCancellation()
            return envelope.data
        } catch is DecodingError {
            throw ProtocolCompatibilityError(message: "服务器返回格式无法识别，请更新 App 或服务器适配程序后重试")
        }
    }
}

@MainActor
final class ImageTransferSlots {
    private let limit: Int
    private var active = 0
    private var waiting: [CheckedContinuation<Void, Never>] = []
    init(limit: Int) { precondition(limit > 0); self.limit = limit }
    func acquire() async {
        if active < limit { active += 1; return }
        await withCheckedContinuation { waiting.append($0) }
    }
    func release() {
        if waiting.isEmpty { active -= 1 }
        else { waiting.removeFirst().resume() }
    }
}
