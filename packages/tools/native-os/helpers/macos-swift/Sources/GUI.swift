import Darwin

/// T-230 lane. Bridge.swift owns the dispatch switch. The integrator adds, before its `default:`:
///   if let result = guiDispatch(method: method, params: params, dryRun: dryRun) { return result }
/// guiDispatch returns nil for every method this file does not own.
///
/// The live backend is compiled into every build. Like the rest of the helper it links nothing and
/// reaches ApplicationServices (AXUIElement), CoreGraphics (CGEvent, CGWindowList) and ImageIO
/// through Runtime.swift, so it builds with `/usr/bin/swiftc -parse-as-library` and no flags.
/// A framework or symbol that cannot be loaded makes a live call E_UNSUPPORTED, never a faked success.
/// With OMNIS_GUI_FIXTURE set the helper reads canned state and never touches the
/// accessibility tree, the screen, the mouse or the keyboard. Tests always set it.
/// Synthetic events use a private event source and the session tap, so they do not
/// move the HID counters that `gui.input.count` reads. A rising count is physical input.
/// No private API is used here.
/// Live input is opt-in. With no fixture, the mutating methods (press, set_value, click, type, key,
/// scroll) act on the real OS only when OMNIS_GUI_LIVE is "1"; the launcher sets it for production.
/// Otherwise a non-dry-run call is E_UNSUPPORTED and posts nothing. Reads are unaffected.

private let guiMethods: Set<String> = [
  "gui.ax.find", "gui.ax.press", "gui.ax.set_value", "gui.ax.read_value",
  "gui.vision.screenshot", "gui.vision.click", "gui.vision.type", "gui.vision.key", "gui.vision.scroll",
  "gui.input.count",
]

private let guiMutating: Set<String> = [
  "gui.ax.press", "gui.ax.set_value", "gui.vision.click", "gui.vision.type", "gui.vision.key", "gui.vision.scroll",
]

private func guiLiveInputEnabled() -> Bool {
  guard let pointer = getenv("OMNIS_GUI_LIVE") else { return false }
  return String(cString: pointer) == "1"
}

func guiDispatch(method: String, params: [(String, JSON)], dryRun: Bool) -> JSON? {
  guard guiMethods.contains(method) else { return nil }
  let fixture: JSON?
  if let pointer = getenv("OMNIS_GUI_FIXTURE") {
    guard let loaded = guiLoadFixture(String(cString: pointer)) else {
      return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "gui fixture could not be read")
    }
    fixture = loaded
  } else {
    fixture = nil
    if GUILive.shared == nil {
      return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the macOS frameworks could not be loaded")
    }
  }
  if fixture == nil && !dryRun && guiMutating.contains(method) && !guiLiveInputEnabled() {
    return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "live GUI input is disabled (OMNIS_GUI_LIVE not set)")
  }
  let args: JSON = .object(params)
  if guiTargetsOmnis(method, args, fixture) {
    return guiError(dryRun: dryRun, code: "E_DENIED", explanation: "Omnis does not drive its own window")
  }
  switch method {
  case "gui.ax.find": return guiFind(args, dryRun, fixture)
  case "gui.ax.press": return guiPress(args, dryRun, fixture)
  case "gui.ax.set_value": return guiSetValue(args, dryRun, fixture)
  case "gui.ax.read_value": return guiReadValue(args, dryRun, fixture)
  case "gui.vision.screenshot": return guiScreenshot(args, dryRun, fixture)
  case "gui.vision.click": return guiClick(args, dryRun, fixture)
  case "gui.vision.type": return guiType(args, dryRun, fixture)
  case "gui.vision.key": return guiKey(args, dryRun, fixture)
  case "gui.vision.scroll": return guiScroll(args, dryRun, fixture)
  default: return guiInputCount(dryRun, fixture)
  }
}

// MARK: result builders

private func guiOk(dryRun: Bool, before: JSON, after: JSON, reason: String) -> JSON {
  .object([
    ("ok", .bool(true)), ("dry_run", .bool(dryRun)), ("before", before), ("after", after),
    ("undo_handle", .null), ("undo_unavailable_reason", .string(reason)),
  ])
}

