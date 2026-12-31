import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface PrivateBridgeOrder {
  orderId: string
  statusToken: string
  bridgeId: string
  executionProvider: string
}

/** Status tokens stay off the composed quote. */
export class BridgeOrderStore {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true })
  }

  private readAll(): Record<string, PrivateBridgeOrder> {
    try {
      return Object.assign(Object.create(null), JSON.parse(readFileSync(this.path, 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.create(null)
      throw error
    }
  }

  get(orderId: string): PrivateBridgeOrder | undefined {
    return this.readAll()[orderId]
  }

  put(order: PrivateBridgeOrder): void {
    const rows = this.readAll()
    rows[order.orderId] = order
    const tmp = join(dirname(this.path), `.${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`)
    writeFileSync(tmp, JSON.stringify(rows, null, 2))
    renameSync(tmp, this.path)
  }
}
