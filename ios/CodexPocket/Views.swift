import SwiftUI
import UIKit

struct ConnectionView: View {
    @EnvironmentObject var hub: ServerHub
    @EnvironmentObject var model: AppModel
    @State private var publicKey = ""
    @State private var serverSheet = false
    @State private var deletingServer = false
    @State private var showDetails = false
    var body: some View {
        NavigationStack {
            Form {
                Section("已保存的服务器") {
                    Picker("选择服务器", selection: Binding(
                        get: { model.serverLibrary.selectedID },
                        set: { hub.activate($0) }
                    )) {
                        ForEach(hub.saved) { server in
                            Text(server.displayName).tag(server.id)
                        }
                    }
                    DisclosureGroup("管理服务器") {
                    TextField("名称，例如：开发服务器", text: $model.serverName)
                        .accessibilityLabel("服务器名称")
                    Button("新增服务器", systemImage: "plus") { hub.configureAnother() }
                    Button("删除当前服务器", role: .destructive) { deletingServer = true }
                    }
                }
                Section {
                    Label(model.profile.host.isEmpty ? "添加一台服务器，开始你的对话" : "\(model.profile.username)@\(model.profile.host):\(model.profile.port)", systemImage: "server.rack")
                        .font(.subheadline).foregroundStyle(.secondary)
                    Button {
                        withAnimation { showDetails.toggle() }
                    } label: {
                        Label(showDetails ? "收起连接配置" : "编辑连接配置", systemImage: showDetails ? "chevron.up" : "slider.horizontal.3")
                    }
                }
                if showDetails {
                Section {
                    TextField("公网 IP 或域名", text: $model.profile.host)
                        .keyboardType(.URL)
                    TextField("SSH 端口", text: $model.profile.port).keyboardType(.numberPad)
                    TextField("登录用户名", text: $model.profile.username)
                } header: {
                    Text("服务器")
                } footer: {
                    Text("服务器配置自动保存在本机，连接失败也会保留。下次打开可继续使用。")
                }
                Section("登录方式") {
                    Picker("认证", selection: $model.profile.auth) {
                        Text("本机密钥").tag("key")
                        Text("密码").tag("password")
                    }.pickerStyle(.segmented)
                    if model.profile.auth == "password" {
                        SecureField("SSH 密码（保存到钥匙串）", text: $model.password)
                        Text("仅支持服务器启用的密码认证；暂不支持交互式 MFA。")
                            .font(.caption).foregroundStyle(.secondary)
                    } else {
                        DisclosureGroup("本机公钥与配置说明") {
                        Text("将下方公钥添加到服务器用户的 ~/.ssh/authorized_keys。私钥保存在此 iPhone 的钥匙串。")
                            .font(.caption).foregroundStyle(.secondary)
                        Text(publicKey).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                        Button("复制本机公钥", systemImage: "doc.on.doc") {
                            UIPasteboard.general.string = publicKey
                        }.disabled(publicKey.isEmpty)
                        }
                    }
                }
                Section {
                    TextField("ssh-ed25519 AAAA…", text: $model.profile.hostPublicKey)
                        .keyboardType(.asciiCapable)
                        .accessibilityLabel("服务器主机公钥")
                        .font(.system(.caption, design: .monospaced))
                } header: { Text("服务器主机公钥") } footer: {
                    Text("在已信任的服务器连接中执行 cat /etc/ssh/ssh_host_ed25519_key.pub，粘贴完整一行。用于核验服务器身份。")
                }
                DisclosureGroup("高级设置") {
                    TextField("桥接脚本路径", text: $model.profile.bridgePath)
                        .font(.system(.caption, design: .monospaced))
                }
                }
                Section {
                    Button {
                        Task { await model.connect() }
                    } label: {
                        HStack {
                            Spacer()
                            if model.connecting { ProgressView() }
                            Text(model.connecting ? "正在连接…" : "连接服务器").bold()
                            Spacer()
                        }
                    }.buttonStyle(.borderedProminent)
                        .listRowBackground(Color.clear)
                        .disabled(model.connecting || model.profile.host.isEmpty || model.profile.username.isEmpty)
                }
                Section {
                    NavigationLink("隐私与数据") { PrivacyView() }
                    Button("先预览聊天界面", systemImage: "play.rectangle") { model.preview() }
                    Text("演示数据与真实服务器分开，预览不发送任何消息。")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .disabled(model.connecting)
            .confirmationDialog("删除“\(model.serverName.isEmpty ? model.profile.host : model.serverName)”的连接配置？", isPresented: $deletingServer, titleVisibility: .visible) {
                Button("删除配置", role: .destructive) { hub.deleteCurrentConfiguration() }
            } message: {
                Text("只删除本机连接配置，不影响服务器上的会话。钥匙串中的登录凭据保留。")
            }
            .navigationTitle("连接服务器")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    if model.connecting {
                        Button("取消连接") { Task { await model.cancelConnection() } }
                    } else {
                        Button("服务器", systemImage: "server.rack") { serverSheet = true }
                    }
                }
            }
            .sheet(isPresented: $serverSheet) { ConnectedServersSheet() }
            .navigationBarTitleDisplayMode(.large)
            .onAppear { hub.refresh(); showDetails = model.profile.host.isEmpty }
            .onChange(of: model.serverName) { _, _ in hub.refresh() }
            .onChange(of: model.serverLibrary.selectedID) { _, _ in showDetails = model.profile.host.isEmpty }
            .task {
                do { publicKey = try Secrets.publicKey() }
                catch { model.error = error.localizedDescription }
            }
        }
    }
}

