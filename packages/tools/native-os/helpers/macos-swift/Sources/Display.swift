import Darwin

/// Bridge.swift owns the dispatch switch. The integrator adds:
/// case "display.brightness.read", "display.brightness.set", "display.night_shift.read",
///      "display.night_shift.set", "display.mode.read", "display.mode.set", "display.mode.revert":
///   if let result = displayDispatch(method: method, params: params, dryRun: dryRun) { return result }
///
/// Links nothing. CoreGraphics, CoreFoundation, IOKit, DisplayServices and CoreBrightness are
/// opened with dlopen and called through dlsym, like the other helper files (a plain `import`
/// of a system framework does not compile with some Command Line Tools installs).
///
/// Mechanisms:
/// - Built-in brightness: DisplayServices (private, see `displayServicesBrightness`).
/// - External brightness: DDC/CI over IOAVService (private, Apple Silicon only, see `ddcBrightness`).
/// - Night Shift: CBBlueLightClient from CoreBrightness (private, see `nightShiftClient`).
///   CoreBrightness does not expose Kelvin, so the live read is `kelvin: null` and a set that
///   carries `kelvin` is E_UNSUPPORTED.
/// - Modes: public CoreGraphics (CGDisplayCopyAllDisplayModes, CGConfigureDisplayWithDisplayMode,
///   CGConfigureDisplayMirrorOfDisplay), applied for the session only so a reboot restores the
///   user's setting. There is no public rotation setter, so live rotation must equal the current
///   rotation and `secondary_only` is reported as not available.
///
/// With `OMNIS_DISPLAY_FIXTURE` set to a JSON file the helper serves in-memory state from it and
/// never touches a display. The file is never written. Shape:
/// {"brightness":{"builtin":40,"external":null},
///  "night_shift":{"enabled":false,"kelvin":4500,"schedule":"off","schedule_start":null,"schedule_end":null},
///  "modes":{"builtin":{"width":1512,"height":982,"refresh_hz":120,"rotation":0,"arrangement":"extend",
///    "available":[{"width":1512,"height":982,"refresh_hz":120,"rotation":0}]},"external":null}}
/// A null `external` brightness is a monitor without DDC. A null `external` mode is not connected.

private let ddcExplanation = "DDC/CI is not supported by this external monitor or dock"
private let kelvinExplanation = "Kelvin granularity is not exposed by CoreBrightness"
private let modeExplanation = "the requested resolution, refresh rate, or rotation is not available on this display"
private let schemaExplanation = "arguments do not match the schema"

private struct Night {
  var enabled: Bool
  var kelvin: Int?
  var schedule: String
  var start: String?
  var end: String?
}

private struct Geometry: Equatable {
  var width: Int
  var height: Int
  var hz: Int
  var rotation: Int
  var arrangement: String
}

private struct ModeInfo {
  var target: String
  var geometry: Geometry
  var available: [(width: Int, height: Int, hz: Int, rotation: Int)]
}

private enum DV<T> {
  case ok(T)
  case fail(String, String)
}

private protocol DisplayBackend {
  func readBrightness(target: String, id: String?) -> DV<Int>
  func writeBrightness(target: String, id: String?, percent: Int) -> DV<Int>
  func readNight() -> DV<Night>
  func writeNight(_ plan: Night) -> DV<Night>
  func readMode(target: String, id: String?) -> DV<ModeInfo>
  func writeMode(target: String, id: String?, geometry: Geometry) -> DV<ModeInfo>
}

