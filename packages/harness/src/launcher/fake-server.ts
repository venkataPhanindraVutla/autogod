/**
 * Test double for a tool server: a plain Node script that speaks the MCP
 * stdio framing. Behaviour comes from FAKE_* variables in the manifest `env`.
 * It touches nothing but its own log file.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const SCRIPT = String.raw`
import fs from 'node:fs'
import readline from 'node:readline'
const caps = JSON.parse(process.env.FAKE_CAPS ?? '[]')
const logFile = process.env.FAKE_LOG
let previousStarts = 0
if (logFile) {
  try { previousStarts = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).length } catch {}
  fs.appendFileSync(logFile, JSON.stringify({
    pid: process.pid, at: Date.now(), server: process.env.OMNIS_SERVER_ID,
    lock: process.env.OMNIS_INPUT_LOCK_PATH, heartbeat: process.env.OMNIS_HEARTBEAT_PATH,
    enforce: process.env.OMNIS_ENFORCE_OWNER_ONLY_DIR, roots: process.env.OMNIS_GRANTED_ROOTS,
    secretVisible: process.env.OMNIS_TEST_SECRET !== undefined,
  }) + '\n')
}
const crash = process.env.FAKE_CRASH ?? 'never'
const shouldCrash = crash === 'always' || (crash.startsWith('first:') && previousStarts < Number(crash.slice(6)))
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const meta = (id) => process.env.FAKE_NO_META ? undefined : { 'omnis/capability': {
  id, tier: 0, rungs: ['T0'], dry_run: false, idempotency_key: id + ':fake', tier_escalation: [] } }
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '0' } } })
  } else if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools: caps.map((id) => ({
      name: id, description: 'Fake capability ' + id, inputSchema: { type: 'object' }, _meta: meta(id) })) } })
    if (shouldCrash) setTimeout(() => process.exit(1), Number(process.env.FAKE_CRASH_DELAY_MS ?? 30))
  } else if (message.method === 'tools/call') {
    const result = { ok: true, dry_run: false, before: null, after: { echoed: message.params.name }, undo_handle: null, undo_unavailable_reason: 'fake read' }
    const answer = () => send({ jsonrpc: '2.0', id: message.id, result: { content: [], structuredContent: result, isError: false } })
    const delay = Number(process.env.FAKE_CALL_DELAY_MS ?? 0)
    if (delay > 0) setTimeout(answer, delay)
    else answer()
  } else if (message.method === 'notifications/cancelled' && process.env.FAKE_CANCEL_LOG) {
    fs.appendFileSync(process.env.FAKE_CANCEL_LOG, JSON.stringify(message.params) + '\n')
  }
})
process.stdin.on('end', () => process.exit(0))
`

const WATCHDOG = String.raw`
import fs from 'node:fs'
// Write then rename: a reader that sees the file never sees half of it.
const target = process.env.FAKE_WATCHDOG_ARGS
fs.writeFileSync(target + '.tmp', JSON.stringify(process.argv.slice(2)))
fs.renameSync(target + '.tmp', target)
setInterval(() => {}, 1000)
`

export function writeFakeScripts(): { dir: string; server: string; watchdog: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-launcher-'))
  const server = path.join(dir, 'fake-server.mjs')
  const watchdog = path.join(dir, 'fake-watchdog.mjs')
  writeFileSync(server, SCRIPT)
  writeFileSync(watchdog, WATCHDOG)
  return { dir, server, watchdog }
}
