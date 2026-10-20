import Darwin

/// Minimal JSON codec. The helper stays off the Foundation overlay so `swiftc`
/// from the OS toolchain can build it; the probe payload is small and closed.
enum JSON {
  case null
  case bool(Bool)
  case number(String)
  case string(String)
  case array([JSON])
  case object([(String, JSON)])

  func field(_ key: String) -> JSON? {
    guard case .object(let fields) = self else { return nil }
    return fields.first(where: { $0.0 == key })?.1
  }
}

func parseJSON(_ text: String) -> JSON? {
  var parser = JSONParser(Array(text.utf8))
  guard let value = parser.parseValue() else { return nil }
  parser.skipWhitespace()
  if parser.index != parser.bytes.count { return nil }
  return value
}

func encodeJSON(_ value: JSON) -> String {
  var out = ""
  writeJSON(value, into: &out)
  return out
}

private func writeJSON(_ value: JSON, into out: inout String) {
  switch value {
  case .null:
    out += "null"
  case .bool(let flag):
    out += flag ? "true" : "false"
  case .number(let digits):
    out += digits
  case .string(let text):
    out += "\""
    for scalar in text.unicodeScalars {
      switch scalar.value {
      case 0x22:
        out += "\\\""
      case 0x5C:
        out += "\\\\"
      case 0x08:
        out += "\\b"
      case 0x0C:
        out += "\\f"
      case 0x0A:
        out += "\\n"
      case 0x0D:
        out += "\\r"
      case 0x09:
        out += "\\t"
      case 0..<0x20:
        out += "\\u"
        out += hex4(scalar.value)
      default:
        out.unicodeScalars.append(scalar)
      }
    }
    out += "\""
  case .array(let items):
    out += "["
    for (index, item) in items.enumerated() {
      if index > 0 { out += "," }
      writeJSON(item, into: &out)
    }
    out += "]"
  case .object(let fields):
    out += "{"
    for (index, field) in fields.enumerated() {
      if index > 0 { out += "," }
      writeJSON(.string(field.0), into: &out)
      out += ":"
      writeJSON(field.1, into: &out)
    }
    out += "}"
  }
}

private func hex4(_ value: UInt32) -> String {
  let digits = Array("0123456789abcdef")
  var chars = [Character](repeating: "0", count: 4)
  var rest = value
  for index in stride(from: 3, through: 0, by: -1) {
    chars[index] = digits[Int(rest & 0xF)]
    rest >>= 4
  }
  return String(chars)
}

private struct JSONParser {
  let bytes: [UInt8]
  var index: Int

  init(_ bytes: [UInt8]) {
    self.bytes = bytes
    self.index = 0
  }

  mutating func parseValue() -> JSON? {
    skipWhitespace()
    guard let byte = peek() else { return nil }
    switch byte {
    case 0x6E:
      return consumeLiteral("null") ? .null : nil
    case 0x74:
      return consumeLiteral("true") ? .bool(true) : nil
    case 0x66:
      return consumeLiteral("false") ? .bool(false) : nil
    case 0x22:
      guard let text = parseString() else { return nil }
      return .string(text)
    case 0x5B:
      return parseArray()
    case 0x7B:
      return parseObject()
    case 0x2D, 0x30...0x39:
      guard let digits = parseNumber() else { return nil }
      return .number(digits)
    default:
      return nil
    }
  }

  mutating func skipWhitespace() {
    while let byte = peek(), byte == 0x20 || byte == 0x09 || byte == 0x0A || byte == 0x0D {
      index += 1
    }
  }

  private mutating func parseObject() -> JSON? {
    guard consume(0x7B) else { return nil }
    skipWhitespace()
    var fields: [(String, JSON)] = []
    if consume(0x7D) { return .object(fields) }
    while true {
      skipWhitespace()
      guard let key = parseString() else { return nil }
      if fields.contains(where: { $0.0 == key }) { return nil }
      skipWhitespace()
      guard consume(0x3A), let value = parseValue() else { return nil }
      fields.append((key, value))
      skipWhitespace()
      if consume(0x7D) { return .object(fields) }
      guard consume(0x2C) else { return nil }
    }
  }

  private mutating func parseArray() -> JSON? {
    guard consume(0x5B) else { return nil }
    skipWhitespace()
    var items: [JSON] = []
    if consume(0x5D) { return .array(items) }
    while true {
      guard let value = parseValue() else { return nil }
      items.append(value)
      skipWhitespace()
      if consume(0x5D) { return .array(items) }
      guard consume(0x2C) else { return nil }
    }
  }

