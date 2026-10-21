import Darwin

/// The four grants named in T-100. Full Disk Access is onboarding, not this probe.
enum PermissionName: String, CaseIterable {
  case accessibility
  case screenRecording = "screen_recording"
  case microphone
  case automation

  var label: String {
    switch self {
    case .accessibility: return "Accessibility"
    case .screenRecording: return "Screen Recording"
    case .microphone: return "Microphone"
    case .automation: return "Automation"
    }
  }
}

enum PermissionState: String {
  case granted
  case denied
  case restricted
  case notDetermined = "not_determined"
}

enum ReadResult {
  case state(PermissionState)
  case unsupported(String)
}

enum BridgeSource {
  case states([String: String])
  case live
  case unavailable(String)
}

func sourceFromFixture(path: String?) -> BridgeSource {
  guard let path else { return .live }
  guard let bytes = readFile(path, maxBytes: 1_048_576), let text = utf8String(bytes) else {
    return .unavailable("permission fixture could not be read")
  }
  guard let json = parseJSON(text), case .object(let fields) = json else {
    return .unavailable("permission fixture could not be read")
  }
  var states: [String: String] = [:]
  for name in PermissionName.allCases {
    guard let value = fields.first(where: { $0.0 == name.rawValue })?.1 else {
      return .unavailable("permission fixture is missing a permission state")
    }
    guard case .string(let raw) = value, PermissionState(rawValue: raw) != nil else {
      return .unavailable("permission fixture has an unknown state")
    }
    states[name.rawValue] = raw
  }
  return .states(states)
}

func readPermission(_ source: BridgeSource, _ name: PermissionName, target: String?) -> ReadResult {
  switch source {
  case .unavailable(let explanation):
    return .unsupported(explanation)
  case .states(let states):
    guard let raw = states[name.rawValue], let state = PermissionState(rawValue: raw) else {
      return .unsupported("permission fixture has an unknown state")
    }
    return .state(state)
  case .live:
    return readLive(name, target: target)
  }
}

func sourceFromProcess() -> BridgeSource {
  guard let pointer = getenv("OMNIS_PERMISSION_FIXTURE") else { return .live }
  return sourceFromFixture(path: String(cString: pointer))
}

