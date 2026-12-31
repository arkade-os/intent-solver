/** The database ran a migration this build does not have: it was written by a newer build. */
export class SchemaAhead extends Error {
  constructor(version: number, known: number) {
    super(`the database is at migration ${version} and this build knows up to ${known}`)
    this.name = 'SchemaAhead'
  }
}
