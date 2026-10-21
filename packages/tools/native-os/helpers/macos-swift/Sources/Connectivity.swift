import Darwin

/// T-106 lane L2. Bridge.swift owns the dispatch switch. The integrator adds one line as the first
/// statement of `HelperBridge.dispatch`, before `switch method {`:
///
///   if let handled = connectivityDispatch(method: method, params: params, dryRun: dryRun) { return handled }
///
/// `connectivityDispatch` returns nil for any method this lane does not own, so the switch is untouched.
///
/// Toolchain note: with the Command Line Tools toolchain that `bridge.test.ts` uses
/// (`/usr/bin/swiftc -parse-as-library`, no Foundation overlay) a framework `import` fails to compile
/// with "redefinition of module 'SwiftBridging'". So this file links no framework beyond Darwin.
/// Joining a Wi-Fi network goes through CoreWLAN, loaded and driven by Runtime.swift's Objective-C
/// runtime. Everything else drives the system command-line tools: networksetup (status, power),
/// system_profiler, defaults, diskutil, lsof, and the optional third-party blueutil.
/// Each live mechanism is isolated in one function below with the risk named in its comment.
///
/// A Wi-Fi password is a request parameter only. It is held in memory, handed to CoreWLAN, and never
/// stored, logged, echoed, put in an error, or put on any spawned command line.
/// `OMNIS_CONNECTIVITY_FIXTURE` names a JSON file. When it is set the helper reads and writes that file
/// and never touches a radio, a network, a disk, or the user's defaults. If the file also has a
/// `spawn_log` path, the helper instead runs the live code with two substitutions: every command is
/// appended to that file as a JSON argv array and answered from the file's `commands` map (argv joined
/// by single spaces, to stdout text) instead of being run, and the CoreWLAN join is simulated against
/// the file's `wifi.networks`. Tests use it to assert that no spawned argv carries a secret.

private let connMethods: Set<String> = [
  "net.wifi.status", "net.wifi.scan", "net.wifi.set_power", "net.wifi.connect", "net.wifi.disconnect",
  "net.bluetooth.status", "net.bluetooth.set_power", "net.bluetooth.scan", "net.bluetooth.connect",
  "net.bluetooth.disconnect", "net.bluetooth.battery", "net.radios.read", "net.radios.set",
  "input.read", "input.write", "storage.volumes", "storage.blockers", "storage.eject", "storage.mount",
]

enum ConnResult {
  case ok(JSON)
  case fail(String, String)
}

private protocol ConnBackend {
  func wifiStatus() -> ConnResult
  func wifiScan() -> ConnResult
  func wifiSetPower(_ on: Bool) -> ConnResult
  func wifiConnect(ssid: String, password: String) -> ConnResult
  func wifiDisconnect() -> ConnResult
  func btStatus() -> ConnResult
  func btSetPower(_ on: Bool) -> ConnResult
  func btConnect(address: String, connect: Bool) -> ConnResult
  func btBattery(address: String) -> ConnResult
  func inputRead() -> ConnResult
  func inputWrite(_ changes: [(String, String)]) -> ConnResult
  func volumes() -> ConnResult
  func blockers(label: String) -> ConnResult
  func eject(label: String) -> ConnResult
  func mount(label: String) -> ConnResult
}

func connectivityDispatch(method: String, params: [(String, JSON)], dryRun: Bool) -> JSON? {
  guard connMethods.contains(method) else { return nil }
  let backend: ConnBackend
  if let pointer = getenv("OMNIS_CONNECTIVITY_FIXTURE") {
    guard let fixture = FixtureBackend(path: String(cString: pointer)) else {
      return connError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "connectivity fixture could not be read")
    }
    if let log = connText(fixture.state, "spawn_log") {
      backend = LiveBackend(runner: connRecordingRunner(log: log, commands: fixture.state.field("commands")), join: { ssid, password in
        fixture.wifiConnect(ssid: ssid, password: password)
      })
    } else {
      backend = fixture
    }
  } else {
    backend = LiveBackend(runner: connRun, join: coreWLANJoin)
  }
  return connHandle(backend, method: method, params: params, dryRun: dryRun)
}

// MARK: - Method handling (shared by fixture and live)

private func connHandle(_ be: ConnBackend, method: String, params: [(String, JSON)], dryRun: Bool) -> JSON {
  switch method {
  case "net.wifi.status":
    return connRead(be.wifiStatus(), dryRun: dryRun)
  case "net.wifi.scan":
    return connRead(be.wifiScan(), dryRun: dryRun)
  case "net.wifi.set_power":
    guard let flag = connString(params, "enabled"), flag == "true" || flag == "false" else { return connSchema(dryRun) }
    let on = flag == "true"
    return connWrite(dryRun: dryRun, read: { be.wifiStatus() }, plan: { connSetting($0, "power", .string(on ? "on" : "off")) }, apply: { be.wifiSetPower(on) })
  case "net.wifi.connect":
    guard let ssid = connString(params, "ssid"), !ssid.isEmpty, ssid.utf8.count <= 32,
          let password = connString(params, "password"), !password.isEmpty else { return connSchema(dryRun) }
    return connWrite(dryRun: dryRun, read: { be.wifiStatus() }, plan: { connSetting($0, "ssid", .string(ssid)) }, apply: { be.wifiConnect(ssid: ssid, password: password) })
  case "net.wifi.disconnect":
    return connWrite(dryRun: dryRun, read: { be.wifiStatus() }, plan: { connClearWifiLink($0) }, apply: { be.wifiDisconnect() })
  case "net.bluetooth.status", "net.bluetooth.scan":
    return connRead(be.btStatus(), dryRun: dryRun)
  case "net.bluetooth.set_power":
    guard let flag = connString(params, "enabled"), flag == "true" || flag == "false" else { return connSchema(dryRun) }
    let on = flag == "true"
    return connWrite(dryRun: dryRun, read: { be.btStatus() }, plan: { connSetting($0, "power", .string(on ? "on" : "off")) }, apply: { be.btSetPower(on) })
  case "net.bluetooth.connect", "net.bluetooth.disconnect":
    guard let address = connString(params, "address"), connIsMac(address) else { return connSchema(dryRun) }
    let connect = method == "net.bluetooth.connect"
    return connWrite(
      dryRun: dryRun,
      read: { be.btStatus() },
      plan: { connPlanDevice($0, address: address, connected: connect) },
      apply: { be.btConnect(address: address, connect: connect) }
    )
  case "net.bluetooth.battery":
    guard let address = connString(params, "address"), connIsMac(address) else { return connSchema(dryRun) }
    return connRead(be.btBattery(address: address), dryRun: dryRun)
  case "net.radios.read":
    return connRead(connRadios(be), dryRun: dryRun)
  case "net.radios.set":
    guard let wifi = connString(params, "wifi"), wifi == "on" || wifi == "off",
          let bluetooth = connString(params, "bluetooth"), bluetooth == "on" || bluetooth == "off" else { return connSchema(dryRun) }
    return connWrite(
      dryRun: dryRun,
      read: { connRadios(be) },
      plan: { connSetting(connSetting($0, "wifi", .string(wifi)), "bluetooth", .string(bluetooth)) },
      apply: {
        let first = be.wifiSetPower(wifi == "on")
        if case .fail = first { return first }
        let second = be.btSetPower(bluetooth == "on")
        if case .fail(let code, let text) = second {
          // The Wi-Fi half was applied. Say so instead of hiding a partial change.
          return .fail(code == "E_DENIED" ? code : "E_PARTIAL", text)
        }
        return .ok(.null)
      }
    )
  case "input.read":
    return connRead(be.inputRead(), dryRun: dryRun)
  case "input.write":
    return connInputWrite(be, params: params, dryRun: dryRun)
  case "storage.volumes":
    return connRead(be.volumes(), dryRun: dryRun)
  case "storage.blockers":
    guard let label = connString(params, "label"), connIsLabel(label) else { return connSchema(dryRun) }
    return connRead(be.blockers(label: label), dryRun: dryRun)
  case "storage.eject":
    guard let label = connString(params, "label"), connIsLabel(label) else { return connSchema(dryRun) }
    return connVolumeWrite(be, label: label, mounted: false, dryRun: dryRun)
  case "storage.mount":
    guard let label = connString(params, "label"), connIsLabel(label) else { return connSchema(dryRun) }
    return connVolumeWrite(be, label: label, mounted: true, dryRun: dryRun)
  default:
    return connError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the helper does not implement that method")
  }
}

