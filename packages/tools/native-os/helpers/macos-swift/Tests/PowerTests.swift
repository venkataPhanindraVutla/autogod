import Darwin

@main
enum PowerTests {
  static func main() {
    var failed = 0
    failed += check("live power change is refused", liveRefused)
    failed += check("metrics drop raw sampler output", metricsDropRaw)
    failed += check("hibernate is unsupported", hibernateUnsupported)
    failed += check("timed transition names the scheduler", timedScheduler)
    exit(Int32(failed == 0 ? 0 : 1))
  }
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

private func liveRefused() -> String? {
  let result = powerDispatch(
    method: "power.transition",
    params: [("action", .string("shutdown")), ("confirmed", .bool(true))],
    dryRun: false,
    source: .live
  )
  guard result.field("ok") == .bool(false) else { return "live call succeeded" }
  guard result.field("error")?.field("code") == .string("E_UNSUPPORTED") else { return "expected E_UNSUPPORTED" }
  let encoded = encodeJSON(result)
  if encoded.contains("shutdown -") || encoded.contains("RAW_VM_STAT_MARKER") { return "live result leaked a command" }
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
