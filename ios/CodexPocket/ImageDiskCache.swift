import Foundation
import CryptoKit
import ImageIO

// File I/O and validation run on this actor, never on the UI actor. Cache data
// lives in Caches (not backups), is scoped to a server, and has a bounded size.
actor ImageDiskCache {
    static let shared = ImageDiskCache()
    struct Entry: Sendable {
        let data: Data
        let fresh: Bool
    }
    private let directory: URL
    private let byteLimit: Int
    private var knownBytes: Int?
    init(directory: URL = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("ConversationImages-v1", isDirectory: true), byteLimit: Int = .max) {
        self.directory = directory
        self.byteLimit = byteLimit
    }
    private func url(_ key: String) -> URL {
        let digest = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent(digest)
    }
    // An already decoded, valid image only needs a timestamp check. Do not read
    // and validate its entire file again whenever a row scrolls into view.
    func isFresh(_ key: String, now: Date = Date()) -> Bool {
        guard let date = try? url(key).resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate else { return false }
        return now.timeIntervalSince(date) < 300
    }
    func read(_ key: String, now: Date = Date()) -> Entry? {
        let file = url(key)
        guard let values = try? file.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey]),
              let date = values.contentModificationDate, (values.fileSize ?? 0) <= 8_000_000,
              now.timeIntervalSince(date) < 7 * 86400,
              let data = try? Data(contentsOf: file), Self.valid(data) else {
            try? FileManager.default.removeItem(at: file)
            forgetOwner(file)
            knownBytes = nil
            return nil
        }
        return Entry(data: data, fresh: now.timeIntervalSince(date) < 300)
    }
    private static func valid(_ data: Data) -> Bool {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return false }
        return CGImageSourceGetCount(source) > 0
    }
    func write(_ data: Data, key: String, scope: String? = nil) {
        guard data.count <= min(8_000_000, byteLimit), Self.valid(data) else { return }
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            // Inventory once, then account for replacements. Scanning and sorting
            // every cached file after every image makes a gallery quadratic.
            if byteLimit != .max, knownBytes == nil { trim() }
            let file = url(key)
            let previousSize = (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
            let available = try directory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage ?? Int64.max
            guard available > Int64(max(0, data.count - previousSize)) + 32 * 1024 * 1024 else { return }
            try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            if let scope { register(key: key, scope: scope) }
            knownBytes = max(0, (knownBytes ?? 0) - previousSize) + data.count
            if (knownBytes ?? 0) > byteLimit { trim() }
        } catch { /* Caching is optional; a full disk must not prevent viewing. */ }
    }
    private func forgetOwner(_ file: URL) {
        try? FileManager.default.removeItem(at: directory.appendingPathComponent("owners").appendingPathComponent(file.lastPathComponent))
        registered.remove(file.lastPathComponent)
    }
    private var registered = Set<String>()
    func register(_ entries: [(key: String, scope: String)]) {
        for entry in entries { register(key: entry.key, scope: entry.scope) }
    }
    func register(key: String, scope: String) {
        let file = url(key)
        guard !registered.contains(file.lastPathComponent), FileManager.default.fileExists(atPath: file.path) else { return }
        let owners = directory.appendingPathComponent("owners")
        do {
            try FileManager.default.createDirectory(at: owners, withIntermediateDirectories: true)
            try Data(DocumentCache.digest(scope).utf8).write(to: owners.appendingPathComponent(file.lastPathComponent), options: .atomic)
            registered.insert(file.lastPathComponent)
        } catch { }
    }
    struct Usage: Sendable {
        var total: Int64 = 0
        var current: Int64 = 0
        var unassigned: Int64 = 0
    }
    func usageSnapshot(scope: String?) -> Usage {
        var result = Usage()
        let wanted = scope.map(DocumentCache.digest)
        for file in matchingFiles(scope: nil) {
            let bytes = Int64((try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
            let ownerURL = directory.appendingPathComponent("owners").appendingPathComponent(file.lastPathComponent)
            let owner = try? String(contentsOf: ownerURL, encoding: .utf8)
            result.total += bytes
            if owner == nil { result.unassigned += bytes }
            if let wanted, owner == wanted { result.current += bytes }
        }
        return result
    }
    func usage(scope: String? = nil) -> Int64 {
        matchingFiles(scope: scope).reduce(0) { $0 + Int64((try? $1.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) }
    }
    private func matchingFiles(scope: String?) -> [URL] {
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.isRegularFileKey])) ?? []
        return files.filter { file in
            guard (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { return false }
            guard let scope else { return true }
            let owner = directory.appendingPathComponent("owners").appendingPathComponent(file.lastPathComponent)
            return (try? String(contentsOf: owner, encoding: .utf8)) == DocumentCache.digest(scope)
        }
    }
    func clear(scope: String?) throws {
        if scope == nil {
            if FileManager.default.fileExists(atPath: directory.path) { try FileManager.default.removeItem(at: directory) }
        } else {
            for file in matchingFiles(scope: scope) {
                try FileManager.default.removeItem(at: file)
                try? FileManager.default.removeItem(at: directory.appendingPathComponent("owners").appendingPathComponent(file.lastPathComponent))
            }
        }
        registered.removeAll(); knownBytes = nil
    }
    private func trim() {
        let keys: Set<URLResourceKey> = [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
        let files = (try? FileManager.default.contentsOfDirectory(at: directory,
            includingPropertiesForKeys: Array(keys))) ?? []
        let entries = files.compactMap { file -> (URL, Int, Date)? in
            guard let values = try? file.resourceValues(forKeys: keys), values.isRegularFile == true else { return nil }
            return (file, values.fileSize ?? 0, values.contentModificationDate ?? .distantPast)
        }
        var total = entries.reduce(0) { $0 + $1.1 }
        if total > byteLimit {
            for (file, size, _) in entries.sorted(by: { $0.2 < $1.2 }) where total > byteLimit {
                do {
                    try FileManager.default.removeItem(at: file)
                    forgetOwner(file)
                    total -= size
                } catch { /* Keep failed deletions in the byte accounting. */ }
            }
        }
        knownBytes = total
    }
}
