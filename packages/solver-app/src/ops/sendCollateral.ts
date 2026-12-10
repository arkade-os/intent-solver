import type { SqlDriver } from '@arkade-os/solver-core/core/driver.js'
import { openSendCollateral, type ClaimCollateral } from '@arkade-os/solver-core/core/sendCollateral.js'

const sendTables = {
  lightning: 'send_swap',
  onchain: 'send_onchain_swap',
  evm: 'send_evm_swap',
} as const

type SendLeg = keyof typeof sendTables
type OwnerRow = { id: string; state: string; payment_hash: string; refund_ark_txid: string | null }

export const sendCollateralFor = async (primary: SqlDriver, onchain: SqlDriver, receive: SqlDriver) => {
  const sources = [
    { leg: 'lightning', table: sendTables.lightning, driver: primary },
    { leg: 'onchain', table: sendTables.onchain, driver: onchain },
  ] as const
  const hasEvm = Boolean(
    await primary.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'send_evm_swap'"),
  )
  const allSources = hasEvm ? [...sources, { leg: 'evm', table: sendTables.evm, driver: primary } as const] : sources
  for (const { driver, table } of allSources) {
    await driver.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_pk_script ON ${table}(pk_script)`)
  }

  const priorOwners = async (pkScript: string): Promise<string[]> => {
    const owners = await Promise.all(
      allSources.map(async ({ driver, table, leg }) => {
        const rows = await driver.all<OwnerRow>(
          `SELECT id, state, payment_hash, refund_ark_txid FROM ${table} WHERE pk_script = ?`,
          [pkScript],
        )
        const active: string[] = []
        for (const row of rows) {
          const exposed = !['quoted', 'funded', 'refused'].includes(row.state)
          const coupled =
            leg === 'lightning' &&
            row.state === 'funded' &&
            (await receive.get(
              `SELECT 1 FROM receive_swap WHERE payment_hash = ? AND htlc_expires_at IS NULL
             AND (fund_started_at IS NOT NULL OR arkade_lockup_txid IS NOT NULL) LIMIT 1`,
              [row.payment_hash],
            ))
          if (exposed || row.refund_ark_txid !== null || coupled) active.push(`${leg}/${row.id}`)
        }
        return active
      }),
    )
    return owners.flat()
  }
  const reserve = await openSendCollateral(primary, priorOwners)
  return (leg: SendLeg): ClaimCollateral =>
    (row) =>
      reserve(row.pkScript, `${leg}/${row.id}`)
}
