import SwiftUI
import PhotosUI
import AVFoundation

struct ChatView: View {
    @EnvironmentObject var app: AppModel
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.scenePhase) private var scenePhase
    let thread: ThreadSummary
    @State private var liveDetailsPresented = false
    @StateObject private var chat: ConversationModel
    init(thread: ThreadSummary, conversation: ConversationModel) {
        self.thread = thread
        _chat = StateObject(wrappedValue: conversation)
    }
    private var historyViewport: HistoryViewport { chat.historyViewport }
    private var documentOpener: ChatDocumentOpener {
        ChatDocumentOpener(cwd: thread.cwd) { document in
            chat.followLatest = false
            documentPreview = document
        }
    }
    @State private var documentPreview: RemoteDocument?
    @State private var cacheSheet = false
    @State private var modelPicker = false
    @State private var settingsSheet = false
    @State private var usageSheet = false
    @State private var voiceSheet = false
    @State private var selectedPhotos: [PhotosPickerItem] = []
    @State private var importing = false
    @State private var interrupt = false
    @State private var goalSheet = false
    @State private var clearGoalConfirm = false
    @State private var editingQueued: QueuedMessage?
    @State private var goalObjective = ""
    @State private var compactConfirm = false
    @State private var compacting = false
    @State private var commandHelp = false
    @State private var photoPicker = false
    @State private var partiallyFolded = false
    private func sendGoal() async {
        let objective = chat.draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !objective.isEmpty, !chat.sending else { return }
        guard chat.photos.isEmpty else { chat.error = "目标暂不支持图片附件，请先移除图片。"; return }
        chat.sending = true
        defer { chat.sending = false }
        do {
            let current = try await app.request(["op": "goal_get", "thread": thread.id], as: GoalResult.self)
            guard current.goal == nil || current.goal?.status == "complete" else {
                chat.error = "此会话已有未完成目标，请先在目标管理中处理。"; return
            }
            let result = try await app.request(["op": "goal_set", "thread": thread.id,
                "objective": objective, "status": "active", "requestID": UUID().uuidString], as: NoteResult.self)
            if chat.draft.trimmingCharacters(in: .whitespacesAndNewlines) == objective { chat.draft = "" }
            chat.notice = result.note; chat.goalMode = false; composing = false
            await chat.refreshGoal(app: app, thread: thread.id)
        } catch { chat.error = error.localizedDescription }
    }
    private func sendDraft() {
        if chat.goalMode { Task { await sendGoal() }; return }
        let command = chat.draft.trimmingCharacters(in: .whitespacesAndNewlines)
        if command.hasPrefix("/") {
            guard chat.photos.isEmpty else { chat.error = "快捷指令不支持图片附件，请先移除附件。"; return }
            if command == "/compact" { compactConfirm = true }
            else if command == "/goal" || command.hasPrefix("/goal ") {
                goalObjective = command == "/goal" ? "" : String(command.dropFirst(6))
                composing = false; goalSheet = true
            } else if command == "/help" { commandHelp = true }
            else { chat.error = "暂不支持此指令。可用：/goal、/compact、/help。" }
            return
        }
        if chat.send(app: app, thread: thread.id) != nil { composing = false }
    }
    private func compact() async {
        compacting = true
        defer { compacting = false }
        do {
            let result = try await app.request(["op": "compact", "thread": thread.id,
                                               "requestID": UUID().uuidString], as: NoteResult.self)
            chat.notice = result.note
            if chat.draft.trimmingCharacters(in: .whitespacesAndNewlines) == "/compact" { chat.draft = "" }
            await chat.refresh(app: app, thread: thread.id)
        } catch { chat.error = error.localizedDescription }
    }
    // UIKit owns first-responder status. FocusState requires a SwiftUI .focused
    // target; without one it can reset the binding as UIKit starts editing.
    @State private var composing = false
    @State private var autoResumeAttempted = false
    @State private var attachmentsPresented = false
    var selectedModel: ModelOption? { app.models.first { $0.model == chat.effectiveSettings.model } }

    private func effortLabel(_ value: String) -> String {
        ["none": "无", "minimal": "最低", "low": "轻度", "medium": "中等", "high": "高", "xhigh": "超高", "max": "最高", "ultra": "极高"][value] ?? value
    }

    @State private var cameraPresented = false
    @State private var attachmentMessage: String?
    @State private var switchFromGoal = false
    @State private var pendingCamera = false
    private func chooseAttachment(camera: Bool) {
        guard chat.photos.count < 6 else { attachmentMessage = "每条消息最多添加 6 张图片。"; return }
        guard selectedModel?.supportsImages != false else {
            attachmentMessage = "当前模型不支持图片，请先选择支持图片的模型。"; return
        }
        pendingCamera = camera
        if chat.goalMode { switchFromGoal = true; return }
        openAttachment(camera: camera)
    }
    private func openAttachment(camera: Bool) {
        composing = false
        KeyboardDismissal.dismiss()
        if !camera { photoPicker = true; return }
        guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
            attachmentMessage = "当前设备没有可用相机。"; return
        }
        Task {
            let granted = await AVCaptureDevice.requestAccess(for: .video)
            if granted { cameraPresented = true }
            else { attachmentMessage = "相机权限未开启，请在系统设置 → Codex Pocket 中允许访问相机。"; }
        }
    }

    private func showAttachments() {
        attachmentsPresented.toggle()
    }

    private func loadEarlierHistory() async {
        chat.followLatest = false
        guard chat.turns.count > chat.visibleTurnCount || chat.nextCursor != nil else { return }
        historyViewport.begin()
        if chat.turns.count > chat.visibleTurnCount { chat.visibleTurnCount += 6 }
        else { await chat.refresh(app: app, thread: thread.id, older: true) }
        await Task.yield()
    }

    private func attachmentAction(_ action: () -> Void) {
        attachmentsPresented = false
        action()
    }
    private var attachmentMenu: some View {
        Button(action: showAttachments) {
            Image(systemName: "plus.circle").font(.title2).frame(width: 44, height: 44)
        }.accessibilityLabel("添加附件或目标")
            .disabled(importing)
    }
    private var attachmentCard: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button("照片图库", systemImage: "photo.on.rectangle") { attachmentAction { chooseAttachment(camera: false) } }
            Button("拍照", systemImage: "camera") { attachmentAction { chooseAttachment(camera: true) } }
            Button(chat.goalMode ? "退出 Goal 模式" : "Goal · 设置目标", systemImage: "target") {
                attachmentAction { chat.goalMode.toggle(); composing = true }
            }.disabled(!chat.controllable)
            Button("压缩上下文", systemImage: "arrow.down.right.and.arrow.up.left") {
                attachmentAction { compactConfirm = true }
            }.disabled(chat.busy || !chat.controllable || compacting)
            Group {
                Divider()
                ForEach([false, true], id: \.self) { steer in
                    Button {
                        attachmentAction {
                            chat.goalMode = false; chat.steerDraft = steer
                            chat.answeringQuestion = false; chat.questionReply = nil
                        }
                    } label: {
                        HStack {
                            Label(steer ? "立即引导" : "排队发送", systemImage: steer ? "arrow.turn.down.right" : "text.line.first.and.arrowtriangle.forward")
                            Spacer()
                            if chat.steerDraft == steer { Image(systemName: "checkmark") }
                        }
                    }.accessibilityIdentifier(steer ? "sendModeSteer" : "sendModeQueue")
                }
            }
            Divider()
            Button("管理当前目标", systemImage: "slider.horizontal.3") {
                attachmentAction { goalObjective = ""; goalSheet = true }
            }
        }
        .buttonStyle(AttachmentCardButtonStyle())
        .padding(10).frame(width: 260)
    }

    var body: some View {
        VStack(spacing: 0) {
        GeometryReader { geometry in
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if !app.connected {
                            HStack {
                                Text(app.connecting ? "正在连接 · 先显示本机记录" : "离线 · 显示本机记录")
                                if !app.connecting { Button("重新连接") { Task { await app.connect() } } }
                            }.font(.caption).foregroundStyle(.secondary)
                        } else if chat.showingCachedHistory {
                            Text("本机记录 · 正在与服务器核对…").font(.caption).foregroundStyle(.secondary)
                        }
                        if chat.loading { ProgressView("正在读取对话…").frame(maxWidth: .infinity) }
                        if !chat.loading && chat.items.isEmpty {
                            ContentUnavailableView("开始对话", systemImage: "bubble.left.and.bubble.right",
                                                   description: Text("在下方输入消息，也可以添加图片。"))
                        }
                        ForEach(chat.turns.suffix(chat.visibleTurnCount)) { turn in
                            ConversationTurnView(turn: turn, timing: chat.turnTimes[turn.turnID],
                                                 isActive: chat.activeTurn == turn.turnID || chat.turnTimes[turn.turnID]?.status == "inProgress",
                                                 thread: thread.id, compose: { chat.questionReply = $0; chat.draft = $0.answer; chat.goalMode = false; chat.answeringQuestion = true; composing = true }).equatable().id(turn.id)
                                .background(HistoryRowAnchor(id: turn.id, viewport: historyViewport))
                        }
                        ForEach(chat.approvals.filter { $0.method != "item/tool/call" }) { request in
                            ApprovalCard(request: request)
                        }
                        if let notice = chat.notice { Text(notice).font(.caption).foregroundStyle(.secondary) }
                        if chat.busy && !composing {
                            Button { liveDetailsPresented = true } label: {
                                HStack(spacing: 8) {
                                    ProgressView()
                                    Text(chat.liveActivityLabel).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                                    Spacer(minLength: 0)
                                    if !chat.liveActivities.isEmpty { Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.secondary) }
                                }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                            }.buttonStyle(.plain).disabled(chat.liveActivities.isEmpty)
                                .accessibilityIdentifier("liveActivity")
                        }
                        Color.clear.frame(height: 1).id("bottom")
                    }
                    .frame(maxWidth: 820).padding(.horizontal, geometry.size.width < 400 ? 14 : 24)
                    .padding(.vertical, 20).frame(maxWidth: .infinity)
                    .background(TranscriptKeyboardDismissal(active: composing || attachmentsPresented) {
                        attachmentsPresented = false
                        composing = false
                    })
                    .background(HistoryViewportProbe(viewport: historyViewport, onRefresh: {
                        chat.traceHistory("native pull triggered")
                        await loadEarlierHistory()
                    }, onAttach: { chat.traceHistory("native refresh attached") }))
                }
                .scrollBounceBehavior(.always)
                .scrollClipDisabled()
                .contentShape(Rectangle())
                .accessibilityIdentifier("chatTranscript")
                .modifier(TrackHistoryScrolling(followLatest: $chat.followLatest, dismissKeyboard: {
                    guard composing || attachmentsPresented else { return }
                    attachmentsPresented = false
                    composing = false
                    KeyboardDismissal.dismiss()
                }))
                // Keep drag dismissal in our scroll observer. UIKit's own
                // scroll-to-dismiss controller can trap during keyboard handoff.
                .scrollDismissesKeyboard(.never)
                .overlay(alignment: .top) {
                    if chat.loadingOlder {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small).tint(.secondary)
                            TimelineView(.periodic(from: .now, by: 1)) { context in
                                let seconds = max(0, Int(context.date.timeIntervalSince(chat.historyLoadStarted ?? context.date)))
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(seconds < 5 ? "正在加载更早记录…" : "仍在读取更早记录…")
                                    if seconds >= 5 {
                                        Text(chat.historyPagesReceived == 0 ? "已等待 \(seconds) 秒 · 可以继续浏览" : "已读取 \(chat.historyPagesReceived) 批 · \(seconds) 秒")
                                            .foregroundStyle(.secondary).monospacedDigit()
                                    }
                                }.font(.caption)
                            }
                        }
                        .padding(.horizontal, 14).padding(.vertical, 10)
                        .background(.regularMaterial, in: Capsule())
                        .padding(.top, 8)
                        .allowsHitTesting(false)
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("olderHistoryLoading")
                    } else if let error = chat.olderHistoryError {
                        HStack(spacing: 10) {
                            Text(error).font(.caption)
                            Button("重试") { Task { await loadEarlierHistory(); historyViewport.finish() } }
                            Button("关闭", systemImage: "xmark") { chat.olderHistoryError = nil }.labelStyle(.iconOnly)
                        }.padding(12).background(.regularMaterial, in: Capsule()).padding(.top, 8)
                            .accessibilityIdentifier("olderHistoryRetry")
                    }
                }
                .overlay(alignment: .bottomTrailing) {
                    if !chat.followLatest {
                        Button {
                            historyViewport.cancel()
                            chat.followLatest = true
                            withAnimation { proxy.scrollTo("bottom", anchor: .bottom) }
                        } label: { Image(systemName: "arrow.down").padding(12).background(.regularMaterial, in: Circle()) }
                        .padding(16).accessibilityLabel("回到最新消息")
                    }
                }
                .onChange(of: composing) { _, focused in
                    if !focused { attachmentsPresented = false }
                    historyViewport.cancel()
                    if focused {
                        chat.followLatest = true
                        proxy.scrollTo("bottom", anchor: .bottom)
                    }
                }
                .onChange(of: geometry.size.height) { _, _ in
                    // Follow the keyboard's own layout timing instead of starting
                    // a second scroll animation for every intermediate height.
                    if composing {
                        var transaction = Transaction()
                        transaction.disablesAnimations = true
                        withTransaction(transaction) { proxy.scrollTo("bottom", anchor: .bottom) }
                    }
                }
                .onDisappear {
                    historyViewport.saveForDeparture()
                    chat.followLatest = false
                }
                .onChange(of: chat.networkStatuses) { _, _ in
                    if chat.followLatest { historyViewport.cancel(); proxy.scrollTo("bottom", anchor: .bottom) }
                }
                .onChange(of: chat.updateMarker) { _, _ in
                    if chat.followLatest {
                        historyViewport.cancel()
                        var transaction = Transaction()
                        transaction.disablesAnimations = true
                        withTransaction(transaction) { proxy.scrollTo("bottom", anchor: .bottom) }
                    }
                }
            }
            .overlay(alignment: .bottomLeading) {
                if attachmentsPresented {
                    ScrollView {
                        attachmentCard
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .frame(width: min(260, max(0, geometry.size.width - 48)),
                           height: min(chat.activeTurn != nil ? 360 : 260, max(0, geometry.size.height - 16)))
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 22))
                    .clipShape(RoundedRectangle(cornerRadius: 22))
                    .shadow(color: .black.opacity(0.12), radius: 14, y: 4)
                    .padding(.leading, max(24, (geometry.size.width - 820) / 2 + 24))
                    .padding(.bottom, 8)
                }
            }
        }
        if partiallyFolded && !composing {
            Button { composing = true } label: {
                Label("半折输入 · 展开键盘", systemImage: "keyboard")
                    .font(.callout).frame(maxWidth: .infinity).padding(.vertical, 10)
            }
            .accessibilityIdentifier("halfFoldKeyboard")
        }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        .environment(\.readingExpansions, chat.readingExpansions)
        .environment(\.historyViewport, historyViewport)

        .background {
            if #available(iOS 27.1, *) {
                HingeObserver(partiallyFolded: $partiallyFolded)
                    .allowsHitTesting(false).accessibilityHidden(true)
            }
        }
        .environment(\.chatDocuments, documentOpener)
        .environment(\.openURL, OpenURLAction { url in
            documentOpener.openLink(url.absoluteString) ? .handled : .systemAction
        })
        .fullScreenCover(item: $documentPreview) { document in
            DocumentBrowser(document: document, scope: app.documentScope(thread: thread.id))
        }
        .sheet(isPresented: $cacheSheet) {
            NavigationStack { CacheManagementView(scope: app.documentScope(thread: thread.id))
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { cacheSheet = false } } } }
        }
        .environment(\.chatImages, chat.galleryImages)
        .navigationTitle(String(thread.title.prefix(32))).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                Menu {
                    Button("Goal · 会话目标", systemImage: "target") { goalObjective = ""; goalSheet = true }
                    Button("压缩上下文 /compact", systemImage: "arrow.down.right.and.arrow.up.left") { compactConfirm = true }
                        .disabled(chat.busy || !chat.controllable || compacting)
                    Button("快捷指令", systemImage: "command") { commandHelp = true }
                    Divider()
                    Button("缓存管理", systemImage: "internaldrive") { cacheSheet = true }
                    Button("访问权限", systemImage: "lock.shield") { settingsSheet = true }
                    Button("刷新对话", systemImage: "arrow.clockwise") { Task { await chat.refresh(app: app, thread: thread.id) } }
                } label: { Image(systemName: "ellipsis.circle") }.accessibilityLabel("对话菜单")
            }
        }
        .alert("删除当前目标？", isPresented: $clearGoalConfirm) {
            Button("取消", role: .cancel) {}
            Button("删除目标", role: .destructive) { Task {
                await chat.updateGoal(app: app, thread: thread.id, fields: ["op": "goal_clear"])
            } }
        } message: { Text("清除目标不会删除聊天记录。") }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await chat.refreshGoal(app: app, thread: thread.id)
                do { try await Task.sleep(for: .seconds(3)) } catch { break }
            }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await chat.refreshQueue(app: app, thread: thread.id)
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
            }
        }
        .sheet(isPresented: $liveDetailsPresented) {
            NavigationStack {
                List(chat.liveActivities.reversed()) { item in
                    VStack(alignment: .leading, spacing: 8) {
                        Text(item.title).font(.subheadline.weight(.medium))
                        if !item.detail.isEmpty { Text(String(item.detail.prefix(4000))).font(.caption).foregroundStyle(.secondary).textSelection(.enabled) }
                        if !item.text.isEmpty { Text(String(item.text.suffix(8000))).font(.caption.monospaced()).textSelection(.enabled) }
                    }
                }
                .navigationTitle("实时进展").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { liveDetailsPresented = false } } }
            }.presentationDetents([.medium, .large])
        }
        .sheet(item: $editingQueued) { message in
            QueuedMessageEditor(message: message, chat: chat, thread: thread.id)
        }
        .sheet(isPresented: $goalSheet) {
            GoalSheet(thread: thread.id, controllable: chat.controllable, initialObjective: goalObjective) {
                let command = chat.draft.trimmingCharacters(in: .whitespacesAndNewlines)
                if command == "/goal" || command == "/goal " + goalObjective { chat.draft = "" }
                Task { await chat.refreshGoal(app: app, thread: thread.id) }
            }
        }
        .photosPicker(isPresented: $photoPicker, selection: $selectedPhotos,
                      maxSelectionCount: max(1, 6 - chat.photos.count), matching: .images)
        .fullScreenCover(isPresented: $cameraPresented) {
            CameraCapture { image in
                cameraPresented = false
                guard let image, let data = image.jpegData(compressionQuality: 0.9) else { return }
                do { try chat.addPhoto(data) } catch { attachmentMessage = error.localizedDescription }
            }.ignoresSafeArea()
        }
        .alert("切换为普通消息？", isPresented: $switchFromGoal) {
            Button("取消", role: .cancel) { }
            Button("切换并添加图片") { chat.goalMode = false; openAttachment(camera: pendingCamera) }
        } message: { Text("Goal 目标接口暂不支持图片。切换后会保留你已输入的文字。") }
        .alert("添加图片", isPresented: Binding(get: { attachmentMessage != nil }, set: { if !$0 { attachmentMessage = nil } })) {
            Button("知道了", role: .cancel) { }
        } message: { Text(attachmentMessage ?? "") }
        .alert("快捷指令", isPresented: $commandHelp) {
            Button("好", role: .cancel) { }
        } message: {
            Text("/goal：查看、设置或暂停会话目标\n/goal 目标内容：填写新目标\n/compact：压缩当前会话上下文（空闲时）\n/help：显示帮助\n也可从右上角菜单进入。")
        }
        .alert("压缩当前会话上下文？", isPresented: $compactConfirm) {
            Button("取消", role: .cancel) { }
            Button("压缩上下文") { Task { await compact() } }
                .disabled(chat.busy || !chat.controllable || compacting)
        } message: {
            Text(chat.busy ? "当前任务正在运行，请完成后再操作。" : "服务器将整理上下文以减少占用，历史消息不会因此删除。")
        }
        .sheet(isPresented: $usageSheet) {
            UsageDetails(chat: chat, thread: thread.id)
                .environmentObject(app)
                .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $settingsSheet) {
            NavigationStack {
                Form {
                    Section {
                        ForEach(["full", "ask", "readOnly"], id: \.self) { permission in
                            Button {
                                Task { await chat.selectPermission(permission, app: app, thread: thread.id) }
                            } label: {
                                HStack {
                                    Text(["full": "完全访问", "ask": "需要时询问", "readOnly": "只读"][permission]!)
                                    Spacer()
                                    if chat.effectiveSettings.permission == permission { Image(systemName: "checkmark") }
                                }.foregroundStyle(.primary).contentShape(Rectangle())
                            }.buttonStyle(.plain).disabled(chat.updatingPermission)
                                .accessibilityIdentifier("permission:" + permission)
                                .accessibilityValue(chat.effectiveSettings.permission == permission ? "已选中" : "未选中")
                        }
                    } header: { Text("新任务访问权限") }
                    if chat.updatingPermission { ProgressView("正在保存…") }
                    if let error = chat.permissionError {
                        Section {
                            Text(error).font(.caption).foregroundStyle(.secondary)
                            Button("刷新权限") { Task { await chat.refreshPermission(app: app, thread: thread.id) } }
                        }
                    }
                }
                .navigationTitle("访问权限").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") {
                    app.saveSettings(chat.settings, thread: thread.id); settingsSheet = false
                } } }
                .task {
                    await chat.refreshPermission(app: app, thread: thread.id)
                }
            }.presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $voiceSheet) {
            VoiceInputSheet { text in
                chat.draft = VoiceDraft.append(text, to: chat.draft)
                composing = true
            }
        }
        .confirmationDialog("停止当前轮次？", isPresented: $interrupt) {
            Button("停止", role: .destructive) {
                Task {
                    do { _ = try await app.request(["op": "interrupt", "thread": thread.id, "requestID": UUID().uuidString], as: NoteResult.self) }
                    catch { chat.error = error.localizedDescription }
                }
            }
        }
        .onChange(of: selectedPhotos) { _, selections in
            guard !selections.isEmpty else { return }
            importing = true
            Task {
                defer { selectedPhotos = []; importing = false }
                do {
                    for selection in selections {
                        if let data = try await selection.loadTransferable(type: Data.self) { try chat.addPhoto(data) }
                    }
                } catch { chat.error = error.localizedDescription }
            }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await chat.restoreCachedHistory(app: app, thread: thread.id)
            chat.settings = app.settings(thread: thread.id)
            chat.settings.model = ""; chat.settings.effort = ""; chat.settings.tier = ""
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--verify-history-pagination") {
                await chat.refresh(app: app, thread: thread.id)
                chat.traceHistory("verification baseline")
                chat.followLatest = false
                await chat.refresh(app: app, thread: thread.id, older: true)
                chat.traceHistory("verification result")
            }
            #endif
            while !Task.isCancelled {
                if !app.connected {
                    do { try await Task.sleep(for: .seconds(1)) } catch { break }
                    continue
                }
                await chat.refresh(app: app, thread: thread.id)
                if chat.resumable && !chat.busy && !autoResumeAttempted {
                    autoResumeAttempted = true
                    await chat.resume(app: app, thread: thread.id)
                }
                await chat.refreshUsage(app: app, thread: thread.id)
                do { try await Task.sleep(for: .milliseconds(chat.activeTurn == nil ? 2500 : 800)) } catch { break }
            }
        }
    }
    private var queueBar: some View {
        Group {
            if let error = chat.queueError {
                HStack {
                    Text(error).font(.caption).foregroundStyle(.secondary)
                    Button("重试") { Task { await chat.refreshQueue(app: app, thread: thread.id) } }.font(.caption)
                }.padding(.horizontal, 16).accessibilityIdentifier("queueRefreshError")
            }
            if !chat.queuedMessages.isEmpty {
                ScrollView(.vertical) {
                    VStack(spacing: 0) {
                        ForEach(chat.queuedMessages) { message in
                            HStack(spacing: 4) {
                                Image(systemName: message.uncertain ? "exclamationmark.circle" : "text.line.first.and.arrowtriangle.forward")
                                    .foregroundStyle(.secondary).frame(width: 20)
                                Button { editingQueued = message } label: {
                                    HStack(spacing: 4) {
                                        Text((message.uncertain ? "待确认 · " : "") + (message.text.isEmpty ? "附件消息" : message.text))
                                            .lineLimit(1).truncationMode(.tail)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                        if message.attachmentCount > 0 {
                                            Label("\(message.attachmentCount)", systemImage: "paperclip")
                                                .font(.caption).fixedSize()
                                        }
                                    }.foregroundStyle(.secondary).contentShape(Rectangle())
                                }.accessibilityIdentifier("queuedText:" + message.id)
                                if !message.uncertain {
                                    Button { Task { await chat.manageQueue(message, action: "steer", app: app, thread: thread.id) } } label: {
                                        Image(systemName: "arrow.turn.down.right").frame(width: 36, height: 44)
                                    }.accessibilityLabel("立即引导这条消息").accessibilityIdentifier("steerQueued:" + message.id)
                                    Button { editingQueued = message } label: {
                                        Image(systemName: "pencil").frame(width: 36, height: 44)
                                    }.accessibilityLabel("编辑排队消息").accessibilityIdentifier("editQueued:" + message.id)
                                }
                                Button { Task { await chat.manageQueue(message, action: message.uncertain ? "dismiss" : "delete", app: app, thread: thread.id) } } label: {
                                    Image(systemName: "trash").frame(width: 36, height: 44)
                                }.accessibilityLabel(message.uncertain ? "移除待确认提示" : "撤回排队消息")
                                    .accessibilityIdentifier("deleteQueued:" + message.id)
                            }.font(.subheadline).buttonStyle(.plain).foregroundStyle(.primary)
                                .frame(height: 44)
                                .disabled(chat.queueUpdating)
                        }
                    }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(height: min(132, CGFloat(chat.queuedMessages.count) * 44))
                .padding(.horizontal, 12).padding(.bottom, 14)
                .modifier(ComposerGlass(cornerRadius: 20)).padding(.horizontal, 12)
                .accessibilityIdentifier("queuedMessages")
            }
        }
    }
    private var goalBar: some View {
        Group {
            if let error = chat.goalError, chat.goal == nil {
                HStack {
                    Text("目标暂不可用：" + error).font(.caption).lineLimit(2)
                    Button("重试") { Task { await chat.refreshGoal(app: app, thread: thread.id) } }
                }.padding(.horizontal, 16).padding(.bottom, 14)
            }
            if let goal = chat.goal {
                HStack(spacing: 8) {
                    Button { goalObjective = ""; goalSheet = true } label: {
                        HStack(spacing: 8) {
                            Group {
                                if chat.goalRefreshFailed { Image(systemName: "exclamationmark.arrow.trianglehead.2.clockwise.rotate.90") }
                                else if goal.status == "active" { ProgressView().controlSize(.small) }
                                else { Image(systemName: goal.status == "paused" ? "pause.circle" : goal.status == "complete" ? "checkmark.circle" : "target") }
                            }.frame(width: 18)
                            Text(goal.objective).font(.subheadline).foregroundStyle(.secondary)
                                .lineLimit(1).truncationMode(.tail)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Text(goal.elapsedLabel).font(.subheadline.monospacedDigit())
                                .foregroundStyle(.secondary).fixedSize()
                        }.contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityIdentifier("currentGoal")
                     .accessibilityLabel((chat.goalRefreshFailed ? "目标状态待刷新" : goal.statusLabel) + "，" + goal.objective + "，" + goal.elapsedLabel)
                    if goal.status != "complete" {
                        Button {
                            Task { await chat.updateGoal(app: app, thread: thread.id,
                                fields: ["status": goal.status == "active" ? "paused" : "active"]) }
                        } label: {
                            Image(systemName: goal.status == "active" ? "pause.circle" : "play.circle")
                                .frame(width: 36, height: 44)
                        }.accessibilityLabel(goal.status == "active" ? "暂停目标" : "继续目标")
                         .accessibilityIdentifier("goalBarToggle")
                         .disabled(chat.updatingGoal || !chat.controllable)
                    }
                    Button { clearGoalConfirm = true } label: {
                        Image(systemName: "trash").frame(width: 36, height: 44)
                    }.accessibilityLabel("删除目标").disabled(chat.updatingGoal || !chat.controllable)
                }
                .font(.subheadline)
                .padding(.horizontal, 12).padding(.bottom, 14)
                .modifier(ComposerGlass(cornerRadius: 20))
                .padding(.horizontal, 12)
            }
        }
    }
    private var composer: some View {
        VStack(spacing: 8) {
            if chat.draft.hasPrefix("/") {
                HStack {
                    Button("/goal") { goalObjective = ""; composing = false; goalSheet = true }
                    Button("/compact") { compactConfirm = true }.disabled(chat.busy || !chat.controllable || compacting)
                    Button("/help") { commandHelp = true }
                    Spacer()
                }.font(.caption).buttonStyle(.bordered)
            }
            if compacting { ProgressView("请求压缩上下文…") }
            if !chat.disconnectedReads.isEmpty {
                Label("正在重新连接 Codex…", systemImage: "wifi.exclamationmark")
                    .font(.caption).foregroundStyle(.secondary)
            }
            ForEach(chat.syncWarnings, id: \.self) { Text($0).font(.caption).foregroundStyle(.secondary) }

            if let error = chat.error ?? chat.refreshError {
                HStack(alignment: .top) {
                    Text(error).font(.caption).foregroundStyle(.orange).lineLimit(4)
                    Spacer()
                    Button("关闭", systemImage: "xmark.circle") { chat.error = nil; chat.refreshError = nil }.labelStyle(.iconOnly)
                }
            }
            if !chat.photos.isEmpty {
                ScrollView(.horizontal) {
                    HStack {
                        ForEach(chat.photos) { photo in
                            if let image = UIImage(data: photo.jpeg) {
                                Image(uiImage: image).resizable().scaledToFill().frame(width: 64, height: 64).clipped()
                                    .clipShape(RoundedRectangle(cornerRadius: 12))
                                    .overlay(alignment: .topTrailing) {
                                        Button { chat.photos.removeAll { $0.id == photo.id } } label: {
                                            Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(.white, .black)
                                        }.accessibilityLabel("移除图片")
                                    }
                            }
                        }
                    }
                }
            }
            // The inset goal strip tucks underneath the composer's top edge.
            // Keep both in one stack so they move together with the keyboard.
            VStack(spacing: -14) {
            queueBar
            goalBar
            Group {
            if !composing && chat.draft.isEmpty && chat.photos.isEmpty {
                HStack(spacing: 4) {
                    attachmentMenu
                    Button {
                        composing = true
                    } label: {
                        Text(chat.goalMode ? "输入目标…" : "给 Codex 发消息")
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .frame(height: 44)
                            .contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityLabel("消息输入框")
                    Button { voiceSheet = true } label: {
                        Image(systemName: "mic").font(.title2).frame(width: 44, height: 44)
                    }.accessibilityLabel("语音输入")
                    if chat.activeTurn != nil {
                        Button { interrupt = true } label: {
                            Image(systemName: "stop.circle.fill").font(.title).frame(width: 44, height: 44)
                        }.disabled(!chat.controllable).accessibilityLabel("停止生成")
                    }
                }
                .padding(.horizontal, 8).padding(.vertical, 4)
                .modifier(ComposerGlass(cornerRadius: 26))
            } else {
            VStack(alignment: .leading, spacing: 4) {
                if chat.goalMode {
                    HStack {
                        Label("Goal · 发送后持续推进目标", systemImage: "target").font(.caption)
                        Spacer()
                        Button("取消") { chat.goalMode = false }.font(.caption)
                    }.padding(.horizontal, 8).padding(.top, 8)
                }
                (verticalSizeClass == .compact
                    ? AnyLayout(HStackLayout(alignment: .center, spacing: 4))
                    : AnyLayout(VStackLayout(alignment: .leading, spacing: 4))) {
                ComposerTextView(text: $chat.draft, focused: Binding(
                    get: { composing }, set: { composing = $0 }))
                    .scrollContentBackground(.hidden)
                    .fixedSize(horizontal: false, vertical: true)
                    .overlay(alignment: .topLeading) {
                        if chat.draft.isEmpty {
                            Text(chat.goalMode ? "输入你希望完成的目标…" : "给 Codex 发消息").foregroundStyle(.secondary)
                                .padding(.horizontal, 5).padding(.top, 8).allowsHitTesting(false)
                        }
                    }
                    .padding(.horizontal, 8).padding(.top, 6)
                    .accessibilityLabel("消息输入框")
                HStack(spacing: 8) {
                attachmentMenu
                Button { composing = false; usageSheet = true } label: {
                    UsageRing(fraction: chat.usage?.context?.fraction)
                        .frame(width: 20, height: 20).frame(width: 44, height: 44)
                }.accessibilityLabel("上下文与账户额度")
                 .accessibilityValue(chat.usage?.context?.fraction.map { "上下文已用 \(Int($0 * 100))%" } ?? "上下文用量未知")
                Button {
                    chat.followLatest = false
                    modelPicker = true
                } label: {
                    HStack(spacing: 4) {
                        if let speed = selectedModel?.speedPreset(chat.effectiveSettings.tier) { Image(systemName: speed.speedIcon) }
                        Text(selectedModel?.displayName ?? (chat.effectiveSettings.model.isEmpty ? "选择模型" : chat.effectiveSettings.model))
                        if !chat.effectiveSettings.effort.isEmpty { Text(effortLabel(chat.effectiveSettings.effort)).foregroundStyle(.secondary) }
                        Image(systemName: "chevron.down").font(.caption2)
                    }.font(.caption.weight(.medium)).lineLimit(1)
                }.frame(minHeight: 44)
                .accessibilityLabel("模型、速度与思考强度")
                .accessibilityValue(selectedModel?.speedPreset(chat.effectiveSettings.tier)?.speedLabel ?? "标准")
                .popover(isPresented: $modelPicker) {
                    VStack(spacing: 0) {
                        if let error = app.catalogError {
                            Text("模型列表更新失败：" + error).font(.caption).foregroundStyle(.secondary).padding()
                            Button("重新读取模型") { Task { await app.refreshModels() } }
                        } else if app.models.isEmpty {
                            Text("暂未取得可用模型").font(.caption).foregroundStyle(.secondary).padding()
                            Button("重新读取模型") { Task { await app.refreshModels() } }
                        }
                        ComposerModelPicker(models: app.models, initial: chat.effectiveSettings, busy: chat.busy) { value in
                            chat.selectModelSettings(value, app: app, thread: thread.id)
                        }
                    }.frame(maxWidth: 340)
                    .presentationCompactAdaptation(.popover)
                }
                Spacer(minLength: 4)
                Button {
                    composing = false
                    voiceSheet = true
                } label: {
                    Image(systemName: "mic").font(.title2).padding(.vertical, 9)
                }
                .disabled(importing)
                .accessibilityLabel("语音输入")
                if chat.activeTurn != nil {
                    Button { interrupt = true } label: { Image(systemName: "stop.circle.fill").font(.system(size: 30)) }
                        .disabled(!chat.controllable).padding(.vertical, 4).accessibilityLabel("停止生成")
                }
                Button { sendDraft() } label: {
                    if chat.sending || importing { ProgressView().frame(width: 34, height: 34) }
                    else { Image(systemName: chat.steerDraft ? "arrow.turn.down.right" : "arrow.up.circle.fill").font(.system(size: 34)) }
                }
                .padding(.vertical, 3)
                .disabled(!app.connected || chat.sending || chat.updatingModelSettings || importing || !chat.canSendMessage || (chat.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && chat.photos.isEmpty))
                .accessibilityLabel(chat.steerDraft ? "立即引导" : (chat.connectionMode == "shared" && chat.busy ? "排队发送" : "发送消息"))
            }
                }
                }
            .padding(.horizontal, 12).padding(.vertical, 4)
            .modifier(ComposerGlass(cornerRadius: 24))
            }
            }.zIndex(1)
            }
        }

        .padding(.horizontal, 24).padding(.top, 4).padding(.bottom, composing ? 4 : 0).frame(maxWidth: 820)
        .frame(maxWidth: .infinity)
        // Sit slightly lower within the bottom safe area while browsing.
        // Keep the keyboard/composer alignment unchanged during input.
        .offset(y: composing ? 0 : 8)
    }
}


private struct ComposerGlass: ViewModifier {
    let cornerRadius: CGFloat
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular, in: RoundedRectangle(cornerRadius: cornerRadius))
        } else {
            content.background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: cornerRadius))
        }
    }
}