  private mutating func parseString() -> String? {
    guard consume(0x22) else { return nil }
    var units: [UInt8] = []
    while let byte = peek() {
      if byte == 0x22 {
        index += 1
        return decodeUTF8(units)
      }
      if byte == 0x5C {
        index += 1
        guard let escaped = parseEscape() else { return nil }
        appendUTF8(escaped, into: &units)
        continue
      }
      if byte < 0x20 { return nil }
      units.append(byte)
      index += 1
    }
    return nil
  }

  private mutating func parseEscape() -> Unicode.Scalar? {
    guard let byte = peek() else { return nil }
    index += 1
    switch byte {
    case 0x22: return "\""
    case 0x5C: return "\\"
    case 0x2F: return "/"
    case 0x62: return "\u{08}"
    case 0x66: return "\u{0C}"
    case 0x6E: return "\n"
    case 0x72: return "\r"
    case 0x74: return "\t"
    case 0x75:
      guard let unit = parseHex4() else { return nil }
      if unit >= 0xD800 && unit <= 0xDBFF {
        guard consume(0x5C), consume(0x75), let low = parseHex4(), low >= 0xDC00, low <= 0xDFFF else {
          return nil
        }
        let combined = 0x10000 + ((UInt32(unit) - 0xD800) << 10) + (UInt32(low) - 0xDC00)
        return Unicode.Scalar(combined)
      }
      if unit >= 0xDC00 && unit <= 0xDFFF { return nil }
      return Unicode.Scalar(unit)
    default:
      return nil
    }
  }

  private mutating func parseHex4() -> UInt32? {
    var value: UInt32 = 0
    for _ in 0..<4 {
      guard let byte = peek(), let digit = hexDigit(byte) else { return nil }
      index += 1
      value = (value << 4) | UInt32(digit)
    }
    return value
  }

  private mutating func parseNumber() -> String? {
    let start = index
    if consume(0x2D), peek() == nil { return nil }
    guard let first = peek(), (first >= 0x30 && first <= 0x39) else { return nil }
    if first == 0x30 {
      index += 1
    } else {
      while let byte = peek(), byte >= 0x30 && byte <= 0x39 { index += 1 }
    }
    if consume(0x2E) {
      let fraction = index
      while let byte = peek(), byte >= 0x30 && byte <= 0x39 { index += 1 }
      if index == fraction { return nil }
    }
    if let byte = peek(), byte == 0x65 || byte == 0x45 {
      index += 1
      if let sign = peek(), sign == 0x2B || sign == 0x2D { index += 1 }
      let exponent = index
      while let digit = peek(), digit >= 0x30 && digit <= 0x39 { index += 1 }
      if index == exponent { return nil }
    }
    return decodeUTF8(Array(bytes[start..<index]))
  }

  private func peek() -> UInt8? {
    index < bytes.count ? bytes[index] : nil
  }

  private mutating func consume(_ expected: UInt8) -> Bool {
    guard peek() == expected else { return false }
    index += 1
    return true
  }

  private mutating func consumeLiteral(_ literal: String) -> Bool {
    for byte in literal.utf8 {
      guard consume(byte) else { return false }
    }
    return true
  }
}

private func hexDigit(_ byte: UInt8) -> UInt8? {
  switch byte {
  case 0x30...0x39: return byte - 0x30
  case 0x61...0x66: return byte - 0x61 + 10
  case 0x41...0x46: return byte - 0x41 + 10
  default: return nil
  }
}

private func appendUTF8(_ scalar: Unicode.Scalar, into units: inout [UInt8]) {
  units.append(contentsOf: Array(String(scalar).utf8))
}

private func decodeUTF8(_ units: [UInt8]) -> String? {
  var decoder = UTF8()
  var input = units.makeIterator()
  var text = ""
  while true {
    switch decoder.decode(&input) {
    case .scalarValue(let scalar):
      text.unicodeScalars.append(scalar)
    case .emptyInput:
      return text
    case .error:
      return nil
    }
  }
}

func utf8String(_ bytes: [UInt8]) -> String? {
  decodeUTF8(bytes)
}

extension JSON: Equatable {
  static func == (lhs: JSON, rhs: JSON) -> Bool {
    switch (lhs, rhs) {
    case (.null, .null):
      return true
    case (.bool(let left), .bool(let right)):
      return left == right
    case (.number(let left), .number(let right)):
      return left == right
    case (.string(let left), .string(let right)):
      return left == right
    case (.array(let left), .array(let right)):
      return left == right
    case (.object(let left), .object(let right)):
      if left.count != right.count { return false }
      for index in left.indices {
        if left[index].0 != right[index].0 || left[index].1 != right[index].1 { return false }
      }
      return true
    default:
      return false
    }
  }
}
