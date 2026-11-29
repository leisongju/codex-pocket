import Foundation
import UIKit
import CryptoKit

struct RemoteDocument: Identifiable, Hashable {
    let source: String
    var isVisualization = false
    var id: String { source }
    var name: String { URL(string: source)?.lastPathComponent.removingPercentEncoding ?? "文件" }
    var isWeb: Bool { source.hasPrefix("https://") || source.hasPrefix("http://") }
    var path: String { URL(string: source)?.path ?? source }
    var isMarkdown: Bool { ["md", "markdown", "mdown"].contains((name as NSString).pathExtension.lowercased()) }
    static func resolve(_ raw: String, relativeTo base: String) -> RemoteDocument? {
        guard !raw.isEmpty, !raw.hasPrefix("#") else { return nil }
        let value = raw.hasPrefix("sandbox:") ? String(raw.dropFirst(8)) : raw
        guard let encoded = value.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed.union(CharacterSet(charactersIn: "%#"))),
              let url = URL(string: encoded, relativeTo: URL(string: base))?.absoluteURL,
              ["file", "https", "http"].contains(url.scheme?.lowercased() ?? ""),
              url.user == nil, url.password == nil else { return nil }
        var components = URLComponents(url: url.standardized, resolvingAgainstBaseURL: true)!
        components.fragment = nil
        if url.isFileURL {
            components.query = nil
            // Codex source citations may carry :line or :line:column.
            components.path = components.path.replacingOccurrences(of: #":\d+(?::\d+)?$"#, with: "", options: .regularExpression)
        }
        guard let clean = components.url else { return nil }
        return RemoteDocument(source: clean.absoluteString)
    }
    static func chatLink(_ raw: String, cwd: String) -> RemoteDocument? {
        guard let file = resolve(raw, relativeTo: URL(fileURLWithPath: cwd, isDirectory: true).absoluteString) else { return nil }
        if !file.isWeb { return file }
        let ext = (file.name as NSString).pathExtension.lowercased()
        return ["md", "markdown", "pdf", "txt", "csv", "json", "log", "zip", "gz", "tar", "docx", "xlsx", "pptx", "py", "swift", "html", "htm"].contains(ext) ? file : nil
    }
}
struct DocumentInfo: Codable, Sendable {
    let size: Int64
    let version: String
    let name: String
    let mime: String
}
struct DocumentChunk: Decodable { let offset: Int64; let base64: String }
struct CachedDocument: Sendable {
    let url: URL
    let info: DocumentInfo
}

