import SwiftUI

final class ReadingExpansions {
    var expanded = Set<String>()
    func set(_ id: String, _ value: Bool) {
        if value { expanded.insert(id) } else { expanded.remove(id) }
    }
}
private struct ReadingExpansionsKey: EnvironmentKey {
    static let defaultValue: ReadingExpansions? = nil
}
extension EnvironmentValues {
    var readingExpansions: ReadingExpansions? {
        get { self[ReadingExpansionsKey.self] }
        set { self[ReadingExpansionsKey.self] = newValue }
    }
}
private struct HistoryViewportKey: EnvironmentKey {
    static let defaultValue: HistoryViewport? = nil
}
extension EnvironmentValues {
    var historyViewport: HistoryViewport? {
        get { self[HistoryViewportKey.self] }
        set { self[HistoryViewportKey.self] = newValue }
    }
}
private struct ReadingAnchor: ViewModifier {
    @Environment(\.historyViewport) private var viewport
    let id: String
    let priority: Int
    func body(content: Content) -> some View {
        content.background {
            if let viewport { HistoryRowAnchor(id: id, viewport: viewport, priority: priority) }
        }
    }
}
extension View {
    func readingAnchor(_ id: String, priority: Int = 1) -> some View {
        modifier(ReadingAnchor(id: id, priority: priority))
    }
}
import UIKit

struct ActivityGroup: View {
    let row: TimelineRow
    let thread: String
    var compose: ((QuestionReplyDraft) -> Void)? = nil
    @State private var expanded = false
    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            VStack(alignment: .leading, spacing: 14) {
                ForEach(row.items) { item in TranscriptRow(item: item, thread: thread, expandedByDefault: true, compose: compose) }
            }.padding(.top, 12)
        } label: {
            VStack(alignment: .leading, spacing: 5) {
                Label(row.items.map { item in
                    switch item.kind {
                    case "commandExecution": return "运行了命令"
                    case "fileChange": return "修改了文件"
                    case "mcpToolCall": return "调用了工具"
                    case "webSearch": return "搜索了网页"
                    case "reasoning": return "思考摘要"
                    default: return String(item.title.prefix(50))
                    }
                }.reduce(into: [String]()) { result, title in
                    if !result.contains(title) { result.append(title) }
                }.prefix(3).joined(separator: " · "), systemImage: "terminal")
                    .font(.subheadline).foregroundStyle(.secondary).lineLimit(2)

            }
        }
        .padding(.vertical, 4)
    }
}

