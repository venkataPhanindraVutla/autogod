import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * T-504: WCAG AA contrast of the colour tokens in index.css, light and dark. jsdom has no layout, so axe cannot
 * measure contrast; this computes it from the tokens the components use. Also: reduced motion, and that voice
 * can never reach the settings.
 */
const src = path.resolve(import.meta.dirname, '..')
const css = readFileSync(path.join(src, 'index.css'), 'utf8')

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`)
  const body = css.slice(start, css.indexOf('}', start))
  return Object.fromEntries([...body.matchAll(/--([a-z-]+):\s*([^;]+);/g)].map((m) => [m[1] as string, (m[2] as string).trim()]))
}

type Rgb = [number, number, number]

/** oklch(L C H) to linear sRGB (Ottosson's matrices), clamped. Achromatic and chromatic tokens both work. */
function linear(value: string): Rgb {
  const m = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(value)
  if (!m) throw new Error(`not an opaque oklch colour: ${value}`)
  const [L, C, h] = [Number(m[1]), Number(m[2]), (Number(m[3]) * Math.PI) / 180]
  const a = C * Math.cos(h)
  const b = C * Math.sin(h)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  const clamp = (x: number) => Math.min(1, Math.max(0, x))
  return [clamp(4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s), clamp(-1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s), clamp(-0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s)]
}
const luminance = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b
function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(linear(a)), luminance(linear(b))].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

const light = { ...block(':root') }
const dark = { ...light, ...block('.dark') }

/** [text, background, where it is used] */
const TEXT: Array<[string, string, string]> = [
  ['foreground', 'background', 'body text'],
  ['card-foreground', 'card', 'panel text'],
  ['muted-foreground', 'background', 'secondary text on the page'],
  ['muted-foreground', 'card', 'secondary text in a panel'],
  ['muted-foreground', 'muted', 'secondary text in a list row'],
  ['foreground', 'muted', 'text on a hovered control'],
  ['primary-foreground', 'primary', 'default button, selected section'],
  ['destructive-foreground', 'destructive', 'Confirm button'],
  ['destructive', 'background', 'error text on the page'],
  ['destructive', 'card', 'error text in a panel'],
  ['destructive', 'muted', 'error text in a list row'],
]
/** Controls and focus indicators need 3:1 (WCAG 1.4.11). */
const CONTROLS: Array<[string, string, string]> = [
  ['control', 'card', 'edge of an input or outline button in a panel'],
  ['control', 'background', 'edge of a select on the page'],
  ['primary', 'card', 'focus ring on a panel'],
  ['primary', 'background', 'focus ring on the page'],
]

describe('T-504 WCAG AA contrast of the tokens', () => {
  for (const [name, tokens] of [['light', light], ['dark', dark]] as const) {
    it(`${name}: text is at least 4.5:1`, () => {
      const failures = TEXT.map(([fg, bg, where]) => ({ where, fg, bg, ratio: ratio(tokens[fg] as string, tokens[bg] as string) })).filter((r) => r.ratio < 4.5)
      expect(failures).toEqual([])
    })
    it(`${name}: control edges and focus rings are at least 3:1`, () => {
      const failures = CONTROLS.map(([fg, bg, where]) => ({ where, fg, bg, ratio: ratio(tokens[fg] as string, tokens[bg] as string) })).filter((r) => r.ratio < 3)
      expect(failures).toEqual([])
    })
  }

  it('the ratio helper is right (black on white is 21:1, mid grey 4.5-ish)', () => {
    expect(ratio('oklch(0 0 0)', 'oklch(1 0 0)')).toBeCloseTo(21, 0)
    expect(ratio('oklch(0.5 0 0)', 'oklch(1 0 0)')).toBeGreaterThan(4)
  })
})

describe('T-504 motion', () => {
  it('prefers-reduced-motion switches animation and transitions off for everything', () => {
    const rule = /@media \(prefers-reduced-motion: reduce\)\s*{([^]*?)\n}/.exec(css)?.[1] ?? ''
    expect(rule).toContain('animation-duration: 0.01ms !important')
    expect(rule).toContain('transition-duration: 0.01ms !important')
    expect(rule).toContain('animation-iteration-count: 1 !important')
  })

  it('the one animation (the orb pulse) also opts out with motion-reduce', () => {
    const orb = readFileSync(path.join(src, 'voice/VoiceOrb.tsx'), 'utf8')
    expect(orb).toContain('motion-reduce:animate-none')
  })
})

describe('T-504 settings stay out of reach of voice', () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name)
      return entry.isDirectory() ? walk(full) : /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : []
    })
  const rel = (file: string) => path.relative(src, file).split(path.sep).join('/')

  it('the voice clients never touch the host settings or the settings daemon methods', () => {
    const clients = ['voice/client.ts', 'voice/localClient.ts', 'voice/helperLink.ts', 'voice/VoiceOrb.tsx']
    for (const file of clients) {
      const text = readFileSync(path.join(src, file), 'utf8')
      expect(text, file).not.toMatch(/patchSettings|settings_patch|settings\.set_api_key|settings\.diagnostics/)
    }
  })

  it('only the settings controller and the panels written for clicks call patchSettings', () => {
    const callers = walk(src)
      .filter((file) => /patchSettings|settings_patch/.test(readFileSync(file, 'utf8')))
      .map(rel)
      .sort()
    // host/VoiceHost.tsx only names the type it hands the controller; the calls are in the controllers and the click-driven flows.
    expect(callers).toEqual(['host/VoiceHost.tsx', 'onboarding/fakeHost.ts', 'onboarding/flow.ts', 'onboarding/hostApi.ts', 'onboarding/permissions.ts', 'onboarding/tauriHost.ts', 'testing/fakeVoiceHost.ts', 'testing/rig.ts', 'voice/localSettings.ts'])
  })

  it('no approval or settings call carries the method voice', () => {
    for (const file of walk(src)) expect(readFileSync(file, 'utf8'), rel(file)).not.toMatch(/method:\s*['"]voice['"]/)
  })
})
