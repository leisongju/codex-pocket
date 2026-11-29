import SwiftUI
import WebKit
import QuickLook
import UniformTypeIdentifiers

struct ChatDocumentOpener {
    let cwd: String?
    let present: (RemoteDocument) -> Void
    func openLink(_ link: String) -> Bool {
        guard let cwd, let document = RemoteDocument.chatLink(link, cwd: cwd) else { return false }
        present(document)
        return true
    }
}
private struct DocumentLinkKey: EnvironmentKey {
    static let defaultValue = ChatDocumentOpener(cwd: nil, present: { _ in })
}
extension EnvironmentValues {
    var chatDocuments: ChatDocumentOpener {
        get { self[DocumentLinkKey.self] }
        set { self[DocumentLinkKey.self] = newValue }
    }
}

struct DocumentBrowser: View {
    let document: RemoteDocument
    let scope: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.layoutDirection) private var layoutDirection
    @State private var path: [RemoteDocument] = []
    var body: some View {
        NavigationStack(path: $path) {
            DocumentReader(document: document, scope: scope, open: { path.append($0) })
                .navigationDestination(for: RemoteDocument.self) { file in
                    DocumentReader(document: file, scope: scope, open: { path.append($0) })
                }
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("返回聊天") { dismiss() } } }
        }
        .overlay(alignment: layoutDirection == .leftToRight ? .leading : .trailing) {
            // Start the touch outside Quick Look's remote view. An ancestor
            // gesture can lose this touch to the PDF thumbnail sidebar.
            DocumentBackEdge {
                if path.isEmpty { dismiss() } else { path.removeLast() }
            }
            .frame(width: DocumentBackEdge.width)
        }
        .ignoresSafeArea(.container, edges: .horizontal)
    }
}

private struct DocumentBackEdge: UIViewRepresentable {
    static let width: CGFloat = 20
    var goBack: () -> Void

    final class Strip: UIView {
        var goBack: (() -> Void)?

        override init(frame: CGRect) {
            super.init(frame: frame)
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--document-demo") {
                isAccessibilityElement = true
                accessibilityIdentifier = "documentBackEdge"
                accessibilityLabel = "返回"
            }
            #endif
            let pan = UIPanGestureRecognizer(target: self, action: #selector(finished(_:)))
            pan.maximumNumberOfTouches = 1
            addGestureRecognizer(pan)
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

        @objc private func finished(_ pan: UIPanGestureRecognizer) {
            guard pan.state == .ended else { return }
            let delta = pan.translation(in: self)
            let velocity = pan.velocity(in: self)
            guard delta.x > abs(delta.y) * 1.4,
                  delta.x >= 48 || (delta.x >= 16 && velocity.x > 350) else { return }
            goBack?()
        }
    }

