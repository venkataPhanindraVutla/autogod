import Darwin

/// Bridge.swift owns the dispatch switch. The integrator adds, in its `default:` branch:
///   if let owned = appsDispatch(method: method, params: params, dryRun: dryRun) { return owned }
/// `appsDispatch` returns nil for every method it does not own.
///
/// Methods: apps.inspect, apps.launch, apps.term, apps.kill, windows.inspect, windows.list,
/// windows.set_frame, windows.focus. KILL is tier 3 in the TypeScript group; the helper only
/// adds a floor: it never signals PID 0 or 1 or this process, and it only signals a process
/// that NSWorkspace lists as a running application.
///
/// The OS toolchain on the build machine cannot import Foundation, AppKit or ApplicationServices
/// (SDK/compiler mismatch), so every framework is loaded with dlopen and called through the
/// Objective-C runtime or its C entry points, as Permissions.swift does. Nothing is linked.
/// Private API used: `_AXUIElementGetWindow` (stable window numbers). If it is missing the window
/// methods return E_UNSUPPORTED; nothing else depends on it.
/// With OMNIS_APPS_FIXTURE set, a JSON file is the whole world and no OS call is made.

// MARK: - Dispatch

func appsDispatch(method: String, params: [(String, JSON)], dryRun: Bool) -> JSON? {
  switch method {
  case "apps.inspect", "apps.launch", "apps.term", "apps.kill",
    "windows.inspect", "windows.list", "windows.set_frame", "windows.focus":
    break
  default:
    return nil
  }
  let selected = appsBackend()
  guard let backend = selected.backend else {
    return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: selected.problem)
  }
  let pool = selected.live ? ObjCBridge.shared?.poolPush() : nil
  defer { if selected.live { ObjCBridge.shared?.poolPop(pool) } }
  let body = AppsParams(params)
  switch method {
  case "apps.inspect": return appsInspect(backend, body, dryRun)
  case "apps.launch": return appsChange(backend, body, dryRun, kind: .launch)
  case "apps.term": return appsChange(backend, body, dryRun, kind: .term)
  case "apps.kill": return appsChange(backend, body, dryRun, kind: .kill)
  case "windows.list": return windowsList(backend, dryRun)
  case "windows.inspect": return windowsInspect(backend, body, dryRun)
  case "windows.set_frame": return windowsSetFrame(backend, body, dryRun)
  default: return windowsFocus(backend, body, dryRun)
  }
}

// MARK: - Model

struct AppRec {
  var name: String
  var bundleId: String
  var path: String?
  var installed: Bool
  var running: Bool
  var pid: Int?
}

struct WinRec {
  var id: String
  var app: String
  var x: Int
  var y: Int
  var width: Int
  var height: Int
  var minimized: Bool
  var fullscreen: Bool
  var maximized: Bool
}

struct WinChange {
  var frame: (x: Int, y: Int, width: Int, height: Int)?
  var minimized: Bool?
  var fullscreen: Bool?
  var maximized: Bool?
  var focus = false
}

protocol AppsBackend {
  func accessibilityState() -> String
  func windowIdentityAvailable() -> Bool
  func findApp(name: String, bundleId: String?) -> AppRec
  func launch(_ app: AppRec) -> Bool
  func quit(_ app: AppRec) -> Bool
  func kill(_ app: AppRec) -> Bool
  func windows() -> [WinRec]
  func focusedWindowId() -> String?
  func apply(_ id: String, _ change: WinChange) -> Bool
}

private enum ChangeKind {
  case launch
  case term
  case kill
}

private struct AppsParams {
  let fields: [(String, JSON)]
  init(_ fields: [(String, JSON)]) { self.fields = fields }
  func string(_ key: String) -> String? {
    guard let value = fields.first(where: { $0.0 == key })?.1, case .string(let text) = value else { return nil }
    return text
  }
  func int(_ key: String) -> Int? {
    guard let text = string(key), let value = Double(text), value.isFinite, abs(value) <= 1_000_000 else { return nil }
    return Int(value.rounded())
  }
  func bool(_ key: String) -> Bool? {
    switch string(key) {
    case "true": return true
    case "false": return false
    default: return nil
    }
  }
}

// MARK: - Results

private func appsOk(dryRun: Bool, before: JSON, after: JSON, reason: String) -> JSON {
  .object([
    ("ok", .bool(true)),
    ("dry_run", .bool(dryRun)),
    ("before", before),
    ("after", after),
    ("undo_handle", .null),
    ("undo_unavailable_reason", .string(reason)),
  ])
}

private func appsFail(
  dryRun: Bool,
  code: String,
  explanation: String,
  before: JSON = .null,
  after: JSON = .null
) -> JSON {
  .object([
    ("ok", .bool(false)),
    ("dry_run", .bool(dryRun)),
    ("before", before),
    ("after", after),
    ("undo_handle", .null),
    ("undo_unavailable_reason", .string("the tool journal owns undo")),
    ("error", .object([("code", .string(code)), ("explanation", .string(explanation))])),
  ])
}

private let appsSchemaText = "arguments do not match the schema"
private let appsPlanReason = "dry run applies nothing"

private func jsonInt(_ value: Int) -> JSON { .number(String(value)) }