private func connRadios(_ be: ConnBackend) -> ConnResult {
  guard case .ok(let wifi) = be.wifiStatus() else { return be.wifiStatus() }
  guard case .ok(let bt) = be.btStatus() else { return be.btStatus() }
  let wifiPower = wifi.field("power") ?? .string("off")
  let btPower = bt.field("power") ?? .string("off")
  return .ok(.object([("wifi", wifiPower), ("bluetooth", btPower)]))
}

private func connRead(_ result: ConnResult, dryRun: Bool) -> JSON {
  switch result {
  case .ok(let after):
    return connOk(dryRun: dryRun, before: .null, after: after, reason: "a read changes nothing")
  case .fail(let code, let text):
    return connError(dryRun: dryRun, code: code, explanation: text)
  }
}

/// Read, then write (never in a dry run), then read again. `after` is the second read.
private func connWrite(
  dryRun: Bool,
  read: () -> ConnResult,
  plan: (JSON) -> JSON,
  apply: () -> ConnResult
) -> JSON {
  let before: JSON
  switch read() {
  case .ok(let state): before = state
  case .fail(let code, let text): return connError(dryRun: dryRun, code: code, explanation: text)
  }
  if dryRun {
    return connOk(dryRun: true, before: before, after: plan(before), reason: "dry run applies nothing")
  }
  switch apply() {
  case .fail(let code, let text):
    return connError(dryRun: false, code: code, explanation: text, before: before)
  case .ok:
    break
  }
  switch read() {
  case .ok(let after):
    return connOk(dryRun: false, before: before, after: after, reason: "the caller records the undo from the read-back")
  case .fail(let code, let text):
    return connError(dryRun: false, code: code, explanation: text, before: before)
  }
}

private func connInputWrite(_ be: ConnBackend, params: [(String, JSON)], dryRun: Bool) -> JSON {
  let known = ["scroll", "pointer_acceleration", "tracking_speed", "double_click_threshold_ms", "key_repeat", "initial_key_repeat", "keyboard_backlight"]
  var changes: [(String, String)] = []
  for (key, value) in params {
    guard known.contains(key), case .string(let text) = value else { return connSchema(dryRun) }
    switch key {
    case "scroll":
      guard text == "natural" || text == "standard" else { return connSchema(dryRun) }
    case "pointer_acceleration", "tracking_speed":
      guard let number = connDouble(text), number >= 0, number <= 3 else { return connSchema(dryRun) }
    case "double_click_threshold_ms":
      guard let number = connDouble(text), number >= 100, number <= 2000 else { return connSchema(dryRun) }
    case "key_repeat", "initial_key_repeat":
      guard let number = connDouble(text), number >= 1, number <= 120 else { return connSchema(dryRun) }
    default:
      // keyboard_backlight: no public API. Refuse before any other setting is written.
      return connError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "keyboard backlight has no public macOS API")
    }
    changes.append((key, text))
  }
  if changes.isEmpty { return connSchema(dryRun) }
  return connWrite(
    dryRun: dryRun,
    read: { be.inputRead() },
    plan: { state in
      var next = state
      for (key, text) in changes { next = connSetting(next, key, connInputValue(key, text)) }
      return next
    },
    apply: { be.inputWrite(changes) }
  )
}

private func connInputValue(_ key: String, _ text: String) -> JSON {
  if key == "scroll" { return .string(text) }
  let number = connDouble(text) ?? 0
  if key == "pointer_acceleration" || key == "tracking_speed" { return connUnit(number) }
  return .number(String(Int(number.rounded())))
}

private func connVolumeWrite(_ be: ConnBackend, label: String, mounted: Bool, dryRun: Bool) -> JSON {
  func listing() -> ConnResult { be.volumes() }
  func has(_ state: JSON) -> Bool {
    guard case .array(let rows)? = state.field("volumes") else { return false }
    return rows.contains { row in
      if case .string(let name)? = row.field("label") { return name == label }
      return false
    }
  }
  let before: JSON
  switch listing() {
  case .ok(let state): before = state
  case .fail(let code, let text): return connError(dryRun: dryRun, code: code, explanation: text)
  }
  let planned: JSON
  if mounted {
    planned = has(before) ? before : connAddVolume(before, label)
  } else {
    planned = connRemoveVolume(before, label)
  }
  if dryRun { return connOk(dryRun: true, before: before, after: planned, reason: "dry run applies nothing") }
  if mounted == has(before) {
    return connOk(dryRun: false, before: before, after: before, reason: "the volume is already in that state")
  }
  if !mounted {
    // Never eject under a process that still holds a file open, even if the caller skipped the check.
    if case .ok(let held) = be.blockers(label: label), case .array(let rows)? = held.field("blockers"), !rows.isEmpty {
      return connError(dryRun: false, code: "E_DENIED", explanation: "the volume has open files", before: before)
    }
  }
  let applied = mounted ? be.mount(label: label) : be.eject(label: label)
  if case .fail(let code, let text) = applied {
    return connError(dryRun: false, code: code, explanation: text, before: before)
  }
  switch listing() {
  case .ok(let after):
    if has(after) != mounted {
      return connError(dryRun: false, code: "E_PARTIAL", explanation: "the volume did not reach the requested state", before: before)
    }
    return connOk(dryRun: false, before: before, after: after, reason: "the caller records the undo from the read-back")
  case .fail(let code, let text):
    return connError(dryRun: false, code: code, explanation: text, before: before)
  }
}

