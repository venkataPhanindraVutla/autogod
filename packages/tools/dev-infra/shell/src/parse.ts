/**
 * Bash command grammar run before a spawn. tree-sitter and tree-sitter-bash
 * are not in the lockfile, and this package cannot add them. The grammar
 * still has to see every simple command — including ones inside $(...) and
 * backticks — so a deny rule cannot be hidden in a substitution. Heredocs
 * and unclosed quotes fail closed: an unparsed command is not run.
 */

export class BashParseError extends Error {
  constructor() {
    super('the command could not be parsed')
    this.name = 'BashParseError'
  }
}

/**
 * Stands in for a command substitution inside a word. The nested command is checked on its own; the word
 * keeps this marker so the policy knows its real value is only known at run time.
 */
export const EXPANSION = '$()'

export interface SimpleCommand {
  argv: string[]
  redirectTargets: string[]
}

type Op = '&&' | '||' | '|' | '|&' | ';' | '&' | '\n'

type Tok =
  | { k: 'word'; v: string }
  | { k: 'op'; v: Op }
  | { k: 'redir'; target: string }

class Scanner {
  i = 0

  constructor(readonly source: string) {}

  get done(): boolean {
    return this.i >= this.source.length
  }

  peek(offset = 0): string {
    return this.source[this.i + offset] ?? ''
  }

  startsWith(text: string): boolean {
    return this.source.startsWith(text, this.i)
  }

  advance(count = 1): void {
    this.i += count
  }
}

function skipSpace(sc: Scanner): void {
  while (sc.peek() === ' ' || sc.peek() === '\t' || sc.peek() === '\r') sc.advance()
}

function isBoundary(sc: Scanner): boolean {
  const c = sc.peek()
  return (
    c === '' ||
    c === ' ' ||
    c === '\t' ||
    c === '\r' ||
    c === '\n' ||
    c === '|' ||
    c === ';' ||
    c === '&' ||
    c === '<' ||
    c === '>' ||
    c === '(' ||
    c === ')'
  )
}

function readDouble(sc: Scanner, nested: SimpleCommand[]): string {
  sc.advance()
  let out = ''
  while (!sc.done) {
    const c = sc.peek()
    if (c === '"') {
      sc.advance()
      return out
    }
    if (c === '\\') {
      sc.advance()
      const next = sc.peek()
      if (next === '' ) throw new BashParseError()
      if (next === '\n') {
        sc.advance()
        continue
      }
      if (next === '$' || next === '`' || next === '"' || next === '\\') out += next
      else out += `\\${next}`
      sc.advance()
      continue
    }
    if (c === '`' ) {
      readBacktick(sc, nested)
      out += EXPANSION
      continue
    }
    if (c === '$' && sc.peek(1) === '(') {
      readDollarParen(sc, nested)
      out += EXPANSION
      continue
    }
    out += c
    sc.advance()
  }
  throw new BashParseError()
}

function readDollarParen(sc: Scanner, nested: SimpleCommand[]): void {
  sc.advance(2)
  if (sc.peek() === '(') {
    // $(( arithmetic )). Both opening parens are already consumed, so the
    // closer is a depth of two. The text is not a command.
    sc.advance()
    let depth = 2
    while (!sc.done && depth > 0) {
      if (sc.peek() === '(') depth += 1
      else if (sc.peek() === ')') depth -= 1
      sc.advance()
    }
    if (depth !== 0) throw new BashParseError()
    return
  }
  const start = sc.i
  let depth = 1
  while (!sc.done && depth > 0) {
    const c = sc.peek()
    if (c === '\\') {
      sc.advance(2)
      continue
    }
    if (c === "'") {
      sc.advance()
      while (!sc.done && sc.peek() !== "'") sc.advance()
      if (sc.done) throw new BashParseError()
      sc.advance()
      continue
    }
    if (c === '"') {
      readDouble(sc, nested)
      continue
    }
    if (c === '`') {
      readBacktick(sc, nested)
      continue
    }
    if (c === '$' && sc.peek(1) === '(') {
      readDollarParen(sc, nested)
      continue
    }
    if (c === '(') depth += 1
    if (c === ')') {
      depth -= 1
      if (depth === 0) break
    }
    sc.advance()
  }
  if (depth !== 0) throw new BashParseError()
  nested.push(...parseBash(sc.source.slice(start, sc.i)))
  sc.advance()
}

function readBacktick(sc: Scanner, nested: SimpleCommand[]): void {
  sc.advance()
  const start = sc.i
  while (!sc.done) {
    if (sc.peek() === '\\' && sc.peek(1) === '`') {
      sc.advance(2)
      continue
    }
    if (sc.peek() === '`') break
    sc.advance()
  }
  if (sc.peek() !== '`') throw new BashParseError()
  nested.push(...parseBash(sc.source.slice(start, sc.i)))
  sc.advance()
}

