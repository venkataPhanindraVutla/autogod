import AVFAudio
import Foundation

/// The `--voice` controller: appendix A over stdin and stdout. Everything runs on `core`.
final class VoiceHelper {
  private enum Pending {
    case transcribe(CheckedContinuation<String, Error>)
    case design(commandId: String)
    case install(commandId: String, group: InstallGroup)
  }

  private final class InstallGroup {
    var remaining: Int
    var failed = false
    init(remaining: Int) { self.remaining = remaining }
  }

  private final class ListenState {
    let token: Int
    let id: String?
    let engine: String
    var listener: Listener?
    var ready = false
    var stopRequested = false
    var stopId: String?
    var stoppedAt = 0.0
    var lastSpeech = 0.0
    init(token: Int, id: String?, engine: String) {
      self.token = token
      self.id = id
      self.engine = engine
    }
  }

  private let fake: Bool
  private let env = ProcessInfo.processInfo.environment
  private let graph: AudioGraph?
  private let sink: AudioSink
  private let native: NativeSynth
  private let sidecar: SidecarClient
  private let speaker: Speaker
  private var input: AudioInput
  private var audioStarted = false
  private var listening: ListenState?
  private var listenToken = 0
  private var pending: [String: Pending] = [:]

  init() {
    let env = ProcessInfo.processInfo.environment
    fake = env["OMNIS_VOICE_FAKE"] == "1"
    sidecar = SidecarClient.fromEnvironment(fake: fake)
    if fake {
      graph = nil
      sink = NullSink(report: true)
      native = FakeSynth(firstMs: Int(env["OMNIS_VOICE_FAKE_NATIVE_MS"] ?? "") ?? 5)
      input = FileInput(path: env["OMNIS_VOICE_FAKE_INPUT"] ?? "")
    } else {
      let graph = AudioGraph()
      self.graph = graph
      sink = EngineSink(graph: graph)
      native = SystemSynth()
      // Test seam: the real recognizer on a WAV instead of the microphone, to reproduce the live path offline.
      if let file = env["OMNIS_VOICE_LISTEN_FILE"], !file.isEmpty {
        input = FileInput(path: file)
      } else {
        input = MicInput(graph: graph)
      }
    }
    let budget = fake ? (Int(env["OMNIS_VOICE_TTFA_MS"] ?? "") ?? 450) : 450
    speaker = Speaker(sink: sink, native: native, sidecar: sidecar, ttfaBudgetMs: budget)
    sink.onIdle = nil
    sidecar.onEvent = { [weak self] event in self?.sidecarEvent(event) }
    sidecar.onFailed = {
      Output.shared.error(id: nil, code: "sidecar_failed", message: "the speech sidecar failed twice and will not be restarted")
    }
  }

  func boot() { sidecar.start() }

  func shutdown() {
    speaker.stop()
    input.stop()
    sidecar.shutdown()
  }

  // MARK: - commands

  func handle(line: String) {
    guard let object = parseLine(line) else {
      Output.shared.error(id: nil, code: "bad_json", message: "a command line was not a JSON object")
      return
    }
    guard let id = object["id"] as? String, !id.isEmpty else {
      Output.shared.error(id: nil, code: "bad_request", message: "every command needs a string id")
      return
    }
    do {
      switch try parseCommand(object) {
      case .status: status(id)
      case .listenStart(let engine, let locale, let glossary): listenStart(id, engine: engine, locale: locale, glossary: glossary)
      case .listenStop: listenStop(id)
      case .speak(let request): try speak(id, request)
      case .stop:
        speaker.stop()
        reply(id)
      case .voicesNative: reply(id, ["voices": native.voices()])
      case .personaPrepare(let personaId, let prompt): try prepare(id, personaId: personaId, prompt: prompt)
      case .modelsInstall(let names): modelsInstall(id, names: names)
      }
    } catch let error as CommandError {
      Output.shared.fail(id: id, code: error.code, message: error.message)
    } catch {
      Output.shared.fail(id: id, code: "internal", message: "command failed")
    }
  }

