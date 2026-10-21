import { BrowserDriverError, type BrowserDriver, type ElementInfo } from './driver.js'
import type { Declared } from './args.js'

function norm(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase()
}

function samePage(a: string, b: string): boolean {
  try {
    const left = new URL(a)
    const right = new URL(b)
    const trim = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p)
    return left.origin === right.origin && trim(left.pathname) === trim(right.pathname)
  } catch {
    return false
  }
}

export type ContextCheck = { ok: true; element: ElementInfo } | { ok: false }

/**
 * The policy engine tiers the declared page_url, field_purpose and
 * action_label. This check makes the declaration true: if the live page or
 * the real element says something else, nothing runs. That is how a planner
 * (or an injected page) cannot under-declare a payment step. Declaring more
 * than the element has is harmless, since it only raises the tier.
 */
export async function verifyDeclared(driver: BrowserDriver, ref: string, declared: Declared): Promise<ContextCheck> {
  const live = await driver.currentUrl()
  if (!samePage(live, declared.page_url)) return { ok: false }
  const element = await driver.describe(ref)
  if (!element) throw new BrowserDriverError('not_found', 'ref is not on the page')
  if (element.autocomplete && norm(declared.field_purpose ?? '') !== norm(element.autocomplete)) return { ok: false }
  if (element.name && norm(declared.action_label ?? '') !== norm(element.name)) return { ok: false }
  return { ok: true, element }
}
