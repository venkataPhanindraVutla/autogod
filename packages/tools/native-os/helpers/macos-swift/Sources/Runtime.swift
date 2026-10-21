import Darwin

/// The one place the helper loads frameworks and resolves symbols. The Command Line Tools on the
/// build machines cannot compile `import Foundation` (error: redefinition of module
/// 'SwiftBridging'), so nothing is linked beyond libSystem. Every framework is opened with dlopen,
/// every C entry point is resolved with dlsym, and Objective-C is reached through libobjc's
/// objc_msgSend. Groups (Audio, Display, Apps, Utilities, Connectivity, Permissions, GUI) call
/// this file and never call dlopen or dlsym themselves.
///
/// A symbol or framework that is missing returns nil and the caller reports E_UNSUPPORTED; nothing
/// here traps. Private APIs are not resolved by the shared layers. Each one lives in a single
/// function that names its risk: `axPrivateWindowNumber` here, `DisplayServices`, `IOAVService`
/// and `CBBlueLightClient` in Display.swift.

typealias RawPtr = UnsafeMutableRawPointer

enum Runtime {
  /// RTLD_DEFAULT: search the images already loaded into the process.
  static let defaultScope = UnsafeMutableRawPointer(bitPattern: -2)

  static func open(_ path: String, lazy: Bool = false) -> RawPtr? {
    dlopen(path, lazy ? RTLD_LAZY : RTLD_NOW)
  }

  static func framework(_ name: String, lazy: Bool = false) -> RawPtr? {
    open("/System/Library/Frameworks/\(name).framework/\(name)", lazy: lazy)
  }

  /// Private frameworks may vanish or change in any macOS release. The caller owns the risk comment.
  static func privateFramework(_ name: String) -> RawPtr? {
    open("/System/Library/PrivateFrameworks/\(name).framework/\(name)")
  }

  /// A C function, cast to the exact signature the caller states.
  static func symbol<T>(_ handle: RawPtr?, _ name: String, as type: T.Type) -> T? {
    guard let handle, let found = dlsym(handle, name) else { return nil }
    return unsafeBitCast(found, to: type)
  }

  /// An exported data symbol (for example `kCFBooleanTrue`), read as one value of `type`.
  static func data<T>(_ handle: RawPtr?, _ name: String, as type: T.Type) -> T? {
    guard let handle, let found = dlsym(handle, name) else { return nil }
    return found.load(as: type)
  }

  static let coreFoundation = framework("CoreFoundation")
  static let coreGraphics = framework("CoreGraphics")
  static let ioKit = framework("IOKit")
  static let applicationServices = framework("ApplicationServices", lazy: true)
}

