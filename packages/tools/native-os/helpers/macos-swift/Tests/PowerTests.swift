import Darwin

@main
enum PowerTests {
  static func main() {
    installPowerStub()
    var failed = 0
    failed += check("live shutdown records helper argv", liveShutdownArgv)
    failed += check("live metrics drop sampler text", liveMetricsDropSampler)
    failed += check("metrics drop raw sampler output", metricsDropRaw)
    failed += check("hibernate is unsupported", hibernateUnsupported)
    failed += check("timed transition names the scheduler", timedScheduler)
    exit(Int32(failed == 0 ? 0 : 1))
  }
}

private var recorded: [[String]] = []

private func installPowerStub() {
  runPowerCommand = { argv in
    recorded.append(argv)
    let key = argv.joined(separator: "\u{1f}")
    if let canned = scripted[key] { return canned }
    return PowerCommandResult(status: 0, stdout: "")
  }
}

private var scripted: [String: PowerCommandResult] = [:]

private func script(_ argv: [String], _ stdout: String, status: Int32 = 0) {
  scripted[argv.joined(separator: "\u{1f}")] = PowerCommandResult(status: status, stdout: stdout)
}

private func check(_ name: String, _ body: () -> String?) -> Int {
  if let problem = body() {
    fputs("FAIL \(name): \(problem)\n", stderr)
    return 1
  }
  fputs("PASS \(name)\n", stdout)
  return 0
}

private func sampleFixture() -> JSON {
  .object([
    ("profile", .string("balanced")),
    ("privileged", .bool(false)),
    ("percent", .number("72")),
    ("source", .string("battery")),
    ("charging", .bool(false)),
    ("minutes_remaining", .number("140")),
    ("health", .string("normal")),
    ("cycles", .number("210")),
    ("consumers", .array([
      .object([("name", .string("sk-shouldnotleak")), ("watts", .number("4"))]),
    ])),
    ("cpu_percent", .number("22")),
    ("per_core", .array([.number("10"), .number("30"), .number("20")])),
    ("used_bytes", .number("8000")),
    ("cached_bytes", .number("1000")),
    ("free_bytes", .number("4000")),
    ("read_bytes_per_sec", .number("100")),
    ("write_bytes_per_sec", .number("50")),
    ("gpu_percent", .number("3")),
    ("anomalies", .array([
      .object([
        ("name", .string("sk-shouldnotleak /tmp/NOT_A_SUMMARY_NAME")),
        ("cpu_percent", .number("90")),
        ("memory_bytes", .number("10")),
      ]),
    ])),
    ("raw", .string("RAW_VM_STAT_MARKER")),
  ])
}

private func liveShutdownArgv() -> String? {
  recorded = []
  let preview = powerDispatch(
    method: "power.transition",
    params: [("action", .string("shutdown")), ("confirmed", .bool(true))],
    dryRun: true,
    source: .live
  )
  if preview.field("ok") != .bool(true) { return "dry run failed" }
  if !recorded.isEmpty { return "dry run called the helper" }
  let denied = powerDispatch(
    method: "power.transition",
    params: [("action", .string("shutdown"))],
    dryRun: false,
    source: .live
  )
  if denied.field("error")?.field("code") != .string("E_DENIED") { return "unconfirmed was not denied" }
  if !recorded.isEmpty { return "unconfirmed called the helper" }
  let later = powerDispatch(
    method: "power.transition",
    params: [
      ("action", .string("restart")),
      ("confirmed", .bool(true)),
      ("when", .object([("kind", .string("delay")), ("seconds", .number("60"))])),
    ],
    dryRun: false,
    source: .live
  )
  if later.field("after")?.field("mechanism") != .string("harness_scheduler") { return "timed live call left the scheduler" }
  if !recorded.isEmpty { return "timed call invoked a utility" }
  let hibernate = powerDispatch(
    method: "power.transition",
    params: [("action", .string("hibernate")), ("confirmed", .bool(true))],
    dryRun: false,
    source: .live
  )
  if hibernate.field("error")?.field("code") != .string("E_UNSUPPORTED") { return "hibernate was accepted" }
  if !recorded.isEmpty { return "hibernate called the helper" }
  let profile = powerDispatch(
    method: "power.profile",
    params: [("profile", .string("high_performance"))],
    dryRun: false,
    source: .live
  )
  if profile.field("error")?.field("code") != .string("E_UNSUPPORTED") { return "high performance was accepted" }
  if !recorded.isEmpty { return "high performance called the helper" }
  let result = powerDispatch(
    method: "power.transition",
    params: [("action", .string("shutdown")), ("confirmed", .bool(true))],
    dryRun: false,
    source: .live
  )
  if result.field("ok") != .bool(true) { return "confirmed shutdown failed" }
  if result.field("after")?.field("applied") != .bool(true) { return "confirmed shutdown was not applied" }
  if recorded != [["/sbin/shutdown", "-h", "now"]] { return "argv was \(recorded)" }
  let encoded = encodeJSON(result)
  if encoded.contains("shutdown -") || encoded.contains("RAW_VM_STAT_MARKER") { return "live result leaked a command" }
  return nil
}

