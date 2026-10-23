import AVFAudio
import Foundation

/// All state lives on `core`. Callbacks from audio, speech and process threads hop onto it before they
/// touch anything, so no lock is needed outside `Output`.
let core = DispatchQueue(label: "omnis.voice.core")

func nowMs() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000 }

/// stdout, one JSON line per message. Safe from any thread.
final class Output {
  static let shared = Output()
  private let lock = NSLock()
  func emit(_ object: JObj) {
    let line = encodeLine(object) + "\n"
    lock.lock()
    defer { lock.unlock() }
    FileHandle.standardOutput.write(Data(line.utf8))
  }
  func event(_ name: String, id: String?, _ fields: JObj = [:]) {
    var object = fields
    object["event"] = name
    if let id { object["id"] = id }
    emit(object)
  }
  /// A failed direct reply to a command: `{"id", "ok": false, "code", "message"}`, no `event` key.
  func fail(id: String?, code: String, message: String) {
    var object: JObj = ["ok": false, "code": code, "message": message]
    if let id { object["id"] = id }
    emit(object)
  }
  /// An asynchronous failure, after the command was already acknowledged (or with no command).
  func error(id: String?, code: String, message: String) {
    event("error", id: id, ["code": code, "message": message])
  }
}

/// Every sink plays one mono float stream at this rate. Native TTS (about 22 kHz) and sidecar audio
/// (24 kHz) are resampled once on the way in, so the queue holds a single format.
let sinkRate: Double = 24000

struct PCMBlock {
  var samples: [Float]
  var rate: Double

  var seconds: Double { rate > 0 ? Double(samples.count) / rate : 0 }

  /// Linear resampling: adequate for speech and dependency-free.
  func resampled(to target: Double) -> PCMBlock {
    guard rate != target, !samples.isEmpty, rate > 0 else { return PCMBlock(samples: samples, rate: target) }
    let outCount = max(1, Int((Double(samples.count) * target / rate).rounded()))
    var out = [Float](repeating: 0, count: outCount)
    let step = rate / target
    for i in 0..<outCount {
      let position = Double(i) * step
      let index = Int(position)
      let fraction = Float(position - Double(index))
      let a = samples[min(index, samples.count - 1)]
      let b = samples[min(index + 1, samples.count - 1)]
      out[i] = a + (b - a) * fraction
    }
    return PCMBlock(samples: out, rate: target)
  }

  static func fromInt16LE(_ bytes: [UInt8], rate: Double) -> PCMBlock {
    var samples = [Float](repeating: 0, count: bytes.count / 2)
    for i in 0..<samples.count {
      let value = Int16(bitPattern: UInt16(bytes[2 * i]) | (UInt16(bytes[2 * i + 1]) << 8))
      samples[i] = Float(value) / 32768
    }
    return PCMBlock(samples: samples, rate: rate)
  }

  /// Channel 0 of a buffer in any common PCM layout. An empty buffer is the end marker of `AVSpeechSynthesizer.write`.
  static func from(buffer: AVAudioPCMBuffer) -> PCMBlock {
    let count = Int(buffer.frameLength)
    var samples = [Float](repeating: 0, count: count)
    if count > 0 {
      if let data = buffer.floatChannelData {
        for i in 0..<count { samples[i] = data[0][i] }
      } else if let data = buffer.int16ChannelData {
        for i in 0..<count { samples[i] = Float(data[0][i]) / 32768 }
      } else if let data = buffer.int32ChannelData {
        for i in 0..<count { samples[i] = Float(data[0][i]) / 2_147_483_648 }
      }
    }
    return PCMBlock(samples: samples, rate: buffer.format.sampleRate)
  }
}

/// The one ordered playback queue. Methods are called on `core`; `onPlayed` and `onIdle` run on `core`.
protocol AudioSink: AnyObject {
  var volume: Float { get set }
  var pending: Int { get }
  var onIdle: (() -> Void)? { get set }
  func enqueue(_ block: PCMBlock, tag: String, onPlayed: @escaping () -> Void)
  /// Drops everything queued and playing, immediately.
  func flush()
}

/// The fake sink: no device. A block "plays" for its real duration, in order, then reports itself, so
/// ordering and `stop` timing are observable without speakers. `OMNIS_VOICE_FAKE` selects it.
final class NullSink: AudioSink {
  var volume: Float = 1
  var onIdle: (() -> Void)?
  private(set) var pending = 0
  private var tail: Double = 0
  private var items: [DispatchWorkItem] = []
  private let report: Bool

