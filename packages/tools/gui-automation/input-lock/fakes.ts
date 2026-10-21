import type { Clock, PhysicalInputSource } from './lock.js'

/** Test doubles only. Nothing here reads real input or real time. */
/** A clock the test drives. Ticks run in order and are awaited, so async polls finish. */
export function fakeClock() {
  let now = 0
  const timers: Array<{ next: number; every: number; run: () => void | Promise<void>; live: boolean }> = []
  const clock: Clock = {
    now: () => now,
    setInterval(run, every) {
      const timer = { next: now + every, every, run, live: true }
      timers.push(timer)
      return () => {
        timer.live = false
      }
    },
  }
  async function advance(ms: number): Promise<void> {
    const end = now + ms
    for (;;) {
      const due = timers.filter((t) => t.live && t.next <= end).sort((a, b) => a.next - b.next)[0]
      if (!due) break
      now = due.next
      due.next += due.every
      await due.run()
    }
    now = end
  }
  return { clock, advance }
}

export function fakeSource() {
  let count = 0
  let broken = false
  const source: PhysicalInputSource = {
    count() {
      if (broken) throw new Error('gone')
      return count
    },
  }
  return {
    source,
    touch() {
      count += 1
    },
    break() {
      broken = true
    },
  }
}