// MARK: - Fixture backend

private final class FixtureBackend: ConnBackend {
  let path: String
  var state: JSON

  init?(path: String) {
    guard let bytes = connReadFile(path, maxBytes: 1_048_576), let text = utf8String(bytes), let json = parseJSON(text),
          case .object = json else { return nil }
    self.path = path
    self.state = json
  }

  private func section(_ name: String) -> JSON { state.field(name) ?? .object([]) }

  private func store(_ name: String, _ value: JSON) -> ConnResult {
    state = connSetting(state, name, value)
    return connPersist(path, state) ? .ok(.null) : .fail("E_UNSUPPORTED", "connectivity fixture could not be written")
  }

  func wifiStatus() -> ConnResult {
    let wifi = section("wifi")
    let power = connText(wifi, "power") ?? "off"
    let on = power == "on"
    return .ok(.object([
      ("power", .string(power)),
      ("ssid", on ? (wifi.field("ssid") ?? .null) : .null),
      ("ip", on ? (wifi.field("ip") ?? .null) : .null),
      ("gateway", on ? (wifi.field("gateway") ?? .null) : .null),
      ("subnet", on ? (wifi.field("subnet") ?? .null) : .null),
    ]))
  }

  func wifiScan() -> ConnResult {
    let wifi = section("wifi")
    guard connText(wifi, "power") == "on" else { return .fail("E_DENIED", "Wi-Fi radio is off") }
    guard case .array(let rows)? = wifi.field("networks") else { return .ok(.object([("networks", .array([]))])) }
    var out: [JSON] = []
    for row in rows {
      // The fixture's own `psk` field must not leave the helper.
      guard let ssid = connText(row, "ssid") else { continue }
      out.append(.object([
        ("ssid", .string(ssid)),
        ("rssi", row.field("rssi") ?? .number("-70")),
        ("security", row.field("security") ?? .string("unknown")),
      ]))
    }
    return .ok(.object([("networks", .array(out))]))
  }

  func wifiSetPower(_ on: Bool) -> ConnResult {
    var wifi = section("wifi")
    wifi = connSetting(wifi, "power", .string(on ? "on" : "off"))
    if !on { wifi = connClearWifiLink(wifi) }
    return store("wifi", wifi)
  }

  func wifiConnect(ssid: String, password: String) -> ConnResult {
    var wifi = section("wifi")
    guard connText(wifi, "power") == "on" else { return .fail("E_DENIED", "Wi-Fi radio is off") }
    guard case .array(let rows)? = wifi.field("networks"),
          let match = rows.first(where: { connText($0, "ssid") == ssid }) else {
      return .fail("E_UNSUPPORTED", "the network was not found")
    }
    if let psk = connText(match, "psk"), psk != password {
      return .fail("E_DENIED", "the network refused the credential")
    }
    wifi = connSetting(wifi, "ssid", .string(ssid))
    wifi = connSetting(wifi, "ip", match.field("ip") ?? .string("192.168.1.20"))
    wifi = connSetting(wifi, "gateway", match.field("gateway") ?? .string("192.168.1.1"))
    wifi = connSetting(wifi, "subnet", match.field("subnet") ?? .string("255.255.255.0"))
    return store("wifi", wifi)
  }

  func wifiDisconnect() -> ConnResult {
    store("wifi", connClearWifiLink(section("wifi")))
  }

  func btStatus() -> ConnResult {
    let bt = section("bluetooth")
    let power = connText(bt, "power") ?? "off"
    return .ok(.object([("power", .string(power)), ("devices", bt.field("devices") ?? .array([]))]))
  }

  func btSetPower(_ on: Bool) -> ConnResult {
    var bt = section("bluetooth")
    bt = connSetting(bt, "power", .string(on ? "on" : "off"))
    if !on, case .array(let rows)? = bt.field("devices") {
      bt = connSetting(bt, "devices", .array(rows.map { connSetting($0, "connected", .bool(false)) }))
    }
    return store("bluetooth", bt)
  }

  func btConnect(address: String, connect: Bool) -> ConnResult {
    var bt = section("bluetooth")
    guard connText(bt, "power") == "on" else { return .fail("E_DENIED", "Bluetooth radio is off") }
    guard case .array(let rows)? = bt.field("devices"),
          rows.contains(where: { connAddressEquals(connText($0, "address"), address) }) else {
      return .fail("E_UNSUPPORTED", "no paired device matches")
    }
    bt = connSetting(bt, "devices", .array(rows.map { row in
      connAddressEquals(connText(row, "address"), address) ? connSetting(row, "connected", .bool(connect)) : row
    }))
    return store("bluetooth", bt)
  }

  func btBattery(address: String) -> ConnResult {
    let bt = section("bluetooth")
    guard case .array(let rows)? = bt.field("devices"),
          let match = rows.first(where: { connAddressEquals(connText($0, "address"), address) }) else {
      return .fail("E_UNSUPPORTED", "no paired device matches")
    }
    return .ok(.object([("battery_percent", match.field("battery_percent") ?? .null)]))
  }

  func inputRead() -> ConnResult {
    let input = section("input")
    var fields: [(String, JSON)] = [
      ("scroll", .string(connText(input, "scroll") ?? "natural")),
      ("pointer_acceleration", input.field("pointer_acceleration") ?? .number("1.00")),
      ("tracking_speed", input.field("tracking_speed") ?? .number("1.00")),
      ("double_click_threshold_ms", input.field("double_click_threshold_ms") ?? .number("500")),
      ("key_repeat", input.field("key_repeat") ?? .number("6")),
      ("initial_key_repeat", input.field("initial_key_repeat") ?? .number("25")),
      ("backlight_supported", .bool(false)),
      ("keyboard_backlight", .null),
    ]
    if case .bool(true)? = input.field("backlight_supported") {
      fields[6] = ("backlight_supported", .bool(true))
      fields[7] = ("keyboard_backlight", input.field("keyboard_backlight") ?? .number("0"))
    }
    return .ok(.object(fields))
  }

  func inputWrite(_ changes: [(String, String)]) -> ConnResult {
    var input = section("input")
    for (key, text) in changes { input = connSetting(input, key, connInputValue(key, text)) }
    return store("input", input)
  }

  private func volumeRows() -> [JSON] {
    if case .array(let rows)? = state.field("volumes") { return rows }
    return []
  }

