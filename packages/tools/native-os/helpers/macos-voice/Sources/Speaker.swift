import Foundation

/// Per-segment routing and the ordered queue (requirements 1 and 4).
///
/// A segment walks its engine chain. Each sidecar attempt has to deliver its first audio within
/// `ttfaBudgetMs`; if the sidecar is not ready, the model is missing, the attempt errors, or the budget
/// passes, the attempt is cancelled and the next engine is tried. That decision is made before any audio
/// of the segment is queued. After the first audio, the segment stays on its engine.
final class Speaker {
  private final class Job {
    let id: String?
    let request: SpeakRequest
    var nextIndex = 0
    var outstanding = 0
    var synthDone = false
    var started = false
    var finished = false
    init(id: String?, request: SpeakRequest) {
      self.id = id
      self.request = request
    }
  }

  private final class Run {
    let job: Job
    let index: Int
    let chain: [String]
    var attempt = 0
    var attemptStart = 0.0
    var committed = false
    var finished = false
    var lastReason: String?
    var segmentId = ""
    var timer: DispatchWorkItem?
    init(job: Job, index: Int, chain: [String]) {
      self.job = job
      self.index = index
      self.chain = chain
    }
  }

  private let sink: AudioSink
  private let native: NativeSynth
  private let sidecar: SidecarClient
  private let ttfaBudgetMs: Int
  private var jobs: [Job] = []
  private var current: Run?
  private var runs: [String: Run] = [:]
  private var counter = 0
  private var epoch = 0

  init(sink: AudioSink, native: NativeSynth, sidecar: SidecarClient, ttfaBudgetMs: Int) {
    self.sink = sink
    self.native = native
    self.sidecar = sidecar
    self.ttfaBudgetMs = ttfaBudgetMs
  }

  var isSpeaking: Bool { !jobs.isEmpty }

  func speak(id: String?, _ request: SpeakRequest) {
    sink.volume = request.volume
    let job = Job(id: id, request: request)
    jobs.append(job)
    if current == nil { startNext() }
  }

  /// Flushes playback and cancels pending synthesis. Interrupted jobs report `speak.done`.
  func stop() {
    epoch += 1
    native.cancelAll()
    for run in runs.values {
      run.timer?.cancel()
      if run.segmentId.hasPrefix("seg") { sidecar.send(["cmd": "cancel", "segment_id": run.segmentId]) }
    }
    runs.removeAll()
    current = nil
    sink.flush()
    let interrupted = jobs
    jobs.removeAll()
    for job in interrupted where !job.finished {
      job.finished = true
      Output.shared.event("speak.done", id: job.id, ["interrupted": true])
    }
  }

  /// The sidecar went away: attempts in flight that have not committed fall back.
  func sidecarCrashed() {
    for run in Array(runs.values) where !run.committed && !run.finished {
      fallback(run, reason: "sidecar_crashed")
    }
    for run in Array(runs.values) where run.committed && !run.finished {
      // No mid-segment switch: the rest of this segment is simply lost.
      Output.shared.error(id: run.job.id, code: "sidecar_crashed", message: "the sidecar stopped during a segment")
      finishSynth(run)
    }
  }

  func handleSidecar(_ event: JObj) {
    guard let segmentId = event["segment_id"] as? String, let run = runs[segmentId], !run.finished else { return }
    switch event["event"] as? String {
    case "pcm":
      guard let rate = event["rate"] as? Double ?? (event["rate"] as? Int).map(Double.init),
        let data = event["data"] as? String, let bytes = Data(base64Encoded: data)
      else { return }
      if !run.committed { commit(run, engine: run.chain[run.attempt]) }
      if !bytes.isEmpty {
        queue(PCMBlock.fromInt16LE([UInt8](bytes), rate: rate), run: run, engine: run.chain[run.attempt])
      }
      if event["final"] as? Bool == true { finishSynth(run) }
    case "error":
      let code = event["code"] as? String ?? "engine_failed"
      if run.committed {
        Output.shared.error(id: run.job.id, code: code, message: "the engine failed during a segment")
        finishSynth(run)
      } else {
        fallback(run, reason: code)
      }
    default:
      break
    }
  }

  // MARK: - queue and chain