/// All filesystem work is actor-isolated off the main actor. File bytes are
/// appended in bounded chunks; neither download nor preview buffers a whole PDF.
actor DocumentCache {
    static let shared = DocumentCache()
    private struct InventoryEntry { let directory: URL; var bytes: Int64; var used: Date }
    private var reservations: [String: Int64] = [:]
    private var inventory: [String: InventoryEntry]?
    let root: URL
    init(root: URL = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("Documents-v1")) { self.root = root }
    nonisolated static func digest(_ value: String) -> String { SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined() }
    private func folder(_ scope: String, _ source: String) -> URL {
        root.appendingPathComponent(Self.digest(scope)).appendingPathComponent(Self.digest(source))
    }
    private func filename(_ name: String) -> String {
        let safe = URL(fileURLWithPath: name).lastPathComponent
        let ext = String((safe as NSString).pathExtension.prefix(16))
        let stem = String((safe as NSString).deletingPathExtension.prefix(50))
        return (stem.isEmpty ? "文件" : stem) + (ext.isEmpty ? "" : "." + ext)
    }
    private func info(at directory: URL) -> DocumentInfo? {
        guard let data = try? Data(contentsOf: directory.appendingPathComponent("info.json")) else { return nil }
        return try? JSONDecoder().decode(DocumentInfo.self, from: data)
    }
    private func size(_ url: URL) -> Int64 { Int64((try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) }
    func cached(scope: String, source: String) -> CachedDocument? {
        let dir = folder(scope, source)
        guard let info = info(at: dir) else { return nil }
        let url = dir.appendingPathComponent("content", isDirectory: true).appendingPathComponent(filename(info.name))
        guard FileManager.default.fileExists(atPath: url.path), size(url) == info.size else { return nil }
        try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: dir.path)
        if inventory != nil { inventory?[entryID(dir)]?.used = Date() }
        return CachedDocument(url: url, info: info)
    }
    func prepare(scope: String, source: String, info: DocumentInfo, alreadyDownloaded: Bool = false) throws -> Int64 {
        guard info.size >= 0 else { throw PocketError("无效的文件大小") }
        let dir = folder(scope, source)
        if let previous = self.info(at: dir), previous.version != info.version { try FileManager.default.removeItem(at: dir) }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try JSONEncoder().encode(info).write(to: dir.appendingPathComponent("info.json"), options: .atomic)
        let part = dir.appendingPathComponent("download.part")
        if !FileManager.default.fileExists(atPath: part.path) { FileManager.default.createFile(atPath: part.path, contents: nil) }
        let offset = size(part)
        guard offset <= info.size else { try? FileManager.default.removeItem(at: part); throw PocketError("缓存片段无效，请重试") }
        let available = try root.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage ?? Int64.max
        guard available > (alreadyDownloaded ? 0 : info.size - offset) + 32 * 1024 * 1024 else { throw PocketError("手机存储空间不足，请先清理缓存") }
        updateInventory(dir)
        return offset
    }
    func append(scope: String, source: String, chunk: DocumentChunk, info: DocumentInfo) throws -> Int64 {
        let part = folder(scope, source).appendingPathComponent("download.part")
        guard chunk.base64.utf8.count <= 349_528, let data = Data(base64Encoded: chunk.base64),
              !data.isEmpty, data.count <= 256 * 1024, size(part) == chunk.offset,
              chunk.offset + Int64(data.count) <= info.size else { throw PocketError("文件分段校验失败") }
        let file = try FileHandle(forWritingTo: part); defer { try? file.close() }
        try file.seekToEnd(); try file.write(contentsOf: data)
        if inventory != nil { inventory?[entryID(part.deletingLastPathComponent())]?.bytes += Int64(data.count) }
        return chunk.offset + Int64(data.count)
    }
    func complete(scope: String, source: String, info: DocumentInfo) throws -> CachedDocument {
        let dir = folder(scope, source), part = dir.appendingPathComponent("download.part")
        guard size(part) == info.size else { throw PocketError("文件尚未下载完整") }
        let url = dir.appendingPathComponent("content", isDirectory: true).appendingPathComponent(filename(info.name))
        if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try FileManager.default.moveItem(at: part, to: url)
        updateInventory(dir)
        return CachedDocument(url: url, info: info)
    }
    func importWeb(_ temp: URL, scope: String, source: String, info: DocumentInfo) throws -> CachedDocument {
        _ = try prepare(scope: scope, source: source, info: info, alreadyDownloaded: true)
        let part = folder(scope, source).appendingPathComponent("download.part")
        try FileManager.default.removeItem(at: part)
        try FileManager.default.moveItem(at: temp, to: part)
        updateInventory(part.deletingLastPathComponent())
        return try complete(scope: scope, source: source, info: info)
    }
    func reserve(scope: String, source: String, bytes: Int64, protected: Set<String>, alreadyDownloaded: Bool = false) throws {
        let dir = folder(scope, source)
        let existing = size(dir.appendingPathComponent("download.part"))
        let id = entryID(dir)
        inventoryIfNeeded()
        let otherReserved = reservations.filter { $0.key != id }.reduce(Int64(0)) { total, item in
            total + max(0, item.value - size(root.appendingPathComponent(item.key).appendingPathComponent("download.part")))
        }
        guard bytes >= 0, bytes < Int64.max - 4096 else { throw PocketError("无效的文件大小") }
        let additional = alreadyDownloaded ? 4096 : max(0, bytes + 4096 - existing)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let available = try root.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage ?? Int64.max
        guard additional < available - min(available, 32 * 1024 * 1024), otherReserved < available - additional - 32 * 1024 * 1024 else {
            throw PocketError("手机存储空间不足，请先清理缓存")
        }
        reservations[id] = alreadyDownloaded ? 0 : bytes + 4096
    }

    func releaseReservation(scope: String, source: String) { reservations[entryID(folder(scope, source))] = nil }
    func readText(_ file: CachedDocument) throws -> String {
        guard file.info.size <= 2 * 1024 * 1024 else { throw PocketError("文件已下载。超过 2 MB 的文本请保存到“文件”中阅读，避免影响聊天流畅度。") }
        let data = try Data(contentsOf: file.url)
        guard let text = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .utf16) else { throw PocketError("无法识别文本编码，可以保存原文件后打开") }
        return text
    }
    func visualizationSource(file: CachedDocument, limit: Int64) throws -> String {
        guard file.info.size <= limit else { throw PocketError("请打开完整图表") }
        return try VisualizationSnapshot.header + VisualizationSnapshot.snapshotPolicy + String(contentsOf: file.url, encoding: .utf8)
    }

    func visualizationImage(file: CachedDocument, name: String) -> UIImage? {
        let entry = file.url.deletingLastPathComponent().deletingLastPathComponent()
        guard let image = UIImage(contentsOfFile: entry.appendingPathComponent(name).path) else { return nil }
        return image.preparingForDisplay() ?? image
    }

    func storeVisualization(_ image: UIImage, file: CachedDocument, name: String) {
        let entry = file.url.deletingLastPathComponent().deletingLastPathComponent()
        guard info(at: entry)?.version == file.info.version, let data = image.pngData() else { return }
        try? data.write(to: entry.appendingPathComponent(name), options: .atomic)
        updateInventory(entry)
    }

    func imageBytes(_ file: CachedDocument) throws -> Data {
        // ImageIO downsamples directly from disk; never load a large original
        // into a Swift Data buffer just to show a Markdown thumbnail.
        let image = try AppModel.decodeImageFile(file.url, maxPixelSize: 1800)
        guard let data = image.jpegData(compressionQuality: 0.88) else { throw PocketError("图片格式不支持") }
        return data
    }
    // Payload names must never collide with internal info.json/download.part.
    // Only inspect this entry's fixed two-level layout, not the entire cache.
    private func storedBytes(_ directory: URL) -> Int64 {
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.isRegularFileKey])) ?? []
        let content = (try? FileManager.default.contentsOfDirectory(at: directory.appendingPathComponent("content"), includingPropertiesForKeys: [.fileSizeKey])) ?? []
        return files.filter { (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true }.reduce(0) { $0 + size($1) }
            + content.reduce(0) { $0 + size($1) }
    }
    private func entryID(_ directory: URL) -> String {
        directory.deletingLastPathComponent().lastPathComponent + "/" + directory.lastPathComponent
    }
    private func updateInventory(_ directory: URL) {
        guard inventory != nil else { return }
        let bytes = storedBytes(directory)
        inventory?[entryID(directory)] = InventoryEntry(directory: directory, bytes: bytes, used: Date())
    }
    private func inventoryIfNeeded() {
        guard inventory == nil else { return }
        inventory = [:]
        let fm = FileManager.default
        for scope in (try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? [] {
            for dir in (try? fm.contentsOfDirectory(at: scope, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
                let bytes = storedBytes(dir)
                inventory?[entryID(dir)] = InventoryEntry(directory: dir, bytes: bytes,
                    used: (try? dir.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast)
            }
        }
    }
    func usage(scope: String? = nil) -> Int64 {
        inventoryIfNeeded()
        let prefix = scope.map { Self.digest($0) + "/" }
        return inventory!.filter { prefix == nil || $0.key.hasPrefix(prefix!) }.values.reduce(0) { $0 + $1.bytes }
    }
    func clear(scope: String?) throws {
        let dir = scope.map { root.appendingPathComponent(Self.digest($0)) } ?? root
        if FileManager.default.fileExists(atPath: dir.path) { try FileManager.default.removeItem(at: dir) }
        if let scope { reservations = reservations.filter { !$0.key.hasPrefix(Self.digest(scope) + "/") } }
        else { reservations.removeAll() }
        if let scope { inventory = inventory?.filter { !$0.key.hasPrefix(Self.digest(scope) + "/") } }
        else { inventory = [:] }
    }
}
