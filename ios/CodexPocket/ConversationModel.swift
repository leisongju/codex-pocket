import SwiftUI
import UIKit

@MainActor
final class ConversationModel: ObservableObject {
    let historyViewport = HistoryViewport()
    let readingExpansions = ReadingExpansions()
    @Published var visibleTurnCount = 6
    @Published var turnTimes: [String: TurnTiming] = [:]
    @Published var items: [TranscriptItem] = [] {
        didSet {
            guard items != oldValue else { return }
            if items.filter(\.isConversationContent) != oldValue.filter(\.isConversationContent) {
                visibleRevision &+= 1
            }
            rebuildTurns()
            var seen = Set<String>()
            galleryImages = items.flatMap(\.images).filter { seen.insert($0.id).inserted }
        }
    }
    private(set) var visibleRevision = 0
    private(set) var turns: [ConversationTurn] = []
    private(set) var galleryImages: [ImageReference] = []
    @Published var networkStatuses: [NetworkStatus] = [] { didSet { if networkStatuses != oldValue { rebuildTurns() } } }
    @Published var networkStatus: NetworkStatus? { didSet { if networkStatus != oldValue { rebuildTurns() } } }
    private func rebuildTurns() {
        let updated = ConversationTurn.build(NetworkStatus.interleaving(items, events: networkStatuses, currentID: networkStatus?.id))
        if !followLatest, updated.count > turns.count { visibleTurnCount += updated.count - turns.count }
        turns = updated
    }
    @Published var approvals: [ApprovalRequest] = []
    @Published var nextCursor: String?
    @Published var activeTurn: String?
    @Published var controllable = false
    @Published var busy = false
    var liveActivities: [TranscriptItem] {
        guard busy else { return [] }
        let turn = activeTurn ?? items.last?.turnID
        let kinds: Set<String> = ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch", "reasoning", "subAgentActivity", "imageGeneration", "imageView", "plan"]
        return Array(items.suffix(200).reversed().lazy.filter { $0.turnID == turn && kinds.contains($0.kind) && $0.status != "failed" && $0.status != "declined" }.prefix(12).reversed())
    }
    var liveActivityLabel: String {
        if networkStatus?.retrying == true { return "正在重新连接…" }
        guard let item = liveActivities.last else { return "Codex 正在处理…" }
        let running = item.status == "inProgress" || item.status == "in_progress" || item.status == "running"
        let title: String
        switch item.kind {
        case "commandExecution": title = (running ? "正在运行 " : "已运行 ") + item.title
        case "reasoning": title = item.text.isEmpty ? "正在思考…" : "正在思考 · " + item.text
        case "webSearch": title = (running ? "正在搜索 · " : "已搜索 · ") + item.text
        case "imageGeneration": title = running ? "正在生成图片…" : "已生成图片"
        case "imageView": title = "已查看图片"
        case "fileChange": title = item.title
        default: title = (running ? "正在处理 · " : "最新进展 · ") + item.title
        }
        return String(title.replacingOccurrences(of: "\n", with: " ").prefix(180))
    }
    @Published var unreadCompletion = false
    @Published var resumable = false
    var canSendMessage: Bool { connectionMode != "shared" || controllable || resumable }
    @Published var resuming = false
    @Published var connectionMode = ""
    @Published var queuedCount = 0
    @Published var queuedMessages: [QueuedMessage] = []
    @Published var queueUpdating = false
    @Published var queueError: String?
    enum StatusRead { case queue, goal, history }
    @Published private(set) var disconnectedReads: Set<StatusRead> = []
    private func setDisconnected(_ value: Bool, for read: StatusRead) {
        guard disconnectedReads.contains(read) != value else { return }
        if value { disconnectedReads.insert(read) } else { disconnectedReads.remove(read) }
    }