struct TranscriptRow: View {
    let item: TranscriptItem
    let thread: String
    var expandedByDefault = false
    var showsFooterTime = false
    var compose: ((QuestionReplyDraft) -> Void)? = nil
    @State private var expanded = false
    @State private var showTime = false
    @ViewBuilder private func assistantBody(_ text: String) -> some View {
        if text.contains(VisualizationBlock.prefix) {
            AssistantMessageBody(text: text, thread: thread).equatable()
        } else {
            MarkdownBody(text: text)
                .simultaneousGesture(TapGesture().onEnded { if !text.contains("[") { showTime.toggle() } })
        }
    }
    var body: some View {
        Group {
            if item.role == "assistant" || item.kind == "reasoning" { message }
            else {
                message.contextMenu {
                    Button("查看时间", systemImage: "clock") { showTime = true }
                    if !item.text.isEmpty {
                        Button("复制文本", systemImage: "doc.on.doc") { UIPasteboard.general.string = item.displayText }
                    }
                }
            }
        }.readingAnchor("item:" + item.id)
    }
    private var message: some View {
        HStack(alignment: .top, spacing: 10) {
            if item.role == "user" { Spacer(minLength: 30) }
            VStack(alignment: .leading, spacing: 12) {
                if item.kind == "networkStatus" {
                    VStack(alignment: .leading, spacing: 8) {
                        if !item.title.isEmpty {
                            Label(item.title, systemImage: "wifi.exclamationmark").font(.subheadline).foregroundStyle(.secondary)
                        }
                        Label { Text(item.text).font(.callout).textSelection(.enabled) } icon: {
                            Image(systemName: "exclamationmark.circle").foregroundStyle(.secondary)
                        }
                    }
                    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Color.primary.opacity(0.12)))
                    .accessibilityIdentifier("modelNetworkStatus")
                } else if item.role == "assistant" {
                    if let blocks = item.bodyBlocks, !blocks.isEmpty {
                        ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                            if let text = block.text { assistantBody(text.trimmingCharacters(in: .whitespacesAndNewlines)).readingAnchor(item.id + ":block:\(index)", priority: 2) }
                            if let imageID = block.imageID, let image = item.images.first(where: { $0.id == imageID }) {
                                RemoteImageView(reference: image, thread: thread).readingAnchor(item.id + ":block:\(index)", priority: 2)
                            }
                        }
                    } else { assistantBody(item.text).readingAnchor(item.id + ":body", priority: 2) }
                } else if item.kind == "reasoning" {
                    MarkdownBody(text: item.text, muted: true).foregroundStyle(.secondary)
                } else if item.role == "user" {
                    UserPromptText(text: item.displayText, messageID: item.id) { showTime.toggle() }
                } else if item.images.isEmpty && (item.questions ?? []).isEmpty {
                    DisclosureGroup(isExpanded: $expanded) {
                        VStack(alignment: .leading, spacing: 8) {
                            if item.kind == "commandExecution" { Text(item.title).font(.system(.caption, design: .monospaced)).textSelection(.enabled) }
                            if !item.detail.isEmpty { Text(item.detail).font(.caption).foregroundStyle(.secondary).textSelection(.enabled) }
                            if !item.text.isEmpty { MarkdownBody(text: item.text) }
                        }.padding(.top, 8)
                    } label: {
                        Label(item.kind == "commandExecution" ? (item.importance == "attention" ? "命令执行失败" : "运行命令") : item.title, systemImage: item.importance == "attention" ? "exclamationmark.triangle" : "chevron.left.forwardslash.chevron.right")
                            .font(.subheadline.weight(.medium)).lineLimit(2)
                            .foregroundStyle(item.importance == "attention" ? Color.orange : Color.secondary)
                    }
                    .onAppear { expanded = expandedByDefault || item.kind == "plan" }
                }
                if showTime {
                    HStack(spacing: 12) {
                        if !showsFooterTime {
                            if let timestamp = item.startedAtMs {
                                Text(Date(timeIntervalSince1970: timestamp / 1000).formatted(date: .abbreviated, time: .standard))
                            } else { Text("服务器未提供此条消息的时间") }
                        }
                        if !item.text.isEmpty {
                            Button { UIPasteboard.general.string = item.displayText } label: { Image(systemName: "doc.on.doc") }
                                .buttonStyle(.plain).accessibilityLabel("复制整条消息")
                        }
                    }.font(.caption).foregroundStyle(.secondary)
                }
                if item.role != "assistant" || item.bodyBlocks?.isEmpty != false {
                    ForEach(item.images) { image in RemoteImageView(reference: image, thread: thread).readingAnchor(item.id + ":image:" + image.id, priority: 2) }
                }
                if let questions = item.questions {
                    ForEach(Array(questions.enumerated()), id: \.offset) { index, question in
                        VStack(alignment: .leading, spacing: 10) {
                            Text(question.title).font(.subheadline.bold())
                            ForEach(question.options ?? [], id: \.self) { option in
                                Button(option) { compose?(QuestionReplyDraft(callID: item.id, index: index, question: question.title, answer: option)) }.buttonStyle(.bordered)
                            }
                            Button("输入回答") { compose?(QuestionReplyDraft(callID: item.id, index: index, question: question.title, answer: "")) }.font(.caption)
                        }.padding(12).background(Color(uiColor: .systemBackground), in: RoundedRectangle(cornerRadius: 12))
                    }
                }
            }
            .padding(item.role == "user" ? 15 : 0)
            .background(item.role == "user" ? Color.black : .clear, in: RoundedRectangle(cornerRadius: 20))
            if item.role == "assistant" { Spacer(minLength: 6) }
        }
    }
}