@available(iOS 27.1, *)
private struct HingeObserver: UIViewRepresentable {
    @Binding var partiallyFolded: Bool
    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        let binding = $partiallyFolded
        view.addInteraction(UIHingeInteraction { _, update in
            let partial = update.hinge?.status == .partiallyOpen
            Task { @MainActor in
                if binding.wrappedValue != partial { binding.wrappedValue = partial }
            }
        })
        return view
    }
    func updateUIView(_ uiView: UIView, context: Context) {}
}

private struct ComposerModelPicker: View {
    let models: [ModelOption]
    let busy: Bool
    let initial: ComposerSettings
    let save: (ComposerSettings) -> Void
    @State private var selection: ComposerSettings
    @State private var choosingModel = false
    init(models: [ModelOption], initial: ComposerSettings, busy: Bool, save: @escaping (ComposerSettings) -> Void) {
        self.models = models; self.busy = busy; self.save = save; self.initial = initial
        _selection = State(initialValue: initial)
    }
    private var model: ModelOption? { models.first { $0.model == selection.model } }
    private var speed: TierOption? { model?.speedPreset(selection.tier) }
    private func selectSpeed(_ id: String) {
        guard selection.tier != id else { return }
        selection.tier = id
        save(selection)
    }
    private func effortLabel(_ value: String) -> String {
        ["none": "无", "minimal": "最低", "low": "轻度", "medium": "中等", "high": "高", "xhigh": "超高", "max": "最高", "ultra": "极高"][value] ?? value
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(effortLabel(selection.effort))
                .font(.headline).frame(maxWidth: .infinity).frame(height: 36)
                .overlay(alignment: .leading) {
                    Menu {
                        Button { selectSpeed("default") } label: {
                            if speed == nil { Label("标准", systemImage: "checkmark") } else { Text("标准") }
                        }
                        ForEach(model?.speedPresets ?? []) { preset in
                            Button { selectSpeed(preset.id) } label: {
                                if preset.id == selection.tier { Label(preset.speedLabel, systemImage: "checkmark") }
                                else { Text(preset.speedLabel) }
                            }
                        }
                    } label: {
                        Image(systemName: speed?.speedIcon ?? "bolt")
                            .font(.system(size: 22, weight: .semibold))
                            .foregroundStyle(speed == nil ? Color.secondary : Color.primary)
                            .frame(width: 36, height: 36).contentShape(Rectangle())
                    }.buttonStyle(.plain).disabled(model?.speedPresets.isEmpty != false)
                    .accessibilityLabel("选择速度")
                    .accessibilityValue(speed?.speedLabel ?? "标准")
                }
            Button { choosingModel.toggle() } label: {
                HStack(spacing: 5) {
                    Text(model?.displayName ?? "选择模型")
                    Image(systemName: choosingModel ? "chevron.up" : "chevron.down").font(.caption)
                }.frame(maxWidth: .infinity)
            }.buttonStyle(.plain).foregroundStyle(.secondary)
            if let efforts = model?.supportedReasoningEfforts, efforts.count > 1 {
                EffortCapsuleSlider(count: efforts.count, index: Binding(get: {
                    efforts.firstIndex { $0.reasoningEffort == selection.effort } ?? 0
                }, set: { index in
                    selection.effort = efforts[index].reasoningEffort
                    save(selection)
                }))
                .accessibilityLabel("思考强度")
                .accessibilityValue(effortLabel(selection.effort))
            }
            if choosingModel || model == nil {
            Divider()
            ScrollView {
                VStack(spacing: 2) {
                    ForEach(models) { option in
                        Button {
                            selection.model = option.model
                            selection.effort = option.defaultReasoningEffort
                            selection.tier = "default"
                            save(selection)
                            choosingModel = false
                        } label: {
                            HStack {
                                Text(option.displayName); Spacer()
                                if selection.model == option.model { Image(systemName: "checkmark") }
                            }.padding(.vertical, 11).padding(.horizontal, 8).contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    }
                }
            }.frame(maxHeight: 280)
            }
        }.padding(18).frame(width: 320)
        .onChange(of: initial) { _, value in selection = value }
    }
}

