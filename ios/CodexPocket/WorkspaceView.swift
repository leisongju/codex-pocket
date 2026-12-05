import SwiftUI
import UIKit

struct HomeView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var navigationInitialized = false
    @State private var compactColumn: NavigationSplitViewColumn = .detail
    @State private var columns: NavigationSplitViewVisibility = .detailOnly
    @State private var search = ""
    @State private var renameProjectPath: String?
    @State private var renameThread: ThreadSummary?
    @State private var renamePresented = false
    @State private var renameText = ""
    @State private var serverSheet = false
    @State private var newChat = false
    @State private var disconnect = false
    @State private var showAllProjects = false
    @State private var showProjectBoard = false
    var filtered: [ThreadSummary] {
        let hidden = Set(model.hiddenThreads)
        return model.threads.filter {
            !hidden.contains($0.id) && (search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) || $0.cwd.localizedCaseInsensitiveContains(search) || model.projectName($0.cwd).localizedCaseInsensitiveContains(search))
        }
    }
    private func selectProject(_ path: String) {
        search = ""
        model.selectedProject = path
        KeyboardDismissal.dismiss()
        Task { await model.refreshCatalogIfNeeded() }
    }
    private func chatRow(_ thread: ThreadSummary) -> some View {
                        Button {
                            model.selectedThreadID = thread.id
                            model.conversation(thread.id).unreadCompletion = false
                            KeyboardDismissal.dismiss()
                            withAnimation { compactColumn = .detail; columns = .detailOnly }
                        } label: {
                            HStack {
                                Text(thread.title).lineLimit(1).foregroundStyle(.primary)
                                Spacer(minLength: 0)
                                SidebarChatStatus(conversation: model.conversation(thread.id))
                                    .frame(width: 20, height: 20)
                                    .padding(.trailing, 14)
                            }.padding(.vertical, 2).contentShape(Rectangle())
                        }
                        .accessibilityIdentifier("chat:" + thread.id)
                        .contextMenu {
                            Button("重命名", systemImage: "pencil") {
                                renameThread = thread; renameProjectPath = nil; renameText = thread.title; renamePresented = true
                            }
                            Button("归档", systemImage: "archivebox") { Task { await model.manageThread(thread, action: "archive") } }
                            Button("从列表移除", systemImage: "minus.circle", role: .destructive) { model.hideThread(thread.id) }
                        }
                        .listRowSeparator(.hidden)
                        .listRowBackground(model.selectedThreadID == thread.id ? Color.primary.opacity(0.05) : Color.clear)
    }
    private var sidebar: some View {
        let projects = model.projectPaths
        let visibleThreads = filtered
        return List {
            Section {
                ForEach(Array(projects.prefix(showAllProjects ? projects.count : 5)), id: \.self) { project in
                    Button { selectProject(model.selectedProject == project ? "" : project) } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "folder")
                            Text(model.projectName(project)).lineLimit(1)
                            Spacer(minLength: 0)
                            Image(systemName: model.selectedProject == project ? "chevron.down" : "chevron.right").font(.caption).foregroundStyle(.secondary)
                        }.foregroundStyle(.primary).padding(.vertical, 1)
                    }
                    .contextMenu {
                        Button("重命名", systemImage: "pencil") {
                            renameProjectPath = project; renameThread = nil; renameText = model.projectName(project); renamePresented = true
                        }
                        Button("从列表移除", systemImage: "minus.circle", role: .destructive) { model.hideProject(project) }
                    }
                    if model.selectedProject == project {
                        ForEach(visibleThreads.filter { $0.cwd == project }) { thread in
                            chatRow(thread).padding(.leading, 26).id("project-chat-" + thread.id)
                        }
                        if !visibleThreads.contains(where: { $0.cwd == project }) {
                            Text(model.loadingThreads ? "正在读取聊天…" : "此项目暂无聊天")
                                .font(.callout).foregroundStyle(.secondary).padding(.leading, 26)
                        }
                        if model.nextCursor != nil {
                            Button("加载更多聊天") { Task { await model.refreshThreads(more: true) } }
                                .padding(.leading, 26).disabled(model.loadingThreads)
                        }
                    }
                }
                if projects.count > 5 {
                    Button(showAllProjects ? "显示更少" : "更多项目") { showAllProjects.toggle() }
                        .foregroundStyle(.secondary)
                }
            }.listRowSeparator(.hidden)
            Section("最近对话") {
                ForEach(visibleThreads) { thread in
                    chatRow(thread).id("recent-chat-" + thread.id)
                }
                if model.loadingThreads && model.threads.isEmpty {
                    ProgressView("首次读取会话列表…")
                } else if visibleThreads.isEmpty && model.threadsError == nil {
                    ContentUnavailableView(search.isEmpty ? "还没有对话" : "没有匹配的对话",
                        systemImage: search.isEmpty ? "bubble.left.and.bubble.right" : "magnifyingglass",
                        description: Text(search.isEmpty ? "点右上角开始新对话，或下拉刷新。" : "试试其他关键词，或切换项目。"))
                        .listRowSeparator(.hidden)
                }
                if let error = model.threadsError {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("暂时无法读取会话").font(.headline)
                        Text(error).font(.caption).foregroundStyle(.secondary)
                        Button("重试") { Task { await model.refreshThreads() } }
                            .disabled(model.loadingThreads)
                    }
                }
                if model.nextCursor != nil {
                    Button("加载更多会话") { Task { await model.refreshThreads(more: true) } }
                        .disabled(model.loadingThreads)
                }
            }
            Section {
                if !model.demo {
                    Button("项目看板", systemImage: "list.bullet.rectangle") { showProjectBoard = true }
                }
                NavigationLink { PanesView() } label: { Label("终端辅助", systemImage: "terminal") }
                Button(role: .destructive) { disconnect = true } label: {
                    Label(model.demo ? "退出演示" : "断开当前服务器", systemImage: "network.slash")
                }
            }
        }
        .listStyle(.plain)
        .buttonStyle(.plain)
        .navigationTitle("Codex Pocket")
        .environment(\.defaultMinListRowHeight, 44)
        .searchable(text: $search, prompt: "搜索项目和对话")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button("切换服务器", systemImage: "server.rack") { serverSheet = true }
            }
            ToolbarItem(placement: .primaryAction) {
                Button("新对话", systemImage: "square.and.pencil") { newChat = true }
            }
        }
        .refreshable { await model.refreshCatalogIfNeeded(force: true) }
        .sheet(isPresented: $showProjectBoard) {
            ProjectBoardSheet(initialDirectory: model.selectedProject.isEmpty ? model.projectPaths.first ?? "" : model.selectedProject) { task, session in
                model.openBoardSession(session, title: task.title)
                showProjectBoard = false
                withAnimation { compactColumn = .detail; columns = .detailOnly }
            }
        }
    }

    @ViewBuilder private var detail: some View {
        if let thread = model.selectedThread {
            ChatView(thread: thread, conversation: model.conversation(thread.id)).id(thread.id)
        } else {
            ContentUnavailableView {
                Label("继续你的工作", systemImage: "bubble.left.and.bubble.right")
            } description: { Text("选择一个项目和对话，或新建对话。") } actions: {
                Button("新建对话") { newChat = true }.buttonStyle(.borderedProminent)
            }
        }
    }

    var body: some View {
        GeometryReader { geometry in
        let expanded = geometry.size.width >= 640
        Group {
            if expanded {
                NavigationSplitView(columnVisibility: $columns, preferredCompactColumn: $compactColumn) {
                    sidebar.navigationSplitViewColumnWidth(min: 280, ideal: min(420, geometry.size.width * 0.48), max: 460)
                } detail: { detail }
                .navigationSplitViewStyle(.balanced)
            } else {
                NavigationStack {
                    sidebar.navigationDestination(isPresented: Binding(
                        get: { compactColumn == .detail && model.selectedThread != nil },
                        set: { compactColumn = $0 ? .detail : .sidebar }
                    )) { detail }
                }
            }
        }
        .onAppear {
            guard !navigationInitialized else { return }
            navigationInitialized = true
            compactColumn = model.selectedThreadID == nil ? .sidebar : .detail
            columns = model.selectedThreadID == nil ? .all : .detailOnly
        }
        .environment(\.horizontalSizeClass, expanded ? .regular : .compact)
        .onChange(of: columns) { _, _ in KeyboardDismissal.dismiss() }
        .onChange(of: compactColumn) { _, _ in KeyboardDismissal.dismiss() }
        .onChange(of: model.selectedThreadID) { _, id in
            KeyboardDismissal.dismiss()
            compactColumn = id == nil ? .sidebar : .detail
            columns = id == nil ? .all : .detailOnly
        }
        .alert("重命名", isPresented: $renamePresented) {
            TextField("名称", text: $renameText)
            Button("取消", role: .cancel) {}
            Button("保存") {
                let name = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
                if let path = renameProjectPath { model.renameProject(path, name: name) }
                else if let thread = renameThread { Task { await model.manageThread(thread, action: "rename", name: name) } }
            }.disabled(renameText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .sheet(isPresented: $serverSheet) { ConnectedServersSheet() }
        .sheet(isPresented: $newChat) { NewChatSheet() }
        .confirmationDialog("断开手机连接后，服务器任务仍可能继续运行。", isPresented: $disconnect) {
            Button(model.demo ? "退出演示" : "断开 SSH", role: .destructive) { Task { await model.disconnect() } }
        }
        .task(id: model.connected) {
            guard model.connected else { return }
            await model.refreshCatalogIfNeeded()
            await model.refreshModels()
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await model.refreshThreadActivity()
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
            }
        }
        }
    }
}

