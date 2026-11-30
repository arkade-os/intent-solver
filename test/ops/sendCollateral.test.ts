import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { sendCollateralFor } from '../../packages/solver-app/src/ops/sendCollateral.js'

const script = '5120' + 'ab'.repeat(32)
const anotherScript = '5120' + 'cd'.repeat(32)
const hash = 'ef'.repeat(32)

const swapColumns = '(id TEXT, state TEXT, pk_script TEXT, payment_hash TEXT, refund_ark_txid TEXT)'

let primary: SqlDriver
let onchain: SqlDriver
let receive: SqlDriver
let directory: string
let primaryPath: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'send-collateral-'))
  primaryPath = join(directory, 'swaps.db')
  primary = betterSqliteDriver(primaryPath)
  onchain = betterSqliteDriver(':memory:')
  receive = betterSqliteDriver(':memory:')
  await primary.exec(`CREATE TABLE send_swap ${swapColumns}; CREATE TABLE send_evm_swap ${swapColumns}`)
  await onchain.exec(`CREATE TABLE send_onchain_swap ${swapColumns}`)
  await receive.exec(`CREATE TABLE receive_swap (
    payment_hash TEXT, htlc_expires_at INTEGER, fund_started_at INTEGER, arkade_lockup_txid TEXT
  )`)
})

afterEach(async () => {
  await Promise.all([primary.close(), onchain.close(), receive.close()])
  await rm(directory, { recursive: true })
})

describe('send collateral assignment', () => {
  it('grants one durable assignment and admits separate scripts independently', async () => {
    const a = { id: 'a', pkScript: script }
    const b = { id: 'b', pkScript: script.toUpperCase() }
    const otherConnection = betterSqliteDriver(primaryPath)
    const [ownsA, ownsB] = await (async () => {
      try {
        const first = await sendCollateralFor(primary, onchain, receive)
        const second = await sendCollateralFor(otherConnection, onchain, receive)
        return await Promise.all([first('onchain')(a), second('evm')(b)])
      } finally {
        await otherConnection.close()
      }
    })()
    expect(Number(ownsA) + Number(ownsB)).toBe(1)

    await primary.close()
    primary = betterSqliteDriver(primaryPath)
    const reopened = await sendCollateralFor(primary, onchain, receive)
    await expect(reopened('onchain')(a)).resolves.toBe(ownsA)
    await expect(reopened('evm')(b)).resolves.toBe(ownsB)
    await expect(reopened('evm')({ id: 'other', pkScript: anotherScript })).resolves.toBe(true)
  })

  it('preserves the position of an already committed swap in a split database', async () => {
    const active = { id: 'in-flight', pkScript: script }
    await onchain.run(`INSERT INTO send_onchain_swap VALUES (?, 'awaiting_claim', ?, ?, NULL)`, [
      active.id,
      script,
      hash,
    ])
    const claim = await sendCollateralFor(primary, onchain, receive)

    await expect(claim('evm')({ id: 'new', pkScript: script })).resolves.toBe(false)
    await expect(claim('onchain')(active)).resolves.toBe(true)
  })

  it('retains existing coupled exposure under its Lightning send owner', async () => {
    const active = { id: 'sending', pkScript: script }
    await primary.run(`INSERT INTO send_swap VALUES (?, 'funded', ?, ?, NULL)`, [active.id, script, hash])
    await receive.run('INSERT INTO receive_swap VALUES (?, NULL, 123, NULL)', [hash])
    const claim = await sendCollateralFor(primary, onchain, receive)

    await expect(claim('onchain')({ id: 'new', pkScript: script })).resolves.toBe(false)
    await expect(claim('lightning')(active)).resolves.toBe(true)
  })

  it('keeps competing legacy allocations open for reconciliation', async () => {
    await primary.run(`INSERT INTO send_evm_swap VALUES ('evm', 'locking_evm', ?, ?, NULL)`, [script, hash])
    await onchain.run(`INSERT INTO send_onchain_swap VALUES ('onchain', 'funding_onchain', ?, ?, NULL)`, [script, hash])
    const claim = await sendCollateralFor(primary, onchain, receive)

    await expect(claim('evm')({ id: 'evm', pkScript: script })).resolves.toBe(false)
    await expect(claim('onchain')({ id: 'onchain', pkScript: script })).resolves.toBe(false)
  })
})