private func guiError(dryRun: Bool, code: String, explanation: String) -> JSON {
  .object([
    ("ok", .bool(false)), ("dry_run", .bool(dryRun)), ("before", .null), ("after", .null),
    ("undo_handle", .null),
    ("undo_unavailable_reason", .string("the call failed before a reversible change was committed")),
    ("error", .object([("code", .string(code)), ("explanation", .string(explanation))])),
  ])
}

// MARK: param and fixture readers

private func guiString(_ object: JSON, _ key: String) -> String? {
  guard let value = object.field(key) else { return nil }
  if case .string(let text) = value { return text }
  return nil
}

private func guiNumber(_ object: JSON, _ key: String) -> Double? {
  guard let value = object.field(key) else { return nil }
  switch value {
  case .number(let text): return Double(text)
  case .string(let text): return Double(text)
  default: return nil
  }
}

private func guiLoadFixture(_ path: String) -> JSON? {
  guard let file = fopen(path, "rb") else { return nil }
  defer { fclose(file) }
  var bytes: [UInt8] = []
  var chunk = [UInt8](repeating: 0, count: 4096)
  while true {
    let count = fread(&chunk, 1, chunk.count, file)
    if count == 0 { break }
    bytes.append(contentsOf: chunk[0..<count])
    if bytes.count > 1_048_576 { return nil }
  }
  guard let text = utf8String(bytes), let json = parseJSON(text), case .object = json else { return nil }
  return json
}

private func guiElements(_ fixture: JSON) -> [JSON] {
  guard let list = fixture.field("elements"), case .array(let items) = list else { return [] }
  return items
}

private func guiDisplaySize(_ fixture: JSON?) -> (Double, Double) {
  if let fixture, let display = fixture.field("display") {
    return (guiNumber(display, "width") ?? 0, guiNumber(display, "height") ?? 0)
  }
  return guiLiveDisplaySize()
}

/// Permission gate shared by every method. Fixture mode reads the canned answer.
private func guiPermission(_ name: String, _ fixture: JSON?) -> Bool {
  if let fixture {
    guard let value = fixture.field(name), case .string(let text) = value else { return false }
    return text == "granted"
  }
  return guiLivePermission(name)
}

private func guiDenied(_ name: String, _ dryRun: Bool) -> JSON {
  let label = name == "accessibility" ? "Accessibility" : "Screen Recording"
  return guiError(dryRun: dryRun, code: "E_DENIED", explanation: "\(label) permission is not granted")
}

private func guiGone(_ dryRun: Bool) -> JSON {
  guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the element is no longer there")
}

// MARK: AX rung (T4)

private let guiReadOnly = "an accessibility read changes nothing"
private let guiNoUndo = "a synthetic GUI action has no inverse the helper can perform"

private func guiSummary(_ element: JSON) -> JSON {
  .object([
    ("ref", element.field("ref") ?? .null), ("role", element.field("role") ?? .null),
    ("title", element.field("title") ?? .null), ("enabled", element.field("enabled") ?? .bool(true)),
  ])
}

private func guiFixtureElement(_ fixture: JSON, _ ref: String) -> JSON? {
  guiElements(fixture).first(where: { guiString($0, "ref") == ref })
}

private func guiFind(_ args: JSON, _ dryRun: Bool, _ fixture: JSON?) -> JSON {
  guard guiPermission("accessibility", fixture) else { return guiDenied("accessibility", dryRun) }
  guard let app = guiString(args, "app"), !app.isEmpty else {
    return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "app (a bundle id) is required")
  }
  let role = guiString(args, "role")
  let title = guiString(args, "title")
  if role == nil && title == nil {
    return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "role or title is required")
  }
  let limit = max(1, min(50, Int(guiNumber(args, "limit") ?? 20)))
  var matches: [JSON] = []
  if let fixture {
    for element in guiElements(fixture) {
      if guiString(element, "app") != app { continue }
      if let role, guiString(element, "role") != role { continue }
      if let title, !(guiString(element, "title") ?? "").lowercased().contains(title.lowercased()) { continue }
      matches.append(guiSummary(element))
      if matches.count >= limit { break }
    }
  } else {
    guard let found = guiLiveFind(app: app, role: role, title: title, limit: limit) else {
      return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the app is not running")
    }
    matches = found
  }
  let after: JSON = .object([("matches", .array(matches)), ("count", .number(String(matches.count)))])
  return guiOk(dryRun: dryRun, before: .null, after: after, reason: guiReadOnly)
}