struct PanesView: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        List {
            Section {
                ForEach(model.panes) { pane in
                    NavigationLink { PaneView(pane: pane) } label: {
                        VStack(alignment: .leading, spacing: 5) {
                            Text("\(pane.session) · \(pane.id)")
                            Text("\(pane.command) · \(pane.managed ? "已启用输入" : "仅查看")")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            } footer: {
                Text("仅显示同一 SSH 用户的 tmux 窗格。使用服务器上的 codex-pocket 启动 Codex 后可在此操作。")
            }
        }
        .navigationTitle("终端辅助")
        .refreshable { await model.refreshPanes() }
        .task { await model.refreshPanes() }
    }
}

struct PaneView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    let pane: Pane
    @State private var screen = ""
    @State private var busy = false
    @State private var interrupt = false
    @State private var draft = ""
    private func refresh() async {
        do { screen = try await model.request(["op": "screen", "pane": pane.id], as: ScreenResult.self).text }
        catch { screen = error.localizedDescription }
    }
    private func operate(key: String? = nil) async {
        busy = true
        defer { busy = false }
        do {
            var args = ["op": key == nil ? "send" : "key", "pane": pane.id, "requestID": UUID().uuidString]
            if let key { args["key"] = key } else { args["text"] = draft }
            _ = try await model.request(args, as: NoteResult.self)
            if key == nil { draft = "" }
            await refresh()
        } catch { model.error = error.localizedDescription }
    }
    var body: some View {
        VStack(spacing: 8) {
            ScrollView([.vertical, .horizontal]) {
                Text(screen).font(.system(size: 12, design: .monospaced))
                    .textSelection(.enabled).padding().frame(maxWidth: .infinity, alignment: .leading)
            }
            if pane.managed {
                HStack {
                    ForEach(["Up", "Down", "Tab", "Escape", "Enter"], id: \.self) { key in
                        Button(key) { Task { await operate(key: key) } }.font(.caption)
                    }
                    Button("中断", role: .destructive) { interrupt = true }.font(.caption)
                }.disabled(busy)
                HStack {
                    TextField("发送到终端", text: $draft, axis: .vertical).lineLimit(1...4)
                    Button("发送") { Task { await operate() } }.disabled(busy || draft.isEmpty)
                }.padding().background(.bar)
            }
        }
        .navigationTitle(pane.session)
        .confirmationDialog("向此 Codex 终端发送 Ctrl-C？", isPresented: $interrupt) {
            Button("发送 Ctrl-C", role: .destructive) { Task { await operate(key: "C-c") } }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await refresh()
                do { try await Task.sleep(for: .seconds(2)) } catch { break }
            }
        }
    }
}