    private var queueReading = false
    private var queueRevision = 0
    func refreshQueue(app: AppModel, thread: String) async {
        guard !queueReading, !queueUpdating else { return }
        queueReading = true
        let revision = queueRevision
        defer { queueReading = false }
        do {
            let snapshot = try await app.request(["op": "queue_list", "thread": thread], as: QueueSnapshot.self)
            guard revision == queueRevision, !queueUpdating else { return }
            setDisconnected(false, for: .queue)
            if queuedMessages != snapshot.messages { queuedMessages = snapshot.messages }
            if queueError != nil { queueError = nil }
        } catch is CancellationError { }
        catch is CodexTransportDisconnected {
            setDisconnected(true, for: .queue)
            queueError = nil
        }
        catch let error as ProtocolCompatibilityError {
            setDisconnected(false, for: .queue)
            if queueError != error.localizedDescription { queueError = error.localizedDescription }
        }
        catch { setDisconnected(false, for: .queue); if queueError != "队列状态待刷新" { queueError = "队列状态待刷新" } }
    }
    @discardableResult
    func manageQueue(_ message: QueuedMessage, action: String, text: String? = nil, app: AppModel, thread: String) async -> Bool {
        guard !queueUpdating else { return false }
        queueUpdating = true; queueRevision += 1
        var fields = ["op": "queue_manage", "thread": thread, "id": message.id, "action": action, "requestID": UUID().uuidString]
        if let text { fields["text"] = text }
        var succeeded = false
        do {
            _ = try await app.request(fields, as: NoteResult.self)
            if action == "edit", let text, let index = queuedMessages.firstIndex(where: { $0.id == message.id }) {
                queuedMessages[index].text = text
            } else { queuedMessages.removeAll { $0.id == message.id } }
            succeeded = true
        } catch { self.error = error.localizedDescription }
        queueUpdating = false
        await refreshQueue(app: app, thread: thread)
        return succeeded
    }
    @Published var loading = true
    @Published var loadingOlder = false
    @Published var historyLoadStarted: Date?
    @Published var historyPagesReceived = 0
    @Published var olderHistoryError: String?