private func appNameOK(_ text: String) -> Bool {
  let scalars = Array(text.unicodeScalars)
  if scalars.isEmpty || scalars.count > 128 { return false }
  for (index, scalar) in scalars.enumerated() {
    let alnum = (scalar >= "A" && scalar <= "Z") || (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9")
    if index == 0 {
      if !alnum { return false }
    } else if !(alnum || scalar == " " || scalar == "." || scalar == "_" || scalar == "-") {
      return false
    }
  }
  return true
}

private func bundleOK(_ text: String) -> Bool {
  let scalars = Array(text.unicodeScalars)
  if scalars.isEmpty || scalars.count > 200 { return false }
  for (index, scalar) in scalars.enumerated() {
    let alnum = (scalar >= "A" && scalar <= "Z") || (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9")
    if index == 0 {
      if !alnum { return false }
    } else if !(alnum || scalar == "." || scalar == "-") {
      return false
    }
  }
  return true
}

private func windowJSON(_ window: WinRec, focused: Bool) -> JSON {
  .object([
    ("id", .string(window.id)),
    ("app", .string(window.app)),
    ("frame", .object([
      ("x", jsonInt(window.x)),
      ("y", jsonInt(window.y)),
      ("width", jsonInt(window.width)),
      ("height", jsonInt(window.height)),
    ])),
    ("minimized", .bool(window.minimized)),
    ("fullscreen", .bool(window.fullscreen)),
    ("maximized", .bool(window.maximized)),
    ("focused", .bool(focused)),
  ])
}

private func appSnapshot(_ backend: AppsBackend, _ app: AppRec) -> JSON {
  var windows: [JSON] = []
  if app.running && backend.accessibilityState() == "granted" && backend.windowIdentityAvailable() {
    let focusedId = backend.focusedWindowId()
    for window in backend.windows() where window.app == app.name && appNameOK(window.app) {
      windows.append(windowJSON(window, focused: window.id == focusedId))
      if windows.count >= 64 { break }
    }
  }
  let running = app.running && app.pid != nil
  return .object([
    ("installed", .bool(app.installed || running)),
    ("running", .bool(running)),
    ("pid", running ? jsonInt(app.pid ?? 0) : .null),
    ("windows", .array(windows)),
  ])
}

private func resolveApp(_ backend: AppsBackend, _ body: AppsParams) -> AppRec? {
  guard let name = body.string("app"), appNameOK(name) else { return nil }
  var bundle: String?
  if body.string("bundle_id") != nil {
    guard let text = body.string("bundle_id"), bundleOK(text) else { return nil }
    bundle = text
  }
  return backend.findApp(name: name, bundleId: bundle)
}

// MARK: - apps.*

private func appsInspect(_ backend: AppsBackend, _ body: AppsParams, _ dryRun: Bool) -> JSON {
  guard let app = resolveApp(backend, body) else {
    return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: appsSchemaText)
  }
  let snapshot = appSnapshot(backend, app)
  return appsOk(dryRun: dryRun, before: snapshot, after: snapshot, reason: "an application read changes nothing")
}

private func appsChange(_ backend: AppsBackend, _ body: AppsParams, _ dryRun: Bool, kind: ChangeKind) -> JSON {
  guard let app = resolveApp(backend, body) else {
    return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: appsSchemaText)
  }
  let before = appSnapshot(backend, app)
  if !app.installed && !app.running {
    return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the application is not installed", before: before)
  }
  switch kind {
  case .launch:
    if app.running { return appsOk(dryRun: dryRun, before: before, after: before, reason: "the application is already running") }
  case .term, .kill:
    if !app.running { return appsOk(dryRun: dryRun, before: before, after: before, reason: "the application is not running") }
  }
  if kind == .kill {
    // Floor under the tier-3 gate in TypeScript: never PID 0 or 1, never this process, and only
    // a process the OS lists as a running application (a pid the lookup could not attribute is refused).
    guard let pid = app.pid, pid > 1, pid != Int(getpid()) else {
      return appsFail(
        dryRun: dryRun,
        code: "E_DENIED",
        explanation: "the process cannot be attributed to a running application",
        before: before
      )
    }
  }
  if dryRun {
    let label = kind == .launch ? "launch" : (kind == .term ? "quit" : "kill")
    return appsOk(
      dryRun: true,
      before: before,
      after: .object([("planned", .string(label)), ("app", .string(app.name))]),
      reason: appsPlanReason
    )
  }
  let done: Bool
  switch kind {
  case .launch: done = backend.launch(app)
  case .term: done = backend.quit(app)
  case .kill: done = backend.kill(app)
  }
  // The result is a read of the OS after the change, never the requested value.
  let reread = backend.findApp(name: app.name, bundleId: app.bundleId.isEmpty ? nil : app.bundleId)
  let after = appSnapshot(backend, reread)
  if !done {
    let text = kind == .launch
      ? "the application did not start before the deadline"
      : "the application did not quit before the deadline"
    return appsFail(dryRun: false, code: "E_TIMEOUT", explanation: text, before: before, after: after)
  }
  return appsOk(
    dryRun: false,
    before: before,
    after: after,
    reason: kind == .kill ? "SIGKILL cannot be undone" : "the tool journal owns undo"
  )
}

// MARK: - windows.*

private func windowsGate(_ backend: AppsBackend, _ dryRun: Bool) -> JSON? {
  let state = backend.accessibilityState()
  if state != "granted" {
    return appsFail(dryRun: dryRun, code: "E_DENIED", explanation: "Accessibility is \(state == "restricted" ? "restricted" : (state == "not_determined" ? "not granted" : "denied"))")
  }
  if !backend.windowIdentityAvailable() {
    return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "window identity is not available on this macOS")
  }
  return nil
}

private func windowsList(_ backend: AppsBackend, _ dryRun: Bool) -> JSON {
  if let refused = windowsGate(backend, dryRun) { return refused }
  let focusedId = backend.focusedWindowId()
  var items: [JSON] = []
  for window in backend.windows() where appNameOK(window.app) {
    items.append(windowJSON(window, focused: window.id == focusedId))
    if items.count >= 64 { break }
  }
  let after: JSON = .object([("windows", .array(items)), ("focused_id", focusedId.map(JSON.string) ?? .null)])
  return appsOk(dryRun: dryRun, before: after, after: after, reason: "a window list changes nothing")
}

private func findWindow(_ backend: AppsBackend, _ id: String) -> WinRec? {
  backend.windows().first(where: { $0.id == id })
}

private func windowsInspect(_ backend: AppsBackend, _ body: AppsParams, _ dryRun: Bool) -> JSON {
  if let refused = windowsGate(backend, dryRun) { return refused }
  guard let id = body.string("window_id") else {
    return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: appsSchemaText)
  }
  guard let window = findWindow(backend, id), appNameOK(window.app) else {
    return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the window does not exist")
  }
  let focusedId = backend.focusedWindowId()
  let after: JSON = .object([
    ("window", windowJSON(window, focused: window.id == focusedId)),
    ("focused_id", focusedId.map(JSON.string) ?? .null),
  ])
  return appsOk(dryRun: dryRun, before: after, after: after, reason: "a window read changes nothing")
}

private func applyWindow(_ backend: AppsBackend, _ id: String, _ change: WinChange, _ dryRun: Bool, planned: WinRec) -> JSON {
  guard let current = findWindow(backend, id) else {
    return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the window does not exist")
  }
  let focusedBefore = backend.focusedWindowId()
  let before = windowJSON(current, focused: current.id == focusedBefore)
  if dryRun {
    return appsOk(
      dryRun: true,
      before: before,
      after: windowJSON(planned, focused: change.focus || current.id == focusedBefore),
      reason: appsPlanReason
    )
  }
  let applied = backend.apply(id, change)
  guard let reread = findWindow(backend, id) else {
    return appsFail(dryRun: false, code: "E_PARTIAL", explanation: "the window changed or closed during the change", before: before)
  }
  let after = windowJSON(reread, focused: reread.id == backend.focusedWindowId())
  if !applied {
    return appsFail(dryRun: false, code: "E_DENIED", explanation: "the window refused the change", before: before, after: after)
  }
  return appsOk(dryRun: false, before: before, after: after, reason: "the tool journal owns undo")
}

