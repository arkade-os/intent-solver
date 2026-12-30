import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { RouteRecord } from './types.js'

const ROUTE_ID = /^[0-9a-f]{32}$/

export const assertRouteId = (routeId: string): void => {
  if (!ROUTE_ID.test(routeId)) throw new Error('route id must be 32 lowercase hex characters')
}

/** File-backed route store. Identifiers are written before any funding. */
export class RouteStore {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true })
  }

  private readAll(): Record<string, RouteRecord> {
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, RouteRecord>
      return Object.assign(Object.create(null), parsed)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.create(null)
      throw error
    }
  }

  private writeAll(rows: Record<string, RouteRecord>): void {
    const tmp = join(dirname(this.path), `.${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`)
    writeFileSync(tmp, JSON.stringify(rows, null, 2))
    renameSync(tmp, this.path)
  }

  get(routeId: string): RouteRecord | undefined {
    assertRouteId(routeId)
    return this.readAll()[routeId]
  }

  list(): RouteRecord[] {
    return Object.values(this.readAll())
  }

  put(record: RouteRecord): void {
    assertRouteId(record.routeId)
    const rows = this.readAll()
    rows[record.routeId] = record
    this.writeAll(rows)
  }
}
