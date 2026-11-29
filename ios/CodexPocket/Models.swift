import Foundation

struct ServerProfile: Codable {
    var host = ""
    var port = "22"
    var username = ""
    var hostPublicKey = ""
    var auth = "key"
    var bridgePath = "~/.local/lib/codex-pocket/bridge.py"
    static func load() -> Self {
        guard let data = UserDefaults.standard.data(forKey: "server"),
              let profile = try? JSONDecoder().decode(Self.self, from: data) else { return Self() }
        return profile
    }
    func save() throws { UserDefaults.standard.set(try JSONEncoder().encode(self), forKey: "server") }
}
struct SavedServer: Codable, Identifiable {
    var id = UUID()
    var name = ""
    var profile = ServerProfile()
    var displayName: String {
        let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return title.isEmpty ? (profile.host.isEmpty ? "未命名服务器" : profile.host) : title
    }
}

struct ServerLibrary: Codable {
    var servers: [SavedServer]
    var selectedID: UUID
    static func load(defaults: UserDefaults = .standard) -> Self {
        if let data = defaults.data(forKey: "serverLibrary"),
           var library = try? JSONDecoder().decode(Self.self, from: data),
           let first = library.servers.first {
            if !library.servers.contains(where: { $0.id == library.selectedID }) {
                library.selectedID = first.id
            }
            return library
        }
        let legacy = defaults.data(forKey: "server").flatMap { try? JSONDecoder().decode(ServerProfile.self, from: $0) }
        let first = SavedServer(profile: legacy ?? ServerProfile())
        return Self(servers: [first], selectedID: first.id)
    }
    func save(defaults: UserDefaults = .standard) throws {
        defaults.set(try JSONEncoder().encode(self), forKey: "serverLibrary")
    }
}

struct Pane: Decodable, Identifiable {
    let id: String
    let session: String
    let command: String
    let managed: Bool
}
struct ThreadSummary: Codable, Identifiable, Hashable {
    let id: String
    let title: String
    let cwd: String
    var updatedAt: Double? = nil
    var projectName: String { URL(fileURLWithPath: cwd).lastPathComponent }

