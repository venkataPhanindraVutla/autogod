import { statSync } from 'node:fs'
import { currentPlatform, pathFor, type PlatformInfo } from '@omnis/shared/platform'

/**
 * Which Chromium the agent browser launches. `OMNIS_CHROMIUM_PATH` always wins. On Windows, where
 * no browser path is configured by default, an installed Edge (every Windows 10 and 11 has it) or
 * Chrome is used; the agent still gets its own profile directory, never the user's. Other systems
 * keep the explicit-path rule: nothing is guessed there.
 */
export function resolveChromiumPath(
  info: PlatformInfo = currentPlatform(),
  exists: (file: string) => boolean = isFile,
): string {
  const configured = info.env.OMNIS_CHROMIUM_PATH
  if (configured !== undefined && configured !== '') return configured
  if (info.os !== 'win32') return ''
  const p = pathFor(info)
  const roots = ['ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA']
    .map((name) => info.env[name])
    .filter((value): value is string => value !== undefined && value !== '')
  const edge = roots.map((root) => p.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  const chrome = roots.map((root) => p.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  return [...edge, ...chrome].find((file) => exists(file)) ?? ''
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}
