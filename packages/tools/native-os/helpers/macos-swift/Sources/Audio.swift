import Darwin

/// Bridge.swift owns the dispatch switch. The integrator adds:
/// case "audio.read_output", "audio.write_output", "audio.list_devices",
///      "audio.set_route", "audio.read_input_gain", "audio.write_input_gain":
///   if let result = audioDispatch(method: method, params: params, dryRun: dryRun) { return result }
///
/// Links nothing: CoreAudio and CoreFoundation are opened with dlopen and called through dlsym,
/// like the other helper files (a plain `import CoreAudio` does not compile with the Command Line
/// Tools toolchain on some machines). Only public CoreAudio HAL properties are used. With `OMNIS_AUDIO_FIXTURE` set to a JSON file the helper
/// serves in-memory state read from that file and never opens a device:
/// {"volume":40,"muted":false,"input_gain":55,
///  "inputs":[{"id":"mic","name":"Mic"}],"outputs":[{"id":"spk","name":"Speakers"}],
///  "input_id":"mic","output_id":"spk"}
/// Writes change the in-memory state of this process only. The file is never written.

func audioDispatch(method: String, params: [(String, JSON)], dryRun: Bool) -> JSON? {
  switch method {
  case "audio.read_output", "audio.write_output", "audio.list_devices",
       "audio.set_route", "audio.read_input_gain", "audio.write_input_gain":
    break
  default:
    return nil
  }
  let body: JSON = .object(params)
  var backend: AudioBackend
  switch audioBackend() {
  case .unreadable:
    return audioError(dryRun, "E_UNSUPPORTED", "audio fixture could not be read")
  case .some(let chosen):
    backend = chosen
  }
  switch method {
  case "audio.read_output":
    guard let state = backend.readOutput() else { return audioNoDevice(dryRun) }
    return audioOk(dryRun, outputJSON(state), outputJSON(state), "an output read changes nothing")
  case "audio.write_output":
    guard let want = audioLevel(body, "volume"), let muted = audioFlag(body, "muted") else {
      return audioError(dryRun, "E_UNSUPPORTED", "arguments do not match the schema")
    }
    guard let before = backend.readOutput() else { return audioNoDevice(dryRun) }
    if dryRun {
      return audioOk(true, outputJSON(before), outputJSON((want, muted)), "dry run applies nothing")
    }
    if !backend.writeOutput(volume: want, muted: muted) {
      return audioError(false, "E_UNSUPPORTED", "the output device does not accept that change", before: outputJSON(before))
    }
    guard let after = backend.readOutput() else { return audioNoDevice(dryRun) }
    return audioOk(false, outputJSON(before), outputJSON(after), "the previous output state is in before")
  case "audio.list_devices":
    let route = routeJSON(backend)
    return audioOk(dryRun, route, route, "a device list changes nothing")
  case "audio.set_route":
    guard let role = audioString(body, "role"), role == "input" || role == "output",
          let device = audioString(body, "device_id")
    else {
      return audioError(dryRun, "E_UNSUPPORTED", "arguments do not match the schema")
    }
    let list = role == "input" ? backend.inputs() : backend.outputs()
    guard list.contains(where: { $0.id == device }) else {
      return audioError(dryRun, "E_UNSUPPORTED", "that audio device is not connected", before: routeJSON(backend))
    }
    let before = routeJSON(backend)
    if dryRun {
      let planned = routeJSON(backend, overrideRole: role, overrideId: device)
      return audioOk(true, before, planned, "dry run applies nothing")
    }
    if !backend.setRoute(role: role, id: device) {
      return audioError(false, "E_DENIED", "the device switch was refused", before: before)
    }
    return audioOk(false, before, routeJSON(backend), "the previous route is in before")
  case "audio.read_input_gain":
    guard let gain = backend.readGain(deviceId: nil) else {
      return audioError(dryRun, "E_UNSUPPORTED", "no input device exposes gain")
    }
    return audioOk(dryRun, gainJSON(gain), gainJSON(gain), "a gain read changes nothing")
  case "audio.write_input_gain":
    guard let want = audioLevel(body, "gain") else {
      return audioError(dryRun, "E_UNSUPPORTED", "arguments do not match the schema")
    }
    let device = audioString(body, "device_id")
    if let device, !backend.inputs().contains(where: { $0.id == device }) {
      return audioError(dryRun, "E_UNSUPPORTED", "that audio device is not connected")
    }
    guard let before = backend.readGain(deviceId: device) else {
      return audioError(dryRun, "E_UNSUPPORTED", "no input device exposes gain")
    }
    if dryRun {
      return audioOk(true, gainJSON(before), gainJSON((want, before.1)), "dry run applies nothing")
    }
    if !backend.writeGain(deviceId: before.1, gain: want) {
      return audioError(false, "E_UNSUPPORTED", "the input device does not accept that gain", before: gainJSON(before))
    }
    guard let after = backend.readGain(deviceId: before.1) else {
      return audioError(false, "E_PARTIAL", "the gain could not be read back", before: gainJSON(before))
    }
    return audioOk(false, gainJSON(before), gainJSON(after), "the previous gain is in before")
  default:
    return nil
  }
}

