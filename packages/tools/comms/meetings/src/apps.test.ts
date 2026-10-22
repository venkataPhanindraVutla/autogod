import { describe, expect, it } from 'vitest'
import { APPS, appsFor } from './apps.js'

describe('app tables per OS', () => {
  it('macOS and Linux use the bundle ids and cmd hotkeys', () => {
    expect(appsFor('darwin')).toBe(APPS)
    expect(appsFor('linux')).toBe(APPS)
    expect(APPS.zoom.app).toBe('us.zoom.xos')
  })

  it('Windows has its own image names and Alt/Ctrl hotkeys, with the same labels', () => {
    const win = appsFor('win32')
    expect(win.zoom.app).toBe('Zoom.exe')
    expect(win.teams.app).toBe('ms-teams.exe')
    expect(win.meet.app).toBe('agent-browser:meet')
    expect(win.zoom.mic.hotkey).toBe('alt+a')
    expect(win.zoom.camera.hotkey).toBe('alt+v')
    expect(win.teams.mic.hotkey).toBe('ctrl+shift+m')
    expect(win.meet.camera.hotkey).toBe('ctrl+e')
    expect(win.zoom.mic.whenOn).toEqual(APPS.zoom.mic.whenOn)
    for (const profile of Object.values(win)) {
      expect(JSON.stringify([profile.mic.hotkey, profile.camera.hotkey])).not.toContain('cmd')
    }
    // The macOS table is not modified by building the Windows one.
    expect(APPS.zoom.mic.hotkey).toBe('cmd+shift+a')
  })
})