  func volumes() -> ConnResult {
    var out: [JSON] = []
    for row in volumeRows() {
      guard let label = connText(row, "label"), connIsLabel(label) else { continue }
      if case .bool(false)? = row.field("mounted") { continue }
      out.append(.object([("label", .string(label))]))
    }
    return .ok(.object([("volumes", .array(out))]))
  }

  func blockers(label: String) -> ConnResult {
    guard let row = volumeRows().first(where: { connText($0, "label") == label }) else {
      return .fail("E_UNSUPPORTED", "no such volume")
    }
    var out: [JSON] = []
    if case .array(let held)? = row.field("blockers") {
      for item in held {
        guard case .number(let pid)? = item.field("pid") else { continue }
        out.append(.object([("pid", .number(pid)), ("name", .string(connText(item, "name") ?? "unknown"))]))
      }
    }
    return .ok(.object([("blockers", .array(out))]))
  }

  private func setMounted(_ label: String, _ mounted: Bool) -> ConnResult {
    let rows = volumeRows()
    guard rows.contains(where: { connText($0, "label") == label }) else { return .fail("E_UNSUPPORTED", "no such volume") }
    return store("volumes", .array(rows.map { row in
      connText(row, "label") == label ? connSetting(row, "mounted", .bool(mounted)) : row
    }))
  }

  func eject(label: String) -> ConnResult { setMounted(label, false) }
  func mount(label: String) -> ConnResult { setMounted(label, true) }
}

// MARK: - Live backend

/// Set by `btDevices` as a side channel for the controller state; the helper handles one call at a time.
private var btProfilerPower: Bool?

private typealias ConnRunner = ([String], Int, Int32) -> ConnCommandResult
private typealias WifiJoin = (String, String) -> ConnResult

private struct LiveBackend: ConnBackend {
  let runner: ConnRunner
  let join: WifiJoin

  private func connRun(_ argv: [String], maxBytes: Int = 200_000, timeoutMs: Int32 = 10_000) -> ConnCommandResult {
    runner(argv, maxBytes, timeoutMs)
  }

  // Wi-Fi status and power. Mechanism: networksetup (public, ships with macOS). Risk: networksetup output
  // text is not a stable interface, so every parse below fails closed to E_UNSUPPORTED. No command here
  // ever receives a password.
  private func wifiDevice() -> String? {
    let ports = connRun(["/usr/sbin/networksetup", "-listallhardwareports"])
    guard ports.status == 0 else { return nil }
    var sawWifi = false
    for line in connLines(ports.stdout) {
      if line.hasPrefix("Hardware Port:") {
        let name = connTrim(String(line.dropFirst("Hardware Port:".count)))
        sawWifi = name == "Wi-Fi" || name == "AirPort"
      } else if sawWifi, line.hasPrefix("Device:") {
        return connTrim(String(line.dropFirst("Device:".count)))
      }
    }
    return nil
  }

  private func wifiPowerOn(_ device: String) -> Bool? {
    let out = connRun(["/usr/sbin/networksetup", "-getairportpower", device])
    guard out.status == 0 else { return nil }
    let text = connTrim(out.stdout)
    if text.hasSuffix(": On") { return true }
    if text.hasSuffix(": Off") { return false }
    return nil
  }

  private func wifiSsid(_ device: String) -> String? {
    let out = connRun(["/usr/sbin/networksetup", "-getairportnetwork", device])
    guard out.status == 0 else { return nil }
    let prefix = "Current Wi-Fi Network: "
    let text = connTrim(out.stdout)
    guard text.hasPrefix(prefix) else { return nil }
    let name = String(text.dropFirst(prefix.count))
    return name.isEmpty ? nil : name
  }

  func wifiStatus() -> ConnResult {
    guard let device = wifiDevice() else { return .fail("E_UNSUPPORTED", "this Mac has no Wi-Fi interface") }
    guard let on = wifiPowerOn(device) else { return .fail("E_UNSUPPORTED", "Wi-Fi power could not be read") }
    var ssid: JSON = .null
    var ip: JSON = .null
    var gateway: JSON = .null
    var subnet: JSON = .null
    if on {
      if let name = wifiSsid(device) { ssid = .string(name) }
      if case .string = ssid {
        let info = connRun(["/usr/sbin/networksetup", "-getinfo", "Wi-Fi"])
        for line in connLines(info.stdout) {
          if line.hasPrefix("IP address: ") { ip = connIPv4(String(line.dropFirst(12))) }
          if line.hasPrefix("Subnet mask: ") { subnet = connIPv4(String(line.dropFirst(13))) }
          if line.hasPrefix("Router: ") { gateway = connIPv4(String(line.dropFirst(8))) }
        }
      }
    }
    return .ok(.object([
      ("power", .string(on ? "on" : "off")), ("ssid", ssid), ("ip", ip), ("gateway", gateway), ("subnet", subnet),
    ]))
  }

  // Scan. Mechanism: `system_profiler SPAirPortDataType -json` lists nearby networks. The old
  // `airport -s` binary was removed in macOS 14.4. Risk: slow (several seconds) and SSIDs may be
  // redacted without Location Services, in which case they are skipped.
  func wifiScan() -> ConnResult {
    guard let device = wifiDevice(), let on = wifiPowerOn(device) else {
      return .fail("E_UNSUPPORTED", "Wi-Fi power could not be read")
    }
    guard on else { return .fail("E_DENIED", "Wi-Fi radio is off") }
    let out = connRun(["/usr/sbin/system_profiler", "SPAirPortDataType", "-json"], maxBytes: 4_000_000, timeoutMs: 30_000)
    guard out.status == 0, let json = parseJSON(out.stdout),
          case .array(let roots)? = json.field("SPAirPortDataType"), let root = roots.first,
          case .array(let interfaces)? = root.field("spairport_airport_interfaces") else {
      return .fail("E_UNSUPPORTED", "the Wi-Fi scan could not be read")
    }
    var networks: [JSON] = []
    var seen: [String] = []
    for iface in interfaces {
      for key in ["spairport_airport_other_local_wireless_networks", "spairport_airport_local_wireless_networks"] {
        guard case .array(let rows)? = iface.field(key) else { continue }
        for row in rows {
          guard let ssid = connText(row, "_name"), ssid != "<redacted>", !ssid.isEmpty, ssid.utf8.count <= 32,
                !seen.contains(ssid) else { continue }
          seen.append(ssid)
          let signal = connText(row, "spairport_signal_noise") ?? ""
          let rssi = connFirstInt(signal) ?? -100
          networks.append(.object([
            ("ssid", .string(ssid)),
            ("rssi", .number(String(max(-120, min(0, rssi))))),
            ("security", .string(connSecurity(connText(row, "spairport_security_mode") ?? ""))),
          ]))
        }
      }
    }
    return .ok(.object([("networks", .array(networks))]))
  }

