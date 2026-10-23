import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { currentPlatform, pathFor, which, type PlatformInfo } from '../../../../shared/src/platform/index.js'
import type { IdeLauncher } from './ide.js'

type Editor = 'code' | 'idea'
type Opened = Awaited<ReturnType<IdeLauncher['open']>>

/** The part of `child_process.spawn` the launcher uses; tests pass a fake. */
export type SpawnIde = (
  command: string,
  args: readonly string[],
  options: { detached: boolean; wait: boolean; env: NodeJS.ProcessEnv },
) => Promise<{ started: boolean; exitCode: number | null }>

const NAMES: Record<Editor, string> = { code: 'VS Code', idea: 'IntelliJ IDEA' }

/** macOS bundle ids, Ultimate before Community. `open -b` finds the app wherever it is installed. */
const BUNDLES: Record<Editor, readonly string[]> = {
  code: ['com.microsoft.VSCode'],
  idea: ['com.jetbrains.intellij', 'com.jetbrains.intellij.ce'],
}

/** Linux launchers on PATH: the upstream names, then the snap and distro ones. */
const LINUX_COMMANDS: Record<Editor, readonly string[]> = {
  code: ['code'],
  idea: ['idea', 'idea.sh', 'intellij-idea-ultimate', 'intellij-idea-community'],
}

const defaultSpawn: SpawnIde = (command, args, options) =>
  new Promise((resolve) => {
    const child = nodeSpawn(command, [...args], { detached: options.detached, stdio: 'ignore', env: options.env, shell: false })
    child.once('error', () => resolve({ started: false, exitCode: null }))
    if (options.wait) {
      child.once('exit', (code) => resolve({ started: true, exitCode: code }))
    } else {
      child.once('spawn', () => {
        child.unref()
        resolve({ started: true, exitCode: null })
      })
    }
  })

/**
 * Windows: the editor's own .exe, never the `code.cmd` shim, so no shell parses the project path. VS Code's shim sits
 * in `<install>\bin`, so a `code` on PATH leads to `<install>\Code.exe`; otherwise the per-user and machine installs.
 */
function windowsExecutable(editor: Editor, info: PlatformInfo, find: (name: string) => string | undefined, exists: (file: string) => boolean): string | undefined {
  const p = pathFor(info)
  if (editor === 'idea') return find('idea64') ?? find('idea')
  const shim = find('code')
  const candidates = [
    ...(shim ? [p.join(p.dirname(p.dirname(shim)), 'Code.exe')] : []),
    ...(info.env.LOCALAPPDATA ? [p.join(info.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe')] : []),
    ...(info.env.ProgramFiles ? [p.join(info.env.ProgramFiles, 'Microsoft VS Code', 'Code.exe')] : []),
  ]
  return candidates.find((file) => exists(file))
}

/**
 * T-406 gap: the IDE launcher for `dev.ide.open`. It starts the editor on the project folder and returns at once; the
 * editor runs on its own. Closing it again is the user's, so a session has no undo handle.
 */
export function systemIde(deps: { info?: PlatformInfo; spawn?: SpawnIde; exists?: (file: string) => boolean } = {}): IdeLauncher {
  const info = deps.info ?? currentPlatform()
  const spawn = deps.spawn ?? defaultSpawn
  const exists = deps.exists ?? existsSync
  // Injected file checks reach the PATH search too, so a test describes the whole machine.
  const find = (name: string): string | undefined => which(name, info, deps.exists ? { isFile: deps.exists } : {})
  const missing = (editor: Editor): Opened => ({ ok: false, code: 'E_UNSUPPORTED', explanation: `${NAMES[editor]} is not installed` })
  return {
    async open({ editor, project, signal }) {
      if (signal?.aborted) return { ok: false, code: 'E_TIMEOUT', explanation: 'the call was aborted' }
      const env = info.env
      if (info.os === 'darwin') {
        // `open` exits non-zero when no app has the bundle id, so each id is tried in turn.
        for (const bundle of BUNDLES[editor]) {
          const ran = await spawn('/usr/bin/open', ['-b', bundle, project], { detached: false, wait: true, env })
          if (ran.started && ran.exitCode === 0) return { ok: true, session: null }
        }
        return missing(editor)
      }
      const command =
        info.os === 'win32' ? windowsExecutable(editor, info, find, exists) : LINUX_COMMANDS[editor].map(find).find(Boolean)
      if (!command) return missing(editor)
      const ran = await spawn(command, [project], { detached: true, wait: false, env })
      return ran.started ? { ok: true, session: null } : { ok: false, code: 'E_UNSUPPORTED', explanation: `${NAMES[editor]} could not be started` }
    },
    async close() {
      return { ok: false, code: 'E_UNSUPPORTED', explanation: 'an editor window is closed by the user, not by this tool' }
    },
  }
}
