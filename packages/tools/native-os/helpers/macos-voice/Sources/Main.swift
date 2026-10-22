import AVFAudio
import Foundation

/// `omnis-voice-helper --voice` (long-lived, appendix A on stdio) or
/// `omnis-voice-helper --record <path> <seconds>` (one shot, 16 kHz mono WAV for the bench).
@main
enum VoiceHelperMain {
  static func main() {
    signal(SIGPIPE, SIG_IGN)
    let args = CommandLine.arguments
    if args.count >= 2, args[1] == "--voice" {
      runVoice()
    } else if args.count == 4, args[1] == "--record", let seconds = Double(args[3]), seconds > 0, seconds <= 120 {
      exit(record(path: args[2], seconds: seconds))
    } else if args.count >= 3, args[1] == "--transcribe" {
      transcribeOnce(path: args[2], glossaryPath: args.count > 3 ? args[3] : nil)
    } else {
      FileHandle.standardError.write(Data("usage: omnis-voice-helper --voice | --record <path> <seconds> | --transcribe <wav> [glossary.txt]\n".utf8))
      exit(64)
    }
  }
}

private func runVoice() {
  let helper = VoiceHelper()
  core.async { helper.boot() }
  let reader = Thread {
    while let line = readLine(strippingNewline: true) {
      if line.utf8.count > 1_000_000 {
        Output.shared.error(id: nil, code: "too_large", message: "a command line was too large")
        continue
      }
      core.async { helper.handle(line: line) }
    }
    // stdin closed: the shell is gone. Stop everything, including the sidecar.
    core.async {
      helper.shutdown()
      exit(0)
    }
  }
  reader.start()
  dispatchMain()
}

private func record(path: String, seconds: Double) -> Int32 {
  let env = ProcessInfo.processInfo.environment
  if env["OMNIS_VOICE_FAKE"] == "1" {
    guard let source = env["OMNIS_VOICE_FAKE_INPUT"], !source.isEmpty else { return fail("no_input_device") }
    try? FileManager.default.removeItem(atPath: path)
    do { try FileManager.default.copyItem(atPath: source, toPath: path) } catch { return fail("write_failed") }
    print(encodeLine(["ok": true, "path": path, "seconds": seconds]))
    return 0
  }
  let engine = AVAudioEngine()
  let node = engine.inputNode
  let format = node.outputFormat(forBus: 0)
  guard format.sampleRate > 0 else { return fail("no_input_device") }
  let target = AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1)!
  let converter = FormatConverter(target: target)
  let file: AVAudioFile
  do {
    file = try AVAudioFile(
      forWriting: URL(fileURLWithPath: path),
      settings: [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false],
      commonFormat: .pcmFormatFloat32, interleaved: false)
  } catch { return fail("write_failed") }
  node.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
    if let out = converter.convert(buffer) { try? file.write(from: out) }
  }
  do { try engine.start() } catch { return fail("audio_unavailable") }
  Thread.sleep(forTimeInterval: seconds)
  node.removeTap(onBus: 0)
  engine.stop()
  print(encodeLine(["ok": true, "path": path, "seconds": seconds]))
  return 0
}

/// `--transcribe <wav> [glossary.txt]`: Apple STT on a file, for the bench. Prints `{"ok":true,"text":...,"ms":...}`.
private func transcribeOnce(path: String, glossaryPath: String?) {
  let env = ProcessInfo.processInfo.environment
  let glossary = glossaryPath.flatMap { try? String(contentsOfFile: $0, encoding: .utf8) }?
    .split(separator: "\n").map(String.init).filter { !$0.isEmpty && $0.count <= maxGlossaryChars } ?? []
  if env["OMNIS_VOICE_FAKE"] == "1" {
    print(encodeLine(["ok": true, "text": env["OMNIS_VOICE_FAKE_TRANSCRIPT"] ?? "fake transcript", "ms": 1]))
    exit(0)
  }
  Task {
    let started = nowMs()
    do {
      let listener = AppleListener(locale: "", glossary: glossary)
      let text = try await listener.transcribe(file: try AVAudioFile(forReading: URL(fileURLWithPath: path)))
      print(encodeLine(["ok": true, "text": text, "ms": Int((nowMs() - started).rounded())]))
      exit(0)
    } catch {
      print(encodeLine(["ok": false, "code": "stt_unavailable"]))
      exit(1)
    }
  }
  dispatchMain()
}

private func fail(_ code: String) -> Int32 {
  print(encodeLine(["ok": false, "code": code]))
  return 1
}
