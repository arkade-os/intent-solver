import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { RouteRecord } from './types.js'

/** File-backed route store. Identifiers are written before any funding. */
export class RouteStore {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true })
  }

  private readAll(): Record<string, RouteRecord> {
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, RouteRecord>
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw error
    }
  }

  private writeAll(rows: Record<string, RouteRecord>): void {
    writeFileSync(this.path, JSON.stringify(rows, null, 2))
  }

  get(routeId: string): RouteRecord | undefined {
    return this.readAll()[routeId]
  }

  put(record: RouteRecord): void {
    const rows = this.readAll()
    rows[record.routeId] = record
    this.writeAll(rows)
  }
}