struct ProjectPicker: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var path = ""
    var body: some View {
        NavigationStack {
            List {
                Button("全部项目") { model.selectedProject = ""; dismiss() }
                Section("服务器上的项目") {
                    ForEach(model.projectPaths, id: \.self) { project in
                        Button {
                            model.selectedProject = project; dismiss()
                        } label: {
                            VStack(alignment: .leading) {
                                Text(model.projectName(project))
                                Text(project).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                Section("添加项目路径") {
                    TextField("/home/用户名/项目目录", text: $path)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.asciiCapable)
                    Button("添加并选择") { model.addProject(path); dismiss() }
                        .disabled(path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .navigationTitle("选择项目").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } } }
        }
    }
}

struct NewChatSheet: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var cwd = ""
    @State private var settings = ComposerSettings(permission: "full")
    @State private var creating = false
    var body: some View {
        NavigationStack {
            Form {
                Section("项目目录") {
                    TextField("服务器上的项目绝对路径", text: $cwd)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.asciiCapable)
                    if !model.projectPaths.isEmpty {
                        Picker("最近项目", selection: $cwd) {
                            Text("手动填写").tag(cwd)
                            ForEach(model.projectPaths, id: \.self) { Text($0).tag($0) }
                        }
                    }
                }
                ModelSettingsFields(settings: $settings)
                Section {
                    Button {
                        creating = true
                        Task {
                            do { try await model.newThread(cwd: cwd, settings: settings); dismiss() }
                            catch { model.error = error.localizedDescription }
                            creating = false
                        }
                    } label: {
                        HStack { Text("创建对话"); if creating { Spacer(); ProgressView() } }
                    }.disabled(creating || cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .navigationTitle("新建对话").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } } }
            .onAppear { cwd = model.selectedProject.isEmpty ? (model.projectPaths.first ?? "") : model.selectedProject }
        }
    }
}

