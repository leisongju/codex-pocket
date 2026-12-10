import AVFoundation
import Foundation
import Speech
import Vision

private func emit(_ event: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: event) else { return }
    FileHandle.standardOutput.write(data + Data([0x0a]))
}

private final class Dictation {
    private let engine = AVAudioEngine()
    private var recognizer: SFSpeechRecognizer?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var tapInstalled = false
    private var finishing = false
    private var configObserver: NSObjectProtocol?
    private var text = ""

    func begin(localeIdentifier: String?) {
        let locale = localeIdentifier.map { Locale(identifier: $0) } ?? .current
        guard let recognizer = SFSpeechRecognizer(locale: locale),
              recognizer.supportsOnDeviceRecognition else {
            fail("当前语言不支持本机语音识别。可在 macOS 设置中调整听写语言。")
        }
        self.recognizer = recognizer
        SFSpeechRecognizer.requestAuthorization { status in
            DispatchQueue.main.async {
                guard status == .authorized else {
                    self.fail("未获得语音识别权限。可在系统设置的「隐私与安全性」中允许访问。")
                }
                AVCaptureDevice.requestAccess(for: .audio) { granted in
                    DispatchQueue.main.async {
                        guard granted else {
                            self.fail("未获得麦克风权限。可在系统设置的「隐私与安全性」中允许访问。")
                        }
                        self.startAudio(with: recognizer)
                    }
                }
            }
        }
    }

    private func startAudio(with recognizer: SFSpeechRecognizer) {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            fail("没有检测到可用的麦克风。")
        }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        request.taskHint = .dictation
        request.contextualStrings = ["Codex", "SSH", "JSON", "Markdown"]
        self.request = request
        task = recognizer.recognitionTask(with: request) { result, error in
            let transcript = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal == true
            DispatchQueue.main.async {
                if let transcript, !transcript.isEmpty {
                    self.text = transcript
                    if !isFinal { emit(["type": "transcript", "text": transcript, "final": false]) }
                }
                if isFinal {
                    self.complete()
                } else if let error {
                    if self.finishing { self.complete() }
                    self.fail("语音识别中断。\(error.localizedDescription)")
                }
            }
        }

        var lastMeterUpdate: UInt64 = 0
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            request.append(buffer)
            let now = DispatchTime.now().uptimeNanoseconds
            guard now - lastMeterUpdate >= 80_000_000,
                  let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
            lastMeterUpdate = now
            var sum: Float = 0
            for index in 0..<Int(buffer.frameLength) {
                sum += samples[index] * samples[index]
            }
            let level = min(1, sqrt(sum / Float(buffer.frameLength)) * 12)
            DispatchQueue.main.async { emit(["type": "meter", "level": level]) }
        }
        tapInstalled = true
        engine.prepare()
        do {
            try engine.start()
        } catch {
            fail("无法启动录音。\(error.localizedDescription)")
        }
        configObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
        ) { _ in
            self.fail("音频设备发生变化，录音已结束。")
        }
        emit(["type": "state", "state": "listening"])
        DispatchQueue.main.asyncAfter(deadline: .now() + 55) { self.finish() }
    }

    func finish() {
        guard !finishing else { return }
        finishing = true
        guard let request else { complete() }
        stopAudio()
        request.endAudio()
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.complete() }
    }

    func cancel() -> Never {
        stopAudio()
        task?.cancel()
        exit(EXIT_SUCCESS)
    }

    private func stopAudio() {
        if let configObserver {
            NotificationCenter.default.removeObserver(configObserver)
            self.configObserver = nil
        }
        if engine.isRunning { engine.stop() }
        if tapInstalled {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
    }

    private func complete() -> Never {
        emit(["type": "transcript", "text": text, "final": true])
        cancel()
    }

    private func fail(_ message: String) -> Never {
        emit(["type": "error", "message": message])
        cancel()
    }
}

if CommandLine.arguments.dropFirst().first == "--recognize-image" {
    do {
        let image = try FileHandle.standardInput.readToEnd() ?? Data()
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
        try VNImageRequestHandler(data: image).perform([request])
        emit(["text": (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")])
        exit(EXIT_SUCCESS)
    } catch {
        emit(["error": "无法从该图片识别文字。"])
        exit(EXIT_FAILURE)
    }
}

if CommandLine.arguments.contains("--probe") {
    emit([
        "microphoneUsageDescription": Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") is String,
        "speechUsageDescription": Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") is String,
        "onDeviceRecognition": SFSpeechRecognizer(locale: .current)?.supportsOnDeviceRecognition == true,
    ])
    exit(EXIT_SUCCESS)
}

private let dictation = Dictation()
DispatchQueue.global(qos: .userInitiated).async {
    while let command = readLine() {
        if command == "stop" {
            DispatchQueue.main.async { dictation.finish() }
        } else if command == "cancel" {
            DispatchQueue.main.async { dictation.cancel() }
            return
        }
    }
    DispatchQueue.main.async { dictation.cancel() }
}
dictation.begin(localeIdentifier: CommandLine.arguments.dropFirst().first)
RunLoop.main.run()