private struct EffortCapsuleSlider: View {
    let count: Int
    @Binding var index: Int
    var body: some View {
        GeometryReader { geometry in
            let diameter: CGFloat = 40
            let inset: CGFloat = 22
            let travel = max(1, geometry.size.width - inset * 2)
            ZStack(alignment: .leading) {
                Capsule().fill(Color.primary.opacity(0.12))
                Capsule().strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                ForEach(0..<count, id: \.self) { step in
                    Circle().fill(Color.secondary.opacity(0.55)).frame(width: 5, height: 5)
                        .position(x: inset + travel * CGFloat(step) / CGFloat(max(1, count - 1)), y: 22)
                }
                Circle().fill(.white).frame(width: diameter, height: diameter)
                    .shadow(color: .black.opacity(0.12), radius: 2, y: 1)
                    .position(x: inset + travel * CGFloat(index) / CGFloat(max(1, count - 1)), y: 22)
            }
            .contentShape(Capsule())
            .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                let fraction = min(1, max(0, (value.location.x - inset) / travel))
                let next = Int((fraction * CGFloat(count - 1)).rounded())
                if next != index { index = next }
            })
        }.frame(height: 44)
        .accessibilityElement(children: .ignore)
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment: index = min(count - 1, index + 1)
            case .decrement: index = max(0, index - 1)
            @unknown default: break
            }
        }
    }
}

