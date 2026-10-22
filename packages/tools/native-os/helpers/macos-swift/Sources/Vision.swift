import Darwin

/// T-300 lane. Bridge.swift owns the dispatch switch. The integrator adds, before its `default:`:
///   if let result = visionDispatch(method: method, params: params, dryRun: dryRun) { return result }
/// visionDispatch returns nil for every method this file does not own.
///
/// vision.background.remove cuts the foreground subject out of an image, on this machine only:
/// Vision's VNGenerateForegroundInstanceMaskRequest (macOS 14+) builds the mask and Core Image
/// writes a PNG with an alpha channel. Nothing here opens a socket or a URL session, and the
/// Vision request runs in process. Like the rest of the helper it links nothing: Vision, CoreImage
/// and CoreVideo are opened with dlopen through Runtime.swift and reached with objc_msgSend, so a
/// missing framework or class is E_UNSUPPORTED, never a faked success.
/// With OMNIS_VISION_FIXTURE set to a JSON file ({"macos_major": 14, "subject": true}) the helper
/// pretends to be that macOS release, runs no Vision request and writes a fixed 1x1 RGBA PNG.
/// Tests always set it.

private let visionMethods: Set<String> = ["vision.background.remove"]
private let visionMinimumMajor = 14

func visionDispatch(method: String, params: [(String, JSON)], dryRun: Bool) -> JSON? {
  guard visionMethods.contains(method) else { return nil }
  let args: JSON = .object(params)
  guard let source = visionString(args, "source"), source.hasPrefix("/"),
    let dest = visionString(args, "dest"), dest.hasPrefix("/")
  else {
    return visionFail(dryRun, "E_UNSUPPORTED", "source and dest must be absolute paths")
  }
  guard visionReadable(source) else {
    return visionFail(dryRun, "E_DENIED", "the source image could not be read")
  }
  var fixture: JSON?
  if let pointer = getenv("OMNIS_VISION_FIXTURE") {
    guard let loaded = visionLoadFixture(String(cString: pointer)) else {
      return visionFail(dryRun, "E_UNSUPPORTED", "vision fixture could not be read")
    }
    fixture = loaded
  }
  let major = fixture.flatMap { visionNumber($0, "macos_major") } ?? visionSystemMajor()
  guard major >= visionMinimumMajor else {
    return visionFail(dryRun, "E_UNSUPPORTED", "background removal needs macOS \(visionMinimumMajor) or later")
  }
  if let fixture {
    if let flag = fixture.field("subject"), case .bool(false) = flag {
      return visionFail(dryRun, "E_UNSUPPORTED", "no foreground subject was found in the image")
    }
    if !dryRun && !visionWrite(dest, visionFixturePNG) {
      return visionFail(dryRun, "E_DENIED", "the output file could not be written")
    }
    return visionOk(dryRun, dest: dest, width: 1, height: 1, engine: "vision-fixture")
  }
  if dryRun {
    guard VisionLive.shared != nil else {
      return visionFail(dryRun, "E_UNSUPPORTED", "the Vision framework could not be loaded")
    }
    return visionOk(dryRun, dest: dest, width: nil, height: nil, engine: "vision")
  }
  switch visionRemoveLive(source: source, dest: dest) {
  case .failure(let why): return visionFail(dryRun, "E_UNSUPPORTED", why)
  case .success(let size): return visionOk(dryRun, dest: dest, width: size.0, height: size.1, engine: "vision")
  }
}

// MARK: results

private func visionOk(_ dryRun: Bool, dest: String, width: Int?, height: Int?, engine: String) -> JSON {
  var fields: [(String, JSON)] = [
    ("path", .string(dest)), ("format", .string("png")), ("has_alpha", .bool(true)), ("engine", .string(engine)),
  ]
  if let width, let height {
    fields.append(("width", .number(String(width))))
    fields.append(("height", .number(String(height))))
  }
  // Pixels stay in the file. A result carries a reference, never image bytes.
  return .object([
    ("ok", .bool(true)), ("dry_run", .bool(dryRun)), ("before", .null), ("after", .object(fields)),
    ("undo_handle", .null), ("undo_unavailable_reason", .string("the caller journals the output file")),
  ])
}

