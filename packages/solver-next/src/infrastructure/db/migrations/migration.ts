import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'

/** One step of the schema. Once it has run anywhere its SQL is never edited: a change is a new migration. */
export class Migration {
  private constructor(
    readonly version: number,
    readonly name: string,
    readonly sql: string,
  ) {}

  static of(version: number, name: string, sql: string): Migration {
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new RangeError(`a migration's version is a positive integer, got ${version}`)
    }
    return new Migration(version, name, sql)
  }

  get checksum(): string {
    return hex.encode(sha256(new TextEncoder().encode(this.sql)))
  }
}
