import fs from 'node:fs'
import net from 'node:net'

/** A connect that succeeds means a live daemon owns the path. Do not unlink it. */
export function isAliveSocket(socketPath: string): Promise<boolean> {
  if (!fs.existsSync(socketPath)) return Promise.resolve(false)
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
  if (!fs.existsSync(socketPath)) return
  await fs.promises.unlink(socketPath)
}
