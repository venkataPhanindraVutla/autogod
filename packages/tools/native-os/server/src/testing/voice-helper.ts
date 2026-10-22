import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { swiftc } from '@omnis/shared/testing/swift'

/** Test support for `omnis-voice-helper` (T-307). Compiles the real binary once per source state. */
export const voiceRoot = path.resolve(import.meta.dirname, '../../../helpers/macos-voice')

export async function buildVoiceHelper(): Promise<string> {
  const dirSources = path.join(voiceRoot, 'Sources')
  const files = readdirSync(dirSources).filter((n) => n.endsWith('.swift')).sort().map((n) => path.join(dirSources, n))
  const hash = createHash('sha256')
  for (const file of files) hash.update(file).update(readFileSync(file))
  const dir = path.join(tmpdir(), `omnis-voice-helper-${hash.digest('hex').slice(0, 16)}`)
  const binary = path.join(dir, 'omnis-voice-helper')
  if (existsSync(binary)) return binary
  mkdirSync(dir, { recursive: true })
  const temp = `${binary}.${process.pid}`
  // Swift 5 language mode: the Speech and AVFAudio callbacks are not Sendable-annotated.
  await swiftc(['-swift-version', '5', '-parse-as-library', '-o', temp, ...files], voiceRoot)
  renameSync(temp, binary)
  return binary
}

/** A 16 kHz mono 16-bit WAV with a loud tone. */
export function toneWav(seconds: number): Buffer {
  const rate = 16000
  const count = Math.floor(rate * seconds)
  const data = Buffer.alloc(count * 2)
  for (let i = 0; i < count; i++) data.writeInt16LE(Math.round(Math.sin(i / 8) * 16000), i * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

/** Installs the fake sidecar as an executable script whose shebang is this Node. */
export function installFakeSidecar(dir: string): string {
  const target = path.join(dir, 'fake-speech-sidecar.mjs')
  const source = readFileSync(path.join(import.meta.dirname, 'fake-speech-sidecar.mjs'), 'utf8')
  writeFileSync(target, `#!${process.execPath}\n${source}`)
  chmodSync(target, 0o755)
  return target
}

export type VoiceEvent = Record<string, unknown> & { event?: string; id?: string; ok?: boolean }

export class VoiceSession {
  readonly events: VoiceEvent[] = []
  readonly stamps: number[] = []
  private child: ChildProcessWithoutNullStreams
  private buffer = ''
  private waiters: Array<() => void> = []
  private seq = 0
  exited: Promise<number | null>

  constructor(binary: string, env: Record<string, string>, args: string[] = ['--voice']) {
    this.child = spawn(binary, args, { env: { PATH: '/usr/bin:/bin', OMNIS_VOICE_FAKE: '1', ...env } })
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8')
      let index
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index)
        this.buffer = this.buffer.slice(index + 1)
        if (!line) continue
        this.events.push(JSON.parse(line) as VoiceEvent)
        this.stamps.push(performance.now())
        for (const wake of this.waiters.splice(0)) wake()
      }
    })
    this.child.stderr.resume()
    this.exited = new Promise((resolve) => this.child.on('close', (code) => resolve(code)))
  }

  get pid(): number {
    return this.child.pid ?? -1
  }

  nextId(): string {
    return `c${++this.seq}`
  }

  /** Sends a command and returns its id. */
  send(command: Record<string, unknown>): string {
    const id = this.nextId()
    this.child.stdin.write(JSON.stringify({ id, ...command }) + '\n')
    return id
  }

  raw(line: string): void {
    this.child.stdin.write(line + '\n')
  }

  closeStdin(): void {
    this.child.stdin.end()
  }

  kill(): void {
    this.child.kill('SIGKILL')
  }

  async waitFor(predicate: (e: VoiceEvent) => boolean, timeoutMs = 8000, from = 0): Promise<VoiceEvent> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = this.events.slice(from).find(predicate)
      if (found) return found
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`timed out; events so far: ${JSON.stringify(this.events.map((e) => e.event ?? (e.ok ? 'ok' : '?')))}`)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left)
        this.waiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }

  reply(id: string): Promise<VoiceEvent> {
    return this.waitFor((e) => e.id === id && (e.ok !== undefined || e.event === 'error'))
  }

  of(name: string, id?: string): VoiceEvent[] {
    return this.events.filter((e) => e.event === name && (id === undefined || e.id === id))
  }
}

