import Darwin

private let fixtureStates: [String: String] = [
  "accessibility": "granted",
  "screen_recording": "denied",
  "microphone": "not_determined",
  "automation": "restricted",
]

@main
enum BridgeTests {
  static func main() {
    var failed = 0
    failed += check("Probe reports each permission state", probeReportsEachPermissionState)
    failed += check("bridge round-trip test passes", bridgeRoundTripTestPasses)
    failed += check("a denied permission returns a typed error", deniedPermissionReturnsATypedError)
    failed += check("a malformed request does not echo its body", malformedRequestDoesNotEchoItsBody)
    failed += check("an unknown permission state is not echoed", unknownFixtureStateIsNotEchoed)
    exit(Int32(failed == 0 ? 0 : 1))
  }
}

private func check(_ name: String, _ body: () -> String?) -> Int {
  if let problem = body() {
    fputs("FAIL \(name): \(problem)\n", stderr)
    return 1
  }
  fputs("PASS \(name)\n", stdout)
  return 0
}

private func probeReportsEachPermissionState() -> String? {
  guard let result = call(.states(fixtureStates), request(id: "p", method: "permissions.probe")) else {
    return "no result"
  }
  guard result.field("ok") == .bool(true) else { return "probe was not ok" }
  guard result.field("error") == nil else { return "probe carried an error" }
  guard let after = result.field("after") else { return "after is missing" }
  for (name, state) in fixtureStates {
    guard after.field(name) == .string(state) else { return "missing \(name)" }
  }
  guard result.field("undo_handle") == .null else { return "undo handle was set" }
  guard result.field("undo_unavailable_reason") == .string("a permission probe changes nothing") else {
    return "undo reason missing"
  }
  return nil
}

private func bridgeRoundTripTestPasses() -> String? {
  let line = request(id: "round-1", method: "permissions.probe", dryRun: true)
  let bridge = HelperBridge(source: .states(fixtureStates))
  guard let response = bridge.handleLine(line), let json = parseJSON(response) else { return "no response" }
  guard json.field("id") == .string("round-1") else { return "id was not echoed" }
  guard let result = json.field("result") else { return "result missing" }
  guard result.field("dry_run") == .bool(true) else { return "dry_run was not echoed" }
  guard result.field("after")?.field("microphone") == .string("not_determined") else { return "state missing" }
  guard toolErrorCodes.contains("E_DENIED") else { return "error code set drifted" }
  return nil
}

private func deniedPermissionReturnsATypedError() -> String? {
  guard let result = call(
    .states(fixtureStates),
    request(id: "d", method: "permissions.require", params: [("permission", .string("screen_recording"))])
  ) else { return "no result" }
  guard result.field("ok") == .bool(false) else { return "denied call was ok" }
  guard result.field("error")?.field("code") == .string("E_DENIED") else { return "error code was not E_DENIED" }
  guard result.field("error")?.field("explanation") == .string("Screen Recording is denied") else {
    return "explanation was not the typed denial"
  }
  guard result.field("before")?.field("state") == .string("denied") else { return "before state missing" }
  guard result.field("after") == .null else { return "after was set on a denial" }
  guard let restricted = call(
    .states(fixtureStates),
    request(id: "r", method: "permissions.require", params: [("permission", .string("automation"))])
  ) else { return "no restricted result" }
  guard restricted.field("error")?.field("code") == .string("E_DENIED") else { return "restricted was not E_DENIED" }
  guard restricted.field("error")?.field("explanation") == .string("Automation is restricted") else {
    return "restricted explanation drifted"
  }
  return nil
}

private func malformedRequestDoesNotEchoItsBody() -> String? {
  let secret = "sk-shouldnotleak"
  let bridge = HelperBridge(source: .states(fixtureStates))
  guard let response = bridge.handleLine("{\"method\":\(secret)}") else { return "no response" }
  if response.contains(secret) { return "response echoed the request body" }
  guard let result = toolResult(response) else { return "result missing" }
  guard result.field("ok") == .bool(false) else { return "malformed request was ok" }
  guard result.field("error")?.field("code") == .string("E_UNSUPPORTED") else { return "malformed request was not E_UNSUPPORTED" }
  guard let unknown = bridge.handleLine(request(
    id: "u",
    method: "secrets.dump",
    params: [("password", .string(secret))]
  )) else { return "no unknown response" }
  if unknown.contains(secret) { return "unknown method echoed a param" }
  guard toolResult(unknown)?.field("error")?.field("code") == .string("E_UNSUPPORTED") else {
    return "unknown method was not E_UNSUPPORTED"
  }
  return nil
}

private func unknownFixtureStateIsNotEchoed() -> String? {
  let secret = "sk-shouldnotleak"
  let dir = makeTempDir()
  if dir == nil { return "temp directory was not created" }
  let path = dir! + "/fixture.json"
  let body = "{\"accessibility\":\"\(secret)\",\"screen_recording\":\"granted\",\"microphone\":\"granted\",\"automation\":\"granted\"}"
  if !writeFile(path, body) { return "fixture was not written" }
  let source = sourceFromFixture(path: path)
  guard let response = HelperBridge(source: source).handleLine(request(id: "f", method: "permissions.probe")) else {
    return "no response"
  }
  if response.contains(secret) { return "fixture value was echoed" }
  guard toolResult(response)?.field("error")?.field("code") == .string("E_UNSUPPORTED") else {
    return "bad fixture was not E_UNSUPPORTED"
  }
  _ = path.withCString { unlink($0) }
  _ = dir!.withCString { rmdir($0) }
  return nil
}

private func call(_ source: BridgeSource, _ line: String) -> JSON? {
  guard let response = HelperBridge(source: source).handleLine(line) else { return nil }
  return toolResult(response)
}

private func request(id: String, method: String, params: [(String, JSON)] = [], dryRun: Bool? = nil) -> String {
  var fields: [(String, JSON)] = [
    ("id", .string(id)),
    ("method", .string(method)),
  ]
  if !params.isEmpty { fields.append(("params", .object(params))) }
  if let dryRun { fields.append(("dry_run", .bool(dryRun))) }
  return encodeJSON(.object(fields))
}

private func makeTempDir() -> String? {
  var template = Array("/tmp/omnis-t100-XXXXXX".utf8) + [0]
  return template.withUnsafeMutableBufferPointer { buffer in
    guard let base = buffer.baseAddress, mkdtemp(base) != nil else { return nil }
    return String(cString: base)
  }
}

private func writeFile(_ path: String, _ text: String) -> Bool {
  let fd = path.withCString { open($0, O_CREAT | O_TRUNC | O_WRONLY, 0o600) }
  if fd < 0 { return false }
  defer { close(fd) }
  let bytes = Array(text.utf8)
  var offset = 0
  while offset < bytes.count {
    let count = bytes.withUnsafeBytes { raw -> Int in
      guard let base = raw.baseAddress else { return -1 }
      return write(fd, base.advanced(by: offset), bytes.count - offset)
    }
    if count < 0 { return false }
    offset += count
  }
  return true
}