private struct UsageRing: View {
    let fraction: Double?
    var body: some View {
        ZStack {
            Circle().stroke(Color.secondary.opacity(0.2), lineWidth: 3)
            if let fraction {
                Circle().trim(from: 0, to: fraction)
                    .stroke(Color.primary,
                            style: StrokeStyle(lineWidth: 3, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            } else {
                Text("?").font(.system(size: 10, weight: .medium)).foregroundStyle(.secondary)
            }
        }
    }
}

private struct UsageDetails: View {
    @EnvironmentObject var app: AppModel
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var chat: ConversationModel
    let thread: String
    @State private var cards: ResetCardSnapshot?
    @State private var loadingCards = false
    @State private var usingCard = false
    @State private var cardError: String?
    @State private var cardResult: String?
    @State private var selectedCard: ResetCardSnapshot.Card?
    @State private var confirmCard = false
    private var windows: [UsageSnapshot.Window] {
        if let fresh = cards?.windows, !fresh.isEmpty { return fresh }
        return chat.usage?.windows ?? []
    }
    var body: some View {
        NavigationStack {
            List {
                Section("当前对话 · 上下文窗口") {
                    if let context = chat.usage?.context, let fraction = context.fraction,
                       let used = context.used, let capacity = context.capacity {
                        HStack(spacing: 16) {
                            UsageRing(fraction: fraction).frame(width: 38, height: 38)
                            VStack(alignment: .leading, spacing: 4) {
                                Text("\(Int((fraction * 100).rounded()))% 已用").font(.headline)
                                Text("已用 \(used.formatted()) Token，共 \(capacity.formatted())")
                                    .font(.subheadline).foregroundStyle(.secondary)
                            }
                        }.padding(.vertical, 6)
                        Text(chat.usageContextIsCached ? "本次暂未返回用量，显示最近一次有效快照。" : "最近一次服务器用量快照；压缩上下文后会更新，不是累计消耗。")
                            .font(.caption).foregroundStyle(.secondary)
                    } else {
                        Text("服务器暂未提供此对话的上下文用量").foregroundStyle(.secondary)
                    }
                }
                Section("服务器账户额度") {
                    if !windows.isEmpty {
                        ForEach(windows) { window in
                            VStack(alignment: .leading, spacing: 8) {
                                HStack {
                                    Text(window.title)
                                    Spacer()
                                    if let used = window.usedPercent {
                                        Text("\(Int(max(0, min(100, 100 - used)).rounded()))% 剩余").monospacedDigit()
                                    } else { Text("未知") }
                                }
                                if let used = window.usedPercent {
                                    ProgressView(value: max(0, min(1, (100 - used) / 100))).tint(.primary)
                                }
                                Text(window.name).font(.caption).foregroundStyle(.secondary)
                                if let reset = window.resetsAt {
                                    Text("重置时间：\(Date(timeIntervalSince1970: reset).formatted(date: .abbreviated, time: .shortened))")
                                        .font(.caption).foregroundStyle(.secondary)
                                }
                            }.padding(.vertical, 4)
                        }
                    } else { Text("暂无账户额度数据").foregroundStyle(.secondary) }
                    Text("额度属于当前服务器登录的 Codex 账户，不是单个聊天的预算。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let error = chat.usageError ?? chat.usage?.error {
                    Text(error).foregroundStyle(.secondary)
                }
                Button("刷新用量") { Task { await refresh() } }.disabled(loadingCards || usingCard)
                Section("重置卡") {
                    if loadingCards { ProgressView("正在读取重置卡…") }
                    if let balance = cards?.credits {
                        Text("可用 \(balance.availableCount) 张").font(.headline)
                        ForEach(cards?.sortedCards ?? []) { card in
                            Button {
                                selectedCard = card
                                confirmCard = true
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: "arrow.counterclockwise")
                                    VStack(alignment: .leading, spacing: 5) {
                                        Text(card.title == "Full reset" ? "额度重置卡" : (card.title ?? "额度重置卡"))
                                        Text(card.expirationLabel).font(.caption).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Text("使用").font(.subheadline)
                                }.padding(.vertical, 4)
                            }
                            .tint(.primary)
                            .accessibilityIdentifier("resetCard:" + card.id)
                            .disabled(usingCard || loadingCards || cardError != nil || !card.canUse())
                        }
                        if balance.availableCount > 0 && (balance.credits?.isEmpty ?? true) {
                            Text("服务器暂未提供卡片详情，请稍后刷新。").foregroundStyle(.secondary)
                        } else if balance.availableCount == 0 {
                            Text("暂无可用重置卡").foregroundStyle(.secondary)
                        }
                    } else if !loadingCards && cardError == nil {
                        Text("服务器暂未提供重置卡信息").foregroundStyle(.secondary)
                    }
                    if usingCard { ProgressView("正在使用重置卡…") }
                    if let cardResult { Text(cardResult).font(.subheadline) }
                    if let cardError {
                        Text(cardError).font(.subheadline).foregroundStyle(.secondary)
                        Button("重新读取") { Task { await refreshCards() } }.disabled(usingCard || loadingCards)
                    }
                }
            }
            .navigationTitle("上下文与额度").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() }.disabled(usingCard) } }
            .task { await refresh() }
            .refreshable { await refresh() }
            .interactiveDismissDisabled(usingCard)
            .alert("使用这张重置卡？", isPresented: $confirmCard) {
                Button("取消", role: .cancel) { selectedCard = nil }
                Button("确认使用 1 张") {
                    guard let card = selectedCard else { return }
                    Task { await redeem(card) }
                }
            } message: {
                Text("将消耗当前服务器账户的 1 张重置卡，重置符合条件的 Codex 额度。使用后不可撤销。\n\(selectedCard?.expirationLabel ?? "")")
            }
        }
    }
    private func refresh() async {
        async let context: Void = chat.refreshUsage(app: app, thread: thread, force: true)
        await refreshCards()
        await context
    }
    private func refreshCards() async {
        guard !loadingCards else { return }
        loadingCards = true
        defer { loadingCards = false }
        do {
            cards = try await app.request(["op": "reset_cards"], as: ResetCardSnapshot.self)
            cardError = nil
        } catch { cardError = "重置卡读取失败，请检查连接后重试。" }
    }
    private func redeem(_ card: ResetCardSnapshot.Card) async {
        guard !usingCard, card.canUse() else { return }
        usingCard = true
        cardResult = nil
        defer { usingCard = false; selectedCard = nil }
        do {
            let result = try await app.request(card.redemptionFields(), as: ResetCardResult.self)
            card.finishRedemption(result)
            cardResult = result.message
        } catch {
            cardResult = "未能确认使用结果，正在重新读取。再次尝试同一张卡不会重复扣卡。"
        }
        await refresh()
    }
}