private func guiPress(_ args: JSON, _ dryRun: Bool, _ fixture: JSON?) -> JSON {
  guard guiPermission("accessibility", fixture) else { return guiDenied("accessibility", dryRun) }
  guard let ref = guiString(args, "ref") else {
    return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "ref is required")
  }
  let snapshot: JSON
  if let fixture {
    guard let element = guiFixtureElement(fixture, ref) else { return guiGone(dryRun) }
    if let enabled = element.field("enabled"), case .bool(false) = enabled {
      return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the element is not enabled")
    }
    snapshot = guiSummary(element)
  } else {
    guard let live = guiLiveSummary(ref) else { return guiGone(dryRun) }
    snapshot = live
    if !dryRun && !guiLivePress(ref) {
      return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the element does not accept a press")
    }
  }
  let after: JSON = .object([("pressed", .bool(!dryRun)), ("element", snapshot)])
  return guiOk(dryRun: dryRun, before: snapshot, after: after, reason: guiNoUndo)
}

/// Values can be secrets. Before and after carry a length and a digest, never the text.
private func guiDigest(_ text: String) -> JSON {
  var hash: UInt64 = 0xcbf29ce484222325
  for byte in text.utf8 { hash = (hash ^ UInt64(byte)) &* 0x100000001b3 }
  return .object([("length", .number(String(text.utf8.count))), ("digest", .string(String(hash, radix: 16)))])
}

private func guiSetValue(_ args: JSON, _ dryRun: Bool, _ fixture: JSON?) -> JSON {
  guard guiPermission("accessibility", fixture) else { return guiDenied("accessibility", dryRun) }
  guard let ref = guiString(args, "ref"), let value = guiString(args, "value") else {
    return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "ref and value are required")
  }
  var previous = ""
  var current = value
  if let fixture {
    guard let element = guiFixtureElement(fixture, ref) else { return guiGone(dryRun) }
    if let settable = element.field("settable"), case .bool(false) = settable {
      return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the element value is read-only")
    }
    previous = guiString(element, "value") ?? ""
  } else {
    guard guiLiveSummary(ref) != nil else { return guiGone(dryRun) }
    if !guiLiveSettable(ref) {
      return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the element value is read-only")
    }
    previous = guiLiveValue(ref) ?? ""
    if !dryRun {
      if !guiLiveSetValue(ref, value) {
        return guiError(dryRun: dryRun, code: "E_DENIED", explanation: "the app refused the new value")
      }
      current = guiLiveValue(ref) ?? ""
    }
  }
  return guiOk(dryRun: dryRun, before: guiDigest(previous), after: guiDigest(current), reason: "the prior value may be a secret, so it is not retained")
}

private func guiReadValue(_ args: JSON, _ dryRun: Bool, _ fixture: JSON?) -> JSON {
  guard guiPermission("accessibility", fixture) else { return guiDenied("accessibility", dryRun) }
  guard let ref = guiString(args, "ref") else {
    return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "ref is required")
  }
  let value: String
  if let fixture {
    guard let element = guiFixtureElement(fixture, ref) else { return guiGone(dryRun) }
    if guiString(element, "role") == "AXSecureTextField" {
      return guiError(dryRun: dryRun, code: "E_DENIED", explanation: "a secure field is not readable")
    }
    value = guiString(element, "value") ?? ""
  } else {
    guard let live = guiLiveSummary(ref) else { return guiGone(dryRun) }
    if guiString(live, "role") == "AXSecureTextField" {
      return guiError(dryRun: dryRun, code: "E_DENIED", explanation: "a secure field is not readable")
    }
    value = guiLiveValue(ref) ?? ""
  }
  return guiOk(dryRun: dryRun, before: .null, after: .object([("value", .string(value))]), reason: guiReadOnly)
}