private func windowsSetFrame(_ backend: AppsBackend, _ body: AppsParams, _ dryRun: Bool) -> JSON {
  if let refused = windowsGate(backend, dryRun) { return refused }
  guard let id = body.string("window_id"), let x = body.int("x"), let y = body.int("y"),
    let width = body.int("width"), let height = body.int("height"), width > 0, height > 0
  else {
    return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: appsSchemaText)
  }
  let minimized = body.bool("minimized") ?? false
  let fullscreen = body.bool("fullscreen") ?? false
  let maximized = body.bool("maximized") ?? false
  var change = WinChange()
  change.frame = (x, y, width, height)
  change.minimized = minimized
  change.fullscreen = fullscreen
  change.maximized = maximized
  change.focus = body.bool("focused") ?? false
  guard let current = findWindow(backend, id) else {
    return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the window does not exist")
  }
  var planned = current
  planned.x = x
  planned.y = y
  planned.width = width
  planned.height = height
  planned.minimized = minimized
  planned.fullscreen = fullscreen
  planned.maximized = maximized
  return applyWindow(backend, id, change, dryRun, planned: planned)
}

private func windowsFocus(_ backend: AppsBackend, _ body: AppsParams, _ dryRun: Bool) -> JSON {
  if let refused = windowsGate(backend, dryRun) { return refused }
  guard let id = body.string("window_id"), let action = body.string("action") else {
    return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: appsSchemaText)
  }
  guard let current = findWindow(backend, id) else {
    return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the window does not exist")
  }
  var change = WinChange()
  var planned = current
  switch action {
  case "focus":
    change.focus = true
    change.minimized = false
    planned.minimized = false
  case "minimize":
    change.minimized = true
    planned.minimized = true
  case "restore":
    change.minimized = false
    change.fullscreen = false
    change.maximized = false
    planned.minimized = false
    planned.fullscreen = false
    planned.maximized = false
  case "maximize", "fullscreen":
    guard let x = body.int("x"), let y = body.int("y"), let width = body.int("width"), let height = body.int("height"),
      width > 0, height > 0
    else {
      return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: appsSchemaText)
    }
    change.frame = (x, y, width, height)
    change.minimized = false
    change.fullscreen = action == "fullscreen"
    change.maximized = action == "maximize"
    planned.x = x
    planned.y = y
    planned.width = width
    planned.height = height
    planned.minimized = false
    planned.fullscreen = action == "fullscreen"
    planned.maximized = action == "maximize"
  default:
    return appsFail(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: appsSchemaText)
  }
  return applyWindow(backend, id, change, dryRun, planned: planned)
}

// MARK: - Backend selection

private struct Selection {
  var backend: AppsBackend?
  var live: Bool
  var problem: String
}

private var cachedFixture: FixtureApps?
private var cachedFixturePath: String?

private func appsBackend() -> Selection {
  if let pointer = getenv("OMNIS_APPS_FIXTURE") {
    let path = String(cString: pointer)
    if cachedFixturePath == path, let fixture = cachedFixture { return Selection(backend: fixture, live: false, problem: "") }
    guard let fixture = FixtureApps.load(path) else {
      return Selection(backend: nil, live: false, problem: "apps fixture could not be read")
    }
    cachedFixture = fixture
    cachedFixturePath = path
    return Selection(backend: fixture, live: false, problem: "")
  }
  guard let live = LiveApps.shared else {
    return Selection(backend: nil, live: true, problem: "the macOS application services could not be loaded")
  }
  return Selection(backend: live, live: true, problem: "")
}

// MARK: - Fixture backend

/// Fixture shape: {"accessibility":"granted","apps":[{"name","bundle_id","installed","running","pid"}],
/// "windows":[{"id","app","frame":{"x","y","width","height"},"minimized","fullscreen","maximized"}],
/// "focused_id": "<id>"|null}. State lives in memory for the life of the helper process.
final class FixtureApps: AppsBackend {
  var accessibility: String
  var apps: [AppRec]
  var wins: [WinRec]
  var focused: String?
  var nextPid = 4000

  init(accessibility: String, apps: [AppRec], wins: [WinRec], focused: String?) {
    self.accessibility = accessibility
    self.apps = apps
    self.wins = wins
    self.focused = focused
  }

  static func load(_ path: String) -> FixtureApps? {
    guard let bytes = readFileBytes(path, maxBytes: 1_048_576), let text = utf8String(bytes), let json = parseJSON(text),
      case .object = json
    else { return nil }
    var apps: [AppRec] = []
    if let list = json.field("apps"), case .array(let items) = list {
      for item in items {
        guard let name = fixtureString(item, "name") else { return nil }
        let pid = fixtureInt(item, "pid")
        apps.append(AppRec(
          name: name,
          bundleId: fixtureString(item, "bundle_id") ?? "",
          path: nil,
          installed: fixtureBool(item, "installed") ?? true,
          running: fixtureBool(item, "running") ?? false,
          pid: pid
        ))
      }
    }
    var wins: [WinRec] = []
    if let list = json.field("windows"), case .array(let items) = list {
      for item in items {
        guard let id = fixtureString(item, "id"), let app = fixtureString(item, "app"), let frame = item.field("frame"),
          let x = fixtureInt(frame, "x"), let y = fixtureInt(frame, "y"),
          let width = fixtureInt(frame, "width"), let height = fixtureInt(frame, "height")
        else { return nil }
        wins.append(WinRec(
          id: id,
          app: app,
          x: x,
          y: y,
          width: width,
          height: height,
          minimized: fixtureBool(item, "minimized") ?? false,
          fullscreen: fixtureBool(item, "fullscreen") ?? false,
          maximized: fixtureBool(item, "maximized") ?? false
        ))
      }
    }
    return FixtureApps(
      accessibility: fixtureString(json, "accessibility") ?? "granted",
      apps: apps,
      wins: wins,
      focused: fixtureString(json, "focused_id")
    )
  }

  func accessibilityState() -> String { accessibility }
  func windowIdentityAvailable() -> Bool { true }

  func findApp(name: String, bundleId: String?) -> AppRec {
    let lowered = name.lowercased()
    if let found = apps.first(where: { bundleId != nil ? $0.bundleId == bundleId : $0.name.lowercased() == lowered }) {
      return found
    }
    return AppRec(name: name, bundleId: bundleId ?? "", path: nil, installed: false, running: false, pid: nil)
  }

  func launch(_ app: AppRec) -> Bool {
    guard let index = apps.firstIndex(where: { $0.name == app.name }) else { return false }
    apps[index].running = true
    apps[index].pid = nextPid
    nextPid += 1
    return true
  }

  func quit(_ app: AppRec) -> Bool {
    guard let index = apps.firstIndex(where: { $0.name == app.name }) else { return false }
    apps[index].running = false
    apps[index].pid = nil
    wins.removeAll(where: { $0.app == app.name })
    return true
  }

  func kill(_ app: AppRec) -> Bool { quit(app) }

