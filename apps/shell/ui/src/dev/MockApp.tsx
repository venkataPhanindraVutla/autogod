import { useState } from 'react'
import { shellFixture } from '../fixtures/shell'
import type { ShellActions } from '../model'
import { Shell } from '../panels/Shell'

/** `?mock=1` in `vite dev`: the fixture shell with inert actions. Never bundled in production. */
const inert: ShellActions = { submit() {}, confirm() {}, reject() {}, resumeHuman() {}, cancel() {} }

export function MockApp() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light')
  return <Shell view={shellFixture} theme={theme} onThemeChange={setTheme} actions={inert} />
}