  func wifiSetPower(_ on: Bool) -> ConnResult {
    guard let device = wifiDevice() else { return .fail("E_UNSUPPORTED", "this Mac has no Wi-Fi interface") }
    let out = connRun(["/usr/sbin/networksetup", "-setairportpower", device, on ? "on" : "off"])
    return out.status == 0 ? .ok(.null) : .fail("E_DENIED", "the Wi-Fi power change was refused")
  }

  // Join. Mechanism: CoreWLAN `associateToNetwork:password:error:` (see `coreWLANJoin`). The password stays
  // in this process's memory; no command line carries it. The caller reads the status back after the join.
  func wifiConnect(ssid: String, password: String) -> ConnResult {
    guard let device = wifiDevice(), let on = wifiPowerOn(device) else { return .fail("E_UNSUPPORTED", "Wi-Fi power could not be read") }
    guard on else { return .fail("E_DENIED", "Wi-Fi radio is off") }
    return join(ssid, password)
  }

  // Leave. Mechanism: power-cycle the interface. No public CLI disassociates without removing the
  // preferred network. Risk: macOS may rejoin a preferred network on power-on, which the read-back catches.
  func wifiDisconnect() -> ConnResult {
    guard let device = wifiDevice(), let on = wifiPowerOn(device) else { return .fail("E_UNSUPPORTED", "Wi-Fi power could not be read") }
    guard on else { return .ok(.null) }
    let off = connRun(["/usr/sbin/networksetup", "-setairportpower", device, "off"])
    if off.status != 0 { return .fail("E_DENIED", "the Wi-Fi power change was refused") }
    let back = connRun(["/usr/sbin/networksetup", "-setairportpower", device, "on"])
    if back.status != 0 { return .fail("E_PARTIAL", "Wi-Fi was left off") }
    if wifiSsid(device) != nil { return .fail("E_PARTIAL", "the Mac rejoined a preferred network") }
    return .ok(.null)
  }

  // Bluetooth. Reads use `system_profiler SPBluetoothDataType -json` and the controller preference.
  // Writes (power, connect, disconnect) go through the optional `blueutil` tool because IOBluetooth cannot
  // be compiled by the helper toolchain. Risk: a third-party binary; when it is absent the write is
  // E_UNSUPPORTED and nothing changes.
  private func blueutil() -> String? {
    for candidate in ["/opt/homebrew/bin/blueutil", "/usr/local/bin/blueutil"] where access(candidate, X_OK) == 0 {
      return candidate
    }
    return nil
  }

  private func btPowerOn() -> Bool? {
    let out = connRun(["/usr/bin/defaults", "read", "/Library/Preferences/com.apple.Bluetooth", "ControllerPowerState"])
    guard out.status == 0 else { return nil }
    let text = connTrim(out.stdout)
    if text == "1" { return true }
    if text == "0" { return false }
    return nil
  }

  private func btDevices() -> [JSON]? {
    let out = connRun(["/usr/sbin/system_profiler", "SPBluetoothDataType", "-json"], maxBytes: 4_000_000, timeoutMs: 30_000)
    guard out.status == 0, let json = parseJSON(out.stdout), case .array(let roots)? = json.field("SPBluetoothDataType"),
          let root = roots.first else { return nil }
    if let props = root.field("controller_properties"), let state = connText(props, "controller_state") {
      btProfilerPower = state == "attrib_on"
    }
    var devices: [JSON] = []
    for (key, connected) in [("device_connected", true), ("device_not_connected", false)] {
      guard case .array(let entries)? = root.field(key) else { continue }
      for entry in entries {
        guard case .object(let named) = entry else { continue }
        for (name, detail) in named {
          guard let address = connText(detail, "device_address") else { continue }
          devices.append(.object([
            ("name", .string(name)), ("address", .string(address)), ("paired", .bool(true)),
            ("connected", .bool(connected)), ("battery_percent", connBattery(detail)),
          ]))
        }
      }
    }
    return devices
  }

  func btStatus() -> ConnResult {
    btProfilerPower = nil
    guard let devices = btDevices() else { return .fail("E_UNSUPPORTED", "Bluetooth devices could not be read") }
    // The controller preference is the primary power source; the profiler's controller state is the fallback.
    guard let on = btPowerOn() ?? btProfilerPower else { return .fail("E_UNSUPPORTED", "Bluetooth power could not be read") }
    return .ok(.object([("power", .string(on ? "on" : "off")), ("devices", .array(on ? devices : []))]))
  }

  func btSetPower(_ on: Bool) -> ConnResult {
    guard let tool = blueutil() else { return .fail("E_UNSUPPORTED", "Bluetooth control needs the blueutil tool") }
    let out = connRun([tool, "--power", on ? "1" : "0"])
    return out.status == 0 ? .ok(.null) : .fail("E_DENIED", "the Bluetooth power change was refused")
  }

  func btConnect(address: String, connect: Bool) -> ConnResult {
    guard let tool = blueutil() else { return .fail("E_UNSUPPORTED", "Bluetooth control needs the blueutil tool") }
    let out = connRun([tool, connect ? "--connect" : "--disconnect", address], timeoutMs: 20_000)
    return out.status == 0 ? .ok(.null) : .fail("E_DENIED", "the device did not change connection")
  }

  func btBattery(address: String) -> ConnResult {
    guard let devices = btDevices() else { return .fail("E_UNSUPPORTED", "Bluetooth devices could not be read") }
    guard let match = devices.first(where: { connAddressEquals(connText($0, "address"), address) }) else {
      return .fail("E_UNSUPPORTED", "no paired device matches")
    }
    return .ok(.object([("battery_percent", match.field("battery_percent") ?? .null)]))
  }

  // Input. Mechanism: `defaults` on the global domain. Risk: scroll direction and tracking changes apply
  // to new input events after the preference daemon rereads them; some need a re-login to be fully live.
  // The read-back reports the stored value.
  private func defaultsRead(_ key: String) -> String? {
    let out = connRun(["/usr/bin/defaults", "read", "-g", key])
    return out.status == 0 ? connTrim(out.stdout) : nil
  }

  func inputRead() -> ConnResult {
    let scroll = defaultsRead("com.apple.swipescrolldirection") == "0" ? "standard" : "natural"
    let pointer = defaultsRead("com.apple.mouse.scaling").flatMap(connDouble) ?? 1
    let tracking = defaultsRead("com.apple.trackpad.scaling").flatMap(connDouble) ?? 1
    let click = defaultsRead("com.apple.mouse.doubleClickThreshold").flatMap(connDouble) ?? 0.5
    let repeatRate = defaultsRead("KeyRepeat").flatMap(connDouble) ?? 6
    let initial = defaultsRead("InitialKeyRepeat").flatMap(connDouble) ?? 25
    return .ok(.object([
      ("scroll", .string(scroll)),
      ("pointer_acceleration", connUnit(max(0, min(3, pointer)))),
      ("tracking_speed", connUnit(max(0, min(3, tracking)))),
      ("double_click_threshold_ms", .number(String(max(100, min(2000, Int((click * 1000).rounded())))))),
      ("key_repeat", .number(String(Int(repeatRate.rounded())))),
      ("initial_key_repeat", .number(String(Int(initial.rounded())))),
      ("backlight_supported", .bool(false)),
      ("keyboard_backlight", .null),
    ]))
  }

