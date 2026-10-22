import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { shellFixture, type ShellFixture } from './fixtures/shell'
import type { ShellActions } from './model'
import { Shell, TakeoverPanel } from './panels/Shell'

function render(fixture: ShellFixture, theme: 'light' | 'dark') {
  return renderToStaticMarkup(createElement(Shell, { view: fixture, theme }))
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

  it('harness imports are type-only and come from the ipc entry', () => {
    const offenders: string[] = []
    for (const file of sourceFiles(import.meta.dirname)) {
      if (file.endsWith('.test.ts') || file.includes('/testing/')) continue
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!/from\s+['"][^'"]*harness/.test(line) && !/import\s+['"][^'"]*harness/.test(line)) continue
        if (!/^import type .* from '@omnis\/harness\/ipc'$/.test(line.trim())) offenders.push(`${file}: ${line.trim()}`)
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
        confirm: { ...shellFixture.confirm!, items: [{ ...shellFixture.confirm!.items[0]!, targets: [] }] },
      },
      'light',
    )
    expect(html).toContain('No targets in this confirmation')
    expect(html).toContain('Empty Trash')
  })
})

describe('T-202 takeover panel', () => {
  type Tree = { props?: { onClick?: () => void; children?: unknown } } | unknown
  function buttons(node: Tree, out: Array<{ label: string; click: () => void }> = []) {
    if (Array.isArray(node)) node.forEach((n) => buttons(n, out))
    else if (node && typeof node === 'object' && 'props' in node) {
      const props = (node as { props: { onClick?: () => void; children?: unknown } }).props
      if (props.onClick) out.push({ label: String(props.children), click: props.onClick })
      buttons(props.children, out)
    }
    return out
  }

  it('renders the needs_human event with Resume and Cancel', () => {
    const html = render(
      { ...shellFixture, takeover: { ...shellFixture.takeover!, reason: 'otp', detail: 'Enter the code from your phone' } },
      'light',
    )
    expect(html).toContain('data-reason="otp"')
    expect(html).toContain('Enter the code from your phone')
    expect(html).toContain('Resume')
    expect(html).toContain('Cancel')
  })

  it('Resume and Cancel call resume_human and cancel for the waiting node', () => {
    const sent: unknown[] = []
    const actions: ShellActions = {
      submit() {},
      confirm() {},
      reject() {},
      resumeHuman: (taskId, nodeId) => sent.push({ type: 'resume', taskId, nodeId }),
      cancel: (taskId) => sent.push({ type: 'cancel', taskId }),
    }
    const panel = TakeoverPanel({ view: shellFixture.takeover!, actions })
    const found = buttons(panel)
    expect(found.map((b) => b.label)).toEqual(['Resume', 'Cancel'])
    found[0]?.click()
    found[1]?.click()
    expect(sent).toEqual([
      { type: 'resume', taskId: 'task-1', nodeId: 'login' },
      { type: 'cancel', taskId: 'task-1' },
    ])
  })
})
