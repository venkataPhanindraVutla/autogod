import AVFAudio
import Foundation
import Speech

// MARK: - audio input

/// Where microphone buffers come from. `handler` runs on an audio thread.
protocol AudioInput: AnyObject {
  func start(handler: @escaping (AVAudioPCMBuffer) -> Void) throws
  func stop()
}

final class MicInput: AudioInput {
  private let graph: AudioGraph
  private var tapped = false
  init(graph: AudioGraph) { self.graph = graph }

  func start(handler: @escaping (AVAudioPCMBuffer) -> Void) throws {
    let node = graph.engine.inputNode
    let format = node.outputFormat(forBus: 0)
    guard format.sampleRate > 0 else { throw CommandError(code: "no_input_device", message: "no audio input is available") }
    node.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, _ in handler(buffer) }
    tapped = true
    // A device change or a graph change can leave the engine stopped; a tap on a stopped engine hears nothing.
    if !graph.engine.isRunning {
      graph.engine.prepare()
      do { try graph.engine.start() } catch {
        node.removeTap(onBus: 0)
        tapped = false
        throw CommandError(code: "audio_unavailable", message: "the audio engine could not start")
      }
    }
  }

  func stop() {
    if tapped { graph.engine.inputNode.removeTap(onBus: 0) }
    tapped = false
  }
}

/// Fixture input: the WAV named by `OMNIS_VOICE_FAKE_INPUT`, delivered in 100 ms slices.
final class FileInput: AudioInput {
  private let path: String
  private var cancelled = false
  init(path: String) { self.path = path }

  func start(handler: @escaping (AVAudioPCMBuffer) -> Void) throws {
    let file: AVAudioFile
    do { file = try AVAudioFile(forReading: URL(fileURLWithPath: path)) } catch {
      throw CommandError(code: "no_input_device", message: "the fixture input could not be opened")
    }
    cancelled = false
    DispatchQueue.global().async { [weak self] in
      let slice = AVAudioFrameCount(file.processingFormat.sampleRate / 10)
      while let self, !self.cancelled {
        guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: slice) else { return }
        do { try file.read(into: buffer, frameCount: slice) } catch { return }
        if buffer.frameLength == 0 { return }
        handler(buffer)
      }
    }
  }

  func stop() { cancelled = true }
}

/// Converts whatever the device delivers into one target format.
final class FormatConverter {
  let target: AVAudioFormat
  private var converter: AVAudioConverter?
  private var source: AVAudioFormat?

  init(target: AVAudioFormat) { self.target = target }

  static func mono16k(int16: Bool) -> FormatConverter {
    FormatConverter(target: AVAudioFormat(commonFormat: int16 ? .pcmFormatInt16 : .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: true)!)
  }

  func convert(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    if buffer.format == target { return buffer }
    if converter == nil || source != buffer.format {
      converter = AVAudioConverter(from: buffer.format, to: target)
      source = buffer.format
    }
    guard let converter else { return nil }
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * target.sampleRate / buffer.format.sampleRate) + 32
    guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return nil }
    var supplied = false
    var failure: NSError?
    let status = converter.convert(to: out, error: &failure) { _, inputStatus in
      if supplied {
        inputStatus.pointee = .noDataNow
        return nil
      }
      supplied = true
      inputStatus.pointee = .haveData
      return buffer
    }
    return status == .error || out.frameLength == 0 ? nil : out
  }
}

func rms(_ buffer: AVAudioPCMBuffer) -> Float {
  guard let data = buffer.floatChannelData, buffer.frameLength > 0 else { return 0 }
  var sum: Float = 0
  for i in 0..<Int(buffer.frameLength) { sum += data[0][i] * data[0][i] }
  return (sum / Float(buffer.frameLength)).squareRoot()
}

// MARK: - listeners

/// One utterance of recognition. `feed` is called from audio threads; `finish` once, after `listen.stop`.
protocol Listener: AnyObject {
  var engine: String { get }
  func feed(_ buffer: AVAudioPCMBuffer)
  func finish() async throws -> String
}

final class Locked<T>: @unchecked Sendable {
  private var value: T
  private let lock = NSLock()
  init(_ value: T) { self.value = value }
  func with<R>(_ body: (inout T) -> R) -> R {
    lock.lock()
    defer { lock.unlock() }
    return body(&value)
  }
}