// MARK: vision rung (T5)

private func guiScreenshot(_ args: JSON, _ dryRun: Bool, _ fixture: JSON?) -> JSON {
  guard guiPermission("screen_recording", fixture) else { return guiDenied("screen_recording", dryRun) }
  guard let path = guiString(args, "path"), path.hasPrefix("/") else {
    return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "an absolute output path is required")
  }
  let (width, height) = guiDisplaySize(fixture)
  if !dryRun && fixture == nil {
    if let failure = guiLiveCapture(path) {
      return guiError(dryRun: dryRun, code: "E_DENIED", explanation: failure)
    }
  }
  // A reference only. The image bytes stay in the file and never enter a result.
  let after: JSON = .object([
    ("path", .string(path)), ("width", .number(String(Int(width)))), ("height", .number(String(Int(height)))),
  ])
  return guiOk(dryRun: dryRun, before: .null, after: after, reason: "a capture changes nothing on screen")
}

private func guiClick(_ args: JSON, _ dryRun: Bool, _ fixture: JSON?) -> JSON {
  guard guiPermission("accessibility", fixture) else { return guiDenied("accessibility", dryRun) }
  let (width, height) = guiDisplaySize(fixture)
  guard let x = guiNumber(args, "x"), let y = guiNumber(args, "y"), x >= 0, y >= 0, x < width, y < height else {
    return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the point is outside the display")
  }
  if !dryRun && fixture == nil { guiLiveClick(x, y) }
  let after: JSON = .object([("x", .number(String(Int(x)))), ("y", .number(String(Int(y)))), ("clicked", .bool(!dryRun))])
  return guiOk(dryRun: dryRun, before: .null, after: after, reason: guiNoUndo)
}

private func guiType(_ args: JSON, _ dryRun: Bool, _ fixture: JSON?) -> JSON {
  guard guiPermission("accessibility", fixture) else { return guiDenied("accessibility", dryRun) }
  guard let text = guiString(args, "text"), !text.isEmpty, text.utf16.count <= 4_000 else {
    return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "text must be 1 to 4000 characters")
  }
  if !dryRun && fixture == nil { guiLiveType(text) }
  // The text itself never appears in a result: it can be a password.
  let after: JSON = .object([("characters", .number(String(text.utf16.count))), ("typed", .bool(!dryRun))])
  return guiOk(dryRun: dryRun, before: .null, after: after, reason: guiNoUndo)
}

private let guiKeyCodes: [String: UInt16] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12,
  "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23,
  "9": 25, "7": 26, "8": 28, "0": 29, "o": 31, "u": 32, "i": 34, "p": 35, "l": 37, "j": 38, "k": 40,
  "n": 45, "m": 46, "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "escape": 53, "esc": 53,
  "left": 123, "right": 124, "down": 125, "up": 126,
]

private let guiModifierNames: Set<String> = ["cmd", "command", "shift", "opt", "option", "alt", "ctrl", "control"]

private func guiKey(_ args: JSON, _ dryRun: Bool, _ fixture: JSON?) -> JSON {
  guard guiPermission("accessibility", fixture) else { return guiDenied("accessibility", dryRun) }
  guard let chord = guiString(args, "chord")?.lowercased() else {
    return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "chord is required")
  }
  var modifiers: [String] = []
  var code: UInt16?
  for part in chord.split(separator: "+").map(String.init) {
    if guiModifierNames.contains(part) {
      modifiers.append(part)
    } else if code == nil, let key = guiKeyCodes[part] {
      code = key
    } else {
      return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the chord names a key the helper does not know")
    }
  }
  guard let keyCode = code else {
    return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the chord has no key")
  }
  if !dryRun && fixture == nil { guiLiveKey(keyCode, modifiers) }
  return guiOk(dryRun: dryRun, before: .null, after: .object([("chord", .string(chord)), ("pressed", .bool(!dryRun))]), reason: guiNoUndo)
}