  func windows() -> [WinRec] { wins }
  func focusedWindowId() -> String? { focused }

  func apply(_ id: String, _ change: WinChange) -> Bool {
    guard let index = wins.firstIndex(where: { $0.id == id }) else { return false }
    if let frame = change.frame {
      wins[index].x = frame.x
      wins[index].y = frame.y
      wins[index].width = frame.width
      wins[index].height = frame.height
    }
    if let value = change.minimized { wins[index].minimized = value }
    if let value = change.fullscreen { wins[index].fullscreen = value }
    if let value = change.maximized { wins[index].maximized = value }
    if change.focus {
      focused = id
    } else if change.minimized == true && focused == id {
      focused = nil
    }
    return true
  }
}

private func fixtureString(_ json: JSON, _ key: String) -> String? {
  guard let value = json.field(key), case .string(let text) = value else { return nil }
  return text
}

private func fixtureBool(_ json: JSON, _ key: String) -> Bool? {
  guard let value = json.field(key), case .bool(let flag) = value else { return nil }
  return flag
}

private func fixtureInt(_ json: JSON, _ key: String) -> Int? {
  guard let value = json.field(key), case .number(let digits) = value, let number = Double(digits), number.isFinite else {
    return nil
  }
  return Int(number.rounded())
}

func readFileBytes(_ path: String, maxBytes: Int) -> [UInt8]? {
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

// MARK: - Objective-C runtime shim (shared with Utilities.swift)

typealias RawPtr = UnsafeMutableRawPointer

final class ObjCBridge {
  static let shared: ObjCBridge? = ObjCBridge.load()

  private let getClass: @convention(c) (UnsafePointer<CChar>) -> RawPtr?
  private let register: @convention(c) (UnsafePointer<CChar>) -> RawPtr
  private let push: @convention(c) () -> RawPtr?
  private let pop: @convention(c) (RawPtr?) -> Void
  private let msg: RawPtr
  private var selectors: [String: RawPtr] = [:]

  private init(
    getClass: @escaping @convention(c) (UnsafePointer<CChar>) -> RawPtr?,
    register: @escaping @convention(c) (UnsafePointer<CChar>) -> RawPtr,
    push: @escaping @convention(c) () -> RawPtr?,
    pop: @escaping @convention(c) (RawPtr?) -> Void,
    msg: RawPtr
  ) {
    self.getClass = getClass
    self.register = register
    self.push = push
    self.pop = pop
    self.msg = msg
  }

  private static func load() -> ObjCBridge? {
    guard let objc = dlopen("/usr/lib/libobjc.A.dylib", RTLD_LAZY),
      dlopen("/System/Library/Frameworks/AppKit.framework/AppKit", RTLD_LAZY) != nil,
      let getClassSym = dlsym(objc, "objc_getClass"),
      let selSym = dlsym(objc, "sel_registerName"),
      let msgSym = dlsym(objc, "objc_msgSend"),
      let pushSym = dlsym(objc, "objc_autoreleasePoolPush"),
      let popSym = dlsym(objc, "objc_autoreleasePoolPop")
    else { return nil }
    return ObjCBridge(
      getClass: unsafeBitCast(getClassSym, to: (@convention(c) (UnsafePointer<CChar>) -> RawPtr?).self),
      register: unsafeBitCast(selSym, to: (@convention(c) (UnsafePointer<CChar>) -> RawPtr).self),
      push: unsafeBitCast(pushSym, to: (@convention(c) () -> RawPtr?).self),
      pop: unsafeBitCast(popSym, to: (@convention(c) (RawPtr?) -> Void).self),
      msg: msgSym
    )
  }

  func poolPush() -> RawPtr? { push() }
  func poolPop(_ pool: RawPtr?) { pop(pool) }

  func cls(_ name: String) -> RawPtr? { getClass(name) }

  func sel(_ name: String) -> RawPtr {
    if let cached = selectors[name] { return cached }
    let value = register(name)
    selectors[name] = value
    return value
  }

  func id(_ o: RawPtr?, _ s: String) -> RawPtr? {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr) -> RawPtr?).self)(o, sel(s))
  }
  func id(_ o: RawPtr?, _ s: String, _ a: RawPtr?) -> RawPtr? {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, RawPtr?) -> RawPtr?).self)(o, sel(s), a)
  }
  func id(_ o: RawPtr?, _ s: String, _ a: RawPtr?, _ b: RawPtr?) -> RawPtr? {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, RawPtr?, RawPtr?) -> RawPtr?).self)(o, sel(s), a, b)
  }
  func id(_ o: RawPtr?, _ s: String, _ a: RawPtr?, _ b: RawPtr?, _ c: RawPtr?) -> RawPtr? {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, RawPtr?, RawPtr?, RawPtr?) -> RawPtr?).self)(o, sel(s), a, b, c)
  }
  func idInt(_ o: RawPtr?, _ s: String, _ a: Int) -> RawPtr? {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, Int) -> RawPtr?).self)(o, sel(s), a)
  }
  func idIntId(_ o: RawPtr?, _ s: String, _ a: Int, _ b: RawPtr?) -> RawPtr? {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, Int, RawPtr?) -> RawPtr?).self)(o, sel(s), a, b)
  }
  func idDouble(_ o: RawPtr?, _ s: String, _ a: Double) -> RawPtr? {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, Double) -> RawPtr?).self)(o, sel(s), a)
  }
  func int(_ o: RawPtr?, _ s: String) -> Int {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr) -> Int).self)(o, sel(s))
  }
  func int(_ o: RawPtr?, _ s: String, _ a: Int) -> Int {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, Int) -> Int).self)(o, sel(s), a)
  }
  func int32(_ o: RawPtr?, _ s: String) -> Int32 {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr) -> Int32).self)(o, sel(s))
  }
  func bool(_ o: RawPtr?, _ s: String) -> Bool {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr) -> Bool).self)(o, sel(s))
  }
  func bool(_ o: RawPtr?, _ s: String, _ a: RawPtr?) -> Bool {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, RawPtr?) -> Bool).self)(o, sel(s), a)
  }
  func double(_ o: RawPtr?, _ s: String) -> Double {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr) -> Double).self)(o, sel(s))
  }
  func void(_ o: RawPtr?, _ s: String) {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr) -> Void).self)(o, sel(s))
  }
  func void(_ o: RawPtr?, _ s: String, _ a: RawPtr?) {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, RawPtr?) -> Void).self)(o, sel(s), a)
  }
  func void(_ o: RawPtr?, _ s: String, int a: Int) {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, Int) -> Void).self)(o, sel(s), a)
  }
  func bool(_ o: RawPtr?, _ s: String, _ a: RawPtr?, _ b: RawPtr?) -> Bool {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, RawPtr?, RawPtr?) -> Bool).self)(o, sel(s), a, b)
  }
  /// saveEvent:span:commit:error: and removeEvent:span:commit:error:. The error out-parameter is nil.
  func boolSpan(_ o: RawPtr?, _ s: String, _ a: RawPtr?, span: Int, commit: Bool) -> Bool {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, RawPtr?, Int, Bool, RawPtr?) -> Bool).self)(o, sel(s), a, span, commit, nil)
  }
  /// saveReminder:commit:error: and removeReminder:commit:error:.
  func boolCommit(_ o: RawPtr?, _ s: String, _ a: RawPtr?, commit: Bool) -> Bool {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, RawPtr?, Bool, RawPtr?) -> Bool).self)(o, sel(s), a, commit, nil)
  }
  func voidAccess(_ o: RawPtr?, _ s: String, _ block: @escaping @convention(block) (Bool, RawPtr?) -> Void) {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, @convention(block) (Bool, RawPtr?) -> Void) -> Void).self)(o, sel(s), block)
  }
  func voidAccess(_ o: RawPtr?, _ s: String, int: Int, _ block: @escaping @convention(block) (Bool, RawPtr?) -> Void) {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, Int, @convention(block) (Bool, RawPtr?) -> Void) -> Void).self)(o, sel(s), int, block)
  }
  func idFetch(_ o: RawPtr?, _ s: String, _ a: RawPtr?, _ block: @escaping @convention(block) (RawPtr?) -> Void) -> RawPtr? {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, RawPtr?, @convention(block) (RawPtr?) -> Void) -> RawPtr?).self)(o, sel(s), a, block)
  }
  func responds(_ o: RawPtr?, _ s: String) -> Bool { bool(o, "respondsToSelector:", sel(s)) }

  /// NSString from Swift text. Autoreleased into the current pool.
  func string(_ text: String) -> RawPtr? {
    text.withCString { id(cls("NSString"), "stringWithUTF8String:", UnsafeMutableRawPointer(mutating: $0)) }
  }

  /// Swift text from an NSString.
  func text(_ o: RawPtr?) -> String? {
    guard let o, let pointer = unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr) -> UnsafePointer<CChar>?).self)(o, sel("UTF8String")) else {
      return nil
    }
    return String(cString: pointer)
  }

  func array(_ o: RawPtr?) -> [RawPtr] {
    guard let o else { return [] }
    let count = int(o, "count")
    var items: [RawPtr] = []
    var index = 0
    while index < count {
      if let item = idInt(o, "objectAtIndex:", index) { items.append(item) }
      index += 1
    }
    return items
  }
}