struct ModelSettingsFields: View {
    @EnvironmentObject var model: AppModel
    @Binding var settings: ComposerSettings
    var showsModelControls = true
    var selected: ModelOption? { model.models.first { $0.model == settings.model } }
    var body: some View {
        Section("权限") {
            Picker("访问权限", selection: Binding(get: { settings.permission ?? "" }, set: { settings.permission = $0 })) {
                Text("完全访问").tag("full")
                Text("需要时询问").tag("ask")
                Text("只读").tag("readOnly")
            }
            Text("新对话默认完全访问。已有对话沿用原权限；更改只作用于后续任务，运行中的任务保持原设置。")
                .font(.caption).foregroundStyle(.secondary)
        }
        if showsModelControls {
        Section("模型与推理") {
            Picker("模型", selection: $settings.model) {
                Text("沿用会话设置").tag("")
                ForEach(model.models) { item in Text(item.displayName).tag(item.model) }
            }
            .onChange(of: settings.model) { _, _ in
                settings.effort = selected?.defaultReasoningEffort ?? ""
                settings.tier = ""
            }
            Picker("推理强度", selection: $settings.effort) {
                Text("默认").tag("")
                ForEach(selected?.supportedReasoningEfforts ?? []) { effort in
                    Text(effort.reasoningEffort.capitalized).tag(effort.reasoningEffort)
                }
            }.disabled(selected == nil)
            if let description = selected?.supportedReasoningEfforts.first(where: { $0.reasoningEffort == settings.effort })?.description {
                Text(description).font(.caption).foregroundStyle(.secondary)
            }
            Picker("速度", selection: Binding(get: { settings.tier.isEmpty ? "default" : settings.tier },
                                          set: { settings.tier = $0 })) {
                Text("标准").tag("default")
                ForEach(selected?.speedPresets ?? []) { preset in Text(preset.speedLabel).tag(preset.id) }
            }.disabled(selected?.speedPresets.isEmpty != false)
            if let speed = selected?.speedPreset(settings.tier), !speed.description.isEmpty {
                Text(speed.description).font(.caption).foregroundStyle(.secondary)
            }
        }
        }
        if showsModelControls, let error = model.catalogError {
            Section {
                Text("模型列表读取失败：\(error)").font(.caption).foregroundStyle(.orange)
                Button("重新读取模型") { Task { await model.refreshModels() } }
            }
        }
    }
}

