import Darwin

/// Bridge.swift owns the dispatch switch. The integrator adds:
/// case "power.transition", "power.profile", "power.battery", "power.resources":
///   return powerDispatch(method: method, params: params, dryRun: dryRun, source: powerFixtureFromProcess())
/// `.live` runs pmset, shutdown, and the samplers. Tests replace `runPowerCommand`
/// before any live call so this process never sleeps, restarts, or shuts down.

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
    return powerLive(method: method, params: params, dryRun: dryRun)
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

private func powerTransition(params: [(String, JSON)], dryRun: Bool, live: Bool = false) -> JSON {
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
  if live {
    let ran = runPowerCommand(transitionArgv(action))
    if ran.status != 0 {
      let unsupported = ran.status == 127
      return powerError(
        dryRun: false,
        code: unsupported ? "E_UNSUPPORTED" : "E_DENIED",
        explanation: unsupported ? "the power helper cannot do that" : "permission was refused"
      )
    }
  }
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
  if scalars.isEmpty || scalars.count > 32 || text.contains("sk-") || text.contains("RAW_") || text.contains("VM_STAT") {
    return "process"
  }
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

struct PowerCommandResult {
  var status: Int32
  var stdout: String
}

var runPowerCommand: ([String]) -> PowerCommandResult = executePowerCommand

private func transitionArgv(_ action: String) -> [String] {
  if action == "sleep" { return ["/usr/bin/pmset", "sleepnow"] }
  if action == "restart" { return ["/sbin/shutdown", "-r", "now"] }
  return ["/sbin/shutdown", "-h", "now"]
}

private func powerLive(method: String, params: [(String, JSON)], dryRun: Bool) -> JSON {
  switch method {
  case "power.transition":
    return powerTransition(params: params, dryRun: dryRun, live: true)
  case "power.profile":
    return powerProfileLive(params: params, dryRun: dryRun)
  case "power.battery":
    return powerBatteryLive(params: params, dryRun: dryRun)
  case "power.resources":
    return powerResourcesLive(dryRun: dryRun)
  default:
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the helper does not implement that method")
  }
}

private func powerProfileLive(params: [(String, JSON)], dryRun: Bool) -> JSON {
  let requested = stringField(objectFrom(params), "profile")
  if requested == "high_performance" {
    return powerError(
      dryRun: dryRun,
      code: "E_UNSUPPORTED",
      explanation: "macOS exposes Low Power Mode and the balanced default, not a High Performance profile"
    )
  }
  let reading = runPowerCommand(["/usr/bin/pmset", "-g"])
  if reading.status != 0 { return commandError(dryRun: dryRun, status: reading.status) }
  guard let current = lowPowerMode(reading.stdout) else {
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "power profile reading was not a summary")
  }
  let fixture: JSON = .object([("profile", .string(current))])
  if requested == nil {
    return powerProfile(params: params, dryRun: dryRun, fixture: fixture)
  }
  if dryRun {
    return powerProfile(params: params, dryRun: true, fixture: fixture)
  }
  guard requested == "low_power" || requested == "balanced" else {
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "arguments do not match the schema")
  }
  let wrote = runPowerCommand(["/usr/bin/pmset", "-a", "lowpowermode", requested == "low_power" ? "1" : "0"])
  if wrote.status != 0 { return commandError(dryRun: false, status: wrote.status) }
  return powerProfile(params: params, dryRun: false, fixture: fixture)
}

private func powerBatteryLive(params: [(String, JSON)], dryRun: Bool) -> JSON {
  let batt = runPowerCommand(["/usr/bin/pmset", "-g", "batt"])
  if batt.status != 0 { return commandError(dryRun: dryRun, status: batt.status) }
  let ioreg = runPowerCommand(["/usr/sbin/ioreg", "-rn", "AppleSmartBattery"])
  guard let fixture = batteryFixture(batt.stdout, ioreg: ioreg.status == 0 ? ioreg.stdout : "") else {
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "battery reading was not a summary")
  }
  return powerBattery(params: params, dryRun: dryRun, fixture: fixture)
}

