import type { NeedsHuman } from '../../../../capability-spec/src/contract.js'
import type { PageSnapshot } from './driver.js'

const CAPTCHA = /captcha|recaptcha|hcaptcha|turnstile|not a robot|verify (that )?you are (a )?human|human verification/i
const HARDWARE = /security key|hardware key|yubikey|passkey|touch your (key|device)|insert your (key|device)/i
const OTP_NAME = /one[- ]time (code|password)|verification code|authenticator|2fa|two[- ]factor|6[- ]digit code|security code|\botp\b/i

/**
 * Heuristics over roles, accessible names and autocomplete tokens. OTP and
 * CAPTCHA are never automated; the node pauses for the user. A plain login
 * form is reported only when no stored credential can fill it.
 */
export function detectWall(page: PageSnapshot, credentialsAvailable: boolean): NeedsHuman | null {
  const names = page.elements.map((e) => e.name).concat(page.text, page.title)
  if (page.elements.some((e) => e.autocomplete?.split(/\s+/).includes('one-time-code')) || page.elements.some((e) => e.role === 'textbox' && OTP_NAME.test(e.name))) {
    return { reason: 'otp', detail: 'the page asks for a one-time code' }
  }
  if (names.some((n) => CAPTCHA.test(n))) return { reason: 'captcha', detail: 'the page shows a CAPTCHA challenge' }
  if (names.some((n) => HARDWARE.test(n))) return { reason: 'hardware_key', detail: 'the page asks for a security key' }
  const password = page.elements.some(
    (e) => e.role === 'textbox' && (/(^|\s)(current-password|new-password)(\s|$)/.test(e.autocomplete ?? '') || /password/i.test(e.name)),
  )
  if (password && !credentialsAvailable) return { reason: 'login', detail: 'the page needs a login and no stored credential was named' }
  return null
}