/// Measure only a bounded preview; very long pasted prompts must not require
/// laying out their entire contents until the reader explicitly expands them.
private struct UserPromptText: View {
    @Environment(\.readingExpansions) private var readingExpansions
    let text: String
    let messageID: String
    var onTextTap: () -> Void
    @ScaledMetric(relativeTo: .callout) private var fontSize: CGFloat = 16
    @State private var width: CGFloat = 0
    @State private var expanded = false
    @State private var canExpand = false
    private let lineLimit = 10
    private var preview: String { String(text.prefix(4096)) }
    private struct Measurement: Hashable {
        let text: String
        let width: CGFloat
        let fontSize: CGFloat
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(expanded ? text : preview)
                .font(.system(size: fontSize)).lineSpacing(4)
                .lineLimit(expanded ? nil : lineLimit)
                .textSelection(.enabled).foregroundStyle(.white)
                .accessibilityIdentifier("userPrompt:" + messageID)
                .simultaneousGesture(TapGesture().onEnded(onTextTap))
            if canExpand || expanded {
                Button {
                    // Avoid animating thousands of lines or moving the reader
                    // to the newest response when only this bubble changes.
                    var transaction = Transaction(); transaction.disablesAnimations = true
                    withTransaction(transaction) { expanded.toggle() }
                } label: {
                    HStack(spacing: 6) {
                        Text(expanded ? "收起" : "显示更多")
                        Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.caption.weight(.semibold))
                    }.font(.callout.weight(.semibold)).foregroundStyle(.white)
                        .frame(minHeight: 32).contentShape(Rectangle())
                }.buttonStyle(.plain)
                    .accessibilityIdentifier("toggleUserPrompt:" + messageID)
                    .accessibilityValue(expanded ? "已展开" : "已折叠")
            }
        }
        .onAppear { expanded = readingExpansions?.expanded.contains("prompt:" + messageID) ?? false }
        .onChange(of: expanded) { _, value in readingExpansions?.set("prompt:" + messageID, value) }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .task(id: Measurement(text: text, width: width, fontSize: fontSize)) {
            guard width > 0 else { return }
            let sample = preview
            let paragraph = NSMutableParagraphStyle(); paragraph.lineSpacing = 4
            let storage = NSTextStorage(string: sample, attributes: [
                .font: UIFont.systemFont(ofSize: fontSize), .paragraphStyle: paragraph
            ])
            let layout = NSLayoutManager()
            let container = NSTextContainer(size: CGSize(width: width, height: .greatestFiniteMagnitude))
            container.lineFragmentPadding = 0
            container.maximumNumberOfLines = lineLimit
            container.lineBreakMode = .byTruncatingTail
            storage.addLayoutManager(layout); layout.addTextContainer(container)
            let range = layout.glyphRange(for: container)
            let truncatedTail = range.length > 0 && layout.truncatedGlyphRange(inLineFragmentForGlyphAt: NSMaxRange(range) - 1).location != NSNotFound
            canExpand = sample != text || NSMaxRange(range) < layout.numberOfGlyphs || truncatedTail
        }
    }
}

// Codex emits a standalone display directive for a generated HTML file.
enum VisualizationBlock: Equatable {
    case markdown(String)
    case document(URL)

    static let prefix = "\u{e200}visualize\u{e202}"
    private struct Payload: Decodable { let path: String }

    static func parse(_ text: String) -> [Self] {
        guard text.contains(prefix) else { return [.markdown(text)] }
        var blocks: [Self] = []
        var proseStart = text.startIndex
        var fence: Substring?
        for line in text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
            let content = line.drop(while: { $0 == " " })
            guard line.distance(from: line.startIndex, to: content.startIndex) <= 3 else { continue }
            if let first = content.first, first == "`" || first == "~" {
                let run = content.prefix(while: { $0 == first })
                if run.count >= 3 {
                    if let open = fence {
                        if first == open.first, run.count >= open.count,
                           content[run.endIndex...].allSatisfy(\.isWhitespace) { fence = nil }
                    } else { fence = run }
                    continue
                }
            }
            guard fence == nil, content.hasPrefix(prefix) else { continue }
            let directive = content.trimmingCharacters(in: .whitespaces)
            guard directive.hasSuffix("\u{e201}"),
                  let payload = try? JSONDecoder().decode(Payload.self, from: Data(directive.dropFirst(prefix.count).dropLast().utf8)),
                  payload.path.hasPrefix("/"), !payload.path.hasPrefix("//"),
                  !payload.path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else { continue }
            let url = URL(fileURLWithPath: payload.path)
            guard ["html", "htm"].contains(url.pathExtension.lowercased()) else { continue }
            let before = text[proseStart..<line.startIndex].trimmingCharacters(in: .newlines)
            if !before.isEmpty { blocks.append(.markdown(before)) }
            blocks.append(.document(url))
            proseStart = line.endIndex
        }
        guard !blocks.isEmpty else { return [.markdown(text)] }
        let tail = text[proseStart...].trimmingCharacters(in: .newlines)
        if !tail.isEmpty { blocks.append(.markdown(tail)) }
        return blocks
    }
}

