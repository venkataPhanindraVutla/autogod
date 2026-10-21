import Darwin

/// Bridge.swift owns the dispatch switch. The integrator adds:
/// case "power.transition", "power.profile", "power.battery", "power.resources":
///   return powerDispatch(method: method, params: params, dryRun: dryRun, source: powerFixtureFromProcess())
/// A missing fixture is refused. This file does not spawn a power utility.

enum PowerSource {
  case fixture(JSON)
  case live
  case unreadable
}

func powerFixtureFromProcess() -> PowerSource {
  guard let pointer = getenv("OMNIS_POWER_FIXTURE") else { return .live }
  let path = String(cString: pointer)
  guard let bytes = readPowerFile(path, maxBytes: 1_048_576), let text = utf8String(bytes), let json = parseJSON(text) else {
    return .unreadable
  }
  return .fixture(json)
}

func powerDispatch(method: String, params: [(String, JSON)], dryRun: Bool, source: PowerSource) -> JSON {
  switch source {
  case .live:
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "live power calls are not performed by this helper")
  case .unreadable:
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "power fixture could not be read")
  case .fixture(let fixture):
    switch method {
    case "power.battery":
      return powerBattery(params: params, dryRun: dryRun, fixture: fixture)
    case "power.resources":
      return powerResources(dryRun: dryRun, fixture: fixture)
    case "power.profile":
      return powerProfile(params: params, dryRun: dryRun, fixture: fixture)
    case "power.transition":
      return powerTransition(params: params, dryRun: dryRun)
    default:
      return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the helper does not implement that method")
    }
  }
}

private func powerBattery(params: [(String, JSON)], dryRun: Bool, fixture: JSON) -> JSON {
  guard let percent = percentField(fixture, "percent"),
        let source = enumField(fixture, "source", ["ac", "battery"]),
        let charging = boolField(fixture, "charging"),
        let health = enumField(fixture, "health", ["normal", "service", "unknown"])
  else {
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "battery reading was not a summary")
  }
  guard let minutes = nullableWhole(fixture, "minutes_remaining", max: 100_000),
        let cycles = nullableWhole(fixture, "cycles", max: 100_000)
  else {
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "battery reading was not a summary")
  }
  let include = boolField(objectFrom(params), "include_processes") ?? false
  if include && boolField(fixture, "privileged") != true {
    return powerError(dryRun: dryRun, code: "E_DENIED", explanation: "per-process energy needs a privileged reading")
  }
  var fields: [(String, JSON)] = [
    ("percent", .number(String(percent))),
    ("source", .string(source)),
    ("charging", .bool(charging)),
    ("minutes_remaining", minutes),
    ("health", .string(health)),
    ("cycles", cycles),
  ]
  if include {
    guard let consumers = consumerList(fixture) else {
      return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "battery reading was not a summary")
    }
    fields.append(("consumers", consumers))
  }
  let summary: JSON = .object(fields)
  return powerOk(dryRun: dryRun, before: summary, after: summary, reason: "a battery read changes nothing")
}

private func powerResources(dryRun: Bool, fixture: JSON) -> JSON {
  guard let cpu = percentField(fixture, "cpu_percent"),
        let perCore = perCoreList(fixture),
        let used = wholeField(fixture, "used_bytes"),
        let cached = wholeField(fixture, "cached_bytes"),
        let free = wholeField(fixture, "free_bytes"),
        let readRate = wholeField(fixture, "read_bytes_per_sec"),
        let writeRate = wholeField(fixture, "write_bytes_per_sec"),
        let gpu = optionalPercent(fixture, "gpu_percent"),
        let anomalies = anomalyList(fixture)
  else {
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "metrics were not a summary")
  }
  let summary: JSON = .object([
    ("cpu_percent", .number(String(cpu))),
    ("per_core", perCore),
    ("memory", .object([
      ("used_bytes", .number(String(used))),
      ("cached_bytes", .number(String(cached))),
      ("free_bytes", .number(String(free))),
    ])),
    ("disk", .object([
      ("read_bytes_per_sec", .number(String(readRate))),
      ("write_bytes_per_sec", .number(String(writeRate))),
    ])),
    ("gpu_percent", gpu),
    ("anomalies", anomalies),
  ])
  return powerOk(dryRun: dryRun, before: summary, after: summary, reason: "a diagnostics read changes nothing")
}

private func powerProfile(params: [(String, JSON)], dryRun: Bool, fixture: JSON) -> JSON {
  guard let current = enumField(fixture, "profile", ["low_power", "balanced"]) else {
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "power profile reading was not a summary")
  }
  let requested = stringField(objectFrom(params), "profile")
  if requested == "high_performance" {
    return powerError(
      dryRun: dryRun,
      code: "E_UNSUPPORTED",
      explanation: "macOS exposes Low Power Mode and the balanced default, not a High Performance profile"
    )
  }
  if let requested {
    guard requested == "low_power" || requested == "balanced" else {
      return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "arguments do not match the schema")
    }
    let before: JSON = .object([("profile", .string(current))])
    let after: JSON = .object([("profile", .string(requested))])
    if dryRun {
      return powerOk(dryRun: true, before: before, after: after, reason: "dry run applies nothing")
    }
    return powerUndo(dryRun: false, before: before, after: after, handle: "power.profile:\(current)")
  }
  let snapshot: JSON = .object([("profile", .string(current))])
  return powerOk(dryRun: dryRun, before: snapshot, after: snapshot, reason: "a profile read changes nothing")
}