private func guiScroll(_ args: JSON, _ dryRun: Bool, _ fixture: JSON?) -> JSON {
  guard guiPermission("accessibility", fixture) else { return guiDenied("accessibility", dryRun) }
  let dx = guiNumber(args, "dx") ?? 0
  guard let dy = guiNumber(args, "dy"), abs(dy) <= 5_000, abs(dx) <= 5_000 else {
    return guiError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "dx and dy must be between -5000 and 5000")
  }
  if !dryRun && fixture == nil { guiLiveScroll(Int(dx), Int(dy)) }
  let after: JSON = .object([("dx", .number(String(Int(dx)))), ("dy", .number(String(Int(dy)))), ("scrolled", .bool(!dryRun))])
  return guiOk(dryRun: dryRun, before: .null, after: after, reason: guiNoUndo)
}

/// Monotonic count of physical key, button, move and scroll events. The TS lock polls
/// this for auto-yield: a rising count while it holds the lock is the user.
private func guiInputCount(_ dryRun: Bool, _ fixture: JSON?) -> JSON {
  let total: Double
  if let fixture { total = guiNumber(fixture, "input_count") ?? 0 } else { total = guiLiveInputCount() }
  let after: JSON = .object([("count", .number(String(Int(total))))])
  return guiOk(dryRun: dryRun, before: .null, after: after, reason: "reading the input counter changes nothing")
}

// MARK: live backend (never reached in fixture mode)

/// The frameworks the live calls need, loaded once. nil means one could not be loaded.
private struct GUILive {
  static let shared: GUILive? = GUILive.load()
  let ax: AXRuntime
  let cf: CF
  let cg: CGRuntime
  let oc: ObjCBridge

  private static func load() -> GUILive? {
    guard let ax = AXRuntime.shared, let cf = CF.shared, let cg = CGRuntime.shared, let oc = ObjCBridge.shared,
      Runtime.framework("AppKit", lazy: true) != nil
    else { return nil }
    return GUILive(ax: ax, cf: cf, cg: cg, oc: oc)
  }
}

/// Omnis never drives its own window. A GUI step could otherwise press Omnis's Confirm button, or send
/// Return to it while it is in front, and approve a waiting tier-3 action as if the user had clicked.
private let guiOmnisBundles: Set<String> = ["ai.omnis.shell"]
private let guiOmnisExecutables: Set<String> = ["omnis-shell", "Omnis"]
private let guiRefMethods: Set<String> = ["gui.ax.press", "gui.ax.set_value"]
private let guiInputMethods: Set<String> = ["gui.vision.click", "gui.vision.type", "gui.vision.key", "gui.vision.scroll"]

private func guiTargetsOmnis(_ method: String, _ args: JSON, _ fixture: JSON?) -> Bool {
  if method == "gui.ax.find" { return guiOmnisBundles.contains(guiString(args, "app") ?? "") }
  if guiRefMethods.contains(method) {
    guard let ref = guiString(args, "ref") else { return false }
    if let fixture { return guiOmnisBundles.contains(guiString(guiFixtureElement(fixture, ref) ?? .null, "app") ?? "") }
    guard let pid = Int32(ref.split(separator: ":", maxSplits: 1).first ?? "") else { return false }
    return guiLiveIsOmnis(pid)
  }
  if guiInputMethods.contains(method) {
    if let fixture { return guiOmnisBundles.contains(guiString(fixture, "frontmost") ?? "") }
    guard let live = GUILive.shared else { return false }
    let pool = live.oc.poolPush()
    defer { live.oc.poolPop(pool) }
    let workspace = live.oc.id(live.oc.cls("NSWorkspace"), "sharedWorkspace")
    guard let front = live.oc.id(workspace, "frontmostApplication") else { return false }
    return guiLiveIsOmnis(live.oc.int32(front, "processIdentifier"))
  }
  return false
}

private func guiLiveIsOmnis(_ pid: Int32) -> Bool {
  guard pid > 0, let live = GUILive.shared else { return false }
  let pool = live.oc.poolPush()
  defer { live.oc.poolPop(pool) }
  guard let app = live.oc.idInt(live.oc.cls("NSRunningApplication"), "runningApplicationWithProcessIdentifier:", Int(pid)) else {
    return false
  }
  if let bundle = live.oc.text(live.oc.id(app, "bundleIdentifier")), guiOmnisBundles.contains(bundle) { return true }
  if let url = live.oc.id(app, "executableURL"), let name = live.oc.text(live.oc.id(url, "lastPathComponent")) {
    return guiOmnisExecutables.contains(name)
  }
  return false
}