  init(report: Bool) { self.report = report }

  func enqueue(_ block: PCMBlock, tag: String, onPlayed: @escaping () -> Void) {
    let now = nowMs()
    let start = max(now, tail)
    tail = start + block.seconds * 1000
    pending += 1
    let count = block.samples.count
    var item: DispatchWorkItem!
    item = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.items.removeAll { $0 === item }
      self.pending -= 1
      if self.report { Output.shared.event("fake.audio", id: nil, ["tag": tag, "samples": count]) }
      onPlayed()
      if self.pending == 0 { self.onIdle?() }
    }
    items.append(item)
    core.asyncAfter(deadline: .now() + .milliseconds(max(0, Int(tail - now))), execute: item)
  }

  func flush() {
    for item in items { item.cancel() }
    items.removeAll()
    pending = 0
    tail = nowMs()
  }
}

/// AVAudioEngine with voice processing on the input node (echo cancellation) and one player node.
/// Mic and speakers share this graph so the processor can subtract our own speech from the mic signal.
final class AudioGraph {
  let engine = AVAudioEngine()
  let player = AVAudioPlayerNode()
  private(set) var voiceProcessing = false
  private var started = false
  private var observer: NSObjectProtocol?
  /// Echo cancellation is opt-in (`OMNIS_VOICE_ECHO_CANCEL=1`). It builds an aggregate of the microphone and the
  /// speakers; on some Macs that fails (-10875) or reconfigures the devices and stops the engine, and dictation never
  /// plays audio while listening, so it gains nothing there.
  private let wantsEchoCancel = ProcessInfo.processInfo.environment["OMNIS_VOICE_ECHO_CANCEL"] == "1"

  /// Returns a note when echo cancellation was asked for but could not be used (audio still works without it).
  func start() throws -> String? {
    if started { return nil }
    var note: String?
    if wantsEchoCancel {
      do {
        try engine.inputNode.setVoiceProcessingEnabled(true)
        voiceProcessing = true
      } catch {
        note = "voice_processing_unavailable"
      }
    }
    // A device change (headphones, a display's speakers) stops the engine; start it again so a held press keeps
    // listening and the next press does not find it stopped.
    if observer == nil {
      observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { [weak self] _ in
        guard let self, self.started else { return }
        self.engine.prepare()
        try? self.engine.start()
      }
    }
    // The input node is created on first access. Touched after the engine started, it changes the graph and the
    // engine stops itself a few milliseconds later, so the microphone is put in the graph before the first start.
    _ = engine.inputNode
    let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sinkRate, channels: 1, interleaved: false)!
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: format)
    engine.prepare()
    do {
      try engine.start()
    } catch {
      guard voiceProcessing else { throw error }
      // Echo cancellation needs the microphone and the speakers in matching formats; with, for example, a
      // Bluetooth headset or a display's speakers it fails to initialize (-10875) and the engine never starts.
      // Listening and speaking both work without it, so it is turned off rather than losing the microphone.
      engine.stop()
      try? engine.inputNode.setVoiceProcessingEnabled(false)
      voiceProcessing = false
      note = "voice_processing_unavailable"
      engine.prepare()
      try engine.start()
    }
    started = true
    return note
  }

  func stop() {
    player.stop()
    engine.stop()
    started = false
  }
}

final class EngineSink: AudioSink {
  private let graph: AudioGraph
  private let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sinkRate, channels: 1, interleaved: false)!
  private var generation = 0
  private(set) var pending = 0
  var onIdle: (() -> Void)?
  var volume: Float = 1 { didSet { graph.player.volume = volume } }

  init(graph: AudioGraph) { self.graph = graph }

  func enqueue(_ block: PCMBlock, tag: String, onPlayed: @escaping () -> Void) {
    let samples = block.rate == sinkRate ? block.samples : block.resampled(to: sinkRate).samples
    guard !samples.isEmpty,
      let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count))
    else {
      onPlayed()
      return
    }
    buffer.frameLength = AVAudioFrameCount(samples.count)
    samples.withUnsafeBufferPointer { buffer.floatChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
    pending += 1
    let mine = generation
    if !graph.player.isPlaying { graph.player.play() }
    graph.player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      core.async {
        guard let self, self.generation == mine else { return }
        self.pending -= 1
        onPlayed()
        if self.pending == 0 { self.onIdle?() }
      }
    }
  }

  func flush() {
    generation += 1
    pending = 0
    graph.player.stop()  // discards everything scheduled; late completion callbacks see a new generation
  }
}