/// Runs a command with an absolute path, an optional stdin text and a deadline. Status 127 is
/// "could not run"; 124 is "killed at the deadline".
func helperRunCommand(_ argv: [String], stdin: String? = nil, timeoutMs: Int = 10_000) -> (status: Int32, stdout: String) {
  guard let path = argv.first, path.hasPrefix("/") else { return (127, "") }
  var out = [Int32](repeating: 0, count: 2)
  var inn = [Int32](repeating: 0, count: 2)
  if pipe(&out) != 0 { return (127, "") }
  if pipe(&inn) != 0 {
    close(out[0])
    close(out[1])
    return (127, "")
  }
  var actions: posix_spawn_file_actions_t?
  if posix_spawn_file_actions_init(&actions) != 0 {
    for fd in out + inn { close(fd) }
    return (127, "")
  }
  defer { posix_spawn_file_actions_destroy(&actions) }
  let devnull = open("/dev/null", O_WRONLY)
  let prepared = posix_spawn_file_actions_adddup2(&actions, out[1], STDOUT_FILENO) == 0
    && posix_spawn_file_actions_adddup2(&actions, inn[0], STDIN_FILENO) == 0
    && (devnull < 0 || posix_spawn_file_actions_adddup2(&actions, devnull, STDERR_FILENO) == 0)
    && posix_spawn_file_actions_addclose(&actions, out[0]) == 0
    && posix_spawn_file_actions_addclose(&actions, out[1]) == 0
    && posix_spawn_file_actions_addclose(&actions, inn[0]) == 0
    && posix_spawn_file_actions_addclose(&actions, inn[1]) == 0
    && (devnull < 0 || posix_spawn_file_actions_addclose(&actions, devnull) == 0)
  if !prepared {
    for fd in out + inn { close(fd) }
    if devnull >= 0 { close(devnull) }
    return (127, "")
  }
  var pid: pid_t = 0
  let spawned: Int32 = path.withCString { pathPointer in
    var pointers: [UnsafeMutablePointer<CChar>?] = argv.map { strdup($0) }
    defer { pointers.forEach { free($0) } }
    pointers.append(nil)
    return pointers.withUnsafeMutableBufferPointer { buffer in
      posix_spawn(&pid, pathPointer, &actions, nil, buffer.baseAddress, environ)
    }
  }
  close(out[1])
  close(inn[0])
  if devnull >= 0 { close(devnull) }
  if spawned != 0 {
    close(out[0])
    close(inn[1])
    return (127, "")
  }
  if let stdin {
    let bytes = Array(stdin.utf8)
    var offset = 0
    while offset < bytes.count {
      let count = bytes.withUnsafeBytes { raw -> Int in
        write(inn[1], raw.baseAddress!.advanced(by: offset), bytes.count - offset)
      }
      if count < 0 {
        if errno == EINTR { continue }
        break
      }
      offset += count
    }
  }
  close(inn[1])
  var collected: [UInt8] = []
  var buffer = [UInt8](repeating: 0, count: 4096)
  var timedOut = false
  let deadline = monotonicMs() + timeoutMs
  while true {
    let remaining = deadline - monotonicMs()
    if remaining <= 0 {
      timedOut = true
      break
    }
    var descriptor = pollfd(fd: out[0], events: Int16(POLLIN), revents: 0)
    let ready = poll(&descriptor, 1, Int32(min(remaining, 1_000)))
    if ready < 0 {
      if errno == EINTR { continue }
      break
    }
    if ready == 0 { continue }
    let count = buffer.withUnsafeMutableBytes { raw -> Int in read(out[0], raw.baseAddress!, raw.count) }
    if count < 0 {
      if errno == EINTR { continue }
      break
    }
    if count == 0 { break }
    if collected.count + count > 400_000 { break }
    collected.append(contentsOf: buffer[0..<count])
  }
  close(out[0])
  if timedOut { _ = Darwin.kill(pid, SIGKILL) }
  var waitStatus: Int32 = 0
  while waitpid(pid, &waitStatus, 0) < 0 && errno == EINTR {}
  if timedOut { return (124, "") }
  let exited = waitStatus & 0x7f == 0
  return (exited ? (waitStatus >> 8) & 0xff : 127, utf8String(collected) ?? "")
}

