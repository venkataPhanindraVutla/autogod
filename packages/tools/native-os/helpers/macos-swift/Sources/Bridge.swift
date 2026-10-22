/// Newline-delimited JSON between the tool server and this helper.
/// A response is `{id, result}` and `result` is a ToolResult: ok, dry_run,
/// before, after, undo_handle or undo_unavailable_reason, optional error.
/// Error codes are only the capability-spec set.
let maxRequestBytes = 1_048_576

let toolErrorCodes = ["E_UNSUPPORTED", "E_DENIED", "E_TIMEOUT", "E_PARTIAL"]

struct HelperBridge {
  var source: BridgeSource

  func handleLine(_ line: String) -> String? {
    if line.utf8.count > maxRequestBytes {
      return encodeResponse(id: nil, result: failure(dryRun: false, code: "E_UNSUPPORTED", explanation: "request is too large"))
    }
    if isBlank(line) { return nil }
    guard let json = parseJSON(line) else {
      return encodeResponse(id: nil, result: failure(dryRun: false, code: "E_UNSUPPORTED", explanation: "request is not valid JSON"))
    }
    guard case .object = json else {
      return encodeResponse(id: nil, result: failure(dryRun: false, code: "E_UNSUPPORTED", explanation: "request must be a JSON object"))
    }
    let requestIdentity: String?
    switch requestId(json) {
    case .rejected:
      return encodeResponse(id: nil, result: failure(dryRun: false, code: "E_UNSUPPORTED", explanation: "request id must be a string"))
    case .value(let text):
      requestIdentity = text
    }
    let dryRun: Bool
    if let flag = json.field("dry_run") {
      guard case .bool(let value) = flag else {
        return encodeResponse(id: requestIdentity, result: failure(dryRun: false, code: "E_UNSUPPORTED", explanation: "dry_run must be a boolean"))
      }
      dryRun = value
    } else {
      dryRun = false
    }
    guard let methodJSON = json.field("method"), case .string(let method) = methodJSON else {
      return encodeResponse(id: requestIdentity, result: failure(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "request is missing a method"))
    }
    let params: [(String, JSON)]
    if let body = json.field("params") {
      guard case .object(let fields) = body else {
        return encodeResponse(id: requestIdentity, result: failure(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "params must be an object"))
      }
      params = fields
    } else {
      params = []
    }
    let result = dispatch(method: method, params: params, dryRun: dryRun)
    return encodeResponse(id: requestIdentity, result: result)
  }

