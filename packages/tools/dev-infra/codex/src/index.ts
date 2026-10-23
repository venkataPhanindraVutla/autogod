import { astGrepArgs, parseAstGrep } from './ast-grep.js'
export type { AstMatch } from './ast-grep.js'
export { astGrepArgs, parseAstGrep }

import {
  CodexExecArgsSchema,
  IdeOpenArgsSchema,
  RefactorArgsSchema,
  SearchReplaceArgsSchema,
  codexExecCapability,
  ideOpenCapability,
  refactorCapability,
  searchReplaceCapability,
} from './capabilities.js'
export type { CodexExecArgs, IdeOpenArgs, RefactorArgs, SearchReplaceArgs } from './capabilities.js'
export {
  CodexExecArgsSchema,
  IdeOpenArgsSchema,
  RefactorArgsSchema,
  SearchReplaceArgsSchema,
  codexExecCapability,
  ideOpenCapability,
  refactorCapability,
  searchReplaceCapability,
}

import { codexExec, createCodexExec, disconnectedCodex, executeCodex } from './codex-worker.js'
export type { CodexEdit, CodexWorker } from './codex-worker.js'
export { codexExec, createCodexExec, disconnectedCodex, executeCodex }

import { createIdeOpen, disconnectedIde, executeIdeOpen, ideOpen } from './ide.js'
export type { IdeLauncher } from './ide.js'
export { systemIde } from './ide-launcher.js'
export type { SpawnIde } from './ide-launcher.js'
export { createIdeOpen, disconnectedIde, executeIdeOpen, ideOpen }

import { createAstGrepEngine, createRefactor, devRefactor, executeRefactor } from './refactor.js'
export type { RenameEngine } from './refactor.js'
export { createAstGrepEngine, createRefactor, devRefactor, executeRefactor }

export { rgArgs } from './ripgrep.js'

import { createSearchReplace, executeSearchReplace, searchReplace } from './search-replace.js'
export { createSearchReplace, executeSearchReplace, searchReplace }

export { gitWorktreeRoot } from './worktree.js'

/** Integrator registry lines. There is no dev-infra registry in this lane. */
export const devInfraCodexTools = [ideOpen, searchReplace, devRefactor, codexExec] as const
