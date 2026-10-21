import Darwin

/// keychain.get / set / delete / exists on generic passwords, through the Security framework
/// (Runtime.swift loads it; the `security` CLI is not used because `-w` puts the secret in argv).
///
/// Secrets travel only in the request and response JSON on stdin/stdout. Nothing here logs, and no
/// error string includes a secret, a service or an account. The helper refuses any service that
/// does not start with `omnis.` before a Security call, so a caller cannot read the user's other
/// Keychain items. With OMNIS_KEYCHAIN_FIXTURE set to a file path, items live in that JSON file and
/// the real Keychain is never touched.

private let keychainMethods: Set<String> = ["keychain.get", "keychain.set", "keychain.delete", "keychain.exists"]
private let keychainNamespace = "omnis."
private let keychainMaxService = 128
private let keychainMaxAccount = 128
private let keychainMaxSecretBytes = 16_384
private let errSecItemNotFound: Int32 = -25300

func keychainDispatch(method: String, params: [(String, JSON)], dryRun: Bool) -> JSON? {
  guard keychainMethods.contains(method) else { return nil }
  let args: JSON = .object(params)
  guard let service = keychainString(args, "service") else {
    return keychainFail(dryRun, "E_UNSUPPORTED", "service must be a string")
  }
  // Namespace guard first: nothing below runs, and no Security call is made, for a foreign service.
  guard service.hasPrefix(keychainNamespace) else {
    return keychainFail(dryRun, "E_DENIED", "the service is outside the omnis. namespace")
  }
  guard keychainValidService(service) else {
    return keychainFail(dryRun, "E_UNSUPPORTED", "service must be printable and at most \(keychainMaxService) characters")
  }
  guard let account = keychainString(args, "account"), keychainValidAccount(account) else {
    return keychainFail(dryRun, "E_UNSUPPORTED", "account must be 1-\(keychainMaxAccount) printable characters")
  }
  var secret: String?
  if method == "keychain.set" {
    guard let value = keychainString(args, "secret"), !value.isEmpty, value.utf8.count <= keychainMaxSecretBytes else {
      return keychainFail(dryRun, "E_UNSUPPORTED", "secret must be a non-empty string of at most \(keychainMaxSecretBytes) bytes")
    }
    secret = value
  }

  let store: KeychainStore
  if let pointer = getenv("OMNIS_KEYCHAIN_FIXTURE") {
    store = FixtureKeychain(path: String(cString: pointer))
  } else if let live = LiveKeychain() {
    store = live
  } else {
    return keychainFail(dryRun, "E_UNSUPPORTED", "the Security framework could not be loaded")
  }

  switch method {
  case "keychain.exists":
    switch store.read(service, account, wantSecret: false) {
    case .failed(let why): return keychainFail(dryRun, "E_UNSUPPORTED", why)
    case .missing: return keychainOk(dryRun, before: keychainState(false), after: keychainState(false), reason: "an existence check changes nothing")
    case .found: return keychainOk(dryRun, before: keychainState(true), after: keychainState(true), reason: "an existence check changes nothing")
    }
  case "keychain.get":
    switch store.read(service, account, wantSecret: true) {
    case .failed(let why): return keychainFail(dryRun, "E_UNSUPPORTED", why)
    case .missing: return keychainOk(dryRun, before: keychainState(false), after: keychainState(false), reason: "a read changes nothing")
    case .found(let bytes):
      guard let text = utf8String(bytes) else {
        return keychainFail(dryRun, "E_UNSUPPORTED", "the stored value is not UTF-8 text")
      }
      return keychainOk(
        dryRun, before: keychainState(true),
        after: .object([("exists", .bool(true)), ("secret", .string(text))]),
        reason: "a read changes nothing")
    }
  case "keychain.set":
    let existed: Bool
    switch store.read(service, account, wantSecret: false) {
    case .failed(let why): return keychainFail(dryRun, "E_UNSUPPORTED", why)
    case .missing: existed = false
    case .found: existed = true
    }
    if !dryRun, let secret, let why = store.write(service, account, Array(secret.utf8)) {
      return keychainFail(dryRun, "E_UNSUPPORTED", why)
    }
    // No undo handle: the previous secret is deliberately never copied out of the Keychain.
    return keychainOk(
      dryRun, before: keychainState(existed), after: keychainState(true),
      reason: "the previous secret is not retained, so a set cannot be undone")
  default:
    let existed: Bool
    switch store.read(service, account, wantSecret: false) {
    case .failed(let why): return keychainFail(dryRun, "E_UNSUPPORTED", why)
    case .missing: existed = false
    case .found: existed = true
    }
    if existed && !dryRun, let why = store.remove(service, account) {
      return keychainFail(dryRun, "E_UNSUPPORTED", why)
    }
    return keychainOk(
      dryRun, before: keychainState(existed), after: keychainState(false),
      reason: "the deleted secret is not retained, so a delete cannot be undone")
  }
}