  private func dispatch(method: String, params: [(String, JSON)], dryRun: Bool) -> JSON {
    switch method {
    case "permissions.probe":
      return probe(params: params, dryRun: dryRun)
    case "permissions.require":
      return require(params: params, dryRun: dryRun)
    default:
      // Each hook returns nil for methods it does not own; helper-collision.test.ts proves no method has two owners.
      if let result = audioDispatch(method: method, params: params, dryRun: dryRun) { return result }
      if let result = displayDispatch(method: method, params: params, dryRun: dryRun) { return result }
      if method.hasPrefix("power.") { return powerDispatch(method: method, params: params, dryRun: dryRun, source: powerFixtureFromProcess()) }
      if let result = connectivityDispatch(method: method, params: params, dryRun: dryRun) { return result }
      if let result = appsDispatch(method: method, params: params, dryRun: dryRun) { return result }
      if let result = utilitiesDispatch(method: method, params: params, dryRun: dryRun) { return result }
      if let result = guiDispatch(method: method, params: params, dryRun: dryRun) { return result }
      if let result = keychainDispatch(method: method, params: params, dryRun: dryRun) { return result }
      if let result = visionDispatch(method: method, params: params, dryRun: dryRun) { return result }
      return failure(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the helper does not implement that method")
    }
  }

  private func probe(params: [(String, JSON)], dryRun: Bool) -> JSON {
    let target: String?
    switch bundleTarget(params) {
    case .absent:
      target = nil
    case .value(let bundleId):
      target = bundleId
    case .invalid:
      return failure(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "target_bundle_id is not a bundle id")
    }
    var fields: [(String, JSON)] = []
    for name in PermissionName.allCases {
      switch readPermission(source, name, target: target) {
      case .state(let state):
        fields.append((name.rawValue, .string(state.rawValue)))
      case .unsupported(let explanation):
        return failure(
          dryRun: dryRun,
          code: "E_UNSUPPORTED",
          explanation: explanation,
          reason: "a permission probe changes nothing"
        )
      }
    }
    return success(dryRun: dryRun, before: .null, after: .object(fields), reason: "a permission probe changes nothing")
  }

  private func require(params: [(String, JSON)], dryRun: Bool) -> JSON {
    guard let raw = stringField(params, "permission"), let name = PermissionName(rawValue: raw) else {
      return failure(
        dryRun: dryRun,
        code: "E_UNSUPPORTED",
        explanation: "permission must be one of accessibility, screen_recording, microphone, automation"
      )
    }
    let target: String?
    switch bundleTarget(params) {
    case .absent:
      target = nil
    case .value(let bundleId):
      target = bundleId
    case .invalid:
      return failure(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "target_bundle_id is not a bundle id")
    }
    switch readPermission(source, name, target: target) {
    case .unsupported(let explanation):
      return failure(
        dryRun: dryRun,
        code: "E_UNSUPPORTED",
        explanation: explanation,
        reason: "a permission check changes nothing"
      )
    case .state(let state):
      let snapshot: JSON = .object([
        ("permission", .string(name.rawValue)),
        ("state", .string(state.rawValue)),
      ])
      if state == .granted {
        return success(dryRun: dryRun, before: snapshot, after: snapshot, reason: "a permission check changes nothing")
      }
      return failure(
        dryRun: dryRun,
        code: "E_DENIED",
        explanation: refusal(name, state),
        before: snapshot,
        reason: "a permission check changes nothing"
      )
    }
  }
}

private func isBlank(_ text: String) -> Bool {
  for scalar in text.unicodeScalars {
    if scalar != " " && scalar != "\t" && scalar != "\n" && scalar != "\r" { return false }
  }
  return true
}

private enum RequestId {
  case value(String?)
  case rejected
}

private func requestId(_ json: JSON) -> RequestId {
  guard let id = json.field("id") else { return .value(nil) }
  guard case .string(let text) = id, !text.isEmpty, text.utf8.count <= 128 else { return .rejected }
  return .value(text)
}

private enum BundleTarget {
  case absent
  case value(String)
  case invalid
}

private func bundleTarget(_ params: [(String, JSON)]) -> BundleTarget {
  guard let value = params.first(where: { $0.0 == "target_bundle_id" })?.1 else { return .absent }
  guard case .string(let text) = value, isBundleId(text) else { return .invalid }
  return .value(text)
}

private func isBundleId(_ text: String) -> Bool {
  let scalars = Array(text.unicodeScalars)
  if scalars.isEmpty || scalars.count > 200 { return false }
  for (index, scalar) in scalars.enumerated() {
    let ok = (scalar >= "A" && scalar <= "Z") || (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9")
      || scalar == "." || (scalar == "-" && index > 0)
    if !ok { return false }
  }
  return true
}

private func stringField(_ params: [(String, JSON)], _ key: String) -> String? {
  guard let value = params.first(where: { $0.0 == key })?.1, case .string(let text) = value else { return nil }
  return text
}

private func refusal(_ name: PermissionName, _ state: PermissionState) -> String {
  switch state {
  case .denied: return "\(name.label) is denied"
  case .restricted: return "\(name.label) is restricted"
  case .notDetermined: return "\(name.label) has not been granted"
  case .granted: return "\(name.label) is granted"
  }
}

private func success(dryRun: Bool, before: JSON, after: JSON, reason: String) -> JSON {
  .object([
    ("ok", .bool(true)),
    ("dry_run", .bool(dryRun)),
    ("before", before),
    ("after", after),
    ("undo_handle", .null),
    ("undo_unavailable_reason", .string(reason)),
  ])
}

private func failure(
  dryRun: Bool,
  code: String,
  explanation: String,
  before: JSON = .null,
  reason: String = "the request was rejected before it ran"
) -> JSON {
  .object([
    ("ok", .bool(false)),
    ("dry_run", .bool(dryRun)),
    ("before", before),
    ("after", .null),
    ("undo_handle", .null),
    ("undo_unavailable_reason", .string(reason)),
    ("error", .object([
      ("code", .string(code)),
      ("explanation", .string(explanation)),
    ])),
  ])
}

func tooLargeResponse() -> String {
  encodeResponse(id: nil, result: failure(dryRun: false, code: "E_UNSUPPORTED", explanation: "request is too large"))
}

private func encodeResponse(id: String?, result: JSON) -> String {
  let idJSON: JSON = id.map(JSON.string) ?? .null
  return encodeJSON(.object([("id", idJSON), ("result", result)]))
}

func toolResult(_ responseLine: String) -> JSON? {
  guard let json = parseJSON(responseLine) else { return nil }
  return json.field("result")
}
