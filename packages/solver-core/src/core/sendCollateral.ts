import type { SqlDriver } from './driver.js'

export const COLLATERAL_ALREADY_ASSIGNED = 'lockup already assigned to another swap'

export type ClaimCollateral = (row: { id: string; pkScript: string }) => Promise<boolean>

export const openSendCollateral = async (
  driver: SqlDriver,
  priorOwners: (pkScript: string) => Promise<readonly string[]>,
) => {
  await driver.exec(`CREATE TABLE IF NOT EXISTS send_collateral (
    pk_script TEXT PRIMARY KEY NOT NULL,
    owner TEXT NOT NULL
  )`)

  const ownerFor = async (pkScript: string): Promise<string | undefined> =>
    (await driver.get<{ owner: string }>('SELECT owner FROM send_collateral WHERE pk_script = ?', [pkScript]))?.owner

  return async (pkScript: string, owner: string): Promise<boolean> => {
    pkScript = pkScript.toLowerCase()
    const recorded = await ownerFor(pkScript)
    if (recorded !== undefined) return recorded === owner

    const previous = await priorOwners(pkScript)
    if (previous.length > 1) return false
    const selected = previous[0] ?? owner
    // The binding survives failures and completion. A new swap must use a distinct script.
    await driver.run('INSERT INTO send_collateral VALUES (?, ?) ON CONFLICT(pk_script) DO NOTHING', [
      pkScript,
      selected,
    ])
    return (await ownerFor(pkScript)) === owner
  }
}
