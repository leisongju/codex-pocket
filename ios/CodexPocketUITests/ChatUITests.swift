import XCTest

@MainActor
final class ChatUITests: XCTestCase {
    func testReplyLongPressCopiesSelectedWord() {
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--queue-demo", "--text-selection-demo"]
        app.launch()
        let reply = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@ OR value BEGINSWITH %@", "Alpha Bravo", "Alpha Bravo")).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 10))
        reply.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 20, dy: 10)).press(forDuration: 0.9)
        let copy = app.descendants(matching: .any).matching(NSPredicate(format: "label IN %@", ["Copy", "拷贝", "复制"])).firstMatch
        XCTAssertTrue(copy.waitForExistence(timeout: 5), "应显示系统文本选择菜单")
        copy.tap()
        app.buttons["消息输入框"].tap()
        let input = app.textViews["messageInput"]
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        input.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.5)).press(forDuration: 0.9)
        let paste = app.descendants(matching: .any).matching(NSPredicate(format: "label IN %@", ["Paste", "粘贴", "貼上"])).firstMatch
        XCTAssertTrue(paste.waitForExistence(timeout: 5))
        paste.tap()
        XCTAssertEqual(input.value as? String, "Alpha")
    }

    func testSpeedMenuAppliesChosenTier() {
        let app = openChat()
        app.buttons["消息输入框"].tap()
        let model = app.buttons["模型、速度与思考强度"]
        XCTAssertTrue(model.waitForExistence(timeout: 5))
        model.tap()
        let speed = app.buttons["选择速度"]
        XCTAssertTrue(speed.waitForExistence(timeout: 5))
        if !speed.isEnabled {
            app.buttons["演示模型"].tap()
        }
        for label in ["快速", "超快", "标准"] {
            speed.tap()
            let choice = app.buttons[label]
            XCTAssertTrue(choice.waitForExistence(timeout: 5))
            choice.tap()
            XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label == %@ AND value == %@", "选择速度", label)).firstMatch.waitForExistence(timeout: 5))
        }
    }

    func testConnectorPreparationOverlayReturnsToChat() {
        let app = XCUIApplication()
        app.launchArguments = ["--queue-demo", "--connector-update-demo"]
        app.launch()
        let message = app.staticTexts["正在准备连接组件…"]
        XCTAssertTrue(message.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["取消连接"].isEnabled)
        XCTAssertTrue(message.waitForNonExistence(timeout: 12))
        XCTAssertTrue(app.scrollViews["chatTranscript"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["对话菜单"].isHittable)
    }

    func testDelayedImagesAboveVisibleParagraphDoNotMoveReadingPosition() {
        checkDelayedImagePosition(expandDetails: false)
    }
    func testExpandedDetailsImagesDoNotMoveReadingPosition() {
        checkDelayedImagePosition(expandDetails: true)
    }
    private func checkDelayedImagePosition(expandDetails: Bool) {
        let app = XCUIApplication()
        app.launchArguments = ["--image-anchor-demo", "--image-token=" + UUID().uuidString]
        if expandDetails { app.launchArguments.append("--image-anchor-details") }
        app.launch()
        let scroll = app.scrollViews["chatTranscript"]
        XCTAssertTrue(scroll.waitForExistence(timeout: 10))
        if expandDetails {
            let details = app.buttons["处理过程"].firstMatch
            XCTAssertTrue(details.waitForExistence(timeout: 5)); details.tap()
        }
        let marker = app.staticTexts["图片下方阅读位置标记"].firstMatch
        XCTAssertTrue(marker.waitForExistence(timeout: 5))
        for _ in 0..<5 {
            let delta = marker.frame.minY - 108
            if abs(delta) < 3 { break }
            let origin = app.coordinate(withNormalizedOffset: .zero)
            let amount = min(240, max(-240, delta + (delta > 0 ? 10 : -10)))
            origin.withOffset(CGVector(dx: 200, dy: 450)).press(forDuration: 0.1,
                thenDragTo: origin.withOffset(CGVector(dx: 200, dy: 450 - amount)),
                withVelocity: .slow, thenHoldForDuration: 0.4)
        }
        XCTAssertTrue(marker.isHittable)
        XCTAssertLessThan(marker.frame.minY, 116, "所有图片必须在可见阅读段落上方，不能将屏幕内图片展开当成跳动")
        let originalY = marker.frame.minY
        // Offscreen SwiftUI buttons are omitted from the accessibility tree.
        // Observe the paragraph throughout all three delayed layout updates.
        for _ in 0..<24 {
            _ = XCTWaiter.wait(for: [XCTestExpectation(description: "next image frame")], timeout: 1)
            XCTAssertEqual(marker.frame.minY, originalY, accuracy: 4)
        }
        scroll.swipeDown(velocity: .slow)
        XCTAssertTrue(app.buttons["查看图片，支持缩放"].firstMatch.waitForExistence(timeout: 5))
        let attachment = XCTAttachment(screenshot: app.screenshot()); attachment.lifetime = .keepAlways; add(attachment)
    }

    func testSlowSendSurvivesSwitchingChatsAndBackground() {
        let app = XCUIApplication()
        app.launchArguments = ["--slow-send-demo"]
        app.launch()
        let text = "379216"
        app.buttons["消息输入框"].tap()
        let input = app.textViews["messageInput"]
        input.typeText(text)
        XCTAssertEqual(input.value as? String, text)
        let send = app.buttons["发送消息"]
        send.tap()
        let sentAt = Date()
        XCTAssertFalse(send.isEnabled)
        let sidebar = app.buttons["显示边栏"]
        func select(_ id: String) {
            if sidebar.exists { sidebar.tap() } else { app.buttons["BackButton"].tap() }
            let row = app.buttons["chat:" + id].firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 5))
            row.tap()
        }
        select("33333333-3333-4333-8333-333333333333")
        XCTAssertTrue(app.buttons["消息输入框"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts[text].exists)
        XCUIDevice.shared.press(.home)
        XCTAssertLessThan(Date().timeIntervalSince(sentAt), 15)
        _ = XCTWaiter.wait(for: [XCTestExpectation(description: "delayed server acknowledgement")],
                           timeout: max(1, 16 - Date().timeIntervalSince(sentAt)))
        app.activate()
        select("11111111-1111-4111-8111-111111111111")
        XCTAssertTrue(app.staticTexts[text].firstMatch.waitForExistence(timeout: 25))
        XCTAssertEqual(app.staticTexts.matching(identifier: text).count, 1)
    }

    func testChatSwitchKeepsReadingPositionWithNewReply() {
        let app = XCUIApplication(); app.launchArguments = ["--reading-position-demo"]; app.launch()
        let scroll = app.scrollViews["chatTranscript"]
        XCTAssertTrue(scroll.waitForExistence(timeout: 20))
        XCTAssertTrue(app.staticTexts["正在重新连接"].waitForExistence(timeout: 15))
        let marker = app.staticTexts["阅读标记 19"].firstMatch
        for _ in 0..<8 {
            if marker.exists && marker.frame.minY > 130 && marker.frame.maxY < 600 { break }
            scroll.swipeDown(velocity: .slow)
        }
        XCTAssertTrue(marker.isHittable)
        let y = marker.frame.minY
        func select(_ id: String) {
            let sidebar = app.buttons["显示边栏"]
            if sidebar.exists { sidebar.tap() } else { app.buttons["BackButton"].tap() }
            let target = app.buttons["chat:" + id].firstMatch
            XCTAssertTrue(target.waitForExistence(timeout: 5)); target.tap()
        }
        select("33333333-3333-4333-8333-333333333333")
        XCTAssertTrue(app.staticTexts["正在重新连接"].waitForExistence(timeout: 10))
        select("11111111-1111-4111-8111-111111111111")
        XCTAssertTrue(marker.waitForExistence(timeout: 10))
        // Wait for the server fixture's newly appended turn, without scrolling.
        XCTAssertTrue(app.staticTexts["阅读标记 21"].waitForExistence(timeout: 10))
        XCTAssertEqual(marker.frame.minY, y, accuracy: 4)
        XCTAssertTrue(app.buttons["回到最新消息"].exists)
    }

    func testHistoryPersistsAcrossOfflineRelaunchAndRevalidates() {
        let app = XCUIApplication()
        app.launchArguments = ["--document-demo"]; app.launch()
        XCTAssertTrue(app.webViews.links["打开 Markdown"].waitForExistence(timeout: 20))
        app.terminate()
        app.launchArguments = ["--document-demo", "--history-cache-offline"]; app.launch()
        XCTAssertTrue(app.webViews.links["打开 Markdown"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["离线 · 显示本机记录"].exists)
        app.terminate()
        app.launchArguments = ["--document-demo", "--history-cache-update"]; app.launch()
        XCTAssertTrue(app.staticTexts["服务器已更新缓存内容"].waitForExistence(timeout: 15))
        XCTAssertFalse(app.webViews.links["打开 Markdown"].exists)
        app.terminate()
    }
    private func swipeBackFromFileEdge(in app: XCUIApplication) {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.46))
            .withOffset(CGVector(dx: 7, dy: 0))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.47))
        start.press(forDuration: 0.05, thenDragTo: end)
    }

    func testDocumentPreviewRelativeLinksAndReturnPosition() {
        let app = XCUIApplication(); app.launchArguments = ["--document-demo"]; app.launch()
        let link = app.webViews.links["打开 Markdown"]
        XCTAssertTrue(link.waitForExistence(timeout: 20))
        let original = link.frame.minY
        link.tap()
        XCTAssertTrue(app.webViews.staticTexts["Markdown document fixture"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.webViews.images["相对路径图片，已加载"].waitForExistence(timeout: 10))
        let relative = app.webViews.links["相对文档"]
        if !relative.isHittable { app.webViews.firstMatch.swipeUp() }
        XCTAssertTrue(relative.waitForExistence(timeout: 5)); relative.tap()
        XCTAssertTrue(app.webViews.staticTexts["Relative document opened"].waitForExistence(timeout: 10))
        swipeBackFromFileEdge(in: app)
        XCTAssertTrue(app.webViews.staticTexts["Markdown document fixture"].waitForExistence(timeout: 5))
        swipeBackFromFileEdge(in: app)
        XCTAssertTrue(link.waitForExistence(timeout: 5))
        XCTAssertEqual(link.frame.minY, original, accuracy: 3)
        XCTAssertFalse(app.staticTexts["服务器未提供此条消息的时间"].exists)
        app.webViews.links["打开 PDF"].tap()
        XCTAssertTrue(app.navigationBars["report.pdf"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["documentActions"].wait(for: \.isEnabled, toEqual: true, timeout: 15))
        XCTAssertTrue(app.buttons["返回聊天"].exists)
        let center = app.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.5))
        center.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5)))
        XCTAssertTrue(app.navigationBars["report.pdf"].exists)
        swipeBackFromFileEdge(in: app)
        XCTAssertTrue(link.waitForExistence(timeout: 5))
        XCTAssertEqual(link.frame.minY, original, accuracy: 3)
    }
    func testQuickLookJSONReturnsOnlyFromTheScreenEdge() {
        checkQuickLookEdge(file: "progress.json", argument: "--quicklook-json")
    }

    func testQuickLookPDFReturnsOnlyFromTheScreenEdge() {
        checkQuickLookEdge(file: "report.pdf", argument: "--quicklook-pdf")
    }

    private func checkQuickLookEdge(file: String, argument: String) {
        let app = XCUIApplication()
        app.launchArguments = ["--document-demo", argument]
        app.launch()
        let link = app.webViews.links["打开文件"]
        XCTAssertTrue(link.waitForExistence(timeout: 20))
        let y = link.frame.minY
        link.tap()
        let preview = app.navigationBars[file]
        XCTAssertTrue(preview.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["documentActions"].wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertTrue(app.otherElements["QLPreviewControllerView"].firstMatch.waitForExistence(timeout: 10))
        let content = app.otherElements["QLPreviewControllerView"].firstMatch
        content.swipeRight()
        XCTAssertTrue(preview.exists)
        let edge = app.descendants(matching: .any)["documentBackEdge"].firstMatch
        XCTAssertTrue(edge.isHittable)
        edge.press(forDuration: 0.05, thenDragTo: content)
        XCTAssertTrue(preview.waitForNonExistence(timeout: 5))
        XCTAssertTrue(link.waitForExistence(timeout: 5))
        XCTAssertEqual(link.frame.minY, y, accuracy: 3)
    }

    func testOpenedHTMLFileHandsOffToSafari() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("本地-\(UUID()).htm")
        try Data("<!doctype html><meta charset=utf-8><p>本地文件已打开</p>".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let app = XCUIApplication()
        app.open(file)
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        XCTAssertTrue(safari.webViews.staticTexts["本地文件已打开"].waitForExistence(timeout: 15))
    }

    func testVisualizationStaysReadyWhenScrollingBack() {
        let app = XCUIApplication()
        app.launchArguments = ["--document-demo", "--visualization-demo", "--visualization-scroll-demo"]
        app.launch()
        let chart = app.buttons["查看可视化"]
        let scroll = app.scrollViews["chatTranscript"]
        XCTAssertTrue(chart.waitForExistence(timeout: 15))
        let ready = NSPredicate(format: "value == %@ AND hittable == true", "图表预览")
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: ready, object: chart)], timeout: 20), .completed)
        for _ in 0..<2 {
            scroll.swipeDown(velocity: .fast)
            XCTAssertFalse(chart.isHittable)
            for _ in 0..<4 where !chart.isHittable { scroll.swipeUp(velocity: .fast) }
            XCTAssertTrue(chart.isHittable)
            XCTAssertEqual(chart.value as? String, "图表预览")
        }
    }

    func testVisualizationInChatOpensInBrowser() {
        let app = XCUIApplication()
        app.launchArguments = ["--document-demo", "--visualization-demo"]
        app.launch()
        let link = app.buttons["查看可视化"]
        XCTAssertTrue(link.waitForExistence(timeout: 15))
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "图表预览"), object: link)], timeout: 20), .completed)
        link.tap()
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        let button = safari.webViews.buttons["切换图表"]
        XCTAssertTrue(button.waitForExistence(timeout: 15))
        button.tap()
        XCTAssertTrue(safari.webViews.buttons["已切换"].exists)
        app.activate()
        let back = app.buttons["返回聊天"]
        if back.exists && back.isHittable { back.tap() }
        XCTAssertTrue(link.waitForExistence(timeout: 5))
        XCTAssertTrue(link.isHittable)
        XCTAssertFalse(app.navigationBars["chart.html"].exists)
    }

    func testBrowserReloadsReportAfterPocketTerminates() {
        let app = XCUIApplication()
        app.launchArguments = ["--document-demo", "--offline-report"]
        app.launch()
        let link = app.webViews.links["打开 HTML"]
        XCTAssertTrue(link.waitForExistence(timeout: 15))
        link.tap()
        let open = app.buttons["用浏览器打开"]
        XCTAssertTrue(open.waitForExistence(timeout: 15))
        open.tap()
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        let original = safari.webViews.buttons["切换图表"]
        XCTAssertTrue(original.waitForExistence(timeout: 20))
        original.tap()
        XCTAssertTrue(safari.webViews.buttons["图表已切换"].exists)
        app.terminate()
        safari.activate()
        safari.buttons["ReloadButton"].firstMatch.tap()
        XCTAssertTrue(original.waitForExistence(timeout: 15))
        original.tap()
        XCTAssertTrue(safari.webViews.buttons["图表已切换"].exists)
    }

    func testHTMLHandoffToSafari() {
        let app = XCUIApplication()
        app.launchArguments = ["--document-demo"]
        app.launch()
        let link = app.webViews.links["打开 HTML"]
        XCTAssertTrue(link.waitForExistence(timeout: 15))
        link.tap()
        let open = app.buttons["用浏览器打开"]
        XCTAssertTrue(open.waitForExistence(timeout: 15))
        open.tap()
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        let control = safari.webViews.buttons["切换图表"]
        XCTAssertTrue(control.waitForExistence(timeout: 15))
        control.tap()
        XCTAssertTrue(safari.webViews.buttons["图表已切换"].exists)
        app.activate()
        XCTAssertTrue(app.buttons["返回聊天"].waitForExistence(timeout: 5))
        swipeBackFromFileEdge(in: app)
        XCTAssertTrue(link.waitForExistence(timeout: 5))
    }

    func testDocumentCancellationAndScopedCacheUI() {
        let app = XCUIApplication(); app.launchArguments = ["--document-demo", "--document-export=" + UUID().uuidString]; app.launch()
        XCTAssertTrue(app.buttons["对话菜单"].waitForExistence(timeout: 20))
        app.buttons["对话菜单"].tap(); app.buttons["缓存管理"].tap()
        XCTAssertTrue(app.buttons["清理当前聊天缓存"].waitForExistence(timeout: 5))
        let count = app.descendants(matching: .any)["currentChatMessageCount"].firstMatch
        XCTAssertTrue(count.waitForExistence(timeout: 10))
        XCTAssertEqual(count.value as? String, "2 条", "Loaded chat must remain visible even with no downloaded files")
        app.buttons["清理当前聊天缓存"].tap(); app.buttons["清理缓存"].tap()
        app.buttons["完成"].tap()
        let fileLink = app.webViews.links["下载大文件"]
        XCTAssertTrue(fileLink.waitForExistence(timeout: 10))
        let originalY = fileLink.frame.minY
        fileLink.tap()
        let stop = app.buttons["stopDocumentDownload"]
        XCTAssertTrue(stop.waitForExistence(timeout: 10))
        swipeBackFromFileEdge(in: app)
        XCTAssertTrue(fileLink.waitForExistence(timeout: 5))
        XCTAssertEqual(fileLink.frame.minY, originalY, accuracy: 3)
        fileLink.tap()
        XCTAssertTrue(stop.waitForExistence(timeout: 10)); stop.tap()
        XCTAssertTrue(app.buttons["继续下载"].waitForExistence(timeout: 3))
        app.buttons["继续下载"].tap()
        XCTAssertTrue(stop.waitForExistence(timeout: 3))
        XCTAssertTrue(stop.waitForNonExistence(timeout: 25))
        app.buttons["documentActions"].tap()
        XCTAssertTrue(app.buttons["保存到文件"].waitForExistence(timeout: 5))
        app.buttons["保存到文件"].tap()
        let save = app.buttons["DOCPicker.actionButton"]
        XCTAssertTrue(save.waitForExistence(timeout: 8))
        save.tap()
        if app.buttons["替换"].waitForExistence(timeout: 2) { app.buttons["替换"].tap() }
        XCTAssertTrue(save.waitForNonExistence(timeout: 8))
        app.buttons["返回聊天"].tap()
        app.buttons["对话菜单"].tap(); app.buttons["缓存管理"].tap()
        app.buttons["清理当前聊天缓存"].tap(); app.buttons["清理缓存"].tap()
        app.buttons["完成"].tap()
    }

    func testPerformanceLaunchControl() {
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing"]
        let options = XCTMeasureOptions(); options.iterationCount = 3
        measure(metrics: [XCTApplicationLaunchMetric(waitUntilResponsive: true)], options: options) {
            app.launch()
            XCTAssertTrue(app.navigationBars["连接服务器"].waitForExistence(timeout: 15))
            app.terminate()
        }
    }

    func testPerformanceLaunchResponsiveness() {
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--large-history-demo"]
        let options = XCTMeasureOptions(); options.iterationCount = 3
        measure(metrics: [XCTApplicationLaunchMetric(waitUntilResponsive: true)], options: options) {
            app.launch()
            XCTAssertTrue(app.buttons["消息输入框"].waitForExistence(timeout: 15))
            app.buttons["消息输入框"].tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
            app.terminate()
        }
    }

    func testPerformanceLargeImageColdAndWarmReentry() {
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--image-performance-demo"]
        // First entry on a fresh simulator has no image cache; subsequent entry
        // exercises the persisted cache, thumbnails and full-screen decoding.
        for entry in 0..<2 {
            let started = Date()
            app.launch()
            XCTAssertTrue(app.buttons["消息输入框"].waitForExistence(timeout: 20))
            let pictures = app.buttons.matching(identifier: "查看图片，支持缩放")
            XCTAssertTrue(pictures.firstMatch.waitForExistence(timeout: 10))
            let allImages = XCTNSPredicateExpectation(predicate: NSPredicate(format: "count == 4"), object: pictures)
            XCTAssertEqual(XCTWaiter.wait(for: [allImages], timeout: 10), .completed, "All four full-size images must remain available")
            XCTAssertFalse(app.staticTexts["图片暂不可用"].exists)
            let ready = Date().timeIntervalSince(started)
            let note = XCTAttachment(string: "entry=\(entry), launch_to_images_seconds=\(ready), image_count=\(pictures.count), source=3200x1800, transport=local_fixture")
            note.name = "Image readiness \(entry)"; note.lifetime = .keepAlways; add(note)
            let transcript = app.scrollViews["chatTranscript"]
            transcript.swipeDown(velocity: .fast)
            transcript.swipeUp(velocity: .fast)
            let picture = pictures.allElementsBoundByIndex.last!
            let input = app.buttons["消息输入框"]
            let visible = picture.frame.intersection(CGRect(x: transcript.frame.minX, y: app.navigationBars.firstMatch.frame.maxY,
                width: transcript.frame.width, height: max(0, input.frame.minY - app.navigationBars.firstMatch.frame.maxY - 8)))
            XCTAssertFalse(visible.isNull)
            if !visible.isNull {
                app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: visible.midX, dy: visible.midY)).tap()
                XCTAssertTrue(app.navigationBars["图片"].waitForExistence(timeout: 5))
                if let page = app.scrollViews.matching(identifier: "galleryImage").allElementsBoundByIndex.first(where: \.isHittable) {
                    page.pinch(withScale: 2, velocity: 1)
                } else { XCTFail("Selected image must support zooming") }
                app.buttons["完成"].tap()
                XCTAssertTrue(app.navigationBars["图片"].waitForNonExistence(timeout: 5))
                XCTAssertFalse(app.staticTexts["服务器未提供此条消息的时间"].exists,
                               "Opening an image must not also expand the message timestamp and shift the transcript")
                let caption = app.staticTexts["3200 × 1800 像素测试图 3"]
                XCTAssertTrue(caption.isHittable)
                caption.tap()
                XCTAssertTrue(app.staticTexts["服务器未提供此条消息的时间"].waitForExistence(timeout: 3),
                              "Tapping message text must still reveal its timestamp")
                caption.tap()
                XCTAssertTrue(app.staticTexts["服务器未提供此条消息的时间"].waitForNonExistence(timeout: 3))
            }
            let shot = XCTAttachment(screenshot: app.screenshot())
            shot.name = "Large image entry \(entry)"; shot.lifetime = .keepAlways; add(shot)
            app.terminate()
        }
    }

    func testPerformanceLongHistoryScroll() {
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--large-history-demo"]
        app.launch()
        let transcript = app.scrollViews["chatTranscript"]
        XCTAssertTrue(app.buttons["消息输入框"].waitForExistence(timeout: 20))
        for _ in 0..<20 {
            if app.staticTexts["检查第 488 组结果"].exists { break }
            transcript.swipeDown(velocity: .fast)
        }
        XCTAssertTrue(app.staticTexts["检查第 488 组结果"].exists)
        // Include mounting older turns, rich Markdown and cached images.
        let options = XCTMeasureOptions(); options.iterationCount = 3
        measure(metrics: [XCTClockMetric(), XCTMemoryMetric(application: app),
                          XCTOSSignpostMetric.scrollingAndDecelerationMetric], options: options) {
            for _ in 0..<5 { transcript.swipeDown(velocity: .fast) }
            for _ in 0..<5 { transcript.swipeUp(velocity: .fast) }
        }
        XCTAssertFalse(app.staticTexts["图片暂不可用"].exists)
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "Long history after measured scrolling"; shot.lifetime = .keepAlways; add(shot)
    }

    func testPerformanceKeyboardOnLongHistory() {
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--large-history-demo"]
        app.launch()
        XCTAssertTrue(app.buttons["消息输入框"].waitForExistence(timeout: 20))
        let options = XCTMeasureOptions(); options.iterationCount = 3
        measure(metrics: [XCTClockMetric(), XCTMemoryMetric(application: app)], options: options) {
            if app.buttons["消息输入框"].exists { app.buttons["消息输入框"].tap() }
            else { app.textViews["messageInput"].tap() }
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
            let editor = app.textViews["messageInput"]
            XCTAssertLessThanOrEqual(editor.frame.maxY, app.keyboards.firstMatch.frame.minY + 1)
            XCTAssertGreaterThan(editor.frame.minY - app.navigationBars.firstMatch.frame.maxY, 100)
            editor.typeText("draft ")
            app.buttons["添加附件或目标"].tap()
            XCTAssertTrue(app.buttons["照片图库"].waitForExistence(timeout: 3))
            XCTAssertTrue(app.keyboards.firstMatch.exists)
            XCTAssertLessThan(app.buttons["照片图库"].frame.maxY, editor.frame.minY)
            // Drag the uncovered right-hand side of the transcript.
            let origin = app.coordinate(withNormalizedOffset: .zero)
            let x = editor.frame.maxX - 12
            origin.withOffset(CGVector(dx: x, dy: editor.frame.minY - 120))
                .press(forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: x, dy: editor.frame.minY - 20)))
            XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        }
    }

    func testInlineReplyShowsBothTextBlocksAndCompletionTime() {
        let app = XCUIApplication()
        app.launchArguments = ["--document-demo", "--inline-reply-demo"]
        app.launch()
        let image = app.buttons["查看图片，支持缩放"].firstMatch
        XCTAssertTrue(image.waitForExistence(timeout: 12))
        let text = app.descendants(matching: .any)
        let before = text.matching(NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", "图前说明", "图前说明")).firstMatch
        let after = text.matching(NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", "图后说明", "图后说明")).firstMatch
        let footer = app.staticTexts["finalReplyTimestamp"]
        XCTAssertTrue(before.exists && after.exists && footer.exists)
        XCTAssertLessThanOrEqual(before.frame.maxY, image.frame.minY)
        XCTAssertLessThanOrEqual(image.frame.maxY, after.frame.minY)
        XCTAssertLessThanOrEqual(after.frame.maxY, footer.frame.minY)
    }

    func testImageLargerThanEightMBLoadsAndOpensGallery() {
        let app = XCUIApplication()
        app.launchArguments = ["--document-demo", "--large-image-file"]
        app.launch()
        let picture = app.buttons["查看图片，支持缩放"].firstMatch
        XCTAssertTrue(picture.waitForExistence(timeout: 20))
        XCTAssertFalse(app.staticTexts["图片暂不可用"].exists)
        picture.tap()
        XCTAssertTrue(app.navigationBars["图片"].waitForExistence(timeout: 5))
        verifyPhotoSave(app, page: app.scrollViews["galleryImage"].firstMatch)
        app.buttons["完成"].tap()
        XCTAssertTrue(picture.waitForExistence(timeout: 5))
    }

    func testLiveProgressDisplaysChangingTaskAndOpensDetails() {
        let app = XCUIApplication()
        app.launchArguments = ["--queue-demo"]
        app.launch()
        let live = app.buttons["liveActivity"]
        XCTAssertTrue(live.waitForExistence(timeout: 15))
        let updated = NSPredicate(format: "label CONTAINS %@", "pytest regression")
        expectation(for: updated, evaluatedWith: live)
        waitForExpectations(timeout: 25)
        live.tap()
        XCTAssertTrue(app.navigationBars["实时进展"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Live command output"].exists)
        app.buttons["完成"].tap()
        XCTAssertTrue(live.waitForExistence(timeout: 5))
    }

    func testPermissionSelectionPersistsAfterReopeningSheet() {
        let app = XCUIApplication()
        app.launchArguments = ["--queue-demo"]
        app.launch()
        XCTAssertTrue(app.buttons["对话菜单"].waitForExistence(timeout: 15))
        app.buttons["对话菜单"].tap(); app.buttons["访问权限"].tap()
        let readOnly = app.buttons["permission:readOnly"]
        XCTAssertTrue(readOnly.waitForExistence(timeout: 5))
        readOnly.tap()
        expectation(for: NSPredicate(format: "value == %@", "已选中"), evaluatedWith: readOnly)
        waitForExpectations(timeout: 5)
        app.buttons["完成"].tap()
        app.buttons["对话菜单"].tap(); app.buttons["访问权限"].tap()
        XCTAssertTrue(readOnly.waitForExistence(timeout: 5))
        XCTAssertEqual(readOnly.value as? String, "已选中")
        app.buttons["完成"].tap()
    }

    func testQueuedMessagesCanEditWithdrawAndSteerAboveGoal() {
        let app = XCUIApplication()
        app.launchArguments = ["--queue-demo"]
        app.launch()
        let first = app.buttons["editQueued:queue-1"]
        XCTAssertTrue(first.waitForExistence(timeout: 15))
        let goal = app.buttons["currentGoal"]
        XCTAssertTrue(goal.waitForExistence(timeout: 5))
        XCTAssertLessThan(first.frame.maxY, goal.frame.minY)
        app.buttons["添加附件或目标"].tap()
        XCTAssertTrue(app.buttons["sendModeSteer"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["sendModeQueue"].exists, "没有当前 turn ID 也必须允许切换")
        app.buttons["sendModeSteer"].tap()
        first.tap()
        let editor = app.textViews["queuedMessageEditor"]
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        editor.tap(); editor.typeText("修改")
        app.buttons["保存"].tap()
        XCTAssertTrue(editor.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["queuedText:queue-1"].label.contains("修改"))
        app.buttons["deleteQueued:queue-1"].tap()
        XCTAssertTrue(first.waitForNonExistence(timeout: 5))
        app.buttons["steerQueued:queue-2"].tap()
        XCTAssertTrue(app.buttons["steerQueued:queue-2"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["editQueued:queue-3"].exists)
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "Queue attached above goal and composer"; shot.lifetime = .keepAlways; add(shot)
    }

    func testLongUserPromptExpandsAndCollapses() {
        let app = XCUIApplication()
        app.launchArguments = ["--long-prompt-demo"]
        app.launch()
        let toggle = app.buttons["toggleUserPrompt:long-prompt"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 15))
        XCTAssertEqual(toggle.value as? String, "已折叠")
        XCTAssertFalse(app.buttons["toggleUserPrompt:short-prompt"].exists)
        let prompt = app.staticTexts["userPrompt:long-prompt"]
        let collapsedHeight = prompt.frame.height
        toggle.tap()
        XCTAssertTrue(NSPredicate(format: "value == %@", "已展开").evaluate(with: toggle))
        XCTAssertGreaterThan(prompt.frame.height, collapsedHeight * 2)
        let transcript = app.scrollViews["chatTranscript"]
        for _ in 0..<30 {
            if toggle.isHittable { break }
            transcript.swipeUp(velocity: .fast)
        }
        XCTAssertTrue(toggle.isHittable)
        toggle.tap()
        XCTAssertEqual(toggle.value as? String, "已折叠")
        XCTAssertLessThanOrEqual(prompt.frame.height, collapsedHeight + 1)
        XCTAssertFalse(app.staticTexts["服务器未提供此条消息的时间"].exists, "展开操作不能同时触发时间显示")
    }

    func testSlowHistoryShowsProgressAndSidebarActivity() {
        let app = XCUIApplication()
        app.launchArguments = ["--slow-history-demo"]
        app.launch()
        XCTAssertTrue(app.buttons["消息输入框"].waitForExistence(timeout: 15))
        let transcript = app.scrollViews["chatTranscript"]
        for _ in 0..<8 {
            if app.descendants(matching: .any)["olderHistoryLoading"].firstMatch.exists { break }
            transcript.swipeDown(velocity: .fast)
        }
        let progress = app.descendants(matching: .any)["olderHistoryLoading"].firstMatch
        XCTAssertTrue(progress.waitForExistence(timeout: 3))
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ AND label CONTAINS %@", "olderHistoryLoading", "仍在读取更早记录")).firstMatch.waitForExistence(timeout: 8))
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Slow history loading feedback"; screenshot.lifetime = .keepAlways; add(screenshot)
        XCTAssertTrue(app.staticTexts["慢速记录 0"].waitForExistence(timeout: 15))
        XCTAssertTrue(progress.waitForNonExistence(timeout: 5))
        let sidebar = app.buttons["显示边栏"]
        if sidebar.exists { sidebar.tap() }
        else {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5))
                .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5)))
        }
        XCTAssertTrue(app.buttons["chat:" + "11111111-1111-4111-8111-111111111111"]
            .waitForExistence(timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "正在运行")).firstMatch.waitForExistence(timeout: 5))
    }
    func testResetCardConfirmationAndRefreshInDemo() {
        let app = XCUIApplication()
        app.launchArguments = ["--performance-demo"]
        app.launch()
        let input = app.buttons["消息输入框"]
        XCTAssertTrue(input.waitForExistence(timeout: 20))
        input.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        app.textViews["messageInput"].typeText("reset card demo")
        app.buttons["上下文与账户额度"].tap()
        XCTAssertTrue(app.navigationBars["上下文与额度"].waitForExistence(timeout: 10))
        let card = app.buttons["resetCard:demo-card-1"]
        for _ in 0..<4 {
            if card.isHittable { break }
            app.swipeUp()
        }
        XCTAssertTrue(app.staticTexts["可用 3 张"].exists)
        card.tap()
        XCTAssertTrue(app.alerts["使用这张重置卡？"].waitForExistence(timeout: 3))
        app.alerts.buttons["取消"].tap()
        XCTAssertTrue(app.staticTexts["可用 3 张"].exists, "取消不能消耗卡片")
        card.tap()
        app.alerts.buttons["确认使用 1 张"].tap()
        XCTAssertTrue(app.staticTexts["可用 2 张"].waitForExistence(timeout: 5))
        XCTAssertTrue(card.waitForNonExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["已使用 1 张重置卡。"].exists)
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "Reset cards demo after confirmed redemption"
        shot.lifetime = .keepAlways
        add(shot)
    }

    func testPerformanceFixtureInteraction() {
        let app = XCUIApplication()
        app.launchArguments = ["--performance-demo"]
        app.launch()
        let transcript = app.scrollViews["chatTranscript"]
        XCTAssertTrue(transcript.waitForExistence(timeout: 20))
        let input = app.buttons["消息输入框"]
        XCTAssertTrue(input.waitForExistence(timeout: 10))
        input.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        let editor = app.textViews["messageInput"]
        editor.typeText("performance draft")
        app.buttons["添加附件或目标"].tap()
        XCTAssertTrue(app.buttons["照片图库"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.keyboards.firstMatch.exists, "附件卡片不应关闭键盘")
        XCTAssertLessThan(app.buttons["照片图库"].frame.maxY, editor.frame.minY)
        // The attachment card overlays the left side. Drag the exposed chat,
        // not the card's own scroll view.
        // Duo's outer display has a system-control rail at the screen edge.
        // Use the composer's content edge rather than the full-screen edge.
        let dragX = min(editor.frame.maxX - 12, transcript.frame.maxX - 24)
        let origin = app.coordinate(withNormalizedOffset: .zero)
        let dragBottom = editor.frame.minY - 24
        let dragTop = max(app.buttons["照片图库"].frame.midY, dragBottom - 100)
        let dragStart = origin.withOffset(CGVector(dx: dragX, dy: dragTop))
        let dragEnd = origin.withOffset(CGVector(dx: dragX, dy: dragBottom))
        dragStart.press(forDuration: 0.05, thenDragTo: dragEnd)
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        let options = XCTMeasureOptions()
        options.iterationCount = 3
        measure(metrics: [XCTClockMetric(), XCTMemoryMetric(application: app)], options: options) {
            for _ in 0..<4 { transcript.swipeDown(velocity: .fast) }
            for _ in 0..<4 { transcript.swipeUp(velocity: .fast) }
        }
        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertTrue(transcript.exists)
        XCUIDevice.shared.orientation = .portrait
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "Performance fixture after scroll"; screenshot.lifetime = .keepAlways; add(screenshot)
    }

    func openChat() -> XCUIApplication {
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing"]
        app.launch()
        let preview = app.buttons["先预览聊天界面"]
        for _ in 0..<4 {
            if preview.isHittable { break }
            app.swipeUp()
        }
        XCTAssertTrue(preview.waitForExistence(timeout: 5))
        preview.tap()
        let chat = app.buttons["chat:11111111-1111-4111-8111-111111111111"].firstMatch
        if !chat.waitForExistence(timeout: 3) {
            let sidebar = app.buttons["显示边栏"]
            if sidebar.exists { sidebar.tap() }
        }
        XCTAssertTrue(chat.waitForExistence(timeout: 5))
        chat.tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "消息输入框").firstMatch.waitForExistence(timeout: 5))
        return app
    }
    func testTapInsideDraftMovesInsertionPoint() {
        let app = openChat()
        app.buttons["消息输入框"].tap()
        let editor = app.textViews["messageInput"]
        editor.typeText("01234012340123401234")
        editor.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 44, dy: 17)).tap()
        app.typeText("7")
        let value = editor.value as? String ?? ""
        XCTAssertEqual(value.replacingOccurrences(of: "7", with: ""), "01234012340123401234")
        XCTAssertTrue(value.contains("7") && !value.hasSuffix("7") && !value.hasPrefix("7"), "草稿实际结果：\(value)，输入区域：\(editor.frame)")
        editor.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 12, dy: 17)).tap()
        app.typeText("8")
        let edited = editor.value as? String ?? ""
        XCTAssertEqual(edited.replacingOccurrences(of: "8", with: ""), value)
        XCTAssertTrue((edited.firstIndex(of: "8") ?? edited.endIndex) < (edited.firstIndex(of: "7") ?? edited.endIndex))
    }
    func testTypingAndRotation() {
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = openChat()
        let input = app.descendants(matching: .any).matching(identifier: "消息输入框").firstMatch
        input.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.5)).tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "点击输入区应显示软键盘")
        let transcript = app.scrollViews["chatTranscript"]
        let editor = app.textViews["messageInput"]
        XCTAssertLessThanOrEqual(editor.frame.maxY, app.keyboards.firstMatch.frame.minY)
        XCTAssertGreaterThan(editor.frame.minY - app.navigationBars.firstMatch.frame.maxY, 100, "键盘上方应保留可读的聊天区域")
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "全部展开")).firstMatch.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "点击聊天区域应收起键盘")
        XCTAssertTrue(app.buttons["提交回答"].isEnabled, "选中答案应同时生效")
        app.buttons["提交回答"].tap()
        XCTAssertTrue(app.buttons["提交回答"].waitForNonExistence(timeout: 5))
        input.tap()
        app.textViews["messageInput"].typeText("1234567890")
        app.buttons["发送消息"].tap()
        XCTAssertTrue(app.staticTexts["1234567890"].waitForExistence(timeout: 5))
        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        input.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        XCTAssertLessThanOrEqual(app.textViews["messageInput"].frame.maxY, app.keyboards.firstMatch.frame.minY)
        app.staticTexts["这是一条本地演示回复。正式连接后，这里显示服务器上 Codex 的真实回复。"].tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "Chat landscape"; attachment.lifetime = .keepAlways
        add(attachment)
    }
    func testExpandedWorkspaceSwitching() throws {
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = openChat()
        guard app.frame.width >= 640 else { throw XCTSkip("双栏仅在展开宽度验证") }
        let input = app.textViews["messageInput"]
        func selectChat(_ id: String) {
            let chat = app.buttons["chat:" + id].firstMatch
            if !chat.isHittable {
                let sidebar = app.buttons["显示边栏"]
                XCTAssertTrue(sidebar.waitForExistence(timeout: 3))
                sidebar.tap()
            }
            XCTAssertTrue(chat.waitForExistence(timeout: 5))
            chat.tap()
        }
        app.buttons["消息输入框"].tap(); input.typeText("first workspace draft")
        selectChat("33333333-3333-4333-8333-333333333333")
        app.buttons["消息输入框"].tap()
        XCTAssertNotEqual(input.value as? String, "first workspace draft")
        input.typeText("second workspace draft")
        selectChat("11111111-1111-4111-8111-111111111111")
        XCTAssertEqual(input.value as? String, "first workspace draft")
        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertEqual(input.value as? String, "first workspace draft")
        selectChat("33333333-3333-4333-8333-333333333333")
        XCTAssertEqual(input.value as? String, "second workspace draft")
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "Expanded workspace landscape"; shot.lifetime = .keepAlways; add(shot)
    }
    func testImagePreview() { verifyImagePreview(landscape: false) }
    func testLandscapeImagePreview() { verifyImagePreview(landscape: true) }
    private func verifyImagePreview(landscape: Bool) {
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = openChat()
        if landscape { XCUIDevice.shared.orientation = .landscapeLeft }
        let picture = app.buttons.matching(identifier: "查看图片，支持缩放").allElementsBoundByIndex.last!
        XCTAssertTrue(picture.waitForExistence(timeout: 5))
        let input = app.descendants(matching: .any).matching(identifier: "消息输入框").firstMatch
        let transcript = app.scrollViews["chatTranscript"]
        func viewport() -> CGRect {
            var rect = transcript.frame
            let navigation = app.navigationBars.firstMatch
            let navigationBottom = navigation.exists && navigation.frame.height < 120 ? navigation.frame.maxY : rect.minY
            let top = max(rect.minY, navigationBottom.isFinite ? navigationBottom + 8 : rect.minY)
            let bottom = min(rect.maxY, input.frame.minY - 8)
            rect.origin.y = top
            rect.size.height = max(0, bottom - top)
            return rect
        }
        // Landscape thumbnails can be taller than the visible transcript.
        // Tap the visible intersection, never through the composer or sidebar.
        for _ in 0..<8 {
            let visible = picture.frame.intersection(viewport())
            if picture.isHittable && !visible.isNull && visible.height > 8 { break }
            if picture.frame.midY < viewport().midY { transcript.swipeDown() }
            else { transcript.swipeUp() }
        }
        let visible = picture.frame.intersection(viewport())
        XCTAssertTrue(picture.isHittable)
        XCTAssertGreaterThan(visible.height, 8)
        guard !visible.isNull, visible.height > 8, picture.frame.width > 0, picture.frame.height > 0 else { return }
        XCTAssertLessThanOrEqual(visible.maxY, input.frame.minY)
        let before = XCTAttachment(screenshot: app.screenshot())
        before.name = "Before image preview"; before.lifetime = .keepAlways; add(before)
        picture.coordinate(withNormalizedOffset: CGVector(
            dx: (visible.midX - picture.frame.minX) / picture.frame.width,
            dy: (visible.midY - picture.frame.minY) / picture.frame.height)).tap()
        let opened = app.navigationBars["图片"].waitForExistence(timeout: 5)
        let after = XCTAttachment(screenshot: app.screenshot())
        after.name = "After image preview tap"; after.lifetime = .keepAlways; add(after)
        XCTAssertTrue(opened)
        guard opened else { return }
        XCTAssertTrue(app.staticTexts["2 / 2"].waitForExistence(timeout: 5))
        app.descendants(matching: .any)["imageGallery"].firstMatch.swipeRight(velocity: .slow)
        XCTAssertTrue(app.staticTexts["1 / 2"].waitForExistence(timeout: 5))
        app.buttons["下一张"].tap()
        XCTAssertTrue(app.staticTexts["2 / 2"].waitForExistence(timeout: 5))
        guard let page = app.scrollViews.matching(identifier: "galleryImage").allElementsBoundByIndex.first(where: \.isHittable) else {
            return XCTFail("应显示可操作的图片")
        }
        if !landscape { verifyPhotoSave(app, page: page) }
        page.tap()
        XCTAssertTrue(app.navigationBars["图片"].waitForNonExistence(timeout: 5))
    }
    private func verifyPhotoSave(_ app: XCUIApplication, page: XCUIElement) {
        page.press(forDuration: 1)
        let save = app.buttons["保存到照片"]
        XCTAssertTrue(save.waitForExistence(timeout: 5))
        save.tap()
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons.matching(
            NSPredicate(format: "label IN %@", ["Allow", "允许", "OK", "好"])).firstMatch
        if allow.waitForExistence(timeout: 2) { allow.tap() }
        XCTAssertTrue(app.alerts["已保存到照片"].waitForExistence(timeout: 8))
        app.alerts.buttons["好"].tap()
    }
    func testLargeHistoryStartsBoundedAndPullRevealsCachedTurns() {
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--large-history-demo"]
        app.launch()
        let input = app.buttons["消息输入框"]
        XCTAssertTrue(input.waitForExistence(timeout: 15))
        let transcript = app.scrollViews["chatTranscript"]
        XCTAssertTrue(app.staticTexts["检查第 494 组结果"].exists)
        XCTAssertFalse(app.staticTexts["检查第 493 组结果"].exists, "Initial rendering must not mount the entire cached transcript")
        input.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        transcript.swipeDown(velocity: .fast)
        for _ in 0..<18 {
            if app.staticTexts["检查第 488 组结果"].exists { break }
            transcript.swipeDown(velocity: .fast)
        }
        XCTAssertTrue(app.staticTexts["检查第 488 组结果"].exists, "Pulling must reveal older cached prompt/answer pairs even without a server cursor")
        XCTAssertTrue(app.staticTexts["检查第 499 组结果"].exists)
        app.terminate()
        app.launch()
        XCTAssertTrue(input.waitForExistence(timeout: 15))
        input.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "A new launch must remain responsive")
    }

    func testGoalBarPauseResumeAndDelete() {
        let app = openChat()
        app.buttons["添加附件或目标"].tap()
        app.buttons["Goal · 设置目标"].tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        app.textViews["messageInput"].typeText("Visible demo goal")
        app.buttons["发送消息"].tap()
        XCTAssertTrue(app.buttons["currentGoal"].waitForExistence(timeout: 5))
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "Goal bar above composer"; shot.lifetime = .keepAlways; add(shot)
        let toggle = app.buttons["goalBarToggle"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        toggle.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'goalBarToggle' AND label == '继续目标'")).firstMatch.waitForExistence(timeout: 5))
        toggle.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'goalBarToggle' AND label == '暂停目标'")).firstMatch.waitForExistence(timeout: 5))
        app.buttons["删除目标"].tap()
        XCTAssertTrue(app.alerts["删除当前目标？"].waitForExistence(timeout: 3))
        app.alerts.buttons["取消"].tap()
        XCTAssertTrue(app.buttons["currentGoal"].exists)
        app.buttons["删除目标"].tap()
        app.alerts.buttons["删除目标"].tap()
        XCTAssertTrue(app.buttons["currentGoal"].waitForNonExistence(timeout: 5))
    }

    func testGoalCommandAndQuestionCard() {
        let app = openChat()
        let input = app.descendants(matching: .any).matching(identifier: "消息输入框").firstMatch
        app.buttons["添加附件或目标"].tap()
        app.buttons["Goal · 设置目标"].tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        app.textViews["messageInput"].typeText("Demo goal")
        app.buttons["发送消息"].tap()
        app.buttons["对话菜单"].tap()
        app.buttons["Goal · 会话目标"].tap()
        XCTAssertTrue(app.navigationBars["Goal · 会话目标"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["暂停目标"].waitForExistence(timeout: 5))
        app.buttons["暂停目标"].tap()
        XCTAssertTrue(app.buttons["继续目标"].waitForExistence(timeout: 5))
        app.buttons["完成"].tap()
        for _ in 0..<8 {
            if app.buttons["提交回答"].isHittable { break }
            app.swipeUp()
        }
        XCTAssertTrue(app.buttons["提交回答"].waitForExistence(timeout: 5))
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "Minimal question card"; screenshot.lifetime = .keepAlways
        add(screenshot)
    }
}
