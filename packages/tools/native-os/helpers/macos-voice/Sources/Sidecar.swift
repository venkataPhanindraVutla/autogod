import Foundation

/// The helper's side of appendix B. The helper spawns and owns the sidecar; the sidecar never touches
/// a device. One restart after a crash, then `failed`.
final class SidecarClient {
  enum State: String { case absent, starting, ready, failed }

  /// How to start it: `OMNIS_SPEECH_SIDECAR` is a project directory run as `uv run --project <dir> omnis-speech`.
  /// In fake mode `OMNIS_VOICE_FAKE_SIDECAR` is an executable script that is run directly instead.
  struct Launch {
    var executable: String
    var arguments: [String]
  }

  private(set) var state: State = .absent
  var models: [String: String] = [:]
  /// Called on `core` for every event line from the sidecar (except the status reply, which is consumed).
  var onEvent: ((JObj) -> Void)?
  var onFailed: (() -> Void)?
  private let launch: Launch?
  private var process: Process?
  private var input: FileHandle?
  private var restarts = 0
  private var sequence = 0
  private var buffer = Data()
  private var closing = false

  init(launch: Launch?) {
    self.launch = launch
    if launch != nil { state = .starting }
  }

  static func fromEnvironment(fake: Bool) -> SidecarClient {
    let env = ProcessInfo.processInfo.environment
    if fake {
      guard let script = env["OMNIS_VOICE_FAKE_SIDECAR"], !script.isEmpty else { return SidecarClient(launch: nil) }
      return SidecarClient(launch: Launch(executable: script, arguments: []))
    }
    guard let project = env["OMNIS_SPEECH_SIDECAR"], !project.isEmpty else { return SidecarClient(launch: nil) }
    let uv = env["OMNIS_UV"] ?? (FileManager.default.isExecutableFile(atPath: NSHomeDirectory() + "/.local/bin/uv") ? NSHomeDirectory() + "/.local/bin/uv" : "/usr/bin/env")
    let args = uv == "/usr/bin/env" ? ["uv"] : []
    return SidecarClient(launch: Launch(executable: uv, arguments: args + ["run", "--project", project, "omnis-speech"]))
  }

  func nextId(_ prefix: String) -> String {
    sequence += 1
    return "\(prefix)\(sequence)"
  }

  func start() {
    guard let launch, process == nil else { return }
    let task = Process()
    task.executableURL = URL(fileURLWithPath: launch.executable)
    task.arguments = launch.arguments
    var env = ProcessInfo.processInfo.environment
    env["PATH"] = (env["PATH"] ?? "/usr/bin:/bin") + ":" + NSHomeDirectory() + "/.local/bin"
    task.environment = env
    let stdin = Pipe()
    let stdout = Pipe()
    task.standardInput = stdin
    task.standardOutput = stdout
    task.standardError = FileHandle.nullDevice
    task.terminationHandler = { [weak self] finished in
      core.async { self?.exited(finished) }
    }
    do {
      try task.run()
    } catch {
      state = .failed
      core.async { self.onFailed?() }
      return
    }
    process = task
    input = stdin.fileHandleForWriting
    state = .starting
    buffer.removeAll()
    let reader = stdout.fileHandleForReading
    let thread = Thread { [weak self] in
      while true {
        let data = reader.availableData
        if data.isEmpty { break }
        core.async { self?.consume(data, from: task) }
      }
    }
    thread.start()
    send(["cmd": "status", "id": nextId("st")])
  }

  private func exited(_ finished: Process) {
    guard process === finished else { return }
    process = nil
    input = nil
    if closing { return }
    if restarts < 1 {
      restarts += 1
      state = .starting
      start()
      // In-flight segments learn about the crash through this event and fall back.
      onEvent?(["event": "sidecar.crashed"])
    } else {
      state = .failed
      onEvent?(["event": "sidecar.crashed"])
      onFailed?()
    }
  }

  private func consume(_ data: Data, from task: Process) {
    guard process === task else { return }
    buffer.append(data)
    while let newline = buffer.firstIndex(of: 0x0A) {
      let line = buffer[buffer.startIndex..<newline]
      buffer.removeSubrange(buffer.startIndex...newline)
      guard let text = String(data: line, encoding: .utf8), let event = parseLine(text) else { continue }
      if event["event"] as? String == "status" {
        state = (event["ready"] as? Bool ?? false) ? .ready : .starting
        if let reported = event["models"] as? [String: String] { models = reported }
      }
      onEvent?(event)
    }
  }

  func send(_ command: JObj) {
    guard let input else { return }
    let line = encodeLine(command) + "\n"
    try? input.write(contentsOf: Data(line.utf8))
  }

  func shutdown() {
    closing = true
    try? input?.close()
    process?.terminate()
  }
}