// MARK: validation and results

private func keychainString(_ object: JSON, _ key: String) -> String? {
  guard let value = object.field(key), case .string(let text) = value else { return nil }
  return text
}

private func keychainPrintable(_ text: String) -> Bool {
  for scalar in text.unicodeScalars where scalar.value < 0x20 || scalar.value > 0x7E { return false }
  return true
}

private func keychainValidService(_ text: String) -> Bool {
  text.utf8.count <= keychainMaxService && keychainPrintable(text)
}

private func keychainValidAccount(_ text: String) -> Bool {
  !text.isEmpty && text.utf8.count <= keychainMaxAccount && keychainPrintable(text)
}

private func keychainState(_ exists: Bool) -> JSON { .object([("exists", .bool(exists))]) }

private func keychainOk(_ dryRun: Bool, before: JSON, after: JSON, reason: String) -> JSON {
  .object([
    ("ok", .bool(true)), ("dry_run", .bool(dryRun)), ("before", before), ("after", after),
    ("undo_handle", .null), ("undo_unavailable_reason", .string(reason)),
  ])
}

private func keychainFail(_ dryRun: Bool, _ code: String, _ explanation: String) -> JSON {
  .object([
    ("ok", .bool(false)), ("dry_run", .bool(dryRun)), ("before", .null), ("after", .null),
    ("undo_handle", .null),
    ("undo_unavailable_reason", .string("the request failed before a reversible change was committed")),
    ("error", .object([("code", .string(code)), ("explanation", .string(explanation))])),
  ])
}

// MARK: stores

private enum KeychainRead {
  case missing
  case found([UInt8])
  case failed(String)
}

private protocol KeychainStore {
  func read(_ service: String, _ account: String, wantSecret: Bool) -> KeychainRead
  /// nil on success, otherwise a secret-free explanation.
  func write(_ service: String, _ account: String, _ secret: [UInt8]) -> String?
  func remove(_ service: String, _ account: String) -> String?
}

/// Real Keychain. Items are device-only after first unlock and never synchronised to iCloud.
private struct LiveKeychain: KeychainStore {
  let sec: SecurityRuntime
  let cf: CF

  init?() {
    guard let sec = SecurityRuntime.shared, let cf = CF.shared else { return nil }
    self.sec = sec
    self.cf = cf
  }

  /// The identifying query. `extra` pairs are appended; every created object is released.
  private func withQuery<T>(_ service: String, _ account: String, extra: [(RawPtr, RawPtr)] = [], _ body: (RawPtr) -> T) -> T? {
    guard let serviceRef = cf.string(service), let accountRef = cf.string(account) else { return nil }
    defer { cf.release(serviceRef); cf.release(accountRef) }
    let pairs = [(sec.kClass, sec.kClassGenericPassword), (sec.kService, serviceRef), (sec.kAccount, accountRef),
                 (sec.kSynchronizable, cf.kFalse)] + extra
    guard let query = sec.dictionary(pairs) else { return nil }
    defer { cf.release(query) }
    return body(query)
  }

  func read(_ service: String, _ account: String, wantSecret: Bool) -> KeychainRead {
    let extra: [(RawPtr, RawPtr)] = wantSecret
      ? [(sec.kReturnData, cf.kTrue), (sec.kMatchLimit, sec.kMatchLimitOne)]
      : [(sec.kMatchLimit, sec.kMatchLimitOne)]
    let outcome: KeychainRead? = withQuery(service, account, extra: extra) { query in
      var result: RawPtr?
      let status = sec.copyMatching(query, &result)
      defer { if let result { cf.release(result) } }
      if status == errSecItemNotFound { return .missing }
      if status != 0 { return .failed("the Keychain refused the read (OSStatus \(status))") }
      if wantSecret {
        guard let result else { return .failed("the Keychain returned no data") }
        return .found(cf.bytes(result))
      }
      return .found([])
    }
    return outcome ?? .failed("the Keychain query could not be built")
  }