  private func reply(_ id: String, _ fields: JObj = [:]) {
    var object = fields
    object["id"] = id
    object["ok"] = true
    Output.shared.emit(object)
  }

  private func ensureAudio() throws {
    guard let graph, !audioStarted else { return }
    do {
      // A note, not an error: the clients end a listen on an `error` event, and the audio did start.
      if let note = try graph.start() { Output.shared.event("audio.note", id: nil, ["code": note, "message": "echo cancellation is off"]) }
      audioStarted = true
    } catch {
      throw CommandError(code: "audio_unavailable", message: "the audio engine could not start")
    }
  }

  private func appleLocale(_ requested: String) -> Locale { Locale(identifier: requested.isEmpty ? preferredLocale() : requested) }

  private func appleAssetsInstalled(_ locale: Locale, dictation: Bool) async -> Bool {
    if fake { return env["OMNIS_VOICE_FAKE_ASSETS"] != "missing" }
    return await AppleListener.installed(locale, dictation: dictation)
  }

  // MARK: status

  private func status(_ id: String) {
    let locale = appleLocale("")
    Task {
      let installed = await self.appleAssetsInstalled(locale, dictation: false)
      core.async {
        var engines = ["apple"]
        if self.sidecar.state == .starting || self.sidecar.state == .ready { engines.append("parakeet") }
        var models = self.sidecar.models
        models["apple-stt"] = installed ? "installed" : "missing"
        if self.sidecar.state == .ready { self.sidecar.send(["cmd": "status", "id": self.sidecar.nextId("st")]) }
        self.reply(id, ["stt_engines": engines, "sidecar": self.sidecar.state.rawValue, "models": models])
      }
    }
  }

  // MARK: listening

  private func listenStart(_ id: String, engine: String, locale: String, glossary: [String]) {
    // Barge-in: a new listen flushes whatever is being said first.
    speaker.stop()
    endListening(cancel: true)
    listenToken += 1
    let state = ListenState(token: listenToken, id: id, engine: engine)
    listening = state
    Task {
      do {
        let listener = try await self.makeListener(engine: engine, locale: locale, glossary: glossary, id: id)
        core.async {
          guard self.listening === state else {
            if let apple = listener as? AppleListener { Task { await apple.cancel() } }
            // Superseded by a stop or another press while the recognizer loaded. Still answer, or the caller waits forever.
            Output.shared.fail(id: id, code: "listen_cancelled", message: "listening was stopped before it started")
            return
          }
          do {
            try self.ensureAudio()
            state.listener = listener
            try self.input.start { buffer in
              let level = rms(buffer)
              core.async {
                guard self.listening === state, state.listener != nil else { return }
                if level > 0.02, nowMs() - state.lastSpeech > 1000 {
                  state.lastSpeech = nowMs()
                  Output.shared.event("speech.detected", id: id)
                }
              }
              listener.feed(buffer)
            }
            state.ready = true
            var fields: JObj = ["engine": engine]
            if let fakeListener = listener as? FakeListener { fields["module"] = fakeListener.module }
            if listener is AppleListener { fields["module"] = glossary.isEmpty ? "speech" : "dictation" }
            self.reply(id, fields)
            if state.stopRequested { self.finishListening(state) }
          } catch let error as CommandError {
            self.listening = nil
            Output.shared.fail(id: id, code: error.code, message: error.message)
          } catch {
            self.listening = nil
            Output.shared.fail(id: id, code: "listen_failed", message: "listening could not start")
          }
        }
      } catch let error as CommandError {
        core.async {
          if self.listening === state { self.listening = nil }
          Output.shared.fail(id: id, code: error.code, message: error.message)
        }
      } catch {
        core.async {
          if self.listening === state { self.listening = nil }
          Output.shared.fail(id: id, code: "listen_failed", message: "listening could not start")
        }
      }
    }
  }