    func applyActivity(_ running: Bool) {
        if busy && !running && !unreadCompletion { unreadCompletion = true }
        if running && unreadCompletion { unreadCompletion = false }
        if busy != running { busy = running }
    }
    @Published var sending = false
    @Published var draft = ""
    @Published var goalMode = false
    @Published var goal: ThreadGoal?
    @Published var updatingGoal = false
    private var readingGoal = false
    private var goalRevision = 0
    @Published var goalRefreshFailed = false
    @Published var goalError: String?
    func refreshGoal(app: AppModel, thread: String) async {
        guard !readingGoal, !updatingGoal else { return }
        readingGoal = true
        let revision = goalRevision
        defer { readingGoal = false }
        do {
            let result = try await app.request(["op": "goal_get", "thread": thread], as: GoalResult.self)
            if !updatingGoal && revision == goalRevision {
                setDisconnected(false, for: .goal)
                if goal != result.goal { goal = result.goal }
                if goalRefreshFailed { goalRefreshFailed = false }
                if goalError != nil { goalError = nil }
            }
        } catch is CancellationError { }
        catch is CodexTransportDisconnected {
            setDisconnected(true, for: .goal)
            goalError = nil
        }
        catch { setDisconnected(false, for: .goal); if !goalRefreshFailed { goalRefreshFailed = true }; if goalError != error.localizedDescription { goalError = error.localizedDescription } }
    }
    func updateGoal(app: AppModel, thread: String, fields: [String: String]) async {
        guard !updatingGoal else { return }
        updatingGoal = true
        goalRevision += 1
        do {
            var args = ["op": "goal_set", "thread": thread, "requestID": UUID().uuidString]
            args.merge(fields) { _, new in new }
            _ = try await app.request(args, as: NoteResult.self)
            // Read authoritative state before enabling another mutation.
            let result = try await app.request(["op": "goal_get", "thread": thread], as: GoalResult.self)
            goal = result.goal
            goalRefreshFailed = false; goalError = nil
        } catch { self.error = error.localizedDescription }
        updatingGoal = false
    }
    @Published var usage: UsageSnapshot?
    @Published var usageError: String?
    @Published var usageContextIsCached = false
    private var usageChecked = Date.distantPast
    private var readingUsage = false
    func refreshUsage(app: AppModel, thread: String, force: Bool = false) async {
        guard !readingUsage, force || Date().timeIntervalSince(usageChecked) > 30 else { return }
        readingUsage = true
        defer { readingUsage = false; usageChecked = Date() }
        do {
            let incoming = try await app.request(["op": "usage", "thread": thread], as: UsageSnapshot.self)
            usageContextIsCached = incoming.context?.fraction == nil && usage?.context?.fraction != nil
            usage = UsageSnapshot(context: usageContextIsCached ? usage?.context : incoming.context,
                                  windows: incoming.windows, error: incoming.error)
            usageError = nil
        } catch { usageContextIsCached = usage?.context?.fraction != nil; usageError = "用量暂不可用，请稍后刷新。" }
    }
    @Published var photos: [PendingPhoto] = []
    @Published var settings = ComposerSettings()
    @Published var serverSettings = ComposerSettings()
    private var permissionRevision = 0
    @Published var permissionError: String?
    @Published var updatingPermission = false
    @Published var syncWarnings: [String] = []
    func refreshPermission(app: AppModel, thread: String) async {
        guard !updatingPermission else { return }
        let revision = permissionRevision
        do {
            let result = try await app.request(["op": "permission", "thread": thread], as: PermissionSnapshot.self)
            guard !updatingPermission, revision == permissionRevision else { return }
            serverSettings.permission = result.permission
            settings.permission = nil
            app.saveSettings(settings, thread: thread)
            permissionError = result.permission == nil ? "当前权限无法对应到这三个预设，请选择后保存" : nil
        } catch {
            guard !updatingPermission, revision == permissionRevision else { return }
            permissionError = "权限读取失败：" + error.localizedDescription
        }
    }
    func selectPermission(_ permission: String, app: AppModel, thread: String) async {
        guard !updatingPermission else { return }
        updatingPermission = true; permissionRevision &+= 1
        defer { updatingPermission = false }
        do {
            let result = try await app.request(["op": "permission_set", "thread": thread, "permission": permission, "requestID": UUID().uuidString], as: PermissionSnapshot.self)
            guard result.permission == permission else { throw PocketError("服务器未确认所选权限，请刷新确认") }
            serverSettings.permission = permission; settings.permission = nil
            app.saveSettings(settings, thread: thread); permissionError = nil
        } catch { permissionError = "权限未保存：" + error.localizedDescription }
    }
    @Published private(set) var updatingModelSettings = false
    private var pendingModelSettings: ComposerSettings?
    private var modelSettingsRevision = 0
    func selectModelSettings(_ value: ComposerSettings, app: AppModel, thread: String) {
        modelSettingsRevision &+= 1
        settings.model = value.model; settings.effort = value.effort; settings.tier = value.tier
        pendingModelSettings = value
        guard !updatingModelSettings else { return }
        updatingModelSettings = true
        Task {
            // Serialize writes and coalesce slider movement; never let an older
            // network response overwrite the most recent selection.
            while pendingModelSettings != nil {
                try? await Task.sleep(for: .milliseconds(180))
                guard let next = pendingModelSettings else { break }
                pendingModelSettings = nil
                var fields = ["op": "model_settings", "thread": thread, "model": next.model,
                              "effort": next.effort, "tier": next.tier, "requestID": UUID().uuidString]
                if let activeTurn { fields["expectedTurnID"] = activeTurn }
                do {
                    let result = try await app.request(fields, as: ModelSettingsResult.self)
                    serverSettings.model = result.model
                    serverSettings.effort = result.effort
                    serverSettings.tier = result.tier
                    if pendingModelSettings == nil { notice = result.note }
                } catch {
                    if pendingModelSettings == nil { self.error = "模型设置未同步：" + error.localizedDescription }
                }
            }
            settings.model = ""; settings.effort = ""; settings.tier = ""
            app.saveSettings(settings, thread: thread)
            modelSettingsRevision &+= 1
            updatingModelSettings = false
        }
    }
    var effectiveSettings: ComposerSettings {
        var value = settings
        if value.permission == nil { value.permission = serverSettings.permission }
        if value.model.isEmpty { value.model = serverSettings.model }
        if value.effort.isEmpty { value.effort = serverSettings.effort }
        if value.tier.isEmpty { value.tier = serverSettings.tier }
        return value
    }
    func prepareModelOverride() {
        // Explicit speed/effort choices require a model in the server schema.
        if settings.model.isEmpty { settings.model = serverSettings.model }
    }
    @Published var error: String?
    @Published var refreshError: String?
    @Published var notice: String?
    @Published var followLatest = true
    @Published var steerDraft = false
    @Published var answeringQuestion = false
    var questionReply: QuestionReplyDraft?
    @Published var showAll = false
    private var pendingSendNotice: (text: String, knownIDs: Set<String>, notice: String)?
    @Published private(set) var showingCachedHistory = false
    private var attemptedCacheRestore = false
    private var restoredItemIDs = Set<String>()
    private var needsCacheValidation = false
    func restoreCachedHistory(app: AppModel, thread: String) async {
        guard !attemptedCacheRestore else { return }
        attemptedCacheRestore = true
        guard items.isEmpty else { return }
        let scope = app.documentScope(thread: thread)
        guard let page = await HistoryDiskCache.shared.read(scope: scope) else { return }
        guard items.isEmpty, scope == app.documentScope(thread: thread), !Task.isCancelled else { return }
        needsCacheValidation = true
        items = page.items; nextCursor = page.nextCursor; turnTimes = page.turnTimes
        networkStatuses = Array((page.networkStatuses ?? []).suffix(3))
        restoredItemIDs = Set(page.items.map(\.id))
        showingCachedHistory = true; loading = false
    }
    private func readHistoryPage(app: AppModel, thread: String, cursor: String?) async throws -> HistoryPage {
        let scope = app.documentScope(thread: thread)
        let epoch = await HistoryDiskCache.shared.epoch()
        var args = ["op": "history_v2", "thread": thread]
        if let cursor { args["cursor"] = cursor }
        let page = try await app.request(args, as: HistoryPage.self)
        try Task.checkCancellation()
        await HistoryDiskCache.shared.write(CachedHistoryPage(page), scope: scope, cursor: cursor, epoch: epoch)
        return page
    }
    // Replace a validated page range, including deleted/reordered cached items,
    // while preserving earlier/later pages outside the server response.
    nonisolated static func reconcileCachedPage(existing: [TranscriptItem], staleIDs: Set<String>, fresh: [TranscriptItem], older: Bool) -> [TranscriptItem] {
        let freshIDs = Set(fresh.map(\.id))
        guard let first = existing.firstIndex(where: { staleIDs.contains($0.id) }) else {
            return older ? fresh + existing.filter { !freshIDs.contains($0.id) } : fresh
        }
        let prefix = existing[..<first].filter { !freshIDs.contains($0.id) }
        let suffix = existing[first...].filter { !staleIDs.contains($0.id) && !freshIDs.contains($0.id) }
        return prefix + fresh + suffix
    }
    private var refreshing = false
    private var initializedCursor = false
    private var boundaryRemainder: [TranscriptItem] = []
    var updateMarker: String { String(visibleRevision) + ":" + approvals.map(\.id).joined(separator: ",") + ":" + (activeTurn ?? "") }

