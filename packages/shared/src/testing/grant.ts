import type { Grant } from '../kit/types.js'

/**
 * A grant for a test that calls a tool directly, the way the executor would after the user approved
 * the node. Defaults to the strongest honest grant a test needs: tier 3 by a click, with no trigger
 * approved. Override `tier`, `triggers`, `method` and `roots` to prove a refusal.
 */
export function testGrant(overrides: Partial<Grant> = {}): Grant {
  return {
    tier: 3,
    triggers: [],
    method: 'click',
    roots: [],
    org_domains: [],
    task_id: 'task-test',
    node_id: 'node-test',
    ...overrides,
  }
}