// MARK: - Objective-C runtime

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
    guard let objc = Runtime.open("/usr/lib/libobjc.A.dylib", lazy: true),
      let getClass = Runtime.symbol(objc, "objc_getClass", as: (@convention(c) (UnsafePointer<CChar>) -> RawPtr?).self),
      let register = Runtime.symbol(objc, "sel_registerName", as: (@convention(c) (UnsafePointer<CChar>) -> RawPtr).self),
      let push = Runtime.symbol(objc, "objc_autoreleasePoolPush", as: (@convention(c) () -> RawPtr?).self),
      let pop = Runtime.symbol(objc, "objc_autoreleasePoolPop", as: (@convention(c) (RawPtr?) -> Void).self),
      let msg = dlsym(objc, "objc_msgSend")
    else { return nil }
    return ObjCBridge(getClass: getClass, register: register, push: push, pop: pop, msg: msg)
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
  /// A message with an arbitrary C signature, for the few calls the typed helpers do not cover
  /// (struct out-parameters, unusual argument lists). `type` must match the method exactly.
  func raw<T>(_ type: T.Type) -> T { unsafeBitCast(msg, to: type) }
  func intId(_ o: RawPtr?, _ s: String, _ a: RawPtr?) -> Int {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, RawPtr?) -> Int).self)(o, sel(s), a)
  }
  /// Three object arguments, BOOL result: `associateToNetwork:password:error:` and similar.
  func bool(_ o: RawPtr?, _ s: String, _ a: RawPtr?, _ b: RawPtr?, _ c: RawPtr?) -> Bool {
    unsafeBitCast(msg, to: (@convention(c) (RawPtr?, RawPtr, RawPtr?, RawPtr?, RawPtr?) -> Bool).self)(o, sel(s), a, b, c)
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

// MARK: - CoreFoundation

/// CoreFoundation entry points shared by every group. References are `RawPtr` throughout; an
/// object returned by a Create or Copy function is owned by the caller and must be released.
final class CF {
  static let shared: CF? = CF.load()
  static let utf8: UInt32 = 0x0800_0100

  private let createString: @convention(c) (RawPtr?, UnsafePointer<CChar>, UInt32) -> RawPtr?
  private let stringLength: @convention(c) (RawPtr) -> Int
  private let stringMax: @convention(c) (Int, UInt32) -> Int
  private let stringChars: @convention(c) (RawPtr, UnsafeMutablePointer<CChar>, Int, UInt32) -> UInt8
  private let numberValue: @convention(c) (RawPtr, Int, UnsafeMutableRawPointer) -> UInt8
  private let dataCreate: @convention(c) (RawPtr?, Int) -> RawPtr?
  private let dataLength: @convention(c) (RawPtr) -> Int
  private let dataBytes: @convention(c) (RawPtr) -> UnsafePointer<UInt8>?
  let release: @convention(c) (RawPtr) -> Void
  let retain: @convention(c) (RawPtr) -> RawPtr?
  let arrayCount: @convention(c) (RawPtr) -> Int
  let arrayAt: @convention(c) (RawPtr, Int) -> RawPtr?
  let boolValue: @convention(c) (RawPtr) -> Bool
  let equal: @convention(c) (RawPtr, RawPtr) -> Bool
  let typeOf: @convention(c) (RawPtr) -> UInt
  let boolType: @convention(c) () -> UInt
  let stringType: @convention(c) () -> UInt
  let numberType: @convention(c) () -> UInt
  private let runLoopRun: @convention(c) (RawPtr?, Double, UInt8) -> Int32
  private let runLoopMode: RawPtr?
  let kTrue: RawPtr
  let kFalse: RawPtr

  private init(
    createString: @escaping @convention(c) (RawPtr?, UnsafePointer<CChar>, UInt32) -> RawPtr?,
    stringLength: @escaping @convention(c) (RawPtr) -> Int,
    stringMax: @escaping @convention(c) (Int, UInt32) -> Int,
    stringChars: @escaping @convention(c) (RawPtr, UnsafeMutablePointer<CChar>, Int, UInt32) -> UInt8,
    numberValue: @escaping @convention(c) (RawPtr, Int, UnsafeMutableRawPointer) -> UInt8,
    dataCreate: @escaping @convention(c) (RawPtr?, Int) -> RawPtr?,
    dataLength: @escaping @convention(c) (RawPtr) -> Int,
    dataBytes: @escaping @convention(c) (RawPtr) -> UnsafePointer<UInt8>?,
    release: @escaping @convention(c) (RawPtr) -> Void,
    retain: @escaping @convention(c) (RawPtr) -> RawPtr?,
    arrayCount: @escaping @convention(c) (RawPtr) -> Int,
    arrayAt: @escaping @convention(c) (RawPtr, Int) -> RawPtr?,
    boolValue: @escaping @convention(c) (RawPtr) -> Bool,
    equal: @escaping @convention(c) (RawPtr, RawPtr) -> Bool,
    typeOf: @escaping @convention(c) (RawPtr) -> UInt,
    boolType: @escaping @convention(c) () -> UInt,
    stringType: @escaping @convention(c) () -> UInt,
    numberType: @escaping @convention(c) () -> UInt,
    runLoopRun: @escaping @convention(c) (RawPtr?, Double, UInt8) -> Int32,
    runLoopMode: RawPtr?,
    kTrue: RawPtr,
    kFalse: RawPtr
  ) {
    self.createString = createString
    self.stringLength = stringLength
    self.stringMax = stringMax
    self.stringChars = stringChars
    self.numberValue = numberValue
    self.dataCreate = dataCreate
    self.dataLength = dataLength
    self.dataBytes = dataBytes
    self.release = release
    self.retain = retain
    self.arrayCount = arrayCount
    self.arrayAt = arrayAt
    self.boolValue = boolValue
    self.equal = equal
    self.typeOf = typeOf
    self.boolType = boolType
    self.stringType = stringType
    self.numberType = numberType
    self.runLoopRun = runLoopRun
    self.runLoopMode = runLoopMode
    self.kTrue = kTrue
    self.kFalse = kFalse
  }

  private static func load() -> CF? {
    let core = Runtime.coreFoundation
    guard
      let createString = Runtime.symbol(core, "CFStringCreateWithCString", as: (@convention(c) (RawPtr?, UnsafePointer<CChar>, UInt32) -> RawPtr?).self),
      let stringLength = Runtime.symbol(core, "CFStringGetLength", as: (@convention(c) (RawPtr) -> Int).self),
      let stringMax = Runtime.symbol(core, "CFStringGetMaximumSizeForEncoding", as: (@convention(c) (Int, UInt32) -> Int).self),
      let stringChars = Runtime.symbol(core, "CFStringGetCString", as: (@convention(c) (RawPtr, UnsafeMutablePointer<CChar>, Int, UInt32) -> UInt8).self),
      let numberValue = Runtime.symbol(core, "CFNumberGetValue", as: (@convention(c) (RawPtr, Int, UnsafeMutableRawPointer) -> UInt8).self),
      let dataCreate = Runtime.symbol(core, "CFDataCreateMutable", as: (@convention(c) (RawPtr?, Int) -> RawPtr?).self),
      let dataLength = Runtime.symbol(core, "CFDataGetLength", as: (@convention(c) (RawPtr) -> Int).self),
      let dataBytes = Runtime.symbol(core, "CFDataGetBytePtr", as: (@convention(c) (RawPtr) -> UnsafePointer<UInt8>?).self),
      let release = Runtime.symbol(core, "CFRelease", as: (@convention(c) (RawPtr) -> Void).self),
      let retain = Runtime.symbol(core, "CFRetain", as: (@convention(c) (RawPtr) -> RawPtr?).self),
      let arrayCount = Runtime.symbol(core, "CFArrayGetCount", as: (@convention(c) (RawPtr) -> Int).self),
      let arrayAt = Runtime.symbol(core, "CFArrayGetValueAtIndex", as: (@convention(c) (RawPtr, Int) -> RawPtr?).self),
      let boolValue = Runtime.symbol(core, "CFBooleanGetValue", as: (@convention(c) (RawPtr) -> Bool).self),
      let equal = Runtime.symbol(core, "CFEqual", as: (@convention(c) (RawPtr, RawPtr) -> Bool).self),
      let typeOf = Runtime.symbol(core, "CFGetTypeID", as: (@convention(c) (RawPtr) -> UInt).self),
      let boolType = Runtime.symbol(core, "CFBooleanGetTypeID", as: (@convention(c) () -> UInt).self),
      let stringType = Runtime.symbol(core, "CFStringGetTypeID", as: (@convention(c) () -> UInt).self),
      let numberType = Runtime.symbol(core, "CFNumberGetTypeID", as: (@convention(c) () -> UInt).self),
      let runLoopRun = Runtime.symbol(core, "CFRunLoopRunInMode", as: (@convention(c) (RawPtr?, Double, UInt8) -> Int32).self),
      let kTrue = Runtime.data(core, "kCFBooleanTrue", as: RawPtr?.self) ?? nil,
      let kFalse = Runtime.data(core, "kCFBooleanFalse", as: RawPtr?.self) ?? nil
    else { return nil }
    return CF(
      createString: createString, stringLength: stringLength, stringMax: stringMax, stringChars: stringChars,
      numberValue: numberValue, dataCreate: dataCreate, dataLength: dataLength, dataBytes: dataBytes,
      release: release, retain: retain, arrayCount: arrayCount, arrayAt: arrayAt, boolValue: boolValue,
      equal: equal, typeOf: typeOf, boolType: boolType, stringType: stringType, numberType: numberType,
      runLoopRun: runLoopRun, runLoopMode: Runtime.data(core, "kCFRunLoopDefaultMode", as: RawPtr?.self) ?? nil,
      kTrue: kTrue, kFalse: kFalse
    )
  }

  /// A new CFString. The caller releases it.
  func string(_ text: String) -> RawPtr? { text.withCString { createString(nil, $0, CF.utf8) } }

  /// Swift text from a CFString. Does not release `ref`.
  func text(_ ref: RawPtr) -> String? {
    let capacity = stringMax(stringLength(ref), CF.utf8) + 1
    var buffer = [CChar](repeating: 0, count: capacity)
    guard stringChars(ref, &buffer, capacity, CF.utf8) != 0 else { return nil }
    return String(cString: buffer)
  }

  /// A CFString, CFBoolean ("1"/"0") or CFNumber rendered as text; nil for any other type.
  func scalarText(_ ref: RawPtr) -> String? {
    let kind = typeOf(ref)
    if kind == stringType() { return text(ref) }
    if kind == boolType() { return boolValue(ref) ? "1" : "0" }
    if kind == numberType() {
      var value: Double = 0
      guard numberValue(ref, 13, &value) != 0 else { return nil }  // kCFNumberDoubleType
      if value == value.rounded(), abs(value) < 1e15 { return String(Int64(value)) }
      return String(value)
    }
    return nil
  }

  func isBool(_ ref: RawPtr) -> Bool { typeOf(ref) == boolType() }

  /// The bytes of a CFData. Does not release `ref`.
  func bytes(_ ref: RawPtr) -> [UInt8] {
    guard let base = dataBytes(ref) else { return [] }
    return Array(UnsafeBufferPointer(start: base, count: dataLength(ref)))
  }

  /// A new, empty CFMutableData. The caller releases it.
  func mutableData() -> RawPtr? { dataCreate(nil, 0) }

  /// Runs the current run loop for `seconds` so an app's events and AX updates are delivered.
  func pump(_ seconds: Double) {
    if let mode = runLoopMode {
      _ = runLoopRun(mode, seconds, 0)
    } else {
      usleep(UInt32(seconds * 1_000_000))
    }
  }
}

// MARK: - Accessibility (ApplicationServices)

/// Public AXUIElement entry points. Used by Apps.swift (windows) and GUI.swift (element tree).
final class AXRuntime {
  static let shared: AXRuntime? = AXRuntime.load()

  let trusted: @convention(c) () -> Bool
  let createApplication: @convention(c) (Int32) -> RawPtr?
  let copyAttribute: @convention(c) (RawPtr, RawPtr, UnsafeMutablePointer<RawPtr?>) -> Int32
  let setAttribute: @convention(c) (RawPtr, RawPtr, RawPtr) -> Int32
  let perform: @convention(c) (RawPtr, RawPtr) -> Int32
  let isSettable: @convention(c) (RawPtr, RawPtr, UnsafeMutablePointer<UInt8>) -> Int32
  let setTimeout: @convention(c) (RawPtr, Float) -> Int32
  let valueCreate: @convention(c) (UInt32, UnsafeRawPointer) -> RawPtr?
  let valueGet: @convention(c) (RawPtr, UInt32, UnsafeMutableRawPointer) -> Bool

  private init(
    trusted: @escaping @convention(c) () -> Bool,
    createApplication: @escaping @convention(c) (Int32) -> RawPtr?,
    copyAttribute: @escaping @convention(c) (RawPtr, RawPtr, UnsafeMutablePointer<RawPtr?>) -> Int32,
    setAttribute: @escaping @convention(c) (RawPtr, RawPtr, RawPtr) -> Int32,
    perform: @escaping @convention(c) (RawPtr, RawPtr) -> Int32,
    isSettable: @escaping @convention(c) (RawPtr, RawPtr, UnsafeMutablePointer<UInt8>) -> Int32,
    setTimeout: @escaping @convention(c) (RawPtr, Float) -> Int32,
    valueCreate: @escaping @convention(c) (UInt32, UnsafeRawPointer) -> RawPtr?,
    valueGet: @escaping @convention(c) (RawPtr, UInt32, UnsafeMutableRawPointer) -> Bool
  ) {
    self.trusted = trusted
    self.createApplication = createApplication
    self.copyAttribute = copyAttribute
    self.setAttribute = setAttribute
    self.perform = perform
    self.isSettable = isSettable
    self.setTimeout = setTimeout
    self.valueCreate = valueCreate
    self.valueGet = valueGet
  }

  private static func load() -> AXRuntime? {
    let h = Runtime.applicationServices
    guard
      let trusted = Runtime.symbol(h, "AXIsProcessTrusted", as: (@convention(c) () -> Bool).self),
      let create = Runtime.symbol(h, "AXUIElementCreateApplication", as: (@convention(c) (Int32) -> RawPtr?).self),
      let copy = Runtime.symbol(h, "AXUIElementCopyAttributeValue", as: (@convention(c) (RawPtr, RawPtr, UnsafeMutablePointer<RawPtr?>) -> Int32).self),
      let set = Runtime.symbol(h, "AXUIElementSetAttributeValue", as: (@convention(c) (RawPtr, RawPtr, RawPtr) -> Int32).self),
      let perform = Runtime.symbol(h, "AXUIElementPerformAction", as: (@convention(c) (RawPtr, RawPtr) -> Int32).self),
      let settable = Runtime.symbol(h, "AXUIElementIsAttributeSettable", as: (@convention(c) (RawPtr, RawPtr, UnsafeMutablePointer<UInt8>) -> Int32).self),
      let timeout = Runtime.symbol(h, "AXUIElementSetMessagingTimeout", as: (@convention(c) (RawPtr, Float) -> Int32).self),
      let valueCreate = Runtime.symbol(h, "AXValueCreate", as: (@convention(c) (UInt32, UnsafeRawPointer) -> RawPtr?).self),
      let valueGet = Runtime.symbol(h, "AXValueGetValue", as: (@convention(c) (RawPtr, UInt32, UnsafeMutableRawPointer) -> Bool).self)
    else { return nil }
    return AXRuntime(
      trusted: trusted, createApplication: create, copyAttribute: copy, setAttribute: set, perform: perform,
      isSettable: settable, setTimeout: timeout, valueCreate: valueCreate, valueGet: valueGet
    )
  }
}

/// PRIVATE API: `_AXUIElementGetWindow` (ApplicationServices, undocumented). It maps an AX window
/// element to its CGWindowID, which is the only stable window number macOS offers.
/// RISK: not in any header; Apple can rename or remove it in any release. It is resolved here and
/// nowhere else. When it is missing this returns nil, `axWindowNumberAvailable` is false, and the
/// window methods answer E_UNSUPPORTED. Nothing else depends on it.
private let axPrivateWindowNumber: (@convention(c) (RawPtr, UnsafeMutablePointer<UInt32>) -> Int32)? =
  Runtime.symbol(Runtime.applicationServices, "_AXUIElementGetWindow", as: (@convention(c) (RawPtr, UnsafeMutablePointer<UInt32>) -> Int32).self)

var axWindowNumberAvailable: Bool { axPrivateWindowNumber != nil }

func axWindowNumber(_ element: RawPtr) -> UInt32? {
  guard let lookup = axPrivateWindowNumber else { return nil }
  var value: UInt32 = 0
  return lookup(element, &value) == 0 && value != 0 ? value : nil
}

// MARK: - CoreGraphics events, display mode and capture (public API)

/// CGEvent posting, the HID input counters, the main display's size, and screen capture.
///
/// ABI note: CGPoint is passed as two Doubles (same registers on arm64 and x86_64). CGRect is not
/// expressible without a C struct, so `captureScreen` is arm64 only (a CGRect of four Doubles is a
/// homogeneous float aggregate there); elsewhere it reports the capture as unavailable.
/// CGWindowListCreateImage is public but marked obsoleted from macOS 15 headers in favour of
/// ScreenCaptureKit. RISK: the symbol can disappear in a future release; a missing symbol returns
/// nil and the caller reports the capture as unavailable.
final class CGRuntime {
  static let shared: CGRuntime? = CGRuntime.load()

  private let sourceCreate: @convention(c) (Int32) -> RawPtr?
  private let mouseCreate: @convention(c) (RawPtr?, UInt32, Double, Double, UInt32) -> RawPtr?
  private let keyCreate: @convention(c) (RawPtr?, UInt16, Bool) -> RawPtr?
  private let keySetString: @convention(c) (RawPtr, Int, UnsafePointer<UInt16>) -> Void
  private let setFlags: @convention(c) (RawPtr, UInt64) -> Void
  private let scrollCreate: @convention(c) (RawPtr?, UInt32, UInt32, Int32, Int32, Int32) -> RawPtr?
  private let post: @convention(c) (UInt32, RawPtr) -> Void
  private let counter: @convention(c) (Int32, UInt32) -> UInt32
  private let mainDisplay: @convention(c) () -> UInt32
  private let copyMode: @convention(c) (UInt32) -> RawPtr?
  private let modeWidth: @convention(c) (RawPtr) -> Int
  private let modeHeight: @convention(c) (RawPtr) -> Int
  private let modeRelease: @convention(c) (RawPtr) -> Void
  private let windowImage: (@convention(c) (Double, Double, Double, Double, UInt32, UInt32, UInt32) -> RawPtr?)?
  private let imageRelease: @convention(c) (RawPtr) -> Void
  private let destCreate: @convention(c) (RawPtr, RawPtr, Int, RawPtr?) -> RawPtr?
  private let destAdd: @convention(c) (RawPtr, RawPtr, RawPtr?) -> Void
  private let destFinish: @convention(c) (RawPtr) -> Bool

  private init(
    sourceCreate: @escaping @convention(c) (Int32) -> RawPtr?,
    mouseCreate: @escaping @convention(c) (RawPtr?, UInt32, Double, Double, UInt32) -> RawPtr?,
    keyCreate: @escaping @convention(c) (RawPtr?, UInt16, Bool) -> RawPtr?,
    keySetString: @escaping @convention(c) (RawPtr, Int, UnsafePointer<UInt16>) -> Void,
    setFlags: @escaping @convention(c) (RawPtr, UInt64) -> Void,
    scrollCreate: @escaping @convention(c) (RawPtr?, UInt32, UInt32, Int32, Int32, Int32) -> RawPtr?,
    post: @escaping @convention(c) (UInt32, RawPtr) -> Void,
    counter: @escaping @convention(c) (Int32, UInt32) -> UInt32,
    mainDisplay: @escaping @convention(c) () -> UInt32,
    copyMode: @escaping @convention(c) (UInt32) -> RawPtr?,
    modeWidth: @escaping @convention(c) (RawPtr) -> Int,
    modeHeight: @escaping @convention(c) (RawPtr) -> Int,
    modeRelease: @escaping @convention(c) (RawPtr) -> Void,
    windowImage: (@convention(c) (Double, Double, Double, Double, UInt32, UInt32, UInt32) -> RawPtr?)?,
    imageRelease: @escaping @convention(c) (RawPtr) -> Void,
    destCreate: @escaping @convention(c) (RawPtr, RawPtr, Int, RawPtr?) -> RawPtr?,
    destAdd: @escaping @convention(c) (RawPtr, RawPtr, RawPtr?) -> Void,
    destFinish: @escaping @convention(c) (RawPtr) -> Bool
  ) {
    self.sourceCreate = sourceCreate
    self.mouseCreate = mouseCreate
    self.keyCreate = keyCreate
    self.keySetString = keySetString
    self.setFlags = setFlags
    self.scrollCreate = scrollCreate
    self.post = post
    self.counter = counter
    self.mainDisplay = mainDisplay
    self.copyMode = copyMode
    self.modeWidth = modeWidth
    self.modeHeight = modeHeight
    self.modeRelease = modeRelease
    self.windowImage = windowImage
    self.imageRelease = imageRelease
    self.destCreate = destCreate
    self.destAdd = destAdd
    self.destFinish = destFinish
  }

  private static func load() -> CGRuntime? {
    let g = Runtime.coreGraphics
    let io = Runtime.framework("ImageIO", lazy: true)
    guard
      let sourceCreate = Runtime.symbol(g, "CGEventSourceCreate", as: (@convention(c) (Int32) -> RawPtr?).self),
      let mouseCreate = Runtime.symbol(g, "CGEventCreateMouseEvent", as: (@convention(c) (RawPtr?, UInt32, Double, Double, UInt32) -> RawPtr?).self),
      let keyCreate = Runtime.symbol(g, "CGEventCreateKeyboardEvent", as: (@convention(c) (RawPtr?, UInt16, Bool) -> RawPtr?).self),
      let keySetString = Runtime.symbol(g, "CGEventKeyboardSetUnicodeString", as: (@convention(c) (RawPtr, Int, UnsafePointer<UInt16>) -> Void).self),
      let setFlags = Runtime.symbol(g, "CGEventSetFlags", as: (@convention(c) (RawPtr, UInt64) -> Void).self),
      let scrollCreate = Runtime.symbol(g, "CGEventCreateScrollWheelEvent2", as: (@convention(c) (RawPtr?, UInt32, UInt32, Int32, Int32, Int32) -> RawPtr?).self),
      let post = Runtime.symbol(g, "CGEventPost", as: (@convention(c) (UInt32, RawPtr) -> Void).self),
      let counter = Runtime.symbol(g, "CGEventSourceCounterForEventType", as: (@convention(c) (Int32, UInt32) -> UInt32).self),
      let mainDisplay = Runtime.symbol(g, "CGMainDisplayID", as: (@convention(c) () -> UInt32).self),
      let copyMode = Runtime.symbol(g, "CGDisplayCopyDisplayMode", as: (@convention(c) (UInt32) -> RawPtr?).self),
      let modeWidth = Runtime.symbol(g, "CGDisplayModeGetWidth", as: (@convention(c) (RawPtr) -> Int).self),
      let modeHeight = Runtime.symbol(g, "CGDisplayModeGetHeight", as: (@convention(c) (RawPtr) -> Int).self),
      let modeRelease = Runtime.symbol(g, "CGDisplayModeRelease", as: (@convention(c) (RawPtr) -> Void).self),
      let imageRelease = Runtime.symbol(g, "CGImageRelease", as: (@convention(c) (RawPtr) -> Void).self),
      let destCreate = Runtime.symbol(io, "CGImageDestinationCreateWithData", as: (@convention(c) (RawPtr, RawPtr, Int, RawPtr?) -> RawPtr?).self),
      let destAdd = Runtime.symbol(io, "CGImageDestinationAddImage", as: (@convention(c) (RawPtr, RawPtr, RawPtr?) -> Void).self),
      let destFinish = Runtime.symbol(io, "CGImageDestinationFinalize", as: (@convention(c) (RawPtr) -> Bool).self)
    else { return nil }
    #if arch(arm64)
    let image = Runtime.symbol(g, "CGWindowListCreateImage", as: (@convention(c) (Double, Double, Double, Double, UInt32, UInt32, UInt32) -> RawPtr?).self)
    #else
    let image: (@convention(c) (Double, Double, Double, Double, UInt32, UInt32, UInt32) -> RawPtr?)? = nil
    #endif
    return CGRuntime(
      sourceCreate: sourceCreate, mouseCreate: mouseCreate, keyCreate: keyCreate, keySetString: keySetString,
      setFlags: setFlags, scrollCreate: scrollCreate, post: post, counter: counter, mainDisplay: mainDisplay,
      copyMode: copyMode, modeWidth: modeWidth, modeHeight: modeHeight, modeRelease: modeRelease,
      windowImage: image, imageRelease: imageRelease, destCreate: destCreate, destAdd: destAdd, destFinish: destFinish
    )
  }

  /// Main display size in points, from the current display mode.
  func mainDisplaySize() -> (Double, Double) {
    guard let mode = copyMode(mainDisplay()) else { return (0, 0) }
    defer { modeRelease(mode) }
    return (Double(modeWidth(mode)), Double(modeHeight(mode)))
  }

  // Event type codes: mouseMoved 5, leftMouseDown 1, leftMouseUp 2, keyDown 10, scroll 22.
  // CGEventSourceStateID: private -1 (own counters), HID system 1 (physical input only).
  // Tap location 1 is the session tap.
  private func send(_ event: RawPtr?) {
    guard let event else { return }
    post(1, event)
    CF.shared?.release(event)
  }

  /// A private source keeps synthetic events out of the HID counters that `inputCount` reads.
  private func withSource(_ body: (RawPtr?) -> Void) {
    let source = sourceCreate(-1)
    body(source)
    if let source { CF.shared?.release(source) }
  }

  func click(x: Double, y: Double) {
    withSource { source in
      for type: UInt32 in [5, 1, 2] { send(mouseCreate(source, type, x, y, 0)) }
    }
  }

  func type(_ text: String) {
    withSource { source in
      for unit in text.utf16 {
        for down in [true, false] {
          let event = keyCreate(source, 0, down)
          var character = unit
          if let event { keySetString(event, 1, &character) }
          send(event)
        }
      }
    }
  }

  /// `flags` is a CGEventFlags mask: shift 0x20000, control 0x40000, option 0x80000, command 0x100000.
  func key(_ code: UInt16, flags: UInt64) {
    withSource { source in
      for down in [true, false] {
        let event = keyCreate(source, code, down)
        if let event { setFlags(event, flags) }
        send(event)
      }
    }
  }

  func scroll(dx: Int, dy: Int) {
    withSource { source in send(scrollCreate(source, 0, 2, Int32(dy), Int32(dx), 0)) }
  }

  /// Monotonic count of physical key, button, move and scroll events (HID system state).
  func inputCount() -> Double {
    // keyDown 10, leftMouseDown 1, rightMouseDown 3, mouseMoved 5, scrollWheel 22, leftMouseDragged 6.
    var total: Double = 0
    for type: UInt32 in [10, 1, 3, 5, 22, 6] { total += Double(counter(1, type)) }
    return total
  }

  /// PNG bytes of the whole desktop, or nil when the capture or the encode is unavailable.
  func capturePNG() -> [UInt8]? {
    guard let windowImage, let cf = CF.shared, let png = cf.string("public.png") else { return nil }
    defer { cf.release(png) }
    // CGRectInfinite, then kCGWindowListOptionOnScreenOnly (1), kCGNullWindowID (0),
    // kCGWindowImageBestResolution (8).
    let half = Double.greatestFiniteMagnitude / 2
    guard let image = windowImage(-half, -half, Double.greatestFiniteMagnitude, Double.greatestFiniteMagnitude, 1, 0, 8)
    else { return nil }
    defer { imageRelease(image) }
    guard let data = cf.mutableData() else { return nil }
    defer { cf.release(data) }
    guard let destination = destCreate(data, png, 1, nil) else { return nil }
    defer { cf.release(destination) }
    destAdd(destination, image, nil)
    guard destFinish(destination) else { return nil }
    let bytes = cf.bytes(data)
    return bytes.isEmpty ? nil : bytes
  }
}

// MARK: - Security (Keychain)

/// SecItem entry points and the kSec constants Keychain.swift needs, plus the few CF calls that
/// build a query dictionary. Everything is dlsym'd; a missing symbol makes `shared` nil and the
/// caller reports E_UNSUPPORTED. Query dictionaries are owned by the caller and released with CF.
final class SecurityRuntime {
  static let shared: SecurityRuntime? = SecurityRuntime.load()

  let copyMatching: @convention(c) (RawPtr, UnsafeMutablePointer<RawPtr?>?) -> Int32
  let add: @convention(c) (RawPtr, UnsafeMutablePointer<RawPtr?>?) -> Int32
  let update: @convention(c) (RawPtr, RawPtr) -> Int32
  let delete: @convention(c) (RawPtr) -> Int32
  private let dictCreate: @convention(c) (RawPtr?, Int, RawPtr?, RawPtr?) -> RawPtr?
  private let dictSet: @convention(c) (RawPtr, RawPtr, RawPtr) -> Void
  private let dataCreate: @convention(c) (RawPtr?, UnsafePointer<UInt8>?, Int) -> RawPtr?
  private let keyCallbacks: RawPtr
  private let valueCallbacks: RawPtr
  let kClass: RawPtr
  let kClassGenericPassword: RawPtr
  let kService: RawPtr
  let kAccount: RawPtr
  let kValueData: RawPtr
  let kReturnData: RawPtr
  let kMatchLimit: RawPtr
  let kMatchLimitOne: RawPtr
  let kAccessible: RawPtr
  let kAccessibleAfterFirstUnlockThisDeviceOnly: RawPtr
  let kSynchronizable: RawPtr

  private init(
    copyMatching: @escaping @convention(c) (RawPtr, UnsafeMutablePointer<RawPtr?>?) -> Int32,
    add: @escaping @convention(c) (RawPtr, UnsafeMutablePointer<RawPtr?>?) -> Int32,
    update: @escaping @convention(c) (RawPtr, RawPtr) -> Int32,
    delete: @escaping @convention(c) (RawPtr) -> Int32,
    dictCreate: @escaping @convention(c) (RawPtr?, Int, RawPtr?, RawPtr?) -> RawPtr?,
    dictSet: @escaping @convention(c) (RawPtr, RawPtr, RawPtr) -> Void,
    dataCreate: @escaping @convention(c) (RawPtr?, UnsafePointer<UInt8>?, Int) -> RawPtr?,
    keyCallbacks: RawPtr, valueCallbacks: RawPtr, constants: [RawPtr]
  ) {
    self.copyMatching = copyMatching
    self.add = add
    self.update = update
    self.delete = delete
    self.dictCreate = dictCreate
    self.dictSet = dictSet
    self.dataCreate = dataCreate
    self.keyCallbacks = keyCallbacks
    self.valueCallbacks = valueCallbacks
    kClass = constants[0]
    kClassGenericPassword = constants[1]
    kService = constants[2]
    kAccount = constants[3]
    kValueData = constants[4]
    kReturnData = constants[5]
    kMatchLimit = constants[6]
    kMatchLimitOne = constants[7]
    kAccessible = constants[8]
    kAccessibleAfterFirstUnlockThisDeviceOnly = constants[9]
    kSynchronizable = constants[10]
  }

  private static func load() -> SecurityRuntime? {
    let core = Runtime.coreFoundation
    guard
      let sec = Runtime.framework("Security"), let core,
      let copyMatching = Runtime.symbol(sec, "SecItemCopyMatching", as: (@convention(c) (RawPtr, UnsafeMutablePointer<RawPtr?>?) -> Int32).self),
      let add = Runtime.symbol(sec, "SecItemAdd", as: (@convention(c) (RawPtr, UnsafeMutablePointer<RawPtr?>?) -> Int32).self),
      let update = Runtime.symbol(sec, "SecItemUpdate", as: (@convention(c) (RawPtr, RawPtr) -> Int32).self),
      let delete = Runtime.symbol(sec, "SecItemDelete", as: (@convention(c) (RawPtr) -> Int32).self),
      let dictCreate = Runtime.symbol(core, "CFDictionaryCreateMutable", as: (@convention(c) (RawPtr?, Int, RawPtr?, RawPtr?) -> RawPtr?).self),
      let dictSet = Runtime.symbol(core, "CFDictionarySetValue", as: (@convention(c) (RawPtr, RawPtr, RawPtr) -> Void).self),
      let dataCreate = Runtime.symbol(core, "CFDataCreate", as: (@convention(c) (RawPtr?, UnsafePointer<UInt8>?, Int) -> RawPtr?).self),
      let keyCallbacks = dlsym(core, "kCFTypeDictionaryKeyCallBacks"),
      let valueCallbacks = dlsym(core, "kCFTypeDictionaryValueCallBacks")
    else { return nil }
    var constants: [RawPtr] = []
    for name in [
      "kSecClass", "kSecClassGenericPassword", "kSecAttrService", "kSecAttrAccount", "kSecValueData",
      "kSecReturnData", "kSecMatchLimit", "kSecMatchLimitOne", "kSecAttrAccessible",
      "kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly", "kSecAttrSynchronizable",
    ] {
      guard let value = Runtime.data(sec, name, as: RawPtr?.self) ?? nil else { return nil }
      constants.append(value)
    }
    return SecurityRuntime(
      copyMatching: copyMatching, add: add, update: update, delete: delete, dictCreate: dictCreate,
      dictSet: dictSet, dataCreate: dataCreate, keyCallbacks: keyCallbacks, valueCallbacks: valueCallbacks,
      constants: constants
    )
  }

  /// A new CFMutableDictionary with CFType callbacks (it retains its keys and values). Release it.
  func dictionary(_ pairs: [(RawPtr, RawPtr)]) -> RawPtr? {
    guard let dict = dictCreate(nil, pairs.count, keyCallbacks, valueCallbacks) else { return nil }
    for (key, value) in pairs { dictSet(dict, key, value) }
    return dict
  }

  /// A new CFData holding a copy of `bytes`. Release it.
  func data(_ bytes: [UInt8]) -> RawPtr? {
    bytes.withUnsafeBufferPointer { dataCreate(nil, $0.baseAddress, bytes.count) }
  }
}
