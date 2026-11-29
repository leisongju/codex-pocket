import SwiftUI
import WebKit

struct VisualizationKey: Hashable {
    let scope: String
    let source: String
    let width: Int
    let dark: Bool
}

/// A short working set for scrolling. The versioned PNG on disk remains the backing store.
@MainActor @Observable
final class VisualizationMemoryCache {
    private(set) var revision = 0
    @ObservationIgnored private var entries: [(key: VisualizationKey, image: UIImage, bytes: Int)] = []
    private let budget = 40 * 1024 * 1024

    func image(for key: VisualizationKey) -> UIImage? {
        entries.last { entry in
            entry.key == key || (key.width == 0 && entry.key.scope == key.scope &&
                entry.key.source == key.source && entry.key.dark == key.dark)
        }?.image
    }

    func reuse(_ key: VisualizationKey) -> UIImage? {
        guard let index = entries.firstIndex(where: { $0.key == key }) else { return nil }
        let entry = entries.remove(at: index)
        entries.append(entry)
        return entry.image
    }

    func store(_ image: UIImage, for key: VisualizationKey) {
        guard let pixels = image.cgImage else { return }
        let bytes = pixels.bytesPerRow * pixels.height
        guard bytes <= budget else { return }
        entries.removeAll { $0.key == key }
        var total = entries.reduce(bytes) { $0 + $1.bytes }
        while !entries.isEmpty && (total > budget || entries.count >= 12) {
            total -= entries.removeFirst().bytes
        }
        entries.append((key, image, bytes))
    }

    func invalidate(scope: String?, source: String? = nil) {
        revision += 1
        entries.removeAll { (scope == nil || $0.key.scope == scope) && (source == nil || $0.key.source == source) }
    }
}

struct InlineVisualization: View {
    let document: RemoteDocument
    let thread: String
    @EnvironmentObject private var app: AppModel
    @Environment(\.chatDocuments) private var documents
    @Environment(\.historyViewport) private var viewport
    @Environment(\.colorScheme) private var scheme
    @State private var width = 0
    @State private var visible = false
    @State private var displayed: (key: VisualizationKey, revision: Int, image: UIImage)?
    @State private var generating = false
    @State private var aspect: CGFloat?

    private struct Request: Hashable {
        let key: VisualizationKey
        let revision: Int
        let visible: Bool
    }

    var body: some View {
        let cache = app.documents.visualizations
        let key = VisualizationKey(scope: app.documentScope(thread: thread), source: document.source,
                                   width: width, dark: scheme == .dark)
        let request = Request(key: key, revision: cache.revision, visible: visible)
        let image = displayed.flatMap { $0.key == key && $0.revision == request.revision ? $0.image : nil } ?? cache.image(for: key)
        Button {
            documents.present(document)
        } label: {
            if let image {
                Image(uiImage: image).resizable().aspectRatio(contentMode: .fit)
                    .accessibilityIdentifier("visualizationSnapshot")
            } else {
                HStack {
                    if generating { ProgressView() }
                    Label(generating ? "正在生成图表预览…" : "查看完整图表", systemImage: "chart.bar")
                }.font(.callout).frame(maxWidth: .infinity, minHeight: aspect.map { CGFloat(width) / $0 } ?? 70, alignment: .leading)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("查看可视化")
        .accessibilityValue(image == nil ? "文件" : "图表预览")
        .accessibilityHint("打开交互版")
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: Int.self) { Int($0.size.width / 8) * 8 } action: { width = $0 }
        .modifier(VisualizationVisibility(visible: $visible))
        .task(id: request) {
            generating = false
            guard request.visible, key.width > 0 else { displayed = nil; return }
            do {
                let preview: UIImage
                if let hot = cache.reuse(key) {
                    preview = hot
                } else {
                    preview = try await VisualizationSnapshot.preview(document, app: app, scope: key.scope,
                        width: key.width, dark: key.dark) { generating = true }
                    try Task.checkCancellation()
                    if aspect != preview.size.width / preview.size.height {
                        try await viewport?.prepareForImageResize()
                    }
                }
                try Task.checkCancellation()
                guard request.revision == cache.revision else { return }
                aspect = preview.size.width / preview.size.height
                displayed = (key, request.revision, preview)
                generating = false
            } catch {
                if !Task.isCancelled { generating = false }
            }
        }
        .onDisappear { displayed = nil }
    }
}

private struct VisualizationVisibility: ViewModifier {
    @Binding var visible: Bool
    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
        } else {
            content.onAppear { visible = true }.onDisappear { visible = false }
        }
    }
}