  func inputWrite(_ changes: [(String, String)]) -> ConnResult {
    for (key, text) in changes {
      let argv: [String]
      switch key {
      case "scroll":
        argv = ["/usr/bin/defaults", "write", "-g", "com.apple.swipescrolldirection", "-bool", text == "natural" ? "true" : "false"]
      case "pointer_acceleration":
        argv = ["/usr/bin/defaults", "write", "-g", "com.apple.mouse.scaling", "-float", text]
      case "tracking_speed":
        argv = ["/usr/bin/defaults", "write", "-g", "com.apple.trackpad.scaling", "-float", text]
      case "double_click_threshold_ms":
        let seconds = (connDouble(text) ?? 500) / 1000
        argv = ["/usr/bin/defaults", "write", "-g", "com.apple.mouse.doubleClickThreshold", "-float", connSeconds(seconds)]
      case "key_repeat":
        argv = ["/usr/bin/defaults", "write", "-g", "KeyRepeat", "-int", String(Int(connDouble(text) ?? 6))]
      case "initial_key_repeat":
        argv = ["/usr/bin/defaults", "write", "-g", "InitialKeyRepeat", "-int", String(Int(connDouble(text) ?? 25))]
      default:
        return .fail("E_UNSUPPORTED", "that input setting is not supported")
      }
      if connRun(argv).status != 0 { return .fail("E_PARTIAL", "an input setting could not be written") }
    }
    return .ok(.null)
  }

  // Storage. Mechanism: /Volumes mount points (public POSIX), diskutil for mount and eject (the
  // DiskArbitration framework cannot be compiled by the helper toolchain), lsof for open files.
  // Risk: lsof sees only this user's processes unless run as root, so a root-held file is not listed.
  func volumes() -> ConnResult {
    guard let dir = opendir("/Volumes") else { return .fail("E_UNSUPPORTED", "volumes could not be listed") }
    defer { closedir(dir) }
    var root = stat()
    _ = stat("/Volumes", &root)
    var labels: [String] = []
    while let entry = readdir(dir) {
      let name = withUnsafePointer(to: &entry.pointee.d_name) { pointer in
        pointer.withMemoryRebound(to: CChar.self, capacity: Int(entry.pointee.d_namlen) + 1) { String(cString: $0) }
      }
      if name == "." || name == ".." || !connIsLabel(name) { continue }
      var info = stat()
      if lstat("/Volumes/" + name, &info) != 0 { continue }
      // A symlink here is the boot volume. A directory on the same device is not a mount point.
      if (info.st_mode & S_IFMT) != S_IFDIR || info.st_dev == root.st_dev { continue }
      labels.append(name)
    }
    labels.sort()
    return .ok(.object([("volumes", .array(labels.map { .object([("label", .string($0))]) }))]))
  }

  func blockers(label: String) -> ConnResult {
    guard case .ok(let listing) = volumes(), case .array(let rows)? = listing.field("volumes"),
          rows.contains(where: { connText($0, "label") == label }) else {
      return .fail("E_UNSUPPORTED", "no such volume")
    }
    let out = connRun(["/usr/sbin/lsof", "-w", "-F", "pc", "--", "/Volumes/" + label], maxBytes: 1_000_000, timeoutMs: 20_000)
    // lsof exits 1 when nothing is open. Any other failure is not a statement about the volume.
    if out.status != 0 && out.status != 1 { return .fail("E_UNSUPPORTED", "open files could not be listed") }
    var found: [JSON] = []
    var pids: [Int] = []
    var pid = 0
    for line in connLines(out.stdout) {
      if line.hasPrefix("p"), let value = Int(line.dropFirst()) {
        pid = value
      } else if line.hasPrefix("c"), pid > 0, !pids.contains(pid) {
        pids.append(pid)
        found.append(.object([("pid", .number(String(pid))), ("name", .string(String(line.dropFirst())))]))
      }
    }
    return .ok(.object([("blockers", .array(found))]))
  }

  func eject(label: String) -> ConnResult {
    let out = connRun(["/usr/sbin/diskutil", "eject", "/Volumes/" + label], timeoutMs: 60_000)
    return out.status == 0 ? .ok(.null) : .fail("E_DENIED", "the volume could not be ejected")
  }

  func mount(label: String) -> ConnResult {
    let listing = connRun(["/usr/sbin/diskutil", "list"], maxBytes: 1_000_000)
    guard listing.status == 0 else { return .fail("E_UNSUPPORTED", "disks could not be listed") }
    var identifier: String?
    for line in connLines(listing.stdout) {
      let parts = line.split(separator: " ", omittingEmptySubsequences: true).map(String.init)
      guard let last = parts.last, connIsDiskId(last), parts.count >= 5 else { continue }
      // Columns: index, type, name (may hold spaces), size value, size unit, identifier.
      let name = parts[2..<(parts.count - 3)].joined(separator: " ")
      if name == label { identifier = last }
    }
    guard let disk = identifier else { return .fail("E_UNSUPPORTED", "no such volume") }
    let out = connRun(["/usr/sbin/diskutil", "mount", disk], timeoutMs: 60_000)
    return out.status == 0 ? .ok(.null) : .fail("E_DENIED", "the volume could not be mounted")
  }
}

// MARK: - Parsing and JSON helpers

private func connString(_ params: [(String, JSON)], _ key: String) -> String? {
  guard let value = params.first(where: { $0.0 == key })?.1, case .string(let text) = value else { return nil }
  return text
}

private func connText(_ object: JSON, _ key: String) -> String? {
  guard let value = object.field(key), case .string(let text) = value else { return nil }
  return text
}

private func connSetting(_ object: JSON, _ key: String, _ value: JSON) -> JSON {
  guard case .object(var fields) = object else { return .object([(key, value)]) }
  if let index = fields.firstIndex(where: { $0.0 == key }) {
    fields[index] = (key, value)
  } else {
    fields.append((key, value))
  }
  return .object(fields)
}

private func connClearWifiLink(_ wifi: JSON) -> JSON {
  var next = wifi
  for key in ["ssid", "ip", "gateway", "subnet"] { next = connSetting(next, key, .null) }
  return next
}

private func connPlanDevice(_ status: JSON, address: String, connected: Bool) -> JSON {
  guard case .array(let rows)? = status.field("devices") else { return status }
  return connSetting(status, "devices", .array(rows.map { row in
    connAddressEquals(connText(row, "address"), address) ? connSetting(row, "connected", .bool(connected)) : row
  }))
}