private struct AssistantMessageBody: View, Equatable {
    let text: String
    let thread: String
    static func == (lhs: Self, rhs: Self) -> Bool { lhs.text == rhs.text && lhs.thread == rhs.thread }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(VisualizationBlock.parse(text).enumerated()), id: \.offset) { _, block in
                switch block {
                case .markdown(let prose): MarkdownBody(text: prose)
                case .document(let url):
                    InlineVisualization(document: RemoteDocument(source: url.absoluteString, isVisualization: true), thread: thread)
                }
            }
        }
    }
}

struct MarkdownBody: View {
    let text: String
    var muted = false
    var body: some View {
        if RichMarkdownView.needsRichLayout(text) { RichMarkdownView(text: text) }
        else { NativeMarkdownBody(text: text, muted: muted).equatable() }
    }
}

// Typing and status polling update the parent view, but unchanged prose should
// not be parsed into attributed Markdown again on each update.
struct NativeMarkdownBody: View, Equatable {
    let text: String
    let muted: Bool
    var body: some View {
        let blocks = text.components(separatedBy: "```")
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                if index % 2 == 1 {
                    let parts = block.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
                    let language = String(parts.first ?? "")
                    let code = parts.count > 1 ? String(parts[1]) : block
                    VStack(alignment: .leading, spacing: 0) {
                        HStack {
                            Text(language.isEmpty ? "代码" : language).font(.caption).foregroundStyle(.secondary)
                            Spacer()
                            Button("复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = code }.font(.caption)
                        }.padding(10)
                        Divider()
                        ScrollView(.horizontal) {
                            Text(code).font(.system(.callout, design: .monospaced)).textSelection(.enabled).padding(12)
                        }
                    }.background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 12))
                } else if !block.isEmpty {
                    SelectableProse(text: block, muted: muted)
                }
            }
        }
    }
}

private struct SelectableProse: UIViewRepresentable {
    @Environment(\.openURL) private var openURL
    @ScaledMetric(relativeTo: .body) private var fontSize: CGFloat = 17
    let text: String
    let muted: Bool