  func write(_ service: String, _ account: String, _ secret: [UInt8]) -> String? {
    guard let data = sec.data(secret) else { return "the Keychain value could not be built" }
    defer { cf.release(data) }
    let failure: String?? = withQuery(service, account) { query -> String? in
      guard let changes = sec.dictionary([(sec.kValueData, data)]) else { return "the Keychain update could not be built" }
      defer { cf.release(changes) }
      var status = sec.update(query, changes)
      if status == errSecItemNotFound {
        guard let serviceRef = cf.string(service), let accountRef = cf.string(account) else { return "the Keychain item could not be built" }
        defer { cf.release(serviceRef); cf.release(accountRef) }
        guard let item = sec.dictionary([
          (sec.kClass, sec.kClassGenericPassword), (sec.kService, serviceRef), (sec.kAccount, accountRef),
          (sec.kValueData, data), (sec.kAccessible, sec.kAccessibleAfterFirstUnlockThisDeviceOnly),
          (sec.kSynchronizable, cf.kFalse),
        ]) else { return "the Keychain item could not be built" }
        defer { cf.release(item) }
        status = sec.add(item, nil)
      }
      return status == 0 ? nil : "the Keychain refused the write (OSStatus \(status))"
    }
    guard let outcome = failure else { return "the Keychain query could not be built" }
    return outcome
  }

  func remove(_ service: String, _ account: String) -> String? {
    let failure: String?? = withQuery(service, account) { query -> String? in
      let status = sec.delete(query)
      return status == 0 || status == errSecItemNotFound ? nil : "the Keychain refused the delete (OSStatus \(status))"
    }
    guard let outcome = failure else { return "the Keychain query could not be built" }
    return outcome
  }
}

/// Test store: a JSON file `{"items":[{"service","account","secret"}]}`. Tests use fake secrets.
private struct FixtureKeychain: KeychainStore {
  let path: String

  private func load() -> [(String, String, String)]? {
    guard let file = fopen(path, "rb") else { return [] }  // no file yet is an empty store
    defer { fclose(file) }
    var bytes: [UInt8] = []
    var chunk = [UInt8](repeating: 0, count: 4096)
    while true {
      let count = fread(&chunk, 1, chunk.count, file)
      if count == 0 { break }
      bytes.append(contentsOf: chunk[0..<count])
      if bytes.count > 4_194_304 { return nil }
    }
    guard let text = utf8String(bytes), let json = parseJSON(text), let list = json.field("items"),
      case .array(let items) = list
    else { return nil }
    var out: [(String, String, String)] = []
    for item in items {
      guard let service = keychainString(item, "service"), let account = keychainString(item, "account"),
        let secret = keychainString(item, "secret")
      else { return nil }
      out.append((service, account, secret))
    }
    return out
  }

  private func save(_ items: [(String, String, String)]) -> String? {
    let json: JSON = .object([("items", .array(items.map {
      .object([("service", .string($0.0)), ("account", .string($0.1)), ("secret", .string($0.2))])
    }))])
    let temp = path + ".tmp"
    guard let file = fopen(temp, "wb") else { return "the keychain fixture could not be written" }
    let bytes = Array(encodeJSON(json).utf8)
    let written = fwrite(bytes, 1, bytes.count, file)
    fclose(file)
    guard written == bytes.count, rename(temp, path) == 0 else { return "the keychain fixture could not be written" }
    return nil
  }

  func read(_ service: String, _ account: String, wantSecret: Bool) -> KeychainRead {
    guard let items = load() else { return .failed("the keychain fixture could not be read") }
    guard let hit = items.first(where: { $0.0 == service && $0.1 == account }) else { return .missing }
    return .found(Array(hit.2.utf8))
  }

  func write(_ service: String, _ account: String, _ secret: [UInt8]) -> String? {
    guard var items = load(), let text = utf8String(secret) else { return "the keychain fixture could not be read" }
    items.removeAll(where: { $0.0 == service && $0.1 == account })
    items.append((service, account, text))
    return save(items)
  }

  func remove(_ service: String, _ account: String) -> String? {
    guard var items = load() else { return "the keychain fixture could not be read" }
    items.removeAll(where: { $0.0 == service && $0.1 == account })
    return save(items)
  }
}