// MARK: JSON shapes

private typealias AudioDevice = (id: String, name: String)

private func outputJSON(_ state: (volume: Int, muted: Bool)) -> JSON {
  .object([("volume", .number(String(state.volume))), ("muted", .bool(state.muted))])
}

private func gainJSON(_ state: (gain: Int, device: String)) -> JSON {
  .object([("gain", .number(String(state.gain))), ("device_id", .string(state.device))])
}

private func routeJSON(_ backend: AudioBackend, overrideRole: String? = nil, overrideId: String? = nil) -> JSON {
  func devices(_ list: [AudioDevice]) -> JSON {
    .array(list.map { .object([("id", .string($0.id)), ("name", .string($0.name))]) })
  }
  var input = backend.defaultId(role: "input")
  var output = backend.defaultId(role: "output")
  if overrideRole == "input" { input = overrideId }
  if overrideRole == "output" { output = overrideId }
  return .object([
    ("inputs", devices(backend.inputs())),
    ("outputs", devices(backend.outputs())),
    ("input_id", input.map(JSON.string) ?? .null),
    ("output_id", output.map(JSON.string) ?? .null),
  ])
}

private func audioOk(_ dryRun: Bool, _ before: JSON, _ after: JSON, _ reason: String) -> JSON {
  .object([
    ("ok", .bool(true)),
    ("dry_run", .bool(dryRun)),
    ("before", before),
    ("after", after),
    ("undo_handle", .null),
    ("undo_unavailable_reason", .string(reason)),
  ])
}

private func audioError(_ dryRun: Bool, _ code: String, _ explanation: String, before: JSON = .null) -> JSON {
  .object([
    ("ok", .bool(false)),
    ("dry_run", .bool(dryRun)),
    ("before", before),
    ("after", .null),
    ("undo_handle", .null),
    ("undo_unavailable_reason", .string("the call failed before a reversible change was committed")),
    ("error", .object([("code", .string(code)), ("explanation", .string(explanation))])),
  ])
}

private func audioNoDevice(_ dryRun: Bool) -> JSON {
  audioError(dryRun, "E_UNSUPPORTED", "there is no default audio device")
}

private func audioString(_ body: JSON, _ key: String) -> String? {
  guard let value = body.field(key), case .string(let text) = value else { return nil }
  return text
}

private func audioLevel(_ body: JSON, _ key: String) -> Int? {
  guard let value = body.field(key) else { return nil }
  var text: String
  switch value {
  case .string(let raw): text = raw
  case .number(let raw): text = raw
  default: return nil
  }
  guard !text.isEmpty, text.utf8.count <= 3, let number = Int(text), number >= 0, number <= 100 else { return nil }
  text = ""
  return number
}