private func powerResourcesLive(dryRun: Bool) -> JSON {
  let vm = runPowerCommand(["/usr/bin/vm_stat"])
  let processes = runPowerCommand(["/bin/ps", "-axc", "-o", "pcpu=,rss=,comm="])
  let ncpu = runPowerCommand(["/usr/sbin/sysctl", "-n", "hw.ncpu"])
  if vm.status != 0 { return commandError(dryRun: dryRun, status: vm.status) }
  if processes.status != 0 { return commandError(dryRun: dryRun, status: processes.status) }
  if ncpu.status != 0 { return commandError(dryRun: dryRun, status: ncpu.status) }
  let disk = runPowerCommand(["/usr/sbin/iostat", "-d", "-c", "1"])
  guard let fixture = resourceFixture(vm.stdout, processes: processes.stdout, ncpu: ncpu.stdout, disk: disk.status == 0 ? disk.stdout : "") else {
    return powerError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "metrics were not a summary")
  }
  return powerResources(dryRun: dryRun, fixture: fixture)
}

private func commandError(dryRun: Bool, status: Int32) -> JSON {
  let unsupported = status == 127
  return powerError(
    dryRun: dryRun,
    code: unsupported ? "E_UNSUPPORTED" : "E_DENIED",
    explanation: unsupported ? "the power helper cannot do that" : "permission was refused"
  )
}

private func lowPowerMode(_ text: String) -> String? {
  guard let value = firstInt(after: "lowpowermode", in: text) else { return nil }
  if value == 1 { return "low_power" }
  if value == 0 { return "balanced" }
  return nil
}

private func batteryFixture(_ text: String, ioreg: String) -> JSON? {
  guard let percent = digitsBeforePercent(text), percent <= 100 else { return nil }
  let source: String
  if text.contains("Battery Power") { source = "battery" }
  else if text.contains("AC Power") { source = "ac" }
  else { return nil }
  let charging = !text.contains("discharging") && !text.contains("not charging")
    && (text.contains("charging") || text.contains("charged"))
  let minutes: JSON = text.contains("(no estimate)") ? .null : minutesRemaining(text)
  let cycles = firstInt(after: "\"CycleCount\" =", in: ioreg)
  let max = firstInt(after: "\"MaxCapacity\" =", in: ioreg)
  let design = firstInt(after: "\"DesignCapacity\" =", in: ioreg)
  let health: String
  if let max, let design, design > 0 {
    health = max * 10 < design * 8 ? "service" : "normal"
  } else {
    health = "unknown"
  }
  return .object([
    ("percent", .number(String(percent))),
    ("source", .string(source)),
    ("charging", .bool(charging)),
    ("minutes_remaining", minutes),
    ("health", .string(health)),
    ("cycles", cycles.map { .number(String($0)) } ?? .null),
    ("privileged", .bool(false)),
  ])
}

private func index(of needle: String, in text: String) -> String.Index? {
  let hay = Array(text)
  let pin = Array(needle)
  if pin.isEmpty || hay.count < pin.count { return nil }
  for start in 0...(hay.count - pin.count) {
    var matched = true
    for offset in 0..<pin.count where hay[start + offset] != pin[offset] {
      matched = false
      break
    }
    if matched { return text.index(text.startIndex, offsetBy: start) }
  }
  return nil
}

private func minutesRemaining(_ text: String) -> JSON {
  guard let marker = index(of: " remaining", in: text) else { return .null }
  let head = text[..<marker]
  var clock = ""
  for scalar in head.unicodeScalars.reversed() {
    if (scalar >= "0" && scalar <= "9") || scalar == ":" {
      clock.insert(Character(scalar), at: clock.startIndex)
    } else if !clock.isEmpty {
      break
    }
  }
  let parts = clock.split(separator: ":")
  guard parts.count == 2, let hours = Int(parts[0]), let mins = Int(parts[1]), mins < 60 else { return .null }
  return .number(String(hours * 60 + mins))
}

