import AVFAudio
import Foundation

/// The macOS system voice. `speak` calls back on `core`: `onBlock` for each buffer, `onDone` once.
protocol NativeSynth: AnyObject {
  func speak(text: String, voice: String, speed: Double, onBlock: @escaping (PCMBlock) -> Void, onDone: @escaping () -> Void)
  func cancelAll()
  func voices() -> [JObj]
}

private func qualityName(_ raw: Int) -> String {
  switch raw {
  case 3: return "premium"
  case 2: return "enhanced"
  default: return "default"
  }
}

/// Voice choice: the id when given and installed, else the best installed voice for the locale.
func preferredLocale() -> String {
  if let override = ProcessInfo.processInfo.environment["OMNIS_VOICE_LOCALE"], !override.isEmpty { return override }
  return Locale.current.identifier.replacingOccurrences(of: "_", with: "-")
}

final class SystemSynth: NativeSynth {
  private var synthesizer: AVSpeechSynthesizer?
  private var generation = 0

  func voices() -> [JObj] {
    AVSpeechSynthesisVoice.speechVoices().map {
      ["id": $0.identifier, "name": $0.name, "language": $0.language, "quality": qualityName($0.quality.rawValue)]
    }
  }

  private func pickVoice(_ id: String) -> AVSpeechSynthesisVoice? {
    if !id.isEmpty, let exact = AVSpeechSynthesisVoice(identifier: id) { return exact }
    let locale = preferredLocale()
    let language = String(locale.split(separator: "-").first ?? "en")
    let all = AVSpeechSynthesisVoice.speechVoices()
    let pool = all.filter { $0.language == locale }.isEmpty ? all.filter { $0.language.hasPrefix(language) } : all.filter { $0.language == locale }
    return pool.max { $0.quality.rawValue < $1.quality.rawValue } ?? AVSpeechSynthesisVoice(language: locale)
  }

  func speak(text: String, voice: String, speed: Double, onBlock: @escaping (PCMBlock) -> Void, onDone: @escaping () -> Void) {
    let mine = generation
    DispatchQueue.main.async { [self] in
      if synthesizer == nil { synthesizer = AVSpeechSynthesizer() }
      let utterance = AVSpeechUtterance(string: text)
      utterance.voice = pickVoice(voice)
      let base = AVSpeechUtteranceDefaultSpeechRate
      utterance.rate = min(AVSpeechUtteranceMaximumSpeechRate, max(AVSpeechUtteranceMinimumSpeechRate, base * Float(speed)))
      synthesizer?.write(utterance) { buffer in
        guard let pcm = buffer as? AVAudioPCMBuffer else { return }
        let block = PCMBlock.from(buffer: pcm)
        core.async {
          guard self.generation == mine else { return }
          // A zero-length buffer is how `write` says it is finished.
          if block.samples.isEmpty { onDone() } else { onBlock(block) }
        }
      }
    }
  }

  func cancelAll() {
    generation += 1
    DispatchQueue.main.async { [self] in _ = synthesizer?.stopSpeaking(at: .immediate) }
  }
}

/// Fake native voice: a tone whose length follows the text, in 100 ms blocks, first block after
/// `OMNIS_VOICE_FAKE_NATIVE_MS` (default 5). Faster than real time, like the real one.
final class FakeSynth: NativeSynth {
  private var items: [DispatchWorkItem] = []
  private let firstMs: Int

  init(firstMs: Int) { self.firstMs = firstMs }

  func voices() -> [JObj] {
    [
      ["id": "fake.voice.alpha", "name": "Alpha", "language": "en-US", "quality": "enhanced"],
      ["id": "fake.voice.beta", "name": "Beta", "language": "en-GB", "quality": "default"],
    ]
  }

  func speak(text: String, voice: String, speed: Double, onBlock: @escaping (PCMBlock) -> Void, onDone: @escaping () -> Void) {
    let rate = 22050.0
    let seconds = max(0.2, 0.04 * Double(text.count)) / speed
    let total = Int(seconds * rate)
    let blockSize = Int(rate / 10)
    var blocks: [PCMBlock] = []
    var offset = 0
    while offset < total {
      let n = min(blockSize, total - offset)
      blocks.append(PCMBlock(samples: (0..<n).map { 0.1 * sinf(Float(offset + $0) * 0.05) }, rate: rate))
      offset += n
    }
    var item: DispatchWorkItem!
    item = DispatchWorkItem { [weak self] in
      self?.items.removeAll { $0 === item }
      for block in blocks { onBlock(block) }
      onDone()
    }
    items.append(item)
    core.asyncAfter(deadline: .now() + .milliseconds(firstMs), execute: item)
  }

  func cancelAll() {
    for item in items { item.cancel() }
    items.removeAll()
  }
}
