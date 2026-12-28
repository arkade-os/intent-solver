/**
 * Admin-owned durable state: settings overrides, asset markets, and the action
 * audit log.
 *
 * Its own database file, derived from SWAP_DB_PATH the same way the other four
 * swap databases are. Separate because those are the money-critical files —
 * the ones on the Docker volume, the ones whose schema every orchestrator
 * depends on — and an operator convenience has no business sharing a schema
 * with them. Losing this file loses preferences and history; losing a swap
 * database loses funds. The two deserve different blast radii.
 *
 * Follows the same shape as the swap stores (SCHEMA in a sibling `.sql.ts`, private
 * constructor, `open()` taking a driver or a path) so it is read and
 * maintained like the rest of `src/db/`.
 */

import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { addColumns } from '@arkade-os/solver-corridors/db/baseSwapStore.js'
import {
  assetMarketJson,
  assetMarketKey,
  rfqSymbolFor,
  withoutMarketFeedUrls,
  type AssetMarketConfig,
  type CarrierMode,
} from '@arkade-os/solver-core/core/assetMarketConfig.js'
import { nowSeconds } from '@arkade-os/solver-core/util/poll.js'
import { servingFor, type AssetRfqToken, type ServingFields } from '../ops/assetRfqMarkets.js'
import type { BalanceCheckpoint } from '../ops/balanceCheckpoints.js'
import * as sql from './db.sql.js'

export const MARKET_SERVING_SEED = 'market-serving-seed-v1'

/** The environment's answer, for the ONE boot that finds the marker absent. */
export interface ServingSeed {
  offerMarkets: readonly { a: string | null; b: string | null }[]
  tokens: readonly AssetRfqToken[]
  /** The config document's markets: each created once, by its own marker, where no row holds its pair. */
  markets?: readonly AssetMarketConfig[]
}

/** The one key {@link AdminStore.getLastAnnouncedBalance} uses. */
const LAST_BALANCE_KEY = 'last_announced_balance_sats'

/** A swap the gate is holding. `assetId` null is BTC and `amount` is sats. */
export interface SwapApprovalRequest {
  swapId: string
  corridor: string
  assetId: string | null
  amount: bigint
}

export interface SwapApprovalRow extends SwapApprovalRequest {
  requestedAt: number
}

export interface StuckResolution {
  corridor: string
  swapId: string
  note: string
  resolvedAt: number
}

export interface AuditEntry {
  action: string
  /** What it acted on — a swap id, usually. Null for whole-wallet actions. */
  target: string | null
  /** JSON, ALREADY REDACTED by the caller. Never carries key material. */
  params: string
  outcome: 'ok' | 'error'
  detail: string | null
  /** Groups every row one save wrote, so a partial save is legible. */
  revision?: string | null
}

export interface AuditRow extends AuditEntry {
  id: number
  at: number
}

export type OperatorWithdrawalState = 'preparing' | 'sending' | 'sent' | 'uncertain' | 'failed'

export interface OperatorWithdrawal {
  id: string
  scope: string
  source: string
  address: string
  amountSats: number
  asset?: { assetId: string; amount: string }
  assetInput?: string
  btcInput?: string
  feeSats: number | null
  reference: string | null
  state: OperatorWithdrawalState
  createdAt: number
  updatedAt: number
}