private func readFile(_ path: String, maxBytes: Int) -> [UInt8]? {
  return path.withCString { pointer in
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

// MARK: - Live checks
//
// These call the C entry points and never the request variants. Prompting
// would be a side effect: AXIsProcessTrustedWithOptions, CGRequestScreenCaptureAccess,
// requestAccessForMediaType:, and AEDetermine with askUserIfNeeded true are not used.
// Accessibility and Screen Recording are booleans. False is reported as denied
// because the read cannot split "never asked" from "denied" without a prompt.
// Automation is per target application. With no target_bundle_id there is no
// process-wide grant, so the state is not_determined and the API is not called.

private let cachedLive: LiveAPIs? = LiveAPIs.load()

private func readLive(_ name: PermissionName, target: String?) -> ReadResult {
  guard let apis = cachedLive else {
    return .unsupported("the OS permission API is unavailable")
  }
  switch name {
  case .accessibility:
    return .state(apis.trusted() ? .granted : .denied)
  case .screenRecording:
    return .state(apis.screen() ? .granted : .denied)
  case .microphone:
    let status = apis.microphoneStatus()
    switch status {
    case 3: return .state(.granted)
    case 2: return .state(.denied)
    case 1: return .state(.restricted)
    case 0: return .state(.notDetermined)
    default: return .unsupported("Microphone permission could not be read")
    }
  case .automation:
    guard let target else { return .state(.notDetermined) }
    return apis.automation(target)
  }
}

private struct LiveAPIs {
  let trusted: () -> Bool
  let screen: () -> Bool
  let microphoneStatus: () -> Int
  let automation: (String) -> ReadResult

  static func load() -> LiveAPIs? {
    guard let objc = dlopen("/usr/lib/libobjc.A.dylib", RTLD_LAZY),
      let applicationServices = dlopen(
        "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
        RTLD_LAZY
      ),
      let coreGraphics = dlopen(
        "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics",
        RTLD_LAZY
      ),
      let avFoundation = dlopen(
        "/System/Library/Frameworks/AVFoundation.framework/AVFoundation",
        RTLD_LAZY
      ),
      let appleEvents = dlopen(
        "/System/Library/Frameworks/CoreServices.framework/Frameworks/AE.framework/AE",
        RTLD_LAZY
      )
    else { return nil }

    guard let trustedSym = dlsym(applicationServices, "AXIsProcessTrusted"),
      let screenSym = dlsym(coreGraphics, "CGPreflightScreenCaptureAccess"),
      let getClassSym = dlsym(objc, "objc_getClass"),
      let selSym = dlsym(objc, "sel_registerName"),
      let msgSym = dlsym(objc, "objc_msgSend"),
      let mediaSym = dlsym(avFoundation, "AVMediaTypeAudio"),
      let createSym = dlsym(appleEvents, "AECreateDesc"),
      let determineSym = dlsym(appleEvents, "AEDeterminePermissionToAutomateTarget"),
      let disposeSym = dlsym(appleEvents, "AEDisposeDesc")
    else { return nil }

    let trustedFn = unsafeBitCast(trustedSym, to: (@convention(c) () -> Bool).self)
    let screenFn = unsafeBitCast(screenSym, to: (@convention(c) () -> Bool).self)
    let getClass = unsafeBitCast(getClassSym, to: (@convention(c) (UnsafePointer<CChar>) -> UnsafeMutableRawPointer?).self)
    let register = unsafeBitCast(selSym, to: (@convention(c) (UnsafePointer<CChar>) -> UnsafeMutableRawPointer).self)
    let send = unsafeBitCast(
      msgSym,
      to: (@convention(c) (UnsafeMutableRawPointer, UnsafeMutableRawPointer, UnsafeMutableRawPointer) -> Int).self
    )
    let create = unsafeBitCast(
      createSym,
      to: (@convention(c) (UInt32, UnsafeRawPointer?, Int, UnsafeMutableRawPointer) -> Int32).self
    )
    let determine = unsafeBitCast(
      determineSym,
      to: (@convention(c) (UnsafeRawPointer, UInt32, UInt32, UInt8) -> Int32).self
    )
    let dispose = unsafeBitCast(disposeSym, to: (@convention(c) (UnsafeMutableRawPointer) -> Int32).self)

    guard let device = getClass("AVCaptureDevice") else { return nil }
    let selector = register("authorizationStatusForMediaType:")
    let media = mediaSym.load(as: UnsafeMutableRawPointer.self)

    return LiveAPIs(
      trusted: trustedFn,
      screen: screenFn,
      microphoneStatus: { send(device, selector, media) },
      automation: { bundleId in
        automate(bundleId, create: create, determine: determine, dispose: dispose)
      }
    )
  }
}

private func automate(
  _ bundleId: String,
  create: @convention(c) (UInt32, UnsafeRawPointer?, Int, UnsafeMutableRawPointer) -> Int32,
  determine: @convention(c) (UnsafeRawPointer, UInt32, UInt32, UInt8) -> Int32,
  dispose: @convention(c) (UnsafeMutableRawPointer) -> Int32
) -> ReadResult {
  let bytes = Array(bundleId.utf8)
  var storage = [UInt8](repeating: 0, count: 32)
  let created = storage.withUnsafeMutableBytes { raw -> Int32 in
    bytes.withUnsafeBytes { bundle in
      create(0x6275_6E64, bundle.baseAddress, bundle.count, raw.baseAddress!)
    }
  }
  if created != 0 { return .unsupported("Automation permission could not be read") }
  let status = storage.withUnsafeMutableBytes { raw -> Int32 in
    // typeWildCard / typeWildCard, askUserIfNeeded false. The header says a
    // prompt is skipped and errAEEventWouldRequireUserConsent (-1744) is returned.
    determine(raw.baseAddress!, 0x2A2A_2A2A, 0x2A2A_2A2A, 0)
  }
  _ = storage.withUnsafeMutableBytes { raw in dispose(raw.baseAddress!) }
  switch status {
  case 0: return .state(.granted)
  case -1743: return .state(.denied)
  case -1744: return .state(.notDetermined)
  case -600: return .unsupported("Automation cannot be read because the target application is not running")
  default: return .unsupported("Automation permission could not be read")
  }
}
