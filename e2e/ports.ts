// Port selection for the scenarios' services.
import net from 'node:net'

/**
 * The first of `n` consecutive ports that are free now, below the ranges the OS hands out for outgoing connections
 * and for listen(0) (Linux 32768+, macOS 49152+): a guess inside those can land on a port another socket of the run
 * already has.
 */
export async function freePorts(n: number): Promise<number> {
  const free = (port: number) => new Promise<boolean>(resolve => {
    const s = net.createServer()
    s.once('error', () => resolve(false))
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
  })
  for (let i = 0; i < 200; i++) {
    const base = 20000 + Math.floor(Math.random() * 12000)
    let ok = true
    for (let p = base; ok && p < base + n; p++) ok = await free(p)
    if (ok) return base
  }
  throw new Error(`no ${n} free consecutive ports`)
}
