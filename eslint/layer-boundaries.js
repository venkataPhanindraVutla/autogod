/**
 * Layer import boundaries for Project Omnis.
 *
 * Paths are resolved before the check so `ipc/../../tools/...` cannot step
 * out of an allowed directory. Specifiers that are not string literals are
 * rejected inside a policed layer: a computed import can hide a crossing.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Longest prefix first so `@omnis/harness/src/ipc` wins over `@omnis/harness`. */
const SPECIFIERS = [
  ['@omnis/harness/src/ipc', 'packages/harness/src/ipc'],
  ['@omnis/harness/ipc', 'packages/harness/src/ipc'],
  ['@omnis/harness/taint', 'packages/harness/src/taint'],
  ['@omnis/harness/policy', 'packages/harness/src/policy'],
  ['@omnis/harness/executor', 'packages/harness/src/executor'],
  ['@omnis/capability-spec', 'packages/capability-spec'],
  ['@omnis/shared', 'packages/shared'],
  ['@omnis/harness', 'packages/harness'],
  ['@omnis/tools', 'packages/tools'],
  ['@omnis/persona-catalog', 'packages/persona-catalog'],
  ['@omnis/evals', 'packages/evals'],
]

const POLICED = new Set([
  'tools',
  'harness',
  'harness-ipc',
  'capability-spec',
  'shared',
  'apps',
  'evals',
])

/** The harness public entry points evals may measure (T-232). Nothing deeper. */
const EVALS_HARNESS = /^packages\/harness\/src\/(taint|policy|executor)(\/index(\.[cm]?[jt]s)?)?$/

function toPosix(value) {
  return value.split(path.sep).join('/')
}

export function repoRelative(absPath) {
  const rel = path.relative(ROOT, absPath)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  return toPosix(rel)
}

export function classify(rel) {
  const p = rel.replace(/\\/g, '/').replace(/\/+$/, '')
  if (p === 'packages/tools' || p.startsWith('packages/tools/')) {
    return { kind: 'tools', server: p.split('/')[2] ?? '' }
  }
  if (
    p === 'packages/harness/src/ipc' ||
    p.startsWith('packages/harness/src/ipc/') ||
    p.startsWith('packages/harness/src/ipc.')
  ) {
    return { kind: 'harness-ipc' }
  }
  if (p === 'packages/harness' || p.startsWith('packages/harness/')) {
    return { kind: 'harness' }
  }
  if (p === 'packages/capability-spec' || p.startsWith('packages/capability-spec/')) {
    return { kind: 'capability-spec' }
  }
  if (p === 'packages/shared' || p.startsWith('packages/shared/')) {
    return { kind: 'shared' }
  }
  if (p === 'packages/persona-catalog' || p.startsWith('packages/persona-catalog/')) {
    return { kind: 'persona' }
  }
  if (p === 'packages/evals' || p.startsWith('packages/evals/')) {
    return { kind: 'evals' }
  }
  if (p === 'services' || p.startsWith('services/')) return { kind: 'services' }
  if (p === 'apps' || p.startsWith('apps/')) {
    return { kind: 'apps', app: p.split('/')[1] ?? '' }
  }
  return null
}

function isZod(name) {
  return name === 'zod'
}