/// Keep touch input on the software keyboard even during Device Hub mirroring.
private struct ComposerTextView: UIViewRepresentable {
    @Binding var text: String
    @Binding var focused: Bool
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> TouchTextView {
        let view = TouchTextView()
        view.delegate = context.coordinator
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.positionCaret(_:)))
        tap.cancelsTouchesInView = false
        tap.delegate = context.coordinator
        view.addGestureRecognizer(tap)
        view.backgroundColor = .clear
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.accessibilityLabel = "消息输入框"
        view.accessibilityIdentifier = "messageInput"
        view.textContainerInset = UIEdgeInsets(top: 8, left: 0, bottom: 8, right: 0)
        return view
    }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: TouchTextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width > 0 else { return nil }
        let fitted = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        return CGSize(width: width, height: min(120, max(36, ceil(fitted.height))))
    }
    func updateUIView(_ view: TouchTextView, context: Context) {
        context.coordinator.parent = self
        if view.text != text && view.markedTextRange == nil { view.text = text }
        view.wantsFocus = focused
        if focused && !view.isFirstResponder {
            DispatchQueue.main.async {
                guard context.coordinator.parent.focused, view.window != nil else { return }
                UITextInputContext.current().isHardwareKeyboardInputExpected = false
                view.becomeFirstResponder()
            }
        } else if !focused && view.isFirstResponder { view.resignFirstResponder() }
    }
    final class Coordinator: NSObject, UITextViewDelegate, UIGestureRecognizerDelegate {
        var parent: ComposerTextView
        init(_ parent: ComposerTextView) { self.parent = parent }
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
        private var touchedPosition: UITextPosition?
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard let view = gestureRecognizer.view as? UITextView, touch.tapCount <= 1,
                  view.markedTextRange == nil else { touchedPosition = nil; return false }
            // Focus and keyboard avoidance can move the composer between touch-down and lift.
            touchedPosition = view.closestPosition(to: touch.location(in: view))
            return true
        }
        @objc func positionCaret(_ gesture: UITapGestureRecognizer) {
            guard let view = gesture.view as? UITextView, view.markedTextRange == nil,
                  let position = touchedPosition else { return }
            touchedPosition = nil
            if !view.isFirstResponder { view.becomeFirstResponder() }
            // UIKit's single tap can snap to a word boundary. Apply the precise
            // glyph hit after its interaction has handled this same touch.
            let text = view.text
            DispatchQueue.main.async { [weak view] in
                guard let view, view.isFirstResponder, view.text == text, view.markedTextRange == nil,
                      view.selectedRange.length == 0 else { return }
                view.selectedTextRange = view.textRange(from: position, to: position)
            }
        }
        func textViewDidChange(_ textView: UITextView) { parent.text = textView.text }
        func textViewDidBeginEditing(_ textView: UITextView) { if !parent.focused { parent.focused = true } }
        func textViewDidEndEditing(_ textView: UITextView) { if parent.focused { parent.focused = false } }
    }
    final class TouchTextView: UITextView {
        var wantsFocus = false
        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard window != nil, wantsFocus else { return }
            DispatchQueue.main.async { [weak self] in
                guard let self, self.window != nil, self.wantsFocus else { return }
                UITextInputContext.current().isHardwareKeyboardInputExpected = false
                self.becomeFirstResponder()
            }
        }

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
            UITextInputContext.current().isHardwareKeyboardInputExpected = false
            super.touchesBegan(touches, with: event)
        }
    }
}