    func makeCoordinator() -> Coordinator { Coordinator(openURL: openURL) }
    func makeUIView(context: Context) -> TextView {
        let view = TextView(usingTextLayoutManager: true)
        view.delegate = context.coordinator
        view.backgroundColor = .clear
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = false
        view.isAccessibilityElement = true
        view.accessibilityTraits = .staticText
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return view
    }
    func updateUIView(_ view: TextView, context: Context) {
        context.coordinator.openURL = openURL
        let style = TextView.Style(text: text, size: fontSize, muted: muted)
        guard view.style != style else { return }
        view.style = style
        view.cachedSize = nil
        view.attributedText = Self.attributedText(style)
    }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: TextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width > 0, width.isFinite else { return nil }
        if let size = uiView.cachedSize, size.width == width { return size }
        let fitted = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let size = CGSize(width: width, height: ceil(fitted.height))
        uiView.cachedSize = size
        return size
    }

    private static func attributedText(_ style: TextView.Style) -> NSAttributedString {
        let prose = style.text.replacingOccurrences(of: #"(?m)^[-*+][ \t]+"#, with: "• ", options: .regularExpression)
        let parsed = (try? AttributedString(markdown: prose, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(prose)
        let result = NSMutableAttributedString(string: "")
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 5
        let regular = UIFont.systemFont(ofSize: style.size)
        let mono = UIFont.monospacedSystemFont(ofSize: style.size, weight: .regular)
        for run in parsed.runs {
            let intent = run.inlinePresentationIntent ?? []
            let base = intent.contains(.code) ? mono : regular
            var traits = base.fontDescriptor.symbolicTraits
            if intent.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
            if intent.contains(.emphasized) { traits.insert(.traitItalic) }
            let font = traits == base.fontDescriptor.symbolicTraits ? base :
                base.fontDescriptor.withSymbolicTraits(traits).map { UIFont(descriptor: $0, size: style.size) } ?? base
            var attributes: [NSAttributedString.Key: Any] = [
                .font: font, .foregroundColor: style.muted ? UIColor.secondaryLabel : UIColor.label, .paragraphStyle: paragraph
            ]
            if intent.contains(.strikethrough) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            if let link = run.link { attributes[.link] = link }
            result.append(NSAttributedString(string: String(parsed.characters[run.range]), attributes: attributes))
        }
        if prose.contains("• ") {
            let bullet = paragraph.mutableCopy() as! NSMutableParagraphStyle
            bullet.headIndent = ("• " as NSString).size(withAttributes: [.font: regular]).width
            (result.string as NSString).enumerateSubstrings(in: NSRange(location: 0, length: result.length), options: .byParagraphs) { string, range, _, _ in
                if string?.hasPrefix("• ") == true {
                    result.addAttribute(.paragraphStyle, value: bullet, range: range)
                }
            }
        }
        return result
    }

    final class TextView: UITextView {
        struct Style: Equatable {
            let text: String
            let size: CGFloat
            let muted: Bool
        }
        var style: Style?
        var cachedSize: CGSize?
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var openURL: OpenURLAction
        init(openURL: OpenURLAction) { self.openURL = openURL }
        func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
            guard case .link(let url) = textItem.content else { return defaultAction }
            return UIAction { [openURL] _ in openURL(url) }
        }
    }
}

private struct ChatImagesKey: EnvironmentKey {
    static let defaultValue: [ImageReference] = []
}
extension EnvironmentValues {
    var chatImages: [ImageReference] {
        get { self[ChatImagesKey.self] }
        set { self[ChatImagesKey.self] = newValue }
    }
}

struct RemoteImageView: View {
    @Environment(\.historyViewport) private var viewport
    @EnvironmentObject var app: AppModel
    @Environment(\.chatImages) private var gallery
    let reference: ImageReference
    let thread: String
    @State private var image: UIImage?
    @State private var error: String?
    @State private var preview = false
    @State private var retry = 0
    private struct LoadID: Hashable { let reference: ImageReference; let retry: Int }
    var body: some View {
        Group {
            if let image {
                Button {
                    var transaction = Transaction()
                    transaction.disablesAnimations = true
                    withTransaction(transaction) { preview = true }
                } label: {
                    Image(uiImage: image).resizable().scaledToFit().frame(maxHeight: 360)
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                }.buttonStyle(.plain).accessibilityLabel("查看图片，支持缩放")
            } else if let error {
                VStack(alignment: .leading, spacing: 6) {
                    Label("图片暂不可用", systemImage: "photo.badge.exclamationmark")
                    Text(Self.imageErrorMessage(error)).font(.caption).foregroundStyle(.secondary)
                    Button("重试") { retry += 1 }
                }.padding(12)
            } else { ProgressView("加载图片…").frame(minHeight: 90) }
        }
        .task(id: LoadID(reference: reference, retry: retry)) {
            do {
                let loaded = try await app.image(reference, thread: thread)
                try await viewport?.prepareForImageResize()
                image = loaded; error = nil
                // Keep cached pixels visible while checking an older snapshot.
                // Remote paths can be overwritten, so a cache is not permanent truth.
                if let fresh = try? await app.image(reference, thread: thread, revalidate: true) {
                    try await viewport?.prepareForImageResize(); image = fresh
                }
            }
            catch is CancellationError { }
            catch { viewport?.prepareForResize(); self.error = error.localizedDescription }
        }
        .fullScreenCover(isPresented: $preview) {
            ImageGallery(references: gallery.isEmpty ? [reference] : gallery, thread: thread, initialID: reference.id, initialImage: image, onDismiss: {
                var transaction = Transaction(); transaction.disablesAnimations = true
                withTransaction(transaction) { preview = false }
            })
            .presentationBackground(.black)
        }
    }
    static func imageErrorMessage(_ error: String) -> String {
        if error.contains("File name too long") {
            return "图片引用解析失败，请重新打开对话后重试。"
        }
        return error.count > 200 ? String(error.prefix(200)) + "…" : error
    }
}

struct ImageGallery: View {
    let onDismiss: () -> Void
    let references: [ImageReference]
    let thread: String
    private let initialID: String
    private let initialImage: UIImage?
    @State private var selectedID: String
    init(references: [ImageReference], thread: String, initialID: String, initialImage: UIImage? = nil, onDismiss: @escaping () -> Void) {
        self.onDismiss = onDismiss
        self.initialID = initialID; self.initialImage = initialImage
        self.references = references; self.thread = thread
        _selectedID = State(initialValue: initialID)
    }
    private var index: Int { references.firstIndex { $0.id == selectedID } ?? 0 }
    var body: some View {
        NavigationStack {
            TabView(selection: $selectedID) {
                ForEach(references) { reference in
                    GalleryPage(reference: reference, thread: thread, initialImage: reference.id == initialID ? initialImage : nil, onDismiss: onDismiss).tag(reference.id)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .accessibilityIdentifier("imageGallery")

            .background(.black).ignoresSafeArea(edges: .bottom)
            .navigationTitle("图片").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("完成", action: onDismiss) }
                ToolbarItemGroup(placement: .bottomBar) {
                    Button("上一张", systemImage: "chevron.left") { selectedID = references[index - 1].id }
                        .disabled(index == 0)
                    Spacer()
                    Text("\(index + 1) / \(references.count)").font(.subheadline.monospacedDigit())
                    Spacer()
                    Button("下一张", systemImage: "chevron.right") { selectedID = references[index + 1].id }
                        .disabled(index + 1 >= references.count)
                }
            }
        }.preferredColorScheme(.dark)
    }
}

private struct GalleryPage: View {
    @EnvironmentObject var app: AppModel
    let reference: ImageReference
    let thread: String
    let onDismiss: () -> Void
    @State private var image: UIImage?
    @State private var error: String?
    @State private var retry = 0
    @State private var saving = false
    @State private var saveMessage: String?
    init(reference: ImageReference, thread: String, initialImage: UIImage?, onDismiss: @escaping () -> Void) {
        self.reference = reference; self.thread = thread; self.onDismiss = onDismiss
        _image = State(initialValue: initialImage)
    }
    var body: some View {
        Group {
            if let image {
                ZoomableImage(image: image, onTap: onDismiss)
                    .contextMenu {
                        Button {
                            guard !saving else { return }
                            saving = true
                            Task {
                                defer { saving = false }
                                do {
                                    try await app.saveImageToPhotos(reference, thread: thread)
                                    saveMessage = "已保存到照片"
                                } catch { saveMessage = error.localizedDescription }
                            }
                        } label: { Label("保存到照片", systemImage: "square.and.arrow.down") }
                        .disabled(saving)
                    }
            }
            else if let error {
                VStack(spacing: 16) {
                    Text("图片加载失败").font(.headline)
                    Text(RemoteImageView.imageErrorMessage(error)).font(.caption)
                    Button("重试") { retry += 1 }
                }.padding()
            } else { ProgressView("加载图片…") }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
        .alert(saveMessage ?? "", isPresented: Binding(get: { saveMessage != nil }, set: { if !$0 { saveMessage = nil } })) {
            Button("好") { saveMessage = nil }
        }
        .task(id: retry) {
            do { image = try await app.image(reference, thread: thread, maxPixelSize: 4096); error = nil }
            catch is CancellationError { }
            catch { if image == nil { self.error = error.localizedDescription } }
        }
    }
}
struct ZoomableImage: UIViewRepresentable {
    let image: UIImage
    let onTap: () -> Void
    func makeCoordinator() -> Coordinator { Coordinator(onTap: onTap) }
    func makeUIView(context: Context) -> UIScrollView {
        let view = UIScrollView()
        view.accessibilityIdentifier = "galleryImage"
        view.delegate = context.coordinator
        view.minimumZoomScale = 1; view.maximumZoomScale = 6
        view.isScrollEnabled = false
        let single = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped))
        let double = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.doubleTapped(_:)))
        double.numberOfTapsRequired = 2
        single.require(toFail: double)
        view.addGestureRecognizer(single)
        view.addGestureRecognizer(double)
        let imageView = UIImageView(image: image)
        imageView.contentMode = .scaleAspectFit
        imageView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        imageView.frame = view.bounds
        view.addSubview(imageView)
        context.coordinator.imageView = imageView
        return view
    }
    func updateUIView(_ view: UIScrollView, context: Context) {
        context.coordinator.onTap = onTap
        context.coordinator.imageView?.image = image
        if view.zoomScale == 1 { context.coordinator.imageView?.frame = view.bounds }
    }
    final class Coordinator: NSObject, UIScrollViewDelegate {
        var imageView: UIImageView?
        var onTap: () -> Void
        init(onTap: @escaping () -> Void) { self.onTap = onTap }
        @objc func tapped() { onTap() }
        @objc func doubleTapped(_ gesture: UITapGestureRecognizer) {
            guard let scroll = gesture.view as? UIScrollView, let imageView else { return }
            if scroll.zoomScale > 1.01 { scroll.setZoomScale(1, animated: true); return }
            let point = gesture.location(in: imageView)
            let scale: CGFloat = 3
            let size = CGSize(width: scroll.bounds.width / scale, height: scroll.bounds.height / scale)
            scroll.zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2,
                                   width: size.width, height: size.height), animated: true)
        }
        func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }
        func scrollViewDidZoom(_ scrollView: UIScrollView) { scrollView.isScrollEnabled = scrollView.zoomScale > 1.01 }
    }
}

