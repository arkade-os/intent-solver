import { MARKETS } from './0001_markets.js'
import { SWAPS } from './0002_swaps.js'
import { LEDGER } from './0003_ledger.js'
import type { Migration } from './migration.js'

/** In order, and only ever appended to. */
export const MIGRATIONS: readonly Migration[] = [MARKETS, SWAPS, LEDGER]