struct GoalSheet: View {
    @EnvironmentObject var app: AppModel
    @Environment(\.dismiss) private var dismiss
    let thread: String
    let controllable: Bool
    var initialObjective = ""
    var onUpdate: () -> Void = {}
    @State private var readable = false
    @State private var goal: ThreadGoal?
    @State private var objective = ""
    @State private var loading = true
    @State private var saving = false
    @State private var error: String?
    @State private var notice: String?
    @State private var clearing = false
    private func reload(applyInitial: Bool = false, syncFields: Bool = true) async {
        let previousObjective = objective
        do {
            let result = try await app.request(["op": "goal_get", "thread": thread], as: GoalResult.self)
            if !syncFields && saving { return }
            readable = true
            goal = result.goal
            // Status polling must not overwrite an in-progress edit, including
            // text entered while the initial network request was in flight.
            if syncFields && objective == previousObjective {
                objective = applyInitial && !initialObjective.isEmpty ? initialObjective : (goal?.objective ?? "")
            }
            error = nil
        } catch { self.error = error.localizedDescription; readable = false }
        loading = false
    }
    private func update(_ fields: [String: String]) async {
        saving = true
        defer { saving = false }
        do {
            var args = ["op": "goal_set", "thread": thread, "requestID": UUID().uuidString]
            args.merge(fields) { _, value in value }
            let result = try await app.request(args, as: NoteResult.self)
            notice = result.note
            onUpdate()
            // Pausing/resuming changes status only; keep an unsaved prompt edit.
            await reload(syncFields: fields["objective"] != nil || fields["op"] == "goal_clear")
        } catch { self.error = error.localizedDescription }
    }
    var body: some View {
        NavigationStack {
            Form {
                if loading { ProgressView("读取目标…") }
                if let goal {
                    Section("当前目标") {
                        LabeledContent("状态", value: goal.statusLabel)
                        LabeledContent("已用 Token", value: "\(goal.tokensUsed)")
                        LabeledContent("运行时间", value: "\(goal.timeUsedSeconds) 秒")
                        if goal.status != "complete" {
                            Button(goal.status == "active" ? "暂停目标" : "继续目标") {
                                Task { await update(["status": goal.status == "active" ? "paused" : "active"]) }
                            }
                            .accessibilityIdentifier("toggleGoalStatus")
                            .disabled(loading || saving || !controllable || !readable)
                        }
                    }
                }
                Section("目标") {
                    TextField("希望 Codex 持续完成什么？", text: $objective, axis: .vertical)
                        .lineLimit(3...8).accessibilityIdentifier("goalObjective")
                        .disabled(saving)
                    Text("启用目标后，服务器可能持续推进任务。暂停目标会停止后续自动续跑，不会打断当前轮次。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                Section {
                    Button(goal == nil ? "创建并启用目标" : "保存目标") {
                        Task {
                            var fields = ["objective": objective]
                            if goal == nil { fields["status"] = "active" }
                            await update(fields)
                        }
                    }.disabled(objective.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    if let goal {
                        if goal.status != "complete" {
                            Button("标记完成") { Task { await update(["status": "complete"]) } }
                        }
                        Button("清除目标", role: .destructive) { clearing = true }
                    }
                }.disabled(loading || saving || !controllable || !readable)
                if !controllable { Text("此会话目前只读，请先在原客户端打开主会话。").font(.caption) }
                if saving { ProgressView("正在更新…") }
                if let notice { Text(notice).font(.caption).foregroundStyle(.secondary) }
                if let error {
                    Section {
                        Text(error).font(.caption).foregroundStyle(.secondary)
                        Button("重新读取") { loading = true; Task { await reload() } }
                    }
                }
            }
            .refreshable { await reload(syncFields: false) }
            .navigationTitle("Goal · 会话目标").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
            .task {
                await reload(applyInitial: true)
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(3)) } catch { return }
                    if !saving { await reload(syncFields: false) }
                }
            }
            .confirmationDialog("清除当前会话目标？", isPresented: $clearing) {
                Button("清除目标", role: .destructive) { Task { await update(["op": "goal_clear"]) } }
            }
        }
    }
}