struct ApprovalCard: View {
    @EnvironmentObject var app: AppModel
    let request: ApprovalRequest
    @State private var answers: [String: String] = [:]
    @State private var submitting = false
    @State private var error: String?
    private func submit(decision: String? = nil) async {
        submitting = true
        defer { submitting = false }
        do {
            var args = ["op": "answer", "thread": request.threadID, "approval": request.id, "requestID": UUID().uuidString]
            if let decision { args["decision"] = decision }
            else {
                let response = answers.mapValues { ["answers": [$0]] }
                args["answers"] = String(decoding: try JSONEncoder().encode(response), as: UTF8.self)
            }
            _ = try await app.request(args, as: NoteResult.self)
        } catch { self.error = error.localizedDescription }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Label(request.isQuestion ? "需要你的回答" : "需要你的确认", systemImage: "hand.raised")
                .font(.headline).foregroundStyle(.primary)
            if request.isQuestion {
                ForEach(request.questions) { question in
                    VStack(alignment: .leading, spacing: 10) {
                        Text(question.question)
                        ForEach(question.options) { option in
                            Button {
                                answers[question.id] = option.label
                                KeyboardDismissal.dismiss()
                            } label: {
                                HStack(alignment: .top) {
                                    Image(systemName: answers[question.id] == option.label ? "largecircle.fill.circle" : "circle")
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(option.label).multilineTextAlignment(.leading)
                                        if !option.description.isEmpty { Text(option.description).font(.caption).foregroundStyle(.secondary) }
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                                .background(answers[question.id] == option.label ? Color.primary.opacity(0.06) : Color.clear, in: RoundedRectangle(cornerRadius: 12))
                                .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color.primary.opacity(answers[question.id] == option.label ? 0.5 : 0.12)))
                                .contentShape(Rectangle())
                            }.buttonStyle(.plain)
                        }
                        if question.isSecret {
                            SecureField("输入你的回答", text: Binding(get: { answers[question.id] ?? "" }, set: { answers[question.id] = $0 }))
                                .textFieldStyle(.roundedBorder)
                        } else {
                            TextField("输入你的回答", text: Binding(get: { answers[question.id] ?? "" }, set: { answers[question.id] = $0 }), axis: .vertical)
                                .textFieldStyle(.roundedBorder)
                        }
                    }
                }
                Button("提交回答") { KeyboardDismissal.dismiss(); Task { await submit() } }
                    .buttonStyle(.borderedProminent)
                    .disabled(submitting || request.questions.isEmpty || request.questions.contains { answers[$0.id]?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false })
            } else {
                Text(request.summary).textSelection(.enabled)
                if let command = request.command, command != request.summary {
                    Text(command).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                }
                if request.supported {
                    HStack {
                        Button("允许这次") { Task { await submit(decision: "accept") } }.buttonStyle(.borderedProminent)
                        Button("拒绝", role: .destructive) { Task { await submit(decision: "decline") } }.buttonStyle(.bordered)
                    }.disabled(submitting)
                } else {
                    Text("该类型需在原 Codex 客户端处理。").font(.caption).foregroundStyle(.secondary)
                }
            }
            if submitting { ProgressView() }
            if let error { Text(error).font(.caption).foregroundStyle(.orange) }
        }
        .padding(16).background(Color(uiColor: .systemBackground), in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color.primary.opacity(0.12)))
    }
}