private func visionFail(_ dryRun: Bool, _ code: String, _ explanation: String) -> JSON {
  .object([
    ("ok", .bool(false)), ("dry_run", .bool(dryRun)), ("before", .null), ("after", .null),
    ("undo_handle", .null),
    ("undo_unavailable_reason", .string("the request failed before a file was written")),
    ("error", .object([("code", .string(code)), ("explanation", .string(explanation))])),
  ])
}

// MARK: readers and files

private func visionString(_ object: JSON, _ key: String) -> String? {
  guard let value = object.field(key), case .string(let text) = value else { return nil }
  return text
}

private func visionNumber(_ object: JSON, _ key: String) -> Int? {
  guard let value = object.field(key) else { return nil }
  switch value {
  case .number(let text): return Int(text)
  case .string(let text): return Int(text)
  default: return nil
  }
}

private func visionReadable(_ path: String) -> Bool {
  guard let file = fopen(path, "rb") else { return false }
  fclose(file)
  return true
}

private func visionLoadFixture(_ path: String) -> JSON? {
  guard let file = fopen(path, "rb") else { return nil }
  defer { fclose(file) }
  var bytes: [UInt8] = []
  var chunk = [UInt8](repeating: 0, count: 4096)
  while true {
    let count = fread(&chunk, 1, chunk.count, file)
    if count == 0 { break }
    bytes.append(contentsOf: chunk[0..<count])
    if bytes.count > 65_536 { return nil }
  }
  guard let text = utf8String(bytes), let json = parseJSON(text), case .object = json else { return nil }
  return json
}

private func visionWrite(_ path: String, _ bytes: [UInt8]) -> Bool {
  guard let file = fopen(path, "wb") else { return false }
  defer { fclose(file) }
  return fwrite(bytes, 1, bytes.count, file) == bytes.count
}

private func visionSystemMajor() -> Int {
  var size = 0
  guard sysctlbyname("kern.osproductversion", nil, &size, nil, 0) == 0, size > 0 else { return 0 }
  var buffer = [CChar](repeating: 0, count: size)
  guard sysctlbyname("kern.osproductversion", &buffer, &size, nil, 0) == 0 else { return 0 }
  return Int(String(cString: buffer).split(separator: ".").first ?? "") ?? 0
}

/// A 1x1 RGBA PNG with a non-opaque pixel: the fixture's stand-in for a cut-out.
private let visionFixturePNG: [UInt8] = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xe0, 0x12, 0x91, 0x63,
  0x00, 0x00, 0x00, 0xa5, 0x00, 0x3d, 0x69, 0x98, 0x88, 0xbc, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
  0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]

// MARK: live backend

private enum VisionOutcome {
  case success((Int, Int))
  case failure(String)
}

private final class VisionLive {
  static let shared: VisionLive? = VisionLive()

  let oc: ObjCBridge
  let cf: CF
  let pixelWidth: @convention(c) (RawPtr) -> Int
  let pixelHeight: @convention(c) (RawPtr) -> Int
  let createColorSpace: @convention(c) (RawPtr) -> RawPtr?
  let srgbName: RawPtr
  let rgba8: Int32