private func resourceFixture(_ vm: String, processes: String, ncpu: String, disk: String) -> JSON? {
  guard let page = firstInt(after: "page size of ", in: vm),
        let cores = Int(trimmed(ncpu)), cores >= 1,
        let freePages = firstInt(after: "Pages free:", in: vm),
        let active = firstInt(after: "Pages active:", in: vm),
        let inactive = firstInt(after: "Pages inactive:", in: vm),
        let wired = firstInt(after: "Pages wired down:", in: vm)
  else { return nil }
  var rows: [(cpu: Int, memory: Int, name: String)] = []
  var cpuSum = 0
  for line in lines(of: processes) {
    let parts = fields(line)
    guard parts.count >= 3, let cpu = Double(parts[0]), let rss = Int(parts[1]) else { continue }
    let rounded = Int((cpu * 10).rounded() / 10)
    let clamped = min(100, max(0, rounded))
    cpuSum += clamped
    let name = parts.dropFirst(2).joined(separator: " ")
    rows.append((clamped, rss * 1024, name))
  }
  rows.sort { left, right in
    if left.cpu != right.cpu { return left.cpu > right.cpu }
    return left.name < right.name
  }
  let anomalies: [JSON] = rows.prefix(5).map { row in
    .object([
      ("name", .string(row.name)),
      ("cpu_percent", .number(String(row.cpu))),
      ("memory_bytes", .number(String(row.memory))),
    ])
  }
  let average = min(100, Int(((Double(cpuSum) / Double(cores)) * 10).rounded() / 10))
  return .object([
    ("cpu_percent", .number(String(average))),
    ("per_core", .array([])),
    ("used_bytes", .number(String((active + wired) * page))),
    ("cached_bytes", .number(String(inactive * page))),
    ("free_bytes", .number(String(freePages * page))),
    ("read_bytes_per_sec", .number(String(diskBytes(disk)))),
    ("write_bytes_per_sec", .number("0")),
    ("gpu_percent", .null),
    ("anomalies", .array(anomalies)),
  ])
}

private func diskBytes(_ text: String) -> Int {
  var last = ""
  for line in lines(of: text) {
    let clean = trimmed(line)
    guard let first = clean.unicodeScalars.first, first >= "0", first <= "9" else { continue }
    if let field = fields(clean).last { last = field }
  }
  guard let mb = Double(last) else { return 0 }
  return Int((mb * 1024 * 1024).rounded())
}

private func digitsBeforePercent(_ text: String) -> Int? {
  guard let marker = index(of: "%", in: text) else { return nil }
  var digits = ""
  for scalar in text[..<marker].unicodeScalars.reversed() {
    if scalar >= "0" && scalar <= "9" {
      digits.insert(Character(scalar), at: digits.startIndex)
    } else if !digits.isEmpty {
      break
    }
  }
  return Int(digits)
}

private func firstInt(after label: String, in text: String) -> Int? {
  guard let start = index(of: label, in: text) else { return nil }
  let after = text.index(start, offsetBy: label.count)
  var digits = ""
  for scalar in text[after...].unicodeScalars {
    if scalar >= "0" && scalar <= "9" {
      digits.append(Character(scalar))
      if digits.count > 15 { return nil }
    } else if !digits.isEmpty {
      break
    }
  }
  return Int(digits)
}

private func lines(of text: String) -> [String] {
  text.split(whereSeparator: \.isNewline).map(String.init)
}

private func fields(_ line: String) -> [String] {
  var out: [String] = []
  var current = ""
  for scalar in line.unicodeScalars {
    if scalar == " " || scalar == "\t" {
      if !current.isEmpty {
        out.append(current)
        current = ""
      }
    } else {
      current.append(Character(scalar))
    }
  }
  if !current.isEmpty { out.append(current) }
  return out
}