private func connAddVolume(_ listing: JSON, _ label: String) -> JSON {
  guard case .array(let rows)? = listing.field("volumes") else { return listing }
  return connSetting(listing, "volumes", .array(rows + [.object([("label", .string(label))])]))
}

private func connRemoveVolume(_ listing: JSON, _ label: String) -> JSON {
  guard case .array(let rows)? = listing.field("volumes") else { return listing }
  return connSetting(listing, "volumes", .array(rows.filter { connText($0, "label") != label }))
}

private func connAddressEquals(_ left: String?, _ right: String) -> Bool {
  guard let left else { return false }
  return connNormalMac(left) == connNormalMac(right)
}

private func connNormalMac(_ text: String) -> String {
  String(String.UnicodeScalarView(text.unicodeScalars.map { scalar in
    scalar == "-" ? ":" : (scalar >= "A" && scalar <= "Z" ? Unicode.Scalar(scalar.value + 32)! : scalar)
  }))
}

private func connIsMac(_ text: String) -> Bool {
  let scalars = Array(text.unicodeScalars)
  if scalars.count != 17 { return false }
  for (index, scalar) in scalars.enumerated() {
    if index % 3 == 2 {
      if scalar != ":" { return false }
    } else {
      let hex = (scalar >= "0" && scalar <= "9") || (scalar >= "a" && scalar <= "f") || (scalar >= "A" && scalar <= "F")
      if !hex { return false }
    }
  }
  return true
}