private func guiLiveDisplaySize() -> (Double, Double) { GUILive.shared?.cg.mainDisplaySize() ?? (0, 0) }

/// The permission probe in Permissions.swift (never prompts).
private func guiLivePermission(_ name: String) -> Bool {
  let permission: PermissionName = name == "accessibility" ? .accessibility : .screenRecording
  if case .state(let state) = readPermission(sourceFromProcess(), permission, target: nil) { return state == .granted }
  return false
}

private func guiLiveClick(_ x: Double, _ y: Double) { GUILive.shared?.cg.click(x: x, y: y) }

private func guiLiveType(_ text: String) { GUILive.shared?.cg.type(text) }

private func guiLiveKey(_ code: UInt16, _ modifiers: [String]) {
  var flags: UInt64 = 0
  for name in modifiers {
    switch name {
    case "cmd", "command": flags |= 0x10_0000
    case "shift": flags |= 0x2_0000
    case "opt", "option", "alt": flags |= 0x8_0000
    default: flags |= 0x4_0000
    }
  }
  GUILive.shared?.cg.key(code, flags: flags)
}

private func guiLiveScroll(_ dx: Int, _ dy: Int) { GUILive.shared?.cg.scroll(dx: dx, dy: dy) }

private func guiLiveInputCount() -> Double { GUILive.shared?.cg.inputCount() ?? 0 }

/// Returns nil on success, otherwise a short reason. The file is created with mode 0600.
private func guiLiveCapture(_ path: String) -> String? {
  guard let live = GUILive.shared, let png = live.cg.capturePNG() else { return "the screen could not be captured" }
  let fd = path.withCString { open($0, O_WRONLY | O_CREAT | O_TRUNC, 0o600) }
  if fd < 0 { return "the capture could not be saved" }
  defer { close(fd) }
  _ = fchmod(fd, 0o600)
  var offset = 0
  while offset < png.count {
    let count = png.withUnsafeBytes { raw -> Int in write(fd, raw.baseAddress!.advanced(by: offset), png.count - offset) }
    if count < 0 {
      if errno == EINTR { continue }
      return "the capture could not be saved"
    }
    offset += count
  }
  return nil
}

// MARK: AX elements

/// Copies an attribute. The caller owns (and must release) a non-nil result.
private func guiLiveCopy(_ live: GUILive, _ element: RawPtr, _ attribute: String) -> RawPtr? {
  guard let key = live.cf.string(attribute) else { return nil }
  defer { live.cf.release(key) }
  var value: RawPtr?
  return live.ax.copyAttribute(element, key, &value) == 0 ? value : nil
}

/// The children of an element, each retained. The caller releases every element.
private func guiLiveChildren(_ live: GUILive, _ element: RawPtr) -> [RawPtr] {
  guard let list = guiLiveCopy(live, element, "AXChildren") else { return [] }
  defer { live.cf.release(list) }
  var children: [RawPtr] = []
  for index in 0..<live.cf.arrayCount(list) {
    if let child = live.cf.arrayAt(list, index), let kept = live.cf.retain(child) { children.append(kept) }
  }
  return children
}

private func guiLiveString(_ live: GUILive, _ element: RawPtr, _ attribute: String) -> String? {
  guard let value = guiLiveCopy(live, element, attribute) else { return nil }
  defer { live.cf.release(value) }
  return live.cf.scalarText(value)
}