private struct TrackHistoryScrolling: ViewModifier {
    @Binding var followLatest: Bool
    let dismissKeyboard: () -> Void
    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollPhaseChange { _, phase in
                // Tracking starts on touch-down, even for a button tap. Moving
                // the composer then shifts that button before touch-up and can
                // swallow its action. Dismiss only after a real drag begins.
                if phase == .interacting { followLatest = false; dismissKeyboard() }
            }
        } else { content }
    }
}

/// Recognize taps alongside SwiftUI row gestures without swallowing buttons,
/// selection, image taps, or the scroll view's pan gesture.
private struct TranscriptKeyboardDismissal: UIViewRepresentable {
    let active: Bool
    let onDismiss: () -> Void
    func makeUIView(context: Context) -> Observer { Observer(onDismiss: onDismiss) }
    func updateUIView(_ view: Observer, context: Context) { view.active = active; view.onDismiss = onDismiss; view.attach() }
    static func dismantleUIView(_ view: Observer, coordinator: ()) { view.detach() }
    final class Observer: UIView, UIGestureRecognizerDelegate {
        var active = false
        var onDismiss: () -> Void
        private weak var scrollView: UIScrollView?
        private lazy var tap: UITapGestureRecognizer = {
            let value = UITapGestureRecognizer(target: self, action: #selector(dismissKeyboard))
            value.cancelsTouchesInView = false
            value.delegate = self
            return value
        }()
        init(onDismiss: @escaping () -> Void) {
            self.onDismiss = onDismiss
            super.init(frame: .zero)
            isUserInteractionEnabled = false
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
        override func didMoveToWindow() { super.didMoveToWindow(); attach() }
        func attach() {
            var ancestor = superview
            while let view = ancestor {
                if let scroll = view as? UIScrollView {
                    if scrollView !== scroll {
                        detach(); scrollView = scroll; scroll.addGestureRecognizer(tap)
                        if #unavailable(iOS 18.0) { scroll.panGestureRecognizer.addTarget(self, action: #selector(dragged(_:))) }
                    }
                    return
                }
                ancestor = view.superview
            }
        }
        func detach() {
            scrollView?.removeGestureRecognizer(tap)
            if #unavailable(iOS 18.0) { scrollView?.panGestureRecognizer.removeTarget(self, action: #selector(dragged(_:))) }
            scrollView = nil
        }
        @objc private func dragged(_ pan: UIPanGestureRecognizer) {
            if pan.state == .began { dismissKeyboard() }
        }
        @objc private func dismissKeyboard() {
            // Finish the tapped row/button's action before keyboard avoidance
            // changes its frame; otherwise SwiftUI may cancel the activation.
            DispatchQueue.main.async { [weak self] in
                guard let self, self.active else { return }
                self.scrollView?.window?.endEditing(true)
                self.onDismiss()
            }
        }
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard active else { return false }
            var view = touch.view
            while let current = view, current !== scrollView {
                if current is UITextField || (current as? UITextView)?.isEditable == true { return false }
                view = current.superview
            }
            return true
        }
    }
}

private struct CameraCapture: UIViewControllerRepresentable {
    let completion: (UIImage?) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(completion: completion) }
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.cameraCaptureMode = .photo
        picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let completion: (UIImage?) -> Void
        init(completion: @escaping (UIImage?) -> Void) { self.completion = completion }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { completion(nil) }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            completion(info[.originalImage] as? UIImage)
        }
    }
}