  private func makeListener(engine: String, locale: String, glossary: [String], id: String) async throws -> Listener {
    if engine == "parakeet" {
      let collector = PcmCollector()
      collector.onFinish = { [weak self] bytes in try await self?.transcribe(bytes, glossary: glossary) ?? "" }
      return collector
    }
    let resolved = appleLocale(locale)
    guard await appleAssetsInstalled(resolved, dictation: !glossary.isEmpty) else {
      throw CommandError(code: "stt_assets_missing", message: "speech assets for this locale are not installed")
    }
    let partial: (String) -> Void = { text in Output.shared.event("listen.partial", id: id, ["text": text]) }
    if fake {
      let listener = FakeListener(glossary: glossary)
      listener.onPartial = partial
      return listener
    }
    let listener = AppleListener(locale: locale, glossary: glossary)
    listener.onPartial = partial
    do { try await listener.begin() } catch let error as CommandError { throw error } catch {
      throw CommandError(code: "stt_unavailable", message: "speech recognition could not start")
    }
    return listener
  }

  private func listenStop(_ id: String) {
    guard let state = listening, !state.stopRequested else {
      Output.shared.fail(id: id, code: "not_listening", message: "no listen session is active")
      return
    }
    state.stopRequested = true
    state.stopId = id
    state.stoppedAt = nowMs()
    reply(id)
    if state.ready { finishListening(state) }
  }

  private func finishListening(_ state: ListenState) {
    input.stop()
    guard let listener = state.listener else { return }
    let started = state.stoppedAt
    let commandId = state.id
    Task {
      do {
        let text = try await listener.finish()
        core.async {
          Output.shared.event("listen.final", id: commandId, ["text": text, "engine": state.engine, "ms": Int((nowMs() - started).rounded())])
        }
      } catch let error as CommandError {
        core.async { Output.shared.error(id: commandId, code: error.code, message: error.message) }
      } catch {
        core.async { Output.shared.error(id: commandId, code: "listen_failed", message: "recognition failed") }
      }
    }
    if listening === state { listening = nil }
  }

  private func endListening(cancel: Bool) {
    guard let state = listening else { return }
    input.stop()
    if let apple = state.listener as? AppleListener { Task { await apple.cancel() } }
    listening = nil
  }

  private func transcribe(_ bytes: [UInt8], glossary: [String]) async throws -> String {
    try await withCheckedThrowingContinuation { continuation in
      core.async {
        guard self.sidecar.state == .ready else {
          continuation.resume(throwing: CommandError(code: "sidecar_unavailable", message: "the speech sidecar is not ready"))
          return
        }
        let requestId = self.sidecar.nextId("t")
        self.pending[requestId] = .transcribe(continuation)
        self.sidecar.send([
          "cmd": "transcribe", "id": requestId, "rate": 16000, "glossary": glossary,
          "pcm": Data(bytes).base64EncodedString(),
        ])
        core.asyncAfter(deadline: .now() + 30) {
          if case .transcribe(let waiting)? = self.pending.removeValue(forKey: requestId) {
            waiting.resume(throwing: CommandError(code: "stt_timeout", message: "the sidecar did not answer in time"))
          }
        }
      }
    }
  }

  // MARK: speaking

  private func speak(_ id: String, _ request: SpeakRequest) throws {
    try ensureAudio()
    speaker.speak(id: id, request)
    reply(id)
  }

  // MARK: persona.prepare and models.install

  private func prepare(_ id: String, personaId: String, prompt: String) throws {
    guard sidecar.state == .ready else {
      throw CommandError(code: sidecar.state == .absent ? "sidecar_absent" : "sidecar_unavailable", message: "the speech sidecar is not ready")
    }
    let requestId = sidecar.nextId("d")
    pending[requestId] = .design(commandId: id)
    sidecar.send(["cmd": "design", "id": requestId, "persona_id": personaId, "prompt": prompt])
    reply(id)
    Output.shared.event("prepare.progress", id: id, ["stage": "designing"])
  }