    // Polling can contain only a subset of live items. Update them in place;
    // moving every returned item to the end reorders user messages and replies.
    static func mergeLatest(existing: [TranscriptItem], incoming: [TranscriptItem]) -> [TranscriptItem] {
        // Most polls update known IDs and append a new suffix. Index that path
        // once; preserve the established insertion algorithm for late events.
        var positions: [String: Int] = [:]
        for (index, item) in existing.enumerated() where positions[item.id] == nil {
            positions[item.id] = index
        }
        var encounteredNew = false
        var needsInsertion = false
        for item in incoming {
            if positions[item.id] == nil { encounteredNew = true }
            else if encounteredNew { needsInsertion = true; break }
        }
        if !needsInsertion {
            var result = existing
            result.reserveCapacity(existing.count + incoming.count)
            for item in incoming {
                if let position = positions[item.id] {
                    if result[position] != item { result[position] = item }
                } else {
                    positions[item.id] = result.count
                    result.append(item)
                }
            }
            return result
        }
        var result = existing
        for (index, item) in incoming.enumerated() {
            if let position = result.firstIndex(where: { $0.id == item.id }) {
                result[position] = item
            } else if let next = incoming.dropFirst(index + 1).first(where: { candidate in
                result.contains(where: { $0.id == candidate.id })
            }), let position = result.firstIndex(where: { $0.id == next.id }) {
                result.insert(item, at: position)
            } else {
                result.append(item)
            }
        }
        return result
    }