    func makeUIView(context: Context) -> Strip { Strip(frame: .zero) }
    func updateUIView(_ view: Strip, context: Context) { view.goBack = goBack }
}

@MainActor
final class DocumentReaderModel: ObservableObject {
    @Published var file: CachedDocument?
    @Published var text: String?
    @Published var error: String?
    @Published var loading = false
    @Published var received: Int64 = 0
    @Published var total: Int64 = -1
    private var task: Task<Void, Never>?
    private var revision = UUID()
    private var lease: (DocumentService, String, String)?
    func pin(app: AppModel, scope: String, source: String) {
        guard lease == nil else { return }
        app.documents.pin(scope: scope, source: source)
        lease = (app.documents, scope, source)
    }
    deinit {
        task?.cancel()
        if let lease { Task { @MainActor in lease.0.unpin(scope: lease.1, source: lease.2) } }
    }
    func stop() { revision = UUID(); task?.cancel(); task = nil; loading = false }
    func start(document: RemoteDocument, app: AppModel, scope: String, refresh: Bool = false) {
        stop(); let current = revision
        loading = true; error = nil; file = nil; text = nil
        task = Task {
            do {
                let result = try await app.documents.fetch(document, app: app, scope: scope, refresh: refresh) { [weak self] count, size in
                    guard self?.revision == current else { return }
                    self?.received = count; self?.total = size
                }
                try Task.checkCancellation()
                guard revision == current else { return }
                file = result
                if document.isMarkdown {
                    text = try await DocumentCache.shared.readText(result)
                }
            } catch is CancellationError { }
            catch { if revision == current { self.error = error.localizedDescription } }
            if revision == current { loading = false; task = nil }
        }
    }
}

private struct DocumentReader: View {
    let document: RemoteDocument
    let scope: String
    let open: (RemoteDocument) -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.layoutDirection) private var layoutDirection
    @StateObject private var model = DocumentReaderModel()
    @State private var openedVisualization = false
    @State private var exporting = false
    @State private var sourceMode = false
    private func bytes(_ count: Int64) -> String { ByteCountFormatter.string(fromByteCount: count, countStyle: .file) }
    private func canPreview(_ file: CachedDocument) -> Bool {
        let ext = file.url.pathExtension.lowercased()
        // Quick Look can sniff arbitrary binary as text and stall on huge lines.
        // Preview only known formats; large text keeps a lightweight export card.
        if ["txt", "csv", "json", "log", "py", "swift", "yaml", "yml"].contains(ext) { return file.info.size <= 2 * 1024 * 1024 }
        return ["pdf", "png", "jpg", "jpeg", "heic", "gif", "webp", "doc", "docx", "xls", "xlsx", "ppt", "pptx"].contains(ext)
    }
    var body: some View {
        Group {
            if let file = model.file {
                if document.isMarkdown, let text = model.text {
                    DocumentMarkdown(text: text, document: document, app: app, scope: scope, open: open, raw: sourceMode).id(sourceMode)
                } else if document.isMarkdown {
                    ContentUnavailableView("文件已下载", systemImage: "doc.text", description: Text(model.error ?? "可以保存或分享原文件"))
                } else if ["html", "htm"].contains(file.url.pathExtension.lowercased()) || file.info.mime.lowercased() == "text/html" {
                    ContentUnavailableView {
                        Label(document.name, systemImage: "globe")
                    } description: {
                        Text(model.error ?? bytes(file.info.size))
                    } actions: {
                        Button("用浏览器打开") {
                            Task {
                                do {
                                    try await HTMLBrowser.shared.open(file.url, visualization: document.isVisualization)
                                } catch is CancellationError { }
                                catch { model.error = error.localizedDescription }
                            }
                        }.buttonStyle(.borderedProminent)
                        if document.isWeb, let source = URL(string: document.source) {
                            Button("访问原始网页") { UIApplication.shared.open(source) }
                        }
                    }
                } else if canPreview(file) {
                    // Remote Quick Look content can capture system edge gestures
                    // even beneath an overlay. Keep its actual view off the edge.
                    DocumentQuickLook(url: file.url)
                        .padding(layoutDirection == .leftToRight ? .leading : .trailing, DocumentBackEdge.width)
                }
                else {
                    ContentUnavailableView("文件已下载", systemImage: "doc.fill",
                        description: Text("\(document.name) · \(bytes(file.info.size))\n可从右上角保存到“文件”或分享"))
                }
            } else {
                VStack(spacing: 18) {
                    Image(systemName: "doc.arrow.down").font(.largeTitle)
                    Text(document.name).lineLimit(2)
                    if model.loading {
                        if model.total > 0 { ProgressView(value: Double(model.received), total: Double(model.total)) }
                        else { ProgressView() }
                        Text(model.total >= 0 ? "\(bytes(model.received)) / \(bytes(model.total))" : "正在读取文件信息…")
                            .font(.caption).foregroundStyle(.secondary).monospacedDigit()
                        Button("停止下载", role: .cancel) { model.stop() }.accessibilityIdentifier("stopDocumentDownload")
                    } else {
                        if let error = model.error { Text(error).font(.callout).foregroundStyle(.secondary) }
                        Button("继续下载") { model.start(document: document, app: app, scope: scope) }
                    }
                }.padding(28).frame(maxWidth: 420)
            }
        }
        .navigationTitle(document.name).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    if let file = model.file {
                        Button("保存到文件", systemImage: "folder") { exporting = true }
                        ShareLink(item: file.url) { Label("分享文件", systemImage: "square.and.arrow.up") }
                        if model.text != nil { Button(sourceMode ? "显示排版" : "查看原文", systemImage: "doc.plaintext") { sourceMode.toggle() } }
                    }
                    Button("重新下载最新文件", systemImage: "arrow.clockwise") { model.start(document: document, app: app, scope: scope, refresh: true) }
                } label: { Image(systemName: "ellipsis.circle") }.accessibilityLabel("文件操作").accessibilityIdentifier("documentActions").disabled(model.loading)
            }
        }
        .sheet(isPresented: $exporting) { if let file = model.file { DocumentExporter(url: file.url) } }
        .onAppear {
            model.pin(app: app, scope: scope, source: document.source)
            if model.file == nil && !model.loading { model.start(document: document, app: app, scope: scope) }
        }
        .task(id: model.file?.url) {
            guard document.isVisualization, let file = model.file, !openedVisualization else { return }
            openedVisualization = true
            do { try await HTMLBrowser.shared.open(file.url, visualization: true) }
            catch is CancellationError {} catch { model.error = error.localizedDescription }
        }
        .onDisappear { model.stop() }
    }
}

