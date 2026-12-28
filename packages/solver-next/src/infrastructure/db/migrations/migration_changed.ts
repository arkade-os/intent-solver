/** A migration this database already ran is not the one the code holds now. Nothing says which schema is right. */
export class MigrationChanged extends Error {
  constructor(version: number, was: string, is: string) {
    super(`migration ${version} was applied as ${was} and the code now holds ${is}`)
    this.name = 'MigrationChanged'
  }
}
