import type { Grant } from '@omnis/shared'
import { shellCapability, type ShellArgs } from './capability.js'
import { computeCommand } from './decide.js'
import type { SandboxPlan } from './sandbox.js'

/**
 * The shell call of a tool that builds a fixed command itself (docker, cloud, the test runner, the codex worktree
 * check). That tool has already applied the harness grant in its own gate (T-025); this hands the shell the same
 * answer for the command it built:
 * - `base`: only the shell's own tier, so any raise is refused;
 * - `computed`: exactly what this command computes, because the tool's gate approved its tier and triggers.
 * It exists only inside one tool call; nothing from a plan reaches it. A hard deny gets no grant.
 */
export function toolGrant(args: ShellArgs, roots: readonly string[], approve: 'base' | 'computed'): Grant | undefined {
  const computed = computeCommand(shellCapability, args, { roots, orgDomains: [] })
  if (computed.action === 'deny') return undefined
  const tier = approve === 'computed' ? computed.tier : shellCapability.tier
  return {
    tier,
    triggers: approve === 'computed' ? [...computed.escalations] : [],
    method: tier >= 3 ? 'click' : 'auto',
    roots: [...roots],
    org_domains: [],
    task_id: 'tool-internal',
    node_id: 'tool-internal',
  }
}

/**
 * ADR-0012 for the same callers: on macOS their command runs under the dev.shell.run profile, writing only
 * under `writable` and the temp folders, with `open` and Apple Events off. Only a cloud CLI, which exists to
 * call its API, gets the network; the rest keep loopback and Unix sockets (docker.sock, a local test server).
 */
export function toolSandbox(writable: readonly string[], network = false): SandboxPlan {
  return { network, writable: [...writable] }
}
