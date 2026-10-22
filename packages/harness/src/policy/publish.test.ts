import { describe, expect, it } from 'vitest'
import { triggerMatches } from './match.js'

const context = { roots: [], orgDomains: [] }
const fires = (args: Record<string, unknown>) => triggerMatches('publish_or_post', args, context)

describe('publish_or_post trigger (ADR-0008)', () => {
  it.each([
    ['Publish', true],
    ['  PUBLISH   now ', true],
    ['Post', true],
    ['Post comment', true],
    ['Go live', true],
    ['Go   Live', true],
    ['Make public', true],
    ['Share publicly', true],
    ['Submit for review', true],
    ['Tweet', true],
    ['Send to all', true],
    ['Save draft', false],
    ['Save', false],
    ['Preview', false],
    ['Schedule', false],
    ['Postpone', false],
    ['Unpublish', false],
    ['Next', false],
  ])('action_label %s -> %s', (action_label, expected) => {
    expect(fires({ action_label })).toBe(expected)
  })

  it('action_purpose publish raises even with a clean label; other purposes do not', () => {
    expect(fires({ action_label: 'Next', action_purpose: 'publish' })).toBe(true)
    expect(fires({ action_purpose: ' Publish ' })).toBe(true)
    expect(fires({ action_label: 'Next', action_purpose: 'draft' })).toBe(false)
  })

  it('ignores unrelated argument names and non-string values', () => {
    expect(fires({ text: 'publish', page_url: 42 })).toBe(false)
    expect(fires({})).toBe(false)
  })
})
