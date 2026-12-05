import SwiftUI
import UIKit
import ImageIO
import Photos

@MainActor
final class AppModel: ObservableObject {
    @Published private(set) var serverLibrary: ServerLibrary
    @Published var serverName: String { didSet { persistServer() } }
    @Published var profile: ServerProfile { didSet { persistServer() } }
    private var switchingServer = false
    private var connectionGeneration = UUID()
    @Published var password = ""
    @Published var connected = false
    @Published var showingCachedSession = false
    @Published var connecting = false
    @Published var demo = false
    @Published var status: ServerStatus?
    @Published var panes: [Pane] = []
    @Published var threads: [ThreadSummary] = []
    @Published var models: [ModelOption] = []
    var conversations: [String: ConversationModel] = [:]
    func conversation(_ id: String) -> ConversationModel {
        if let existing = conversations[id] { return existing }
        let model = ConversationModel(); conversations[id] = model; return model
    }
    private var refreshingActivity = false
    func refreshThreadActivity() async {
        guard connected, !refreshingActivity else { return }
        refreshingActivity = true
        defer { refreshingActivity = false }
        do {
            var cursor: String?
            var visited = Set<String>()
            repeat {
                try Task.checkCancellation()
                var fields = ["op": "thread_activity", "threads": conversations.keys.sorted().joined(separator: ",")]
                if let cursor { fields["cursor"] = cursor }
                let page = try await request(fields, as: ThreadActivityPage.self)
                for (id, running) in page.states { conversation(id).applyActivity(running) }
                cursor = page.nextCursor
            } while cursor.map { visited.insert($0).inserted } == true
        } catch { /* Preserve known state during a transient status read failure. */ }
    }
    @Published private var boardThread: ThreadSummary?
    @Published var selectedThreadID: String? {
        didSet {
            if let thread = selectedThread {
                if !demo, !Self.isDemoThread(thread.id), let data = try? JSONEncoder().encode(thread) {
                    UserDefaults.standard.set(data, forKey: catalogCacheKey + ":lastChat")
                }
            }
        }
    }
    // Browsing project folders never changes the active conversation.
    @Published var selectedProject = ""
    @Published var nextCursor: String?
    private var catalogUpdated = Date.distantPast
    private var catalogRefreshing = false
    private var refreshedThreads: [ThreadSummary] = []
    private var catalogCacheKey: String {
        "threadCatalog:v1:" + [serverLibrary.selectedID.uuidString, profile.host, profile.port, profile.username, profile.bridgePath, profile.hostPublicKey].joined(separator: "|")
    }
    func restoreThreadCatalog() {
        threads = []; boardThread = nil; projectNames = [:]; nextCursor = nil
        catalogUpdated = .distantPast
        guard !demo, let data = UserDefaults.standard.data(forKey: catalogCacheKey),
              let cache = try? JSONDecoder().decode(ThreadCatalogCache.self, from: data) else { return }
        threads = ThreadSummary.unique(cache.threads.filter { !Self.isDemoThread($0.id) })
        projectNames = cache.projectNames
    }
    private func saveThreadCatalog() {
        guard !demo, let data = try? JSONEncoder().encode(ThreadCatalogCache(threads: threads, projectNames: projectNames)) else { return }
        UserDefaults.standard.set(data, forKey: catalogCacheKey)
    }
    func refreshCatalogIfNeeded(force: Bool = false) async {
        guard !catalogRefreshing, force || Date().timeIntervalSince(catalogUpdated) > 60 else { return }
        catalogRefreshing = true
        let generation = connectionGeneration
        defer { if generation == connectionGeneration { catalogRefreshing = false } }
        await refreshThreads()
        guard generation == connectionGeneration, threadsError == nil else { return }
        await loadRemainingThreads()
        if generation == connectionGeneration, threadsError == nil, nextCursor == nil { catalogUpdated = Date() }
    }
    @Published var loadingThreads = false
    @Published var threadsError: String?
    @Published var error: String?
    @Published var catalogError: String?
    @Published var adapterUpdateNote: String?
    @Published var preparingConnector = false
    @Published var projectNames: [String: String] = [:]
    func projectName(_ path: String) -> String { projectAliases[path] ?? projectNames[path] ?? URL(fileURLWithPath: path).lastPathComponent }
    @Published var extraProjects: [String] = []
    let bridge = SSHBridge()
    let documents = DocumentService()
    func documentScope(thread: String) -> String {
        #if DEBUG
        if demo, ProcessInfo.processInfo.arguments.contains("--image-anchor-demo"),
           let token = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--image-token=") }) {
            return token + "|" + thread
        }
        #endif
        return (demo ? "document-demo" : catalogCacheKey) + "|" + thread
    }
    func cacheContents(scope: String?) async -> (current: LoadedChatContent, total: LoadedChatContent) {
        let snapshots = conversations.map { (documentScope(thread: $0.key), $0.value.items) }
        let imageOwners = conversations.flatMap { id, chat in
            chat.galleryImages.map { image in
                (key: catalogCacheKey + "|" + id + "|" + image.id + "|" + image.source, scope: documentScope(thread: id))
            }
        }
        // Backfill old image ownership from already loaded messages, without
        // requesting history or decoding image pixels just to show cache sizes.
        await ImageDiskCache.shared.register(imageOwners)
        return await Task.detached(priority: .utility) {
            var current = LoadedChatContent(), total = LoadedChatContent()
            for (id, items) in snapshots {
                let content = LoadedChatContent.measure(items)
                total.messages += content.messages; total.textBytes += content.textBytes
                if id == scope { current = content }
            }
            return (current, total)
        }.value
    }
    private var imageCacheEpoch = UUID()
    func clearImageMemory() {
        imageCacheEpoch = UUID()
        imageLoads.values.forEach { $0.cancel() }; imageLoads.removeAll()
        imageFileLoads.values.forEach { $0.cancel() }; imageFileLoads.removeAll()
        imageFileSources.removeAll(); imageFileChecks.removeAll()
        imageDecodes.values.forEach { $0.cancel() }; imageDecodes.removeAll()
        imageCache.removeAllObjects(); decodedImages.removeAllObjects()
    }
    private let imageCache = NSCache<NSString, NSData>()
    private let decodedImages = NSCache<NSString, UIImage>()
    private var imageLoads: [String: Task<Data, Error>] = [:]
    private var imageFileLoads: [String: Task<UIImage, Error>] = [:]
    private var imageFileSources: [String: RemoteDocument] = [:]
    private var imageFileChecks: [String: Date] = [:]
    private var imageDecodes: [String: Task<UIImage, Error>] = [:]
    private var imageVersions: [String: Int] = [:]
    var projectPaths: [String] {
        let paths = Set(threads.map(\.cwd) + extraProjects + Array(projectNames.keys)).filter { !$0.isEmpty && !hiddenProjects.contains($0) }
        var latest: [String: Double] = [:]
        var rank: [String: Int] = [:]
        for (index, thread) in threads.enumerated() {
            latest[thread.cwd] = max(latest[thread.cwd] ?? 0, thread.updatedAt ?? 0)
            if rank[thread.cwd] == nil { rank[thread.cwd] = index }
        }
        return paths.sorted {
            let left = latest[$0] ?? 0, right = latest[$1] ?? 0
            if left != right { return left > right }
            let leftRank = rank[$0] ?? Int.max, rightRank = rank[$1] ?? Int.max
            if leftRank != rightRank { return leftRank < rightRank }
            return $0.localizedStandardCompare($1) == .orderedAscending
        }
    }
    var selectedThread: ThreadSummary? {
        threads.first { $0.id == selectedThreadID } ?? (boardThread?.id == selectedThreadID ? boardThread : nil)
    }
    func openBoardSession(_ session: PocketBoardSnapshot.Session, title: String) {
        boardThread = ThreadSummary(id: session.id, title: title, cwd: session.directory)
        selectedThreadID = session.id
        conversation(session.id).unreadCompletion = false
    }
    func loadProjectBoard(directory: String, refresh: Bool) async throws -> PocketBoardSnapshot {
        guard directory.hasPrefix("/"), !demo else { throw PocketError("请选择 SSH 主机上的绝对项目目录。") }
        let url = URL(fileURLWithPath: directory, isDirectory: true).appendingPathComponent("codex-pocket-board.md")
        let document = RemoteDocument(source: url.absoluteString)
        let scope = documentScope(thread: "project-board")
        let file = try await documents.fetch(document, app: self, scope: scope, refresh: refresh, maxBytes: 1_048_576)
        return try PocketBoardSnapshot.decode(Data(contentsOf: file.url))
    }

    init() {
        let library = ServerLibrary.load()
        let selected = library.servers.first { $0.id == library.selectedID } ?? library.servers[0]
        serverLibrary = library
        serverName = selected.name
        profile = selected.profile
        extraProjects = UserDefaults.standard.stringArray(forKey: "projects:" + selected.id.uuidString) ?? []
        imageCache.totalCostLimit = 16 * 1024 * 1024
        decodedImages.totalCostLimit = 48 * 1024 * 1024
        bridge.adapterUpdateNotice = { [weak self] note in
            guard self?.adapterUpdateNote != note else { return }
            self?.adapterUpdateNote = note
        }
        bridge.adapterUpdateActivity = { [weak self] active in self?.preparingConnector = active }
        persistServer()
    }
    private func persistServer() {
        guard !switchingServer else { return }
        var latest = ServerLibrary.load()
        latest.selectedID = serverLibrary.selectedID
        if let current = serverLibrary.servers.first(where: { $0.id == latest.selectedID }),
           !latest.servers.contains(where: { $0.id == current.id }) { latest.servers.append(current) }
        serverLibrary = latest
        if let index = serverLibrary.servers.firstIndex(where: { $0.id == serverLibrary.selectedID }) {
            serverLibrary.servers[index].name = serverName
            serverLibrary.servers[index].profile = profile
        }
        do { try serverLibrary.save() }
        catch { self.error = "服务器配置保存失败：\(error.localizedDescription)" }
    }
    func selectServer(_ id: UUID) {
        guard !connected, !connecting,
              let selected = serverLibrary.servers.first(where: { $0.id == id }) else { return }
        switchingServer = true
        showingCachedSession = false
        connectionGeneration = UUID()
        conversations.removeAll()
        serverLibrary.selectedID = id
        serverName = selected.name
        profile = selected.profile
        extraProjects = UserDefaults.standard.stringArray(forKey: "projects:" + selected.id.uuidString) ?? []
        password = ""
        error = nil
        switchingServer = false
        restoreThreadCatalog()
        persistServer()
    }
    func addServer() {
        guard !connected, !connecting else { return }
        let server = SavedServer()
        serverLibrary.servers.append(server)
        selectServer(server.id)
    }
    func deleteServer() {
        guard !connected, !connecting else { return }
        serverLibrary.servers.removeAll { $0.id == serverLibrary.selectedID }
        if serverLibrary.servers.isEmpty { serverLibrary.servers.append(SavedServer()) }
        try? serverLibrary.save()
        selectServer(serverLibrary.servers[0].id)
    }
    func request<T: Decodable>(_ fields: [String: String], as: T.Type) async throws -> T {
        let generation = connectionGeneration
        while preparingConnector { try await Task.sleep(for: .milliseconds(100)) }
        guard generation == connectionGeneration else { throw CancellationError() }
        if demo {
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--slow-send-demo"), fields["op"] == "turn" {
                try await Task.sleep(for: .seconds(15))
            }
            if ProcessInfo.processInfo.arguments.contains("--document-demo"), fields["op"] == "file_chunk", fields["path"]?.hasSuffix("large.bin") == true {
                try await Task.sleep(for: .milliseconds(350))
            }
            if ProcessInfo.processInfo.arguments.contains("--slow-history-demo"), fields["op"] == "history_v2", fields["cursor"] != nil {
                try await Task.sleep(for: .seconds(14))
            }
            #endif
            return try DemoData.response(fields, as: T.self)
        }
        let response = try await bridge.request(fields, as: T.self)
        guard generation == connectionGeneration else { throw CancellationError() }
        return response
    }
    static func isDemoThread(_ id: String) -> Bool {
        ["11111111-1111-4111-8111-111111111111",
         "22222222-2222-4222-8222-222222222222",
         "33333333-3333-4333-8333-333333333333"].contains(id)
    }
    private var attemptedAutoConnect = false
    func autoConnectOnce() async {
        guard !attemptedAutoConnect else { return }
        attemptedAutoConnect = true
        guard !connected, !connecting, !profile.host.isEmpty, !profile.username.isEmpty,
              !profile.hostPublicKey.isEmpty else { return }
        restoreThreadCatalog(); restoreLastChat()
        if let id = selectedThreadID {
            await conversation(id).restoreCachedHistory(app: self, thread: id)
            showingCachedSession = !conversation(id).items.isEmpty
        }
        await connect()
    }
    private func restoreLastChat() {
        guard let data = UserDefaults.standard.data(forKey: catalogCacheKey + ":lastChat"),
              let thread = try? JSONDecoder().decode(ThreadSummary.self, from: data) else { return }
        guard !Self.isDemoThread(thread.id) else {
            UserDefaults.standard.removeObject(forKey: catalogCacheKey + ":lastChat")
            return
        }
        if !threads.contains(where: { $0.id == thread.id }) { threads.append(thread) }
        selectedProject = thread.cwd
        selectedThreadID = thread.id
    }

    func connect() async {
        guard !connecting else { return }
        connecting = true
        let generation = UUID()
        connectionGeneration = generation
        defer { if generation == connectionGeneration { connecting = false } }
        do {
            if !showingCachedSession {
                selectedThreadID = nil
                selectedProject = ""
                conversations.removeAll()
                restoreThreadCatalog()
            }
            var credential = password
            if profile.auth == "password", credential.isEmpty,
               let data = try Secrets.read(Secrets.passwordName(profile)) {
                credential = String(decoding: data, as: UTF8.self)
            }
            try await bridge.connect(profile, password: credential)
            try await bridge.ensureServerInstalled()
            let result = try await bridge.request(["op": "status"], as: ServerStatus.self)
            guard generation == connectionGeneration, !Task.isCancelled else { return }
            if profile.auth == "password" {
                try Secrets.write(Data(credential.utf8), name: Secrets.passwordName(profile))
            }
            password = ""; status = result; panes = result.panes
            demo = false
            if !showingCachedSession { restoreLastChat() }
            connected = true
        } catch {
            guard generation == connectionGeneration else { return }
            await bridge.disconnect()
            guard generation == connectionGeneration else { return }
            if !(error is CancellationError) && !showingCachedSession { self.error = error.localizedDescription }
        }
    }
    func cancelConnection() async {
        if connected { showingCachedSession = true; connected = false }
        connectionGeneration = UUID()
        connecting = false
        await bridge.disconnect()
    }
    func preview() { demo = true; selectedThreadID = nil; selectedProject = ""; threads = []; conversations.removeAll(); connected = true; catalogError = nil }
    func disconnect() async {
        showingCachedSession = false
        connectionGeneration = UUID()
        catalogRefreshing = false; catalogUpdated = .distantPast
        loadingThreads = false; threadsError = nil; catalogError = nil
        connecting = false; connected = false; demo = false; selectedThreadID = nil; selectedProject = ""
        panes = []; threads = []; projectNames = [:]; models = []; nextCursor = nil; status = nil
        imageCache.removeAllObjects()
        imageVersions.removeAll()
        decodedImages.removeAllObjects()
        imageLoads.values.forEach { $0.cancel() }; imageLoads.removeAll()
        imageFileLoads.values.forEach { $0.cancel() }; imageFileLoads.removeAll()
        imageFileSources.removeAll(); imageFileChecks.removeAll()
        imageDecodes.values.forEach { $0.cancel() }; imageDecodes.removeAll()
        await bridge.disconnect()
    }
    func refreshPanes() async {
        let generation = connectionGeneration
        do { panes = try await request(["op": "panes"], as: PanesResult.self).panes }
        catch { if generation == connectionGeneration { self.error = error.localizedDescription } }
    }
    func refreshThreads(more: Bool = false) async {
        let generation = connectionGeneration
        let cursorAtStart = nextCursor
        let joinedExistingRead = loadingThreads
        while loadingThreads {
            do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
        }
        guard generation == connectionGeneration, connected else { return }
        if joinedExistingRead && (!more || cursorAtStart != nextCursor) { return }
        if more && nextCursor == nil { return }
        loadingThreads = true
        defer { if generation == connectionGeneration { loadingThreads = false } }
        do {
            var args = ["op": "threads"]
            if more, let nextCursor { args["cursor"] = nextCursor }
            let result = try await request(args, as: ThreadsResult.self)
            guard generation == connectionGeneration else { return }
            mergeThreadPage(result, more: more)
            saveThreadCatalog()
            threadsError = nil
        } catch {
            if generation == connectionGeneration { threadsError = error.localizedDescription }
        }
    }
    func mergeThreadPage(_ result: ThreadsResult, more: Bool) {
        refreshedThreads = ThreadSummary.unique(more ? refreshedThreads + result.threads : result.threads)
        // Keep cached older projects visible until the complete catalog arrives.
        threads = result.nextCursor == nil ? refreshedThreads : ThreadSummary.unique(refreshedThreads + threads)
        projectNames = result.projectNames ?? [:]
        nextCursor = result.nextCursor
    }
    func loadRemainingThreads() async {
        var seen = Set<String>()
        while let cursor = nextCursor, seen.insert(cursor).inserted, !Task.isCancelled {
            await refreshThreads(more: true)
            if threadsError != nil { break }
        }
    }
    func refreshModels() async {
        let generation = connectionGeneration
        do {
            models = try await request(["op": "models"], as: ModelResult.self).models
            catalogError = nil
        } catch { if generation == connectionGeneration { catalogError = error.localizedDescription } }
    }
    private var sidebarKey: String { "sidebar:" + serverLibrary.selectedID.uuidString }
    var projectAliases: [String: String] { UserDefaults.standard.dictionary(forKey: sidebarKey + ":names") as? [String: String] ?? [:] }
    var hiddenProjects: [String] { UserDefaults.standard.stringArray(forKey: sidebarKey + ":projects") ?? [] }
    var hiddenThreads: [String] { UserDefaults.standard.stringArray(forKey: sidebarKey + ":threads") ?? [] }
    func renameProject(_ path: String, name: String) {
        var names = projectAliases; names[path] = name
        objectWillChange.send()
        UserDefaults.standard.set(names, forKey: sidebarKey + ":names")
    }
    func hideProject(_ path: String) {
        objectWillChange.send()
        UserDefaults.standard.set(Array(Set(hiddenProjects + [path])), forKey: sidebarKey + ":projects")
        if selectedProject == path { selectedProject = "" }
    }
    func hideThread(_ id: String) {
        objectWillChange.send()
        UserDefaults.standard.set(Array(Set(hiddenThreads + [id])), forKey: sidebarKey + ":threads")
        if selectedThreadID == id { selectedThreadID = nil }
    }
    func manageThread(_ thread: ThreadSummary, action: String, name: String = "") async {
        do {
            if !demo {
                _ = try await request(["op": "manage_thread", "thread": thread.id, "action": action, "name": name, "requestID": UUID().uuidString], as: NoteResult.self)
            }
            if action == "archive" { threads.removeAll { $0.id == thread.id }; hideThread(thread.id) }
            else if let index = threads.firstIndex(where: { $0.id == thread.id }) {
                threads[index] = ThreadSummary(id: thread.id, title: name, cwd: thread.cwd, updatedAt: thread.updatedAt)
            }
            saveThreadCatalog()
        } catch { self.error = error.localizedDescription }
    }
    func addProject(_ path: String) {
        let cleaned = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return }
        if !extraProjects.contains(cleaned) { extraProjects.append(cleaned) }
        UserDefaults.standard.set(extraProjects, forKey: "projects:" + serverLibrary.selectedID.uuidString)
        selectedProject = cleaned
    }
    func newThread(cwd: String, settings: ComposerSettings) async throws {
        var args = ["op": "new_thread", "cwd": cwd, "requestID": UUID().uuidString]
        args.merge(settings.requestFields) { _, new in new }
        let result = try await request(args, as: NewThreadResult.self)
        // A concurrent catalog refresh may have already listed the new thread.
        threads = [result.thread] + threads.filter { $0.id != result.thread.id }
        saveThreadCatalog()
        selectedProject = result.thread.cwd
        selectedThreadID = result.thread.id
        saveSettings(settings, thread: result.thread.id)
    }
    func settings(thread: String) -> ComposerSettings {
        guard let data = UserDefaults.standard.data(forKey: "composer:" + serverLibrary.selectedID.uuidString + ":" + thread),
              let settings = try? JSONDecoder().decode(ComposerSettings.self, from: data) else { return .init() }
        return settings
    }
    func saveSettings(_ settings: ComposerSettings, thread: String) {
        if let data = try? JSONEncoder().encode(settings) { UserDefaults.standard.set(data, forKey: "composer:" + serverLibrary.selectedID.uuidString + ":" + thread) }
    }
    func image(_ image: ImageReference, thread: String, maxPixelSize: Int = 1200, revalidate: Bool = false) async throws -> UIImage {
        if image.local || image.source.hasPrefix("https://") {
            return try await fileImage(image, thread: thread, maxPixelSize: maxPixelSize, revalidate: revalidate)
        }
        let generation = connectionGeneration
        let key = catalogCacheKey + "|" + thread + "|" + image.id + "|" + image.source
        let cacheEpoch = imageCacheEpoch
        await ImageDiskCache.shared.register(key: key, scope: documentScope(thread: thread))
        var decodedKey = (key + "|" + String(imageVersions[key, default: 0]) + "|" + String(maxPixelSize)) as NSString
        if let cached = decodedImages.object(forKey: decodedKey) {
            if !revalidate { return cached }
            if await ImageDiskCache.shared.isFresh(key) {
                guard generation == connectionGeneration else { throw CancellationError() }
                try Task.checkCancellation()
                return cached
            }
        }
        let disk = await ImageDiskCache.shared.read(key)
        let needsRefresh = revalidate && disk?.fresh != true
        if !needsRefresh, let cached = decodedImages.object(forKey: decodedKey) { return cached }
        let data: Data
        if !needsRefresh, let cached = imageCache.object(forKey: key as NSString) { data = cached as Data }
        else if !needsRefresh, let disk { data = disk.data }
        else {
            let load: Task<Data, Error>
            if let pending = imageLoads[key] { load = pending }
            else {
                load = Task {
                    defer { if generation == self.connectionGeneration { self.imageLoads[key] = nil } }
                    let bytes = try await self.imageData(image, thread: thread)
                    try Task.checkCancellation()
                    guard self.imageCacheEpoch == cacheEpoch else { throw CancellationError() }
                    await ImageDiskCache.shared.write(bytes, key: key, scope: self.documentScope(thread: thread))
                    guard generation == self.connectionGeneration else { throw CancellationError() }
                    // Commit once per shared download, not once per waiting view.
                    // Otherwise simultaneous thumbnail/preview loads invalidate
                    // each other's decoded cache and decode the same bytes again.
                    self.imageCache.setObject(bytes as NSData, forKey: key as NSString, cost: bytes.count)
                    self.imageVersions[key, default: 0] += 1
                    return bytes
                }
                imageLoads[key] = load
            }
            data = try await load.value
            guard generation == connectionGeneration else { throw CancellationError() }
        }
        try Task.checkCancellation()
        guard generation == connectionGeneration else { throw CancellationError() }
        decodedKey = (key + "|" + String(imageVersions[key, default: 0]) + "|" + String(maxPixelSize)) as NSString
        if let cached = decodedImages.object(forKey: decodedKey) { return cached }
        let decodeID = decodedKey as String
        let decoding: Task<UIImage, Error>
        if let pending = imageDecodes[decodeID] { decoding = pending }
        else {
            decoding = Task.detached(priority: .userInitiated) {
                try Task.checkCancellation()
                return try Self.decodeImage(data, maxPixelSize: maxPixelSize)
            }
            imageDecodes[decodeID] = decoding
        }
        let decoded: UIImage
        do { decoded = try await decoding.value }
        catch {
            if generation == connectionGeneration {
                imageDecodes[decodeID] = nil
                imageCache.removeObject(forKey: key as NSString)
            }
            throw error
        }
        if generation == connectionGeneration { imageDecodes[decodeID] = nil }
        guard generation == connectionGeneration else { throw CancellationError() }
        try Task.checkCancellation()
        let cost = decoded.cgImage.map { $0.bytesPerRow * $0.height } ?? data.count
        decodedImages.setObject(decoded, forKey: decodedKey, cost: cost)
        return decoded
    }
    private func imageDocument(_ reference: ImageReference, thread: String) async throws -> RemoteDocument {
        let key = catalogCacheKey + "|" + thread + "|" + reference.id
        if let known = imageFileSources[key] { return known }
        let cwd = threads.first { $0.id == thread }?.cwd
        let base = URL(fileURLWithPath: cwd ?? "/", isDirectory: true).absoluteString
        let source = reference.sourceLink ?? (reference.local ? "" : reference.source)
        let resolved: RemoteDocument
        if !source.hasPrefix("~"), (cwd != nil || source.hasPrefix("/") || URLComponents(string: source)?.scheme != nil),
           let direct = RemoteDocument.resolve(source, relativeTo: base) {
            resolved = direct
        } else {
            struct ImageFile: Decodable { let link: String }
            let result = try await request(["op": "image_file", "thread": thread, "asset": reference.source], as: ImageFile.self)
            guard let document = RemoteDocument.resolve(result.link, relativeTo: base) else { throw PocketError("无法解析图片文件位置") }
            resolved = document
        }
        imageFileSources[key] = resolved
        return resolved
    }
    func saveImageToPhotos(_ reference: ImageReference, thread: String) async throws {
        let generation = connectionGeneration
        let access = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard generation == connectionGeneration else { throw CancellationError() }
        guard access == .authorized || access == .limited else { throw PocketError("请在系统设置中允许 Codex Pocket 添加照片。") }
        if reference.local || reference.source.hasPrefix("https://") {
            let scope = documentScope(thread: thread)
            let document = try await imageDocument(reference, thread: thread)
            documents.pin(scope: scope, source: document.source)
            defer { documents.unpin(scope: scope, source: document.source) }
            let file = try await documents.fetch(document, app: self, scope: scope, imageOnly: true)
            let type = try await Task.detached(priority: .userInitiated) {
                guard let source = CGImageSourceCreateWithURL(file.url as CFURL, nil),
                      let type = CGImageSourceGetType(source) else { throw PocketError("无法读取原图格式") }
                return type as String
            }.value
            try await PHPhotoLibrary.shared().performChanges {
                let options = PHAssetResourceCreationOptions()
                options.uniformTypeIdentifier = type
                PHAssetCreationRequest.forAsset().addResource(with: .photo, fileURL: file.url, options: options)
            }
        } else {
            let data = try await imageData(reference, thread: thread)
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetCreationRequest.forAsset().addResource(with: .photo, data: data, options: nil)
            }
        }
    }
    private func fileImage(_ reference: ImageReference, thread: String, maxPixelSize: Int, revalidate: Bool) async throws -> UIImage {
        let key = "file-image|" + catalogCacheKey + "|" + thread + "|" + reference.id + "|" + String(maxPixelSize)
        if let cached = decodedImages.object(forKey: key as NSString),
           !revalidate || Date().timeIntervalSince(imageFileChecks[key] ?? .distantPast) < 300 { return cached }
        if let pending = imageFileLoads[key] { return try await pending.value }
        let generation = connectionGeneration, epoch = imageCacheEpoch
        let task = Task { @MainActor in
            defer { if generation == self.connectionGeneration { self.imageFileLoads[key] = nil } }
            let document = try await self.imageDocument(reference, thread: thread)
            let scope = self.documentScope(thread: thread)
            self.documents.pin(scope: scope, source: document.source)
            defer { self.documents.unpin(scope: scope, source: document.source) }
            let file = try await self.documents.fetch(document, app: self, scope: scope, refresh: revalidate, imageOnly: true)
            let result = try await Task.detached(priority: .userInitiated) {
                try Task.checkCancellation()
                let image = try Self.decodeImageFile(file.url, maxPixelSize: maxPixelSize)
                let date = (try? file.url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                return (image, date)
            }.value
            try Task.checkCancellation()
            guard generation == self.connectionGeneration, epoch == self.imageCacheEpoch else { throw CancellationError() }
            self.imageFileChecks[key] = revalidate ? Date() : result.1
            let cost = result.0.cgImage.map { $0.bytesPerRow * $0.height } ?? 0
            self.decodedImages.setObject(result.0, forKey: key as NSString, cost: cost)
            return result.0
        }
        imageFileLoads[key] = task
        return try await task.value
    }
    nonisolated static func decodeImageFile(_ url: URL, maxPixelSize: Int) throws -> UIImage {
        guard maxPixelSize > 0,
              let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
                kCGImageSourceShouldCacheImmediately: true
              ] as CFDictionary) else { throw PocketError("无法显示此图片格式") }
        return UIImage(cgImage: image)
    }
    nonisolated static func decodeImage(_ data: Data, maxPixelSize: Int) throws -> UIImage {
        guard maxPixelSize > 0,
              let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
                kCGImageSourceShouldCacheImmediately: true
              ] as CFDictionary) else { throw PocketError("无法显示此图片格式") }
        return UIImage(cgImage: image)
    }
    private func imageData(_ image: ImageReference, thread: String) async throws -> Data {
        #if DEBUG
        if image.source.hasPrefix("fixture:delayed-"), ProcessInfo.processInfo.arguments.contains("--image-anchor-demo") {
            let number = Int(image.source.suffix(1)) ?? 1
            try await Task.sleep(for: .seconds(12 + number * 3))
            return try await DemoData.largeImageBytes()
        }
        if image.source == "fixture:large-image", ProcessInfo.processInfo.arguments.contains("--image-performance-demo") {
            return try await DemoData.largeImageBytes()
        }
        #endif
        let data: Data
        if image.source.hasPrefix("bundle:") {
            guard let url = Bundle.main.url(forResource: String(image.source.dropFirst(7)), withExtension: "png") else {
                throw PocketError("演示图片缺失")
            }
            data = try await Self.readImageBytes(url)
        } else if image.local {
            let result = try await request(["op": "image", "thread": thread, "asset": image.source], as: ImageResult.self)
            data = try await Self.decodeImageBytes(result.base64)
        } else if image.source.hasPrefix("data:image/"), let comma = image.source.firstIndex(of: ",") {
            data = try await Self.decodeImageBytes(String(image.source[image.source.index(after: comma)...]))
        } else {
            guard let url = URL(string: image.source), url.scheme == "https" else {
                throw PocketError("仅自动加载 HTTPS 图片")
            }
            let (temporary, response) = try await URLSession.shared.download(from: url)
            defer { try? FileManager.default.removeItem(at: temporary) }
            if let response = response as? HTTPURLResponse, !(200...299).contains(response.statusCode) {
                throw PocketError("图片服务器返回 \(response.statusCode)")
            }
            data = try await Self.readImageBytes(temporary)
        }
        guard data.count <= 8_000_000 else { throw PocketError("图片超过 8 MB") }
        return data
    }
    nonisolated static func decodeImageBytes(_ encoded: String) async throws -> Data {
        try await Task.detached(priority: .userInitiated) {
            // Reject oversized input before allocating the decoded buffer.
            guard encoded.utf8.count <= 10_666_668 else { throw PocketError("图片超过 8 MB") }
            guard let data = Data(base64Encoded: encoded) else { throw PocketError("图片编码无效") }
            guard data.count <= 8_000_000 else { throw PocketError("图片超过 8 MB") }
            return data
        }.value
    }
    nonisolated static func readImageBytes(_ url: URL) async throws -> Data {
        try await Task.detached(priority: .userInitiated) {
            let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
            guard size <= 8_000_000 else { throw PocketError("图片超过 8 MB") }
            let data = try Data(contentsOf: url)
            guard data.count <= 8_000_000 else { throw PocketError("图片超过 8 MB") }
            return data
        }.value
    }
    func upload(_ data: Data) async throws -> String {
        let prepared = try await request(["op": "upload_prepare"], as: UploadResult.self)
        for offset in stride(from: 0, to: data.count, by: 36000) {
            try Task.checkCancellation()
            let chunk = data.subdata(in: offset..<min(offset + 36000, data.count))
            _ = try await request(["op": "upload_chunk", "token": prepared.token,
                                   "offset": String(offset), "data": chunk.base64EncodedString()], as: NoteResult.self)
        }
        return prepared.token
    }
}

