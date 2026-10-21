import Darwin

/// PTY mode (T-127). A different process role from the JSON bridge: the executor starts
/// `omnis-macos-helper --pty -- <program> <args...>` and the helper becomes the PTY bridge the shell
/// tool used to get from /usr/bin/python3.
///
/// Contract with the executor (unchanged from the python bridge):
///   fd 1  the child's stdout and terminal output, read from the pty master
///   fd 2  the child's stderr, passed through as the original pipe (kept separate from stdout)
///   fd 3  one line, the child's pid, written right after the fork
///   exit  the child's exit status, or 128 + signal when it was killed
/// The child is a session leader with the pty as its controlling terminal, so the executor kills
/// the whole group with kill(-pid). Symbols come from libSystem through Runtime (dlsym); fork is
/// resolved the same way because Swift marks it unavailable.
private typealias OpenPty = @convention(c) (UnsafeMutablePointer<Int32>, UnsafeMutablePointer<Int32>, UnsafeMutablePointer<CChar>?, UnsafeRawPointer?, UnsafeRawPointer?) -> Int32
private typealias LoginTty = @convention(c) (Int32) -> Int32
private typealias Fork = @convention(c) () -> Int32

private func ptyWriteAll(_ fd: Int32, _ bytes: UnsafeRawPointer, _ count: Int) {
  var offset = 0
  while offset < count {
    let n = write(fd, bytes.advanced(by: offset), count - offset)
    if n < 0 {
      if errno == EINTR { continue }
      return
    }
    if n == 0 { return }
    offset += n
  }
}

/// Copies whatever the master has queued to stdout. `wait` is the poll timeout in ms; 0 drains
/// without blocking. Returns false once the master reports EOF or an error.
private func pump(master: Int32, wait: Int32, buffer: UnsafeMutableRawPointer, size: Int) -> Bool {
  while true {
    var entry = pollfd(fd: master, events: Int16(POLLIN), revents: 0)
    let ready = poll(&entry, 1, wait)
    if ready < 0 {
      if errno == EINTR { continue }
      return false
    }
    if ready == 0 { return true }
    let n = read(master, buffer, size)
    if n < 0 {
      if errno == EINTR { continue }
      return false
    }
    if n == 0 { return false }
    ptyWriteAll(STDOUT_FILENO, buffer, n)
  }
}

/// exec that does not carry the parent's architecture preference. A Rosetta (x86_64) parent makes
/// every fat binary spawned beneath it pick its x86_64 slice, even though this helper is a native
/// arm64 process (observed: posix_spawnattr_setbinpref_np does not override it), and on a Mac whose
/// Command Line Tools are arm64-only that breaks /usr/bin/python3 and friends. /usr/bin/arch
/// -arm64 does reset it, so on an arm64 build the program is exec'd through it. The child must be
/// native because this helper is: a native helper never needs to hand work to Rosetta. On an
/// Intel build, or when arch is missing, plain execv is used.
private func execNative(_ program: String, _ argv: [UnsafeMutablePointer<CChar>?], viaArch: [UnsafeMutablePointer<CChar>?]?) {
  if let viaArch { execv("/usr/bin/arch", viaArch) }
  execv(program, argv)
}

/// Returns the process exit code. 126 means the PTY could not be set up, 127 the program was not found.
func runPty(program: String, arguments: [String]) -> Int32 {
  guard let libc = Runtime.defaultScope,
        let openpty = Runtime.symbol(libc, "openpty", as: OpenPty.self),
        let loginTty = Runtime.symbol(libc, "login_tty", as: LoginTty.self),
        let forkFn = Runtime.symbol(libc, "fork", as: Fork.self)
  else { return 126 }

  signal(SIGPIPE, SIG_IGN)
  // argv is built before the fork: the child may only make async-signal-safe calls.
  var argv: [UnsafeMutablePointer<CChar>?] = ([program] + arguments).map { strdup($0) }
  argv.append(nil)
  var archArgv: [UnsafeMutablePointer<CChar>?]? = nil
  #if arch(arm64)
  if access("/usr/bin/arch", X_OK) == 0 {
    archArgv = (["arch", "-arm64", program] + arguments).map { strdup($0) }
    archArgv?.append(nil)
  }
  #endif
  var master: Int32 = -1
  var slave: Int32 = -1
  if openpty(&master, &slave, nil, nil, nil) != 0 { return 126 }
  let errCopy = dup(STDERR_FILENO)

  let pid = forkFn()
  if pid < 0 { return 126 }
  if pid == 0 {
    // login_tty: setsid, TIOCSCTTY, dup2 the slave onto 0/1/2, close it.
    _ = loginTty(slave)
    if errCopy >= 0 { dup2(errCopy, STDERR_FILENO) }
    close(master)
    if errCopy > 2 { close(errCopy) }
    close(3)
    execNative(program, argv, viaArch: archArgv)
    _exit(127)
  }

  let line = Array("\(pid)\n".utf8)
  line.withUnsafeBytes { ptyWriteAll(3, $0.baseAddress!, line.count) }
  close(3)
  if errCopy >= 0 { close(errCopy) }

  // The slave stays open here until the child has exited and the master is drained. macOS discards
  // output still queued in the pty when the last slave fd closes, so closing early loses the tail
  // of a fast command's output. Holding it also means a backgrounded grandchild that inherited the
  // slave cannot keep this process alive after the shell is gone.
  let size = 65536
  let buffer = UnsafeMutableRawPointer.allocate(byteCount: size, alignment: 1)
  defer { buffer.deallocate() }
  var status: Int32 = 0
  while true {
    _ = pump(master: master, wait: 20, buffer: buffer, size: size)
    let done = waitpid(pid, &status, WNOHANG)
    if done == pid { break }
    if done < 0 && errno != EINTR { status = 0; break }
  }
  _ = pump(master: master, wait: 0, buffer: buffer, size: size)
  close(slave)
  close(master)
  let signaled = (status & 0x7f) != 0 && (status & 0x7f) != 0x7f
  return signaled ? 128 + (status & 0x7f) : (status >> 8) & 0xff
}

/// `--pty -- <program> <args...>`; nil when the arguments do not ask for PTY mode.
func ptyInvocation(_ args: [String]) -> (program: String, arguments: [String])? {
  guard args.count >= 4, args[1] == "--pty", args[2] == "--" else { return nil }
  return (args[3], Array(args.dropFirst(4)))
}
