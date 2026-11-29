import SwiftUI
import WebKit

/// Bundle-only Markdown/TeX renderer. Plain prose continues using native Text.
struct RichMarkdownView: View {
    let text: String
    @Environment(\.historyViewport) private var viewport
    @Environment(\.chatDocuments) private var chatDocuments
    @State private var height: CGFloat = 40
    @State private var failed = false
    var body: some View {
        if failed {
            VStack(alignment: .leading, spacing: 6) {
                NativeMarkdownBody(text: text, muted: false).equatable()
                Button("重新显示排版") { failed = false }.font(.caption)
            }
        } else {
            MarkdownWebView(text: text, height: $height, viewport: viewport, openLink: chatDocuments.openLink,
                            onFailure: { failed = true })
                .frame(height: height).frame(maxWidth: .infinity)
        }
    }
    static func needsRichLayout(_ text: String) -> Bool {
        text.contains("$") || text.contains("\\(") || text.contains("\\[") ||
        text.range(of: #"(?m)^(?:[ \t]+[-*+]\s|[ \t]*(?:\|.*\||#{1,6}\s|[-*+]\s+\[[ xX]\]|\d+\.\s|>\s|:?-{3,}:?\s*\|))"#, options: .regularExpression) != nil
    }
}

private struct MarkdownWebView: UIViewRepresentable {
    let text: String
    @Binding var height: CGFloat
    let viewport: HistoryViewport?
    let openLink: (String) -> Bool
    let onFailure: () -> Void
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.add(context.coordinator, name: "content")
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.isOpaque = false; view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        view.scrollView.isScrollEnabled = false
        view.navigationDelegate = context.coordinator
        context.coordinator.webView = view
        if let url = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "Markdown") {
            view.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        } else { DispatchQueue.main.async { context.coordinator.fail() } }
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.render()
    }
    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "content")
        view.navigationDelegate = nil
        coordinator.webView = nil
        coordinator.heightTask?.cancel()
    }
    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        var parent: MarkdownWebView
        weak var webView: WKWebView?
        var ready = false
        var rendered: String?
        var heightTask: Task<Void, Never>?
        init(_ parent: MarkdownWebView) { self.parent = parent }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { ready = true; render() }
        func fail() {
            guard webView != nil else { return }
            ready = false
            heightTask?.cancel()
            parent.onFailure()
        }
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail() }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { fail() }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { fail() }
        func render() {
            guard ready, rendered != parent.text, let webView else { return }
            rendered = parent.text
            let source = parent.text
            Task { @MainActor [weak self, weak webView] in
                guard let self, let webView, self.webView != nil, parent.text == source else { return }
                do {
                    _ = try await webView.callAsyncJavaScript("window.renderMessage(source)", arguments: ["source": source], in: nil, contentWorld: .page)
                } catch {
                    if parent.text == source { fail() }
                }
            }
        }
        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let value = message.body as? [String: Any] else { return }
            if let height = value["height"] as? Double, height.isFinite, height > 0 {
                let measured = CGFloat(ceil(height))
                if abs(parent.height - measured) > 1 {
                    heightTask?.cancel()
                    let source = parent.text
                    heightTask = Task { @MainActor [weak self] in
                        guard let self else { return }
                        do { try await parent.viewport?.prepareForImageResize() }
                        catch { return }
                        guard !Task.isCancelled, parent.text == source else { return }
                        parent.height = measured
                    }
                }
            }
            if let link = value["link"] as? String, !parent.openLink(link),
               let url = URL(string: link), ["http", "https", "mailto"].contains(url.scheme ?? "") { UIApplication.shared.open(url) }
            if let copy = value["copy"] as? String { UIPasteboard.general.string = copy }
        }
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if action.navigationType == .linkActivated {
                if let url = action.request.url, !parent.openLink(url.absoluteString), ["https", "http", "mailto"].contains(url.scheme?.lowercased() ?? "") { UIApplication.shared.open(url) }
                decisionHandler(.cancel)
            } else { decisionHandler(action.request.url?.isFileURL == true ? .allow : .cancel) }
        }
    }
}
