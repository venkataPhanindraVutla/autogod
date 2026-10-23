import { testGrant } from '../../../shared/src/testing/grant.js'
import { executeSearch } from './execute.js'
import type { SearchHost } from './host.js'
import type { FilesSearchArgs } from './schema.js'

type Logger = Parameters<typeof executeSearch>[3]
type Context = Parameters<typeof executeSearch>[1]

/**
 * Runs the search the way the executor would: the granted roots ride on the call's grant (ADR-0011), and
 * the arguments carry only what the plan may choose. `roots` here is the test's way to say what was granted.
 */
export function executeGranted(
  input: FilesSearchArgs & { roots: readonly string[] },
  ctx: Context,
  host: SearchHost,
  logger?: Logger,
) {
  const { roots, ...args } = input
  return executeSearch(args as FilesSearchArgs, { ...ctx, grant: testGrant({ tier: 0, method: 'auto', roots: [...roots] }) }, host, logger)
}
