import fs from 'node:fs'
import net from 'node:net'
import { currentPlatform } from '@omnis/shared/platform'

/** A connect that succeeds means a live daemon owns the path. Do not unlink it. A Windows pipe has no file to look for, so the connect is the only test. */
export function isAliveSocket(socketPath: string): Promise<boolean> {
  if (currentPlatform().os !== 'win32' && !fs.existsSync(socketPath)) return Promise.resolve(false)
  return new Promise((resolve) => {
    const socket = net.connect(socketPath)
    const finish = (alive: boolean) => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(alive)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

export async function unlinkStaleSocket(socketPath: string): Promise<void> {
  if (currentPlatform().os === 'win32' || !fs.existsSync(socketPath)) return
  await fs.promises.unlink(socketPath)
}

/** The file's identity right after `listen`. A path alone is not ownership: a newer daemon may have replaced the file since. */
export interface SocketIdentity {
  dev: number
  ino: number
}

export async function socketIdentity(socketPath: string): Promise<SocketIdentity | undefined> {
  if (currentPlatform().os === 'win32') return undefined
  const stat = await fs.promises.lstat(socketPath).catch(() => undefined)
  return stat ? { dev: stat.dev, ino: stat.ino } : undefined
}

/** Unlinks the path only while it is still the file this daemon created; another daemon's socket is left alone. */
export async function unlinkOwnedSocket(socketPath: string, owned: SocketIdentity | undefined): Promise<void> {
  if (!owned) return
  const current = await socketIdentity(socketPath)
  if (current && current.dev === owned.dev && current.ino === owned.ino) await fs.promises.rm(socketPath, { force: true })
}

/**
 * libuv unlinks the listening path itself when a server closes, whoever owns the file by then. If a newer
 * daemon holds the path, move its file aside for the close and put it back after: its listener keeps
 * working throughout (a connect in that instant fails as unavailable, which the shell retries).
 */
export async function holdForeignSocket(socketPath: string, owned: SocketIdentity | undefined): Promise<() => Promise<void>> {
  const current = owned ? await socketIdentity(socketPath) : undefined
  if (!owned || !current || (current.dev === owned.dev && current.ino === owned.ino)) return async () => {}
  const aside = `${socketPath}.held-${process.pid}`
  await fs.promises.rename(socketPath, aside)
  return async () => {
    // Never replace a file a third daemon created in the meantime.
    if (await socketIdentity(socketPath)) await fs.promises.rm(aside, { force: true })
    else await fs.promises.rename(aside, socketPath)
  }
}