struct TurnTimingHeader: View {
    let timing: TurnTiming
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if timing.status == "inProgress", let start = timing.startedAt {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Text("正在处理 " + TranscriptTime.duration(milliseconds: max(0, context.date.timeIntervalSince1970 - start) * 1000))
                }
            } else if let duration = timing.durationMs {
                Text("用时 " + TranscriptTime.duration(milliseconds: duration))
            }
            Divider()
        }.font(.subheadline).foregroundStyle(.secondary)
    }
}

enum TranscriptTime {
    static func replyDate(item: TranscriptItem, timing: TurnTiming?) -> Date? {
        if let ms = item.completedAtMs, ms > 0 { return Date(timeIntervalSince1970: ms / 1000) }
        if let end = timing?.completedAt, end > 0 { return Date(timeIntervalSince1970: end) }
        if let start = timing?.startedAt, start > 0, let duration = timing?.durationMs, duration >= 0 {
            return Date(timeIntervalSince1970: start + duration / 1000)
        }
        if let ms = item.startedAtMs, ms > 0 { return Date(timeIntervalSince1970: ms / 1000) }
        return nil
    }
    static func duration(milliseconds: Double) -> String {
        guard milliseconds.isFinite else { return "—" }
        let seconds = Int(max(0, min(milliseconds / 1000, Double(Int.max / 2))))
        if seconds < 60 { return "\(seconds)秒" }
        if seconds < 3600 { return "\(seconds / 60)分钟 \(seconds % 60)秒" }
        return "\(seconds / 3600)小时 \(seconds / 60 % 60)分钟"
    }
}