@MainActor
enum KeyboardDismissal {
    static func dismiss() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}

private struct SidebarChatStatus: View {
    @ObservedObject var conversation: ConversationModel
    var body: some View {
        Group {
            if conversation.busy {
                ProgressView().controlSize(.small).tint(.secondary)
                    .accessibilityLabel("正在运行")
            } else if conversation.unreadCompletion {
                Circle().fill(.blue).frame(width: 6, height: 6)
                    .accessibilityLabel("已完成，有新回复")
            } else {
                Color.clear
            }
        }
    }
}

struct PocketBoardSnapshot: Decodable {
    struct Session: Decodable {
        let id: String
        let directory: String
    }
    struct Card: Decodable, Identifiable {
        let id: String
        let number: String
        let title: String
        let status: String
        let description: String
        let session: Session?
    }
    let project: String
    let updatedAt: Date
    let tasks: [Card]

    static func decode(_ file: Data) throws -> Self {
        let marker = "<!-- codex-pocket-board:v1 "
        guard file.count <= 1_048_576,
              let firstLine = String(data: file, encoding: .utf8)?.split(separator: "\n", maxSplits: 1).first,
              firstLine.hasPrefix(marker), firstLine.hasSuffix(" -->") else {
            throw PocketError("此文件不是可读取的 Codex Pocket 看板快照。")
        }
        var encoded = firstLine.dropFirst(marker.count).dropLast(4)
            .replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        encoded += String(repeating: "=", count: (4 - encoded.count % 4) % 4)
        guard let data = Data(base64Encoded: encoded) else { throw PocketError("看板快照已损坏。") }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let value = try decoder.singleValueContainer().decode(String.self)
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = formatter.date(from: value) { return date }
            formatter.formatOptions = [.withInternetDateTime]
            guard let date = formatter.date(from: value) else { throw PocketError("看板快照日期无效。") }
            return date
        }
        return try decoder.decode(Self.self, from: data)
    }
}

