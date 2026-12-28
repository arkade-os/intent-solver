import { BASELINE } from './0001_baseline.js'
import type { Migration } from './migration.js'

/** In order, and only ever appended to. */
export const MIGRATIONS: readonly Migration[] = [BASELINE]
