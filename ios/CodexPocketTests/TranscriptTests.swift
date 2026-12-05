import XCTest
import SwiftUI
import UIKit
import WebKit
@testable import CodexPocket

final class TranscriptTests: XCTestCase {
    func testSharedMarkdownBoardPreservesUnicodeAndOptionalSession() throws {
        let json = """
        {"project":"示例","updatedAt":"2026-12-05T10:00:00.123Z","tasks":[
          {"id":"t1","number":"CP-1","title":"核对结果","status":"审核中","description":"检查输出","session":{"id":"chat1","directory":"/srv/project"}},
          {"id":"t2","number":"CP-2","title":"后续","status":"待规划","description":""}]}
        """
        let payload = Data(json.utf8).base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let snapshot = try PocketBoardSnapshot.decode(Data("<!-- codex-pocket-board:v1 \(payload) -->\n# 示例".utf8))
        XCTAssertEqual(snapshot.project, "示例")
        XCTAssertEqual(snapshot.tasks.map(\.number), ["CP-1", "CP-2"])
        XCTAssertEqual(snapshot.tasks[0].session?.directory, "/srv/project")
        XCTAssertNil(snapshot.tasks[1].session)
        XCTAssertThrowsError(try PocketBoardSnapshot.decode(Data("# 普通 Markdown".utf8)))
    }

    @MainActor
    func testReplyTimestampUsesRecordedTimesAndConvertsUnits() throws {
        let data = try JSONSerialization.data(withJSONObject: DemoData.item("answer", text: "done"))
        var answer = try JSONDecoder().decode(TranscriptItem.self, from: data)
        let timing = TurnTiming(startedAt: 1_700_000_000, completedAt: nil, durationMs: 12_500, status: "completed")
        XCTAssertNil(TranscriptTime.replyDate(item: answer, timing: nil))
        XCTAssertEqual(TranscriptTime.replyDate(item: answer, timing: timing)?.timeIntervalSince1970, 1_700_000_012.5)
        answer.completedAtMs = 1_700_000_010_000
        XCTAssertEqual(TranscriptTime.replyDate(item: answer, timing: timing)?.timeIntervalSince1970, 1_700_000_010)
    }