function readWord(sc: Scanner, nested: SimpleCommand[]): string {
  let out = ''
  while (!sc.done && !isBoundary(sc)) {
    const c = sc.peek()
    if (c === '\\') {
      sc.advance()
      if (sc.done) throw new BashParseError()
      if (sc.peek() === '\n') {
        sc.advance()
        continue
      }
      out += sc.peek()
      sc.advance()
      continue
    }
    if (c === "'") {
      sc.advance()
      const start = sc.i
      while (!sc.done && sc.peek() !== "'") sc.advance()
      if (sc.done) throw new BashParseError()
      out += sc.source.slice(start, sc.i)
      sc.advance()
      continue
    }
    if (c === '"') {
      out += readDouble(sc, nested)
      continue
    }
    if (c === '`') {
      readBacktick(sc, nested)
      out += EXPANSION
      continue
    }
    if (c === '$' && sc.peek(1) === '(') {
      readDollarParen(sc, nested)
      out += EXPANSION
      continue
    }
    if (c === '$' && sc.peek(1) === '{') {
      const start = sc.i
      sc.advance(2)
      let depth = 1
      while (!sc.done && depth > 0) {
        if (sc.peek() === '{') depth += 1
        if (sc.peek() === '}') depth -= 1
        sc.advance()
      }
      if (depth !== 0) throw new BashParseError()
      // Kept as written: the policy must see that this word is decided at run time.
      out += sc.source.slice(start, sc.i)
      continue
    }
    out += c
    sc.advance()
  }
  return out
}

function readRedirect(sc: Scanner, nested: SimpleCommand[]): string | null {
  const saved = sc.i
  if (sc.startsWith('&>>')) {
    sc.advance(3)
    return takeTarget(sc, nested)
  }
  if (sc.startsWith('&>')) {
    sc.advance(2)
    return takeTarget(sc, nested)
  }
  let i = sc.i
  while (/[0-9]/.test(sc.source[i] ?? '')) i += 1
  const rest = sc.source.slice(i)
  if (rest.startsWith('<<')) throw new BashParseError()
  const isRedir = rest.startsWith('>>') || rest.startsWith('>') || rest.startsWith('<')
  if (!isRedir) {
    sc.i = saved
    return null
  }
  sc.i = i
  if (sc.startsWith('>>') || sc.startsWith('>&') || sc.startsWith('<&') || sc.startsWith('>|')) sc.advance(2)
  else sc.advance(1)
  if (/[0-9]/.test(sc.peek())) {
    let fd = ''
    while (/[0-9]/.test(sc.peek())) {
      fd += sc.peek()
      sc.advance()
    }
    return fd
  }
  return takeTarget(sc, nested)
}

function takeTarget(sc: Scanner, nested: SimpleCommand[]): string {
  skipSpace(sc)
  if (sc.done || sc.peek() === '\n' || sc.peek() === '|' || sc.peek() === ';' || sc.peek() === '&') {
    throw new BashParseError()
  }
  const target = readWord(sc, nested)
  if (target.length === 0) throw new BashParseError()
  return target
}

function readOp(sc: Scanner): Op | null {
  if (sc.startsWith('&&')) {
    sc.advance(2)
    return '&&'
  }
  if (sc.startsWith('||')) {
    sc.advance(2)
    return '||'
  }
  if (sc.startsWith('|&')) {
    sc.advance(2)
    return '|&'
  }
  const c = sc.peek()
  if (c === '|' || c === ';' || c === '&' || c === '\n') {
    sc.advance()
    return c
  }
  return null
}

function tokenize(sc: Scanner, nested: SimpleCommand[]): Tok[] {
  const tokens: Tok[] = []
  let connector = false
  while (!sc.done) {
    skipSpace(sc)
    if (sc.done) break
    if (sc.peek() === '#') {
      while (!sc.done && sc.peek() !== '\n') sc.advance()
      continue
    }
    const redirect = readRedirect(sc, nested)
    if (redirect !== null) {
      tokens.push({ k: 'redir', target: redirect })
      connector = false
      continue
    }
    const op = readOp(sc)
    if (op) {
      const joins = op === '&&' || op === '||' || op === '|' || op === '|&'
      if (joins && (connector || tokens.length === 0)) throw new BashParseError()
      tokens.push({ k: 'op', v: op })
      connector = joins
      continue
    }
    if (sc.peek() === '(' || sc.peek() === ')') throw new BashParseError()
    const mark = sc.i
    const nestedBefore = nested.length
    const word = readWord(sc, nested)
    if (word.length === 0) {
      // A word that is only a command substitution contributes no literal
      // text. The nested command is already recorded. An empty word that
      // consumed nothing is a real parse failure.
      if (sc.i === mark && nested.length === nestedBefore) throw new BashParseError()
      continue
    }
    tokens.push({ k: 'word', v: word })
    connector = false
  }
  if (connector) throw new BashParseError()
  return tokens
}

function commandsFrom(tokens: readonly Tok[]): SimpleCommand[] {
  const commands: SimpleCommand[] = []
  let argv: string[] = []
  let redirectTargets: string[] = []
  const flush = (): void => {
    if (argv.length === 0 && redirectTargets.length === 0) return
    commands.push({ argv, redirectTargets })
    argv = []
    redirectTargets = []
  }
  for (const token of tokens) {
    if (token.k === 'op') {
      flush()
      continue
    }
    if (token.k === 'redir') {
      redirectTargets.push(token.target)
      continue
    }
    argv.push(token.v)
  }
  flush()
  return commands
}

export function parseBash(source: string): SimpleCommand[] {
  const nested: SimpleCommand[] = []
  const tokens = tokenize(new Scanner(source), nested)
  return [...commandsFrom(tokens), ...nested]
}
