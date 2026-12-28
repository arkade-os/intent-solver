import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-db/driver.js'
import { Migration } from '@arkade-os/solver-next/infrastructure/db/migrations/migration.js'
import { MigrationChanged } from '@arkade-os/solver-next/infrastructure/db/migrations/migration_changed.js'
import { MIGRATIONS } from '@arkade-os/solver-next/infrastructure/db/migrations/migrations.js'
import { Migrator } from '@arkade-os/solver-next/infrastructure/db/migrations/migrator.js'
import { SchemaAhead } from '@arkade-os/solver-next/infrastructure/db/migrations/schema_ahead.js'

const NOW = 1_800_000_000
const dir = mkdtempSync(join(tmpdir(), 'solver-migrator-'))
const open: SqlDriver[] = []
let files = 0

const database = (path = join(dir, `${files++}.sqlite`)): SqlDriver => {
  const driver = betterSqliteDriver(path)
  open.push(driver)
  return driver
}
afterEach(async () => {
  while (open.length) {
    await open.pop()!.close()
  }
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const BASELINE = Migration.of(1, 'baseline', '')
const NOTES = Migration.of(2, 'notes', 'CREATE TABLE note (id TEXT PRIMARY KEY, body TEXT NOT NULL)')
const TAGS = Migration.of(3, 'tags', 'CREATE TABLE tag (id TEXT PRIMARY KEY); ALTER TABLE note ADD COLUMN tag TEXT')
const migrator = (...migrations: Migration[]): Migrator => Migrator.of(migrations, () => NOW)

const applied = (db: SqlDriver) => db.all('SELECT version, name, applied_at FROM schema_migration ORDER BY version')
const tables = async (db: SqlDriver): Promise<string[]> =>
  (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).map(
    ({ name }) => name,
  )

describe('bringing a database to the schema of this build', () => {
  it('applies every migration in order and records each', async () => {
    const db = database()
    expect(await migrator(BASELINE, NOTES, TAGS).migrate(db)).toEqual([1, 2, 3])
    expect(await tables(db)).toEqual(['note', 'schema_migration', 'tag'])
    expect(await applied(db)).toEqual([
      { version: 1, name: 'baseline', applied_at: NOW },
      { version: 2, name: 'notes', applied_at: NOW },
      { version: 3, name: 'tags', applied_at: NOW },
    ])
  })

  it('applies only what a database has not run yet', async () => {
    const db = database()
    await migrator(BASELINE, NOTES).migrate(db)
    await db.run("INSERT INTO note (id, body) VALUES ('a', 'kept')")
    expect(await migrator(BASELINE, NOTES, TAGS).migrate(db)).toEqual([3])
    expect(await migrator(BASELINE, NOTES, TAGS).migrate(db)).toEqual([])
    expect(await db.all('SELECT id, body, tag FROM note')).toEqual([{ id: 'a', body: 'kept', tag: null }])
  })

  it('leaves nothing of a migration that failed, schema included, and keeps those before it', async () => {
    const db = database()
    const broken = Migration.of(3, 'broken', 'CREATE TABLE tag (id TEXT PRIMARY KEY); ALTER TABLE missing ADD COLUMN x')
    await expect(migrator(BASELINE, NOTES, broken).migrate(db)).rejects.toThrow(/missing/)
    expect(await tables(db)).toEqual(['note', 'schema_migration'])
    expect((await applied(db)).map((row) => (row as { version: number }).version)).toEqual([1, 2])
  })

  it('refuses a database whose applied migration is not the one the code holds', async () => {
    const db = database()
    await migrator(BASELINE, NOTES).migrate(db)
    const edited = Migration.of(2, 'notes', 'CREATE TABLE note (id TEXT PRIMARY KEY)')
    await expect(migrator(BASELINE, edited, TAGS).migrate(db)).rejects.toBeInstanceOf(MigrationChanged)
    expect(await tables(db)).toEqual(['note', 'schema_migration'])
  })

  it('refuses a database a newer build wrote', async () => {
    const db = database()
    await migrator(BASELINE, NOTES, TAGS).migrate(db)
    await expect(migrator(BASELINE, NOTES).migrate(db)).rejects.toBeInstanceOf(SchemaAhead)
  })

  it('applies nothing another process applied between its start and its first write', async () => {
    const db = database()
    let hasOtherRun = false
    const overtaken: SqlDriver = {
      ...db,
      transaction: async (fn) => {
        if (!hasOtherRun) {
          hasOtherRun = true
          await migrator(BASELINE, NOTES, TAGS).migrate(db)
        }
        return db.transaction(fn)
      },
    }
    expect(await migrator(BASELINE, NOTES, TAGS).migrate(overtaken)).toEqual([])
    expect((await applied(db)).length).toBe(3)
  })

  it('takes only migrations numbered from 1 with no gap', () => {
    expect(() => migrator(BASELINE, TAGS)).toThrow(/no gap/)
    expect(() => Migration.of(0, 'zero', '')).toThrow(RangeError)
  })
})

describe('the migrations of this build', () => {
  it('start with a baseline that touches no table a store built', async () => {
    const db = database()
    await db.exec('CREATE TABLE send_swap (id TEXT PRIMARY KEY)')
    const before = await db.all("SELECT name, sql FROM sqlite_master WHERE name != 'schema_migration'")
    await Migrator.of(MIGRATIONS, () => NOW).migrate(db)
    expect(await db.all("SELECT name, sql FROM sqlite_master WHERE name != 'schema_migration'")).toEqual(before)
    expect(MIGRATIONS[0]).toMatchObject({ version: 1, name: 'baseline', sql: '' })
  })
})