func monotonicMs() -> Int {
  var spec = timespec()
  clock_gettime(CLOCK_MONOTONIC, &spec)
  return Int(spec.tv_sec) * 1000 + Int(spec.tv_nsec) / 1_000_000
}

// MARK: - Live backend (NSWorkspace, NSRunningApplication, AXUIElement)

private struct Rect4 {
  var x: Double
  var y: Double
  var width: Double
  var height: Double
}

private struct RunningApp {
  var object: RawPtr
  var pid: Int
  var name: String
  var bundleId: String
  var regular: Bool
}

final class LiveApps: AppsBackend {
  static let shared: LiveApps? = LiveApps.load()

  private let oc: ObjCBridge
  private let trusted: @convention(c) () -> Bool
  private let appCreate: @convention(c) (Int32) -> RawPtr?
  private let copyAttr: @convention(c) (RawPtr, RawPtr, UnsafeMutablePointer<RawPtr?>) -> Int32
  private let setAttr: @convention(c) (RawPtr, RawPtr, RawPtr) -> Int32
  private let perform: @convention(c) (RawPtr, RawPtr) -> Int32
  private let valueCreate: @convention(c) (UInt32, UnsafeRawPointer) -> RawPtr?
  private let valueGet: @convention(c) (RawPtr, UInt32, UnsafeMutableRawPointer) -> Bool
  private let windowNumber: (@convention(c) (RawPtr, UnsafeMutablePointer<UInt32>) -> Int32)?
  private let cfString: @convention(c) (RawPtr?, UnsafePointer<CChar>, UInt32) -> RawPtr?
  private let cfRelease: @convention(c) (RawPtr) -> Void
  private let arrayCount: @convention(c) (RawPtr) -> Int
  private let arrayAt: @convention(c) (RawPtr, Int) -> RawPtr?
  private let boolValue: @convention(c) (RawPtr) -> Bool
  private let equal: @convention(c) (RawPtr, RawPtr) -> Bool
  private let typeOf: @convention(c) (RawPtr) -> UInt
  private let boolType: @convention(c) () -> UInt
  private let runLoop: @convention(c) (RawPtr?, Double, UInt8) -> Int32
  private let runLoopMode: RawPtr?
  private let kTrue: RawPtr
  private let kFalse: RawPtr
  private var strings: [String: RawPtr] = [:]
  /// Windows this helper maximized, with the frame it set. A window is reported maximized only
  /// while its frame still equals that frame; macOS has no public "maximized" flag.
  private var maximizedFrames: [String: [Int]] = [:]

  private init(
    oc: ObjCBridge,
    trusted: @escaping @convention(c) () -> Bool,
    appCreate: @escaping @convention(c) (Int32) -> RawPtr?,
    copyAttr: @escaping @convention(c) (RawPtr, RawPtr, UnsafeMutablePointer<RawPtr?>) -> Int32,
    setAttr: @escaping @convention(c) (RawPtr, RawPtr, RawPtr) -> Int32,
    perform: @escaping @convention(c) (RawPtr, RawPtr) -> Int32,
    valueCreate: @escaping @convention(c) (UInt32, UnsafeRawPointer) -> RawPtr?,
    valueGet: @escaping @convention(c) (RawPtr, UInt32, UnsafeMutableRawPointer) -> Bool,
    windowNumber: (@convention(c) (RawPtr, UnsafeMutablePointer<UInt32>) -> Int32)?,
    cfString: @escaping @convention(c) (RawPtr?, UnsafePointer<CChar>, UInt32) -> RawPtr?,
    cfRelease: @escaping @convention(c) (RawPtr) -> Void,
    arrayCount: @escaping @convention(c) (RawPtr) -> Int,
    arrayAt: @escaping @convention(c) (RawPtr, Int) -> RawPtr?,
    boolValue: @escaping @convention(c) (RawPtr) -> Bool,
    equal: @escaping @convention(c) (RawPtr, RawPtr) -> Bool,
    typeOf: @escaping @convention(c) (RawPtr) -> UInt,
    boolType: @escaping @convention(c) () -> UInt,
    runLoop: @escaping @convention(c) (RawPtr?, Double, UInt8) -> Int32,
    runLoopMode: RawPtr?,
    kTrue: RawPtr,
    kFalse: RawPtr
  ) {
    self.oc = oc
    self.trusted = trusted
    self.appCreate = appCreate
    self.copyAttr = copyAttr
    self.setAttr = setAttr
    self.perform = perform
    self.valueCreate = valueCreate
    self.valueGet = valueGet
    self.windowNumber = windowNumber
    self.cfString = cfString
    self.cfRelease = cfRelease
    self.arrayCount = arrayCount
    self.arrayAt = arrayAt
    self.boolValue = boolValue
    self.equal = equal
    self.typeOf = typeOf
    self.boolType = boolType
    self.runLoop = runLoop
    self.runLoopMode = runLoopMode
    self.kTrue = kTrue
    self.kFalse = kFalse
  }

