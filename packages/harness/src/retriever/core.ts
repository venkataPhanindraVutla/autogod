/**
 * ARCHITECTURE §4.2 names these three as always-on. They are not capabilities:
 * the ids are not `domain.verb`, and this module does not invent a tier for
 * them. They take slots inside the per-turn cap so the list the planner sees
 * stays at most 15. `search_tools` is the fallback meta-tool and is not one
 * of those 15 (task goal: "plus search_tools").
 */
export const MAX_TOOLS_PER_TURN = 15

export const CORE_TOOL_IDS = ['ask_user', 'observe', 'finish'] as const
export type CoreToolId = (typeof CORE_TOOL_IDS)[number]

export const SEMANTIC_SLOTS = MAX_TOOLS_PER_TURN - CORE_TOOL_IDS.length

export interface CoreTool {
  id: CoreToolId
  description: string
}

export const CORE_TOOLS: readonly CoreTool[] = [
  {
    id: 'ask_user',
    description: 'Ask the user one clarifying question when the request is ambiguous.',
  },
  {
    id: 'observe',
    description: 'Read back the current state after an action so a postcondition can be checked.',
  },
  {
    id: 'finish',
    description: 'End the turn and report the outcome, including any undo handles.',
  },
]

export interface SearchToolsMeta {
  name: 'search_tools'
  description: string
}

export const SEARCH_TOOLS: SearchToolsMeta = {
  name: 'search_tools',
  description: 'Search the capability catalog when the surfaced tools do not cover the request.',
}