@MainActor
final class ServerHub: ObservableObject {
    @Published private(set) var sessions: [UUID: AppModel] = [:]
    @Published var activeID: UUID
    @Published var saved: [SavedServer] = []
    init() {
        let model = AppModel()
        activeID = model.serverLibrary.selectedID
        sessions[activeID] = model
        refresh()
    }
    var active: AppModel { sessions[activeID]! }
    func refresh() { saved = ServerLibrary.load().servers }
    func activate(_ id: UUID) {
        refresh()
        guard saved.contains(where: { $0.id == id }) else { return }
        if sessions[id] == nil {
            let model = AppModel()
            model.selectServer(id)
            sessions[id] = model
        }
        activeID = id
        var library = ServerLibrary.load()
        library.selectedID = id
        try? library.save()
    }
    func deleteCurrentConfiguration() {
        guard !active.connected, !active.connecting else { return }
        let old = activeID
        active.deleteServer()
        let next = active.serverLibrary.selectedID
        sessions.removeValue(forKey: old)
        activate(next)
    }
    func configureAnother() {
        let model = AppModel()
        model.addServer()
        let id = model.serverLibrary.selectedID
        sessions[id] = model
        activeID = id
        refresh()
    }
}

struct ServerSessionRoot: View {
    @ObservedObject var model: AppModel
    var body: some View {
        Group {
            if model.connected || model.showingCachedSession { HomeView() } else { ConnectionView() }
        }
        .disabled(model.preparingConnector)
        .overlay {
            if model.preparingConnector {
                ZStack {
                    Color(uiColor: .systemBackground).opacity(0.96).ignoresSafeArea()
                    VStack(spacing: 16) {
                        ProgressView()
                        Text("正在准备连接组件…").font(.headline)
                        Text("服务器上的任务会继续运行").font(.subheadline).foregroundStyle(.secondary)
                        Button("取消连接") { Task { await model.cancelConnection() } }
                    }.accessibilityIdentifier("connectorUpdateOverlay")
                }.disabled(false)
            }
        }
        .environmentObject(model)
        .task {
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--slow-send-demo") || ProcessInfo.processInfo.arguments.contains("--image-anchor-demo") || ProcessInfo.processInfo.arguments.contains("--reading-position-demo") || ProcessInfo.processInfo.arguments.contains("--document-demo") || ProcessInfo.processInfo.arguments.contains("--performance-demo") || ProcessInfo.processInfo.arguments.contains("--large-history-demo") || ProcessInfo.processInfo.arguments.contains("--slow-history-demo") || ProcessInfo.processInfo.arguments.contains("--long-prompt-demo") || ProcessInfo.processInfo.arguments.contains("--queue-demo") || ProcessInfo.processInfo.arguments.contains("--image-performance-demo") {
                model.preview()
                await model.refreshThreads()
                model.selectedThreadID = DemoData.firstThread
                if ProcessInfo.processInfo.arguments.contains("--connector-update-demo") {
                    model.preparingConnector = true
                    try? await Task.sleep(for: .seconds(5))
                    model.preparingConnector = false
                }
                if ProcessInfo.processInfo.arguments.contains("--history-cache-offline") {
                    model.showingCachedSession = true; model.connected = false
                }
                return
            }
            if ProcessInfo.processInfo.arguments.contains("--ui-testing") { return }
            #endif
            await model.autoConnectOnce()
        }
        .alert("操作未完成", isPresented: Binding(get: { model.error != nil }, set: { if !$0 { model.error = nil } })) {
            Button("知道了") { model.error = nil }
        } message: { Text(model.error ?? "") }
    }
}

