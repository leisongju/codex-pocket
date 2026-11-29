import Foundation
import UIKit

// All values below are explicitly demo data, never used as real model capabilities.
@MainActor
enum DemoData {
    #if DEBUG
    static var fileFixtures: [String: Data] = [:]
    static var fileReads: [String: Int] = [:]
    static func documentBytes(_ path: String) -> Data {
        if let fixture = fileFixtures[path] { return fixture }
        if path.hasSuffix("large-transfer.png") {
            let format = UIGraphicsImageRendererFormat(); format.scale = 1
            let picture = UIGraphicsImageRenderer(size: CGSize(width: 2400, height: 1350), format: format).image { context in
                UIColor.systemTeal.setFill(); context.fill(CGRect(x: 0, y: 0, width: 2400, height: 1350))
            }
            var bytes = picture.pngData()!; bytes.append(Data(repeating: 0, count: 9 * 1024 * 1024))
            fileFixtures[path] = bytes
            return bytes
        }
        if path.hasSuffix("image.png") { return UIImage(systemName: "checkmark.circle.fill")!.pngData()! }
        if path.hasSuffix("chart.html") {
            return Data(#"<section><h2>样本对比</h2><button onclick="this.textContent='已切换'">切换图表</button></section>"#.utf8)
        }
        if path.hasSuffix("report.html") {
            return Data("""
                <!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
                <title>Pocket HTML report</title><button onclick="this.textContent='图表已切换'">切换图表</button>
                """.utf8)
        }
        if path.hasSuffix("report.pdf") {
            return UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 400, height: 600)).pdfData { context in
                context.beginPage(); ("PDF preview fixture" as NSString).draw(at: CGPoint(x: 20, y: 30), withAttributes: [.font: UIFont.systemFont(ofSize: 20)])
            }
        }
        if path.hasSuffix("progress.json") { return Data(#"{"completed":42,"status":"running"}"#.utf8) }
        if path.hasSuffix("large.bin") { return Data(repeating: 65, count: 4 * 1024 * 1024) }
        if path.hasSuffix("details.md") { return Data("# Relative document opened\n\n相对路径跳转成功。".utf8) }
        return Data("# Markdown document fixture\n\n| 项目 | 状态 |\n| --- | --- |\n| 缓存 | 正常 |\n\n![相对路径图片](images/image.png)\n\n[相对文档](details.md)\n\n[PDF 文件](report.pdf)\n\n正文末尾标记。".utf8)
    }
    nonisolated static func largeImageBytes() async throws -> Data {
        try await Task.detached(priority: .userInitiated) {
            let format = UIGraphicsImageRendererFormat(); format.scale = 1
            let image = UIGraphicsImageRenderer(size: CGSize(width: 3200, height: 1800), format: format).image { context in
                for y in 0..<36 { for x in 0..<64 {
                    UIColor(hue: CGFloat((x * 7 + y * 11) % 100) / 100, saturation: 0.7, brightness: 0.85, alpha: 1).setFill()
                    context.fill(CGRect(x: x * 50, y: y * 50, width: 50, height: 50))
                } }
            }
            guard let bytes = image.pngData() else { throw PocketError("测试图片生成失败") }
            return bytes
        }.value
    }
    #endif
    static var threads: [[String: Any]] = [
        ["id": "11111111-1111-4111-8111-111111111111", "title": "完善手机聊天体验", "cwd": "/home/demo/codex-pocket"],
        ["id": "22222222-2222-4222-8222-222222222222", "title": "分析项目进度图", "cwd": "/home/demo/analytics"],
        ["id": "33333333-3333-4333-8333-333333333333", "title": "修复失败的测试", "cwd": "/home/demo/codex-pocket"]
    ]
    static var readingPositionVisitedOther = false
    static var sent: [String: [[String: Any]]] = [:]
    static var uploads: [String: Data] = [:]
    static var queued: [String: [[String: Any]]] = [:]
    static var permissions: [String: String] = [:]
    static var queueSeeded = false
    static var livePolls = 0
    static var resolved = Set<String>()
    static var goals: [String: [String: Any]] = [:]
    static var redeemedCards = Set<String>()
    static let firstThread = "11111111-1111-4111-8111-111111111111"
    static func item(_ id: String, kind: String = "agentMessage", role: String = "assistant", title: String = "Codex", text: String,
                     importance: String = "visible", images: [[String: Any]] = []) -> [String: Any] {
        ["id": id, "kind": kind, "turnID": "demo-turn", "role": role, "title": title, "text": text,
         "detail": "", "images": images, "importance": importance, "status": "completed"]
    }
    static func response<T: Decodable>(_ fields: [String: String], as: T.Type) throws -> T {
        let op = fields["op"] ?? ""
        let thread = fields["thread"] ?? firstThread
        let result: [String: Any]
        #if DEBUG
        if (ProcessInfo.processInfo.arguments.contains("--document-demo") || fileFixtures[fields["path"] ?? ""] != nil) && ["file_stat", "file_chunk"].contains(op) {
            fileReads[op, default: 0] += 1
            let path = fields["path"] ?? ""; let data = documentBytes(path)
            if op == "file_stat" {
                var name = URL(fileURLWithPath: path).lastPathComponent
                if name == "large.bin", let token = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--document-export=") }) {
                    name = "pocket-test-" + String(token.dropFirst("--document-export=".count)) + ".bin"
                }
                result = ["size": data.count, "version": "fixture-v1", "name": name, "mime": "application/octet-stream"]
            }
            else {
                let offset = Int(fields["offset"] ?? "0") ?? 0
                result = ["offset": offset, "base64": data.subdata(in: offset..<min(offset + 256 * 1024, data.count)).base64EncodedString()]
            }
            return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: result))
        }
        #endif
        switch op {
        case "permission": result = ["permission": permissions[thread] ?? "ask"]
        case "permission_set":
            permissions[thread] = fields["permission"] ?? "ask"
            result = ["permission": permissions[thread]!]
        case "queue_list":
            if ProcessInfo.processInfo.arguments.contains("--queue-demo"), !queueSeeded {
                queueSeeded = true
                queued[thread] = (1...3).map { ["id": "queue-\($0)", "text": "排队消息 \($0)", "attachmentCount": $0 == 2 ? 1 : 0, "uncertain": false] }
            }
            if ProcessInfo.processInfo.arguments.contains("--queue-demo") {
                result = ["data": (queued[thread] ?? []).map { entry in
                    ["id": entry["id"]!, "input": [["type": "text", "text": entry["text"]!]]]
                }, "held": []]
            } else { result = ["messages": queued[thread] ?? []] }
        case "queue_manage":
            guard let index = queued[thread]?.firstIndex(where: { $0["id"] as? String == fields["id"] }) else { throw PocketError("消息已经离开队列") }
            if fields["action"] == "edit" { queued[thread]?[index]["text"] = fields["text"] ?? "" }
            else { queued[thread]?.remove(at: index) }
            result = ["note": "演示队列已更新"]
        case "thread_activity":
            result = ["states": ProcessInfo.processInfo.arguments.contains("--slow-history-demo") ? [firstThread: true] : [String: Bool](), "nextCursor": NSNull()]
        case "model_settings":
            result = ["note": "已同步会话设置", "model": fields["model"] ?? "demo-model",
                      "effort": fields["effort"] ?? "medium", "tier": fields["tier"] ?? "default"]
        case "threads": result = ["threads": threads, "nextCursor": NSNull()]
        case "models":
            result = ["mode": "demo", "models": [[
                "id": "demo-model", "model": "demo-model", "displayName": "演示模型", "description": "仅演示选项，真实列表由服务器提供",
                "defaultReasoningEffort": "medium", "inputModalities": ["text", "image"],
                "supportedReasoningEfforts": [
                    ["reasoningEffort": "low", "description": "较快的简单任务处理"],
                    ["reasoningEffort": "medium", "description": "常规任务"],
                    ["reasoningEffort": "high", "description": "复杂任务"]],
                "serviceTiers": [["id": "demo-fast", "name": "Fast", "description": ""],
                                 ["id": "ultrafast", "name": "Ultrafast", "description": ""]]
            ]]]
        case "history_v2":
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--text-selection-demo") {
                result = ["items": [item("selection-demo", text: "Alpha **Bravo** Charlie\n\nDelta Echo Foxtrot")],
                          "nextCursor": NSNull(), "approvals": [], "activeTurn": NSNull(), "mode": "demo", "controllable": true]
                return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: result))
            }
            if ProcessInfo.processInfo.arguments.contains("--image-anchor-demo") {
                let token = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--image-token=") }) ?? "default"
                let images: [[String: Any]] = (1...3).map { ["id": token + "-\($0)", "source": "fixture:delayed-\($0)", "local": false] }
                var answer = item("anchored-answer", text: "", images: images)
                answer["bodyBlocks"] = images.map { ["imageID": $0["id"]!] } +
                    [["text": "图片下方阅读位置标记"], ["text": Array(repeating: "保持当前段落的位置，图片异步加载时继续阅读。", count: 15).joined(separator: "\n")]]
                var rows = [item("anchor-user", kind: "userMessage", role: "user", text: "查看图文报告"), answer]
                if ProcessInfo.processInfo.arguments.contains("--image-anchor-details") { rows.append(item("anchor-final", text: "报告已生成。")) }
                result = ["items": rows,
                          "nextCursor": NSNull(), "approvals": [], "busy": false, "activeTurn": NSNull(), "mode": "demo", "controllable": true]
                return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: result))
            }
            if ProcessInfo.processInfo.arguments.contains("--reading-position-demo") {
                if thread != firstThread { readingPositionVisitedOther = true }
                let count = thread == firstThread && readingPositionVisitedOther ? 21 : 20
                let rows = (1...count).flatMap { n in
                    [item("read-user-\(n)", kind: "userMessage", role: "user", text: "阅读标记 \(n)"),
                     item("read-answer-\(n)", text: Array(repeating: "这是一段用于检查阅读位置的正文。", count: 10).joined(separator: "\n"))]
                }
                result = ["items": rows, "nextCursor": NSNull(), "approvals": [], "busy": false,
                          "activeTurn": NSNull(), "mode": "demo", "controllable": true,
                          "networkStatus": ["turnID": rows.last?["turnID"] as? String ?? "", "afterItemID": rows.last?["id"] as? String ?? "", "retrying": true, "message": "stream disconnected before completion: network error"]]
                return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: result))
            }
            if ProcessInfo.processInfo.arguments.contains("--inline-reply-demo") {
                let before = "图前说明。\n\n- **对齐结果**。参见[报告](/demo/report.md)。"
                let after = "- **光学精度**。图后说明。"
                var reply = item("inline-answer", text: before + "\n" + after,
                    images: [["id": "inline-image", "source": "bundle:demo-chart", "local": false]])
                reply["bodyBlocks"] = [["text": before], ["imageID": "inline-image"], ["text": after]]
                result = ["items": [reply], "turnTimes": ["demo-turn": ["completedAt": 1_795_700_028, "status": "completed"]],
                          "nextCursor": NSNull(), "approvals": [], "activeTurn": NSNull(), "mode": "demo", "controllable": true]
                return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: result))
            }
            if ProcessInfo.processInfo.arguments.contains("--large-image-file") {
                result = ["items": [item("large-file-answer", text: "超过 8 MB 图片的分块加载测试", images: [["id": "large-file", "source": "asset-id", "local": true, "sourceLink": "/demo/large-transfer.png"]])],
                          "nextCursor": NSNull(), "approvals": [], "activeTurn": NSNull(), "mode": "demo", "controllable": true]
                return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: result))
            }
            if ProcessInfo.processInfo.arguments.contains("--document-demo") {
                let body: String
                let args = ProcessInfo.processInfo.arguments
                if args.contains("--visualization-demo") { body = "渲染对比图\n\n\u{e200}visualize\u{e202}{\"path\":\"/demo/chart.html\",\"mode\":\"wide\"}\u{e201}" }
                else if args.contains("--offline-report") { body = "# 文件阅读测试\n\n[打开 HTML](docs/offline-report.html)" }
                else if args.contains("--quicklook-json") { body = "# 文件预览\n\n[打开文件](docs/progress.json)" }
                else if args.contains("--quicklook-pdf") { body = "# 文件预览\n\n[打开文件](docs/report.pdf)" }
                else if args.contains("--history-cache-update") { body = "服务器已更新缓存内容" }
                else { body = "# 文件阅读测试\n\n[打开 Markdown](docs/report.md)\n\n[打开 PDF](docs/report.pdf)\n\n[打开 HTML](docs/report.html)\n\n[下载大文件](docs/large.bin)\n\n返回位置标记。" }
                let intro = args.contains("--visualization-scroll-demo") ? (1...60).map { "图表前的记录 \($0)" }.joined(separator: "\n\n") : ""
                result = ["items": [item("doc-user", kind: "userMessage", role: "user", text: "请查看这些测试文件。"),
                    item("doc-answer", text: intro.isEmpty ? body : intro + "\n\n" + body)],
                    "nextCursor": NSNull(), "approvals": [], "activeTurn": NSNull(), "mode": "demo", "controllable": true]
                return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: result))
            }
            #endif
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--image-performance-demo") {
                let items = (0..<4).flatMap { index in
                    [item("image-user-\(index)", kind: "userMessage", role: "user", text: "查看大图 \(index)"),
                     item("image-answer-\(index)", text: "3200 × 1800 像素测试图 \(index)", images: [
                        ["id": "large-fixture-\(index)", "source": "fixture:large-image", "local": false]
                     ])]
                }
                result = ["items": items, "nextCursor": NSNull(), "approvals": [], "activeTurn": NSNull(), "mode": "demo", "controllable": true]
                return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: result))
            }
            #endif
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--queue-demo") {
                livePolls += 1
                var live = item("live-tool", kind: "commandExecution", role: "activity", title: livePolls < 2 ? "read.py" : "pytest regression", text: "Live command output", importance: "collapsed")
                live["status"] = "inProgress"
                result = ["items": [live, item("queue-user", kind: "userMessage", role: "user", text: "测试排队消息的管理。"),
                                    item("queue-answer", text: "正在处理任务。")],
                          "nextCursor": NSNull(), "approvals": [], "busy": true, "activeTurn": NSNull(), "mode": "shared", "controllable": true]
                return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: result))
            }
            if ProcessInfo.processInfo.arguments.contains("--long-prompt-demo") {
                let longText = "长消息预览开头。\n" + (1...35).map { "第 \($0) 段：检查长消息折叠时的阅读体验，保留完整原文，展开后可以继续阅读。" }.joined(separator: "\n") + "\n长消息末尾标记。"
                result = ["items": [item("long-prompt", kind: "userMessage", role: "user", text: longText),
                                    item("short-prompt", kind: "userMessage", role: "user", text: "这是短消息。")],
                          "nextCursor": NSNull(), "approvals": [], "busy": false, "activeTurn": NSNull(), "mode": "demo", "controllable": true]
                return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: result))
            }
            if ProcessInfo.processInfo.arguments.contains("--slow-history-demo") {
                let older = fields["cursor"] != nil
                let start = older ? 0 : 6
                let items = (start..<(start + 6)).flatMap { index in
                    [item("slow-user-\(index)", kind: "userMessage", role: "user", text: "慢速记录 \(index)"),
                     item("slow-answer-\(index)", text: "这是一段用于验证加载反馈和连续滚动的记录。")]
                }
                result = ["items": items, "nextCursor": older ? NSNull() : "slow-page" as Any,
                          "approvals": [], "busy": true, "activeTurn": NSNull(), "mode": "demo", "controllable": true]
                return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: result))
            }
            #endif
            let image = [["id": "demo-image", "source": "bundle:demo-chart", "local": false] as [String: Any]]
            var items: [[String: Any]] = []
            if fields["cursor"] != nil {
                items = [item("older-1", role: "user", title: "你", text: "先看一下已有的实现。"),
                         item("older-2", text: "我会先检查项目文件和当前测试结果。")]
            } else {
                items = [
                    item("demo-user", kind: "userMessage", role: "user", title: "你", text: "做成手机上的聊天界面，工具细节可以折叠，重要结果要保留。"),
                    item("demo-think", kind: "reasoning", role: "activity", title: "思考摘要", text: "先核对消息类型，再设计精简展示规则。", importance: "collapsed"),
                    item("demo-exec", kind: "commandExecution", role: "activity", title: "读取项目结构", text: "ios/\nserver/\ntests/", importance: "collapsed"),
                    item("demo-code", text: "已将普通活动收进可展开的记录。**失败、计划和图片**仍然直接显示。\n\n示例代码：\n```swift\nlet message = \"你好，Codex\"\nprint(message)\n```"),
                    item("demo-fail", kind: "commandExecution", role: "activity", title: "测试失败，需要检查", text: "AssertionError: expected image attachment to remain visible", importance: "attention"),
                    item("demo-chart", text: "这是项目进度图。点击后左右滑动查看聊天图片，双指缩放。", images: image),
                    item("demo-chart-next", text: "第二条图片消息，用于演示跨消息浏览。", images: [["id": "demo-image-next", "source": "bundle:demo-chart", "local": false]])
                ]
                if ![firstThread, "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"].contains(thread) { items = [] }
                items += sent[thread] ?? []
            }
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--performance-demo") || ProcessInfo.processInfo.arguments.contains("--large-history-demo") {
                let count = ProcessInfo.processInfo.arguments.contains("--large-history-demo") ? 500 : 30
                items = (0..<count).flatMap { index -> [[String: Any]] in
                    let text = index % 5 == 0
                        ? "## 测试结果 \(index)\n\n| 项目 | 状态 |\n| --- | --- |\n| 渲染 | 完成 |\n\n公式：$x^2 + y^2 = 1$"
                        : String(repeating: "这是固定的性能测试记录，验证完整内容下的滚动和输入体验。", count: 12)
                    return [item("stress-user-\(index)", kind: "userMessage", role: "user", text: "检查第 \(index) 组结果"),
                            item("stress-answer-\(index)", text: text, images: index % 10 == 0 ? image : [])]
                }
                result = ["items": items, "nextCursor": NSNull(), "approvals": [], "activeTurn": NSNull(), "mode": "demo", "controllable": true]
                return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: result))
            }
            #endif
            let approvals: [[String: Any]] = thread == firstThread && !resolved.contains("demo-question") ? [[
                "id": "demo-question", "threadID": thread, "method": "item/tool/requestUserInput", "params": ["questions": [[
                    "id": "layout", "header": "显示方式", "question": "工具执行记录默认如何显示？",
                    "options": [["label": "折叠显示", "description": "保留摘要，按需展开"], ["label": "全部展开", "description": "显示完整记录"]]
                ]]]
            ]] : []
            result = ["items": items, "nextCursor": fields["cursor"] == nil ? "demo-older" as Any : NSNull(),
                      "approvals": approvals, "activeTurn": NSNull(), "mode": "demo", "controllable": true]
        case "new_thread":
            let record: [String: Any] = ["id": UUID().uuidString.lowercased(), "title": "新对话（演示）", "cwd": fields["cwd"] ?? "/home/demo"]
            threads.insert(record, at: 0)
            result = ["thread": record]
        case "turn":
            var items = sent[thread] ?? []
            let tokens = (fields["photos"].flatMap { $0.data(using: .utf8) }).flatMap { try? JSONDecoder().decode([String].self, from: $0) } ?? []
            let photos: [[String: Any]] = tokens.compactMap { token in
                guard let data = uploads[token] else { return nil }
                return ["id": token, "source": "data:image/jpeg;base64," + data.base64EncodedString(), "local": false]
            }
            items.append(item(UUID().uuidString, kind: "userMessage", role: "user", title: "你", text: fields["text"] ?? "", images: photos))
            items.append(item(UUID().uuidString, text: "这是一条本地演示回复。正式连接后，这里显示服务器上 Codex 的真实回复。"))
            sent[thread] = items
            result = ["note": "演示消息已显示；没有发送到服务器"]
        case "answer": resolved.insert(fields["approval"] ?? ""); result = ["note": "演示回答已提交"]
        case "upload_prepare":
            let token = UUID().uuidString
            uploads[token] = Data()
            result = ["token": token]
        case "upload_chunk":
            guard let token = fields["token"], let data = fields["data"].flatMap({ Data(base64Encoded: $0) }),
                  let offset = fields["offset"].flatMap(Int.init), uploads[token]?.count == offset else { throw PocketError("演示图片上传失败") }
            uploads[token]?.append(data)
            result = ["note": "演示图片已添加"]
        case "usage": result = ["context": ["used": 170000, "capacity": 258000], "windows": []]
        case "reset_cards":
            let cards: [[String: Any]] = (1...3).filter { !redeemedCards.contains("demo-card-\($0)") }.map {
                ["id": "demo-card-\($0)", "resetType": "codexRateLimits", "status": "available",
                 "title": "演示重置卡", "expiresAt": Date().addingTimeInterval(Double($0) * 86400).timeIntervalSince1970]
            }
            result = ["credits": ["availableCount": cards.count, "credits": cards], "windows": []]
        case "reset_card_use":
            guard fields["confirmed"] == "true", let id = fields["creditID"], id.hasPrefix("demo-card-") else {
                throw PocketError("演示重置卡无效")
            }
            result = ["outcome": redeemedCards.insert(id).inserted ? "reset" : "alreadyRedeemed"]
        case "goal_get":
            if ProcessInfo.processInfo.arguments.contains("--queue-demo") {
                result = ["goal": ["objective": "演示目标", "status": "active", "tokensUsed": 100, "timeUsedSeconds": 60]]
            } else { result = ["goal": goals[thread] as Any? ?? NSNull()] }
        case "goal_set":
            var goal = goals[thread] ?? ["objective": "", "status": "active", "tokensUsed": 0, "timeUsedSeconds": 0]
            if let objective = fields["objective"] { goal["objective"] = objective }
            if let status = fields["status"] { goal["status"] = status }
            goal.removeValue(forKey: "tokenBudget")
            goals[thread] = goal
            result = ["note": "演示目标已更新，不会启动服务器任务"]
        case "goal_clear": goals.removeValue(forKey: thread); result = ["note": "演示目标已清除"]
        case "compact": result = ["note": "演示压缩操作完成；没有发送到服务器"]
        case "interrupt": result = ["note": "演示操作完成"]
        case "panes": result = ["panes": []]
        default: throw PocketError("演示模式暂不支持此操作")
        }
        return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: result))
    }
}
