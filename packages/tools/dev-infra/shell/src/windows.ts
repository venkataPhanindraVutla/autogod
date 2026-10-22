import { existsSync } from 'node:fs'
import { pathFor, which, type PlatformInfo } from '@omnis/shared/platform'

/**
 * The Windows dev shell (ADR-0010 §6, T-401): Git for Windows' `bash.exe` through the native
 * helper's ConPTY `--pty`, so the same parsed bash policy governs every OS. PowerShell is not a
 * shell this tool runs: no PowerShell policy parser exists, and an unparsed shell is not allowed.
 */
export const GIT_BASH_HINT =
  'the dev shell on Windows needs Git for Windows (bash.exe): install it with `winget install --id Git.Git -e`, or from https://gitforwindows.org, then restart Omnis'

export const WINDOWS_HELPER_HINT =
  'no PTY bridge is available: set OMNIS_NATIVE_HELPER to the Omnis native helper (omnis-native-helper.exe), which provides ConPTY'

/** Where Git for Windows installs `bash.exe`, most specific first. */
export function gitBashCandidates(info: PlatformInfo): string[] {
  const p = pathFor(info)
  const roots = [info.env.ProgramFiles, info.env.ProgramW6432, info.env['ProgramFiles(x86)']]
  const found = roots.filter((root): root is string => typeof root === 'string' && root !== '').map((root) => p.join(root, 'Git', 'bin', 'bash.exe'))
  const local = info.env.LOCALAPPDATA
  if (local) found.push(p.join(local, 'Programs', 'Git', 'bin', 'bash.exe'))
  return [...new Set(found)]
}

/**
 * `bash.exe` in System32 and under WindowsApps is the WSL launcher, which runs a Linux distribution
 * with another file system: it is never the shell the policy parsed commands for.
 */
export function isWslLauncher(file: string): boolean {
  const lower = file.replace(/\//g, '\\').toLowerCase()
  return lower.includes('\\windows\\system32\\') || lower.includes('\\windowsapps\\') || lower.includes('\\windows\\sysnative\\')
}

/** Git Bash from its install folders, else a `bash.exe` on PATH that is not the WSL launcher. */
export function findGitBash(info: PlatformInfo, exists: (file: string) => boolean = existsSync): string | undefined {
  const installed = gitBashCandidates(info).find((candidate) => exists(candidate))
  if (installed) return installed
  const onPath = which('bash', info, { isFile: exists })
  return onPath && !isWslLauncher(onPath) ? onPath : undefined
}

/** bash.exe is started with no profile and no rc, so the parsed command is what runs. */
export function windowsShellArgv(command: string): string[] {
  return ['--noprofile', '--norc', '-c', command]
}

const ESC = String.fromCharCode(27)
const BEL = String.fromCharCode(7)
// CSI sequences, OSC strings (window title, ended by BEL or ESC \) and character-set selections: what ConPTY adds around the program's text.
const VT = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}[()][A-Za-z0-9]|${ESC}[=>]`, 'g')

/** ConPTY frames output with terminal control sequences and CRLF; the tool reports plain text with LF. */
export function plainTerminalText(text: string): string {
  return text.replace(VT, '').replace(/\r\n/g, '\n')
}

/** The pid line the helper prints first on Windows: `{"pty_pid":N}`. */
export function parsePtyPidLine(line: string): number | null {
  try {
    const value = (JSON.parse(line.trim()) as { pty_pid?: unknown }).pty_pid
    return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
  } catch {
    return null
  }
}