function resolveSpecifier(specifier, fromRel) {
  if (typeof specifier !== 'string' || specifier.length === 0) {
    return { dynamic: true }
  }
  if (specifier.startsWith('node:')) return { external: true, name: specifier }
  if (specifier === 'zod' || specifier.startsWith('zod/')) return { external: true, name: 'zod' }

  if (specifier.startsWith('.')) {
    const fromAbs = path.join(ROOT, fromRel)
    const abs = path.resolve(path.dirname(fromAbs), specifier)
    const rel = repoRelative(abs)
    if (!rel) return { external: true, name: specifier }
    return { rel }
  }

  if (path.isAbsolute(specifier)) {
    const rel = repoRelative(specifier)
    if (rel) return { rel }
    return { external: true, name: specifier }
  }

  for (const [prefix, dest] of SPECIFIERS) {
    if (specifier === prefix || specifier.startsWith(`${prefix}/`)) {
      const rest = specifier.slice(prefix.length).replace(/^\//, '')
      return { rel: rest ? `${dest}/${rest}` : dest }
    }
  }

  const name = specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : specifier.split('/')[0]
  return { external: true, name }
}

/**
 * @param {string} fromRel repo-relative path of the importing file
 * @param {unknown} specifier
 * @returns {string | null} violation reason, or null when the import is allowed
 */
export function boundaryViolation(fromRel, specifier) {
  const from = classify(fromRel)
  if (!from || !POLICED.has(from.kind)) return null

  const target = resolveSpecifier(specifier, fromRel)
  if (target.dynamic) {
    return 'import specifiers must be static so the layer lint can see them'
  }

  if (target.external) {
    if (from.kind === 'capability-spec' && !isZod(target.name)) {
      return 'capability-spec imports only zod'
    }
    return null
  }

  const to = classify(target.rel)
  if (!to) return null

  if (from.kind === 'capability-spec') {
    if (to.kind === 'capability-spec') return null
    return 'capability-spec imports only zod'
  }

  if (from.kind === 'shared') {
    if (to.kind === 'shared') return null
    return 'shared imports nothing internal'
  }

  if (from.kind === 'tools') {
    if (to.kind === 'capability-spec' || to.kind === 'shared') return null
    if (to.kind === 'tools' && from.server && from.server === to.server) return null
    if (to.kind === 'tools') return 'a tool cannot import another tool'
    return 'tools may import only capability-spec and shared'
  }

  if (from.kind === 'harness' || from.kind === 'harness-ipc') {
    if (to.kind === 'tools') return 'harness never imports tools; tools are reached over MCP'
    if (to.kind === 'apps') return 'nothing imports upward'
    if (
      to.kind === 'harness' ||
      to.kind === 'harness-ipc' ||
      to.kind === 'capability-spec' ||
      to.kind === 'shared' ||
      to.kind === 'persona'
    ) {
      return null
    }
    if (to.kind === 'evals') return 'harness does not import evals'
    if (to.kind === 'services') return 'harness does not import services'
    return `harness cannot import ${to.kind}`
  }

  if (from.kind === 'evals') {
    if (to.kind === 'capability-spec' || to.kind === 'shared' || to.kind === 'evals') return null
    if (to.kind === 'harness') {
      if (EVALS_HARNESS.test(target.rel.replace(/\/+$/, ''))) return null
      return 'evals may import only the harness taint, policy and executor entry points'
    }
    if (to.kind === 'tools') return 'evals never import tools; read tool source as text'
    return `evals cannot import ${to.kind}`
  }

  if (from.kind === 'apps') {
    if (to.kind === 'harness-ipc') return null
    // Pure contract and utility layers: apps need the capability types and the
    // shared logger/errors to render results. Neither carries harness behaviour.
    if (to.kind === 'capability-spec' || to.kind === 'shared') return null
    if (to.kind === 'apps' && from.app && from.app === to.app) return null
    return 'apps talk to the harness only through packages/harness/src/ipc'
  }

  return null
}

/** @type {import('eslint').Rule.RuleModule} */
const layerBoundaries = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Enforce Omnis layer imports: tools stay off the harness, the harness stays off tools, apps enter only through IPC.',
    },
    schema: [],
    messages: {
      forbidden: 'Layer "{{from}}" cannot import "{{target}}". {{reason}}',
    },
  },
  create(context) {
    const filename = context.filename ?? context.getFilename()
    const fromRel = repoRelative(filename)
    if (!fromRel) return {}
    // Test files never ship, so vitest and node imports in them are not product boundaries.
    if (/\.test\.[cm]?[jt]sx?$/.test(fromRel)) return {}

    function check(node, specifier) {
      const reason = boundaryViolation(fromRel, specifier)
      if (!reason) return
      const from = classify(fromRel)
      context.report({
        node,
        messageId: 'forbidden',
        data: {
          from: from?.kind ?? 'unknown',
          target: typeof specifier === 'string' ? specifier : '<dynamic>',
          reason,
        },
      })
    }

    return {
      ImportDeclaration(node) {
        check(node, node.source.value)
      },
      ExportAllDeclaration(node) {
        check(node, node.source.value)
      },
      ExportNamedDeclaration(node) {
        if (node.source) check(node, node.source.value)
      },
      ImportExpression(node) {
        if (node.source.type === 'Literal') check(node, node.source.value)
        else check(node, null)
      },
      TSImportEqualsDeclaration(node) {
        const ref = node.moduleReference
        if (
          ref?.type === 'TSExternalModuleReference' &&
          ref.expression?.type === 'Literal'
        ) {
          check(node, ref.expression.value)
        }
      },
      CallExpression(node) {
        if (node.callee.type !== 'Identifier' || node.callee.name !== 'require') return
        const arg = node.arguments[0]
        if (!arg) return
        if (arg.type === 'Literal' && typeof arg.value === 'string') check(node, arg.value)
        else check(node, null)
      },
    }
  },
}

export default layerBoundaries