/// Parakeet: buffer 16 kHz mono PCM here, transcribe in the sidecar on `listen.stop`. The `transcribe`
/// round trip is done by the caller, which owns the sidecar; this class only gathers audio.
final class PcmCollector: Listener {
  let engine = "parakeet"
  private let converter = FormatConverter.mono16k(int16: true)
  private let bytes = Locked<[UInt8]>([])
  private let maxBytes = 16000 * 2 * 60
  var onFinish: (([UInt8]) async throws -> String)?

  func feed(_ buffer: AVAudioPCMBuffer) {
    guard let out = converter.convert(buffer), let data = out.int16ChannelData else { return }
    let count = Int(out.frameLength) * 2
    bytes.with { all in
      guard all.count + count <= maxBytes else { return }
      all.append(contentsOf: UnsafeBufferPointer(start: UnsafeRawPointer(data[0]).assumingMemoryBound(to: UInt8.self), count: count))
    }
  }

  func finish() async throws -> String {
    let collected = bytes.with { $0 }
    guard let onFinish else { throw CommandError(code: "sidecar_unavailable", message: "the speech sidecar is not available") }
    return try await onFinish(collected)
  }
}

/// Fake apple STT: a canned transcript, so tests need no Speech assets. Reports which module would be used.
final class FakeListener: Listener {
  let engine = "apple"
  let module: String
  private let fed = Locked(0)
  private let transcript: String
  var onPartial: ((String) -> Void)?

  init(glossary: [String]) {
    module = glossary.isEmpty ? "speech" : "dictation"
    transcript = ProcessInfo.processInfo.environment["OMNIS_VOICE_FAKE_TRANSCRIPT"] ?? "fake transcript"
  }

  func feed(_ buffer: AVAudioPCMBuffer) {
    let first = fed.with { count -> Bool in
      count += 1
      return count == 1
    }
    if first { onPartial?(String(transcript.split(separator: " ").first ?? "")) }
  }

  func finish() async throws -> String { transcript }
}

/// Apple SpeechAnalyzer. `DictationTranscriber` when a glossary is given (it honours
/// `AnalysisContext.contextualStrings`), else `SpeechTranscriber`. Audio is fed in
/// `bestAvailableAudioFormat`. It is also kept, so that if the streaming input path fails (a forum
/// report says it can) the utterance is analysed whole on `listen.stop`.
final class AppleListener: Listener, @unchecked Sendable {
  let engine = "apple"
  private let locale: Locale
  private let glossary: [String]
  var onPartial: ((String) -> Void)?

  private var converter: FormatConverter?
  private var continuation: AsyncStream<AnalyzerInput>.Continuation?
  private var analyzer: SpeechAnalyzer?
  private var collecting: Task<Void, Never>?
  private let state = Locked(Accumulator())
  private let kept = Locked<[AVAudioPCMBuffer]>([])
  private let maxKeptFrames = 16000 * 60

  struct Accumulator {
    var finalized = ""
    var volatile = ""
    var failed = false
  }

  init(locale: String, glossary: [String]) {
    self.locale = Locale(identifier: locale.isEmpty ? preferredLocale() : locale)
    self.glossary = glossary
  }

  static func installed(_ locale: Locale, dictation: Bool) async -> Bool {
    let have = dictation ? await DictationTranscriber.installedLocales : await SpeechTranscriber.installedLocales
    let wanted = locale.identifier(.bcp47)
    return have.contains { $0.identifier(.bcp47) == wanted }
  }