private func liveMetricsDropSampler() -> String? {
  recorded = []
  script(["/usr/bin/vm_stat"], "page size of 16384 bytes\nPages free: 10.\nPages active: 20.\nPages inactive: 30.\nPages wired down: 40.\nRAW_VM_STAT_MARKER\n")
  script(["/bin/ps", "-axc", "-o", "pcpu=,rss=,comm="], "  4.0  8 RAW_VM_STAT_MARKER\n")
  script(["/usr/sbin/sysctl", "-n", "hw.ncpu"], "8\n")
  script(["/usr/sbin/iostat", "-d", "-c", "1"], "KB/t tps MB/s\n1.0 1 2.00\n")
  script(["/usr/bin/pmset", "-g", "batt"], "Now drawing from 'Battery Power'\n -InternalBattery-0\t21%; discharging; 0:36 remaining\nRAW_VM_STAT_MARKER\n")
  script(["/usr/sbin/ioreg", "-rn", "AppleSmartBattery"], "\"CycleCount\" = 12\n\"MaxCapacity\" = 90\n\"DesignCapacity\" = 100\n")
  let resources = powerDispatch(method: "power.resources", params: [], dryRun: false, source: .live)
  if resources.field("ok") != .bool(true) { return "live resources failed" }
  let battery = powerDispatch(method: "power.battery", params: [], dryRun: false, source: .live)
  if battery.field("ok") != .bool(true) { return "live battery failed" }
  if battery.field("after")?.field("percent") != .number("21") { return "battery percent missing" }
  let encoded = encodeJSON(resources) + encodeJSON(battery)
  if encoded.contains("RAW_VM_STAT_MARKER") { return "sampler text leaked" }
  if encoded.contains("sk-") { return "secret name leaked" }
  return nil
}

private func metricsDropRaw() -> String? {
  let result = powerDispatch(method: "power.resources", params: [], dryRun: false, source: .fixture(sampleFixture()))
  guard result.field("ok") == .bool(true) else { return "resources were not ok" }
  guard result.field("after")?.field("cpu_percent") == .number("22") else { return "cpu summary missing" }
  guard result.field("after")?.field("anomalies")?.field("name") == nil else { return "anomaly shape" }
  let encoded = encodeJSON(result)
  if encoded.contains("RAW_VM_STAT_MARKER") { return "raw sampler output leaked" }
  if encoded.contains("sk-") || encoded.contains("NOT_A_SUMMARY_NAME") { return "process name leaked" }
  guard encoded.contains("\"name\":\"process\"") else { return "name was not summarized" }
  return nil
}

private func hibernateUnsupported() -> String? {
  let result = powerDispatch(
    method: "power.transition",
    params: [("action", .string("hibernate"))],
    dryRun: true,
    source: .fixture(sampleFixture())
  )
  guard result.field("ok") == .bool(false) else { return "hibernate succeeded" }
  guard result.field("error")?.field("code") == .string("E_UNSUPPORTED") else { return "expected E_UNSUPPORTED" }
  guard result.field("error")?.field("explanation") == .string("macOS has no separate hibernate transition") else {
    return "explanation changed"
  }
  return nil
}

private func timedScheduler() -> String? {
  let result = powerDispatch(
    method: "power.transition",
    params: [
      ("action", .string("shutdown")),
      ("when", .object([
        ("kind", .string("delay")),
        ("seconds", .number("3600")),
      ])),
    ],
    dryRun: true,
    source: .fixture(sampleFixture())
  )
  guard result.field("ok") == .bool(true) else { return "timed preview failed" }
  guard result.field("after")?.field("mechanism") == .string("harness_scheduler") else { return "scheduler was not named" }
  guard result.field("after")?.field("applied") == nil else { return "timed preview applied a change" }
  let encoded = encodeJSON(result)
  if encoded.contains("shutdown -") { return "timed preview built a shell delay" }
  return nil
}