    // Count readable conversation content, not hidden command/reasoning events.
    // A question reply is part of an existing exchange, not its starting prompt.
    static func historyStart(_ items: [TranscriptItem], minimumContent: Int,
                             excluding existingIDs: Set<String> = []) -> Int? {
        var count = 0
        for index in items.indices.reversed() {
            let item = items[index]
            guard !existingIDs.contains(item.id) else { continue }
            if item.role == "user" || item.role == "assistant" || !item.images.isEmpty { count += 1 }
            if count >= minimumContent && item.role == "user" &&
                !item.isQuestionReply { return index }
        }
        return nil
    }

    static func needsPromptBoundary(_ items: [TranscriptItem], excluding existingIDs: Set<String> = []) -> Bool {
        historyStart(items, minimumContent: 1, excluding: existingIDs) == nil
    }

    func traceHistory(_ event: String) {
        #if DEBUG
        let url = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("history-diagnostic.log")
        let line = "\(Date()) \(event) items=\(items.count) cursor=\(nextCursor != nil) loadingOlder=\(loadingOlder) refreshing=\(refreshing)\n"
        var data = (try? Data(contentsOf: url)) ?? Data()
        if data.count > 32000 { data = Data(data.suffix(16000)) }
        data.append(Data(line.utf8))
        try? data.write(to: url, options: .atomic)
        #endif
    }

    private func mergeTimings(_ incoming: [String: TurnTiming]) {
        guard incoming.contains(where: { turnTimes[$0.key] != $0.value }) else { return }
        turnTimes.merge(incoming) { _, new in new }
    }