    // Preserve server order and prefer the first copy of each ID. Titles are
    // not unique: distinct threads can legitimately use the same name.
    static func unique(_ threads: [Self]) -> [Self] {
        var seen = Set<String>()
        return threads.filter { seen.insert($0.id).inserted }
    }
}
struct ThreadActivityPage: Decodable {
    let states: [String: Bool]
    let nextCursor: String?
}
struct ImageReference: Codable, Identifiable, Hashable {
    let id: String
    let source: String
    let local: Bool
    var sourceLink: String? = nil
}
struct TranscriptItem: Codable, Identifiable, Equatable {
    struct BodyBlock: Codable, Equatable {
        let text: String?
        let imageID: String?
    }
    let id: String
    let kind: String
    let turnID: String
    let role: String
    let title: String
    let text: String
    let detail: String
    let images: [ImageReference]
    let importance: String
    let status: String
    var startedAtMs: Double? = nil
    var completedAtMs: Double? = nil
    var questions: [AsyncQuestion]? = nil
    var bodyBlocks: [BodyBlock]? = nil
    var isQuestionReply: Bool { role == "user" && text.contains("<send_user_message_question_reply>") }
    var displayText: String {
        guard role == "user" else { return text }
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let start = "<send_user_message_question_reply>"
        let end = "</send_user_message_question_reply>"
        guard let a = text.range(of: start), let b = text.range(of: end, range: a.upperBound..<text.endIndex),
              let data = String(text[a.upperBound..<b.lowerBound]).data(using: .utf8),
              let replies = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return text }
        let answers = replies.compactMap { $0["answer"] as? String }.joined(separator: "\n\n")
        guard !answers.isEmpty else { return text }
        return (String(text[..<a.lowerBound]) + answers + String(text[b.upperBound...])).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    var isConversationContent: Bool { kind == "networkStatus" || role == "user" || role == "assistant" || !images.isEmpty || !(questions ?? []).isEmpty }
    var alwaysVisible: Bool { importance != "collapsed" || !images.isEmpty }
}
struct AsyncQuestion: Codable, Equatable {
    let title: String
    let options: [String]?
}
struct TimelineRow: Identifiable {
    let id: String
    let items: [TranscriptItem]
    var startsTurn = false
    var isGroup: Bool { items.count > 1 || (items.first?.importance == "collapsed" && items.first?.images.isEmpty == true) }
    static func build(_ items: [TranscriptItem], showAll: Bool) -> [Self] {
        var rows: [Self] = []
        var pending: [TranscriptItem] = []
        func flush() {
            if let first = pending.first {
                rows.append(Self(id: "activity-" + first.id, items: pending))
                pending.removeAll()
            }
        }
        for item in items {
            if pending.last?.turnID != item.turnID { flush() }
            if showAll || item.alwaysVisible { flush(); rows.append(Self(id: item.id, items: [item])) }
            else { pending.append(item) }
        }
        flush()
        var seenTurns = Set<String>()
        for index in rows.indices {
            if let first = rows[index].items.first, first.role != "user", !first.turnID.isEmpty {
                rows[index].startsTurn = seenTurns.insert(first.turnID).inserted
            }
        }
        return rows
    }
}
struct JSONValue: Codable {
    let value: Any
    init(_ value: Any) { self.value = value }
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { value = NSNull() }
        else if let v = try? c.decode(Bool.self) { value = v }
        else if let v = try? c.decode(String.self) { value = v }
        else if let v = try? c.decode(Double.self) { value = v }
        else if let v = try? c.decode([String: JSONValue].self) { value = v.mapValues(\.value) }
        else if let v = try? c.decode([JSONValue].self) { value = v.map(\.value) }
        else { throw PocketError("无法解析服务器数据") }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch value {
        case let v as String: try c.encode(v)
        case let v as Bool: try c.encode(v)
        case let v as Double: try c.encode(v)
        case let v as [String: Any]: try c.encode(v.mapValues { JSONValue($0) })
        case let v as [Any]: try c.encode(v.map { JSONValue($0) })
        default: try c.encodeNil()
        }
    }
}
struct ApprovalRequest: Decodable, Identifiable, Equatable {
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.id == rhs.id && lhs.threadID == rhs.threadID && lhs.method == rhs.method &&
        NSDictionary(dictionary: lhs.dictionary).isEqual(to: rhs.dictionary)
    }
    let id: String
    let threadID: String
    let method: String
    let params: [String: JSONValue]
    var dictionary: [String: Any] { params.mapValues(\.value) }
    var isQuestion: Bool { method == "item/tool/requestUserInput" }
    var supported: Bool {
        isQuestion || ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].contains(method)
    }
    var questions: [InputQuestion] {
        (dictionary["questions"] as? [[String: Any]] ?? []).compactMap { q in
            guard let id = q["id"] as? String, let question = q["question"] as? String else { return nil }
            return InputQuestion(id: id, title: q["header"] as? String ?? "需要你的回答", question: question, isSecret: q["isSecret"] as? Bool ?? false,
                                 options: (q["options"] as? [[String: Any]] ?? []).compactMap { option in
                                     guard let label = option["label"] as? String else { return nil }
                                     return InputOption(label: label, description: option["description"] as? String ?? "")
                                 })
        }
    }
    var command: String? { dictionary["command"] as? String }
    var summary: String {
        dictionary["reason"] as? String ?? dictionary["command"] as? String ?? "Codex 请求确认后继续。"
    }
}
struct InputQuestion: Identifiable {
    let id: String
    let title: String
    let question: String
    let isSecret: Bool
    let options: [InputOption]
}
struct InputOption: Identifiable {
    let label: String
    let description: String
    var id: String { label }
}
struct ModelOption: Codable, Identifiable {
    let id: String
    let model: String
    let displayName: String
    let description: String
    let defaultReasoningEffort: String
    let supportedReasoningEfforts: [EffortOption]
    let serviceTiers: [TierOption]?
    let inputModalities: [String]?
    var speedPresets: [TierOption] {
        var seen: Set<String> = ["default"]
        return (serviceTiers ?? []).filter { !$0.id.isEmpty && seen.insert($0.id).inserted }
    }
    func speedPreset(_ id: String) -> TierOption? {
        guard id != "default", !id.isEmpty else { return nil }
        return serviceTiers?.first { $0.id == id }
    }
    var supportsImages: Bool { inputModalities?.contains("image") ?? true }
}
struct EffortOption: Codable, Identifiable {
    let reasoningEffort: String
    let description: String
    var id: String { reasoningEffort }
}
struct TierOption: Codable, Identifiable {
    let id: String
    let name: String
    let description: String
    private var speedKind: String {
        let keys = [id, name].map { $0.lowercased().filter(\.isLetter) }
        if keys.contains("ultrafast") { return "ultrafast" }
        if keys.contains("priority") || keys.contains("fast") { return "fast" }
        return ""
    }
    var speedLabel: String {
        switch speedKind {
        case "ultrafast": return "超快"
        case "fast": return "快速"
        default: return name
        }
    }
    var speedIcon: String { speedKind == "ultrafast" ? "bolt.horizontal.fill" : "bolt.fill" }
}
struct ComposerSettings: Codable, Equatable {
    var model = ""
    var effort = ""
    var tier = ""
    var permission: String? = nil
    var requestFields: [String: String] {
        ["model": model, "effort": effort, "tier": tier, "permission": permission ?? ""].filter { !$0.value.isEmpty }
    }
}
struct ModelSettingsResult: Decodable {
    let note: String
    let model: String
    let effort: String
    let tier: String
}
struct PendingPhoto: Identifiable {
    let id = UUID()
    let jpeg: Data
}
struct BridgeEnvelope<T: Decodable>: Decodable {
    let data: T
    private enum CodingKeys: String, CodingKey { case protocolVersion, ok, data, error, errorCode }
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        // Validate before decoding data, within the same decoder pass. Missing
        // version denotes the original v1 bridge; additive keys remain allowed.
        if let version = try fields.decodeIfPresent(Int.self, forKey: .protocolVersion), version != 1 {
            throw ProtocolCompatibilityError(message: "App 与服务器适配程序版本不兼容，请更新 App 和服务器适配程序")
        }
        let error = try fields.decodeIfPresent(String.self, forKey: .error)
        if try fields.decodeIfPresent(String.self, forKey: .errorCode) == "protocol_incompatible" {
            throw ProtocolCompatibilityError(message: error ?? "Codex 接口已变化，需更新服务器适配程序")
        }
        guard try fields.decode(Bool.self, forKey: .ok) else {
            let message = error ?? "服务器操作失败"
            let detail = (try? JSONDecoder().decode([String: String].self, from: Data(message.utf8)))?["message"]
            if (detail ?? message) == "Codex transport disconnected" { throw CodexTransportDisconnected() }
            throw PocketError(message)
        }
        data = try fields.decode(T.self, forKey: .data)
    }
}
struct ProtocolCompatibilityError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}
struct ServerStatus: Decodable { let version: String; let queue: Bool; let panes: [Pane] }
struct PanesResult: Decodable { let panes: [Pane] }
struct ThreadsResult: Decodable { let threads: [ThreadSummary]; let nextCursor: String?; let projectNames: [String: String]? }
struct TurnTiming: Codable, Equatable {
    let startedAt: Double?
    let completedAt: Double?
    let durationMs: Double?
    let status: String?
}
struct QueuedMessage: Decodable, Equatable, Identifiable {
    let id: String
    var text: String
    var attachmentCount: Int
    var uncertain: Bool
}
struct QueueSnapshot: Decodable {
    let messages: [QueuedMessage]
    private struct Entry: Decodable {
        struct Input: Decodable { let type: String; var text: String? }
        let id: String
        var input: [Input]
        var state: String?
        func card(held: Bool) -> QueuedMessage {
            QueuedMessage(id: held ? "held:" + id : id,
                text: input.filter { $0.type == "text" }.compactMap(\.text).joined(separator: "\n"),
                attachmentCount: input.filter { $0.type != "text" }.count, uncertain: held)
        }
    }
    private enum CodingKeys: String, CodingKey { case messages, data, held }
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if let messages = try container.decodeIfPresent([QueuedMessage].self, forKey: .messages) { self.messages = messages }
        else {
            self.messages = try container.decode([Entry].self, forKey: .data).map { $0.card(held: false) } +
                (container.decodeIfPresent([Entry].self, forKey: .held) ?? []).map { $0.card(held: true) }
        }
    }
}

