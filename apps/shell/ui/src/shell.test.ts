import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { shellFixture, type ShellFixture } from './fixtures/shell'
import { Shell } from './panels/Shell'

function render(fixture: ShellFixture, theme: 'light' | 'dark') {
  return renderToStaticMarkup(createElement(Shell, { fixture, theme }))
}

function sourceFiles(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) found.push(...sourceFiles(full))
    else if (/\.(ts|tsx)$/.test(entry.name)) found.push(full)
  }
  return found
}

describe('T-014 shell UI skeleton', () => {
  it('All panels render from fixtures', () => {
    const html = render(shellFixture, 'light')
    expect(html).toContain('data-panel="tray"')
    expect(html).toContain('Omnis')
    expect(html).toContain('idle')
    expect(html).toContain('data-panel="command"')
    expect(html).toContain('Ask Omnis')
    expect(html).toContain('data-slot="input"')
    expect(html).toContain('data-panel="timeline"')
    expect(html).toContain('Read brightness')
    expect(html).toContain('Wait for confirmation')
    expect(html).toContain('data-panel="confirm"')
    expect(html).toContain('Empty Trash')
    expect(html).toContain('~/Downloads/old')
    expect(html).toContain('~/Library/Caches/demo')
    expect(html).toContain('data-slot="sheet-content"')
    expect(html).toContain('data-panel="takeover"')
    expect(html).toContain('CAPTCHA on the bank site')
    expect(html).toContain('Resume')
    expect(html).toContain('data-slot="button"')
  })

  it('no harness import', () => {
    const offenders: string[] = []
    for (const file of sourceFiles(import.meta.dirname)) {
      const text = readFileSync(file, 'utf8')
      if (/from\s+['"][^'"]*harness/.test(text) || /import\s+['"][^'"]*harness/.test(text)) {
        offenders.push(file)
      }
    }
    expect(offenders).toEqual([])
  })

  it('shadcn components', () => {
    const html = render(shellFixture, 'light')
    expect(html).toContain('data-slot="button"')
    expect(html).toContain('data-slot="input"')
    expect(html).toContain('data-slot="scroll-area"')
    expect(html).toContain('data-slot="sheet-content"')
  })

  it('light and dark themes', () => {
    expect(render(shellFixture, 'light')).toContain('data-theme="light"')
    expect(render(shellFixture, 'dark')).toContain('data-theme="dark"')
    expect(render(shellFixture, 'dark')).toContain('class="dark"')
    expect(render(shellFixture, 'light')).not.toContain('data-theme="dark"')
  })

  it('shows an empty confirm target list instead of hiding it', () => {
    const html = render(
      {
        ...shellFixture,
        confirm: { title: 'Empty Trash', tier: 3, targets: [] },
      },
      'light',
    )
    expect(html).toContain('No targets in this confirmation')
    expect(html).toContain('Empty Trash')
  })
})