func displayDispatch(method: String, params: [(String, JSON)], dryRun: Bool) -> JSON? {
  switch method {
  case "display.brightness.read", "display.brightness.set", "display.night_shift.read",
       "display.night_shift.set", "display.mode.read", "display.mode.set", "display.mode.revert":
    break
  default:
    return nil
  }
  let body: JSON = .object(params)
  guard let backend = displayBackend() else {
    return displayError(dryRun, "E_UNSUPPORTED", "display fixture could not be read")
  }
  switch method {
  case "display.brightness.read":
    guard let target = displayTarget(body) else { return displayError(dryRun, "E_UNSUPPORTED", schemaExplanation) }
    let id = displayString(body, "display_id")
    switch backend.readBrightness(target: target, id: id) {
    case .fail(let code, let text): return displayError(dryRun, code, text)
    case .ok(let percent):
      let state = brightnessJSON(target, percent)
      return displayOk(dryRun, state, state, "a brightness read changes nothing")
    }
  case "display.brightness.set":
    guard let target = displayTarget(body), let want = displayInt(body, "percent"), want >= 0, want <= 100 else {
      return displayError(dryRun, "E_UNSUPPORTED", schemaExplanation)
    }
    let id = displayString(body, "display_id")
    switch backend.readBrightness(target: target, id: id) {
    case .fail(let code, let text): return displayError(dryRun, code, text)
    case .ok(let current):
      let before = brightnessJSON(target, current)
      if dryRun { return displayOk(true, before, brightnessJSON(target, want), "dry run applies nothing") }
      switch backend.writeBrightness(target: target, id: id, percent: want) {
      case .fail(let code, let text): return displayError(false, code, text, before: before)
      case .ok(let read):
        return displayOk(false, before, brightnessJSON(target, read), "the previous brightness is in before")
      }
    }
  case "display.night_shift.read":
    switch backend.readNight() {
    case .fail(let code, let text): return displayError(dryRun, code, text)
    case .ok(let night): return displayOk(dryRun, nightJSON(night), nightJSON(night), "a Night Shift read changes nothing")
    }
  case "display.night_shift.set":
    switch backend.readNight() {
    case .fail(let code, let text): return displayError(dryRun, code, text)
    case .ok(let current):
      guard let plan = nightPlan(body, current: current) else { return displayError(dryRun, "E_UNSUPPORTED", schemaExplanation) }
      if plan.kelvin != current.kelvin && current.kelvin == nil {
        return displayError(dryRun, "E_UNSUPPORTED", kelvinExplanation, before: nightJSON(current))
      }
      if dryRun { return displayOk(true, nightJSON(current), nightJSON(plan), "dry run applies nothing") }
      switch backend.writeNight(plan) {
      case .fail(let code, let text): return displayError(false, code, text, before: nightJSON(current))
      case .ok(let read):
        return displayOk(false, nightJSON(current), nightJSON(read), "the previous Night Shift state is in before")
      }
    }
  case "display.mode.read":
    guard let target = displayTarget(body) else { return displayError(dryRun, "E_UNSUPPORTED", schemaExplanation) }
    switch backend.readMode(target: target, id: displayString(body, "display_id")) {
    case .fail(let code, let text): return displayError(dryRun, code, text)
    case .ok(let info): return displayOk(dryRun, modeJSON(info), modeJSON(info), "a mode read changes nothing")
    }
  default:
    guard let target = displayTarget(body), let width = displayInt(body, "width"), let height = displayInt(body, "height"),
          let hz = displayInt(body, "refresh_hz"), let rotation = displayInt(body, "rotation"),
          let arrangement = displayString(body, "arrangement"),
          ["extend", "mirror", "secondary_only"].contains(arrangement),
          [0, 90, 180, 270].contains(rotation), width >= 1, height >= 1, hz >= 1
    else { return displayError(dryRun, "E_UNSUPPORTED", schemaExplanation) }
    let id = displayString(body, "display_id")
    switch backend.readMode(target: target, id: id) {
    case .fail(let code, let text): return displayError(dryRun, code, text)
    case .ok(let current):
      let want = Geometry(width: width, height: height, hz: hz, rotation: rotation, arrangement: arrangement)
      let offered = current.available.contains { $0.width == width && $0.height == height && $0.hz == hz && $0.rotation == rotation }
      if !offered && want != current.geometry {
        return displayError(dryRun, "E_UNSUPPORTED", modeExplanation, before: modeJSON(current))
      }
      if dryRun {
        var planned = current
        planned.geometry = want
        return displayOk(true, modeJSON(current), modeJSON(planned), "dry run applies nothing")
      }
      switch backend.writeMode(target: target, id: id, geometry: want) {
      case .fail(let code, let text): return displayError(false, code, text, before: modeJSON(current))
      case .ok(let read):
        return displayOk(false, modeJSON(current), modeJSON(read), "the previous mode is in before")
      }
    }
  }
}

// MARK: JSON

private func brightnessJSON(_ target: String, _ percent: Int) -> JSON {
  .object([("target", .string(target)), ("percent", .number(String(percent)))])
}

private func nightJSON(_ night: Night) -> JSON {
  .object([
    ("enabled", .bool(night.enabled)),
    ("kelvin", night.kelvin.map { .number(String($0)) } ?? .null),
    ("schedule", .string(night.schedule)),
    ("schedule_start", night.start.map(JSON.string) ?? .null),
    ("schedule_end", night.end.map(JSON.string) ?? .null),
  ])
}