  private init?() {
    guard let oc = ObjCBridge.shared, let cf = CF.shared,
      Runtime.framework("Vision", lazy: true) != nil,
      let coreImage = Runtime.framework("CoreImage", lazy: true),
      let coreVideo = Runtime.framework("CoreVideo", lazy: true),
      let coreGraphics = Runtime.coreGraphics,
      let width = Runtime.symbol(coreVideo, "CVPixelBufferGetWidth", as: (@convention(c) (RawPtr) -> Int).self),
      let height = Runtime.symbol(coreVideo, "CVPixelBufferGetHeight", as: (@convention(c) (RawPtr) -> Int).self),
      let space = Runtime.symbol(coreGraphics, "CGColorSpaceCreateWithName", as: (@convention(c) (RawPtr) -> RawPtr?).self),
      let name = Runtime.data(coreGraphics, "kCGColorSpaceSRGB", as: RawPtr?.self) ?? nil,
      let format = Runtime.data(coreImage, "kCIFormatRGBA8", as: Int32.self),
      oc.cls("VNImageRequestHandler") != nil,
      oc.cls("VNGenerateForegroundInstanceMaskRequest") != nil,
      oc.cls("CIContext") != nil
    else { return nil }
    self.oc = oc
    self.cf = cf
    self.pixelWidth = width
    self.pixelHeight = height
    self.createColorSpace = space
    self.srgbName = name
    self.rgba8 = format
  }
}

private func visionRemoveLive(source: String, dest: String) -> VisionOutcome {
  guard let live = VisionLive.shared else { return .failure("the Vision framework could not be loaded") }
  let oc = live.oc
  let pool = oc.poolPush()
  defer { oc.poolPop(pool) }

  let url = oc.cls("NSURL")
  let empty = oc.id(oc.cls("NSDictionary"), "dictionary")
  guard let sourceURL = oc.id(url, "fileURLWithPath:", oc.string(source)),
    let destURL = oc.id(url, "fileURLWithPath:", oc.string(dest)),
    let handler = oc.id(oc.id(oc.cls("VNImageRequestHandler"), "alloc"), "initWithURL:options:", sourceURL, empty),
    let request = oc.id(oc.id(oc.cls("VNGenerateForegroundInstanceMaskRequest"), "alloc"), "init"),
    let requests = oc.id(oc.cls("NSArray"), "arrayWithObject:", request)
  else { return .failure("the Vision request could not be built") }

  typealias Perform = @convention(c) (RawPtr?, RawPtr, RawPtr?, UnsafeMutablePointer<RawPtr?>?) -> Bool
  var failure: RawPtr?
  guard oc.raw(Perform.self)(handler, oc.sel("performRequests:error:"), requests, &failure) else {
    return .failure("Vision could not process the image")
  }
  guard let observation = oc.id(oc.id(request, "results"), "firstObject"),
    let instances = oc.id(observation, "allInstances")
  else { return .failure("no foreground subject was found in the image") }

  let maskSelector = "generateMaskedImageOfInstances:fromRequestHandler:croppedToInstancesExtent:error:"
  guard oc.responds(observation, maskSelector) else { return .failure("this macOS release cannot cut out a subject") }
  typealias Mask = @convention(c) (RawPtr?, RawPtr, RawPtr?, RawPtr?, Bool, UnsafeMutablePointer<RawPtr?>?) -> RawPtr?
  // Not released: the pixel buffer's ownership convention is not stated for this selector, and a
  // helper process that handles one image and exits is better off leaking it than double-freeing.
  guard
    let buffer = oc.raw(Mask.self)(
      observation, oc.sel(maskSelector),
      instances, handler, false, &failure)
  else { return .failure("Vision could not cut out the subject") }

  guard let image = oc.id(oc.cls("CIImage"), "imageWithCVPixelBuffer:", buffer),
    let context = oc.id(oc.cls("CIContext"), "context"),
    let space = live.createColorSpace(live.srgbName)
  else { return .failure("the cut-out could not be prepared for writing") }
  defer { live.cf.release(space) }

  typealias WritePNG = @convention(c) (
    RawPtr?, RawPtr, RawPtr?, RawPtr?, Int32, RawPtr?, RawPtr?, UnsafeMutablePointer<RawPtr?>?
  ) -> Bool
  guard
    oc.raw(WritePNG.self)(
      context, oc.sel("writePNGRepresentationOfImage:toURL:format:colorSpace:options:error:"),
      image, destURL, live.rgba8, space, empty, &failure)
  else { return .failure("the PNG could not be written") }
  return .success((live.pixelWidth(buffer), live.pixelHeight(buffer)))
}