  private static func load() -> LiveApps? {
    guard let oc = ObjCBridge.shared,
      let services = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY),
      let core = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", RTLD_LAZY),
      let trustedSym = dlsym(services, "AXIsProcessTrusted"),
      let createSym = dlsym(services, "AXUIElementCreateApplication"),
      let copySym = dlsym(services, "AXUIElementCopyAttributeValue"),
      let setSym = dlsym(services, "AXUIElementSetAttributeValue"),
      let performSym = dlsym(services, "AXUIElementPerformAction"),
      let valueCreateSym = dlsym(services, "AXValueCreate"),
      let valueGetSym = dlsym(services, "AXValueGetValue"),
      let stringSym = dlsym(core, "CFStringCreateWithCString"),
      let releaseSym = dlsym(core, "CFRelease"),
      let countSym = dlsym(core, "CFArrayGetCount"),
      let atSym = dlsym(core, "CFArrayGetValueAtIndex"),
      let boolSym = dlsym(core, "CFBooleanGetValue"),
      let equalSym = dlsym(core, "CFEqual"),
      let typeSym = dlsym(core, "CFGetTypeID"),
      let boolTypeSym = dlsym(core, "CFBooleanGetTypeID"),
      let loopSym = dlsym(core, "CFRunLoopRunInMode"),
      let trueSym = dlsym(core, "kCFBooleanTrue"),
      let falseSym = dlsym(core, "kCFBooleanFalse")
    else { return nil }
    let trueRef = trueSym.load(as: RawPtr?.self)
    let falseRef = falseSym.load(as: RawPtr?.self)
    guard let trueRef, let falseRef else { return nil }
    let modeRef = dlsym(core, "kCFRunLoopDefaultMode")?.load(as: RawPtr?.self)
    var number: (@convention(c) (RawPtr, UnsafeMutablePointer<UInt32>) -> Int32)?
    if let sym = dlsym(services, "_AXUIElementGetWindow") {
      number = unsafeBitCast(sym, to: (@convention(c) (RawPtr, UnsafeMutablePointer<UInt32>) -> Int32).self)
    }
    return LiveApps(
      oc: oc,
      trusted: unsafeBitCast(trustedSym, to: (@convention(c) () -> Bool).self),
      appCreate: unsafeBitCast(createSym, to: (@convention(c) (Int32) -> RawPtr?).self),
      copyAttr: unsafeBitCast(copySym, to: (@convention(c) (RawPtr, RawPtr, UnsafeMutablePointer<RawPtr?>) -> Int32).self),
      setAttr: unsafeBitCast(setSym, to: (@convention(c) (RawPtr, RawPtr, RawPtr) -> Int32).self),
      perform: unsafeBitCast(performSym, to: (@convention(c) (RawPtr, RawPtr) -> Int32).self),
      valueCreate: unsafeBitCast(valueCreateSym, to: (@convention(c) (UInt32, UnsafeRawPointer) -> RawPtr?).self),
      valueGet: unsafeBitCast(valueGetSym, to: (@convention(c) (RawPtr, UInt32, UnsafeMutableRawPointer) -> Bool).self),
      windowNumber: number,
      cfString: unsafeBitCast(stringSym, to: (@convention(c) (RawPtr?, UnsafePointer<CChar>, UInt32) -> RawPtr?).self),
      cfRelease: unsafeBitCast(releaseSym, to: (@convention(c) (RawPtr) -> Void).self),
      arrayCount: unsafeBitCast(countSym, to: (@convention(c) (RawPtr) -> Int).self),
      arrayAt: unsafeBitCast(atSym, to: (@convention(c) (RawPtr, Int) -> RawPtr?).self),
      boolValue: unsafeBitCast(boolSym, to: (@convention(c) (RawPtr) -> Bool).self),
      equal: unsafeBitCast(equalSym, to: (@convention(c) (RawPtr, RawPtr) -> Bool).self),
      typeOf: unsafeBitCast(typeSym, to: (@convention(c) (RawPtr) -> UInt).self),
      boolType: unsafeBitCast(boolTypeSym, to: (@convention(c) () -> UInt).self),
      runLoop: unsafeBitCast(loopSym, to: (@convention(c) (RawPtr?, Double, UInt8) -> Int32).self),
      runLoopMode: modeRef,
      kTrue: trueRef,
      kFalse: falseRef
    )
  }

  // MARK: Permission and identity

  func accessibilityState() -> String {
    // The probe from Permissions.swift: AXIsProcessTrusted, which never prompts.
    switch readPermission(sourceFromProcess(), .accessibility, target: nil) {
    case .state(let state): return state.rawValue
    case .unsupported: return trusted() ? "granted" : "denied"
    }
  }

  func windowIdentityAvailable() -> Bool { windowNumber != nil }

  // MARK: Applications

  private var workspace: RawPtr? { oc.id(oc.cls("NSWorkspace"), "sharedWorkspace") }

  private func runningApps() -> [RunningApp] {
    var found: [RunningApp] = []
    for object in oc.array(oc.id(workspace, "runningApplications")) {
      let pid = Int(oc.int32(object, "processIdentifier"))
      if pid <= 0 { continue }
      found.append(RunningApp(
        object: object,
        pid: pid,
        name: oc.text(oc.id(object, "localizedName")) ?? "",
        bundleId: oc.text(oc.id(object, "bundleIdentifier")) ?? "",
        regular: oc.int(object, "activationPolicy") == 0
      ))
    }
    return found
  }

  private func running(name: String, bundleId: String?) -> RunningApp? {
    var wanted = name.lowercased()
    if wanted.hasSuffix(".app") { wanted = String(wanted.dropLast(4)) }
    return runningApps().first(where: { app in
      if let bundleId { return app.bundleId == bundleId }
      return app.name.lowercased() == wanted
    })
  }

  func findApp(name: String, bundleId: String?) -> AppRec {
    if let app = running(name: name, bundleId: bundleId), !isDead(app.pid) {
      return AppRec(name: app.name.isEmpty ? name : app.name, bundleId: app.bundleId, path: nil, installed: true, running: true, pid: app.pid)
    }
    var path: String?
    if let bundleId {
      let url = oc.id(workspace, "URLForApplicationWithBundleIdentifier:", oc.string(bundleId))
      path = oc.text(oc.id(url, "path"))
    } else {
      path = oc.text(oc.id(workspace, "fullPathForApplication:", oc.string(name)))
    }
    return AppRec(name: name, bundleId: bundleId ?? "", path: path, installed: path != nil, running: false, pid: nil)
  }

  private func isDead(_ pid: Int) -> Bool {
    Darwin.kill(pid_t(pid), 0) != 0 && errno == ESRCH
  }

  private func pump(_ seconds: Double) {
    if let mode = runLoopMode {
      _ = runLoop(mode, seconds, 0)
    } else {
      usleep(UInt32(seconds * 1_000_000))
    }
  }

  private func waitUntil(_ seconds: Double, _ condition: () -> Bool) -> Bool {
    let deadline = monotonicMs() + Int(seconds * 1000)
    while monotonicMs() < deadline {
      if condition() { return true }
      pump(0.1)
    }
    return condition()
  }

  func launch(_ app: AppRec) -> Bool {
    guard let path = app.path else { return false }
    let result = helperRunCommand(["/usr/bin/open", path], timeoutMs: 10_000)
    if result.status != 0 { return false }
    return waitUntil(8) { self.running(name: app.name, bundleId: app.bundleId.isEmpty ? nil : app.bundleId) != nil }
  }

  func quit(_ app: AppRec) -> Bool {
    guard let match = running(name: app.name, bundleId: app.bundleId.isEmpty ? nil : app.bundleId) else { return true }
    _ = oc.bool(match.object, "terminate")
    return waitUntil(6) { self.isDead(match.pid) || oc.bool(match.object, "isTerminated") }
  }

  func kill(_ app: AppRec) -> Bool {
    guard let match = running(name: app.name, bundleId: app.bundleId.isEmpty ? nil : app.bundleId),
      match.pid > 1, match.pid != Int(getpid())
    else { return false }
    _ = oc.bool(match.object, "forceTerminate")
    return waitUntil(4) { self.isDead(match.pid) || oc.bool(match.object, "isTerminated") }
  }

  // MARK: Windows

  private func str(_ text: String) -> RawPtr? {
    if let cached = strings[text] { return cached }
    let value = text.withCString { cfString(nil, $0, 0x0800_0100) }
    if let value { strings[text] = value }
    return value
  }

  /// Copies an attribute. The caller owns (and must release) a non-nil result.
  private func copy(_ element: RawPtr, _ name: String) -> RawPtr? {
    guard let key = str(name) else { return nil }
    var value: RawPtr?
    let status = copyAttr(element, key, &value)
    return status == 0 ? value : nil
  }

  private func set(_ element: RawPtr, _ name: String, _ value: RawPtr) -> Bool {
    guard let key = str(name) else { return false }
    return setAttr(element, key, value) == 0
  }

  private func flag(_ element: RawPtr, _ name: String) -> Bool {
    guard let value = copy(element, name) else { return false }
    defer { cfRelease(value) }
    return typeOf(value) == boolType() && boolValue(value)
  }

  private func setFlag(_ element: RawPtr, _ name: String, _ on: Bool) -> Bool {
    set(element, name, on ? kTrue : kFalse)
  }

  private func point(_ element: RawPtr) -> (Double, Double)? {
    guard let value = copy(element, "AXPosition") else { return nil }
    defer { cfRelease(value) }
    var raw = [Double](repeating: 0, count: 2)
    guard raw.withUnsafeMutableBytes({ valueGet(value, 1, $0.baseAddress!) }) else { return nil }
    return (raw[0], raw[1])
  }

  private func size(_ element: RawPtr) -> (Double, Double)? {
    guard let value = copy(element, "AXSize") else { return nil }
    defer { cfRelease(value) }
    var raw = [Double](repeating: 0, count: 2)
    guard raw.withUnsafeMutableBytes({ valueGet(value, 2, $0.baseAddress!) }) else { return nil }
    return (raw[0], raw[1])
  }

  private func setPoint(_ element: RawPtr, _ x: Int, _ y: Int) -> Bool {
    var raw = [Double(x), Double(y)]
    guard let value = raw.withUnsafeMutableBytes({ valueCreate(1, UnsafeRawPointer($0.baseAddress!)) }) else { return false }
    defer { cfRelease(value) }
    return set(element, "AXPosition", value)
  }

  private func setSize(_ element: RawPtr, _ width: Int, _ height: Int) -> Bool {
    var raw = [Double(width), Double(height)]
    guard let value = raw.withUnsafeMutableBytes({ valueCreate(2, UnsafeRawPointer($0.baseAddress!)) }) else { return false }
    defer { cfRelease(value) }
    return set(element, "AXSize", value)
  }

  private func number(_ element: RawPtr) -> UInt32? {
    guard let windowNumber else { return nil }
    var value: UInt32 = 0
    return windowNumber(element, &value) == 0 && value != 0 ? value : nil
  }

  /// Runs `body` over each AX window of one process. The element is valid only inside `body`.
  private func eachWindow(pid: Int, _ body: (RawPtr, String) -> Bool) {
    guard let application = appCreate(Int32(pid)) else { return }
    defer { cfRelease(application) }
    guard let list = copy(application, "AXWindows") else { return }
    defer { cfRelease(list) }
    var index = 0
    let count = arrayCount(list)
    while index < count {
      if let element = arrayAt(list, index), let value = number(element) {
        if !body(element, "\(pid):\(value)") { return }
      }
      index += 1
    }
  }

  private func record(_ element: RawPtr, id: String, app: String) -> WinRec? {
    guard let origin = point(element), let extent = size(element) else { return nil }
    let frame = [Int(origin.0.rounded()), Int(origin.1.rounded()), Int(extent.0.rounded()), Int(extent.1.rounded())]
    let maximized = maximizedFrames[id] == frame
    if maximizedFrames[id] != nil && !maximized { maximizedFrames[id] = nil }
    return WinRec(
      id: id,
      app: app,
      x: frame[0],
      y: frame[1],
      width: max(frame[2], 1),
      height: max(frame[3], 1),
      minimized: flag(element, "AXMinimized"),
      fullscreen: flag(element, "AXFullScreen"),
      maximized: maximized
    )
  }

  func windows() -> [WinRec] {
    var found: [WinRec] = []
    for app in runningApps() where app.regular && !app.name.isEmpty {
      eachWindow(pid: app.pid) { element, id in
        if let window = self.record(element, id: id, app: app.name) { found.append(window) }
        return found.count < 64
      }
      if found.count >= 64 { break }
    }
    return found
  }

  func focusedWindowId() -> String? {
    guard let front = oc.id(workspace, "frontmostApplication") else { return nil }
    let pid = Int(oc.int32(front, "processIdentifier"))
    guard pid > 0, let application = appCreate(Int32(pid)) else { return nil }
    defer { cfRelease(application) }
    guard let focused = copy(application, "AXFocusedWindow") else { return nil }
    defer { cfRelease(focused) }
    guard let value = number(focused) else { return nil }
    // A minimized window is not the focused one even if AX still names it.
    if flag(focused, "AXMinimized") { return nil }
    return "\(pid):\(value)"
  }

  func apply(_ id: String, _ change: WinChange) -> Bool {
    let parts = id.split(separator: ":")
    guard parts.count == 2, let pid = Int(parts[0]) else { return false }
    var ok = false
    var touched = false
    eachWindow(pid: pid) { element, windowId in
      if windowId != id { return true }
      touched = true
      ok = self.change(element, id: id, pid: pid, change)
      return false
    }
    return touched && ok
  }

  private func change(_ element: RawPtr, id: String, pid: Int, _ change: WinChange) -> Bool {
    var ok = true
    if change.minimized == false, flag(element, "AXMinimized") { ok = setFlag(element, "AXMinimized", false) && ok }
    if let fullscreen = change.fullscreen, flag(element, "AXFullScreen") != fullscreen {
      ok = setFlag(element, "AXFullScreen", fullscreen) && ok
      pump(0.6)
    }
    if let frame = change.frame, change.fullscreen != true {
      // Position, size, position again: a window clamps size to the screen it is on.
      ok = setPoint(element, frame.x, frame.y) && ok
      ok = setSize(element, frame.width, frame.height) && ok
      ok = setPoint(element, frame.x, frame.y) && ok
    }
    if let maximized = change.maximized {
      if maximized, let frame = change.frame {
        pump(0.1)
        if let origin = point(element), let extent = size(element) {
          maximizedFrames[id] = [Int(origin.0.rounded()), Int(origin.1.rounded()), Int(extent.0.rounded()), Int(extent.1.rounded())]
        }
        _ = frame
      } else if !maximized {
        maximizedFrames[id] = nil
      }
    }
    if change.focus {
      if let match = runningApps().first(where: { $0.pid == pid }) {
        _ = oc.bool(match.object, "activateWithOptions:", RawPtr(bitPattern: 2))
      }
      if let key = str("AXRaise") { ok = perform(element, key) == 0 && ok }
      _ = setFlag(element, "AXMain", true)
      _ = setFlag(element, "AXFocused", true)
      _ = waitUntil(1.5) { self.focusedWindowId() == id }
    }
    if change.minimized == true { ok = setFlag(element, "AXMinimized", true) && ok }
    pump(0.15)
    return ok
  }
}