    func refresh(app: AppModel, thread: String, older: Bool = false) async {
        // A user pagination request must survive an in-flight polling refresh.
        if older {
            traceHistory("older requested")
            guard !loadingOlder else { return }
            loadingOlder = true
            historyLoadStarted = Date()
            historyPagesReceived = 0
            olderHistoryError = nil
            while refreshing {
                do { try await Task.sleep(for: .milliseconds(50)) }
                catch { loadingOlder = false; historyLoadStarted = nil; return }
            }
            guard nextCursor != nil else { loadingOlder = false; historyLoadStarted = nil; return }
        } else if refreshing || loadingOlder { return }
        refreshing = true
        let settingsRevision = modelSettingsRevision
        defer { refreshing = false; if loading { loading = false }; if older { loadingOlder = false; historyLoadStarted = nil } }
        if older { loadingOlder = true }
        do {
            let requestedCursor = older ? nextCursor : nil
            var cachedOlderIDs = Set<String>()
            var cachedPageIDs = Set<String>()
            if older, let requestedCursor, let cached = await HistoryDiskCache.shared.read(scope: app.documentScope(thread: thread), cursor: requestedCursor) {
                cachedPageIDs = Set(cached.items.map(\.id))
                let ids = Set(items.map(\.id))
                let added = cached.items.filter { !ids.contains($0.id) }
                cachedOlderIDs = Set(added.map(\.id))
                if !added.isEmpty {
                    var transaction = Transaction(); transaction.disablesAnimations = true
                    withTransaction(transaction) { items = added + items }
                }
                nextCursor = cached.nextCursor; mergeTimings(cached.turnTimes)
            }
            guard app.connected else {
                if older && cachedOlderIDs.isEmpty { olderHistoryError = "本机没有这一段记录，连接服务器后可继续加载。" }
                return
            }
            let page: HistoryPage
            do { page = try await readHistoryPage(app: app, thread: thread, cursor: requestedCursor) }
            catch {
                if !cachedOlderIDs.isEmpty { showingCachedHistory = true; return }
                throw error
            }
            if older { historyPagesReceived += 1 }
            // Publish task state before optional older-page completion; a long
            // transcript must not hide the running indicator in the meantime.
            if !older {
                applyActivity(page.busy ?? (page.activeTurn != nil))
                if networkStatus != page.networkStatus { networkStatus = page.networkStatus }
                let recent = Array((page.networkStatuses ?? page.networkStatus.map { [$0] } ?? []).suffix(3))
                if networkStatuses != recent { networkStatuses = recent }
            }
            if older { traceHistory("page received count=\(page.items.count)") }
            var pageItems = page.items + (older ? boundaryRemainder : [])
            var boundaryCursor = page.nextCursor
            // Only complete the initial/older page boundary. Normal polling must
            // never refetch history just because its newest page starts mid-turn.
            if older || !initializedCursor {
                // Paint the newest page immediately instead of blocking the
                // entire screen while searching through tool-heavy turns.
                if !older && items.isEmpty { items = pageItems; loading = false }
                var visited = Set<String>()
                while Self.historyStart(pageItems, minimumContent: older ? 12 : 1,
                                        excluding: older ? Set(items.map(\.id)).subtracting(cachedOlderIDs) : []) == nil, let cursor = boundaryCursor,
                      visited.count < 12, visited.insert(cursor).inserted {
                    try Task.checkCancellation()
                    let previous: HistoryPage
                    do {
                        previous = try await readHistoryPage(app: app, thread: thread, cursor: cursor)
                    } catch is CancellationError { throw CancellationError() }
                    catch {
                        // Keep the successfully fetched page and its cursor.
                        // Optional prompt completion must not discard that page.
                        break
                    }
                    mergeTimings(previous.turnTimes ?? [:])
                    if older { historyPagesReceived += 1 }
                    let known = Set(pageItems.map(\.id))
                    pageItems = previous.items.filter { !known.contains($0.id) } + pageItems
                    boundaryCursor = previous.nextCursor
                }
            }
            if older || !initializedCursor {
                if boundaryCursor != nil, let start = Self.historyStart(pageItems, minimumContent: older ? 12 : 1,
                                                                       excluding: older ? Set(items.map(\.id)).subtracting(cachedOlderIDs) : []) {
                    boundaryRemainder = Array(pageItems[..<start])
                    pageItems = Array(pageItems[start...])
                } else { boundaryRemainder = [] }
            }
            mergeTimings(page.turnTimes ?? [:])
            if older {
                let existing = Set(items.map(\.id))
                let merged = cachedPageIDs.isEmpty ? pageItems.filter { !existing.contains($0.id) } + items
                    : Self.reconcileCachedPage(existing: items, staleIDs: cachedPageIDs, fresh: pageItems, older: true)
                if merged != items {
                    var transaction = Transaction()
                    transaction.disablesAnimations = true
                    withTransaction(transaction) { items = merged }
                }
                nextCursor = boundaryCursor
                traceHistory("older merged")
            } else {
                let hiddenIDs = Set(boundaryRemainder.map(\.id))
                let merged = needsCacheValidation && boundaryCursor == nil ? pageItems : restoredItemIDs.isEmpty
                    ? Self.mergeLatest(existing: items.filter { !hiddenIDs.contains($0.id) }, incoming: pageItems.filter { !hiddenIDs.contains($0.id) })
                    : Self.reconcileCachedPage(existing: items, staleIDs: restoredItemIDs, fresh: pageItems, older: false)
                restoredItemIDs.removeAll(); needsCacheValidation = false; showingCachedHistory = false
                if merged != items { items = merged }
                if !initializedCursor { nextCursor = boundaryCursor; initializedCursor = true }
                var current = ComposerSettings()
                current.permission = serverSettings.permission
                current.model = page.model ?? serverSettings.model
                current.effort = page.reasoningEffort ?? serverSettings.effort
                current.tier = page.serviceTier ?? serverSettings.tier
                if !updatingModelSettings && settingsRevision == modelSettingsRevision && current != serverSettings { serverSettings = current }
                if approvals != (page.approvals) { approvals = page.approvals }
                if activeTurn != (page.activeTurn) { activeTurn = page.activeTurn }
                if controllable != (page.controllable) { controllable = page.controllable }
                if resumable != (page.resumable ?? false) { resumable = page.resumable ?? false }
                let nowBusy = page.busy ?? (page.activeTurn != nil)
                applyActivity(nowBusy)
                if connectionMode != (page.mode) { connectionMode = page.mode }
                if queuedCount != (page.queuedCount ?? 0) { queuedCount = page.queuedCount ?? 0 }
                // Clear transport acknowledgements only when this submitted message
                // is visible in authoritative history, not merely when the queue is empty.
                if let pending = pendingSendNotice,
                   page.items.contains(where: { $0.role == "user" && $0.text == pending.text && !pending.knownIDs.contains($0.id) }) {
                    if notice == pending.notice { notice = nil }
                    pendingSendNotice = nil
                }
            }
            if syncWarnings != (page.warnings ?? []) { syncWarnings = page.warnings ?? [] }
            setDisconnected(false, for: .history)
            if refreshError != nil { refreshError = nil }
        } catch is CancellationError {
            // Leaving the chat or cancelling a refresh is not a server error.
        } catch {
            if error is CodexTransportDisconnected && !older {
                setDisconnected(true, for: .history)
                refreshError = nil
            } else if older { olderHistoryError = "更早记录暂未加载成功，请重试。" }
            else { refreshError = error.localizedDescription }
        }
    }
    func resume(app: AppModel, thread: String) async {
        guard resumable, !resuming else { return }
        resuming = true
        defer { resuming = false }
        do {
            let result = try await app.request(["op": "resume_thread", "thread": thread,
                                                "requestID": UUID().uuidString], as: NoteResult.self)
            notice = result.note
            await refresh(app: app, thread: thread)
        } catch { self.error = error.localizedDescription }
    }
    // Owned by the conversation, independently of ChatView and its polling tasks.
    @discardableResult
    func send(app: AppModel, thread: String) -> Task<Void, Never>? {
        guard app.connected else { error = "连接服务器后即可发送消息。"; return nil }
        guard !updatingModelSettings, !sending, !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !photos.isEmpty else { return nil }
        let sentText = draft
        let sentPhotos = photos
        let reply = answeringQuestion ? questionReply : nil
        let wireText: String
        do { wireText = try reply?.message(answer: sentText) ?? sentText }
        catch { self.error = error.localizedDescription; return nil }

        let knownIDs = Set(items.lazy.filter { $0.role == "user" && $0.text == wireText }.map(\.id))
        var args = ["op": "turn", "thread": thread, "text": wireText, "requestID": UUID().uuidString,
                    "sendMode": (steerDraft || answeringQuestion) ? "steer" : "queue"]
        if !(busy && connectionMode == "shared") { args.merge(settings.requestFields) { _, new in new } }
        sending = true
        error = nil
        followLatest = true
        let scope = app.documentScope(thread: thread)
        // Give an in-flight SSH write time to finish when the user leaves the app.
        // Expiration releases the iOS assertion; it never replays the write.
        var backgroundID: UIBackgroundTaskIdentifier = .invalid
        func endBackgroundTime() {
            guard backgroundID != .invalid else { return }
            UIApplication.shared.endBackgroundTask(backgroundID)
            backgroundID = .invalid
        }
        backgroundID = UIApplication.shared.beginBackgroundTask(withName: "Send chat message") { endBackgroundTime() }
        return Task {
            defer { sending = false; endBackgroundTime() }
            do {
                var tokens: [String] = []
                for photo in sentPhotos { tokens.append(try await app.upload(photo.jpeg)) }
                guard app.connected, scope == app.documentScope(thread: thread) else { throw CancellationError() }
                args["photos"] = String(decoding: try JSONEncoder().encode(tokens), as: UTF8.self)
                let result = try await app.request(args, as: NoteResult.self)
                if draft == sentText && questionReply == reply { draft = ""; answeringQuestion = false; questionReply = nil }
                let sentIDs = Set(sentPhotos.map(\.id))
                photos.removeAll { sentIDs.contains($0.id) }
                if !items.contains(where: { $0.role == "user" && $0.text == wireText && !knownIDs.contains($0.id) }) {
                    notice = result.note
                    pendingSendNotice = (wireText, knownIDs, result.note)
                }
                // The visible chat already polls history and the queue; leaving it
                // must not reset its reading position or prolong the send spinner.
            } catch {
                self.error = error.localizedDescription + "\n请先查看原聊天确认发送结果，草稿已保留。"
            }
        }
    }
    func addPhoto(_ data: Data) throws {
        guard photos.count < 6, let image = UIImage(data: data) else { throw PocketError("最多添加 6 张可解码的图片") }
        let maxSide: CGFloat = 2048
        let ratio = min(1, maxSide / max(image.size.width, image.size.height))
        let size = CGSize(width: image.size.width * ratio, height: image.size.height * ratio)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let resized = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        guard let jpeg = resized.jpegData(compressionQuality: 0.8), jpeg.count <= 8_000_000 else {
            throw PocketError("图片压缩后仍超过 8 MB")
        }
        photos.append(PendingPhoto(jpeg: jpeg))
    }
}
