/**
 * ADR-0011 parity corpus for dev.git.*: plain data, no imports. Every selector case and the base case.
 * Use with roots ['/granted'] on the grant (and on the harness policy context).
 *
 * Dry-run a tool with `createGitTools({ runner: parityRunner })`: the runner fails every command with
 * exit 1, so a dry run stops early, but its result still carries `required_tier` (the tier is computed
 * before any command runs).
 */
export const parityRoots = ['/granted'] as const

export const parityRunner = {
  async run() {
    return { exitCode: 1, stdout: '' }
  },
}

export interface ParityCase {
  capability_id: string
  args: Record<string, unknown>
  note: string
}

const repo = '/granted/project'

export const parityCorpus: readonly ParityCase[] = [
  { capability_id: 'dev.git.clone', args: { action: 'init', path: '/granted/project/new' }, note: 'base' },
  { capability_id: 'dev.git.clone', args: { action: 'init', path: '/elsewhere/new' }, note: 'path outside the roots' },
  { capability_id: 'dev.git.commit', args: { action: 'status', repo }, note: 'base' },
  { capability_id: 'dev.git.commit', args: { action: 'status', repo: '/elsewhere/project' }, note: 'repo outside the roots' },
  { capability_id: 'dev.git.push', args: { action: 'push', repo, remote: 'origin', branch: 'main' }, note: 'base' },
  { capability_id: 'dev.git.push', args: { action: 'push', repo, remote: 'origin', branch: 'main', force: true }, note: 'force push' },
  { capability_id: 'dev.git.push', args: { action: 'push', repo: '/elsewhere/project', remote: 'origin', branch: 'main' }, note: 'repo outside the roots' },
  { capability_id: 'dev.git.resolve', args: { repo, paths: ['app.js'], rule: 'ours', test_runner: 'node' }, note: 'base' },
  { capability_id: 'dev.git.resolve', args: { repo: '/elsewhere/project', paths: ['app.js'], rule: 'ours', test_runner: 'node' }, note: 'repo outside the roots' },
  { capability_id: 'dev.git.pr_create', args: { repo, title: 'Add export', base: 'main', head: 'feat/x' }, note: 'base' },
  { capability_id: 'dev.git.pr_create', args: { repo: '/elsewhere/project', title: 'Add export', base: 'main', head: 'feat/x' }, note: 'repo outside the roots' },
  { capability_id: 'dev.git.pr_create', args: { repo, title: 'Why? a glob to the shell', base: 'main', head: 'feat/x' }, note: 'a title the shell reads as a glob' },
  { capability_id: 'dev.git.pr_create', args: { repo, title: 'Explain git push -f', base: 'main', head: 'feat/x' }, note: 'a title that reads as a force push' },
  { capability_id: 'dev.git.pr_view', args: { repo, number: 7 }, note: 'base' },
  { capability_id: 'dev.git.pr_view', args: { repo: '/elsewhere/project', number: 7 }, note: 'repo outside the roots' },
]
