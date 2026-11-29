import Foundation
import CryptoKit

struct CachedHistoryPage: Codable, Equatable, Sendable {
    let items: [TranscriptItem]
    let nextCursor: String?
    let turnTimes: [String: TurnTiming]
    var networkStatuses: [NetworkStatus]? = nil
    init(_ page: HistoryPage) {
        items = page.items; nextCursor = page.nextCursor; turnTimes = page.turnTimes ?? [:]
        networkStatuses = Array((page.networkStatuses ?? page.networkStatus.map { [$0] } ?? []).suffix(3))
    }
    init(items: [TranscriptItem], nextCursor: String? = nil, turnTimes: [String: TurnTiming] = [:]) {
        self.items = items; self.nextCursor = nextCursor; self.turnTimes = turnTimes
    }
}

/// Persist server pages individually. Startup only decodes the latest page;
/// older pages are read on demand. No full-history JSON or UI-thread disk work.
actor HistoryDiskCache {
    static let shared = HistoryDiskCache()
    let root: URL
    private var generation = 0
    private var hashes: [String: Data] = [:]
    private var sizes: [String: Int64]?
    init(root: URL = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("History-v1")) { self.root = root }
    private func url(scope: String, cursor: String?) -> URL {
        root.appendingPathComponent(DocumentCache.digest(scope)).appendingPathComponent(cursor.map { DocumentCache.digest($0) } ?? "latest").appendingPathExtension("json")
    }
    func epoch() -> Int { generation }
    func read(scope: String, cursor: String? = nil) -> CachedHistoryPage? {
        let file = url(scope: scope, cursor: cursor)
        guard let data = try? Data(contentsOf: file), let page = try? JSONDecoder().decode(CachedHistoryPage.self, from: data) else { return nil }
        hashes[file.path] = Data(SHA256.hash(data: data))
        return page
    }
    func write(_ page: CachedHistoryPage, scope: String, cursor: String? = nil, epoch: Int) {
        guard epoch == generation else { return }
        let file = url(scope: scope, cursor: cursor)
        do {
            let encoder = JSONEncoder(); encoder.outputFormatting = .sortedKeys
            let data = try encoder.encode(page), hash = Data(SHA256.hash(data: data))
            // Keep unchanged pages untouched, including after explicit clearing
            // while the same content remains on screen.
            guard hashes[file.path] != hash else { return }
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            let available = try root.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage ?? Int64.max
            guard available > Int64(data.count) + 32 * 1024 * 1024 else { return }
            let old = Int64((try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
            try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            hashes[file.path] = hash
            if sizes != nil { sizes?[file.deletingLastPathComponent().lastPathComponent, default: 0] += Int64(data.count) - old }
        } catch { /* A cache failure must not prevent online reading. */ }
    }
    func usage(scope: String? = nil) -> Int64 {
        if sizes == nil {
            sizes = [:]
            for folder in (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? [] {
                sizes?[folder.lastPathComponent] = ((try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.fileSizeKey])) ?? []).reduce(0) {
                    $0 + Int64((try? $1.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
                }
            }
        }
        if let scope { return sizes?[DocumentCache.digest(scope)] ?? 0 }
        return sizes!.values.reduce(0, +)
    }
    func clear(scope: String?) throws {
        generation += 1
        let folder = scope.map { root.appendingPathComponent(DocumentCache.digest($0)) } ?? root
        if FileManager.default.fileExists(atPath: folder.path) { try FileManager.default.removeItem(at: folder) }
        if let scope { sizes?[DocumentCache.digest(scope)] = nil } else { sizes = [:] }
    }
}
