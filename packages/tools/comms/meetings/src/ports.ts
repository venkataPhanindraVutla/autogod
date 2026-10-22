/**
 * Everything this package needs from the GUI and OS layers is an injected
 * port. A tool server may not import another tool server (ADR-0002), so the
 * harness composes real implementations from gui-automation and native-os.
 */

/** One accessibility element as the AX port reports it. */
export interface AxNode {
  /** Opaque reference the same port accepts in `press` and `setValue`. */
  ref: string
  role: string
  title: string
  value?: string
}

export interface AxPort {
  /**
   * Controls of the app's frontmost call or pre-join window. `null` means the
   * tree could not be read (no permission, app not running); an empty list is
   * treated the same way because a real meeting window always has controls.
   */
  snapshot(app: string): Promise<AxNode[] | null>
  press(ref: string): Promise<void>
  setValue(ref: string, value: string): Promise<void>
}

export interface HotkeyPort {
  /** `keys` like `cmd+shift+a`. The implementation must target `app`, not the frontmost window. */
  send(app: string, keys: string): Promise<void>
}

export interface OpenerPort {
  /** Hands a URL to the OS (`zoommtg://`, `msteams://`) or the browser (https). */
  open(url: string): Promise<void>
}

export interface InputLockLeasePort {
  /** True while no physical input has taken control back. Call before each synthetic event. */
  check(): Promise<boolean>
  release(): void
}

/** Same shape as gui-automation's `createInputLock().acquire()`. */
export type InputLockAcquire =
  | { ok: true; lease: InputLockLeasePort }
  | { ok: false; reason: string; explanation?: string }

export interface InputLockPort {
  acquire(): Promise<InputLockAcquire>
}

/** Google Meet is only driven when the agent browser already owns the tab. */
export interface BrowserTabPort {
  ownsMeetTab(): Promise<boolean>
}

export type IdempotencyStatus = 'pending' | 'done'
export interface IdempotencyRecord {
  status: IdempotencyStatus
  fingerprint: string
  outcome: string | null
}

/**
 * Durable record of outbound actions (B10 rule). `begin` must be persisted
 * before the side effect so a crash after the provider accepted it is seen on resume.
 */
export interface IdempotencyStore {
  get(key: string): IdempotencyRecord | null
  begin(key: string, fingerprint: string): void
  complete(key: string, outcome: string): void
}

/** Thrown by a port that has no real implementation behind it; surfaces as E_UNSUPPORTED. */
export class PortUnavailableError extends Error {
  constructor(port: string, reason?: string) {
    super(reason ?? `the ${port} port is not wired in this server; the harness must compose it from gui-automation and native-os`)
    this.name = 'PortUnavailableError'
  }
}
