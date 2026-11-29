import SwiftUI

struct LoadedChatContent: Sendable {
    var messages = 0
    var textBytes: Int64 = 0
    nonisolated static func measure(_ items: [TranscriptItem]) -> Self {
        var result = Self()
        for item in items where item.isConversationContent {
            result.messages += 1
            result.textBytes += Int64(item.text.utf8.count)
        }
        return result
    }
}

struct CacheManagementView: View {
    @EnvironmentObject private var app: AppModel
    let scope: String?
    private struct Snapshot {
        let currentFiles: Int64
        let totalFiles: Int64
        let images: ImageDiskCache.Usage
        let currentHistory: Int64
        let totalHistory: Int64
        let currentText: LoadedChatContent
        let totalText: LoadedChatContent
    }
    @State private var snapshot: Snapshot?
    @State private var working = false
    @State private var measuring = false
    @State private var confirmAll = false
    @State private var confirmChat = false
    @State private var error: String?
    private func size(_ value: Int64) -> String {
        if value > 0 && value < 1000 { return "\(value) B" }
        return ByteCountFormatter.string(fromByteCount: value, countStyle: .file)
    }
    private func measure() async {
        while measuring {
            do { try await Task.sleep(for: .milliseconds(20)) } catch { return }
        }
        guard !Task.isCancelled else { return }
        measuring = true
        defer { measuring = false }
        let text = await app.cacheContents(scope: scope)
        async let allFiles = DocumentCache.shared.usage()
        async let files = DocumentCache.shared.usage(scope: scope)
        async let images = ImageDiskCache.shared.usageSnapshot(scope: scope)
        async let currentHistory = HistoryDiskCache.shared.usage(scope: scope)
        async let allHistory = HistoryDiskCache.shared.usage()
        snapshot = await Snapshot(currentFiles: files, totalFiles: allFiles, images: images,
                                  currentHistory: currentHistory, totalHistory: allHistory, currentText: text.current, totalText: text.total)
    }
    private func clear(all: Bool) {
        working = true
        Task {
            do {
                app.clearImageMemory()
                try await HistoryDiskCache.shared.clear(scope: all ? nil : scope)
                try await app.documents.clear(scope: all ? nil : scope)
                try await ImageDiskCache.shared.clear(scope: all ? nil : scope)
                await measure()
            } catch { self.error = error.localizedDescription }
            working = false
        }
    }
    @ViewBuilder private func contentRows(_ content: LoadedChatContent, id: String) -> some View {
        LabeledContent("已加载聊天内容", value: "\(content.messages) 条")
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("已加载聊天内容")
            .accessibilityValue("\(content.messages) 条")
            .accessibilityIdentifier(id)
        LabeledContent("正文文字（内存）", value: size(content.textBytes))
    }
    var body: some View {
        List {
            if let snapshot {
                if scope != nil {
                    Section("当前聊天") {
                        contentRows(snapshot.currentText, id: "currentChatMessageCount")
                        LabeledContent("聊天记录缓存", value: size(snapshot.currentHistory))
                        LabeledContent("下载文件", value: size(snapshot.currentFiles))
                        LabeledContent("图片缓存", value: size(snapshot.images.current))
                        LabeledContent("本机文件占用", value: size(snapshot.currentHistory + snapshot.currentFiles + snapshot.images.current))
                        Button("清理当前聊天缓存", role: .destructive) { confirmChat = true }.disabled(working)
                    }
                }
                Section("全部聊天") {
                    contentRows(snapshot.totalText, id: "allChatMessageCount")
                    LabeledContent("聊天记录缓存", value: size(snapshot.totalHistory))
                    LabeledContent("下载文件", value: size(snapshot.totalFiles))
                    LabeledContent("图片缓存", value: size(snapshot.images.total))
                    LabeledContent("本机文件占用", value: size(snapshot.totalHistory + snapshot.totalFiles + snapshot.images.total))
                    if snapshot.images.unassigned > 0 {
                        LabeledContent("其中未归属聊天的图片", value: size(snapshot.images.unassigned))
                    }
                    Button("清理全部缓存", role: .destructive) { confirmAll = true }.disabled(working)
                }
            } else { ProgressView("正在统计缓存…") }
            Section {
                Text("正文文字按 UTF-8 数据量统计，仅表示已加载内容，不是磁盘占用或 App 实际内存。聊天记录缓存是独立保存到本机磁盘的分页副本。")
                Text("清理移除本机聊天记录副本、下载文件、下载片段和图片，保留正在阅读的聊天内容；不会删除服务器聊天、文件或已保存到“文件”的副本。")
                Text("聊天记录、文件和图片缓存均不设固定总量上限。下载时检查手机剩余空间，你可以随时手动清理。部分旧图片会在加载对应聊天后补齐归属，始终计入全部图片缓存。")
            }.font(.footnote).foregroundStyle(.secondary)
            if working { ProgressView("正在清理…") }
        }
        .navigationTitle("缓存管理").navigationBarTitleDisplayMode(.inline)
        .refreshable { await measure() }
        .task {
            await measure()
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
                if !working { await measure() }
            }
        }
        .confirmationDialog("清理当前聊天的本机缓存？", isPresented: $confirmChat) { Button("清理缓存", role: .destructive) { clear(all: false) } }
        .confirmationDialog("清理全部聊天的本机缓存？", isPresented: $confirmAll) { Button("清理全部缓存", role: .destructive) { clear(all: true) } }
        .alert("未能完成清理", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) { Button("知道了") { error = nil } } message: { Text(error ?? "") }
    }
}
