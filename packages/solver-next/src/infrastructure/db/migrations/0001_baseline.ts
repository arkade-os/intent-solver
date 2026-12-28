import { Migration } from './migration.js'

// Empty on purpose. Every table older than this ledger is still built by its own store when the store opens,
// in a database of any age. This only marks the point from which the schema changes by migration.
export const BASELINE = Migration.of(1, 'baseline', '')