struct DocumentQuickLook: UIViewControllerRepresentable {
    let url: URL
    func makeCoordinator() -> Coordinator { Coordinator(url) }
    func makeUIViewController(context: Context) -> QLPreviewController {
        let view = QLPreviewController(); view.dataSource = context.coordinator; return view
    }
    func updateUIViewController(_ view: QLPreviewController, context: Context) {
        if context.coordinator.url != url { context.coordinator.url = url; view.reloadData() }
    }
    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var url: URL
        init(_ url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
    }
}
struct DocumentExporter: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIDocumentPickerViewController { UIDocumentPickerViewController(forExporting: [url], asCopy: true) }
    func updateUIViewController(_ controller: UIDocumentPickerViewController, context: Context) { }
}

private struct DocumentMarkdown: UIViewRepresentable {
    let text: String
    let document: RemoteDocument
    let app: AppModel
    let scope: String
    let open: (RemoteDocument) -> Void
    var raw = false
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.add(context.coordinator, name: "content")
        configuration.setURLSchemeHandler(context.coordinator, forURLScheme: "pocket-resource")
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.isOpaque = false; view.backgroundColor = .clear
        view.scrollView.contentInset = UIEdgeInsets(top: 16, left: 0, bottom: 24, right: 0)
        if let url = Bundle.main.url(forResource: "document", withExtension: "html", subdirectory: "Markdown") {
            view.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        }
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) { }
    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        coordinator.loads.values.forEach { $0.cancel() }; coordinator.loads.removeAll()
        view.configuration.userContentController.removeScriptMessageHandler(forName: "content")
        view.navigationDelegate = nil
    }
    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler, WKURLSchemeHandler {
        let parent: DocumentMarkdown
        var loads = [ObjectIdentifier: Task<Void, Never>]()
        init(_ parent: DocumentMarkdown) { self.parent = parent }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            Task { @MainActor in
                let script = parent.raw ? "const m=document.getElementById('message'); m.textContent=source; m.style.whiteSpace='pre-wrap'; m.style.fontFamily='ui-monospace,monospace';" : "window.renderMessage(source)"
                _ = try? await webView.callAsyncJavaScript(script, arguments: ["source": parent.text], in: nil, contentWorld: .page)
            }
        }
        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let value = message.body as? [String: Any] else { return }
            if let copy = value["copy"] as? String { UIPasteboard.general.string = copy }
            if let link = value["link"] as? String, let target = RemoteDocument.resolve(link, relativeTo: parent.document.source) {
                if target.isWeb && RemoteDocument.chatLink(link, cwd: "/") == nil { UIApplication.shared.open(URL(string: target.source)!) }
                else { parent.open(target) }
            }
        }
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            decisionHandler(action.navigationType == .linkActivated ? .cancel : (action.request.url?.isFileURL == true ? .allow : .cancel))
        }
        func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
            let id = ObjectIdentifier(urlSchemeTask)
            guard let url = urlSchemeTask.request.url,
                  let source = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "src" })?.value,
                  let document = RemoteDocument.resolve(source, relativeTo: parent.document.source) else {
                urlSchemeTask.didFailWithError(PocketError("图片链接无效")); return
            }
            loads[id] = Task { @MainActor [weak self] in
                guard let self else { return }
                parent.app.documents.pin(scope: parent.scope, source: document.source)
                defer { parent.app.documents.unpin(scope: parent.scope, source: document.source); loads[id] = nil }
                do {
                    let file = try await parent.app.documents.fetch(document, app: parent.app, scope: parent.scope, imageOnly: true)
                    let bytes = try await DocumentCache.shared.imageBytes(file)
                    try Task.checkCancellation()
                    guard loads[id] != nil else { return }
                    urlSchemeTask.didReceive(URLResponse(url: url, mimeType: "image/jpeg", expectedContentLength: bytes.count, textEncodingName: nil))
                    urlSchemeTask.didReceive(bytes); urlSchemeTask.didFinish()
                } catch {
                    if loads[id] != nil && !Task.isCancelled { urlSchemeTask.didFailWithError(error) }
                }
            }
        }
        func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
            loads.removeValue(forKey: ObjectIdentifier(urlSchemeTask))?.cancel()
        }
    }
}