struct ConnectedServersSheet: View {
    @EnvironmentObject var hub: ServerHub
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(hub.saved) { server in
                        ServerConnectionRow(server: server, session: hub.sessions[server.id]) {
                            hub.activate(server.id); dismiss()
                        }
                    }
                } footer: {
                    Text("切换只改变当前显示，其他 SSH 连接继续保留。后台或网络变化可能导致连接中断；服务器任务独立运行。")
                }
                Button("添加并连接另一台", systemImage: "plus") { hub.configureAnother(); dismiss() }
                NavigationLink("缓存管理") { CacheManagementView(scope: nil) }
                NavigationLink("隐私与数据") { PrivacyView() }
            }
            .navigationTitle("服务器").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
            .onAppear { hub.refresh() }
        }
    }
}

private struct ServerConnectionRow: View {
    let server: SavedServer
    let session: AppModel?
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(server.displayName).foregroundStyle(.primary)
                    Text(server.profile.host).font(.caption).foregroundStyle(.secondary)
                    if let session { AdapterUpdateNote(session: session) }
                }
                Spacer()
                Label(session?.connected == true ? "已连接" : "未连接",
                      systemImage: session?.connected == true ? "circle.fill" : "circle")
                    .font(.caption).foregroundStyle(.secondary)
            }.padding(.vertical, 5)
        }
    }
}

private struct AdapterUpdateNote: View {
    @ObservedObject var session: AppModel
    var body: some View {
        if let note = session.adapterUpdateNote {
            Text(note).font(.caption).foregroundStyle(.secondary)
        }
    }
}

@main
struct CodexPocketApp: App {
    @StateObject private var hub = ServerHub()
    @State private var htmlError: String?
    var body: some Scene {
        WindowGroup {
            ServerSessionRoot(model: hub.active).id(hub.activeID)
                .environmentObject(hub).tint(.primary)
                .onOpenURL { url in
                    guard url.isFileURL, ["html", "htm"].contains(url.pathExtension.lowercased()) else { return }
                    Task {
                        do { try await HTMLBrowser.shared.open(url) }
                        catch is CancellationError { }
                        catch { htmlError = error.localizedDescription }
                    }
                }
                .alert("无法打开网页", isPresented: Binding(get: { htmlError != nil }, set: { if !$0 { htmlError = nil } })) {
                    Button("好") { htmlError = nil }
                } message: { Text(htmlError ?? "") }
        }
    }
}