struct NetworkStatus: Codable, Equatable, Identifiable {
    var eventID: String? = nil
    var id: String { eventID ?? turnID + ":" + String(attempt ?? 0) + ":" + message }
    let turnID: String
    let message: String
    let retrying: Bool
    var attempt: Int? = nil
    var afterItemID: String? = nil
    var beforeItemID: String? = nil
    var occurredAtMs: Double? = nil

    /// Keep server item order intact. An event outside the loaded window stays
    /// hidden until its neighbouring item/turn is loaded, never in a footer.
    static func interleaving(_ items: [TranscriptItem], events: [Self], currentID: String?) -> [TranscriptItem] {
        var slots: [Int: [TranscriptItem]] = [:]
        let indices = Dictionary(items.enumerated().map { ($0.element.id, $0.offset) }, uniquingKeysWith: { first, _ in first })
        for event in events.suffix(3) {
            let slot: Int?
            if let before = event.beforeItemID, let index = indices[before] { slot = index }
            else if let after = event.afterItemID, let index = indices[after] { slot = index + 1 }
            else if event.beforeItemID != nil || event.afterItemID != nil { slot = nil }
            else if let index = items.lastIndex(where: { $0.turnID == event.turnID }) {
                // Persisted turn errors occur at the end of that server turn.
                // An unanchored historical retry cannot safely be placed at turn end.
                // A currently pending retry has no later progress yet.
                slot = event.retrying && event.id != currentID ? nil : index + 1
            } else { slot = nil }
            guard let slot else { continue }
            let title = event.id == currentID ? (event.retrying ? "正在重新连接" : "模型网络连接中断") : ""
            slots[slot, default: []].append(TranscriptItem(id: "network:" + event.id, kind: "networkStatus", turnID: event.turnID,
                role: "activity", title: title, text: event.message, detail: "", images: [], importance: "visible", status: "",
                startedAtMs: event.occurredAtMs))
        }
        var result: [TranscriptItem] = []
        for index in 0...items.count {
            result.append(contentsOf: slots[index] ?? [])
            if index < items.count { result.append(items[index]) }
        }
        return result
    }
}

