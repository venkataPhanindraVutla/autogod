// A stand-in for `omnis-speech` that speaks ADR-0009 appendix B, for the voice helper tests.
// Behaviour comes from the environment the helper passes through:
//   FAKE_SIDECAR_LOG            file that receives one JSON line per received command (and a start line)
//   FAKE_SIDECAR_DELAY_MS       delay before the first status reply
//   FAKE_SIDECAR_FIRST_PCM_MS   delay before the first pcm of a segment
//   FAKE_SIDECAR_MODE           ok | missing (designed synth reports model_missing) | crash (exit on synth)
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const log = (entry) => {
  if (process.env.FAKE_SIDECAR_LOG) appendFileSync(process.env.FAKE_SIDECAR_LOG, JSON.stringify(entry) + '\n')
}
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const delay = Number(process.env.FAKE_SIDECAR_DELAY_MS ?? 0)
const firstPcm = Number(process.env.FAKE_SIDECAR_FIRST_PCM_MS ?? 5)
const mode = process.env.FAKE_SIDECAR_MODE ?? 'ok'
const cancelled = new Set()
let ready = delay === 0
log({ started: process.pid })
if (delay) setTimeout(() => (ready = true), delay)

const chunk = Buffer.alloc(2400 * 2).toString('base64') // 100 ms at 24 kHz

const rl = createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
rl.on('line', (line) => {
  const cmd = JSON.parse(line)
  log({ cmd: cmd.cmd, segment_id: cmd.segment_id, strategy: cmd.strategy, text: cmd.text, ref_voice: cmd.ref_voice })
  switch (cmd.cmd) {
    case 'status':
      setTimeout(
        () => send({ event: 'status', id: cmd.id, ready: true, engines: {}, models: { 'kokoro-82m': 'installed' } }),
        ready ? 0 : delay,
      )
      break
    case 'synth': {
      if (mode === 'crash') process.exit(3)
      if (mode === 'missing' && cmd.strategy === 'designed') {
        send({ event: 'error', segment_id: cmd.segment_id, code: 'model_missing', message: 'designed is not installed' })
        break
      }
      let sent = 0
      const total = 3
      const next = () => {
        if (cancelled.has(cmd.segment_id)) return send({ event: 'cancelled', segment_id: cmd.segment_id })
        sent += 1
        send({ event: 'pcm', segment_id: cmd.segment_id, rate: 24000, data: chunk, final: sent === total })
        if (sent < total) setTimeout(next, 20)
      }
      setTimeout(next, firstPcm)
      break
    }
    case 'cancel':
      if (cmd.segment_id) cancelled.add(cmd.segment_id)
      break
    case 'transcribe':
      send({ event: 'transcript', id: cmd.id, text: `parakeet heard ${Buffer.from(cmd.pcm, 'base64').length}`, ms: 12 })
      break
    case 'design':
      if (cmd.prompt.includes('BAD')) send({ event: 'error', id: cmd.id, code: 'bad_prompt', message: 'rejected' })
      else send({ event: 'designed', id: cmd.id, persona_id: cmd.persona_id, path: `/fake/${cmd.persona_id}.wav`, cached: false })
      break
    case 'install':
      for (const name of cmd.names) send({ event: 'install.progress', id: cmd.id, name, fraction: 1 })
      send({ event: 'install.done', id: cmd.id, models: { 'kokoro-82m': 'installed' } })
      break
  }
})