  private func modelsInstall(_ id: String, names: [String]) {
    let local = names.filter { $0 == "apple-stt" || $0.hasPrefix("apple-stt:") }
    let remote = names.filter { !local.contains($0) }
    if !remote.isEmpty && sidecar.state != .ready {
      Output.shared.fail(id: id, code: sidecar.state == .absent ? "sidecar_absent" : "sidecar_unavailable", message: "the speech sidecar is not ready")
      return
    }
    reply(id)
    let group = InstallGroup(remaining: (local.isEmpty ? 0 : 1) + (remote.isEmpty ? 0 : 1))
    if !remote.isEmpty {
      let requestId = sidecar.nextId("i")
      pending[requestId] = .install(commandId: id, group: group)
      sidecar.send(["cmd": "install", "id": requestId, "names": remote])
    }
    if !local.isEmpty {
      let requested = local.first.flatMap { $0.contains(":") ? String($0.split(separator: ":", maxSplits: 1)[1]) : nil } ?? ""
      let locale = appleLocale(requested)
      Task {
        do {
          if self.fake {
            core.async { Output.shared.event("models.progress", id: id, ["name": "apple-stt", "fraction": 1.0]) }
          } else {
            try await installAppleAssets(locale: locale) { fraction in
              core.async { Output.shared.event("models.progress", id: id, ["name": "apple-stt", "fraction": fraction]) }
            }
          }
          core.async { self.installPartDone(id, group, ok: true) }
        } catch {
          core.async {
            Output.shared.error(id: id, code: "install_failed", message: "speech assets could not be installed")
            self.installPartDone(id, group, ok: false)
          }
        }
      }
    }
  }

  private func installPartDone(_ id: String, _ group: InstallGroup, ok: Bool) {
    if !ok { group.failed = true }
    group.remaining -= 1
    if group.remaining == 0 && !group.failed { Output.shared.event("models.done", id: id, ["models": sidecar.models]) }
  }

  // MARK: sidecar events

  private func sidecarEvent(_ event: JObj) {
    let name = event["event"] as? String ?? ""
    if name == "sidecar.crashed" {
      speaker.sidecarCrashed()
      for (key, value) in pending {
        pending[key] = nil
        switch value {
        case .transcribe(let continuation): continuation.resume(throwing: CommandError(code: "sidecar_crashed", message: "the sidecar stopped"))
        case .design(let commandId): Output.shared.error(id: commandId, code: "sidecar_crashed", message: "the sidecar stopped")
        case .install(let commandId, let group):
          Output.shared.error(id: commandId, code: "sidecar_crashed", message: "the sidecar stopped")
          installPartDone(commandId, group, ok: false)
        }
      }
      return
    }
    if event["segment_id"] != nil {
      speaker.handleSidecar(event)
      return
    }
    guard let requestId = event["id"] as? String, let entry = pending[requestId] else { return }
    let code = event["code"] as? String ?? "engine_failed"
    switch (name, entry) {
    case ("transcript", .transcribe(let continuation)):
      pending[requestId] = nil
      continuation.resume(returning: event["text"] as? String ?? "")
    case ("error", .transcribe(let continuation)):
      pending[requestId] = nil
      continuation.resume(throwing: CommandError(code: code, message: "the sidecar could not transcribe"))
    case ("designed", .design(let commandId)):
      pending[requestId] = nil
      // The shell accepts only an absolute .wav path with no "..".
      let path = event["path"] as? String ?? ""
      if path.hasPrefix("/") && path.hasSuffix(".wav") && !path.contains("..") {
        Output.shared.event("prepare.done", id: commandId, ["ref_voice": path])
      } else {
        Output.shared.error(id: commandId, code: "bad_ref_voice", message: "the sidecar returned an unusable clip path")
      }
    case ("error", .design(let commandId)):
      pending[requestId] = nil
      Output.shared.error(id: commandId, code: code, message: event["message"] as? String ?? "design failed")
    case ("install.progress", .install(let commandId, _)):
      Output.shared.event("models.progress", id: commandId, ["name": event["name"] as? String ?? "", "fraction": event["fraction"] as? Double ?? 0])
    case ("install.done", .install(let commandId, let group)):
      pending[requestId] = nil
      if let models = event["models"] as? [String: String] { sidecar.models = models }
      installPartDone(commandId, group, ok: true)
    case ("error", .install(let commandId, let group)):
      pending[requestId] = nil
      Output.shared.error(id: commandId, code: code, message: event["message"] as? String ?? "install failed")
      installPartDone(commandId, group, ok: false)
    default:
      break
    }
  }
}