struct HistoryPage: Decodable {
    var warnings: [String]? = nil
    var networkStatus: NetworkStatus? = nil
    var networkStatuses: [NetworkStatus]? = nil
    var turnTimes: [String: TurnTiming]? = nil
    var model: String? = nil
    var reasoningEffort: String? = nil
    var serviceTier: String? = nil
    let items: [TranscriptItem]
    let nextCursor: String?
    let approvals: [ApprovalRequest]
    let activeTurn: String?
    let mode: String
    let controllable: Bool
    let busy: Bool?
    let queuedCount: Int?
    var resumable: Bool? = nil
}
struct ModelResult: Decodable { let models: [ModelOption]; let mode: String }
struct NewThreadResult: Decodable { let thread: ThreadSummary }
struct ScreenResult: Decodable { let text: String }
struct NoteResult: Decodable { let note: String }
struct GoalResult: Decodable {
    let goal: ThreadGoal?
    private enum CodingKeys: String, CodingKey { case goal }
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        guard fields.contains(.goal) else { throw ProtocolCompatibilityError(message: "目标响应缺少状态，保留上次目标，请刷新重试") }
        goal = try fields.decodeIfPresent(ThreadGoal.self, forKey: .goal)
    }
}
struct ThreadGoal: Decodable, Equatable {
    let objective: String
    let status: String
    let tokenBudget: Int?
    let tokensUsed: Int
    let timeUsedSeconds: Int
    var elapsedLabel: String {
        let seconds = max(0, timeUsedSeconds)
        if seconds >= 3600 { return "\(seconds / 3600)h \(seconds % 3600 / 60)m" }
        return "\(seconds / 60)m \(seconds % 60)s"
    }
    var statusLabel: String {
        ["active": "进行中", "paused": "已暂停", "complete": "已完成", "blocked": "受阻",
         "usageLimited": "达到用量限制", "budgetLimited": "达到预算限制"][status] ?? status
    }
}
struct UploadResult: Decodable { let token: String }
struct ImageResult: Decodable { let base64: String }
struct CodexTransportDisconnected: LocalizedError {
    var errorDescription: String? { "Codex 连接暂时中断" }
}
struct PocketError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
    init(_ message: String) { self.message = message }
}

struct UsageSnapshot: Decodable {
    struct Context: Decodable {
        let used: Int?
        let capacity: Int?
        var fraction: Double? {
            guard let used, let capacity, capacity > 0 else { return nil }
            return min(1, max(0, Double(used) / Double(capacity)))
        }
    }
    struct Window: Decodable, Identifiable {
        let id: String
        let name: String
        let usedPercent: Double?
        let minutes: Int?
        let resetsAt: Double?
        var title: String {
            if minutes == 10080 { return "周额度 · Weekly left" }
            if let minutes { return minutes % 60 == 0 ? "\(minutes / 60) 小时额度" : "\(minutes) 分钟额度" }
            return "账户额度"
        }
    }
    let context: Context?
    let windows: [Window]
    let error: String?
}