private func modeJSON(_ info: ModeInfo) -> JSON {
  .object([
    ("target", .string(info.target)),
    ("width", .number(String(info.geometry.width))),
    ("height", .number(String(info.geometry.height))),
    ("refresh_hz", .number(String(info.geometry.hz))),
    ("rotation", .number(String(info.geometry.rotation))),
    ("arrangement", .string(info.geometry.arrangement)),
    ("available", .array(info.available.map {
      .object([
        ("width", .number(String($0.width))),
        ("height", .number(String($0.height))),
        ("refresh_hz", .number(String($0.hz))),
        ("rotation", .number(String($0.rotation))),
      ])
    })),
  ])
}

private func displayOk(_ dryRun: Bool, _ before: JSON, _ after: JSON, _ reason: String) -> JSON {
  .object([
    ("ok", .bool(true)),
    ("dry_run", .bool(dryRun)),
    ("before", before),
    ("after", after),
    ("undo_handle", .null),
    ("undo_unavailable_reason", .string(reason)),
  ])
}

private func displayError(_ dryRun: Bool, _ code: String, _ explanation: String, before: JSON = .null) -> JSON {
  .object([
    ("ok", .bool(false)),
    ("dry_run", .bool(dryRun)),
    ("before", before),
    ("after", .null),
    ("undo_handle", .null),
    ("undo_unavailable_reason", .string("the change was not applied")),
    ("error", .object([("code", .string(code)), ("explanation", .string(explanation))])),
  ])
}

// MARK: Params

private func displayString(_ body: JSON, _ key: String) -> String? {
  guard let value = body.field(key), case .string(let text) = value else { return nil }
  return text
}

private func displayInt(_ body: JSON, _ key: String) -> Int? {
  guard let value = body.field(key) else { return nil }
  switch value {
  case .string(let text), .number(let text):
    guard text.utf8.count <= 6 else { return nil }
    return Int(text)
  default:
    return nil
  }
}

private func displayBool(_ body: JSON, _ key: String) -> Bool? {
  guard let value = body.field(key) else { return nil }
  if case .bool(let flag) = value { return flag }
  if case .string(let text) = value {
    if text == "true" { return true }
    if text == "false" { return false }
  }
  return nil
}

private func displayTarget(_ body: JSON) -> String? {
  guard let target = displayString(body, "target"), target == "builtin" || target == "external" else { return nil }
  return target
}

private func isClock(_ text: String) -> Bool {
  let bytes = Array(text.utf8)
  guard bytes.count == 5, bytes[2] == 0x3A else { return false }
  guard let hour = Int(String(decoding: bytes[0..<2], as: UTF8.self)), let minute = Int(String(decoding: bytes[3..<5], as: UTF8.self))
  else { return false }
  return bytes[0] >= 0x30 && bytes[0] <= 0x39 && bytes[1] >= 0x30 && bytes[1] <= 0x39
    && bytes[3] >= 0x30 && bytes[3] <= 0x39 && bytes[4] >= 0x30 && bytes[4] <= 0x39 && hour < 24 && minute < 60
}

private func nightPlan(_ body: JSON, current: Night) -> Night? {
  var plan = current
  if body.field("enabled") != nil {
    guard let flag = displayBool(body, "enabled") else { return nil }
    plan.enabled = flag
  }
  if body.field("kelvin") != nil {
    guard let kelvin = displayInt(body, "kelvin"), kelvin >= 2700, kelvin <= 6500 else { return nil }
    plan.kelvin = kelvin
  }
  if body.field("schedule") != nil {
    guard let schedule = displayString(body, "schedule"), ["off", "sunset", "custom"].contains(schedule) else { return nil }
    plan.schedule = schedule
  }
  if let start = displayString(body, "schedule_start") {
    guard isClock(start) else { return nil }
    plan.start = start
  }
  if let end = displayString(body, "schedule_end") {
    guard isClock(end) else { return nil }
    plan.end = end
  }
  if plan.schedule == "custom" {
    if plan.start == nil || plan.end == nil { return nil }
  } else {
    plan.start = nil
    plan.end = nil
  }
  return plan
}

// MARK: Fixture backend

private var fixtureBackend: FixtureDisplay?

private func displayBackend() -> DisplayBackend? {
  guard let pointer = getenv("OMNIS_DISPLAY_FIXTURE") else { return LiveDisplay() }
  if let existing = fixtureBackend { return existing }
  guard let bytes = displayReadFile(String(cString: pointer)), let text = utf8String(bytes),
        let json = parseJSON(text), let loaded = FixtureDisplay(json)
  else { return nil }
  fixtureBackend = loaded
  return loaded
}

