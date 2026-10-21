import type { AxNode, AxPort, HotkeyPort, InputLockPort, OpenerPort } from './ports.js'

/** A fake Zoom-like app: tests drive it through AX and hotkey ports only. */
export interface FakeApp {
  phase: 'closed' | 'prejoin' | 'call'
  mic: boolean
  camera: boolean
  sharing: boolean
  picker: string[] | null
  unreadable: boolean
  stuck: boolean
  hotkeysWork: boolean
  /** When true, the mic button's title is something no label matches. */
  garbledMic: boolean
  pressed: string[]
  hotkeys: string[]
  names: string[]
  pickerWindows: string[]
  pickedRef?: string
}

export function newApp(partial: Partial<FakeApp> = {}): FakeApp {
  return {
    phase: 'call',
    mic: true,
    camera: false,
    sharing: false,
    picker: null,
    unreadable: false,
    stuck: false,
    hotkeysWork: true,
    garbledMic: false,
    pressed: [],
    hotkeys: [],
    names: [],
    pickerWindows: ['Screen', 'Notes - Meeting notes', 'Vault - passwords.txt'],
    ...partial,
  }
}

function nodes(app: FakeApp): AxNode[] {
  const n = (ref: string, title: string, role = 'AXButton'): AxNode => ({ ref, role, title })
  if (app.picker) {
    return [...app.picker.map((t, i) => n(`pick:${i}`, t, 'AXRadioButton')), n('share-confirm', 'Share')]
  }
  if (app.phase === 'prejoin') {
    return [
      n('name', '', 'AXTextField'),
      n('mic', app.garbledMic ? 'Audio settings' : app.mic ? 'Mute' : 'Unmute'),
      n('camera', app.camera ? 'Stop Video' : 'Start Video'),
      n('join', 'Join'),
    ]
  }
  if (app.phase === 'call') {
    return [
      n('mic', app.garbledMic ? 'Audio settings' : app.mic ? 'Mute' : 'Unmute'),
      n('camera', app.camera ? 'Stop Video' : 'Start Video'),
      n('share', 'Share Screen'),
      n('leave', 'Leave'),
      ...(app.sharing ? [n('indicator', 'You are screen sharing'), n('stop', 'Stop Share')] : []),
    ]
  }
  return [n('home', 'Home')]
}

export function fakeAx(app: FakeApp): AxPort {
  return {
    async snapshot() {
      return app.unreadable ? null : nodes(app)
    },
    async press(ref) {
      app.pressed.push(ref)
      if (app.stuck) return
      if (ref === 'mic') app.mic = !app.mic
      else if (ref === 'camera') app.camera = !app.camera
      else if (ref === 'join') app.phase = 'call'
      else if (ref === 'leave') app.phase = 'prejoin'
      else if (ref === 'stop') app.sharing = false
      else if (ref === 'share') app.picker = [...app.pickerWindows]
      else if (ref.startsWith('pick:')) app.pickedRef = ref
      else if (ref === 'share-confirm') {
        app.picker = null
        app.sharing = true
      }
    },
    async setValue(_ref, value) {
      app.names.push(value)
    },
  }
}

export function fakeHotkeys(app: FakeApp): HotkeyPort {
  return {
    async send(_app, keys) {
      app.hotkeys.push(keys)
      if (!app.hotkeysWork) return
      if (keys === 'cmd+shift+a') app.mic = !app.mic
      if (keys === 'cmd+shift+v') app.camera = !app.camera
      if (keys === 'escape') app.picker = null
    },
  }
}

export function fakeOpener(app: FakeApp): OpenerPort & { opened: string[] } {
  const opened: string[] = []
  return {
    opened,
    async open(url) {
      opened.push(url)
      app.phase = 'prejoin'
    },
  }
}

export interface FakeLock extends InputLockPort {
  acquired: number
  released: number
  held: boolean
  yieldAfter: number | null
  checks: number
}

export function fakeLock(): FakeLock {
  const lock: FakeLock = {
    acquired: 0,
    released: 0,
    held: false,
    yieldAfter: null,
    checks: 0,
    async acquire() {
      if (lock.held) return { ok: false, reason: 'held' }
      lock.acquired += 1
      return {
        ok: true,
        lease: {
          async check() {
            lock.checks += 1
            return lock.yieldAfter === null || lock.checks <= lock.yieldAfter
          },
          release() {
            lock.released += 1
          },
        },
      }
    },
  }
  return lock
}