    @MainActor
    func testInlineChartRendersScriptAndCachesItsPixelsPerWidth() async throws {
        let app = AppModel(); app.demo = true
        let scope = "chart-test-" + UUID().uuidString
        let path = "/demo/" + UUID().uuidString + "/chart.html"
        let document = RemoteDocument(source: URL(fileURLWithPath: path).absoluteString, isVisualization: true)
        let source = """
            <style>main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,250px),1fr))}
            section{height:70px;background:var(--viz-series-1)}</style><main></main>
            <script>document.querySelector('main').innerHTML='<section></section><section></section>'</script>
            """
        DemoData.fileFixtures[path] = Data(source.utf8)
        defer { DemoData.fileFixtures[path] = nil }
        let narrow = try await VisualizationSnapshot.preview(document, app: app, scope: scope, width: 320, dark: false)
        let wide = try await VisualizationSnapshot.preview(document, app: app, scope: scope, width: 640, dark: false)
        XCTAssertGreaterThan(narrow.size.height / narrow.size.width, 2.5 * wide.size.height / wide.size.width)
        // Sample the whole image to catch empty snapshots from an offscreen WKWebView.
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        var pixels = [UInt8](repeating: 0, count: 16 * 16 * 4)
        let bluePixels = try pixels.withUnsafeMutableBytes { bytes -> Int in
            let context = try XCTUnwrap(CGContext(data: bytes.baseAddress, width: 16, height: 16,
                bitsPerComponent: 8, bytesPerRow: 64, space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            context.draw(try XCTUnwrap(narrow.cgImage), in: CGRect(x: 0, y: 0, width: 16, height: 16))
            return stride(from: 0, to: bytes.count, by: 4).filter { Int(bytes[$0 + 2]) > Int(bytes[$0]) + 60 }.count
        }
        XCTAssertGreaterThan(bluePixels, 80)
        let reads = DemoData.fileReads
        let cached = try await VisualizationSnapshot.preview(document, app: app, scope: scope, width: 320, dark: false) {
            XCTFail("Revisiting a chart should reuse its decoded pixels")
        }
        XCTAssertTrue(cached === narrow)
        let key = VisualizationKey(scope: scope, source: document.source, width: 320, dark: false)
        try await app.documents.clear(scope: scope + "-other")
        XCTAssertTrue(app.documents.visualizations.image(for: key) === narrow)
        // A new app instance must still be able to display the saved PNG offline.
        let cold = try await VisualizationSnapshot.preview(document, app: AppModel(), scope: scope, width: 320, dark: false) {
            XCTFail("Opening a saved PNG after relaunch should not render the HTML")
        }
        XCTAssertEqual(cold.size.width / cold.size.height, narrow.size.width / narrow.size.height, accuracy: 0.01)
        XCTAssertEqual(DemoData.fileReads, reads)
        XCTAssertEqual(cached.size.width / cached.size.height, narrow.size.width / narrow.size.height, accuracy: 0.01)
        try await app.documents.clear(scope: scope)
        XCTAssertNil(app.documents.visualizations.image(for: key))
        let bytes = await DocumentCache.shared.usage(scope: scope)
        XCTAssertEqual(bytes, 0)
    }

    func testVisualizationDirectiveOpensItsHTMLAtTheOriginalPosition() throws {
        let path = "/home/example/.codex/visualizations/图 1 (a)#50%.html"
        let url = URL(fileURLWithPath: path)
        let marker = "\u{e200}visualize\u{e202}" + #"{"mode":"wide","path":""# + path + #""}"# + "\u{e201}"
        let markdown = "前文\n\n" + marker + "\n\n后文\n" + marker
        XCTAssertEqual(VisualizationBlock.parse(markdown), [.markdown("前文"), .document(url), .markdown("后文"), .document(url)])
        XCTAssertEqual(RemoteDocument.chatLink(url.absoluteString, cwd: "/tmp")?.path, path)
        for literal in ["````text\n```\n" + marker + "\n````", "~~~\n" + marker + "\n~~~", "    " + marker,
                        "`" + marker + "`", String(marker.dropLast()), marker.replacingOccurrences(of: path, with: "https://other/report.html")] {
            XCTAssertEqual(VisualizationBlock.parse(literal), [.markdown(literal)])
        }
    }

    func testSimpleInlinePictureCaptionsUseNativeText() {
        XCTAssertFalse(RichMarkdownView.needsRichLayout("图前段落\n\n- **结果**。[报告](/report.md)"))
        XCTAssertTrue(RichMarkdownView.needsRichLayout("- 父项\n  - 子项"))
        XCTAssertTrue(RichMarkdownView.needsRichLayout("- 数值为 $x^2$"))
    }

    func testGoalAndPermissionMissingFieldsAreNotEmptyState() throws {
        for data in [Data("{}".utf8), Data(#"{"renamed":null}"#.utf8)] {
            XCTAssertThrowsError(try JSONDecoder().decode(GoalResult.self, from: data))
            XCTAssertThrowsError(try JSONDecoder().decode(PermissionSnapshot.self, from: data))
        }
        XCTAssertNil(try JSONDecoder().decode(GoalResult.self, from: Data(#"{"goal":null}"#.utf8)).goal)
        XCTAssertNil(try JSONDecoder().decode(PermissionSnapshot.self, from: Data(#"{"permission":null}"#.utf8)).permission)
        XCTAssertThrowsError(try JSONDecoder().decode(PermissionSnapshot.self, from: Data(#"{"permission":"unknown"}"#.utf8)))
    }

    func testBundledInstallerCommandsFitAndDoNotInterpolateUserPath() throws {
        let path = "~/not a command;$(touch /tmp/unwanted)"
        for install in [false, true] {
            let command = try ServerBootstrap.command(path: path, install: install)
            XCTAssertLessThan(command.utf8.count, 120_000)
            XCTAssertFalse(command.contains(path))
            XCTAssertTrue(command.hasPrefix("bash -lc "))
        }
    }

    func testAdapterUpdateRetriesOnlyPendingOrDeferredResults() throws {
        for state in ["installed", "external", "missing", "update", "pending", "deferred"] {
            let bytes = try JSONSerialization.data(withJSONObject: ["state": state, "note": "status"])
            let result = try JSONDecoder().decode(ServerBootstrap.Result.self, from: bytes)
            XCTAssertEqual(result.shouldRetry, ["pending", "deferred"].contains(state))
        }
    }

    @MainActor
    func testConnectorPreparationHoldsRequestsAndCancelInvalidatesThem() async throws {
        let app = AppModel(); app.demo = true; app.preparingConnector = true
        let work = Task { try await app.request(["op": "permission", "thread": UUID().uuidString], as: PermissionSnapshot.self) }
        try await Task.sleep(for: .milliseconds(150))
        await app.cancelConnection()
        do { _ = try await work.value; XCTFail("A request held during cancelled connection must not run") }
        catch is CancellationError { }
        XCTAssertFalse(app.preparingConnector)
    }

    @MainActor
    func testPermissionSelectionWaitsForServerConfirmation() async {
        let app = AppModel(); app.demo = true
        let chat = ConversationModel()
        await chat.selectPermission("readOnly", app: app, thread: UUID().uuidString)
        XCTAssertEqual(chat.serverSettings.permission, "readOnly")
        XCTAssertNil(chat.settings.permission, "Do not retain a local override that masks desktop changes")
        XCTAssertNil(chat.permissionError)
        XCTAssertFalse(chat.updatingPermission)
    }

    func testBridgeContractAllowsAdditionsRejectsBreakingShapesAndVersions() async throws {
        struct Payload: Decodable { let value: String }
        for version in ["", "\"protocolVersion\":1,"] {
            let bytes = Data(("{" + version + "\"ok\":true,\"future\":123,\"data\":{\"value\":\"yes\",\"newField\":[]}}").utf8)
            let result = try await SSHBridge.decodeResponse(bytes, as: Payload.self)
            XCTAssertEqual(result.value, "yes")
        }
        for response in [
            #"{"protocolVersion":2,"ok":true,"data":"new format"}"#,
            #"{"protocolVersion":1,"ok":true,"data":{"renamedValue":"yes"}}"#,
            #"{"ok":false,"errorCode":"protocol_incompatible","error":"update adapter"}"#
        ] {
            do {
                let _: Payload = try await SSHBridge.decodeResponse(Data(response.utf8), as: Payload.self)
                XCTFail("Breaking data must not become successful empty state")
            } catch is ProtocolCompatibilityError { }
            catch { XCTFail("Expected explicit compatibility error, got \(error)") }
        }
    }

    @MainActor
    func testLargeFileImageDownloadsInChunksAndReusesDiskAfterMemoryClear() async throws {
        let path = "/fixtures/" + UUID().uuidString + ".png"
        var data = try await DemoData.largeImageBytes()
        data.append(Data(repeating: 0, count: 9 * 1024 * 1024))
        DemoData.fileFixtures[path] = data; DemoData.fileReads = [:]
        defer { DemoData.fileFixtures[path] = nil }
        let app = AppModel(); app.demo = true
        let thread = UUID().uuidString
        let ref = ImageReference(id: "large", source: "asset", local: true, sourceLink: path)
        let image = try await app.image(ref, thread: thread, maxPixelSize: 800)
        XCTAssertEqual(image.cgImage?.width, 800)
        let chunks = DemoData.fileReads["file_chunk", default: 0]
        XCTAssertGreaterThan(chunks, 32)
        app.clearImageMemory()
        _ = try await app.image(ref, thread: thread, maxPixelSize: 800)
        _ = try await app.image(ref, thread: thread, maxPixelSize: 800, revalidate: true)
        XCTAssertEqual(DemoData.fileReads["file_chunk"], chunks, "Cache restore and unchanged version must not download the picture again")
        try await app.documents.clear(scope: app.documentScope(thread: thread))
    }

    func testQueueDecodesCanonicalAndDaemonFormsIncludingAttachmentsAndHeld() throws {
        let decoder = JSONDecoder()
        let raw = Data(#"{"data":[{"id":"q1","input":[{"type":"text","text":"hello"},{"type":"image","url":"file"}]}],"held":[{"id":"h1","input":[{"type":"text","text":"recover"}]}]}"#.utf8)
        let queue = try decoder.decode(QueueSnapshot.self, from: raw)
        XCTAssertEqual(queue.messages.map(\.id), ["q1", "held:h1"])
        XCTAssertEqual(queue.messages[0].text, "hello")
        XCTAssertEqual(queue.messages[0].attachmentCount, 1)
        XCTAssertTrue(queue.messages[1].uncertain)
        let canonical = Data(#"{"messages":[{"id":"q1","text":"hello","attachmentCount":1,"uncertain":false}]}"#.utf8)
        XCTAssertEqual(try decoder.decode(QueueSnapshot.self, from: canonical).messages[0], queue.messages[0])
        XCTAssertThrowsError(try decoder.decode(QueueSnapshot.self, from: Data("{}".utf8)))
    }

    @MainActor
    func testLiveProgressTracksNewToolsAndOnlyCurrentTurnWhileRunning() {
        let chat = ConversationModel()
        func item(_ id: String, turn: String = "t", status: String = "inProgress") -> TranscriptItem {
            TranscriptItem(id: id, kind: "commandExecution", turnID: turn, role: "activity", title: id,
                           text: "command output", detail: "details", images: [], importance: "collapsed", status: status)
        }
        chat.busy = true; chat.activeTurn = "t"
        chat.items = [item("old", turn: "older"), item("read.py")]
        XCTAssertEqual(chat.liveActivityLabel, "正在运行 read.py")
        chat.items.append(item("test.py"))
        XCTAssertEqual(chat.liveActivityLabel, "正在运行 test.py")
        chat.items.append(item("failed", status: "failed"))
        XCTAssertEqual(chat.liveActivities.map(\.id), ["read.py", "test.py"])
        chat.busy = false
        XCTAssertTrue(chat.liveActivities.isEmpty)
    }

    func testLargeImageFileDownsamplesAndMarkdownUsesThumbnail() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let path = root.appendingPathComponent("large.png")
        var data = try await DemoData.largeImageBytes()
        // Valid PNG with trailing bytes exercises the old byte-size rejection.
        data.append(Data(repeating: 0, count: 9 * 1024 * 1024))
        try data.write(to: path)
        let image = try AppModel.decodeImageFile(path, maxPixelSize: 800)
        XCTAssertEqual(image.cgImage?.width, 800)
        XCTAssertEqual(image.cgImage?.height, 450)
        let file = CachedDocument(url: path, info: DocumentInfo(size: Int64(data.count), version: "v", name: "large.png", mime: "image/png"))
        let bytes = try await DocumentCache(root: root.appendingPathComponent("cache")).imageBytes(file)
        XCTAssertLessThan(bytes.count, 8_000_000)
        XCTAssertNotNil(UIImage(data: bytes))
    }

    @MainActor
    func testUnchangedActivityGoalAndQueueDoNotPublishViewUpdates() async {
        let app = AppModel(); app.demo = true; app.connected = true
        let chat = ConversationModel()
        let thread = UUID().uuidString
        chat.applyActivity(true)
        await chat.refreshGoal(app: app, thread: thread)
        await chat.refreshQueue(app: app, thread: thread)
        var publications = 0
        let observation = chat.objectWillChange.sink { publications += 1 }
        for _ in 0..<3 {
            chat.applyActivity(true)
            await chat.refreshGoal(app: app, thread: thread)
            await chat.refreshQueue(app: app, thread: thread)
        }
        XCTAssertEqual(publications, 0, "Unchanged polling must not rebuild the transcript/composer")
        chat.applyActivity(false)
        XCTAssertTrue(chat.unreadCompletion)
        XCTAssertGreaterThan(publications, 0)
        withExtendedLifetime(observation) {}
    }

    @MainActor
    func testConcurrentImageViewsReuseOneDecodedImage() async throws {
        let png = UIGraphicsImageRenderer(size: CGSize(width: 32, height: 32)).image { context in
            UIColor.blue.setFill(); context.fill(CGRect(x: 0, y: 0, width: 32, height: 32))
        }.pngData()!
        let app = AppModel()
        let reference = ImageReference(id: UUID().uuidString, source: "data:image/png;base64," + png.base64EncodedString(), local: false)
        async let first = app.image(reference, thread: "image-cache-regression")
        async let second = app.image(reference, thread: "image-cache-regression")
        let (a, b) = try await (first, second)
        let cached = try await app.image(reference, thread: "image-cache-regression")
        XCTAssertTrue(a === b)
        XCTAssertTrue(a === cached)
        let decoded = try await AppModel.decodeImageBytes(png.base64EncodedString())
        XCTAssertEqual(decoded, png)
        do {
            _ = try await AppModel.decodeImageBytes("not base64!")
            XCTFail("Corrupt image bytes must fail")
        } catch { }
    }

    func testTransportDisconnectEnvelopeIsRecognizedWithoutHidingOtherErrors() throws {
        for message in ["Codex transport disconnected", #"{"message": "Codex transport disconnected"}"#, "Permission denied"] {
            let envelope = try JSONSerialization.data(withJSONObject: ["ok": false, "error": message])
            XCTAssertThrowsError(try JSONDecoder().decode(BridgeEnvelope<NoteResult>.self, from: envelope)) { error in
                if message == "Permission denied" { XCTAssertEqual(error.localizedDescription, message) }
                else { XCTAssertTrue(error is CodexTransportDisconnected) }
            }
        }
    }

    @MainActor
    func testRecoverableConversationCanSendWithoutDesktopResume() {
        let chat = ConversationModel()
        chat.connectionMode = "shared"
        chat.controllable = false
        XCTAssertFalse(chat.canSendMessage)
        chat.resumable = true
        XCTAssertTrue(chat.canSendMessage)
        chat.resumable = false
        chat.controllable = true
        XCTAssertTrue(chat.canSendMessage)
    }

    @MainActor
    func testEndedTurnDoesNotTrapDraftInSteerMode() async {
        let app = AppModel(); app.demo = true; app.connected = true
        let chat = ConversationModel()
        chat.draft = "继续处理"; chat.steerDraft = true; chat.activeTurn = nil
        await chat.send(app: app, thread: "recovery-demo")?.value
        XCTAssertNil(chat.error)
        XCTAssertTrue(chat.draft.isEmpty)
        XCTAssertTrue(chat.steerDraft, "发送方式应保留用户的选择")
    }

    @MainActor
    func testActivityIsIndependentOfHistoryAndPreservesCompletionDot() {
        let chat = ConversationModel()
        chat.loadingOlder = true
        chat.applyActivity(true)
        XCTAssertTrue(chat.busy)
        XCTAssertFalse(chat.unreadCompletion)
        chat.applyActivity(false)
        XCTAssertTrue(chat.unreadCompletion)
        XCTAssertFalse(chat.busy)
        XCTAssertTrue(chat.loadingOlder)
        chat.applyActivity(true)
        XCTAssertFalse(chat.unreadCompletion)
    }
    @MainActor
    func testModelSelectionSynchronizesAndClearsLocalOverride() async throws {
        let app = AppModel()
        app.demo = true
        let chat = ConversationModel()
        chat.serverSettings = ComposerSettings(model: "demo-model", effort: "medium", tier: "default")
        chat.selectModelSettings(ComposerSettings(model: "demo-model", effort: "low", tier: "default"), app: app, thread: "model-settings-test")
        chat.selectModelSettings(ComposerSettings(model: "demo-model", effort: "high", tier: "default"), app: app, thread: "model-settings-test")
        for _ in 0..<40 {
            if !chat.updatingModelSettings { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTAssertFalse(chat.updatingModelSettings)
        XCTAssertEqual(chat.serverSettings.effort, "high")
        XCTAssertEqual(chat.settings.model, "")
        XCTAssertEqual(chat.effectiveSettings.effort, "high")
        chat.serverSettings.effort = "low"
        XCTAssertEqual(chat.effectiveSettings.effort, "low", "Desktop changes must not be masked by a stale phone override")
    }

    func testImageErrorsNeverExposeAnEncodedPayload() {
        let error = "[Errno 36] File name too long: /project/" + String(repeating: "iVBOR", count: 1000)
        XCTAssertFalse(RemoteImageView.imageErrorMessage(error).contains("iVBOR"))
        XCTAssertLessThan(RemoteImageView.imageErrorMessage(String(repeating: "x", count: 3000)).count, 210)
    }
    @MainActor
    func testPersistentImagesSurviveNewCacheInstanceAndRespectScopeAndExpiry() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let png = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { context in
            UIColor.blue.setFill(); context.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
        }.pngData()!
        let first = ImageDiskCache(directory: root)
        await first.write(png, key: "server-A|thread|asset")
        let reopened = ImageDiskCache(directory: root)
        let saved = await reopened.read("server-A|thread|asset")
        XCTAssertEqual(saved?.data, png)
        XCTAssertEqual(saved?.fresh, true)
        let freshMetadata = await reopened.isFresh("server-A|thread|asset")
        let staleMetadata = await reopened.isFresh("server-A|thread|asset", now: Date().addingTimeInterval(301))
        XCTAssertTrue(freshMetadata)
        XCTAssertFalse(staleMetadata)
        let otherServer = await reopened.read("server-B|thread|asset")
        XCTAssertNil(otherServer)
        let stale = await reopened.read("server-A|thread|asset", now: Date().addingTimeInterval(301))
        XCTAssertEqual(stale?.data, png, "Older cached pixels remain available during revalidation")
        XCTAssertEqual(stale?.fresh, false)
        let expired = await reopened.read("server-A|thread|asset", now: Date().addingTimeInterval(8 * 86400))
        XCTAssertNil(expired)
        await reopened.write(Data("not an image".utf8), key: "bad")
        let bad = await reopened.read("bad")
        XCTAssertNil(bad)
        let limited = ImageDiskCache(directory: root, byteLimit: png.count + 1)
        await limited.write(png, key: "old")
        // Replacing one file must not count it twice or evict the replacement.
        for _ in 0..<5 { await limited.write(png, key: "old") }
        let replacement = await limited.read("old")
        XCTAssertEqual(replacement?.data, png)
        await limited.write(png, key: "new")
        let files = try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: [.fileSizeKey])
        let bytes = try files.reduce(0) { try $0 + ($1.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) }
        XCTAssertLessThanOrEqual(bytes, png.count + 1)
    }

    @MainActor
    func testGoalBarStateTracksDemoPauseResumeAndDelete() async throws {
        let app = AppModel(); app.demo = true; app.connected = true
        let chat = ConversationModel()
        let thread = UUID().uuidString
        await chat.updateGoal(app: app, thread: thread, fields: ["objective": "UI regression only", "status": "active"])
        XCTAssertEqual(chat.goal?.status, "active")
        await chat.updateGoal(app: app, thread: thread, fields: ["status": "paused"])
        XCTAssertEqual(chat.goal?.status, "paused")
        await chat.updateGoal(app: app, thread: thread, fields: ["status": "active"])
        XCTAssertEqual(chat.goal?.status, "active")
        await chat.updateGoal(app: app, thread: thread, fields: ["op": "goal_clear"])
        XCTAssertNil(chat.goal)
        XCTAssertFalse(chat.updatingGoal)
        XCTAssertNil(chat.error)
    }

    @MainActor
    func testInlineImageBlocksDecodeInSourceOrderAndKeepGallery() throws {
        let json = #"{"id":"a","kind":"agentMessage","turnID":"t","role":"assistant","title":"Codex","text":"before between after","detail":"","images":[{"id":"one","source":"asset1","local":true},{"id":"two","source":"asset2","local":true}],"importance":"visible","status":"completed","bodyBlocks":[{"text":"before"},{"imageID":"one"},{"text":"between"},{"imageID":"two"},{"text":"after"}]}"#
        let item = try JSONDecoder().decode(TranscriptItem.self, from: Data(json.utf8))
        XCTAssertEqual(item.bodyBlocks?.map { $0.text ?? $0.imageID ?? "" }, ["before", "one", "between", "two", "after"])
        let chat = ConversationModel()
        chat.items = [item]
        XCTAssertEqual(chat.galleryImages.map(\.id), ["one", "two"])
    }

    @MainActor
    func testResetCardsDecodeSortAndRedemptionIdentity() throws {
        let json = #"{"credits":{"availableCount":3,"credits":[{"id":"later","resetType":"codexRateLimits","status":"available","expiresAt":2000000000},{"id":"first","resetType":"codexRateLimits","status":"available","expiresAt":1900000000}]},"windows":[]}"#
        let snapshot = try JSONDecoder().decode(ResetCardSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(snapshot.credits?.availableCount, 3) // detail rows may be capped
        XCTAssertEqual(snapshot.sortedCards.map(\.id), ["first", "later"])
        let card = try XCTUnwrap(snapshot.sortedCards.first)
        XCTAssertTrue(card.canUse(at: Date(timeIntervalSince1970: 1800000000)))
        XCTAssertFalse(card.canUse(at: Date(timeIntervalSince1970: 1900000001)))
        let suite = "reset-card-test-" + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let attempt = card.redemptionFields(defaults: defaults)
        XCTAssertEqual(attempt, card.redemptionFields(defaults: defaults))
        XCTAssertEqual(attempt["creditID"], "first")
        XCTAssertEqual(attempt["confirmed"], "true")
        XCTAssertNotNil(UUID(uuidString: attempt["requestID"] ?? ""))
        card.finishRedemption(ResetCardResult(outcome: "unexpected"), defaults: defaults)
        XCTAssertEqual(attempt, card.redemptionFields(defaults: defaults))
        card.finishRedemption(ResetCardResult(outcome: "nothingToReset"), defaults: defaults)
        XCTAssertNotEqual(attempt["requestID"], card.redemptionFields(defaults: defaults)["requestID"])
        XCTAssertFalse(SSHBridge.canRetryRead("reset_card_use"))
        XCTAssertTrue(SSHBridge.canRetryRead("reset_cards"))
        let unknown = try JSONDecoder().decode(ResetCardSnapshot.self, from: Data(#"{"credits":null,"windows":[]}"#.utf8))
        XCTAssertNil(unknown.credits)
        let countOnly = try JSONDecoder().decode(ResetCardSnapshot.self, from: Data(#"{"credits":{"availableCount":2,"credits":null},"windows":[]}"#.utf8))
        XCTAssertEqual(countOnly.credits?.availableCount, 2)
        XCTAssertTrue(countOnly.sortedCards.isEmpty)
        XCTAssertTrue(ResetCardResult(outcome: "alreadyRedeemed").message.contains("没有重复扣卡"))
    }

    @MainActor
    func testImageTransferConcurrencyAndCancellation() async throws {
        let slots = ImageTransferSlots(limit: 2)
        var active = 0
        var peak = 0
        var completed = 0
        let tasks = (0..<16).map { _ in Task { @MainActor in
            await slots.acquire()
            defer { slots.release() }
            guard !Task.isCancelled else { return }
            active += 1; peak = max(peak, active)
            try? await Task.sleep(for: .milliseconds(10))
            active -= 1; completed += 1
        } }
        tasks.last?.cancel()
        for task in tasks { await task.value }
        XCTAssertEqual(peak, 2)
        XCTAssertEqual(completed, 15)
        await slots.acquire(); slots.release()
        XCTAssertTrue(SSHBridge.canRetryRead("image"))
        XCTAssertFalse(SSHBridge.transientImageError(PocketError("file missing")))
    }

    @MainActor
    func testBridgeDecodesHistoryAwayFromMainThread() async throws {
        struct Payload: Decodable {
            let values: [String]
            let decodedOnMainThread: Bool
            enum CodingKeys: String, CodingKey { case values }
            init(from decoder: Decoder) throws {
                decodedOnMainThread = Thread.isMainThread
                values = try decoder.container(keyedBy: CodingKeys.self).decode([String].self, forKey: .values)
            }
        }
        let values = Array(repeating: "历史记录：中文、表格和图片说明", count: 3000)
        let json = try JSONSerialization.data(withJSONObject: ["ok": true, "data": ["values": values]])
        let response = Data("Welcome to server\n".utf8) + json + Data("\n".utf8)
        let result = try await SSHBridge.decodeResponse(response, as: Payload.self)
        XCTAssertEqual(result.values, values)
        XCTAssertFalse(result.decodedOnMainThread)
        do {
            let _: [String: String] = try await SSHBridge.decodeResponse(Data(#"{"ok":false,"error":"test error"}"#.utf8), as: [String: String].self)
            XCTFail("Server errors must not become successful empty responses")
        } catch { XCTAssertEqual(error.localizedDescription, "test error") }
    }

    @MainActor
    func testVisibleUpdatesFollowTextEvenWhenLastItemIsTool() {
        func item(_ id: String, _ role: String, _ text: String) -> TranscriptItem {
            TranscriptItem(id: id, kind: role == "assistant" ? "agentMessage" : "commandExecution",
                turnID: "t", role: role, title: "", text: text, detail: "", images: [], importance: "collapsed", status: "completed")
        }
        let model = ConversationModel()
        model.items = [item("answer", "assistant", "hello"), item("tool", "activity", "log")]
        let initial = model.updateMarker
        model.items[0] = item("answer", "assistant", "hello world")
        XCTAssertNotEqual(model.updateMarker, initial)
        let visible = model.updateMarker
        model.items[1] = item("tool", "activity", "more log")
        XCTAssertEqual(model.updateMarker, visible)
        model.draft = "typing"
        XCTAssertEqual(model.updateMarker, visible)
    }

    @MainActor
    func testIndexedMergeMatchesOriginalForLateAndDuplicateEvents() {
        func item(_ id: Int, _ text: String) -> TranscriptItem {
            TranscriptItem(id: String(id), kind: "agentMessage", turnID: "t", role: "assistant",
                title: "", text: text, detail: "", images: [], importance: "visible", status: "completed")
        }
        func reference(_ existing: [TranscriptItem], _ incoming: [TranscriptItem]) -> [TranscriptItem] {
            var result = existing
            for (index, value) in incoming.enumerated() {
                if let position = result.firstIndex(where: { $0.id == value.id }) { result[position] = value }
                else if let next = incoming.dropFirst(index + 1).first(where: { v in result.contains { $0.id == v.id } }),
                        let position = result.firstIndex(where: { $0.id == next.id }) { result.insert(value, at: position) }
                else { result.append(value) }
            }
            return result
        }
        for seed in 0..<100 {
            let existing = (0..<40).map { item($0, "old") }
            let incoming = (0..<15).map { item((seed * 17 + $0 * 7) % 60, String($0)) }
            XCTAssertEqual(ConversationModel.mergeLatest(existing: existing, incoming: incoming), reference(existing, incoming))
        }
        let existing = (0..<1000).map { item($0, "old") }
        let suffix = (980..<1020).map { item($0, "new") }
        XCTAssertEqual(ConversationModel.mergeLatest(existing: existing, incoming: suffix), reference(existing, suffix))
    }

    @MainActor
    func testCachedTranscriptSurvivesTypingAndUpdatesAfterPrepending() {
        let chat = ConversationModel()
        func item(_ id: String, _ role: String) -> TranscriptItem {
            TranscriptItem(id: id, kind: role == "user" ? "userMessage" : "agentMessage", turnID: "t", role: role,
                title: "", text: id, detail: "", images: [], importance: "visible", status: "completed")
        }
        chat.items = [item("prompt", "user"), item("answer", "assistant")]
        for i in 0..<100 { chat.draft = String(i) }
        XCTAssertEqual(chat.turns.count, 1)
        XCTAssertEqual(chat.turns.first?.user?.id, "prompt")
        chat.items.insert(contentsOf: [item("old-prompt", "user"), item("old-answer", "assistant")], at: 0)
        XCTAssertEqual(chat.turns.map(\.id), ["old-prompt", "prompt"])
        chat.items.removeAll()
        XCTAssertTrue(chat.turns.isEmpty)
        XCTAssertTrue(chat.galleryImages.isEmpty)
    }

    func testLongTurnDetailFilteringPerformance() {
        let items = (0..<5000).map { index in
            TranscriptItem(id: String(index), kind: "agentMessage", turnID: "t", role: "assistant",
                title: "", text: "progress", detail: "", images: [], importance: "visible", status: "completed")
        }
        let turn = ConversationTurn(id: "t", turnID: "t", items: items)
        measure { XCTAssertEqual(turn.details.count, 4999) }
    }

    func testAsyncQuestionReplyMatchesDesktopEnvelope() throws {
        let reply = QuestionReplyDraft(callID: "call_example", index: 2, question: "选择“模型”？", answer: "A")
        let message = try reply.message(answer: "自定义\n回答")
        let json = message.replacingOccurrences(of: "<send_user_message_question_reply>", with: "")
            .replacingOccurrences(of: "</send_user_message_question_reply>", with: "")
        let rows = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [[String: String]])
        XCTAssertEqual(rows.first?["question"], "选择“模型”？")
        XCTAssertEqual(rows.first?["answer"], "自定义\n回答")
        let id = try XCTUnwrap(rows.first?["questionItemId"])
        let parts = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(id.utf8)) as? [Any])
        XCTAssertEqual(parts[0] as? String, "request_user_input_async")
        XCTAssertEqual(parts[1] as? String, "call_example")
        XCTAssertEqual(parts[2] as? Int, 2)
    }

    @MainActor
    func testHistoryViewportPreservesVisibleRowThroughDelayedLayout() {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 400, height: 800))
        let scroll = UIScrollView(frame: window.bounds)
        window.addSubview(scroll)
        scroll.contentSize = CGSize(width: 400, height: 4000)
        let row = UIView(frame: CGRect(x: 0, y: 1000, width: 400, height: 500))
        scroll.addSubview(row)
        scroll.contentOffset.y = 1100
        let viewport = HistoryViewport()
        viewport.scrollView = scroll
        viewport.register(row, id: "visible")
        viewport.begin()
        row.frame.origin.y += 600
        viewport.restore()
        XCTAssertEqual(scroll.contentOffset.y, 1700, accuracy: 0.5)
        // A Markdown/image layout arriving after the network request must
        // preserve the same within-message position as well.
        row.frame.origin.y += 120
        viewport.restore()
        XCTAssertEqual(scroll.contentOffset.y, 1820, accuracy: 0.5)
        viewport.cancel()
        row.frame.origin.y += 100
        viewport.restore()
        XCTAssertEqual(scroll.contentOffset.y, 1820, accuracy: 0.5)
    }

    @MainActor
    func testWebContentLossRestoresReadableTranscript() async throws {
        let text = "| Metric | Value |\n| --- | --- |\n| Recovered | 17 |"
        let host = UIHostingController(rootView: RichMarkdownView(text: text))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previousWindow = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; previousWindow?.makeKey() }
        func firstView<T: UIView>(_ type: T.Type, in view: UIView) -> T? {
            if let found = view as? T { return found }
            for child in view.subviews {
                if let found = firstView(type, in: child) { return found }
            }
            return nil
        }
        host.view.layoutIfNeeded()
        let web = try XCTUnwrap(firstView(WKWebView.self, in: host.view))
        let delegate = try XCTUnwrap(web.navigationDelegate)
        delegate.webViewWebContentProcessDidTerminate?(web)
        for _ in 0..<50 {
            host.view.layoutIfNeeded()
            if let prose = firstView(UITextView.self, in: host.view), prose.text.contains("Recovered") { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTFail("网页渲染进程退出后应直接显示原回复")
    }

    @MainActor
    func testBundledMarkdownRendersTablesAndMathSafely() async throws {
        let url = try XCTUnwrap(Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "Markdown"))
        let web = WKWebView()
        web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        var ready = false
        for _ in 0..<100 {
            ready = (try? await web.evaluateJavaScript("typeof window.renderMessage === 'function'")) as? Bool == true
            if ready { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTAssertTrue(ready)
        guard ready else { return }
        let source = #"""
        | 项目 | 结果 |
        | --- | --- |
        | 渲染 | **通过** |

        $$\frac{a}{b} + \sqrt{x}$$

        行内 \(x^2\) 和 $E=mc^2$。

        ```text
        $not math$
        ```

        <script>window.untrustedRan = true</script>
        <img src="x" onerror="window.untrustedRan=true">
        """#
        _ = try await web.callAsyncJavaScript("window.renderMessage(source)", arguments: ["source": source], in: nil, contentWorld: .page)
        let counts = try await web.evaluateJavaScript("[document.querySelectorAll('table').length, document.querySelectorAll('.katex').length, document.querySelectorAll('pre code').length, document.querySelectorAll('#message script,#message [onerror]').length, window.untrustedRan === true]") as? [Any]
        XCTAssertEqual(counts?[0] as? Int, 1)
        XCTAssertEqual(counts?[1] as? Int, 3)
        XCTAssertEqual(counts?[2] as? Int, 1)
        XCTAssertEqual(counts?[3] as? Int, 0)
        XCTAssertEqual(counts?[4] as? Bool, false)
        let brokenTable = #"""
        | 指标 | 原设置 | 联合调整后 |
        |---|---:|---:|
        | `|disp|≤1px` | 54.31% | **18.35%** |
        | `|disp|>6px` | 3.51% | **26.28%** |

        普通代码 `a|b`。
        """#
        _ = try await web.callAsyncJavaScript("window.renderMessage(source)", arguments: ["source": brokenTable], in: nil, contentWorld: .page)
        let cells = try await web.evaluateJavaScript("Array.from(document.querySelectorAll('tbody td')).map(x=>x.textContent)") as? [String]
        XCTAssertEqual(cells, ["|disp|≤1px", "54.31%", "18.35%", "|disp|>6px", "3.51%", "26.28%"])
        let code = try await web.evaluateJavaScript("document.querySelector('p code').textContent") as? String
        XCTAssertEqual(code, "a|b")
        let links = "[relative](docs/report.md) [parent](../image.png) [file](file:///srv/a.md) [sandbox](sandbox:/mnt/a.pdf) [bad](javascript:alert)"
        _ = try await web.callAsyncJavaScript("window.renderMessage(source)", arguments: ["source": links], in: nil, contentWorld: .page)
        let hrefs = try await web.evaluateJavaScript("Array.from(document.querySelectorAll('#message a[href]')).map(a=>a.getAttribute('href'))") as? [String]
        XCTAssertEqual(hrefs, ["docs/report.md", "../image.png", "file:///srv/a.md", "sandbox:/mnt/a.pdf"])

    }

    func testTurnPresentationSeparatesUsersAndCollapsesIntermediateReplies() {
        func item(_ id: String, _ role: String, _ kind: String = "agentMessage") -> TranscriptItem {
            TranscriptItem(id: id, kind: kind, turnID: "same-turn", role: role, title: "", text: id,
                           detail: "", images: [], importance: "visible", status: "completed")
        }
        let turns = ConversationTurn.build([
            item("user1", "user", "userMessage"), item("progress", "assistant"),
            item("edit", "activity", "fileChange"), item("answer", "assistant"),
            item("user2", "user", "userMessage"), item("answer2", "assistant")
        ])
        XCTAssertEqual(turns.count, 2)
        XCTAssertEqual(turns[0].user?.id, "user1")
        XCTAssertEqual(turns[0].answer?.id, "answer")
        XCTAssertEqual(turns[0].details.map(\.id), ["progress"])
        XCTAssertEqual(turns[1].user?.id, "user2")
        XCTAssertEqual(turns[1].answer?.id, "answer2")
    }

    func testIntermediateQuestionReplyStaysInsideProcessingDetails() {
        func item(_ id: String, _ role: String, _ turn: String, _ text: String) -> TranscriptItem {
            TranscriptItem(id: id, kind: role, turnID: turn, role: role, title: "", text: text,
                           detail: "", images: [], importance: "visible", status: "completed")
        }
        let turns = ConversationTurn.build([
            item("prompt", "user", "one", "研究资产"),
            item("question", "assistant", "one", "权限已开通吗？"),
            item("reply", "user", "two", "<send_user_message_question_reply>[]</send_user_message_question_reply>"),
            item("final", "assistant", "two", "已下载完成")
        ])
        XCTAssertEqual(turns.count, 1)
        XCTAssertEqual(turns[0].user?.id, "prompt")
        XCTAssertEqual(turns[0].answer?.id, "final")
        XCTAssertEqual(turns[0].details.map(\.id), ["question", "reply"])
        XCTAssertEqual(turns[0].turnID, "two")
    }

    func testQuestionReplyDisplaysAnswerInsteadOfProtocol() {
        let text = #"<send_user_message_question_reply>[{"questionItemId":"internal","question":"选择？","answer":"我也申请主仓库"}]</send_user_message_question_reply>"#
        let item = TranscriptItem(id: "reply", kind: "userMessage", turnID: "t", role: "user",
                                  title: "", text: text + "\n\n", detail: "", images: [], importance: "visible", status: "completed")
        XCTAssertEqual(item.displayText, "我也申请主仓库")
    }

    @MainActor
    func testHistoryBoundaryRequiresUserPrompt() {
        func item(_ role: String) -> TranscriptItem {
            TranscriptItem(id: role, kind: role, turnID: "t", role: role, title: "", text: "",
                           detail: "", images: [], importance: "visible", status: "completed")
        }
        XCTAssertTrue(ConversationModel.needsPromptBoundary([item("assistant")]))
        XCTAssertFalse(ConversationModel.needsPromptBoundary([item("user"), item("assistant")]))
        XCTAssertFalse(ConversationModel.needsPromptBoundary([item("assistant"), item("user")]))
        XCTAssertTrue(ConversationModel.needsPromptBoundary([]))
        XCTAssertTrue(ConversationModel.needsPromptBoundary([item("user")], excluding: ["user"]))
    }

    @MainActor
    func testOlderPageLoadsBatchThenCompletesPromptBoundary() {
        func item(_ id: String, _ role: String, _ text: String = "text") -> TranscriptItem {
            TranscriptItem(id: id, kind: role, turnID: "t", role: role, title: "", text: text,
                           detail: "", images: [], importance: "visible", status: "completed")
        }
        let reply = item("reply", "user", "<send_user_message_question_reply>[]</send_user_message_question_reply>")
        let page = [item("original", "user"), item("a", "assistant"), reply, item("b", "assistant")]
        XCTAssertEqual(ConversationModel.historyStart(page, minimumContent: 3), 0)
        XCTAssertNil(ConversationModel.historyStart(Array(page.dropFirst()), minimumContent: 1))
        XCTAssertNil(ConversationModel.historyStart(page, minimumContent: 5))
        XCTAssertNil(ConversationModel.historyStart(page, minimumContent: 3, excluding: ["a", "b"]))
    }

    @MainActor
    func testPartialLiveRefreshPreservesMessageOrder() {
        func item(_ id: String, _ text: String = "") -> TranscriptItem {
            TranscriptItem(id: id, kind: "agentMessage", turnID: "t", role: "assistant",
                           title: "", text: text, detail: "", images: [], importance: "visible", status: "completed")
        }
        let result = ConversationModel.mergeLatest(existing: [item("user"), item("first"), item("second")],
                                                   incoming: [item("user"), item("first", "updated"), item("third")])
        XCTAssertEqual(result.map(\.id), ["user", "first", "second", "third"])
        XCTAssertEqual(result[1].text, "updated")
        let earlier = ConversationModel.mergeLatest(existing: [item("second")], incoming: [item("first"), item("second")])
        XCTAssertEqual(earlier.map(\.id), ["first", "second"])
    }

    func testEmptyReasoningDoesNotCreateDisclosure() {
        let empty = TranscriptItem(id: "empty", kind: "reasoning", turnID: "t", role: "activity",
                                   title: "思考摘要", text: "  \n", detail: "", images: [],
                                   importance: "collapsed", status: "completed")
        let meaningful = TranscriptItem(id: "summary", kind: "reasoning", turnID: "t", role: "activity",
                                        title: "思考摘要", text: "验证结果", detail: "", images: [],
                                        importance: "collapsed", status: "completed")
        XCTAssertTrue(ConversationTurn.build([empty, meaningful])[0].details.isEmpty)
    }

    func testConversationContentHidesFailedToolsButPreservesImages() {
        XCTAssertTrue(RichMarkdownView.needsRichLayout("Name | Value\n--- | ---\nA | B"))
        var tool = TranscriptItem(id: "tool", kind: "commandExecution", turnID: "t", role: "activity", title: "Failed", text: "error", detail: "", images: [], importance: "attention", status: "failed")
        XCTAssertFalse(tool.isConversationContent)
        tool.questions = [.init(title: "Choose", options: ["A"])]
        XCTAssertTrue(tool.isConversationContent)
        let picture = TranscriptItem(id: "picture", kind: "image", turnID: "t", role: "activity", title: "Image", text: "", detail: "", images: [.init(id: "image", source: "bundle:demo-chart", local: false)], importance: "collapsed", status: "completed")
        XCTAssertTrue(picture.isConversationContent)
    }

    func testImageDecodeLimitsPixelsAndRejectsCorruption() throws {
        let data = UIGraphicsImageRenderer(size: CGSize(width: 2400, height: 1200)).pngData { context in
            UIColor.blue.setFill(); context.fill(CGRect(x: 0, y: 0, width: 2400, height: 1200))
        }
        let image = try AppModel.decodeImage(data, maxPixelSize: 600)
        XCTAssertEqual(image.cgImage?.width, 600)
        XCTAssertEqual(image.cgImage?.height, 300)
        XCTAssertThrowsError(try AppModel.decodeImage(Data([0, 1, 2]), maxPixelSize: 600))
        XCTAssertThrowsError(try AppModel.decodeImage(data, maxPixelSize: 0))
    }

    func testTimelineDoesNotGroupAcrossTurnsAndHasSingleHeader() throws {
        func item(_ id: String, turn: String, role: String = "activity") -> TranscriptItem {
            .init(id: id, kind: "commandExecution", turnID: turn, role: role, title: "Command", text: "", detail: "", images: [], importance: role == "activity" ? "collapsed" : "visible", status: "completed")
        }
        let rows = TimelineRow.build([item("a", turn: "one"), item("b", turn: "one"), item("c", turn: "two"), item("d", turn: "two", role: "assistant")], showAll: false)
        XCTAssertEqual(rows.count, 3)
        XCTAssertEqual(rows[0].items.map(\.id), ["a", "b"])
        XCTAssertTrue(rows[0].startsTurn)
        XCTAssertTrue(rows[1].startsTurn)
        XCTAssertFalse(rows[2].startsTurn)
    }

    func testProcessingDurationFormatting() {
        XCTAssertEqual(TranscriptTime.duration(milliseconds: 3900), "3秒")
        XCTAssertEqual(TranscriptTime.duration(milliseconds: 712000), "11分钟 52秒")
        XCTAssertEqual(TranscriptTime.duration(milliseconds: 3720000), "1小时 2分钟")
        XCTAssertEqual(TranscriptTime.duration(milliseconds: -.infinity), "—")
        XCTAssertEqual(TranscriptTime.duration(milliseconds: -1000), "0秒")
    }

    @MainActor
    func testReadingServerSettingsDoesNotCreateOverrides() {
        let chat = ConversationModel()
        chat.serverSettings.model = "server-model"
        chat.serverSettings.effort = "high"
        XCTAssertEqual(chat.effectiveSettings.model, "server-model")
        XCTAssertEqual(chat.effectiveSettings.effort, "high")
        XCTAssertTrue(chat.settings.requestFields.isEmpty)
        chat.serverSettings.model = "updated-on-desktop"
        XCTAssertEqual(chat.effectiveSettings.model, "updated-on-desktop")
        chat.prepareModelOverride()
        chat.settings.effort = "low"
        XCTAssertEqual(chat.settings.requestFields["model"], "updated-on-desktop")
        XCTAssertEqual(chat.effectiveSettings.effort, "low")
        XCTAssertEqual(chat.serverSettings.effort, "high")
    }

    @MainActor
    func testCatalogCacheRestoresWithoutNetworkAndSeparatesEndpoints() throws {
        let app = AppModel()
        let profile = app.profile
        let key = "threadCatalog:v1:" + [app.serverLibrary.selectedID.uuidString, profile.host, profile.port, profile.username, profile.bridgePath, profile.hostPublicKey].joined(separator: "|")
        let previous = UserDefaults.standard.data(forKey: key)
        defer { UserDefaults.standard.set(previous, forKey: key) }
        let cached = ThreadSummary(id: "cached", title: "Cached title", cwd: "/work/blender")
        let sameTitle = ThreadSummary(id: "other", title: cached.title, cwd: cached.cwd)
        let cache = ThreadCatalogCache(threads: [cached, cached, sameTitle], projectNames: ["/work/blender": "blender"])
        UserDefaults.standard.set(try JSONEncoder().encode(cache), forKey: key)
        app.restoreThreadCatalog()
        XCTAssertEqual(app.threads.first?.title, "Cached title")
        XCTAssertEqual(app.projectName("/work/blender"), "blender")
        XCTAssertFalse(app.loadingThreads)
        // A cold cache may be stale but remains available without any SSH request.
        app.threads = []
        app.restoreThreadCatalog()
        XCTAssertEqual(app.threads, [cached, sameTitle])
    }

    @MainActor
    func testThreadCatalogMergesDuplicateRowsWithoutMergingSameTitleChats() {
        let app = AppModel()
        let first = ThreadSummary(id: "a", title: "同名聊天", cwd: "/work")
        let stale = ThreadSummary(id: "a", title: "旧标题", cwd: "/work")
        let second = ThreadSummary(id: "b", title: first.title, cwd: first.cwd)
        let cachedOnly = ThreadSummary(id: "cached", title: "缓存聊天", cwd: "/work/older")
        app.threads = [stale, cachedOnly]
        app.mergeThreadPage(.init(threads: [first, stale], nextCursor: "older", projectNames: nil), more: false)
        XCTAssertEqual(app.threads, [first, cachedOnly])
        app.mergeThreadPage(.init(threads: [stale, second, second], nextCursor: nil, projectNames: nil), more: true)
        XCTAssertEqual(app.threads, [first, second])
        XCTAssertNil(app.nextCursor)
    }

    @MainActor
    func testOlderHistorySurvivesPollingAndDoesNotDuplicate() async {
        let app = AppModel()
        app.preview()
        let chat = ConversationModel()
        await chat.refresh(app: app, thread: DemoData.firstThread)
        XCTAssertNotNil(chat.nextCursor)
        await chat.refresh(app: app, thread: DemoData.firstThread, older: true)
        XCTAssertEqual(chat.items.first?.id, "older-1")
        XCTAssertNil(chat.nextCursor)
        await chat.refresh(app: app, thread: DemoData.firstThread)
        await chat.refresh(app: app, thread: DemoData.firstThread, older: true)
        XCTAssertEqual(chat.items.first?.id, "older-1")
        XCTAssertEqual(Set(chat.items.map(\.id)).count, chat.items.count)
        XCTAssertNil(chat.nextCursor)
    }

    @MainActor
    func testNamedProjectExistsWithoutRecentChats() {
        let app = AppModel()
        app.projectNames = ["/work/InfinigenStereo": "blender"]
        XCTAssertTrue(app.projectPaths.contains("/work/InfinigenStereo"))
        XCTAssertEqual(app.projectName("/work/InfinigenStereo"), "blender")
    }

    @MainActor
    func testConnectionRecoveryNeverReplaysMutations() {
        for operation in ["queue_manage", "turn", "new_thread", "goal_set", "goal_clear", "compact", "queue", "key", "future_operation"] {
            XCTAssertFalse(SSHBridge.canRetryRead(operation), operation)
        }
        XCTAssertFalse(SSHBridge.canRetryRead(nil))
        XCTAssertTrue(SSHBridge.canRetryRead("history_v2"))
        XCTAssertTrue(SSHBridge.canRetryRead("goal_get"))
    }

    @MainActor
    func testServerSwitchKeepsIndependentSessionsAndDrafts() throws {
        let defaults = UserDefaults.standard
        let previous = defaults.data(forKey: "serverLibrary")
        defer {
            if let previous { defaults.set(previous, forKey: "serverLibrary") }
            else { defaults.removeObject(forKey: "serverLibrary") }
        }
        let one = SavedServer(name: "One", profile: ServerProfile(host: "one.invalid"))
        let two = SavedServer(name: "Two", profile: ServerProfile(host: "two.invalid"))
        try ServerLibrary(servers: [one, two], selectedID: one.id).save()
        let hub = ServerHub()
        let first = hub.active
        first.conversation("same-thread-id").draft = "first draft"
        first.conversation("same-thread-id").goalMode = true
        first.connected = true
        hub.activate(two.id)
        XCTAssertFalse(hub.active === first)
        XCTAssertEqual(hub.active.profile.host, "two.invalid")
        XCTAssertTrue(first.connected)
        XCTAssertEqual(hub.active.conversation("same-thread-id").draft, "")
        hub.active.conversation("same-thread-id").draft = "second draft"
        hub.activate(one.id)
        XCTAssertTrue(hub.active === first)
        XCTAssertTrue(hub.active.conversation("same-thread-id").goalMode)
        XCTAssertEqual(ServerLibrary.load().selectedID, one.id)
        XCTAssertEqual(hub.active.conversation("same-thread-id").draft, "first draft")
        XCTAssertEqual(hub.sessions[two.id]?.conversation("same-thread-id").draft, "second draft")
    }
    @MainActor
    func testProjectBrowsingPreservesActiveChatAndDraft() throws {
        let model = AppModel()
        let result: ThreadsResult = try DemoData.response(["op": "threads"], as: ThreadsResult.self)
        model.threads = result.threads
        model.selectedProject = "/home/demo/codex-pocket"
        model.selectedThreadID = DemoData.firstThread
        model.conversation(DemoData.firstThread).draft = "unfinished prompt"
        model.selectedProject = "/home/demo/analytics"
        XCTAssertEqual(model.selectedThreadID, DemoData.firstThread)
        model.selectedThreadID = "22222222-2222-4222-8222-222222222222"
        model.selectedProject = "/home/demo/codex-pocket"
        XCTAssertEqual(model.selectedThreadID, "22222222-2222-4222-8222-222222222222")
        XCTAssertEqual(model.conversation(DemoData.firstThread).draft, "unfinished prompt")
        model.selectedProject = "/home/demo/analytics"
        XCTAssertEqual(model.selectedThreadID, "22222222-2222-4222-8222-222222222222")
    }
    func testServerLibraryMigratesLegacyAndPersistsSelection() throws {
        let suite = "server-library-tests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var old = ServerProfile()
        old.host = "legacy.example"
        old.port = "2222"
        old.hostPublicKey = "trusted-host-key"
        defaults.set(try JSONEncoder().encode(old), forKey: "server")
        var library = ServerLibrary.load(defaults: defaults)
        XCTAssertEqual(library.servers.count, 1)
        XCTAssertEqual(library.servers[0].profile.hostPublicKey, old.hostPublicKey)
        let firstID = library.selectedID
        var other = SavedServer(name: "工作服务器")
        other.profile.host = "work.example"
        library.servers.append(other)
        library.selectedID = other.id
        try library.save(defaults: defaults)
        let restored = ServerLibrary.load(defaults: defaults)
        XCTAssertEqual(restored.selectedID, other.id)
        XCTAssertEqual(restored.servers[0].id, firstID)
        XCTAssertEqual(restored.servers[0].profile.port, "2222")
        XCTAssertEqual(restored.servers[1].displayName, "工作服务器")
        XCTAssertEqual(restored.servers[1].profile.host, "work.example")
        library.servers.removeAll { $0.id == other.id }
        try library.save(defaults: defaults)
        XCTAssertEqual(ServerLibrary.load(defaults: defaults).selectedID, firstID)
    }
    func item(_ id: String, importance: String, image: Bool = false) -> TranscriptItem {
        TranscriptItem(id: id, kind: "commandExecution", turnID: "t", role: "activity", title: id,
                       text: "", detail: "", images: image ? [ImageReference(id: "i", source: "image", local: true)] : [],
                       importance: importance, status: "completed")
    }
    func testCompactionNeverHidesFailureOrImage() {
        let input = [item("normal1", importance: "collapsed"), item("normal2", importance: "collapsed"),
                     item("failure", importance: "attention"), item("image", importance: "collapsed", image: true)]
        let rows = TimelineRow.build(input, showAll: false)
        XCTAssertEqual(rows.count, 3)
        XCTAssertEqual(rows[0].items.map(\.id), ["normal1", "normal2"])
        XCTAssertEqual(rows[1].items.first?.id, "failure")
        XCTAssertEqual(rows[2].items.first?.id, "image")
        XCTAssertFalse(rows[2].isGroup)
    }
    func testExpandedHistoryRetainsEveryItem() {
        let input = [item("one", importance: "collapsed"), item("two", importance: "visible")]
        XCTAssertEqual(TimelineRow.build(input, showAll: true).flatMap(\.items).map(\.id), ["one", "two"])
    }
    func testSpeedPresetsUseAdvertisedIDs() throws {
        let data = Data("""
        {"id":"m","model":"model-id","displayName":"Name","description":"test","defaultReasoningEffort":"high", "supportedReasoningEfforts":[],"serviceTiers":[{"id":"default","name":"Default","description":""},{"id":"priority","name":"Fast","description":""},{"id":"ultrafast","name":"Ultra Fast","description":""},{"id":"priority","name":"Fast","description":""}]}
        """.utf8)
        let model = try JSONDecoder().decode(ModelOption.self, from: data)
        XCTAssertEqual(model.speedPresets.map(\.id), ["priority", "ultrafast"])
        XCTAssertEqual(model.speedPresets.map(\.speedLabel), ["快速", "超快"])
        XCTAssertNil(model.speedPreset("unsupported"))
        for option in model.speedPresets {
            XCTAssertEqual(ComposerSettings(model: model.model, effort: "high", tier: option.id).requestFields["tier"], option.id)
        }
    }
}

final class DocumentTests: XCTestCase {
    func testLoadedTextCountsUTF8WithoutClaimingDiskUsage() {
        let item = TranscriptItem(id: "1", kind: "message", turnID: "t", role: "assistant", title: "", text: "中文 abc", detail: "", images: [], importance: "normal", status: "completed")
        let usage = LoadedChatContent.measure([item])
        XCTAssertEqual(usage.messages, 1)
        XCTAssertEqual(usage.textBytes, 10)
    }
    @MainActor
    func testImageUsageBackfillsOwnersAndClearsOnlyOneChat() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = ImageDiskCache(directory: root)
        let png = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { context in
            UIColor.blue.setFill(); context.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
        }.pngData()!
        await cache.write(png, key: "old")
        await cache.write(png, key: "other", scope: "b")
        let before = await cache.usageSnapshot(scope: "a")
        XCTAssertEqual(before.unassigned, Int64(png.count))
        await cache.register([(key: "old", scope: "a")])
        let assigned = await cache.usageSnapshot(scope: "a")
        XCTAssertEqual(assigned.current, Int64(png.count))
        XCTAssertEqual(assigned.unassigned, 0)
        try await cache.clear(scope: "a")
        let after = await cache.usageSnapshot(scope: "b")
        XCTAssertEqual(after.total, Int64(png.count))
        XCTAssertEqual(after.current, after.total)
    }
    func testCacheReservationAcceptsFilesAboveOldLimitWithoutEviction() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = DocumentCache(root: root)
        try await cache.reserve(scope: "a", source: "large", bytes: 600 * 1024 * 1024, protected: [])
        let info = DocumentInfo(size: 600 * 1024 * 1024, version: "v", name: "large.bin", mime: "application/octet-stream")
        let offset = try await cache.prepare(scope: "a", source: "large", info: info)
        XCTAssertEqual(offset, 0)
    }

    func testPayloadNamesCannotOverwriteCacheMetadata() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = DocumentCache(root: root)
        for name in ["info.json", "download.part", "content"] {
            let info = DocumentInfo(size: 3, version: "v1", name: name, mime: "application/octet-stream")
            _ = try await cache.prepare(scope: "scope", source: name, info: info)
            _ = try await cache.append(scope: "scope", source: name, chunk: DocumentChunk(offset: 0, base64: Data("abc".utf8).base64EncodedString()), info: info)
            let file = try await cache.complete(scope: "scope", source: name, info: info)
            XCTAssertEqual(try Data(contentsOf: file.url), Data("abc".utf8))
            let hit = await cache.cached(scope: "scope", source: name)
            XCTAssertNotNil(hit)
        }
        let usage = await cache.usage()
        XCTAssertGreaterThan(usage, 9)
        let reopened = DocumentCache(root: root)
        let reopenedUsage = await reopened.usage()
        XCTAssertEqual(reopenedUsage, usage)
    }

    func testRelativeLinksAndCitationPaths() {
        let base = "file:///srv/project/reports/summary.md"
        XCTAssertEqual(RemoteDocument.resolve("../figures/中文%20图.png", relativeTo: base)?.path, "/srv/project/figures/中文 图.png")
        XCTAssertEqual(RemoteDocument.resolve("details.md#results", relativeTo: base)?.path, "/srv/project/reports/details.md")
        XCTAssertEqual(RemoteDocument.chatLink("sandbox:/mnt/data/report.pdf", cwd: "/srv")?.path, "/mnt/data/report.pdf")
        XCTAssertEqual(RemoteDocument.chatLink("docs/a.md:12:3", cwd: "/srv")?.path, "/srv/docs/a.md")
        XCTAssertNil(RemoteDocument.resolve("javascript:alert(1)", relativeTo: base))
        XCTAssertNil(RemoteDocument.resolve("#heading", relativeTo: base))
        XCTAssertNil(RemoteDocument.chatLink("https://example.com/news", cwd: "/srv"))
    }
    func testCachePartialResumeAndScopedClear() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = DocumentCache(root: root)
        let info = DocumentInfo(size: 6, version: "v1", name: "报告.md", mime: "text/markdown")
        let start = try await cache.prepare(scope: "a", source: "/file", info: info)
        XCTAssertEqual(start, 0)
        let offset = try await cache.append(scope: "a", source: "/file", chunk: DocumentChunk(offset: 0, base64: Data("abc".utf8).base64EncodedString()), info: info)
        XCTAssertEqual(offset, 3)
        let resumed = try await cache.prepare(scope: "a", source: "/file", info: info)
        XCTAssertEqual(resumed, 3)
        let incomplete = await cache.cached(scope: "a", source: "/file")
        XCTAssertNil(incomplete)
        _ = try await cache.append(scope: "a", source: "/file", chunk: DocumentChunk(offset: 3, base64: Data("def".utf8).base64EncodedString()), info: info)
        let file = try await cache.complete(scope: "a", source: "/file", info: info)
        let text = try await cache.readText(file)
        XCTAssertEqual(text, "abcdef")
        _ = try await cache.prepare(scope: "b", source: "/file", info: info)
        try await cache.clear(scope: "b")
        let preserved = await cache.cached(scope: "a", source: "/file")
        XCTAssertNotNil(preserved)
        try await cache.clear(scope: "a")
        let total = await cache.usage()
        XCTAssertEqual(total, 0)
    }
    func testCacheVersionChangeRestartsAndRejectsBadChunks() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = DocumentCache(root: root)
        let old = DocumentInfo(size: 3, version: "v1", name: "a.md", mime: "text/markdown")
        _ = try await cache.prepare(scope: "a", source: "/a", info: old)
        _ = try await cache.append(scope: "a", source: "/a", chunk: DocumentChunk(offset: 0, base64: Data("abc".utf8).base64EncodedString()), info: old)
        let new = DocumentInfo(size: 4, version: "v2", name: "a.md", mime: "text/markdown")
        let restarted = try await cache.prepare(scope: "a", source: "/a", info: new)
        XCTAssertEqual(restarted, 0)
        do {
            _ = try await cache.append(scope: "a", source: "/a", chunk: DocumentChunk(offset: 2, base64: Data("x".utf8).base64EncodedString()), info: new)
            XCTFail("Out-of-order chunks must not corrupt a file")
        } catch { }
    }
}

final class HistoryDiskCacheTests: XCTestCase {
    private func item(_ id: String, _ text: String) -> TranscriptItem {
        TranscriptItem(id: id, kind: "message", turnID: "t", role: "assistant", title: "", text: text, detail: "", images: [], importance: "normal", status: "completed")
    }
    func testPagePersistenceIsolationAndClearEpoch() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = HistoryDiskCache(root: root)
        let page = CachedHistoryPage(items: [item("1", "已缓存的中文正文")], nextCursor: "older")
        let old = CachedHistoryPage(items: [item("0", "之前的正文")])
        let epoch = await cache.epoch()
        await cache.write(page, scope: "a", epoch: epoch)
        await cache.write(old, scope: "a", cursor: "older", epoch: epoch)
        await cache.write(page, scope: "b", epoch: epoch)
        let reopened = HistoryDiskCache(root: root)
        let latest = await reopened.read(scope: "a")
        let earlier = await reopened.read(scope: "a", cursor: "older")
        XCTAssertEqual(latest, page); XCTAssertEqual(earlier, old)
        let bytes = await reopened.usage(scope: "a")
        XCTAssertGreaterThan(bytes, 0)
        try await cache.clear(scope: "a")
        await cache.write(page, scope: "a", epoch: epoch)
        let removed = await cache.read(scope: "a")
        let retained = await cache.read(scope: "b")
        XCTAssertNil(removed); XCTAssertEqual(retained, page)
    }
    func testAuthoritativeValidationRemovesAndReordersCachedItems() {
        let prefix = item("earlier", "旧页"), a = item("a", "旧内容"), deleted = item("deleted", "服务器已删除")
        let updated = item("a", "修改后"), added = item("new", "新增")
        let result = ConversationModel.reconcileCachedPage(existing: [prefix, a, deleted], staleIDs: ["a", "deleted"], fresh: [added, updated], older: false)
        XCTAssertEqual(result, [prefix, added, updated])
        let empty = ConversationModel.reconcileCachedPage(existing: [a, deleted], staleIDs: ["a", "deleted"], fresh: [], older: false)
        XCTAssertTrue(empty.isEmpty)
    }
}

@MainActor
final class ReadingPositionTests: XCTestCase {
    func testImageResizeKeepsVisibleBlockInsideSameTurnStable() {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 500))
        let scroll = UIScrollView(frame: window.bounds); window.addSubview(scroll)
        scroll.contentSize = CGSize(width: 320, height: 4000)
        let turn = UIView(frame: CGRect(x: 0, y: 100, width: 320, height: 2500)); scroll.addSubview(turn)
        let row = UIView(frame: turn.bounds); turn.addSubview(row)
        let text = UIView(frame: CGRect(x: 0, y: 900, width: 320, height: 600)); row.addSubview(text)
        let viewport = HistoryViewport(); viewport.attach(scroll)
        viewport.register(turn, id: "turn")
        viewport.register(row, id: "row", priority: 1)
        viewport.register(text, id: "text-after-images", priority: 2)
        scroll.contentOffset.y = 1100
        viewport.prepareForResize()
        // Two images above this paragraph finish at separate times. The turn
        // and message origins never move; only this inner block moves.
        for growth: CGFloat in [270, 160] {
            text.frame.origin.y += growth
            viewport.restore()
            XCTAssertEqual(text.convert(text.bounds, to: scroll).minY - scroll.contentOffset.y, -100, accuracy: 0.5)
        }
        // An image below the visible text changes only the content height.
        scroll.contentSize.height += 240
        viewport.restore()
        XCTAssertEqual(scroll.contentOffset.y, 1530, accuracy: 0.5)
        // User movement ends the old lock; the next resize captures the new location.
        viewport.cancel(); scroll.contentOffset.y = 1600; viewport.prepareForResize()
        text.frame.origin.y += 80; viewport.restore()
        XCTAssertEqual(scroll.contentOffset.y, 1680, accuracy: 0.5)
    }

    func testVisibleImageMayExpandWithoutMovingItsTop() {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 500))
        let scroll = UIScrollView(frame: window.bounds); window.addSubview(scroll)
        scroll.contentSize = CGSize(width: 320, height: 2000)
        let image = UIView(frame: CGRect(x: 0, y: 600, width: 320, height: 90)); scroll.addSubview(image)
        let viewport = HistoryViewport(); viewport.attach(scroll)
        viewport.register(image, id: "visible-image", priority: 2)
        scroll.contentOffset.y = 500; viewport.prepareForResize()
        image.frame.size.height = 360; viewport.restore()
        XCTAssertEqual(scroll.contentOffset.y, 500, accuracy: 0.5)
    }

    func testReturnRestoresAnchorOffsetEvenAfterEarlierContentGrows() {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 500))
        let root = UIViewController(); window.rootViewController = root; window.makeKeyAndVisible()
        defer { window.isHidden = true }
        let viewport = HistoryViewport()
        let first = UIScrollView(frame: window.bounds); root.view.addSubview(first)
        first.contentSize = CGSize(width: 320, height: 2500)
        let row = UIView(frame: CGRect(x: 0, y: 500, width: 320, height: 1000)); first.addSubview(row)
        viewport.attach(first); viewport.register(row, id: "reading")
        first.contentOffset.y = 650; viewport.rememberPosition(); viewport.saveForDeparture()
        first.removeFromSuperview(); viewport.cancel()
        let second = UIScrollView(frame: window.bounds); root.view.addSubview(second)
        second.contentSize = CGSize(width: 320, height: 4000)
        let replacement = UIView(frame: CGRect(x: 0, y: 900, width: 320, height: 1000)); second.addSubview(replacement)
        viewport.attach(second); viewport.register(replacement, id: "reading"); viewport.restore()
        XCTAssertEqual(second.contentOffset.y, 1050, accuracy: 0.5)
        replacement.frame.origin.y += 120; viewport.restore()
        XCTAssertEqual(second.contentOffset.y, 1170, accuracy: 0.5)
        viewport.cancel(); second.contentOffset.y = 1400; viewport.restore()
        XCTAssertEqual(second.contentOffset.y, 1400, "用户主动滚动后不应被旧书签拉回")
    }
}

final class NetworkTimelineTests: XCTestCase {
    private func item(_ id: String, turn: String = "t1", role: String = "assistant") -> TranscriptItem {
        TranscriptItem(id: id, kind: "message", turnID: turn, role: role, title: "", text: id, detail: "", images: [], importance: "visible", status: "")
    }
    func testRecoveredErrorsStayBeforeNewProgressAndOnlyLatestThreeRemain() {
        let items = [item("before"), item("recovered"), item("latest")]
        let events = (1...5).map { n in NetworkStatus(eventID: "e\(n)", turnID: "t1", message: "network error", retrying: true, afterItemID: "before", beforeItemID: "recovered") }
        let merged = NetworkStatus.interleaving(items, events: events, currentID: nil)
        XCTAssertEqual(merged.map(\.id), ["before", "network:e3", "network:e4", "network:e5", "recovered", "latest"])
        XCTAssertTrue(merged.filter { $0.kind == "networkStatus" }.allSatisfy { $0.title.isEmpty })
    }
    func testPersistedTurnErrorIsNotMovedAfterLaterTurnsInSameConversationGroup() {
        let items = [item("prompt", role: "user"), item("old"), item("new", turn: "t2")]
        let error = NetworkStatus(turnID: "t1", message: "network error", retrying: false)
        let merged = NetworkStatus.interleaving(items, events: [error], currentID: nil)
        XCTAssertEqual(merged.map(\.id), ["prompt", "old", "network:" + error.id, "new"])
        XCTAssertEqual(ConversationTurn.build(merged).count, 1)
    }
    func testErrorOutsideLoadedWindowDoesNotAppearAtBottom() {
        let error = NetworkStatus(turnID: "t1", message: "network error", retrying: true, afterItemID: "older")
        let loaded = [item("new")]
        XCTAssertEqual(NetworkStatus.interleaving(loaded, events: [error], currentID: nil), loaded)
        XCTAssertEqual(NetworkStatus.interleaving([item("older")] + loaded, events: [error], currentID: nil).map(\.id), ["older", "network:" + error.id, "new"])
    }
    func testCurrentRetryWithoutLiveAnchorStillAppearsAtItsTurn() {
        let error = NetworkStatus(turnID: "t1", message: "network error", retrying: true)
        let items = [item("prompt", role: "user")]
        let current = NetworkStatus.interleaving(items, events: [error], currentID: error.id)
        XCTAssertEqual(current.last?.title, "正在重新连接")
        XCTAssertEqual(NetworkStatus.interleaving(items, events: [error], currentID: nil), items)
    }
    func testTerminalErrorAfterAnswerRemainsAfterAnswer() {
        let error = NetworkStatus(turnID: "t1", message: "network error", retrying: false)
        let merged = NetworkStatus.interleaving([item("prompt", role: "user"), item("answer")], events: [error], currentID: error.id)
        let turn = ConversationTurn.build(merged)[0]
        XCTAssertTrue(turn.details.isEmpty)
        XCTAssertEqual(turn.items.last?.kind, "networkStatus")
        XCTAssertEqual(turn.items.last?.title, "模型网络连接中断")
    }
}
