import { existsSync } from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPlaywrightDriver } from './playwright-driver.js'
import { createBrowserTools } from './tools.js'

const CANDIDATES = [
  process.env.OMNIS_CHROMIUM_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter((p): p is string => typeof p === 'string' && p.length > 0)
const executable = CANDIDATES.find((p) => existsSync(p))

const enabled = process.env.OMNIS_BROWSER_INTEGRATION === '1'
const label = !enabled
  ? 'skipped: set OMNIS_BROWSER_INTEGRATION=1 to run against a real browser'
  : (executable ?? 'skipped: no Chromium executable found')

// Opt-in: it launches a real browser, so local and CI runs stay identical by default.
describe.skipIf(!enabled || !executable)(`T-200 real Chromium (${label})`, () => {
  it('snapshots, clicks by ref and captures a screenshot from a loopback page', async () => {
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html')
      res.end('<h1>Hi</h1><button onclick="document.title=\'clicked\'">Go</button>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
    const root = await mkdtemp(path.join(tmpdir(), 'omnis-chromium-'))
    const driver = createPlaywrightDriver({ executablePath: executable!, headless: true })
    const tools = createBrowserTools({
      driver,
      roots: [root],
      profileDir: path.join(root, 'profile'),
      downloadDir: path.join(root, 'downloads'),
    })
    const live = { dryRun: false, idempotencyKey: 'i1', signal: undefined }
    try {
      expect((await tools.navigate.run({ url }, live)).ok).toBe(true)
      const snap = await tools.snapshot.run({}, live)
      const button = (snap.after as { elements: Array<{ ref: string; name: string }> }).elements[0]!
      expect(button.name).toBe('Go')
      const clicked = await tools.click.run({ ref: button.ref, page_url: url, action_label: 'Go' }, live)
      expect(clicked.error).toBeUndefined()
      const shot = path.join(root, 'p.png')
      expect((await tools.screenshot.run({ path: shot, format: 'png', full_page: true }, live)).ok).toBe(true)
      expect((await readFile(shot)).subarray(1, 4).toString()).toBe('PNG')
    } finally {
      await driver.close()
      server.close()
    }
  }, 60_000)
})
