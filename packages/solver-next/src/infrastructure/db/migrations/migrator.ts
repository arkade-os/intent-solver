import type { Migration } from './migration.js'
import { MigrationChanged } from './migration_changed.js'
import type { MigrationDatabase } from './migration_database.js'
import { SchemaAhead } from './schema_ahead.js'

const CREATE_LEDGER = `CREATE TABLE IF NOT EXISTS schema_migration (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at INTEGER NOT NULL
)`
const SELECT_APPLIED = 'SELECT version, name, checksum FROM schema_migration ORDER BY version'
const INSERT_APPLIED = 'INSERT INTO schema_migration (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)'

interface Applied {
  readonly version: number
  readonly name: string
  readonly checksum: string
}

/** Brings a database to the schema this build expects, one migration at a time, forwards only. */
export class Migrator {
  private constructor(
    private readonly migrations: readonly Migration[],
    private readonly nowSeconds: () => number,
  ) {}

  static of(migrations: readonly Migration[], nowSeconds: () => number): Migrator {
    migrations.forEach((migration, index) => {
      if (migration.version !== index + 1) {
        throw new RangeError(`migrations are numbered from 1 with no gap: found ${migration.version} at ${index + 1}`)
      }
    })
    return new Migrator(migrations, nowSeconds)
  }

  /** Answers the versions this call applied. */
  async migrate(database: MigrationDatabase): Promise<number[]> {
    await database.exec(CREATE_LEDGER)
    const ran: number[] = []

    for (const migration of this.migrations) {
      // Each in its own transaction, and read again inside it: another process may have started with this one.
      const hasRun = await database.transaction(async () => {
        const applied = await database.all<Applied>(SELECT_APPLIED)
        this.assertKnown(applied)

        if (applied.some(({ version }) => version === migration.version)) {
          return false
        }
        await database.exec(migration.sql)
        await database.run(INSERT_APPLIED, [migration.version, migration.name, migration.checksum, this.nowSeconds()])
        return true
      })

      if (hasRun) {
        ran.push(migration.version)
      }
    }

    // A build with no migrations still refuses a database a newer build wrote.
    this.assertKnown(await database.all<Applied>(SELECT_APPLIED))
    return ran
  }

  private assertKnown(applied: readonly Applied[]): void {
    for (const { version, checksum } of applied) {
      const known = this.migrations[version - 1]
      if (known === undefined) {
        throw new SchemaAhead(version, this.migrations.length)
      }
      if (known.checksum !== checksum) {
        throw new MigrationChanged(version, checksum, known.checksum)
      }
    }
  }
}