/// Anchor the visible conversation rather than estimating inserted content height.
@MainActor
final class HistoryViewport: ObservableObject {
    weak var scrollView: UIScrollView?
    private let rows = NSMapTable<NSString, UIView>(keyOptions: .strongMemory, valueOptions: .weakMemory)
    private var anchor: (id: String, y: CGFloat, size: CGSize)?
    private var bookmark: (id: String, y: CGFloat, size: CGSize)?
    private var returning = false
    private var restoring = false
    private var scheduled = false
    private var priorities: [String: Int] = [:]
    func register(_ view: UIView, id: String, priority: Int = 0) {
        rows.setObject(view, forKey: id as NSString)
        priorities[id] = priority
        scheduleRestore()
    }
    func attach(_ scroll: UIScrollView) {
        scrollView = scroll
        if let bookmark { anchor = bookmark; returning = true; scheduleRestore() }
    }
    func saveForDeparture() {
        if let anchor { bookmark = anchor }
        else { rememberPosition() }
    }
    func rememberPosition() {
        guard !restoring, anchor == nil else { return }
        let previous = anchor
        begin()
        if let anchor { bookmark = anchor }
        anchor = previous
    }
    /// Capture the visible leaf before an asynchronous image/Markdown resize.
    /// User dragging always wins; subsequent frames may refine the same anchor.
    func prepareForImageResize() async throws {
        // Decode/download continues during a gesture; publish the new geometry
        // after inertial scrolling settles so UIKit's scroll velocity is intact.
        while let scrollView, scrollView.isTracking || scrollView.isDragging || scrollView.isDecelerating {
            try await Task.sleep(for: .milliseconds(50))
        }
        try Task.checkCancellation()
        prepareForResize()
    }
    func prepareForResize() {
        guard let scrollView, !scrollView.isTracking, !scrollView.isDragging, !scrollView.isDecelerating else { return }
        if anchor == nil { begin() }
    }
    func begin() {
        guard let scrollView else { return }
        let offset = scrollView.contentOffset.y
        let visibleTop = offset + scrollView.adjustedContentInset.top
        let visibleBottom = offset + scrollView.bounds.height - scrollView.adjustedContentInset.bottom
        let keys = rows.keyEnumerator()
        var first: (String, CGRect)?
        var bestPriority = Int.min
        while let key = keys.nextObject() as? NSString {
            guard let view = rows.object(forKey: key), view.window != nil, view.isDescendant(of: scrollView) else { continue }
            let rect = view.convert(view.bounds, to: scrollView)
            guard rect.maxY > visibleTop, rect.minY < visibleBottom else { continue }
            let priority = priorities[key as String] ?? 0
            if priority > bestPriority || (priority == bestPriority && rect.minY < (first?.1.minY ?? .greatestFiniteMagnitude)) {
                first = (key as String, rect); bestPriority = priority
            }
        }
        if let first {
            anchor = (first.0, first.1.minY - offset, scrollView.bounds.size)
        }
    }
    func cancel() { anchor = nil; returning = false }
    func finish() {
        scrollView?.window?.layoutIfNeeded()
        restore()
        scheduleRestore()
    }
    func scheduleRestore() {
        guard !scheduled else { return }
        scheduled = true
        DispatchQueue.main.async { [weak self] in
            self?.scheduled = false
            self?.restore()
            self?.rememberPosition()
        }
    }
    func restore() {
        guard !restoring, let scrollView, let anchor,
              !scrollView.isTracking, !scrollView.isDragging, !scrollView.isDecelerating,
              let row = rows.object(forKey: anchor.id as NSString), row.isDescendant(of: scrollView) else { return }
        guard returning || scrollView.bounds.size == anchor.size else { cancel(); return }
        let rect = row.convert(row.bounds, to: scrollView)
        let target = rect.minY - anchor.y
        guard abs(scrollView.contentOffset.y - target) > 0.5 else { return }
        restoring = true
        UIView.performWithoutAnimation { scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: target), animated: false) }
        restoring = false
    }
}