/// Same rule as the TypeScript `parseVolume`: a single path component made of safe characters.
private func connIsLabel(_ text: String) -> Bool {
  let scalars = Array(text.unicodeScalars)
  if scalars.isEmpty || scalars.count > 64 { return false }
  for (index, scalar) in scalars.enumerated() {
    let alnum = (scalar >= "A" && scalar <= "Z") || (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9")
    if index == 0 { if !alnum { return false } else { continue } }
    if !(alnum || scalar == " " || scalar == "." || scalar == "_" || scalar == "-") { return false }
  }
  if let last = scalars.last, last == " " || last == "." { return false }
  if text.utf8.count > 1 {
    var previousDot = false
    for scalar in scalars {
      if scalar == "." && previousDot { return false }
      previousDot = scalar == "."
    }
  }
  return true
}

private func connIsDiskId(_ text: String) -> Bool {
  guard text.hasPrefix("disk") else { return false }
  return text.unicodeScalars.dropFirst(4).allSatisfy { ($0 >= "0" && $0 <= "9") || $0 == "s" }
}

private func connDouble(_ text: String) -> Double? {
  if text.isEmpty { return nil }
  return text.withCString { pointer -> Double? in
    var end: UnsafeMutablePointer<CChar>?
    let value = strtod(pointer, &end)
    guard let end, end.pointee == 0, end != UnsafeMutablePointer(mutating: pointer), value.isFinite else { return nil }
    return value
  }
}

/// Two decimals, as the TypeScript `parseUnit` requires.
private func connUnit(_ value: Double) -> JSON {
  let hundredths = Int((value * 100).rounded())
  let whole = hundredths / 100
  let part = hundredths % 100
  return .number("\(whole).\(part < 10 ? "0" : "")\(part)")
}

private func connSeconds(_ value: Double) -> String {
  let thousandths = Int((value * 1000).rounded())
  let part = thousandths % 1000
  let padded = part < 10 ? "00\(part)" : (part < 100 ? "0\(part)" : "\(part)")
  return "\(thousandths / 1000).\(padded)"
}

private func connIPv4(_ text: String) -> JSON {
  let trimmed = connTrim(text)
  let parts = trimmed.split(separator: ".", omittingEmptySubsequences: false)
  if parts.count != 4 { return .null }
  for part in parts {
    guard let value = Int(part), value >= 0, value <= 255 else { return .null }
  }
  return .string(trimmed)
}

private func connSecurity(_ mode: String) -> String {
  let lower = String(String.UnicodeScalarView(mode.unicodeScalars.map { $0 >= "A" && $0 <= "Z" ? Unicode.Scalar($0.value + 32)! : $0 }))
  if connFind(lower, "wpa3") { return "wpa3" }
  if connFind(lower, "wpa2") { return "wpa2" }
  if connFind(lower, "wpa") { return "wpa" }
  if connFind(lower, "wep") { return "wep" }
  if connFind(lower, "none") || connFind(lower, "open") { return "open" }
  return "unknown"
}

private func connFirstInt(_ text: String) -> Int? {
  var digits = ""
  var started = false
  for scalar in text.unicodeScalars {
    if scalar == "-" && !started {
      digits = "-"
      started = true
    } else if scalar >= "0" && scalar <= "9" {
      digits.unicodeScalars.append(scalar)
      started = true
    } else if started {
      break
    }
  }
  return Int(digits)
}

private func connBattery(_ detail: JSON) -> JSON {
  var levels: [Int] = []
  for key in ["device_batteryLevelMain", "device_batteryLevelLeft", "device_batteryLevelRight"] {
    if let text = connText(detail, key), let value = connFirstInt(text), value >= 0, value <= 100 { levels.append(value) }
  }
  if connText(detail, "device_batteryLevelMain") != nil, let main = connText(detail, "device_batteryLevelMain").flatMap(connFirstInt) {
    return .number(String(max(0, min(100, main))))
  }
  guard let low = levels.min() else { return .null }
  return .number(String(low))
}

private func connFind(_ haystack: String, _ needle: String) -> Bool {
  let hay = Array(haystack.utf8)
  let pin = Array(needle.utf8)
  if pin.isEmpty { return true }
  if hay.count < pin.count { return false }
  for start in 0...(hay.count - pin.count) where Array(hay[start..<(start + pin.count)]) == pin { return true }
  return false
}

private func connLines(_ text: String) -> [String] {
  text.split(separator: "\n", omittingEmptySubsequences: true).map { String($0) }
}

private func connTrim(_ text: String) -> String {
  var scalars = Array(text.unicodeScalars)
  while let first = scalars.first, first == " " || first == "\t" || first == "\n" || first == "\r" { scalars.removeFirst() }
  while let last = scalars.last, last == " " || last == "\t" || last == "\n" || last == "\r" { scalars.removeLast() }
  return String(String.UnicodeScalarView(scalars))
}

// MARK: - Result shapes

private func connOk(dryRun: Bool, before: JSON, after: JSON, reason: String) -> JSON {
  .object([
    ("ok", .bool(true)), ("dry_run", .bool(dryRun)), ("before", before), ("after", after),
    ("undo_handle", .null), ("undo_unavailable_reason", .string(reason)),
  ])
}

private func connError(dryRun: Bool, code: String, explanation: String, before: JSON = .null) -> JSON {
  .object([
    ("ok", .bool(false)), ("dry_run", .bool(dryRun)), ("before", before), ("after", .null),
    ("undo_handle", .null), ("undo_unavailable_reason", .string("the call failed before a reversible change was committed")),
    ("error", .object([("code", .string(code)), ("explanation", .string(explanation))])),
  ])
}

private func connSchema(_ dryRun: Bool) -> JSON {
  connError(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "arguments do not match the schema")
}

// MARK: - CoreWLAN join

/// The only live Wi-Fi association. CWWiFiClient.sharedWiFiClient -> interface -> find the network with
/// scanForNetworksWithName:error: -> associateToNetwork:password:error:. Public API, no private symbol.
/// RISK: macOS 14+ hides SSIDs and can refuse a scan or an association from a process without Location
/// Services access (the helper is not an app bundle). Then the scan finds nothing and this returns
/// E_UNSUPPORTED ("network not found"); a refused association is E_DENIED. Neither echoes an NSError
/// description, which can carry the network name. The password lives only in the autoreleased NSString
/// handed to CoreWLAN and in the caller's Swift String; it is never copied anywhere else.
private func coreWLANJoin(ssid: String, password: String) -> ConnResult {
  guard let oc = ObjCBridge.shared, Runtime.framework("CoreWLAN", lazy: true) != nil,
        let clientClass = oc.cls("CWWiFiClient")
  else { return .fail("E_UNSUPPORTED", "CoreWLAN is not available") }
  let pool = oc.poolPush()
  defer { oc.poolPop(pool) }
  guard let client = oc.id(clientClass, "sharedWiFiClient"), let iface = oc.id(client, "interface") else {
    return .fail("E_UNSUPPORTED", "this Mac has no Wi-Fi interface")
  }
  guard oc.bool(iface, "powerOn") else { return .fail("E_DENIED", "Wi-Fi radio is off") }
  var scanError: RawPtr?
  let found = withUnsafeMutablePointer(to: &scanError) { oc.id(iface, "scanForNetworksWithName:error:", oc.string(ssid), UnsafeMutableRawPointer($0)) }
  guard let network = oc.id(found, "anyObject") else { return .fail("E_UNSUPPORTED", "the network was not found") }
  var joinError: RawPtr?
  let joined = withUnsafeMutablePointer(to: &joinError) {
    oc.bool(iface, "associateToNetwork:password:error:", network, oc.string(password), UnsafeMutableRawPointer($0))
  }
  return joined ? .ok(.null) : .fail("E_DENIED", "the network refused the credential")
}

/// Test runner: appends each argv to `log` as one JSON array per line and answers from `commands`
/// without running anything. An unlisted command answers status 127 with no output.
private func connRecordingRunner(log: String, commands: JSON?) -> ConnRunner {
  return { argv, _, _ in
    let line = encodeJSON(.array(argv.map { JSON.string($0) })) + "\n"
    let fd = log.withCString { open($0, O_WRONLY | O_CREAT | O_APPEND, 0o600) }
    if fd >= 0 {
      _ = Array(line.utf8).withUnsafeBytes { write(fd, $0.baseAddress!, $0.count) }
      close(fd)
    }
    if let commands, let canned = connText(commands, argv.joined(separator: " ")) {
      return ConnCommandResult(status: 0, stdout: canned)
    }
    return ConnCommandResult(status: 127, stdout: "")
  }
}

// MARK: - Files and processes

private func connReadFile(_ path: String, maxBytes: Int) -> [UInt8]? {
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

private func connPersist(_ path: String, _ state: JSON) -> Bool {
  let bytes = Array(encodeJSON(state).utf8)
  let fd = path.withCString { open($0, O_WRONLY | O_TRUNC) }
  if fd < 0 { return false }
  defer { close(fd) }
  var offset = 0
  while offset < bytes.count {
    let count = bytes.withUnsafeBytes { raw -> Int in
      guard let base = raw.baseAddress else { return -1 }
      return write(fd, base.advanced(by: offset), bytes.count - offset)
    }
    if count < 0 {
      if errno == EINTR { continue }
      return false
    }
    offset += count
  }
  return true
}

struct ConnCommandResult {
  var status: Int32
  var stdout: String
}

/// Runs one absolute-path command with stdin and stderr on /dev/null, stdout captured, and a deadline.
/// Output past `maxBytes` or a missed deadline kills the child and returns status 127.
private func connRun(_ argv: [String], maxBytes: Int = 200_000, timeoutMs: Int32 = 10_000) -> ConnCommandResult {
  guard let path = argv.first, !path.isEmpty else { return ConnCommandResult(status: 127, stdout: "") }
  var fds = [Int32](repeating: 0, count: 2)
  if pipe(&fds) != 0 { return ConnCommandResult(status: 127, stdout: "") }
  let readEnd = fds[0]
  let writeEnd = fds[1]
  var actions: posix_spawn_file_actions_t?
  if posix_spawn_file_actions_init(&actions) != 0 {
    close(readEnd)
    close(writeEnd)
    return ConnCommandResult(status: 127, stdout: "")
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
    return ConnCommandResult(status: 127, stdout: "")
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
    return ConnCommandResult(status: 127, stdout: "")
  }
  var collected: [UInt8] = []
  var buffer = [UInt8](repeating: 0, count: 8192)
  var killed = false
  var waited: Int32 = 0
  while true {
    var descriptor = pollfd(fd: readEnd, events: Int16(POLLIN), revents: 0)
    let ready = poll(&descriptor, 1, timeoutMs - waited > 0 ? min(500, timeoutMs - waited) : 0)
    if ready < 0 {
      if errno == EINTR { continue }
      break
    }
    if ready == 0 {
      waited += 500
      if waited >= timeoutMs {
        killed = true
        break
      }
      continue
    }
    let count = buffer.withUnsafeMutableBytes { raw -> ssize_t in
      guard let base = raw.baseAddress else { return -1 }
      return read(readEnd, base, raw.count)
    }
    if count < 0 {
      if errno == EINTR { continue }
      break
    }
    if count == 0 { break }
    if collected.count + Int(count) > maxBytes {
      killed = true
      break
    }
    collected.append(contentsOf: buffer[0..<Int(count)])
  }
  close(readEnd)
  if killed { _ = kill(pid, SIGKILL) }
  var waitStatus: Int32 = 0
  while waitpid(pid, &waitStatus, 0) < 0 && errno == EINTR {}
  if killed { return ConnCommandResult(status: 127, stdout: "") }
  let exited = waitStatus & 0x7f == 0
  let code: Int32 = exited ? (waitStatus >> 8) & 0xff : 127
  return ConnCommandResult(status: code, stdout: utf8String(collected) ?? "")
}
