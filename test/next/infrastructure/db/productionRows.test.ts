import { copyFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { amountSatsOf } from '@arkade-os/solver-core/invoice/decode.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { AssetRfqRepository } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_repository.js'
import { LightningReceiveRepository } from '@arkade-os/solver-next/infrastructure/db/lightning_receive_repository.js'
import { LightningSendRepository } from '@arkade-os/solver-next/infrastructure/db/lightning_send_repository.js'
import { OnchainSendRepository } from '@arkade-os/solver-next/infrastructure/db/onchain_send_repository.js'
import type { SwapRepository } from '@arkade-os/solver-next/ports/swap_repository.js'
import { t } from '../../domain/support.js'

// A check to run by hand on a private copy: where the files are and where copies of them may be written.
const DIR = process.env.PRODUCTION_ROWS_DIR
const WORK = process.env.PRODUCTION_ROWS_WORK
const bump = (tally: Record<string, number>, key: string) => (tally[key] = (tally[key] ?? 0) + 1)

const SWAPS_FILE = 'swaps.sqlite'
const ASSET_RFQ_TABLE = 'asset_rfq_swap'

// The table is made when the asset route is first served: a copy from before that has none.
const hasAssetRfqSwaps = (): boolean => {
  const raw = new Database(join(DIR!, SWAPS_FILE), { readonly: true })
  const found = raw.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', ASSET_RFQ_TABLE)
  raw.close()
  return found !== undefined
}

const check = async (
  file: string,
  table: string,
  build: (driver: ReturnType<typeof betterSqliteDriver>) => SwapRepository,
) => {
  const copy = join(WORK!, file)
  copyFileSync(join(DIR!, file), copy)
  const raw = new Database(copy)
  const driver = betterSqliteDriver(copy)
  const swaps = build(driver)
  const ids = (raw.prepare(`SELECT id FROM ${table}`).all() as { id: string }[]).map((row) => row.id)
  const tally = { rows: ids.length, loaded: 0, savedUnchanged: 0, rowChanged: 0, eventsAdded: 0 }
  const reasons: Record<string, number> = {}
  const errors: Record<string, number> = {}
  const states: Record<string, number> = {}
  const rowOf = (id: string) => JSON.stringify(raw.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id))
  const eventsOf = (id: string) =>
    (raw.prepare(`SELECT count(*) AS n FROM ${table}_event WHERE swap_id = ?`).get(id) as { n: number }).n
  for (const id of ids) {
    const before = rowOf(id)
    const events = eventsOf(id)
    try {
      const swap = await swaps.load(SwapId.of(id))
      tally.loaded += 1
      bump(reasons, swap.outcomeReason?.code ?? 'none')
      bump(states, `${JSON.parse(before).state} -> ${swap.state} [from ${swap.from.state}, to ${swap.to.state}]`)
      await swaps.save(swap)
      if (rowOf(id) === before) {
        tally.savedUnchanged += 1
      } else {
        tally.rowChanged += 1
      }
      if (eventsOf(id) !== events) {
        tally.eventsAdded += 1
      }
    } catch (error) {
      bump(
        errors,
        `${(error as Error).constructor.name}: ${(error as Error).message.replace(/[0-9a-f-]{20,}/g, '<id>').slice(0, 90)}`,
      )
    }
  }
  raw.close()
  await driver.close()
  return { tally, reasons, states, errors }
}

describe.skipIf(!DIR || !WORK)('rows written by production', () => {
  it('loads every row as a swap and saves it back unchanged', async () => {
    const now = () => t(Math.floor(Date.now() / 1000))
    const invoiceSats = (invoice: string): number => {
      try {
        return amountSatsOf(invoice)
      } catch {
        return 0
      }
    }
    const report = {
      send: await check(
        SWAPS_FILE,
        'send_swap',
        (d) => new LightningSendRepository(d, now, invoiceSats, async () => ({ backend: null, wallet: null })),
      ),
      onchain: await check('swaps-onchain.sqlite', 'send_onchain_swap', (d) => new OnchainSendRepository(d, now)),
      receive: await check('swaps-receive.sqlite', 'receive_swap', (d) => new LightningReceiveRepository(d, now)),
      ...(hasAssetRfqSwaps()
        ? { assetRfq: await check(SWAPS_FILE, ASSET_RFQ_TABLE, (d) => new AssetRfqRepository(d, now)) }
        : {}),
    }
    writeFileSync(join(WORK!, 'report.json'), JSON.stringify(report, null, 1))
    for (const { tally } of Object.values(report)) {
      expect(tally).toMatchObject({ loaded: tally.rows, savedUnchanged: tally.rows, eventsAdded: 0 })
    }
  }, 600_000)
})
