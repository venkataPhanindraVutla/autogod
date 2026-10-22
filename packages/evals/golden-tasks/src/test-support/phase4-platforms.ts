/**
 * Shared by the phase-4 tests (T-406): where the golden tasks, their plans and the traceability table live,
 * and the Windows adapter coverage table. Node built-ins only.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { loadGoldenTasks } from '../load.js'
import { loadPlans, resolvePlan, substitute, type PlanFile, type ResolvedPlan } from '../plans.js'
import type { GoldenTask, Platform } from '../schema.js'

export const FIXTURES = path.join(import.meta.dirname, '../../fixtures')
export const PLANS_DIR = path.join(FIXTURES, 'phase-4/plans')
export const TOOLS = path.join(import.meta.dirname, '../../../../tools')
export const TRACEABILITY = path.join(import.meta.dirname, '../../../../../docs/traceability.md')

/** Every golden task of phases 1 to 3, composites included. */
export const GOLDEN_PHASES = ['phase-1', 'phase-2', 'phase-3', 'phase-3-composites'] as const

export function allGoldenTasks(): GoldenTask[] {
  return GOLDEN_PHASES.flatMap((phase) => [...loadGoldenTasks(path.join(FIXTURES, phase, 'tasks'))])
}

export function allPlans(): Map<string, PlanFile> {
  return new Map(loadPlans(PLANS_DIR).map((plan) => [plan.task, plan]))
}

/** Values a Windows plan resolves with when it is only checked, never run. */
export function windowsVars(task: string): Record<string, string> {
  return {
    work: `C:\\omnis-work\\${task}`,
    bin: 'C:\\omnis-bin',
    port: '8080',
    pid: '4242',
    remote: 'https://example.test/repo.git',
  }
}

export interface ResolvedWindowsNode {
  task: GoldenTask
  nodeId: string
  capability: string
  args: Record<string, unknown>
}

/** The arguments of every node of every grade-A Windows task, with the Windows placeholders filled in. */
export function windowsGradeANodes(): ResolvedWindowsNode[] {
  const plans = allPlans()
  const out: ResolvedWindowsNode[] = []
  for (const task of allGoldenTasks().filter((item) => item.grade_by_platform.win32 === 'A')) {
    const file = plans.get(task.id)
    const plan: ResolvedPlan | undefined = file ? resolvePlan(file, task, 'win32') : undefined
    if (!plan) continue
    for (const node of task.graph.nodes) {
      const resolved = plan.nodes.get(node.id)
      if (!resolved) continue
      out.push({ task, nodeId: node.id, capability: node.capability.id, args: substitute(resolved.args, windowsVars(task.id)) })
    }
  }
  return out
}

/** `UC-SYS-001` to the grade letter of the first traceability row that names it, or undefined when the row has none. */
export function traceabilityGrades(): Map<string, string> {
  const grades = new Map<string, string>()
  for (const line of readFileSync(TRACEABILITY, 'utf8').split('\n')) {
    const cells = line.split('|').map((cell) => cell.trim())
    const uc = cells[1]
    if (!uc || !/^UC-[A-Z]{3}-\d{3}$/.test(uc)) continue
    const letter = /^[A-D]/.exec(cells[5] ?? '')?.[0]
    if (letter) grades.set(uc.toLowerCase(), letter)
  }
  return grades
}

export interface AdapterEvidence {
  /** Test files under `packages/` that drive the Windows branch through an injected `win32` platform. */
  tests: string[]
  /** Why the list is empty, or what the tests cover. */
  note: string
}

const SAME = 'no Windows-specific code: the same tool code runs on every OS, with paths and the PTY through the platform layer'
const NATIVE = 'native-os server gating and per-OS semantics through an injected win32 platform; the Windows helper methods are tested in omnis-helper-windows (cargo test)'

/**
 * Which tests show the Windows branch of a capability. A capability that needs no Windows branch says so. A
 * grade-A Windows node whose capability is missing here fails `phase4-windows.test.ts`, so a new capability must
 * make this decision.
 */
export const WINDOWS_ADAPTERS: Record<string, AdapterEvidence> = {
  'dev.ide.open': { tests: [], note: SAME },
  'dev.search.replace': { tests: [], note: SAME },
  'dev.code.refactor': { tests: [], note: SAME },
  'dev.env.set': { tests: ['dev-infra/env/src/sys-windows.test.ts'], note: 'registry target: HKCU\\Environment through the helper, with backup and undo' },
  'dev.pkg.install': { tests: [], note: SAME },
  'dev.sys.install': { tests: ['dev-infra/env/src/sys-windows.test.ts'], note: 'winget, tier 2 for user scope and tier 3 for machine scope' },
  'dev.git.clone': { tests: [], note: SAME },
  'dev.git.commit': { tests: [], note: SAME },
  'dev.git.push': { tests: [], note: SAME },
  'dev.git.resolve': { tests: [], note: SAME },
  'dev.test.run': { tests: [], note: SAME },
  'dev.port.lookup': { tests: ['dev-infra/test/src/ports-windows.test.ts'], note: 'proc.listeners, owned flag and the Windows protected list' },
  'dev.port.kill': { tests: ['dev-infra/test/src/ports-windows.test.ts'], note: 'proc.kill_tree, refuses pids 0 to 4 and protected names' },
  'dev.http.request': { tests: [], note: SAME },
  'dev.docker.build': { tests: [], note: SAME },
  'dev.docker.run': { tests: [], note: SAME },
  'dev.compose.plan': { tests: [], note: SAME },
  'dev.compose.up': { tests: [], note: SAME },
  'dev.cloud.read': { tests: [], note: SAME },
  'files.crud.run': { tests: [], note: SAME },
  'files.crud.rename_batch': { tests: [], note: SAME },
  'files.archive.run': { tests: [], note: SAME },
  'files.convert.doc': { tests: ['docs/xlsx/src/soffice.test.ts'], note: 'LibreOffice discovery under %ProgramFiles% and the UserInstallation URI' },
  'files.convert.image': { tests: [], note: SAME },
  'files.convert.av': { tests: [], note: SAME },
  'files.storage.size_scan': { tests: [], note: SAME },
  'files.storage.cache_cleanup': { tests: [], note: SAME },
  'files.storage.dedupe': { tests: [], note: SAME },
  'media.image.edit': { tests: ['files-media/media/src/windows.test.ts'], note: 'sharp on every OS; capture and player adapters in the same file' },
  'native.display.set_mode': { tests: ['native-os/server/src/platform-wiring.test.ts'], note: NATIVE },
  'native.audio.set_volume': { tests: ['native-os/server/src/platform-wiring.test.ts'], note: NATIVE },
  'native.audio.app_volume': { tests: ['native-os/server/src/platform-wiring.test.ts'], note: NATIVE },
  'native.audio.set_input_gain': { tests: ['native-os/server/src/platform-wiring.test.ts'], note: NATIVE },
  'native.net.wifi': { tests: ['native-os/server/src/platform-wiring.test.ts'], note: NATIVE },
  'native.net.airplane': { tests: ['native-os/server/src/platform-wiring.test.ts'], note: NATIVE },
  'native.power.transition': { tests: ['native-os/server/src/platform-wiring.test.ts'], note: NATIVE },
  'native.power.battery': { tests: ['native-os/server/src/platform-wiring.test.ts'], note: NATIVE },
  'util.timer.run': { tests: [], note: SAME },
  'util.clipboard.run': { tests: ['native-os/server/src/platform-wiring.test.ts'], note: NATIVE },
}

export type { Platform }