const operatorWithdrawalFrom = (row: Record<string, string | number | null>): OperatorWithdrawal => {
  if ((row.asset_id == null) !== (row.asset_amount == null))
    throw new Error(`operator withdrawal ${row.id} has incomplete asset fields`)
  return {
    id: String(row.id),
    scope: String(row.scope),
    source: String(row.source),
    address: String(row.address),
    amountSats: Number(row.amount_sats),
    ...(row.asset_id != null && { asset: { assetId: String(row.asset_id), amount: String(row.asset_amount) } }),
    ...(row.asset_input != null && { assetInput: String(row.asset_input) }),
    ...(row.btc_input != null && { btcInput: String(row.btc_input) }),
    feeSats: row.fee_sats === null ? null : Number(row.fee_sats),
    reference: row.reference === null ? null : String(row.reference),
    state: row.state === 'asset_sent' && row.asset_id != null ? 'sent' : (String(row.state) as OperatorWithdrawalState),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

const nonnegativeSats = (value: number, label: string): void => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be non-negative safe integer sats`)
}

const operatorWithdrawalTransitions: Record<OperatorWithdrawalState, readonly OperatorWithdrawalState[]> = {
  preparing: ['sending', 'uncertain', 'failed'],
  sending: ['sent', 'uncertain'],
  uncertain: ['sent', 'failed'],
  sent: [],
  failed: [],
}

/** A stored market, plus the key it is filed under and when it last moved. */
export interface AssetMarketRow extends AssetMarketConfig {
  /** The canonical § 2 market key — derived from the legs, never supplied. */
  marketKey: string
  createdAt: number
  updatedAt: number
}

type MarketRaw = Record<string, string | number | null>

/**
 * Bounds are TEXT, not INTEGER, for the reason `db/offerFills.ts` states: an
 * asset amount is a bigint in atomic units and SQLite's INTEGER is a signed
 * 64-bit, so a bound the protocol admits is one the column would silently
 * mangle. Stored as the canonical decimal string and parsed back.
 */
const boundsFrom = (
  min: string | number | null | undefined,
  max: string | number | null | undefined,
): AssetMarketConfig['sellBase'] =>
  // `undefined` as well as null, because `noUncheckedIndexedAccess` is on and a
  // column absent from a row reads as undefined rather than throwing. Treated as
  // "unbounded" — the same answer as NULL — so a driver that omits nulls cannot
  // turn an inherited bound into a crash inside BigInt().
  min === null || min === undefined || max === null || max === undefined
    ? null
    : { min: BigInt(String(min)), max: BigInt(String(max)) }

// Unrecognised reads as `inherit`: a row nobody can read is a row nobody can delete.
const carrierModeFrom = (raw: string | number | null | undefined): CarrierMode =>
  raw === 'off' || raw === 'priced' ? raw : 'inherit'

const optionalTextFrom = (raw: string | number | null | undefined): string | undefined => {
  if (raw === null || raw === undefined) return undefined
  const text = String(raw)
  return text === '' ? undefined : text
}

const marketFrom = (raw: MarketRaw): AssetMarketRow => ({
  marketKey: String(raw.market_key),
  // NULL is the BTC leg, and `String(null)` would turn it into the four-letter
  // string "null" — a leg id nothing matches and nothing refuses.
  base: raw.base === null ? null : String(raw.base),
  quote: raw.quote === null ? null : String(raw.quote),
  baseDecimals: Number(raw.base_decimals),
  quoteDecimals: Number(raw.quote_decimals),
  feedUrl: String(raw.feed_url),
  ...(raw.public_feed_url && raw.public_feed_url === raw.feed_url ? { feedPublic: true } : {}),
  pricePath: String(raw.price_path),
  ...(optionalTextFrom(raw.sell_base_feed_url) === undefined
    ? {}
    : { sellBaseFeedUrl: optionalTextFrom(raw.sell_base_feed_url) }),
  ...(raw.public_sell_base_feed_url && raw.public_sell_base_feed_url === raw.sell_base_feed_url
    ? { sellBaseFeedPublic: true }
    : {}),
  ...(optionalTextFrom(raw.sell_base_price_path) === undefined
    ? {}
    : { sellBasePricePath: optionalTextFrom(raw.sell_base_price_path) }),
  ...(optionalTextFrom(raw.buy_base_feed_url) === undefined
    ? {}
    : { buyBaseFeedUrl: optionalTextFrom(raw.buy_base_feed_url) }),
  ...(raw.public_buy_base_feed_url && raw.public_buy_base_feed_url === raw.buy_base_feed_url
    ? { buyBaseFeedPublic: true }
    : {}),
  ...(optionalTextFrom(raw.buy_base_price_path) === undefined
    ? {}
    : { buyBasePricePath: optionalTextFrom(raw.buy_base_price_path) }),
  toleranceBps: Number(raw.tolerance_bps),
  feeBps: Number(raw.fee_bps),
  sellBaseFeeFlat: BigInt(String(raw.sell_base_fee_flat ?? 0)),
  buyBaseFeeFlat: BigInt(String(raw.buy_base_fee_flat ?? 0)),
  ...(raw.sell_base_fee_bps === null || raw.sell_base_fee_bps === undefined
    ? {}
    : { sellBaseFeeBps: Number(raw.sell_base_fee_bps) }),
  ...(raw.buy_base_fee_bps === null || raw.buy_base_fee_bps === undefined
    ? {}
    : { buyBaseFeeBps: Number(raw.buy_base_fee_bps) }),
  sellBase: boundsFrom(raw.sell_base_min, raw.sell_base_max),
  buyBase: boundsFrom(raw.buy_base_min, raw.buy_base_max),
  symbol: raw.symbol === null || raw.symbol === undefined ? null : String(raw.symbol),
  servesOffer: Number(raw.serves_offer ?? 0) === 1,
  servesRfq: Number(raw.serves_rfq ?? 1) === 1,
  rfqSellBase: Number(raw.rfq_sell_base ?? 1) === 1,
  rfqBuyBase: Number(raw.rfq_buy_base ?? 1) === 1,
  carrierMode: carrierModeFrom(raw.carrier_mode),
  enabled: Number(raw.enabled) === 1,
  createdAt: Number(raw.created_at),
  updatedAt: Number(raw.updated_at),
})

/**
 * Beside the swap database, never inside it — the same suffixing rule
 * `onchainDbPath`/`receiveDbPath` in `src/cli.ts` use, including the
 * extensionless case, so all five database paths are derived identically.
 */
export const adminDbPath = (swapDbPath: string): string =>
  swapDbPath.endsWith('.sqlite') ? swapDbPath.replace(/\.sqlite$/, '-admin.sqlite') : `${swapDbPath}-admin`

/** DROPPED, not altered: `amount_sats` is NOT NULL, so ADD COLUMN still fails every insert. */
const dropLegacyApprovals = async (driver: SqlDriver): Promise<void> => {
  let columns: { name: string }[]
  try {
    columns = await driver.all<{ name: string }>(sql.approvalColumns)
  } catch {
    // A driver that cannot answer the pragma leaves the table alone rather than
    // failing the boot: `d1Driver` is a SqlDriver too, and this runs at startup.
    return
  }
  if (columns.some((column) => column.name === 'amount_sats')) {
    await driver.exec(sql.dropApprovals)
  }
}
export class AdminStore {
  private repaired: readonly string[] = []
  private seeded: readonly string[] = []

  private constructor(
    private readonly driver: SqlDriver,
    private readonly now: () => number,
  ) {}

  /** One operator-readable sentence per row the boot repair touched; empty on a healthy file. */
  get repairedServing(): readonly string[] {
    return this.repaired
  }

  /** One sentence per config-document market this boot created, or could not. */
  get seededMarkets(): readonly string[] {
    return this.seeded
  }

  /**
   * `seed` absent means do not consult the ENVIRONMENT and do not mark. It does
   * NOT mean "no writes": `exec(SCHEMA)` and `migrate()` run on every opener.
   */
  static async open(
    driver: SqlDriver | string,
    now: () => number = nowSeconds,
    seed?: ServingSeed,
  ): Promise<AdminStore> {
    const store = new AdminStore(typeof driver === 'string' ? betterSqliteDriver(driver) : driver, now)
    await dropLegacyApprovals(store.driver)
    await store.driver.exec(sql.SCHEMA)
    await store.migrate()
    // MUST stay: the symbol index names a column the ALTER loop adds, so SCHEMA cannot carry it.
    await store.driver.exec(sql.MIGRATED_SCHEMA)
    if (seed) await store.seedServing(seed)
    // AFTER the seed, and unconditional: a pre-upgrade row is old, not unhealthy,
    // and judging one before the seed resolves it reports a repair it overwrites.
    await store.repairServing()
    // After the repair, so a symbol it derives for an old row is held before a document market can claim it.
    if (seed?.markets?.length) await store.seedMarkets(seed.markets)
    return store
  }

  /**
   * Create each document market ONCE, by its own marker: never over a row the console holds, and never again
   * after the console deletes it. A symbol another row holds leaves it unmarked, so the next boot says so again.
   */
  private async seedMarkets(markets: readonly AssetMarketConfig[]): Promise<void> {
    const notes: string[] = []
    for (const market of markets) {
      const key = assetMarketKey(market.base, market.quote)
      const marker = `market-seed:${key}`
      // Every read inside the write: another opener may have made the marker, the pair or the symbol meanwhile.
      await this.driver.transaction(async () => {
        if (await this.driver.get(sql.migrationByName, [marker])) return
        if ((await this.getMarket(key)) === null) {
          const held = (await this.listMarkets()).find((row) => market.symbol !== null && row.symbol === market.symbol)
          if (held) {
            notes.push(`${key}: not created from the config document; ${held.marketKey} holds symbol ${market.symbol}`)
            return
          }
          await this.putMarket(market)
          await this.recordAction({
            action: 'market-seed',
            target: key,
            params: JSON.stringify(withoutMarketFeedUrls(assetMarketJson(market))),
            outcome: 'ok',
            detail: 'created from the config document',
          })
          notes.push(`${key}: created from the config document`)
        }
        await this.driver.run(sql.markMigrationDoneOnce, [marker, this.now()])
      })
    }
    this.seeded = notes
  }

  /**
   * Read the environment into the rows, ONCE. The marker is explicit (every
   * candidate signal in the data is a supported state) and written in the SAME
   * transaction, so no crash half-seeds rows beneath a marker saying they are
   * done. `carrier_mode` is left out: `inherit` IS the environment's answer.
   */
  private async seedServing(seed: ServingSeed): Promise<void> {
    const done = await this.driver.get(sql.migrationByName, [MARKET_SERVING_SEED])
    if (done) return
    const rows = await this.listMarkets()
    const taken = new Set<string>()
    await this.driver.transaction(async () => {
      for (const row of rows) {
        const serving = servingFor(row, seed, taken)
        if (serving.symbol !== null) taken.add(serving.symbol)
        await this.driver.run(sql.seedMarketServing, [
          serving.symbol,
          serving.servesOffer ? 1 : 0,
          serving.servesRfq ? 1 : 0,
          serving.rfqSellBase ? 1 : 0,
          serving.rfqBuyBase ? 1 : 0,
          row.marketKey,
        ])
      }
      await this.driver.run(sql.markMigrationDone, [MARKET_SERVING_SEED, this.now()])
    })
  }

  private async migrate(): Promise<void> {
    const raced = new Set<string>()
    for (;;) {
      try {
        for (const [table, columns] of sql.MIGRATIONS) await addColumns(this.driver, table, columns)
        const columns = await this.driver.all<{ name: string }>(sql.withdrawalColumns)
        if (!columns.some(({ name }) => name === 'asset_amount')) await this.driver.exec(sql.addWithdrawalAssetAmount)
        return
      } catch (error) {
        // Another opener can win between PRAGMA and ALTER. Recheck the schema once per contested column.
        const column = error instanceof Error && /^duplicate column name: (\w+)$/.exec(error.message)?.[1]
        if (!column || raced.has(column)) throw error
        raced.add(column)
      }
    }
  }

  /**
   * Make every row's serving fields internally coherent, whatever wrote them.
   * NOT marker-gated and NOT env-gated, unlike `seedServing`: `serves_rfq = 1`
   * beside a NULL symbol is unreachable through `validateAssetMarket`, so it
   * means only that a binary predating these columns INSERTed the row, which a
   * rollback allows long after the marker was written. Throwing instead would
   * be a permanent boot failure fixable only by hand SQL. Each row's repair is
   * independent and idempotent, so no transaction wraps them.
   * A row this fails closed STOPS quoting: `assetRfqMarketsFrom` drops it on
   * `servesRfq`. The notes record what was written to the row, so an operator
   * can see exactly what the boot touched.
   */
  private async repairServing(): Promise<void> {
    const rows = await this.listMarkets()
    const taken = new Set(rows.flatMap((row) => (row.symbol === null ? [] : [row.symbol])))
    const notes: string[] = []
    for (const row of rows) {
      if (!row.servesRfq) continue
      const legacyAssetId = row.base === null || row.quote === null ? (row.base ?? row.quote) : null
      const close = (why: string): void => void notes.push(`${row.marketKey}: ${why}; wrote serves_rfq = 0 to the row.`)
      if (!row.rfqSellBase && !row.rfqBuyBase) {
        close('both RFQ directions are closed')
      } else if (row.symbol !== null) continue
      else if (legacyAssetId === null) close('no symbol stored for this pair')
      else {
        const symbol = rfqSymbolFor(legacyAssetId)
        // Fail-OPEN, and only here: this is the symbol `assetRfqMarketsFrom` already derives for an un-named asset.
        if (taken.has(symbol)) close(`symbol ${symbol} is already carried by another market`)
        else {
          taken.add(symbol)
          notes.push(
            `${row.marketKey}: no symbol stored; wrote symbol = ${symbol} to the row, the stem an older binary ` +
              `served when the config named no asset for it.`,
          )
          await this.driver.run(sql.setMarketSymbol, [symbol, row.marketKey])
          continue
        }
      }
      await this.driver.run(sql.closeMarketRfq, [row.marketKey])
    }
    this.repaired = notes
  }

  async close(): Promise<void> {
    await this.driver.close()
  }

  /** Every override, as raw strings. Interpreting them is `settings.ts`'s job. */
  async getOverrides(): Promise<Record<string, string>> {
    const rows = await this.driver.all<{ key: string; value: string }>(sql.allOverrides)
    return Object.fromEntries(rows.map((row) => [String(row.key), String(row.value)]))
  }

  /**
   * Set an override, or clear it with null.
   *
   * Clearing DELETES rather than storing an empty string, so "no override"
   * has exactly one representation and `getOverrides()` never hands the
   * layering code a value it has to special-case.
   */
  async setOverride(key: string, value: string | null): Promise<void> {
    if (value === null) {
      await this.driver.run(sql.deleteOverride, [key])
      return
    }
    await this.driver.run(sql.upsertOverride, [key, value, this.now()])
  }

  async setOverrideWithAudit(key: string, value: string | null, entry: AuditEntry): Promise<void> {
    await this.driver.transaction(async () => {
      await this.setOverride(key, value)
      await this.recordAction(entry)
    })
  }

  /** The console's own state put back to what the config implies, in one transaction with its audit row. */
  async revertToConfig(
    serving: readonly { marketKey: string; fields: ServingFields }[],
    overrideKeys: readonly string[],
    entry: AuditEntry,
  ): Promise<void> {
    await this.driver.transaction(async () => {
      // Symbols first, all of them: a symbol moving between rows would otherwise meet itself in the unique index.
      for (const { marketKey } of serving) {
        await this.driver.run(sql.clearMarketSymbol, [marketKey])
      }
      for (const { marketKey, fields } of serving) {
        await this.driver.run(sql.revertMarketServing, [
          fields.symbol,
          fields.servesOffer ? 1 : 0,
          fields.servesRfq ? 1 : 0,
          fields.rfqSellBase ? 1 : 0,
          fields.rfqBuyBase ? 1 : 0,
          this.now(),
          marketKey,
        ])
      }
      for (const key of overrideKeys) await this.setOverride(key, null)
      await this.recordAction(entry)
    })
  }

  /**
   * Every configured market, disabled ones included.
   *
   * Ordered by key so two reads of an unchanged table answer identically — the
   * console lists these and a set that reshuffles between polls is unreadable.
   *
   * NOT validated here. The store's job is what is on disk; deciding whether a
   * row is one this solver may act on belongs to `assetMarketConfig.ts`, and
   * putting it here would leave a bad row unreadable and therefore
   * un-deletable from the console.
   */
  async listMarkets(): Promise<AssetMarketRow[]> {
    const rows = await this.driver.all<MarketRaw>(sql.allMarkets)
    return rows.map(marketFrom)
  }

  async getMarket(marketKey: string): Promise<AssetMarketRow | null> {
    const rows = await this.driver.all<MarketRaw>(sql.marketByKey, [marketKey])
    return rows[0] ? marketFrom(rows[0]) : null
  }

  /**
   * Insert or replace one market, filed under the key its own legs derive.
   *
   * UPSERT rather than separate create and update, because the key is derived:
   * an operator re-submitting a pair they already have is editing it, and there
   * is no third thing that could mean. `created_at` survives an edit — a market
   * edited today is not a market added today, and the audit question an
   * operator asks of this table is "how long have we been trading this pair".
   */
  async putMarket(market: AssetMarketConfig): Promise<AssetMarketRow> {
    const key = assetMarketKey(market.base, market.quote)
    const at = this.now()
    await this.driver.run(sql.upsertMarket, [
      key,
      market.base,
      market.quote,
      market.baseDecimals,
      market.quoteDecimals,
      market.feedUrl,
      market.pricePath,
      market.sellBaseFeedUrl ?? null,
      market.sellBasePricePath ?? null,
      market.buyBaseFeedUrl ?? null,
      market.buyBasePricePath ?? null,
      // Older binaries edit the feed columns independently of these declarations.
      market.feedPublic === true ? market.feedUrl : null,
      market.sellBaseFeedPublic === true ? (market.sellBaseFeedUrl ?? null) : null,
      market.buyBaseFeedPublic === true ? (market.buyBaseFeedUrl ?? null) : null,
      market.toleranceBps,
      market.feeBps,
      String(market.sellBaseFeeFlat ?? 0n),
      String(market.buyBaseFeeFlat ?? 0n),
      market.sellBaseFeeBps ?? null,
      market.buyBaseFeeBps ?? null,
      // Decimal strings, per the note on `boundsFrom`. `null` for both halves
      // when the direction inherits the deployment-wide pair.
      market.sellBase === null ? null : String(market.sellBase.min),
      market.sellBase === null ? null : String(market.sellBase.max),
      market.buyBase === null ? null : String(market.buyBase.min),
      market.buyBase === null ? null : String(market.buyBase.max),
      market.enabled ? 1 : 0,
      market.symbol ?? null,
      market.servesOffer ? 1 : 0,
      market.servesRfq ? 1 : 0,
      market.rfqSellBase ? 1 : 0,
      market.rfqBuyBase ? 1 : 0,
      market.carrierMode,
      at,
      at,
      Number(market.feedPublic !== undefined),
      Number(market.sellBaseFeedPublic !== undefined),
      Number(market.buyBaseFeedPublic !== undefined),
    ])
    // Read back rather than returned from the argument: `created_at` is the
    // ORIGINAL insert's on an edit, and echoing `at` would report a market as
    // added at the moment its spread was last nudged.
    const row = await this.getMarket(key)
    if (!row) throw new Error(`market ${key} vanished immediately after being written`)
    return row
  }

  /** True when a row was removed, false when the key named nothing. */
  async deleteMarket(marketKey: string): Promise<boolean> {
    const before = await this.getMarket(marketKey)
    if (!before) return false
    await this.driver.run(sql.deleteMarket, [marketKey])
    return true
  }

  async recordBalanceCheckpoint(entry: Omit<BalanceCheckpoint, 'id'>): Promise<BalanceCheckpoint | undefined> {
    const row = await this.driver.get<{ id: number }>(sql.insertBalanceCheckpoint, [
      entry.scope,
      entry.totalSats === null ? 0 : 1,
      JSON.stringify(entry),
      // A null total lets a failed read be logged even if a newer complete sample won the race.
      entry.totalSats,
      entry.scope,
      entry.previousId,
    ])
    return row && { ...entry, id: row.id }
  }

  async latestCompleteBalanceCheckpoint(scope: string): Promise<BalanceCheckpoint | undefined> {
    const row = await this.driver.get<{ id: number; snapshot: string }>(sql.latestCompleteBalanceCheckpoint, [scope])
    return row ? { ...JSON.parse(row.snapshot), id: row.id } : undefined
  }

  async *completeBalanceCheckpointsBetween(
    scope: string,
    after: number,
    before: number,
  ): AsyncGenerator<BalanceCheckpoint> {
    const limit = 64
    while (after < before) {
      const rows = await this.driver.all<{ id: number; snapshot: string }>(sql.completeBalanceCheckpointsBetween, [
        scope,
        after,
        before,
        limit,
      ])
      for (const row of rows) {
        yield { ...JSON.parse(row.snapshot), id: row.id }
        after = row.id
      }
      if (rows.length < limit) return
    }
  }

  async latestBalanceCheckpoint(scope: string): Promise<BalanceCheckpoint | undefined> {
    const row = await this.driver.get<{ id: number; snapshot: string }>(sql.latestBalanceCheckpoint, [scope])
    return row ? { ...JSON.parse(row.snapshot), id: row.id } : undefined
  }

  async previousBalanceReportCheckpoint(scope: string): Promise<BalanceCheckpoint | undefined> {
    const row = await this.driver.get<{ id: number; snapshot: string }>(sql.previousBalanceReportCheckpoint, [scope])
    return row ? { ...JSON.parse(row.snapshot), id: row.id } : undefined
  }

  async markBalanceReportCheckpoint(id: number): Promise<void> {
    await this.driver.run(sql.markBalanceReportCheckpoint, [id])
  }

  async listBalanceCheckpoints(scope: string, limit = 100): Promise<BalanceCheckpoint[]> {
    const rows = await this.driver.all<{ id: number; snapshot: string }>(sql.listBalanceCheckpoints, [scope, limit])
    return rows.map((row) => ({ ...JSON.parse(row.snapshot), id: row.id }))
  }

  async recordAction(entry: AuditEntry): Promise<void> {
    await this.driver.run(sql.insertAction, [
      this.now(),
      entry.action,
      entry.target,
      entry.params,
      entry.outcome,
      entry.detail,
      entry.revision ?? null,
    ])
  }

  async createOperatorWithdrawal(input: {
    id: string
    scope: string
    source: string
    address: string
    amountSats: number
    asset?: OperatorWithdrawal['asset']
  }): Promise<OperatorWithdrawal> {
    for (const field of ['id', 'scope', 'source', 'address'] as const) {
      if (!input[field]) throw new Error(`operator withdrawal ${field} is required`)
    }
    nonnegativeSats(input.amountSats, 'operator withdrawal amount')
    if (input.amountSats === 0) throw new Error('operator withdrawal amount must be positive')
    const at = this.now()
    await this.driver.run(sql.insertOperatorWithdrawal, [
      input.id,
      input.scope,
      input.source,
      input.address,
      String(input.amountSats),
      input.asset?.assetId ?? null,
      input.asset?.amount ?? null,
      'preparing',
      at,
      at,
    ])
    const row = await this.getOperatorWithdrawal(input.id)
    if (!row) throw new Error('operator withdrawal insert returned no row')
    return row
  }

  async getOperatorWithdrawal(id: string): Promise<OperatorWithdrawal | undefined> {
    const row = await this.driver.get<Record<string, string | number | null>>(sql.operatorWithdrawalById, [id])
    return row ? operatorWithdrawalFrom(row) : undefined
  }

  async pendingWithdrawalInputs(scope: string): Promise<Set<string>> {
    const rows = await this.driver.all<{ outpoint: string }>(sql.pendingWithdrawalInputs, [scope])
    return new Set(rows.map((row) => row.outpoint))
  }

  async transitionOperatorWithdrawal(
    id: string,
    from: OperatorWithdrawalState,
    to: OperatorWithdrawalState,
    data: {
      feeSats?: number
      reference?: string
      assetInput?: string
      btcInput?: string
      additionalInputs?: readonly string[]
    } = {},
  ): Promise<OperatorWithdrawal> {
    if (!operatorWithdrawalTransitions[from].includes(to))
      throw new Error(`invalid operator withdrawal transition ${from} -> ${to}`)
    if (data.feeSats !== undefined) nonnegativeSats(data.feeSats, 'operator withdrawal fee')
    const previous = await this.getOperatorWithdrawal(id)
    if (!previous || previous.state !== from) throw new Error(`operator withdrawal ${id} is not ${from}`)
    if (data.assetInput !== undefined && (!previous.asset || to !== 'sending' || !data.assetInput))
      throw new Error('an input can only be recorded when sending an asset withdrawal')
    if (data.btcInput !== undefined && (previous.asset || to !== 'sending' || !data.btcInput))
      throw new Error('a BTC input can only be recorded when sending a BTC withdrawal')
    const input = data.assetInput ?? data.btcInput
    if (data.additionalInputs?.length && !input) throw new Error('additional withdrawal inputs require a primary input')
    // On completion json_each(NULL) is empty, so the withdrawal cannot conflict with its own claim.
    const inputs = input ? JSON.stringify([input, ...(data.additionalInputs ?? [])]) : null
    const feeSats = data.feeSats ?? previous.feeSats
    const reference = data.reference ?? previous.reference
    if (to === 'sent' && (feeSats === null || !reference))
      throw new Error('sent operator withdrawal requires fee and transaction reference')
    // A failed readback must roll back 'sending' before the payment callback can reject.
    return this.driver.transaction(async () => {
      const result = await this.driver.run(sql.transitionOperatorWithdrawal, [
        // Older checkpoint writers retire 'sent' on BTC evidence alone. Keep asset payments pending for them.
        to === 'sent' && previous.asset ? 'asset_sent' : to,
        feeSats === null ? null : String(feeSats),
        reference,
        data.assetInput ?? previous.assetInput ?? null,
        data.btcInput ?? previous.btcInput ?? null,
        inputs,
        this.now(),
        id,
        from,
        previous.scope,
        inputs,
      ])
      const row = await this.getOperatorWithdrawal(id)
      if (!row) throw new Error(`operator withdrawal ${id} vanished during transition`)
      if (result.changes !== 1) {
        if (row.state !== from) throw new Error(`operator withdrawal ${id} changed from ${from} to ${row.state}`)
        throw new Error(`an input for operator withdrawal ${id} is already reserved`)
      }
      return row
    })
  }

  /** Keeps sending/uncertain rows reachable even when they predate `since`. */
  async listOperatorWithdrawals(
    scope: string,
    since: number,
    view: 'checkpoint' | 'reconciliation' = 'checkpoint',
  ): Promise<OperatorWithdrawal[]> {
    if (!scope) throw new Error('operator withdrawal scope is required')
    if (!Number.isSafeInteger(since) || since < 0) throw new Error('operator withdrawal cursor must be non-negative')
    const showWalletPending = view === 'reconciliation'
    const rows = await this.driver.all<Record<string, string | number | null>>(
      showWalletPending ? sql.reconciliationWithdrawals : sql.listOperatorWithdrawals,
      showWalletPending ? [scope, since, scope] : [scope, since],
    )
    return rows.map(operatorWithdrawalFrom)
  }

  /**
   * Idempotent; answers whether the row was NEW, which is what stops the
   * notifier firing once per tick. `DO NOTHING` so a re-record cannot move
   * `requested_at` — its age is the operator's remaining window.
   */
  async recordApprovalRequest(request: SwapApprovalRequest): Promise<boolean> {
    const result = await this.driver.run(sql.insertApprovalRequest, [
      request.swapId,
      request.corridor,
      request.assetId,
      request.amount.toString(),
      this.now(),
    ])
    return result.changes === 1
  }

  /**
   * False when there was nothing to approve: an operator cannot pre-authorise an
   * id the gate never held, which is the one way this table could wave a swap
   * through before anyone saw it.
   */
  async approveSwap(swapId: string): Promise<boolean> {
    const result = await this.driver.run(sql.approveSwap, [this.now(), swapId])
    return result.changes === 1
  }

  /** THROWS on a sick database rather than answering false — the caller turns that into a HOLD. */
  async isSwapApproved(swapId: string): Promise<boolean> {
    const row = await this.driver.get<{ approved_at: number | null }>(sql.swapApprovedAt, [swapId])
    return row !== undefined && row !== null && row.approved_at !== null
  }

  /** Nothing in the notifier reads this anymore. Zero stays distinct from absent. */
  async getLastAnnouncedBalance(): Promise<number | null> {
    const row = await this.driver.get<{ value: string }>(sql.notifyStateByKey, [LAST_BALANCE_KEY])
    if (row === undefined || row === null) return null
    const value = Number(row.value)
    return Number.isFinite(value) ? value : null
  }

  async setLastAnnouncedBalance(sats: number): Promise<void> {
    await this.driver.run(sql.upsertNotifyState, [LAST_BALANCE_KEY, String(sats), this.now()])
  }

  /** What is waiting on a human, oldest first — the order they should be answered in. */
  async listPendingApprovals(): Promise<SwapApprovalRow[]> {
    const rows = await this.driver.all<Record<string, string | number | null>>(sql.pendingApprovals)
    return rows.map((row) => ({
      swapId: String(row.swap_id),
      corridor: String(row.corridor),
      assetId: row.asset_id === null || row.asset_id === undefined ? null : String(row.asset_id),
      amount: BigInt(String(row.amount)),
      requestedAt: Number(row.requested_at),
    }))
  }

  async resolveStuck(corridor: string, swapId: string, note: string): Promise<void> {
    await this.driver.run(sql.upsertStuckResolution, [corridor, swapId, note, this.now()])
  }

  async listStuckResolutions(): Promise<StuckResolution[]> {
    const rows = await this.driver.all<Record<string, string | number>>(sql.stuckResolutions)
    return rows.map((row) => ({
      corridor: String(row.corridor),
      swapId: String(row.swap_id),
      note: String(row.note),
      resolvedAt: Number(row.resolved_at),
    }))
  }

  /**
   * Newest first. The `id` tie-break matters: several actions can land in the
   * same second, and an operator reading a refund followed by its retry needs
   * them in the order they happened.
   */
  async listActions(limit = 200): Promise<AuditRow[]> {
    const rows = await this.driver.all<Record<string, string | number | null>>(sql.listActions, [limit])
    return rows.map((row) => ({
      id: Number(row.id),
      at: Number(row.at),
      action: String(row.action),
      target: row.target === null ? null : String(row.target),
      params: String(row.params),
      outcome: String(row.outcome) as 'ok' | 'error',
      detail: row.detail === null ? null : String(row.detail),
      revision: row.revision === null ? null : String(row.revision),
    }))
  }
}
