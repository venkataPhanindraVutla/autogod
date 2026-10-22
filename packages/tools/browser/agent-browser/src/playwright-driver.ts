import path from 'node:path'
import { chromium, type BrowserContext, type Page } from 'playwright-core'
import {
  BrowserDriverError,
  type BrowserDriver,
  type DownloadResult,
  type ElementInfo,
  type PageSnapshot,
  type ScrollTarget,
  type ShotRequest,
} from './driver.js'
import { SNAPSHOT_SCRIPT, describeScript } from './page-scripts.js'

export interface PlaywrightOptions {
  /** A Chromium executable. Browsers are never downloaded by this package. */
  executablePath: string
  headless?: boolean
  timeoutMs?: number
}

const REF = /^e[0-9]+$/

function selector(ref: string): string {
  if (!REF.test(ref)) throw new BrowserDriverError('not_found', 'ref is not well formed')
  return `[data-omnis-ref="${ref}"]`
}

function wrap(error: unknown): never {
  if (error instanceof BrowserDriverError) throw error
  const name = error instanceof Error ? error.name : ''
  if (name === 'TimeoutError') throw new BrowserDriverError('timeout', 'the browser did not respond in time')
  throw new BrowserDriverError('failed', 'the browser action failed')
}

/** Thin: every method maps to one or two Playwright calls. */
export function createPlaywrightDriver(options: PlaywrightOptions): BrowserDriver {
  let context: BrowserContext | undefined
  let page: Page | undefined
  const timeout = options.timeoutMs ?? 15_000

  function live(): Page {
    if (!page) throw new BrowserDriverError('failed', 'the browser is not open')
    return page
  }

  async function locator(ref: string) {
    const target = live().locator(selector(ref)).first()
    if ((await target.count()) === 0) throw new BrowserDriverError('not_found', 'ref is not on the page')
    return target
  }

  return {
    async open(profileDir) {
      if (context) return
      if (options.executablePath === '') {
        throw new BrowserDriverError('unsupported', 'no Chromium was found: set OMNIS_CHROMIUM_PATH, or install Microsoft Edge or Google Chrome on Windows')
      }
      try {
        context = await chromium.launchPersistentContext(profileDir, {
          executablePath: options.executablePath,
          headless: options.headless ?? true,
          acceptDownloads: true,
        })
        page = context.pages()[0] ?? (await context.newPage())
        page.setDefaultTimeout(timeout)
      } catch (error) {
        context = undefined
        wrap(error)
      }
    },
    async currentUrl() {
      return live().url()
    },
    async goto(url) {
      try {
        await live().goto(url, { waitUntil: 'domcontentloaded' })
        return { url: live().url(), title: await live().title() }
      } catch (error) {
        return wrap(error)
      }
    },
    async snapshot(): Promise<PageSnapshot> {
      try {
        const body = (await live().evaluate(SNAPSHOT_SCRIPT)) as { text: string; elements: ElementInfo[] }
        return { url: live().url(), title: await live().title(), text: body.text, elements: body.elements }
      } catch (error) {
        return wrap(error)
      }
    },
    async html() {
      try {
        return await live().content()
      } catch (error) {
        return wrap(error)
      }
    },
    async describe(ref) {
      if (!REF.test(ref)) return null
      try {
        const found = (await live().evaluate(describeScript(ref))) as ElementInfo | null
        return found
      } catch (error) {
        return wrap(error)
      }
    },
    async click(ref) {
      try {
        await (await locator(ref)).click()
      } catch (error) {
        wrap(error)
      }
    },
    async fill(ref, text) {
      try {
        await (await locator(ref)).fill(text)
      } catch (error) {
        wrap(error)
      }
    },
    async select(ref, values) {
      try {
        return await (await locator(ref)).selectOption(values)
      } catch (error) {
        return wrap(error)
      }
    },
    async hover(ref) {
      try {
        await (await locator(ref)).hover()
      } catch (error) {
        wrap(error)
      }
    },
    async scroll(target: ScrollTarget) {
      try {
        if (target.ref) await (await locator(target.ref)).scrollIntoViewIfNeeded()
        else await live().mouse.wheel(target.dx, target.dy)
      } catch (error) {
        wrap(error)
      }
    },
    async upload(ref, files) {
      try {
        const target = await locator(ref)
        const [chooser] = await Promise.all([live().waitForEvent('filechooser'), target.click()])
        await chooser.setFiles(files)
      } catch (error) {
        wrap(error)
      }
    },
    async download(ref, destDir): Promise<DownloadResult> {
      try {
        const target = await locator(ref)
        const [download] = await Promise.all([live().waitForEvent('download'), target.click()])
        // Only the basename: the server chooses the file name, not the directory.
        const suggestedName = path.basename(download.suggestedFilename()) || 'download'
        const dest = path.join(destDir, `${Date.now()}-${suggestedName}`)
        await download.saveAs(dest)
        return { path: dest, suggestedName }
      } catch (error) {
        return wrap(error)
      }
    },
    async screenshot(request: ShotRequest) {
      try {
        if (request.format === 'pdf') {
          await live().pdf({ path: request.path, printBackground: true })
        } else if (request.ref) {
          await (await locator(request.ref)).screenshot({ path: request.path })
        } else {
          await live().screenshot({ path: request.path, fullPage: request.fullPage })
        }
      } catch (error) {
        wrap(error)
      }
    },
    async close() {
      const open = context
      context = undefined
      page = undefined
      await open?.close()
    },
  }
}