private func audioFlag(_ body: JSON, _ key: String) -> Bool? {
  guard let value = body.field(key) else { return nil }
  if case .bool(let flag) = value { return flag }
  if case .string(let text) = value {
    if text == "true" { return true }
    if text == "false" { return false }
  }
  return nil
}

// MARK: Backends

private protocol AudioBackend {
  func readOutput() -> (volume: Int, muted: Bool)?
  func writeOutput(volume: Int, muted: Bool) -> Bool
  func inputs() -> [AudioDevice]
  func outputs() -> [AudioDevice]
  func defaultId(role: String) -> String?
  func setRoute(role: String, id: String) -> Bool
  func readGain(deviceId: String?) -> (gain: Int, device: String)?
  func writeGain(deviceId: String, gain: Int) -> Bool
}

private enum AudioBackendChoice {
  case some(AudioBackend)
  case unreadable
}

private var fixtureBackend: FixtureAudio?

private func audioBackend() -> AudioBackendChoice {
  guard let pointer = getenv("OMNIS_AUDIO_FIXTURE") else { return .some(LiveAudio()) }
  if let existing = fixtureBackend { return .some(existing) }
  guard let bytes = audioReadFile(String(cString: pointer)), let text = utf8String(bytes),
        let json = parseJSON(text), let loaded = FixtureAudio(json)
  else { return .unreadable }
  fixtureBackend = loaded
  return .some(loaded)
}

