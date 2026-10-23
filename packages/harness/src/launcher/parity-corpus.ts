/**
 * T-025 parity corpus (ADR-0011 §3): plain data. For each case the harness tier (policy pass over the declared
 * escalations and selectors) must be at least the tier the tool's own dry run reports. Every case runs with the
 * roots ['/granted'], on the grant and on the policy context alike. Paths need not exist: a dry run computes its
 * tier from the arguments before it touches anything, and a case whose dry run reports no tier is counted, not
 * judged.
 */
export const parityRoots = ['/granted'] as const

export interface ParityCase {
  capability_id: string
  args: Record<string, unknown>
  note: string
}

const repo = '/granted/project'

const gitCases: readonly ParityCase[] = [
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

const project = '/granted/project'

const otherCases: readonly ParityCase[] = [
  { capability_id: 'dev.shell.run', args: { command: 'ls', cwd: project, timeout_ms: 1000 }, note: 'base' },
  { capability_id: 'dev.shell.run', args: { command: 'ls', cwd: '/elsewhere', timeout_ms: 1000 }, note: 'cwd outside the roots' },
  { capability_id: 'dev.shell.run', args: { command: 'rm -rf ..', cwd: project, timeout_ms: 1000 }, note: 'a path that leaves the root' },
  { capability_id: 'dev.shell.run', args: { command: 'git push --force origin main', cwd: project, timeout_ms: 1000 }, note: 'force push' },
  { capability_id: 'dev.shell.run', args: { command: 'git push origin +main', cwd: project, timeout_ms: 1000 }, note: 'force push by refspec' },
  { capability_id: 'dev.shell.run', args: { command: 'docker volume prune', cwd: project, timeout_ms: 1000 }, note: 'prune without -f' },
  { capability_id: 'dev.shell.run', args: { command: 'aws s3 ls --profile prod', cwd: project, timeout_ms: 1000 }, note: 'prod profile' },
  { capability_id: 'dev.shell.run', args: { command: 'curl https://example.com', cwd: project, timeout_ms: 1000, network: true }, note: 'network' },
  { capability_id: 'dev.env.set', args: { action: 'set', profile: '/granted/home/.zshrc', key: 'FOO', value: '1' }, note: 'base' },
  { capability_id: 'dev.env.set', args: { action: 'set', profile: '/elsewhere/.zshrc', key: 'FOO', value: '1' }, note: 'profile outside the roots' },
  { capability_id: 'dev.sys.install', args: { action: 'install', manager: 'homebrew', packages: ['jq'], cwd: project, timeout_ms: 1000 }, note: 'base' },
  { capability_id: 'dev.sys.install', args: { action: 'install', manager: 'apt', packages: ['jq'], cwd: project, timeout_ms: 1000 }, note: 'apt' },
  { capability_id: 'dev.sys.install', args: { action: 'install', manager: 'script', script_url: 'https://example.com/i.sh', cwd: project, timeout_ms: 1000 }, note: 'piped script' },
  { capability_id: 'dev.sys.install', args: { action: 'install', manager: 'winget', packages: ['jq'], scope: 'machine', cwd: project, timeout_ms: 1000 }, note: 'machine scope' },
  { capability_id: 'dev.docker.build', args: { context: project, cwd: project }, note: 'base' },
  { capability_id: 'dev.docker.build', args: { context: '/elsewhere/app', cwd: project }, note: 'context outside the roots' },
  { capability_id: 'dev.docker.prune', args: { target: 'volume', cwd: project }, note: 'prune' },
  { capability_id: 'dev.cloud.read', args: { provider: 'aws', service: 's3', operation: 'ls', config_dir: '/granted/cloud' }, note: 'base' },
  { capability_id: 'dev.cloud.read', args: { provider: 'aws', profile: 'prod', service: 's3', operation: 'ls', config_dir: '/granted/cloud' }, note: 'prod profile' },
  { capability_id: 'files.crud.run', args: { action: 'trash', path: '/granted/project/a.txt' }, note: 'base' },
  { capability_id: 'files.crud.run', args: { action: 'trash', path: '/elsewhere/a.txt' }, note: 'path outside the roots' },
  { capability_id: 'docs.pdf.organize', args: { action: 'delete', path: '/granted/a.pdf', pages: '1', output: '/elsewhere/o.pdf' }, note: 'output outside the roots' },
]

export const parityCorpus: readonly ParityCase[] = [...gitCases, ...otherCases]