private func displayReadFile(_ path: String) -> [UInt8]? {
  let fd = open(path, O_RDONLY)
  if fd < 0 { return nil }
  defer { close(fd) }
  var bytes: [UInt8] = []
  var chunk = [UInt8](repeating: 0, count: 4096)
  while true {
    let count = read(fd, &chunk, chunk.count)
    if count < 0 { return nil }
    if count == 0 { break }
    bytes.append(contentsOf: chunk[0..<count])
    if bytes.count > 1_048_576 { return nil }
  }
  return bytes
}

private final class FixtureDisplay: DisplayBackend {
  var brightness: [String: Int?] = [:]
  var night: Night
  var modes: [String: ModeInfo?] = [:]

  init?(_ json: JSON) {
    guard let b = json.field("brightness"), let n = json.field("night_shift"), let m = json.field("modes"),
          let builtin = displayInt(b, "builtin"), let enabledValue = n.field("enabled"), case .bool(let enabled) = enabledValue,
          let schedule = displayString(n, "schedule")
    else { return nil }
    brightness["builtin"] = builtin
    if let external = b.field("external"), case .number = external { brightness["external"] = displayInt(b, "external") } else { brightness["external"] = .some(nil) }
    var kelvin: Int?
    if let value = n.field("kelvin"), case .number = value { kelvin = displayInt(n, "kelvin") }
    night = Night(enabled: enabled, kelvin: kelvin, schedule: schedule, start: displayString(n, "schedule_start"), end: displayString(n, "schedule_end"))
    for target in ["builtin", "external"] {
      guard let entry = m.field(target) else { return nil }
      if case .null = entry { modes[target] = .some(nil); continue }
      guard let width = displayInt(entry, "width"), let height = displayInt(entry, "height"), let hz = displayInt(entry, "refresh_hz"),
            let rotation = displayInt(entry, "rotation"), let arrangement = displayString(entry, "arrangement"),
            let list = entry.field("available"), case .array(let items) = list
      else { return nil }
      var available: [(width: Int, height: Int, hz: Int, rotation: Int)] = []
      for item in items {
        guard let w = displayInt(item, "width"), let h = displayInt(item, "height"), let f = displayInt(item, "refresh_hz"),
              let r = displayInt(item, "rotation") else { return nil }
        available.append((w, h, f, r))
      }
      modes[target] = ModeInfo(target: target, geometry: Geometry(width: width, height: height, hz: hz, rotation: rotation, arrangement: arrangement), available: available)
    }
  }

  func readBrightness(target: String, id: String?) -> DV<Int> {
    guard let stored = brightness[target], let percent = stored else {
      return .fail("E_UNSUPPORTED", target == "external" ? ddcExplanation : "that display is not connected")
    }
    return .ok(percent)
  }

  func writeBrightness(target: String, id: String?, percent: Int) -> DV<Int> {
    if case .fail(let code, let text) = readBrightness(target: target, id: id) { return .fail(code, text) }
    brightness[target] = .some(percent)
    return .ok(percent)
  }

  func readNight() -> DV<Night> { .ok(night) }

  func writeNight(_ plan: Night) -> DV<Night> {
    night = plan
    return .ok(night)
  }

  func readMode(target: String, id: String?) -> DV<ModeInfo> {
    guard let stored = modes[target], let info = stored else { return .fail("E_UNSUPPORTED", "that display is not connected") }
    return .ok(info)
  }

  func writeMode(target: String, id: String?, geometry: Geometry) -> DV<ModeInfo> {
    guard let stored = modes[target], var info = stored else { return .fail("E_UNSUPPORTED", "that display is not connected") }
    info.geometry = geometry
    modes[target] = .some(info)
    return .ok(info)
  }
}

// MARK: Live backend (dlopen)

private typealias Raw = UnsafeRawPointer

private func symbol<T>(_ handle: UnsafeMutableRawPointer?, _ name: String, as type: T.Type) -> T? {
  guard let handle, let found = dlsym(handle, name) else { return nil }
  return unsafeBitCast(found, to: type)
}

private let coreGraphics = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", RTLD_NOW)
private let coreFoundation = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", RTLD_NOW)
private let ioKit = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW)

private func onlineDisplays() -> [UInt32] {
  guard let list = symbol(coreGraphics, "CGGetOnlineDisplayList", as: (@convention(c) (UInt32, UnsafeMutablePointer<UInt32>?, UnsafeMutablePointer<UInt32>) -> Int32).self)
  else { return [] }
  var ids = [UInt32](repeating: 0, count: 16)
  var count: UInt32 = 0
  guard list(16, &ids, &count) == 0 else { return [] }
  return Array(ids.prefix(Int(count)))
}

