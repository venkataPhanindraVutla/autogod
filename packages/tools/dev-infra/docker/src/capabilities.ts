import { defineCapability, type DefinedCapability, type TierEscalation } from '@omnis/capability-spec'
import type { z } from 'zod'
import {
  ComposeDownArgsSchema,
  ComposePlanArgsSchema,
  ComposeUpArgsSchema,
  DockerBuildArgsSchema,
  DockerExecArgsSchema,
  DockerLogsArgsSchema,
  DockerPruneArgsSchema,
  DockerRmArgsSchema,
  DockerRunArgsSchema,
  DockerStopArgsSchema,
} from './schema.js'

/** The arguments these tools check against the roots, declared so the plan preview raises what the tool raises (ADR-0011). */
const PATH_KEYS = ['context', 'dockerfile', 'cwd', 'file']
const PATH_OUTSIDE: readonly TierEscalation[] = [{ trigger: 'path_outside_root', raise_to: 3, when: { path_keys: PATH_KEYS } }]
const PRUNE_OR_PATH: readonly TierEscalation[] = [
  { trigger: 'docker_prune', raise_to: 3 },
  { trigger: 'path_outside_root', raise_to: 3, when: { path_keys: PATH_KEYS } },
]
const PRUNE: readonly TierEscalation[] = [{ trigger: 'docker_prune', raise_to: 3 }]

function cap<TArgs extends z.ZodType>(
  id: string,
  tier: 0 | 1 | 2 | 3,
  args: TArgs,
  tierEscalation: readonly TierEscalation[],
): DefinedCapability<TArgs> {
  return defineCapability({
    id,
    tier,
    rungs: ['T0'],
    args,
    dry_run: true,
    idempotency_key: id,
    tier_escalation: tierEscalation,
  })
}

export const dockerBuildCapability = cap('dev.docker.build', 1, DockerBuildArgsSchema, PATH_OUTSIDE)
export const dockerRunCapability = cap('dev.docker.run', 1, DockerRunArgsSchema, [])
export const dockerStopCapability = cap('dev.docker.stop', 1, DockerStopArgsSchema, [])
export const dockerRmCapability = cap('dev.docker.rm', 2, DockerRmArgsSchema, PRUNE)
export const dockerLogsCapability = cap('dev.docker.logs', 0, DockerLogsArgsSchema, [])
export const dockerExecCapability = cap('dev.docker.exec', 2, DockerExecArgsSchema, [])
/** Volume and system prune share tier 3. A tier-3 capability cannot list a further raise. */
export const dockerPruneCapability = cap('dev.docker.prune', 3, DockerPruneArgsSchema, [])
export const composePlanCapability = cap('dev.compose.plan', 0, ComposePlanArgsSchema, PATH_OUTSIDE)
export const composeUpCapability = cap('dev.compose.up', 1, ComposeUpArgsSchema, PATH_OUTSIDE)
export const composeDownCapability = cap('dev.compose.down', 1, ComposeDownArgsSchema, PRUNE_OR_PATH)

export const dockerCapabilities = [
  dockerBuildCapability,
  dockerRunCapability,
  dockerStopCapability,
  dockerRmCapability,
  dockerLogsCapability,
  dockerExecCapability,
  dockerPruneCapability,
  composePlanCapability,
  composeUpCapability,
  composeDownCapability,
] as const
