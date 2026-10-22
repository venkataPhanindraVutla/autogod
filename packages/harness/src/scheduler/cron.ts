/**
 * Five-field cron in local time: minute hour day-of-month month day-of-week.
 * Supports `*`, lists, ranges and steps (`1-5`, `1,3`, `10-30/5`). Names
 * and `@` aliases are not supported. When both day-of-month and day-of-week
 * are restricted a day matches either, the way vixie cron does.
 */
interface Field {
  any: boolean
  values: Set<number>
}

export interface CronSpec {
  minute: Field
  hour: Field
  dom: Field
  month: Field
  dow: Field
}

const RANGES: Array<[keyof CronSpec, number, number]> = [
  ['minute', 0, 59],
  ['hour', 0, 23],
  ['dom', 1, 31],
  ['month', 1, 12],
  ['dow', 0, 7],
]

function parseField(text: string, min: number, max: number): Field | null {
  const values = new Set<number>()
  for (const part of text.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part)
    if (!match) return null
    const step = match[2] === undefined ? 1 : Number(match[2])
    if (step < 1) return null
    let from = min
    let to = max
    if (match[1] !== '*') {
      const [a, b] = match[1].split('-')
      from = Number(a)
      to = b === undefined ? (match[2] === undefined ? from : max) : Number(b)
    }
    if (from < min || to > max || from > to) return null
    for (let value = from; value <= to; value += step) values.add(value)
  }
  return { any: text === '*', values }
}

export function parseCron(text: string): CronSpec | null {
  const parts = text.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const spec: Partial<CronSpec> = {}
  for (const [index, [name, min, max]] of RANGES.entries()) {
    const field = parseField(parts[index] ?? '', min, max)
    if (!field) return null
    if (name === 'dow' && field.values.has(7)) field.values.add(0)
    spec[name] = field
  }
  return spec as CronSpec
}

function dayMatches(spec: CronSpec, date: Date): boolean {
  const dom = spec.dom.values.has(date.getDate())
  const dow = spec.dow.values.has(date.getDay())
  if (spec.dom.any && spec.dow.any) return true
  if (spec.dom.any) return dow
  if (spec.dow.any) return dom
  return dom || dow
}

/** First matching minute strictly after `after`, or null when none occurs within about four years. */
export function nextCron(spec: CronSpec, after: Date): Date | null {
  const cursor = new Date(after.getTime())
  cursor.setSeconds(0, 0)
  cursor.setMinutes(cursor.getMinutes() + 1)
  const limit = after.getTime() + 4 * 366 * 24 * 60 * 60 * 1000
  while (cursor.getTime() <= limit) {
    if (!spec.month.values.has(cursor.getMonth() + 1) || !dayMatches(spec, cursor)) {
      cursor.setDate(cursor.getDate() + 1)
      cursor.setHours(0, 0, 0, 0)
      continue
    }
    if (!spec.hour.values.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0)
      continue
    }
    if (!spec.minute.values.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0)
      continue
    }
    return cursor
  }
  return null
}