private func isBuiltin(_ display: UInt32) -> Bool {
  guard let builtin = symbol(coreGraphics, "CGDisplayIsBuiltin", as: (@convention(c) (UInt32) -> UInt32).self) else { return false }
  return builtin(display) != 0
}

private func pickDisplay(target: String, id: String?) -> UInt32? {
  let online = onlineDisplays()
  let matching = online.filter { isBuiltin($0) == (target == "builtin") }
  if let id {
    guard let number = UInt32(id), matching.contains(number) else { return nil }
    return number
  }
  return matching.first
}

private final class LiveDisplay: DisplayBackend {
  // MARK: brightness

  /// RISK: DisplayServices is a private framework. Symbols and behaviour can change in any macOS
  /// release. Every symbol is resolved at runtime, so a missing one degrades to E_UNSUPPORTED
  /// instead of a launch failure.
  private func displayServicesBrightness(_ display: UInt32, set: Float?) -> Float? {
    let handle = dlopen("/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices", RTLD_NOW)
    if let set {
      guard let writer = symbol(handle, "DisplayServicesSetBrightness", as: (@convention(c) (UInt32, Float) -> Int32).self),
            writer(display, set) == 0 else { return nil }
    }
    guard let reader = symbol(handle, "DisplayServicesGetBrightness", as: (@convention(c) (UInt32, UnsafeMutablePointer<Float>) -> Int32).self)
    else { return nil }
    var value: Float = 0
    return reader(display, &value) == 0 ? value : nil
  }

  func readBrightness(target: String, id: String?) -> DV<Int> {
    guard let display = pickDisplay(target: target, id: id) else {
      return .fail("E_UNSUPPORTED", target == "external" ? ddcExplanation : "that display is not connected")
    }
    if target == "builtin" {
      guard let value = displayServicesBrightness(display, set: nil) else { return .fail("E_UNSUPPORTED", "brightness is not available on this display") }
      return .ok(max(0, min(100, Int((value * 100).rounded()))))
    }
    guard let percent = ddcBrightness(display, set: nil) else { return .fail("E_UNSUPPORTED", ddcExplanation) }
    return .ok(percent)
  }

  func writeBrightness(target: String, id: String?, percent: Int) -> DV<Int> {
    guard let display = pickDisplay(target: target, id: id) else {
      return .fail("E_UNSUPPORTED", target == "external" ? ddcExplanation : "that display is not connected")
    }
    if target == "builtin" {
      guard displayServicesBrightness(display, set: Float(percent) / 100) != nil else {
        return .fail("E_DENIED", "display brightness change was denied")
      }
      guard let read = displayServicesBrightness(display, set: nil) else { return .fail("E_PARTIAL", "brightness could not be read back") }
      return .ok(max(0, min(100, Int((read * 100).rounded()))))
    }
    guard ddcBrightness(display, set: percent) != nil, let read = ddcBrightness(display, set: nil) else {
      return .fail("E_UNSUPPORTED", ddcExplanation)
    }
    return .ok(read)
  }