/// Runs `body` over the element a ref names. A ref is `pid:i.j.k`, the child index path from the app
/// root. It is only valid while the tree is unchanged, so every action re-resolves it and fails if it
/// moved. The element is released when `body` returns; nil means the ref no longer resolves.
private func guiLiveWith<T>(_ ref: String, _ body: (GUILive, RawPtr) -> T) -> T? {
  guard let live = GUILive.shared else { return nil }
  let halves = ref.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
  guard halves.count == 2, let pid = Int32(halves[0]), let root = live.ax.createApplication(pid) else { return nil }
  _ = live.ax.setTimeout(root, 2)
  var element = root
  for part in halves[1].split(separator: ".") {
    guard let index = Int(part) else {
      live.cf.release(element)
      return nil
    }
    let children = guiLiveChildren(live, element)
    live.cf.release(element)
    guard index >= 0, index < children.count else {
      children.forEach { live.cf.release($0) }
      return nil
    }
    for (position, child) in children.enumerated() where position != index { live.cf.release(child) }
    element = children[index]
  }
  defer { live.cf.release(element) }
  return body(live, element)
}

private func guiLiveDescribe(_ live: GUILive, _ element: RawPtr, _ ref: String) -> JSON {
  let title = guiLiveString(live, element, "AXTitle") ?? guiLiveString(live, element, "AXDescription") ?? ""
  return .object([
    ("ref", .string(ref)),
    ("role", .string(guiLiveString(live, element, "AXRole") ?? "")),
    ("title", .string(title)),
    ("enabled", .bool((guiLiveString(live, element, "AXEnabled") ?? "1") != "0")),
  ])
}

private func guiLiveSummary(_ ref: String) -> JSON? {
  guiLiveWith(ref) { live, element in guiLiveDescribe(live, element, ref) }
}

private func guiLivePress(_ ref: String) -> Bool {
  guiLiveWith(ref) { live, element in
    guard let action = live.cf.string("AXPress") else { return false }
    defer { live.cf.release(action) }
    return live.ax.perform(element, action) == 0
  } ?? false
}

private func guiLiveSettable(_ ref: String) -> Bool {
  guiLiveWith(ref) { live, element in
    guard let key = live.cf.string("AXValue") else { return false }
    defer { live.cf.release(key) }
    var settable: UInt8 = 0
    return live.ax.isSettable(element, key, &settable) == 0 && settable != 0
  } ?? false
}

private func guiLiveValue(_ ref: String) -> String? {
  guiLiveWith(ref) { live, element in guiLiveString(live, element, "AXValue") } ?? nil
}

private func guiLiveSetValue(_ ref: String, _ value: String) -> Bool {
  guiLiveWith(ref) { live, element in
    guard let key = live.cf.string("AXValue"), let text = live.cf.string(value) else { return false }
    defer {
      live.cf.release(key)
      live.cf.release(text)
    }
    return live.ax.setAttribute(element, key, text) == 0
  } ?? false
}

/// nil means the app is not running.
private func guiLiveFind(app: String, role: String?, title: String?, limit: Int) -> [JSON]? {
  guard let live = GUILive.shared else { return nil }
  let pool = live.oc.poolPush()
  defer { live.oc.poolPop(pool) }
  let running = live.oc.array(live.oc.id(live.oc.cls("NSRunningApplication"), "runningApplicationsWithBundleIdentifier:", live.oc.string(app)))
  guard let first = running.first else { return nil }
  let pid = live.oc.int32(first, "processIdentifier")
  guard let root = live.ax.createApplication(pid) else { return nil }
  _ = live.ax.setTimeout(root, 2)
  var results: [JSON] = []
  var held: [RawPtr] = [root]
  defer { held.forEach { live.cf.release($0) } }
  var queue: [(RawPtr, [Int])] = [(root, [])]
  var visited = 0
  while !queue.isEmpty && results.count < limit && visited < 5_000 {
    let (element, path) = queue.removeFirst()
    visited += 1
    let ref = "\(pid):" + path.map(String.init).joined(separator: ".")
    let summary = guiLiveDescribe(live, element, ref)
    let roleMatches = role == nil || guiString(summary, "role") == role
    let titleMatches = title == nil || (guiString(summary, "title") ?? "").lowercased().contains(title!.lowercased())
    if !path.isEmpty && roleMatches && titleMatches { results.append(summary) }
    if path.count < 8 {
      for (index, child) in guiLiveChildren(live, element).enumerated() {
        held.append(child)
        queue.append((child, path + [index]))
      }
    }
  }
  return results
}
