/**
 * Model SDKs are imported only from the gateway (AGENTS.md, T-004).
 * A computed specifier is rejected: the lint has to see the module name.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const GATEWAY = 'packages/harness/src/gateway/'

function toPosix(value) {
  return value.split(path.sep).join('/')
}

function repoRelative(filename) {
  const rel = path.relative(ROOT, filename)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  return toPosix(rel)
}

export function isOpenAiSpecifier(specifier) {
  if (typeof specifier !== 'string' || specifier.length === 0) return false
  return (
    specifier === 'openai' ||
    specifier.startsWith('openai/') ||
    specifier.startsWith('@openai/')
  )
}

export function openAiImportAllowed(fromRel) {
  if (!fromRel) return false
  return fromRel === 'packages/harness/src/gateway' || fromRel.startsWith(GATEWAY)
}

/** @type {import('eslint').Rule.RuleModule} */
const noOpenAiSdk = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Block direct OpenAI SDK imports outside packages/harness/src/gateway.',
    },
    schema: [],
    messages: {
      blocked: 'OpenAI SDK import "{{target}}" is only allowed inside packages/harness/src/gateway.',
    },
  },
  create(context) {
    const filename = context.filename ?? context.getFilename()
    const fromRel = repoRelative(filename)
    if (openAiImportAllowed(fromRel)) return {}

    function check(node, specifier) {
      if (!isOpenAiSpecifier(specifier)) return
      context.report({
        node,
        messageId: 'blocked',
        data: { target: String(specifier) },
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

export default noOpenAiSdk