  /// RISK: DDC/CI on Apple Silicon goes through IOAVService (IOKit, private). The service for a
  /// display is chosen by the order of "External" DCPAVServiceProxy entries matching the order of
  /// external displays, which is a heuristic with several monitors. Intel Macs (no IOAVService) and
  /// docks that drop DDC return nil, which the caller reports as the DDC limitation.
  /// VCP 0x10 is luminance. A set scales the percent by the monitor's reported maximum.
  private func ddcBrightness(_ display: UInt32, set: Int?) -> Int? {
    guard let matching = symbol(ioKit, "IOServiceMatching", as: (@convention(c) (UnsafePointer<CChar>) -> UnsafeMutableRawPointer?).self),
          let services = symbol(ioKit, "IOServiceGetMatchingServices", as: (@convention(c) (UInt32, UnsafeMutableRawPointer?, UnsafeMutablePointer<UInt32>) -> Int32).self),
          let next = symbol(ioKit, "IOIteratorNext", as: (@convention(c) (UInt32) -> UInt32).self),
          let release = symbol(ioKit, "IOObjectRelease", as: (@convention(c) (UInt32) -> Int32).self),
          let property = symbol(ioKit, "IORegistryEntryCreateCFProperty", as: (@convention(c) (UInt32, Raw, Raw?, UInt32) -> Raw?).self),
          let createAV = symbol(ioKit, "IOAVServiceCreateWithService", as: (@convention(c) (Raw?, UInt32) -> Raw?).self),
          let readI2C = symbol(ioKit, "IOAVServiceReadI2C", as: (@convention(c) (Raw, UInt32, UInt32, UnsafeMutableRawPointer, UInt32) -> Int32).self),
          let writeI2C = symbol(ioKit, "IOAVServiceWriteI2C", as: (@convention(c) (Raw, UInt32, UInt32, UnsafeRawPointer, UInt32) -> Int32).self),
          let makeString = symbol(coreFoundation, "CFStringCreateWithCString", as: (@convention(c) (Raw?, UnsafePointer<CChar>, UInt32) -> Raw?).self),
          let cString = symbol(coreFoundation, "CFStringGetCString", as: (@convention(c) (Raw, UnsafeMutablePointer<CChar>, Int, UInt32) -> UInt8).self),
          let cfRelease = symbol(coreFoundation, "CFRelease", as: (@convention(c) (Raw) -> Void).self),
          let dict = matching("DCPAVServiceProxy"), let key = makeString(nil, "Location", 0x0800_0100)
    else { return nil }
    defer { cfRelease(key) }
    let externals = onlineDisplays().filter { !isBuiltin($0) }
    guard let ordinal = externals.firstIndex(of: display) else { return nil }
    var iterator: UInt32 = 0
    guard services(0, dict, &iterator) == 0 else { return nil }
    defer { _ = release(iterator) }
    var found: [Raw] = []
    while case let entry = next(iterator), entry != 0 {
      defer { _ = release(entry) }
      guard let location = property(entry, key, nil, 0) else { continue }
      var buffer = [CChar](repeating: 0, count: 32)
      let isExternal = cString(location, &buffer, 32, 0x0800_0100) != 0 && String(cString: buffer) == "External"
      cfRelease(location)
      if isExternal, let service = createAV(nil, entry) { found.append(service) }
    }
    guard ordinal < found.count else { return nil }
    let service = found[ordinal]
    func packet(_ payload: [UInt8]) -> [UInt8] {
      var bytes: [UInt8] = [0x80 | UInt8(payload.count)] + payload
      var checksum: UInt8 = 0x6E ^ 0x51
      for byte in bytes { checksum ^= byte }
      bytes.append(checksum)
      return bytes
    }
    func query() -> (current: Int, maximum: Int)? {
      let request = packet([0x01, 0x10])
      guard writeI2C(service, 0x37, 0x51, request, UInt32(request.count)) == 0 else { return nil }
      usleep(50_000)
      var reply = [UInt8](repeating: 0, count: 11)
      guard readI2C(service, 0x37, 0x51, &reply, 11) == 0, reply[2] == 0x02, reply[3] == 0x00, reply[4] == 0x10 else { return nil }
      return (Int(reply[8]) << 8 | Int(reply[9]), Int(reply[6]) << 8 | Int(reply[7]))
    }
    guard let state = query(), state.maximum > 0 else { return nil }
    if let set {
      let value = set * state.maximum / 100
      let request = packet([0x03, 0x10, UInt8(value >> 8), UInt8(value & 0xFF)])
      guard writeI2C(service, 0x37, 0x51, request, UInt32(request.count)) == 0 else { return nil }
      usleep(50_000)
      guard let after = query() else { return nil }
      return after.current * 100 / after.maximum
    }
    return state.current * 100 / state.maximum
  }

  // MARK: night shift