  /// Creates the module for this session. Each analysis gets its own instance.
  private func makeAnalysis() async throws -> (SpeechAnalyzer, Task<Void, Never>, AVAudioFormat) {
    let accumulator = state
    let partial = onPartial
    if glossary.isEmpty {
      let module = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
      let analyzer = SpeechAnalyzer(modules: [module])
      let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module])
      let task = Task {
        do {
          for try await result in module.results {
            AppleListener.record(String(result.text.characters), final: result.isFinal, into: accumulator, partial: partial)
          }
        } catch { accumulator.with { $0.failed = true } }
      }
      guard let format else { throw CommandError(code: "stt_unavailable", message: "no compatible audio format") }
      return (analyzer, task, format)
    }
    let module = DictationTranscriber(locale: locale, contentHints: [], transcriptionOptions: [.punctuation], reportingOptions: [.volatileResults], attributeOptions: [])
    let analyzer = SpeechAnalyzer(modules: [module])
    let context = AnalysisContext()
    context.contextualStrings[.general] = glossary
    try await analyzer.setContext(context)
    let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module])
    let task = Task {
      do {
        for try await result in module.results {
          AppleListener.record(String(result.text.characters), final: result.isFinal, into: accumulator, partial: partial)
        }
      } catch { accumulator.with { $0.failed = true } }
    }
    guard let format else { throw CommandError(code: "stt_unavailable", message: "no compatible audio format") }
    return (analyzer, task, format)
  }

  private static func record(_ text: String, final: Bool, into state: Locked<Accumulator>, partial: ((String) -> Void)?) {
    let shown = state.with { acc -> String in
      if final {
        acc.finalized += (acc.finalized.isEmpty || text.hasPrefix(" ") ? "" : " ") + text
        acc.volatile = ""
        return acc.finalized
      }
      acc.volatile = text
      return acc.finalized + (acc.finalized.isEmpty || text.hasPrefix(" ") ? "" : " ") + text
    }
    partial?(shown)
  }

  func begin() async throws {
    let (analyzer, task, format) = try await makeAnalysis()
    self.analyzer = analyzer
    collecting = task
    converter = FormatConverter(target: format)
    let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
    self.continuation = continuation
    do {
      try await analyzer.start(inputSequence: stream)
    } catch {
      // Streaming failed to start: keep the audio and analyse it on stop.
      state.with { $0.failed = true }
      self.continuation = nil
    }
  }

  func feed(_ buffer: AVAudioPCMBuffer) {
    guard let converter, let converted = converter.convert(buffer) else { return }
    kept.with { all in
      let frames = all.reduce(0) { $0 + Int($1.frameLength) }
      if frames < maxKeptFrames { all.append(converted) }
    }
    continuation?.yield(AnalyzerInput(buffer: converted))
  }

  func finish() async throws -> String {
    continuation?.finish()
    if let analyzer, !state.with({ $0.failed }) {
      do {
        try await analyzer.finalizeAndFinishThroughEndOfInput()
        await collecting?.value
      } catch { state.with { $0.failed = true } }
    }
    if state.with({ $0.failed }) { try await analyzeBuffered() }
    let text = state.with { $0.finalized + ($0.volatile.isEmpty ? "" : ($0.finalized.isEmpty ? "" : " ") + $0.volatile) }
    return text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// The fallback: one fresh analyzer over the whole buffered utterance.
  private func analyzeBuffered() async throws {
    collecting?.cancel()
    state.with { $0 = Accumulator() }
    let (analyzer, task, _) = try await makeAnalysis()
    let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
    for buffer in kept.with({ $0 }) { continuation.yield(AnalyzerInput(buffer: buffer)) }
    continuation.finish()
    _ = try await analyzer.analyzeSequence(stream)
    try await analyzer.finalizeAndFinishThroughEndOfInput()
    await task.value
  }

  /// One-shot file analysis for the bench (`--transcribe`).
  func transcribe(file: AVAudioFile) async throws -> String {
    let (analyzer, task, _) = try await makeAnalysis()
    _ = try await analyzer.analyzeSequence(from: file)
    try await analyzer.finalizeAndFinishThroughEndOfInput()
    await task.value
    let text = state.with { $0.finalized + ($0.volatile.isEmpty ? "" : " " + $0.volatile) }
    return text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  func cancel() async {
    continuation?.finish()
    collecting?.cancel()
    await analyzer?.cancelAndFinishNow()
  }
}

// MARK: - assets

/// Installs the locale assets for both transcribers. Only called for `models.install`.
func installAppleAssets(locale: Locale, progress: @escaping (Double) -> Void) async throws {
  for dictation in [false, true] {
    let request: AssetInstallationRequest?
    if dictation {
      request = try await AssetInventory.assetInstallationRequest(supporting: [DictationTranscriber(locale: locale, preset: .shortDictation)])
    } else {
      request = try await AssetInventory.assetInstallationRequest(supporting: [SpeechTranscriber(locale: locale, preset: .transcription)])
    }
    if let request { try await request.downloadAndInstall() }
    progress(dictation ? 1.0 : 0.5)
  }
}