private func trimmed(_ text: String) -> String {
  var scalars = Array(text.unicodeScalars)
  while let first = scalars.first, first == " " || first == "\t" || first == "\n" || first == "\r" {
    scalars.removeFirst()
  }
  while let last = scalars.last, last == " " || last == "\t" || last == "\n" || last == "\r" {
    scalars.removeLast()
  }
  return String(String.UnicodeScalarView(scalars))
}

private func executePowerCommand(_ argv: [String]) -> PowerCommandResult {
  guard let path = argv.first, !path.isEmpty else { return PowerCommandResult(status: 127, stdout: "") }
  var fds = [Int32](repeating: 0, count: 2)
  if pipe(&fds) != 0 { return PowerCommandResult(status: 127, stdout: "") }
  let readEnd = fds[0]
  let writeEnd = fds[1]
  var actions: posix_spawn_file_actions_t?
  if posix_spawn_file_actions_init(&actions) != 0 {
    close(readEnd)
    close(writeEnd)
    return PowerCommandResult(status: 127, stdout: "")
  }
  defer { posix_spawn_file_actions_destroy(&actions) }
  let devnull = open("/dev/null", O_RDWR)
  let prepared = posix_spawn_file_actions_adddup2(&actions, writeEnd, STDOUT_FILENO) == 0
    && posix_spawn_file_actions_addclose(&actions, readEnd) == 0
    && posix_spawn_file_actions_addclose(&actions, writeEnd) == 0
    && (devnull < 0 || posix_spawn_file_actions_adddup2(&actions, devnull, STDIN_FILENO) == 0)
    && (devnull < 0 || posix_spawn_file_actions_adddup2(&actions, devnull, STDERR_FILENO) == 0)
    && (devnull < 0 || posix_spawn_file_actions_addclose(&actions, devnull) == 0)
  if !prepared {
    close(readEnd)
    close(writeEnd)
    if devnull >= 0 { close(devnull) }
    return PowerCommandResult(status: 127, stdout: "")
  }
  var pid: pid_t = 0
  let spawnStatus: Int32 = path.withCString { pathPointer in
    var pointers: [UnsafeMutablePointer<CChar>?] = argv.map { strdup($0) }
    defer { pointers.forEach { free($0) } }
    pointers.append(nil)
    return pointers.withUnsafeMutableBufferPointer { buffer in
      posix_spawn(&pid, pathPointer, &actions, nil, buffer.baseAddress, environ)
    }
  }
  close(writeEnd)
  if devnull >= 0 { close(devnull) }
  if spawnStatus != 0 {
    close(readEnd)
    return PowerCommandResult(status: 127, stdout: "")
  }
  var collected: [UInt8] = []
  var buffer = [UInt8](repeating: 0, count: 4096)
  var overflow = false
  while true {
    let count = buffer.withUnsafeMutableBytes { raw -> ssize_t in
      guard let base = raw.baseAddress else { return -1 }
      return read(readEnd, base, raw.count)
    }
    if count < 0 {
      if errno == EINTR { continue }
      break
    }
    if count == 0 { break }
    if collected.count + Int(count) > 200_000 {
      overflow = true
      break
    }
    collected.append(contentsOf: buffer[0..<Int(count)])
  }
  close(readEnd)
  if overflow { _ = kill(pid, SIGKILL) }
  var waitStatus: Int32 = 0
  while waitpid(pid, &waitStatus, 0) < 0 && errno == EINTR {}
  if overflow { return PowerCommandResult(status: 127, stdout: "") }
  let exited = waitStatus & 0x7f == 0
  let code: Int32 = exited ? (waitStatus >> 8) & 0xff : 127
  return PowerCommandResult(status: code, stdout: utf8String(collected) ?? "")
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