private struct ProjectBoardSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var directory: String
    @State private var snapshot: PocketBoardSnapshot?
    @State private var statusFilter = ""
    @State private var failure: String?
    @State private var loading = false
    @State private var cached = false
    @State private var openedDirectory = ""
    let onOpen: (PocketBoardSnapshot.Card, PocketBoardSnapshot.Session) -> Void

    init(initialDirectory: String, onOpen: @escaping (PocketBoardSnapshot.Card, PocketBoardSnapshot.Session) -> Void) {
        _directory = State(initialValue: initialDirectory)
        self.onOpen = onOpen
    }

    var body: some View {
        NavigationStack {
            List {
                Section("SSH 项目目录") {
                    if !model.projectPaths.isEmpty {
                        Menu("选择项目") {
                            ForEach(model.projectPaths, id: \.self) { path in
                                Button(model.projectName(path)) {
                                    directory = path
                                    Task { await load() }
                                }.disabled(loading)
                            }
                        }
                    }
                    TextField("/path/to/project", text: $directory)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .accessibilityLabel("SSH 项目绝对路径")
                    Button("读取看板") { Task { await load() } }
                        .disabled(loading || !directory.hasPrefix("/"))
                    if loading { ProgressView("读取项目快照…") }
                    if let failure { Text(failure).foregroundStyle(.secondary) }
                    if cached { Label("正在查看本地缓存", systemImage: "internaldrive") }
                }
                if let snapshot, openedDirectory == directory {
                    Section {
                        Text(snapshot.updatedAt, format: .dateTime.year().month().day().hour().minute()).foregroundStyle(.secondary)
                        Picker("任务状态", selection: $statusFilter) {
                            Text("全部").tag("")
                            ForEach(Set(snapshot.tasks.map(\.status)).sorted(), id: \.self) { Text($0).tag($0) }
                        }
                    } header: { Text(snapshot.project) } footer: { Text("只读快照由桌面手动共享。") }
                    ForEach(snapshot.tasks.filter { statusFilter.isEmpty || $0.status == statusFilter }) { task in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(task.number + " · " + task.status).font(.caption).foregroundStyle(.secondary)
                            Text(task.title).font(.headline)
                            if !task.description.isEmpty { Text(task.description).font(.callout) }
                            if let session = task.session,
                               session.id.range(of: #"^[A-Za-z0-9_-]{1,128}$"#, options: .regularExpression) != nil,
                               session.directory.hasPrefix("/") {
                                Button("打开执行会话", systemImage: "bubble.left") { onOpen(task, session) }
                                    .buttonStyle(.borderless)
                            }
                        }.padding(.vertical, 4)
                    }
                }
            }
            .navigationTitle("项目看板")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } } }
            .task { if directory.hasPrefix("/") { await load() } }
            .refreshable { await load() }
        }
    }

    private func load() async {
        guard !loading, directory.hasPrefix("/") else { return }
        let target = directory
        loading = true
        failure = nil
        cached = false
        statusFilter = ""
        defer { loading = false }
        do {
            let next = try await model.loadProjectBoard(directory: target, refresh: true)
            guard !Task.isCancelled, directory == target else { return }
            snapshot = next
            openedDirectory = target
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, directory == target else { return }
            let url = URL(fileURLWithPath: target, isDirectory: true).appendingPathComponent("codex-pocket-board.md")
            let scope = model.documentScope(thread: "project-board")
            if let file = await DocumentCache.shared.cached(scope: scope, source: url.absoluteString),
               let data = try? Data(contentsOf: file.url), let stored = try? PocketBoardSnapshot.decode(data) {
                snapshot = stored
                openedDirectory = target
                cached = true
            }
            failure = "无法读取当前快照。" + error.localizedDescription
        }
    }
}