@MainActor
enum VisualizationSnapshot {
    nonisolated static let header = """
        <!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>:root{color-scheme:light dark;--font-size-base:16px;--primary:#2965c7;--muted:#ececec;--viz-series-1:var(--primary);--foreground:#222;--background:white;--muted-foreground:#666;font:1rem system-ui}
        @media(prefers-color-scheme:dark){:root{--primary:#80adff;--muted:#343438;--foreground:#eee;--background:#171719;--muted-foreground:#aaa}}
        body{color:var(--foreground);background:var(--background);margin:8px}.text-small{font-size:.85em}.text-muted{color:var(--muted-foreground)}.text-end{text-align:end}.tabular-nums{font-variant-numeric:tabular-nums}img,svg,canvas{max-width:100%}</style>
        """
    nonisolated static let snapshotPolicy = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'\">"
    private static let slots = ImageTransferSlots(limit: 1)
    private static let automaticLimit: Int64 = 8 * 1024 * 1024

    static func preview(_ document: RemoteDocument, app: AppModel, scope: String, width: Int, dark: Bool,
                        willRender: () -> Void = {}) async throws -> UIImage {
        let memory = app.documents.visualizations
        let key = VisualizationKey(scope: scope, source: document.source, width: width, dark: dark)
        if let hit = memory.reuse(key) { return hit }
        let revision = memory.revision
        func remember(_ image: UIImage) throws -> UIImage {
            try Task.checkCancellation()
            guard revision == memory.revision else { throw CancellationError() }
            memory.store(image, for: key)
            return image
        }
        let file = try await app.documents.fetch(document, app: app, scope: scope, maxBytes: automaticLimit)
        let name = "viz-2-\(DocumentCache.digest(file.info.version))-\(width)-\(dark ? "dark" : "light").png"
        let cache = DocumentCache.shared
        if let hit = await cache.visualizationImage(file: file, name: name) { return try remember(hit) }
        // Only one live web view, even when expanding a long conversation.
        await slots.acquire()
        defer { slots.release() }
        try Task.checkCancellation()
        if let hit = await cache.visualizationImage(file: file, name: name) { return try remember(hit) }
        try Task.checkCancellation()
        willRender()
        let source = try await cache.visualizationSource(file: file, limit: automaticLimit)
        let image = try await render(source: source, width: width, dark: dark)
        try Task.checkCancellation()
        await cache.storeVisualization(image, file: file, name: name)
        return try remember(image)
    }

    private static func render(source: String, width: Int, dark: Bool) async throws -> UIImage {
        guard let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first else {
            throw PocketError("窗口暂不可用")
        }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: CGRect(x: 0, y: window.safeAreaInsets.top, width: CGFloat(width), height: 1), configuration: config)
        let navigation = SnapshotNavigation()
        view.navigationDelegate = navigation
        view.overrideUserInterfaceStyle = dark ? .dark : .light
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.isUserInteractionEnabled = false
        view.accessibilityElementsHidden = true
        window.insertSubview(view, at: 0)
        defer { view.stopLoading(); view.removeFromSuperview(); view.navigationDelegate = nil }
        view.loadHTMLString(source, baseURL: nil)
        let deadline = ContinuousClock.now + .seconds(6)
        var previous = 0
        while ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(80))
            // Wait for scripts, image decode/layout and two matching measurements.
            let measure = """
                (() => {
                  if (document.readyState !== 'complete' || !document.body) return 0;
                  const images = [...document.images];
                  if (!images.every(i => i.complete)) return 0;
                  if (document.querySelector('script[src],link[rel~="stylesheet"][href],iframe') ||
                      images.some(i => i.src && !i.naturalWidth)) return -1;
                  if (!document.body.innerText.trim() && !document.querySelector('svg,canvas,img,main > *,section > *,[role=img]')) return 0;
                  return Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
                })()
                """
            let result = try await view.evaluateJavaScript(measure) as? NSNumber
            let height = result?.intValue ?? 0
            guard height >= 0 else { throw PocketError("请打开完整图表") }
            if height > 1, height == previous {
                // Very tall reports show their first section; tapping opens the full report.
                view.frame.size.height = CGFloat(min(height, 1800))
                view.layoutIfNeeded()
                view.scrollView.setContentOffset(.zero, animated: false)
                try await Task.sleep(for: .milliseconds(70))
                let snapshot = WKSnapshotConfiguration()
                snapshot.rect = view.bounds
                snapshot.snapshotWidth = NSNumber(value: min(Double(width), 1400 / Double(window.screen.scale)))
                return try await view.takeSnapshot(configuration: snapshot)
            }
            previous = height
        }
        throw PocketError("请打开完整图表")
    }

    private final class SnapshotNavigation: NSObject, WKNavigationDelegate {
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            decisionHandler(action.request.url?.absoluteString == "about:blank" && action.targetFrame?.isMainFrame == true ? .allow : .cancel)
        }
    }
}