private func audioReadFile(_ path: String) -> [UInt8]? {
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

private final class FixtureAudio: AudioBackend {
  var volume: Int
  var muted: Bool
  var gain: Int
  var inputList: [AudioDevice]
  var outputList: [AudioDevice]
  var inputId: String?
  var outputId: String?

  init?(_ json: JSON) {
    guard let volume = audioLevel(json, "volume"), let gain = audioLevel(json, "input_gain"),
          let mutedValue = json.field("muted"), case .bool(let muted) = mutedValue,
          let ins = FixtureAudio.devices(json, "inputs"), let outs = FixtureAudio.devices(json, "outputs")
    else { return nil }
    self.volume = volume
    self.gain = gain
    self.muted = muted
    inputList = ins
    outputList = outs
    inputId = audioString(json, "input_id")
    outputId = audioString(json, "output_id")
  }

  static func devices(_ json: JSON, _ key: String) -> [AudioDevice]? {
    guard let value = json.field(key), case .array(let items) = value else { return nil }
    var out: [AudioDevice] = []
    for item in items {
      guard let id = audioString(item, "id"), let name = audioString(item, "name") else { return nil }
      out.append((id, name))
    }
    return out
  }

  func readOutput() -> (volume: Int, muted: Bool)? { (volume, muted) }
  func writeOutput(volume: Int, muted: Bool) -> Bool {
    self.volume = volume
    self.muted = muted
    return true
  }
  func inputs() -> [AudioDevice] { inputList }
  func outputs() -> [AudioDevice] { outputList }
  func defaultId(role: String) -> String? { role == "input" ? inputId : outputId }
  func setRoute(role: String, id: String) -> Bool {
    if role == "input" { inputId = id } else { outputId = id }
    return true
  }
  func readGain(deviceId: String?) -> (gain: Int, device: String)? {
    guard let device = deviceId ?? inputId else { return nil }
    return (gain, device)
  }
  func writeGain(deviceId: String, gain: Int) -> Bool {
    self.gain = gain
    return true
  }
}

// MARK: Live CoreAudio (dlopen, public HAL properties only)

/// Same layout as AudioObjectPropertyAddress: three UInt32.
private struct AudioAddr {
  var selector: UInt32
  var scope: UInt32
  var element: UInt32
}

private func fourCC(_ text: StaticString) -> UInt32 {
  var value: UInt32 = 0
  text.withUTF8Buffer { buffer in
    for byte in buffer.prefix(4) { value = (value << 8) | UInt32(byte) }
  }
  return value
}

private typealias GetData = @convention(c) (UInt32, UnsafeRawPointer, UInt32, UnsafeRawPointer?, UnsafeMutablePointer<UInt32>, UnsafeMutableRawPointer) -> Int32
private typealias SetData = @convention(c) (UInt32, UnsafeRawPointer, UInt32, UnsafeRawPointer?, UInt32, UnsafeRawPointer) -> Int32
private typealias GetSize = @convention(c) (UInt32, UnsafeRawPointer, UInt32, UnsafeRawPointer?, UnsafeMutablePointer<UInt32>) -> Int32
private typealias HasProp = @convention(c) (UInt32, UnsafeRawPointer) -> UInt8
private typealias IsSettable = @convention(c) (UInt32, UnsafeRawPointer, UnsafeMutablePointer<UInt8>) -> Int32
private typealias CFLength = @convention(c) (UnsafeRawPointer) -> Int
private typealias CFMaxSize = @convention(c) (Int, UInt32) -> Int
private typealias CFGetCString = @convention(c) (UnsafeRawPointer, UnsafeMutablePointer<CChar>, Int, UInt32) -> UInt8
private typealias CFRel = @convention(c) (UnsafeRawPointer) -> Void

private struct CoreAudioAPI {
  let get: GetData
  let set: SetData
  let size: GetSize
  let has: HasProp
  let settable: IsSettable
  let length: CFLength
  let maxSize: CFMaxSize
  let cString: CFGetCString
  let release: CFRel
}

private let coreAudio: CoreAudioAPI? = {
  guard let audio = dlopen("/System/Library/Frameworks/CoreAudio.framework/CoreAudio", RTLD_NOW),
        let foundation = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", RTLD_NOW),
        let get = dlsym(audio, "AudioObjectGetPropertyData"),
        let set = dlsym(audio, "AudioObjectSetPropertyData"),
        let size = dlsym(audio, "AudioObjectGetPropertyDataSize"),
        let has = dlsym(audio, "AudioObjectHasProperty"),
        let settable = dlsym(audio, "AudioObjectIsPropertySettable"),
        let length = dlsym(foundation, "CFStringGetLength"),
        let maxSize = dlsym(foundation, "CFStringGetMaximumSizeForEncoding"),
        let cString = dlsym(foundation, "CFStringGetCString"),
        let release = dlsym(foundation, "CFRelease")
  else { return nil }
  return CoreAudioAPI(
    get: unsafeBitCast(get, to: GetData.self),
    set: unsafeBitCast(set, to: SetData.self),
    size: unsafeBitCast(size, to: GetSize.self),
    has: unsafeBitCast(has, to: HasProp.self),
    settable: unsafeBitCast(settable, to: IsSettable.self),
    length: unsafeBitCast(length, to: CFLength.self),
    maxSize: unsafeBitCast(maxSize, to: CFMaxSize.self),
    cString: unsafeBitCast(cString, to: CFGetCString.self),
    release: unsafeBitCast(release, to: CFRel.self)
  )
}()

private let systemObject: UInt32 = 1
private let scopeGlobal = fourCC("glob")
private let scopeInput = fourCC("inpt")
private let scopeOutput = fourCC("outp")
private let selDevices = fourCC("dev#")
private let selDefaultInput = fourCC("dIn ")
private let selDefaultOutput = fourCC("dOut")
private let selStreams = fourCC("stm#")
private let selUID = fourCC("uid ")
private let selName = fourCC("lnam")
private let selVolume = fourCC("volm")
private let selMute = fourCC("mute")
/// kAudioHardwareServiceDeviceProperty_VirtualMainVolume. Declared in AudioToolbox, served
/// through the same public AudioObject calls, so only the code is needed here.
private let selVirtualMainVolume = fourCC("vmvc")

private func addr(_ selector: UInt32, _ scope: UInt32 = scopeGlobal, _ element: UInt32 = 0) -> AudioAddr {
  AudioAddr(selector: selector, scope: scope, element: element)
}

private func hasProperty(_ object: UInt32, _ address: AudioAddr) -> Bool {
  guard let api = coreAudio else { return false }
  var copy = address
  return api.has(object, &copy) != 0
}

private func isSettable(_ object: UInt32, _ address: AudioAddr) -> Bool {
  guard let api = coreAudio else { return false }
  var copy = address
  var flag: UInt8 = 0
  return api.settable(object, &copy, &flag) == 0 && flag != 0
}

private func getValue<T>(_ object: UInt32, _ address: AudioAddr, _ initial: T) -> T? {
  guard let api = coreAudio else { return nil }
  var copy = address
  var value = initial
  var size = UInt32(MemoryLayout<T>.size)
  let status = withUnsafeMutablePointer(to: &value) { api.get(object, &copy, 0, nil, &size, UnsafeMutableRawPointer($0)) }
  return status == 0 ? value : nil
}

private func setValue<T>(_ object: UInt32, _ address: AudioAddr, _ value: T) -> Bool {
  guard let api = coreAudio else { return false }
  var copy = address
  var number = value
  return withUnsafePointer(to: &number) {
    api.set(object, &copy, 0, nil, UInt32(MemoryLayout<T>.size), UnsafeRawPointer($0))
  } == 0
}

private func getFloat(_ object: UInt32, _ address: AudioAddr) -> Float? { getValue(object, address, Float32(0)) }
private func getUInt32(_ object: UInt32, _ address: AudioAddr) -> UInt32? { getValue(object, address, UInt32(0)) }

private func getString(_ object: UInt32, _ selector: UInt32) -> String? {
  guard let api = coreAudio, let ref: UnsafeRawPointer = getValue(object, addr(selector), UnsafeRawPointer?.none) ?? nil
  else { return nil }
  defer { api.release(ref) }
  let capacity = api.maxSize(api.length(ref), 0x0800_0100) + 1
  var buffer = [CChar](repeating: 0, count: capacity)
  guard api.cString(ref, &buffer, capacity, 0x0800_0100) != 0 else { return nil }
  return String(cString: buffer)
}

/// Device ids must match [A-Za-z0-9._-]{1,128}. CoreAudio UIDs carry ':' and ','.
private func safeId(_ uid: String) -> String {
  var out = ""
  for scalar in uid.unicodeScalars {
    let ok = (scalar >= "A" && scalar <= "Z") || (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9")
      || scalar == "." || scalar == "_" || scalar == "-"
    out.unicodeScalars.append(ok ? scalar : "_")
    if out.utf8.count >= 128 { break }
  }
  return out.isEmpty ? "device" : out
}

private func safeName(_ name: String, fallback: String) -> String {
  var out = ""
  for scalar in name.unicodeScalars where scalar.value >= 32 && scalar.value != 127 {
    out.unicodeScalars.append(scalar)
    if out.unicodeScalars.count >= 200 { break }
  }
  return out.isEmpty ? fallback : out
}

private final class LiveAudio: AudioBackend {
  private func allDevices() -> [UInt32] {
    guard let api = coreAudio else { return [] }
    var address = addr(selDevices)
    var size: UInt32 = 0
    guard api.size(systemObject, &address, 0, nil, &size) == 0, size > 0 else { return [] }
    var list = [UInt32](repeating: 0, count: Int(size) / MemoryLayout<UInt32>.size)
    let status = list.withUnsafeMutableBytes { api.get(systemObject, &address, 0, nil, &size, $0.baseAddress!) }
    return status == 0 ? list : []
  }

  private func hasStreams(_ device: UInt32, _ scope: UInt32) -> Bool {
    guard let api = coreAudio else { return false }
    var address = addr(selStreams, scope)
    var size: UInt32 = 0
    return api.size(device, &address, 0, nil, &size) == 0 && size > 0
  }

  private func listed(_ scope: UInt32) -> [(UInt32, AudioDevice)] {
    var out: [(UInt32, AudioDevice)] = []
    for device in allDevices() where hasStreams(device, scope) {
      guard let uid = getString(device, selUID) else { continue }
      let id = safeId(uid)
      out.append((device, (id, safeName(getString(device, selName) ?? "", fallback: id))))
    }
    return out
  }

  private func defaultDevice(_ role: String) -> UInt32? {
    guard let value = getUInt32(systemObject, addr(role == "input" ? selDefaultInput : selDefaultOutput)), value != 0 else { return nil }
    return value
  }

  /// Elements that carry a scalar: the main element, else channels 1 and 2.
  private func scalarAddresses(_ device: UInt32, _ selector: UInt32, _ scope: UInt32) -> [AudioAddr] {
    let main = addr(selector, scope, 0)
    if hasProperty(device, main) { return [main] }
    return [1, 2].map { addr(selector, scope, UInt32($0)) }.filter { hasProperty(device, $0) }
  }

  private func readScalar(_ device: UInt32, _ addresses: [AudioAddr]) -> Int? {
    var values: [Float] = []
    for address in addresses {
      if let value = getFloat(device, address) { values.append(value) }
    }
    if values.isEmpty { return nil }
    return Int(((values.reduce(0, +) / Float(values.count)) * 100).rounded())
  }

  func readOutput() -> (volume: Int, muted: Bool)? {
    guard let device = defaultDevice("output") else { return nil }
    let volume = readScalar(device, scalarAddresses(device, selVirtualMainVolume, scopeOutput))
      ?? readScalar(device, scalarAddresses(device, selVolume, scopeOutput))
    guard let volume else { return nil }
    var muted = false
    if let address = scalarAddresses(device, selMute, scopeOutput).first {
      muted = (getUInt32(device, address) ?? 0) != 0
    }
    return (max(0, min(100, volume)), muted)
  }

  func writeOutput(volume: Int, muted: Bool) -> Bool {
    guard let device = defaultDevice("output") else { return false }
    var targets = scalarAddresses(device, selVirtualMainVolume, scopeOutput)
    if targets.isEmpty { targets = scalarAddresses(device, selVolume, scopeOutput) }
    let writable = targets.filter { isSettable(device, $0) }
    if writable.isEmpty { return false }
    for address in writable where !setValue(device, address, Float32(volume) / 100) { return false }
    if let address = scalarAddresses(device, selMute, scopeOutput).first, isSettable(device, address) {
      return setValue(device, address, UInt32(muted ? 1 : 0))
    }
    return !muted
  }

  func inputs() -> [AudioDevice] { listed(scopeInput).map { $0.1 } }
  func outputs() -> [AudioDevice] { listed(scopeOutput).map { $0.1 } }

  func defaultId(role: String) -> String? {
    guard let device = defaultDevice(role), let uid = getString(device, selUID) else { return nil }
    return safeId(uid)
  }

  func setRoute(role: String, id: String) -> Bool {
    guard let match = listed(role == "input" ? scopeInput : scopeOutput).first(where: { $0.1.id == id }) else { return false }
    return setValue(systemObject, addr(role == "input" ? selDefaultInput : selDefaultOutput), match.0)
  }

  private func inputDevice(_ id: String?) -> (UInt32, String)? {
    if let id {
      guard let match = listed(scopeInput).first(where: { $0.1.id == id }) else { return nil }
      return (match.0, id)
    }
    guard let device = defaultDevice("input"), let uid = getString(device, selUID) else { return nil }
    return (device, safeId(uid))
  }

  func readGain(deviceId: String?) -> (gain: Int, device: String)? {
    guard let (device, id) = inputDevice(deviceId),
          let gain = readScalar(device, scalarAddresses(device, selVolume, scopeInput))
    else { return nil }
    return (max(0, min(100, gain)), id)
  }

  func writeGain(deviceId: String, gain: Int) -> Bool {
    guard let (device, _) = inputDevice(deviceId) else { return false }
    let targets = scalarAddresses(device, selVolume, scopeInput).filter { isSettable(device, $0) }
    if targets.isEmpty { return false }
    for address in targets where !setValue(device, address, Float32(gain) / 100) { return false }
    return true
  }
}