private func powerTransition(params: [(String, JSON)], dryRun: Bool) -> JSON {
  let body = objectFrom(params)
  guard let action = stringField(body, "action") else {
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "arguments do not match the schema")
  }
  if action == "hibernate" {
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "macOS has no separate hibernate transition")
  }
  guard action == "sleep" || action == "restart" || action == "shutdown" else {
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "arguments do not match the schema")
  }
  let force = boolField(body, "force") ?? false
  let confirmed = boolField(body, "confirmed") == true
  let when = body.field("when")
  let kind = whenKind(when)
  if kind == "delay" || kind == "at" || kind == "after_exit" {
    guard let schedule = scheduleFields(action: action, force: force, when: when, kind: kind) else {
      return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "arguments do not match the schema")
    }
    if !dryRun && !confirmed {
      return powerError(dryRun: dryRun, code: "E_DENIED", explanation: "tier 3 requires confirmation")
    }
    let reason = dryRun
      ? "dry run applies nothing"
      : "the harness scheduler owns cancellation of a timed power transition"
    return powerOk(dryRun: dryRun, before: .null, after: .object(schedule), reason: reason)
  }
  if kind != "now" && kind != "" {
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "arguments do not match the schema")
  }
  let after: JSON = .object([
    ("action", .string(action)),
    ("force", .bool(force)),
    ("mechanism", .string(dryRun ? "preview" : "helper")),
  ])
  if dryRun {
    return powerOk(dryRun: true, before: .null, after: after, reason: "dry run applies nothing")
  }
  if !confirmed {
    return powerError(dryRun: false, code: "E_DENIED", explanation: "tier 3 requires confirmation")
  }
  // Fixture acceptance only. There is still no power utility invocation.
  var applied = schedulePair("action", .string(action))
  applied.append(("force", .bool(force)))
  applied.append(("mechanism", .string("helper")))
  applied.append(("applied", .bool(true)))
  return powerOk(
    dryRun: false,
    before: .null,
    after: .object(applied),
    reason: "a power transition cannot be undone by the tool"
  )
}

private func whenKind(_ when: JSON?) -> String {
  guard let when else { return "now" }
  if case .object = when, let kind = stringField(when, "kind") { return kind }
  return "invalid"
}

private func scheduleFields(action: String, force: Bool, when: JSON?, kind: String) -> [(String, JSON)]? {
  var fields: [(String, JSON)] = [
    ("action", .string(action)),
    ("force", .bool(force)),
    ("mechanism", .string("harness_scheduler")),
  ]
  guard let when else { return nil }
  if kind == "delay" {
    guard let seconds = wholeField(when, "seconds"), seconds >= 1, seconds <= 604_800 else { return nil }
    fields.append(("delay_seconds", .number(String(seconds))))
    return fields
  }
  if kind == "at" {
    guard let at = stringField(when, "at"), isUtcTimestamp(at) else { return nil }
    fields.append(("at", .string(at)))
    return fields
  }
  if kind == "after_exit" {
    guard let pid = wholeField(when, "pid"), pid >= 1, pid <= 2_147_483_647 else { return nil }
    fields.append(("after_pid", .number(String(pid))))
    return fields
  }
  return nil
}

private func isUtcTimestamp(_ text: String) -> Bool {
  let bytes = Array(text.utf8)
  if bytes.count != 20 && bytes.count != 24 { return false }
  let pattern = bytes.count == 20
    ? "dddd-dd-ddTdd:dd:ddZ"
    : "dddd-dd-ddTdd:dd:dd.dddZ"
  let mask = Array(pattern.utf8)
  if bytes.count != mask.count { return false }
  for index in bytes.indices {
    let flag = mask[index]
    let byte = bytes[index]
    if flag == 0x64 {
      if byte < 0x30 || byte > 0x39 { return false }
    } else if byte != flag {
      return false
    }
  }
  return true
}

private func consumerList(_ fixture: JSON) -> JSON? {
  guard let value = fixture.field("consumers"), case .array(let items) = value else { return nil }
  var out: [JSON] = []
  for item in items.prefix(5) {
    guard let name = stringField(item, "name"), let watts = wholeField(item, "watts"), watts <= 100_000 else { return nil }
    out.append(.object([("name", .string(safeProcessName(name))), ("watts", .number(String(watts)))]))
  }
  return .array(out)
}