  /// RISK: CBBlueLightClient is a private CoreBrightness class driven through the Objective-C
  /// runtime. The status struct layout (offsets below) is undocumented and can change. Any missing
  /// piece returns nil and surfaces as E_UNSUPPORTED rather than a crash.
  /// Layout used: BOOL active@0, BOOL enabled@1, BOOL sunSchedulePermitted@2, int mode@4
  /// (0 off, 1 sunset, 2 custom), from {hour@8,minute@12}, to {hour@16,minute@20}.
  private func nightShiftClient() -> (client: Raw, send: Raw, select: (String) -> Raw)? {
    guard dlopen("/System/Library/PrivateFrameworks/CoreBrightness.framework/CoreBrightness", RTLD_NOW) != nil,
          let getClass = symbol(UnsafeMutableRawPointer(bitPattern: -2), "objc_getClass", as: (@convention(c) (UnsafePointer<CChar>) -> Raw?).self),
          let register = symbol(UnsafeMutableRawPointer(bitPattern: -2), "sel_registerName", as: (@convention(c) (UnsafePointer<CChar>) -> Raw).self),
          let sendRaw = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "objc_msgSend"),
          let cls = getClass("CBBlueLightClient")
    else { return nil }
    let send = UnsafeRawPointer(sendRaw)
    typealias Make = @convention(c) (Raw, Raw) -> Raw?
    let make = unsafeBitCast(send, to: Make.self)
    guard let allocated = make(cls, register("alloc")), let client = make(allocated, register("init")) else { return nil }
    return (client, send, { name in register(name) })
  }

  func readNight() -> DV<Night> {
    guard let api = nightShiftClient() else { return .fail("E_UNSUPPORTED", "Night Shift is not available on this Mac") }
    typealias GetStatus = @convention(c) (Raw, Raw, UnsafeMutableRawPointer) -> UInt8
    let status = UnsafeMutableRawPointer.allocate(byteCount: 64, alignment: 8)
    defer { status.deallocate() }
    memset(status, 0, 64)
    guard unsafeBitCast(api.send, to: GetStatus.self)(api.client, api.select("getBlueLightStatus:"), status) != 0 else {
      return .fail("E_UNSUPPORTED", "Night Shift is not available on this Mac")
    }
    let enabled = status.load(fromByteOffset: 1, as: UInt8.self) != 0
    let mode = status.load(fromByteOffset: 4, as: Int32.self)
    func clock(_ hourOffset: Int) -> String {
      let hour = Int(status.load(fromByteOffset: hourOffset, as: Int32.self))
      let minute = Int(status.load(fromByteOffset: hourOffset + 4, as: Int32.self))
      return (hour < 10 ? "0" : "") + String(hour) + ":" + (minute < 10 ? "0" : "") + String(minute)
    }
    let schedule = mode == 1 ? "sunset" : mode == 2 ? "custom" : "off"
    return .ok(Night(enabled: enabled, kelvin: nil, schedule: schedule,
                     start: mode == 2 ? clock(8) : nil, end: mode == 2 ? clock(16) : nil))
  }

  func writeNight(_ plan: Night) -> DV<Night> {
    guard let api = nightShiftClient() else { return .fail("E_UNSUPPORTED", "Night Shift is not available on this Mac") }
    typealias SetBool = @convention(c) (Raw, Raw, Bool) -> UInt8
    typealias SetMode = @convention(c) (Raw, Raw, Int32) -> UInt8
    typealias SetSchedule = @convention(c) (Raw, Raw, UnsafeRawPointer) -> UInt8
    if plan.schedule == "custom", let start = plan.start, let end = plan.end {
      var times: [Int32] = [Int32(start.prefix(2)) ?? 0, Int32(start.suffix(2)) ?? 0, Int32(end.prefix(2)) ?? 0, Int32(end.suffix(2)) ?? 0]
      guard unsafeBitCast(api.send, to: SetSchedule.self)(api.client, api.select("setSchedule:"), &times) != 0 else {
        return .fail("E_DENIED", "Night Shift change was denied")
      }
    }
    let mode: Int32 = plan.schedule == "sunset" ? 1 : plan.schedule == "custom" ? 2 : 0
    guard unsafeBitCast(api.send, to: SetMode.self)(api.client, api.select("setMode:"), mode) != 0,
          unsafeBitCast(api.send, to: SetBool.self)(api.client, api.select("setEnabled:"), plan.enabled) != 0
    else { return .fail("E_DENIED", "Night Shift change was denied") }
    return readNight()
  }

  // MARK: modes

  private func currentMode(_ display: UInt32) -> Raw? {
    symbol(coreGraphics, "CGDisplayCopyDisplayMode", as: (@convention(c) (UInt32) -> Raw?).self)?(display)
  }

  private func geometry(of mode: Raw) -> (width: Int, height: Int, hz: Int)? {
    guard let width = symbol(coreGraphics, "CGDisplayModeGetWidth", as: (@convention(c) (Raw) -> Int).self),
          let height = symbol(coreGraphics, "CGDisplayModeGetHeight", as: (@convention(c) (Raw) -> Int).self),
          let rate = symbol(coreGraphics, "CGDisplayModeGetRefreshRate", as: (@convention(c) (Raw) -> Double).self)
    else { return nil }
    let hz = Int(rate(mode).rounded())
    return (width(mode), height(mode), hz == 0 ? 60 : hz)
  }

  private func allModes(_ display: UInt32) -> [Raw] {
    guard let copy = symbol(coreGraphics, "CGDisplayCopyAllDisplayModes", as: (@convention(c) (UInt32, Raw?) -> Raw?).self),
          let count = symbol(coreFoundation, "CFArrayGetCount", as: (@convention(c) (Raw) -> Int).self),
          let at = symbol(coreFoundation, "CFArrayGetValueAtIndex", as: (@convention(c) (Raw, Int) -> Raw?).self),
          let usable = symbol(coreGraphics, "CGDisplayModeIsUsableForDesktopGUI", as: (@convention(c) (Raw) -> Bool).self),
          let array = copy(display, nil)
    else { return [] }
    var out: [Raw] = []
    for index in 0..<count(array) {
      if let mode = at(array, index), usable(mode) { out.append(mode) }
    }
    return out
  }

  private func arrangement(_ display: UInt32) -> String {
    guard let mirrored = symbol(coreGraphics, "CGDisplayIsInMirrorSet", as: (@convention(c) (UInt32) -> UInt32).self) else { return "extend" }
    return onlineDisplays().contains { mirrored($0) != 0 } ? "mirror" : "extend"
  }

  private func rotation(_ display: UInt32) -> Int {
    guard let rotate = symbol(coreGraphics, "CGDisplayRotation", as: (@convention(c) (UInt32) -> Double).self) else { return 0 }
    let degrees = Int(rotate(display).rounded())
    return [0, 90, 180, 270].contains(degrees) ? degrees : 0
  }

  func readMode(target: String, id: String?) -> DV<ModeInfo> {
    guard let display = pickDisplay(target: target, id: id), let current = currentMode(display), let now = geometry(of: current) else {
      return .fail("E_UNSUPPORTED", "that display is not connected")
    }
    let turn = rotation(display)
    var available: [(width: Int, height: Int, hz: Int, rotation: Int)] = [(now.width, now.height, now.hz, turn)]
    for mode in allModes(display) {
      guard let item = geometry(of: mode), available.count < 32 else { continue }
      if !available.contains(where: { $0.width == item.width && $0.height == item.height && $0.hz == item.hz }) {
        available.append((item.width, item.height, item.hz, turn))
      }
    }
    return .ok(ModeInfo(target: target, geometry: Geometry(width: now.width, height: now.height, hz: now.hz, rotation: turn, arrangement: arrangement(display)), available: available))
  }

  func writeMode(target: String, id: String?, geometry want: Geometry) -> DV<ModeInfo> {
    guard let display = pickDisplay(target: target, id: id), case .ok(let before) = readMode(target: target, id: id) else {
      return .fail("E_UNSUPPORTED", "that display is not connected")
    }
    if want.rotation != before.geometry.rotation || want.arrangement == "secondary_only" {
      return .fail("E_UNSUPPORTED", modeExplanation)
    }
    guard let begin = symbol(coreGraphics, "CGBeginDisplayConfiguration", as: (@convention(c) (UnsafeMutablePointer<UnsafeMutableRawPointer?>) -> Int32).self),
          let configure = symbol(coreGraphics, "CGConfigureDisplayWithDisplayMode", as: (@convention(c) (UnsafeMutableRawPointer?, UInt32, Raw, Raw?) -> Int32).self),
          let mirror = symbol(coreGraphics, "CGConfigureDisplayMirrorOfDisplay", as: (@convention(c) (UnsafeMutableRawPointer?, UInt32, UInt32) -> Int32).self),
          let complete = symbol(coreGraphics, "CGCompleteDisplayConfiguration", as: (@convention(c) (UnsafeMutableRawPointer?, UInt32) -> Int32).self),
          let cancel = symbol(coreGraphics, "CGCancelDisplayConfiguration", as: (@convention(c) (UnsafeMutableRawPointer?) -> Int32).self)
    else { return .fail("E_UNSUPPORTED", modeExplanation) }
    var chosen: Raw?
    for mode in allModes(display) {
      if let item = geometry(of: mode), item.width == want.width, item.height == want.height, item.hz == want.hz { chosen = mode; break }
    }
    guard let chosen else { return .fail("E_UNSUPPORTED", modeExplanation) }
    var config: UnsafeMutableRawPointer?
    guard begin(&config) == 0 else { return .fail("E_DENIED", "display mode change was denied") }
    if configure(config, display, chosen, nil) != 0 {
      _ = cancel(config)
      return .fail("E_DENIED", "display mode change was denied")
    }
    if want.arrangement != before.geometry.arrangement {
      let others = onlineDisplays().filter { $0 != display }
      guard let master = others.first else {
        _ = cancel(config)
        return .fail("E_UNSUPPORTED", modeExplanation)
      }
      let ok = want.arrangement == "mirror"
        ? mirror(config, display, master) == 0
        : onlineDisplays().allSatisfy { mirror(config, $0, 0) == 0 }
      if !ok {
        _ = cancel(config)
        return .fail("E_DENIED", "display mode change was denied")
      }
    }
    // 1 = kCGConfigureForSession: the change ends with the login session, never persisted.
    guard complete(config, 1) == 0 else { return .fail("E_DENIED", "display mode change was denied") }
    return readMode(target: target, id: id)
  }
}
