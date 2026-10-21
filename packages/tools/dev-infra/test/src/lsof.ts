export interface LsofRow {
  pid: number
  command: string
  uid: number
  addresses: string[]
}

export interface ProcRow {
  pid: number
  ppid: number
  uid: number
  command: string
}

export function lsofCommand(protocol: 'tcp' | 'udp', port: number): string {
  if (protocol === 'tcp') return `lsof -nP -iTCP:${port} -sTCP:LISTEN -F pcun`
  return `lsof -nP -iUDP:${port} -F pcun`
}

export const PS_COMMAND = 'ps -ax -o pid= -o ppid= -o uid= -o ucomm='

/** lsof -F pcun. One process starts at `p`. Field text is not returned to the caller. */
export function parseLsof(stdout: string): LsofRow[] {
  const rows: LsofRow[] = []
  let current: LsofRow | undefined
  const push = (): void => {
    if (!current) return
    if (Number.isInteger(current.pid) && current.pid > 0 && current.uid >= 0 && current.command.length > 0) rows.push(current)
    current = undefined
  }
  for (const raw of stdout.split(/\0|\n/)) {
    const line = raw.trim()
    if (line.length < 1) continue
    const tag = line[0]
    const value = line.slice(1)
    if (tag === 'p') {
      push()
      if (!/^\d+$/.test(value)) continue
      current = { pid: Number(value), command: '', uid: -1, addresses: [] }
      continue
    }
    if (!current) continue
    if (tag === 'c' && value.length > 0) current.command = value
    else if (tag === 'u' && /^\d+$/.test(value)) current.uid = Number(value)
    else if (tag === 'n' && value.length > 0) current.addresses.push(value)
  }
  push()
  return rows
}

export function parsePs(stdout: string): ProcRow[] {
  const rows: ProcRow[] = []
  for (const line of stdout.split(/\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line)
    if (!match) continue
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      uid: Number(match[3]),
      command: match[4] ?? '',
    })
  }
  return rows
}