  private func startNext() {
    guard current == nil, let job = jobs.first(where: { $0.nextIndex < $0.request.segments.count }) else { return }
    let segment = job.request.segments[job.nextIndex]
    let run = Run(job: job, index: job.nextIndex, chain: engineChain(neutral: segment.neutral, strategy: job.request.persona.strategy))
    job.nextIndex += 1
    current = run
    if !job.started {
      job.started = true
      Output.shared.event("speak.started", id: job.id)
    }
    attempt(run)
  }

  private func attempt(_ run: Run) {
    run.attemptStart = nowMs()
    let engine = run.chain[run.attempt]
    let segment = run.job.request.segments[run.index]
    if engine == "native" {
      startNative(run, text: segment.text)
      return
    }
    guard sidecar.state == .ready else {
      let reason: String
      switch sidecar.state {
      case .absent: reason = "sidecar_absent"
      case .failed: reason = "sidecar_failed"
      default: reason = "sidecar_not_ready"
      }
      fallback(run, reason: reason)
      return
    }
    let persona = run.job.request.persona
    if engine == "designed", (persona.refVoice ?? "").isEmpty {
      fallback(run, reason: "ref_voice_missing")
      return
    }
    counter += 1
    run.segmentId = "seg\(counter)"
    runs[run.segmentId] = run
    var command: JObj = [
      "cmd": "synth", "segment_id": run.segmentId, "text": segment.text, "strategy": engine, "speed": persona.speed,
    ]
    if let ref = persona.refVoice { command["ref_voice"] = ref }
    if let instruct = persona.instruct { command["instruct"] = instruct }
    if let voice = persona.kokoroVoice { command["kokoro_voice"] = voice }
    sidecar.send(command)
    let timer = DispatchWorkItem { [weak self, weak run] in
      guard let self, let run, !run.committed, !run.finished else { return }
      self.sidecar.send(["cmd": "cancel", "segment_id": run.segmentId])
      self.fallback(run, reason: "ttfa_exceeded")
    }
    run.timer = timer
    core.asyncAfter(deadline: .now() + .milliseconds(ttfaBudgetMs), execute: timer)
  }

  private func fallback(_ run: Run, reason: String) {
    run.timer?.cancel()
    runs[run.segmentId] = nil
    run.segmentId = ""
    run.lastReason = reason
    run.attempt += 1
    if run.attempt >= run.chain.count { run.attempt = run.chain.count - 1 }  // native is always last; it cannot fall back
    attempt(run)
  }

  private func startNative(_ run: Run, text: String) {
    counter += 1
    run.segmentId = "nat\(counter)"
    runs[run.segmentId] = run
    let mine = epoch
    let persona = run.job.request.persona
    native.speak(
      text: text, voice: run.job.request.nativeVoice, speed: run.job.request.segments[run.index].neutral ? 1.0 : persona.speed,
      onBlock: { [weak self, weak run] block in
        guard let self, let run, self.epoch == mine, !run.finished else { return }
        if !run.committed { self.commit(run, engine: "native") }
        self.queue(block, run: run, engine: "native")
      },
      onDone: { [weak self, weak run] in
        guard let self, let run, self.epoch == mine, !run.finished else { return }
        if !run.committed { self.commit(run, engine: "native") }
        self.finishSynth(run)
      })
  }

  private func commit(_ run: Run, engine: String) {
    run.committed = true
    run.timer?.cancel()
    var fields: JObj = ["index": run.index, "engine": engine, "ttfa_ms": Int((nowMs() - run.attemptStart).rounded())]
    if let reason = run.lastReason { fields["fallback_reason"] = reason }
    Output.shared.event("speak.segment", id: run.job.id, fields)
  }

  private func queue(_ block: PCMBlock, run: Run, engine: String) {
    let job = run.job
    job.outstanding += 1
    sink.enqueue(block, tag: "\(run.index):\(engine)") { [weak self] in
      job.outstanding -= 1
      self?.maybeFinish(job)
    }
  }

  private func finishSynth(_ run: Run) {
    guard !run.finished else { return }
    run.finished = true
    run.timer?.cancel()
    runs[run.segmentId] = nil
    let job = run.job
    if job.nextIndex >= job.request.segments.count { job.synthDone = true }
    current = nil
    maybeFinish(job)
    startNext()
  }

  private func maybeFinish(_ job: Job) {
    guard job.synthDone, job.outstanding == 0, !job.finished else { return }
    job.finished = true
    Output.shared.event("speak.done", id: job.id)
    jobs.removeAll { $0 === job }
    if current == nil { startNext() }
  }
}