private func anomalyList(_ fixture: JSON) -> JSON? {
  guard let value = fixture.field("anomalies"), case .array(let items) = value else { return nil }
  var out: [JSON] = []
  for item in items.prefix(5) {
    guard let name = stringField(item, "name"),
          let cpu = percentField(item, "cpu_percent"),
          let memory = wholeField(item, "memory_bytes")
    else { return nil }
    out.append(.object([
      ("name", .string(safeProcessName(name))),
      ("cpu_percent", .number(String(cpu))),
      ("memory_bytes", .number(String(memory))),
    ]))
  }
  return .array(out)
}

private func perCoreList(_ fixture: JSON) -> JSON? {
  guard let value = fixture.field("per_core"), case .array(let items) = value else { return nil }
  var out: [JSON] = []
  for item in items.prefix(32) {
    guard case .number(let text) = item, let number = Int(text), number >= 0, number <= 100 else { return nil }
    out.append(.number(String(number)))
  }
  return .array(out)
}

private func safeProcessName(_ text: String) -> String {
  let scalars = Array(text.unicodeScalars)
  if scalars.isEmpty || scalars.count > 32 || text.contains("sk-") { return "process" }
  for scalar in scalars {
    let ok = (scalar >= "A" && scalar <= "Z") || (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9")
      || scalar == "." || scalar == "_" || scalar == "-"
    if !ok { return "process" }
  }
  return text
}

private func objectFrom(_ params: [(String, JSON)]) -> JSON {
  .object(params)
}

private func stringField(_ object: JSON, _ key: String) -> String? {
  guard let value = object.field(key), case .string(let text) = value else { return nil }
  return text
}

private func boolField(_ object: JSON, _ key: String) -> Bool? {
  guard let value = object.field(key) else { return nil }
  if case .bool(let flag) = value { return flag }
  if case .string(let text) = value, text == "true" { return true }
  if case .string(let text) = value, text == "false" { return false }
  return nil
}

private func wholeField(_ object: JSON, _ key: String) -> Int? {
  guard let value = object.field(key), case .number(let text) = value, let number = Int(text), number >= 0 else { return nil }
  return number
}

private func percentField(_ object: JSON, _ key: String) -> Int? {
  guard let number = wholeField(object, key), number <= 100 else { return nil }
  return number
}

private func nullableWhole(_ object: JSON, _ key: String, max: Int) -> JSON? {
  guard let value = object.field(key) else { return nil }
  if case .null = value { return .null }
  guard case .number(let text) = value, let number = Int(text), number >= 0, number <= max else { return nil }
  return .number(String(number))
}

private func optionalPercent(_ object: JSON, _ key: String) -> JSON? {
  guard let value = object.field(key) else { return nil }
  if case .null = value { return .null }
  guard let number = percentField(object, key) else { return nil }
  return .number(String(number))
}

private func enumField(_ object: JSON, _ key: String, _ allowed: [String]) -> String? {
  guard let text = stringField(object, key), allowed.contains(text) else { return nil }
  return text
}

private func schedulePair(_ key: String, _ value: JSON) -> [(String, JSON)] {
  [(key, value)]
}

private func powerOk(dryRun: Bool, before: JSON, after: JSON, reason: String) -> JSON {
  .object([
    ("ok", .bool(true)),
    ("dry_run", .bool(dryRun)),
    ("before", before),
    ("after", after),
    ("undo_handle", .null),
    ("undo_unavailable_reason", .string(reason)),
  ])
}

private func powerUndo(dryRun: Bool, before: JSON, after: JSON, handle: String) -> JSON {
  .object([
    ("ok", .bool(true)),
    ("dry_run", .bool(dryRun)),
    ("before", before),
    ("after", after),
    ("undo_handle", .string(handle)),
  ])
}

private func powerError(dryRun: Bool, code: String, explanation: String) -> JSON {
  .object([
    ("ok", .bool(false)),
    ("dry_run", .bool(dryRun)),
    ("before", .null),
    ("after", .null),
    ("undo_handle", .null),
    ("undo_unavailable_reason", .string("the call failed before a reversible change was committed")),
    ("error", .object([
      ("code", .string(code)),
      ("explanation", .string(explanation)),
    ])),
  ])
}

private func readPowerFile(_ path: String, maxBytes: Int) -> [UInt8]? {
  path.withCString { pointer in
    let fd = open(pointer, O_RDONLY)
    if fd < 0 { return nil }
    defer { close(fd) }
    var bytes: [UInt8] = []
    var buffer = [UInt8](repeating: 0, count: 4096)
    while true {
      let count = buffer.withUnsafeMutableBytes { raw -> Int in
        guard let base = raw.baseAddress else { return -1 }
        return read(fd, base, raw.count)
      }
      if count < 0 {
        if errno == EINTR { continue }
        return nil
      }
      if count == 0 { return bytes }
      bytes.append(contentsOf: buffer[0..<count])
      if bytes.count > maxBytes { return nil }
    }
  }
}
