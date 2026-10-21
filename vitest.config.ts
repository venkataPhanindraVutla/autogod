import { availableParallelism } from 'node:os'
import { defineConfig } from 'vitest/config'

// Half the cores, at least 2. Many tests spawn real child processes (node, git, MCP servers) and
// run ESLint; with one fork per core the children starve the forks' own RPC channel to the main
// process ("Timeout calling onTaskUpdate") and make timing-sensitive tests flaky.
const maxForks = Math.max(2, Math.floor(availableParallelism() / 2))

export default defineConfig({
  test: {
    environment: 'node',
    include: ['eslint/**/*.test.ts', 'packages/**/*.test.ts', 'apps/**/*.test.ts'],
    // Explicit 'forks' (already the default): child_process and process-level APIs need real processes.
    pool: 'forks',
    poolOptions: {
      forks: { minForks: 1, maxForks },
    },
  },
})