struct ConversationTurnView: View, Equatable {
    @Environment(\.readingExpansions) private var readingExpansions
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.turn == rhs.turn && lhs.timing == rhs.timing &&
        lhs.isActive == rhs.isActive && lhs.thread == rhs.thread
    }
    let turn: ConversationTurn
    let timing: TurnTiming?
    var isActive = false
    let thread: String
    var compose: ((QuestionReplyDraft) -> Void)?
    @State private var expanded = false
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let user = turn.user {
                TranscriptRow(item: user, thread: thread, compose: compose)
            }
            if isActive {
                if let timing { TurnTimingHeader(timing: timing) }
                let progress = turn.items.filter { $0.id != turn.user?.id && $0.kind != "fileChange" && $0.isConversationContent }
                if progress.count > 16 {
                    DisclosureGroup("较早的进展（\(progress.count - 16)）", isExpanded: $expanded) {
                        if expanded {
                            ForEach(progress.dropLast(16)) { item in
                                TranscriptRow(item: item, thread: thread, compose: compose)
                            }
                        }
                    }.font(.subheadline).tint(.secondary)
                }
                ForEach(progress.suffix(16)) { item in
                    TranscriptRow(item: item, thread: thread, compose: compose)
                }
            } else if !turn.details.isEmpty {
                DisclosureGroup(isExpanded: $expanded) {
                    VStack(alignment: .leading, spacing: 12) {
                        if expanded {
                            ForEach(turn.details) { item in
                                TranscriptRow(item: item, thread: thread, expandedByDefault: true, compose: compose)
                            }
                        }
                    }.padding(.vertical, 12)
                } label: {
                    if let timing { TurnTimingHeader(timing: timing) }
                    else { Text("处理过程").font(.subheadline).foregroundStyle(.secondary) }
                }.tint(.secondary)
            } else if let timing, turn.answer != nil {
                TurnTimingHeader(timing: timing)
            }
            if !isActive, let answer = turn.answer {
                let date = TranscriptTime.replyDate(item: answer, timing: answer.turnID == turn.turnID ? timing : nil)
                TranscriptRow(item: answer, thread: thread, showsFooterTime: date != nil, compose: compose)
                ForEach(turn.items.drop { $0.id != answer.id }.dropFirst().filter(\.isConversationContent)) { item in
                    TranscriptRow(item: item, thread: thread, compose: compose)
                }
                if let date {
                    Text(date.formatted(date: .abbreviated, time: .shortened))
                        .font(.caption).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                        .accessibilityIdentifier("finalReplyTimestamp")
                }
            }
        }
        .onAppear { expanded = readingExpansions?.expanded.contains("turn:" + turn.id) ?? false }
        .onChange(of: expanded) { _, value in readingExpansions?.set("turn:" + turn.id, value) }
    }
}