struct ResetCardSnapshot: Decodable {
    struct Balance: Decodable {
        let availableCount: Int
        let credits: [Card]?
    }
    struct Card: Decodable, Identifiable {
        let id: String
        let resetType: String
        let status: String
        let expiresAt: Double?
        let title: String?
        var expirationLabel: String {
            guard let expiresAt else { return "未提供到期时间" }
            return Date(timeIntervalSince1970: expiresAt).formatted(date: .abbreviated, time: .shortened) + " 到期"
        }
        func canUse(at date: Date = Date()) -> Bool {
            status == "available" && resetType == "codexRateLimits" && (expiresAt.map { $0 > date.timeIntervalSince1970 } ?? true)
        }
        // A card is a single-use resource. Keep its key across timeouts, sheet
        // dismissal and app restarts so a retry cannot become a new redemption.
        func redemptionFields(defaults: UserDefaults = .standard) -> [String: String] {
            let key = "resetCardRedemption:" + id
            let requestID = defaults.string(forKey: key) ?? UUID().uuidString
            defaults.set(requestID, forKey: key)
            return ["op": "reset_card_use", "creditID": id, "requestID": requestID, "confirmed": "true"]
        }
        func finishRedemption(_ result: ResetCardResult, defaults: UserDefaults = .standard) {
            // Definitively unused: a later eligible window is a new attempt.
            // Unknown/timeout and successful outcomes must retain the old key.
            if ["nothingToReset", "noCredit"].contains(result.outcome) {
                defaults.removeObject(forKey: "resetCardRedemption:" + id)
            }
        }
    }
    let credits: Balance?
    let windows: [UsageSnapshot.Window]
    var sortedCards: [Card] {
        (credits?.credits ?? []).sorted {
            if $0.expiresAt == $1.expiresAt { return $0.id < $1.id }
            return ($0.expiresAt ?? .infinity) < ($1.expiresAt ?? .infinity)
        }
    }
}

struct ResetCardResult: Decodable {
    let outcome: String
    var message: String {
        switch outcome {
        case "reset": return "已使用 1 张重置卡。"
        case "alreadyRedeemed": return "这次重置已完成，没有重复扣卡。"
        case "nothingToReset": return "当前没有可以重置的额度窗口。"
        case "noCredit": return "当前账户没有可用重置卡。"
        default: return "暂时无法确认重置结果，请刷新后查看。"
        }
    }
}

struct ThreadCatalogCache: Codable {
    let threads: [ThreadSummary]
    let projectNames: [String: String]
}


// Group intermediate question replies with the original request, even across server turns.
struct ConversationTurn: Identifiable, Equatable {
    let id: String
    var turnID: String
    var items: [TranscriptItem]
    var user: TranscriptItem? { items.first?.role == "user" && items.first?.isQuestionReply == false ? items.first : nil }
    var answer: TranscriptItem? { items.last(where: { $0.role == "assistant" }) }
    var details: [TranscriptItem] {
        let userID = user?.id
        let answerID = answer?.id
        return items.prefix { $0.id != answerID }.filter { $0.id != userID &&
            $0.kind != "fileChange" && $0.isConversationContent }
    }
    static func build(_ items: [TranscriptItem]) -> [Self] {
        var turns: [Self] = []
        for item in items {
            if turns.isEmpty || (item.role == "user" && !item.isQuestionReply) {
                turns.append(Self(id: item.id, turnID: item.turnID, items: [item]))
            } else {
                turns[turns.count - 1].items.append(item)
                turns[turns.count - 1].turnID = item.turnID
            }
        }
        return turns
    }
}

struct QuestionReplyDraft: Equatable {
    let callID: String
    let index: Int
    let question: String
    let answer: String
    func message(answer: String) throws -> String {
        let idData = try JSONSerialization.data(withJSONObject: ["request_user_input_async", callID, index])
        let id = String(decoding: idData, as: UTF8.self)
        let data = try JSONSerialization.data(withJSONObject: [["questionItemId": id, "question": question, "answer": answer]])
        return "<send_user_message_question_reply>\n" + String(decoding: data, as: UTF8.self) + "\n</send_user_message_question_reply>"
    }
}

struct ThreadAccessSnapshot: Decodable {
    struct Thread: Decodable {
        struct Sandbox: Decodable { var type: String? }
        var approvalPolicy: String?
        var sandboxPolicy: Sandbox?
        var permission: String? {
            switch sandboxPolicy?.type {
            case "dangerFullAccess": return approvalPolicy == "never" ? "full" : nil
            case "readOnly": return "readOnly"
            case "workspaceWrite": return approvalPolicy == "on-request" ? "ask" : nil
            default: return nil
            }
        }
    }
    var thread: Thread
}

struct PermissionSnapshot: Decodable {
    var permission: String?
    private enum CodingKeys: String, CodingKey { case permission }
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        guard fields.contains(.permission) else { throw ProtocolCompatibilityError(message: "权限响应缺少状态，请刷新重试") }
        permission = try fields.decodeIfPresent(String.self, forKey: .permission)
        if let permission, !["full", "ask", "readOnly"].contains(permission) { throw ProtocolCompatibilityError(message: "服务器返回了未知权限，未改变原有选择") }
    }
}
