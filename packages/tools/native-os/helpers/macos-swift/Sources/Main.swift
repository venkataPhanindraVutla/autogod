import Darwin

@main
enum HelperMain {
  static func main() {
    if let pty = ptyInvocation(CommandLine.arguments) {
      exit(runPty(program: pty.program, arguments: pty.arguments))
    }
    let bridge = HelperBridge(source: sourceFromProcess())
    var buffer: [UInt8] = []
    var discarded = false
    var one = [UInt8](repeating: 0, count: 1)
    while true {
      let count = read(STDIN_FILENO, &one, 1)
      if count < 0 {
        if errno == EINTR { continue }
        break
      }
      if count == 0 {
        if !discarded && !buffer.isEmpty {
          _ = emit(bridge.handleLine(decodeLine(buffer)))
        }
        break
      }
      if one[0] == 0x0A {
        if !discarded {
          _ = emit(bridge.handleLine(decodeLine(buffer)))
        }
        buffer.removeAll(keepingCapacity: true)
        discarded = false
        continue
      }
      if discarded { continue }
      buffer.append(one[0])
      if buffer.count > maxRequestBytes {
        discarded = true
        buffer.removeAll(keepingCapacity: true)
        _ = emit(tooLargeResponse())
      }
    }
  }
}

private func decodeLine(_ bytes: [UInt8]) -> String {
  var trimmed = bytes
  if trimmed.last == 0x0D { trimmed.removeLast() }
  return utf8String(trimmed) ?? "{"
}

private func emit(_ line: String?) -> Bool {
  guard let line else { return true }
  var bytes = Array(line.utf8)
  bytes.append(0x0A)
  var offset = 0
  while offset < bytes.count {
    let count = bytes.withUnsafeBytes { raw -> Int in
      guard let base = raw.baseAddress else { return -1 }
      return write(STDOUT_FILENO, base.advanced(by: offset), bytes.count - offset)
    }
    if count < 0 {
      if errno == EINTR { continue }
      return false
    }
    if count == 0 { return false }
    offset += count
  }
  return true
}