struct HistoryRowAnchor: UIViewRepresentable {
    let id: String
    let viewport: HistoryViewport
    var priority: Int = 0
    func makeUIView(context: Context) -> Marker { Marker(id: id, viewport: viewport, priority: priority) }
    func updateUIView(_ view: Marker, context: Context) { viewport.register(view, id: id, priority: priority) }
    final class Marker: UIView {
        let id: String
        let viewport: HistoryViewport
        let priority: Int
        init(id: String, viewport: HistoryViewport, priority: Int) {
            self.id = id; self.viewport = viewport; self.priority = priority
            super.init(frame: .zero); isUserInteractionEnabled = false
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
        override func layoutSubviews() { super.layoutSubviews(); viewport.register(self, id: id, priority: priority) }
        override func didMoveToWindow() { super.didMoveToWindow(); viewport.register(self, id: id, priority: priority) }
    }
}

private struct HistoryViewportProbe: UIViewRepresentable {
    let viewport: HistoryViewport
    let onRefresh: () async -> Void
    let onAttach: () -> Void
    func makeUIView(context: Context) -> Probe { Probe(viewport: viewport, onRefresh: onRefresh, onAttach: onAttach) }
    func updateUIView(_ view: Probe, context: Context) { view.onRefresh = onRefresh; view.attach() }
    static func dismantleUIView(_ view: Probe, coordinator: ()) { view.detach() }
    final class Probe: UIView {
        let viewport: HistoryViewport
        var onRefresh: () async -> Void
        let onAttach: () -> Void
        private let refresh = UIRefreshControl()
        private weak var attachedScroll: UIScrollView?
        private var task: Task<Void, Never>?
        private var pullArmed = false
        private var sizeObservation: NSKeyValueObservation?
        private var offsetObservation: NSKeyValueObservation?
        init(viewport: HistoryViewport, onRefresh: @escaping () async -> Void, onAttach: @escaping () -> Void) {
            self.viewport = viewport; self.onRefresh = onRefresh; self.onAttach = onAttach
            super.init(frame: .zero)
            isUserInteractionEnabled = false
            refresh.addTarget(self, action: #selector(loadOlder), for: .valueChanged)
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
        override func didMoveToWindow() { super.didMoveToWindow(); attach() }
        func attach() {
            var ancestor = superview
            while let view = ancestor {
                if let scroll = view as? UIScrollView {
                    guard attachedScroll !== scroll else { return }
                    detach()
                    viewport.attach(scroll); attachedScroll = scroll
                    scroll.alwaysBounceVertical = true
                    sizeObservation = scroll.observe(\.contentSize, options: [.new]) { [weak self] _, _ in
                        MainActor.assumeIsolated { self?.viewport.scheduleRestore() }
                    }
                    offsetObservation = scroll.observe(\.contentOffset, options: [.new]) { [weak self] _, _ in
                        MainActor.assumeIsolated { self?.viewport.rememberPosition() }
                    }
                    scroll.refreshControl = refresh
                    scroll.panGestureRecognizer.addTarget(self, action: #selector(trackPull(_:)))
                    onAttach()
                    return
                }
                ancestor = view.superview
            }
        }
        func detach() {
            if let attachedScroll, viewport.scrollView === attachedScroll {
                viewport.saveForDeparture(); viewport.cancel(); viewport.scrollView = nil
            }
            sizeObservation = nil; offsetObservation = nil
            attachedScroll?.panGestureRecognizer.removeTarget(self, action: #selector(trackPull(_:)))
            if attachedScroll?.refreshControl === refresh { attachedScroll?.refreshControl = nil }
            attachedScroll = nil
            task?.cancel(); task = nil
        }
        @objc private func trackPull(_ pan: UIPanGestureRecognizer) {
            guard let scroll = attachedScroll else { return }
            switch pan.state {
            case .began: pullArmed = false; viewport.cancel()
            case .changed:
                if scroll.contentOffset.y + scroll.adjustedContentInset.top < -60 { pullArmed = true }
            case .ended:
                if pullArmed {
                    pullArmed = false
                    // Some hosting layouts reset the refresh control before it
                    // emits valueChanged. Observe the existing pan, never add a
                    // competing recognizer, and share the same in-flight guard.
                    loadOlder()
                }
            case .cancelled, .failed: pullArmed = false
            default: break
            }
        }
        @objc private func loadOlder() {
            guard task == nil else { return }
            refresh.beginRefreshing()
            task = Task { @MainActor [weak self] in
                guard let self else { return }
                await onRefresh()
                refresh.endRefreshing()
                viewport.finish()
                task = nil
            }
        }
    }
}

private struct AttachmentCardButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body).frame(maxWidth: .infinity, minHeight: 42, alignment: .leading)
            .padding(.horizontal, 10)
            .contentShape(Rectangle())
            .background(configuration.isPressed ? Color.primary.opacity(0.08) : Color.clear, in: RoundedRectangle(cornerRadius: 10))
    }
}

private struct QueuedMessageEditor: View {
    let message: QueuedMessage
    @ObservedObject var chat: ConversationModel
    let thread: String
    @EnvironmentObject private var app: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var text: String
    @State private var saveError: String?
    init(message: QueuedMessage, chat: ConversationModel, thread: String) {
        self.message = message; self.chat = chat; self.thread = thread
        _text = State(initialValue: message.text)
    }
    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if message.uncertain {
                        Text(text).textSelection(.enabled)
                        Text("请先核对聊天记录是否已收到这条消息。这里保留的是原文，不代表仍在排队。")
                            .font(.caption).foregroundStyle(.secondary)
                        Button("复制原文") { UIPasteboard.general.string = text }
                    } else {
                        TextEditor(text: $text).frame(minHeight: 180).accessibilityIdentifier("queuedMessageEditor")
                    }
                    if message.attachmentCount > 0 {
                        Text("保留原消息的 \(message.attachmentCount) 个附件").font(.caption).foregroundStyle(.secondary)
                    }
                    if let saveError { Text(saveError).font(.caption).foregroundStyle(.red) }
                }
            }
            .navigationTitle(message.uncertain ? "查看原文" : "编辑排队消息")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(chat.queueUpdating) }
                if !message.uncertain {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("保存") { Task {
                            if await chat.manageQueue(message, action: "edit", text: text, app: app, thread: thread) { dismiss() }
                            else { saveError = chat.error ?? "未能保存，编辑内容已保留。" }
                        } }.disabled(chat.queueUpdating || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .interactiveDismissDisabled(chat.queueUpdating)
        }.presentationDetents([.medium, .large])
    }
}
