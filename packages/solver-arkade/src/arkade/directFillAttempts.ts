import type { SQLExecutor } from '@arkade-os/sdk/repositories/sqlite'
import { messageOf } from '@arkade-os/solver-core/util/poll.js'
import { hex } from '@scure/base'
import type { ReservationLedger, ReleaseReservation } from './reservations.js'
import {
  validateDirectFillGraph,
  validateDirectFillConflict,
  validateDirectFillFundingAssets,
  type DirectFillGraph,
} from './directFillGraph.js'

export interface DirectFillParent {
  kind: 'offer' | 'rfq' | 'standalone'
  id: string
}

export interface DirectFillOutpoint {
  txid: string
  vout: number
}

export interface DirectFillFunding extends DirectFillOutpoint {
  value: number
  script: string
  assets: { assetId: string; amount: string }[]
}

export interface DirectFillAttempt {
  key: string
  parent: DirectFillParent
  deposit: DirectFillOutpoint
  offerPkScript: string
  funding: DirectFillFunding[]
  proceedsScript: string
  createdAt: number
  /** `rejected`: arkd refused the recorded graph, so it can never land. */
  phase: 'prepared' | 'submitting' | 'cancelling' | 'settled' | 'cancelled' | 'abandoned' | 'rejected'
  graph?: DirectFillGraph
  conflict?: DirectFillGraph
  outcomeTxid?: string
  acknowledged: boolean
}

/**
 * The journal's wallet identity: WHOSE rows these are, over a CANONICAL endpoint, since respelling
 * the same arkd would orphan the rows the startup scan has to find. Deliberately NOT arkd's active
 * signer, which rotates under a wallet that has not moved.
 */
export const directFillWalletIdentity = (operatorUrl: string, walletKey: Uint8Array): string => {
  const url = new URL(operatorUrl.trim())
  const endpoint = `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}${url.search}`
  return `${endpoint}:${hex.encode(walletKey)}`
}

/** Exported so a reader looking a parent up cannot spell its row differently from the writer. */
export const directFillKeyOf = (parent: DirectFillParent): string => `${parent.kind}:${parent.id}`
const keyOf = directFillKeyOf
// Key order matters and holds: each side is a stored body's JSON.parse, or the object that body was stringified from.
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const TXID = /^[0-9a-f]{64}$/
const P2TR = /^5120[0-9a-f]{64}$/
const proceedsOf = (body: string): unknown => {
  try {
    return (JSON.parse(body) as { proceedsScript?: unknown } | null)?.proceedsScript
  } catch {
    return undefined
  }
}
const outpointValid = (coin: DirectFillOutpoint): boolean =>
  typeof coin?.txid === 'string' && TXID.test(coin.txid) && Number.isSafeInteger(coin.vout) && coin.vout >= 0

interface AttemptRow {
  id: string
  wallet_identity: string
  deposit: string
  acknowledged: number
  body: string
}

export class DirectFillAttempts {
  private readonly pins = new Map<string, ReleaseReservation>()
  private readonly active = new Set<string>()
  private readonly damaged = new Map<string, string>()
  private readonly owned: Set<string>
  private unread?: string

  private constructor(
    private readonly db: SQLExecutor,
    private readonly reservations: ReservationLedger,
    private readonly walletIdentity: string,
    proceedsScript: string,
    private readonly now: () => number,
    private readonly walletScripts?: () => Promise<readonly string[]>,
  ) {
    this.owned = new Set([proceedsScript])
  }

  /**
   * `walletScripts`: every script the wallet holds, past ones included. Its address can change
   * while it is open (a signer rotation, an executor watch), and a row may name any of them: the
   * proceeds script is where a conflict sends the pinned coins, so it must stay the wallet's own.
   */
  static async open(
    db: SQLExecutor,
    reservations: ReservationLedger,
    walletIdentity: string,
    proceedsScript: string,
    now: () => number = () => Math.floor(Date.now() / 1000),
    walletScripts?: () => Promise<readonly string[]>,
  ): Promise<DirectFillAttempts> {
    await db.run(`CREATE TABLE IF NOT EXISTS direct_fill_attempt (
      id TEXT PRIMARY KEY, wallet_identity TEXT NOT NULL, deposit TEXT NOT NULL,
      acknowledged INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL)`)
    await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS direct_fill_deposit_hold
      ON direct_fill_attempt(wallet_identity, deposit) WHERE acknowledged = 0`)
    if (!P2TR.test(proceedsScript)) throw new Error('direct fill requires the current wallet P2TR script')
    const store = new DirectFillAttempts(db, reservations, walletIdentity, proceedsScript, now, walletScripts)
    // A `prepared` row is left to the recovery sweep: a one-shot opening this file may sit beside a live fill.
    for (const attempt of await store.list()) store.pin(attempt)
    return store
  }

  /** Re-reads the wallet's scripts for one this store has not seen. A failed read leaves the row refused, saying why. */
  private async learn(script: unknown): Promise<void> {
    this.unread = undefined
    if (!this.walletScripts || typeof script !== 'string' || this.owned.has(script)) return
    try {
      for (const held of await this.walletScripts()) if (P2TR.test(held)) this.owned.add(held)
    } catch (error) {
      this.unread = messageOf(error)
    }
  }

  private parse(row: AttemptRow): DirectFillAttempt {
    const attempt = JSON.parse(row.body) as DirectFillAttempt
    if (
      row.wallet_identity !== this.walletIdentity ||
      !attempt ||
      !['offer', 'rfq', 'standalone'].includes(attempt.parent?.kind) ||
      typeof attempt.parent.id !== 'string' ||
      !attempt.parent.id ||
      attempt.key !== keyOf(attempt.parent) ||
      row.id !== attempt.key ||
      !outpointValid(attempt.deposit) ||
      row.deposit !== `${attempt.deposit.txid}:${attempt.deposit.vout}` ||
      !Array.isArray(attempt.funding) ||
      attempt.funding.length === 0 ||
      !attempt.funding.every(outpointValid) ||
      !attempt.funding.every(
        (coin) =>
          Number.isSafeInteger(coin.value) &&
          coin.value > 0 &&
          /^(?:[0-9a-f]{2})+$/.test(coin.script) &&
          Array.isArray(coin.assets) &&
          coin.assets.every((asset) => /^[0-9a-f]{68}$/.test(asset.assetId) && /^[1-9][0-9]*$/.test(asset.amount)) &&
          new Set(coin.assets.map((asset) => asset.assetId)).size === coin.assets.length,
      ) ||
      new Set(attempt.funding.map((coin) => `${coin.txid}:${coin.vout}`)).size !== attempt.funding.length ||
      !/^(?:[0-9a-f]{2})+$/.test(attempt.offerPkScript) ||
      !this.owned.has(attempt.proceedsScript) ||
      !Number.isSafeInteger(attempt.createdAt) ||
      attempt.createdAt < 0 ||
      !['prepared', 'submitting', 'cancelling', 'settled', 'cancelled', 'abandoned', 'rejected'].includes(
        attempt.phase,
      ) ||
      typeof attempt.acknowledged !== 'boolean' ||
      Number(attempt.acknowledged) !== row.acknowledged
    ) {
      const unread =
        this.unread && !this.owned.has(attempt?.proceedsScript) ? `: wallet scripts unreadable: ${this.unread}` : ''
      throw new Error(`invalid direct fill journal row ${row.id}${unread}`)
    }
    if (!['prepared', 'abandoned'].includes(attempt.phase)) {
      if (!attempt.graph) throw new Error(`direct fill ${row.id} has no committed graph`)
      const built = validateDirectFillGraph(attempt.graph, [attempt.deposit, ...attempt.funding])
      validateDirectFillFundingAssets(attempt.graph, attempt.funding)
      if (hex.encode(built.checkpoints[0]!.getInput(0).witnessUtxo!.script) !== attempt.offerPkScript) {
        throw new Error(`direct fill ${row.id} deposit script changed`)
      }
      for (const [index, coin] of attempt.funding.entries()) {
        const witness = built.checkpoints[index + 1]!.getInput(0).witnessUtxo!
        if (witness.amount !== BigInt(coin.value) || hex.encode(witness.script) !== coin.script) {
          throw new Error(`direct fill ${row.id} funding commitment changed`)
        }
      }
    }
    if (['cancelling', 'cancelled'].includes(attempt.phase) && !attempt.conflict) {
      throw new Error(`direct fill ${row.id} has no committed conflict`)
    }
    if (attempt.conflict) validateDirectFillConflict(attempt.conflict, attempt.funding, attempt.proceedsScript)
    if (
      ['prepared', 'abandoned'].includes(attempt.phase) &&
      (attempt.graph || attempt.conflict || attempt.outcomeTxid)
    ) {
      throw new Error(`direct fill ${row.id} has graph evidence before submission`)
    }
    if (['settled', 'cancelled'].includes(attempt.phase) && !TXID.test(attempt.outcomeTxid ?? '')) {
      throw new Error(`direct fill ${row.id} has no proven outcome`)
    }
    if (attempt.phase === 'rejected' && (attempt.conflict || attempt.outcomeTxid)) {
      throw new Error(`direct fill ${row.id} was rejected but records an outcome`)
    }
    if (
      attempt.phase === 'settled' &&
      attempt.outcomeTxid !== validateDirectFillGraph(attempt.graph!, [attempt.deposit, ...attempt.funding]).txid
    ) {
      throw new Error(`direct fill ${row.id} outcome differs from original graph`)
    }
    if (
      attempt.phase === 'cancelled' &&
      attempt.outcomeTxid !==
        validateDirectFillConflict(attempt.conflict!, attempt.funding, attempt.proceedsScript).txid
    ) {
      throw new Error(`direct fill ${row.id} outcome differs from conflict graph`)
    }
    if (attempt.acknowledged && !['settled', 'cancelled', 'abandoned', 'rejected'].includes(attempt.phase)) {
      throw new Error(`direct fill ${row.id} acknowledged before resolution`)
    }
    return attempt
  }

  async read(key: string): Promise<DirectFillAttempt | undefined> {
    const row = await this.db.get<AttemptRow>('SELECT * FROM direct_fill_attempt WHERE id = ?', [key])
    if (!row) return undefined
    await this.learn(proceedsOf(row.body))
    // Pinned wherever it is read: a prepare that lost its read-back left a durable row unpinned.
    const attempt = this.parse(row)
    this.pin(attempt)
    return attempt
  }

  /** {@link read} after a failed write, keeping both errors if it fails too. */
  private readBack(key: string, error: unknown): Promise<DirectFillAttempt | undefined> {
    return this.read(key).catch((unread: unknown) => {
      throw new AggregateError([error, unread], `${messageOf(error)}; its read-back also failed: ${messageOf(unread)}`)
    })
  }

  async list(): Promise<DirectFillAttempt[]> {
    for (const [key, release] of this.pins) {
      const row = await this.db.get<AttemptRow>('SELECT * FROM direct_fill_attempt WHERE id = ?', [key])
      if (this.pins.get(key) !== release) continue
      if (!row) throw new Error(`direct fill ${key} pinned journal row vanished`)
      if (row.acknowledged !== 1) continue
      await this.learn(proceedsOf(row.body))
      // NOT the column alone: a damaged row keeps its pin, and the scan below never reads this one.
      try {
        this.parse(row)
      } catch (error) {
        this.damaged.set(key, error instanceof Error ? error.message : String(error))
        continue
      }
      release()
      this.pins.delete(key)
      this.damaged.delete(key)
    }
    const rows = await this.db.all<AttemptRow>('SELECT * FROM direct_fill_attempt WHERE acknowledged = 0 ORDER BY id')
    const attempts: DirectFillAttempt[] = []
    for (const row of rows) {
      await this.learn(proceedsOf(row.body))
      try {
        const attempt = this.parse(row)
        this.damaged.delete(row.id)
        attempts.push(attempt)
      } catch (error) {
        // ISOLATED, not fatal: one refused row stopped every other attempt — and the wallet opening.
        this.damaged.set(row.id, error instanceof Error ? error.message : String(error))
        this.pinDamaged(row)
      }
    }
    for (const attempt of attempts) this.pin(attempt)
    return attempts
  }

  /** What the validation refused, by row id; its inputs stay reserved. */
  invalid(): ReadonlyMap<string, string> {
    return this.damaged
  }

  /** Fails CLOSED when the body cannot name the inputs an unreadable attempt may have committed. */
  private pinDamaged(row: AttemptRow): void {
    if (this.pins.has(row.id)) return
    const funding = (JSON.parse(row.body) as DirectFillAttempt | null)?.funding
    if (!Array.isArray(funding) || funding.length === 0 || !funding.every(outpointValid)) {
      throw new Error(`direct fill ${row.id} is damaged beyond naming the inputs it holds`)
    }
    this.pins.set(row.id, this.reservations.reserve(funding))
  }

  private pin(attempt: DirectFillAttempt): void {
    if (!attempt.acknowledged && !this.pins.has(attempt.key)) {
      this.pins.set(attempt.key, this.reservations.reserve(attempt.funding))
    }
  }

  async prepare(
    input: Pick<DirectFillAttempt, 'parent' | 'deposit' | 'funding' | 'offerPkScript' | 'proceedsScript'>,
  ): Promise<DirectFillAttempt> {
    await this.learn(input.proceedsScript)
    const attempt: DirectFillAttempt = {
      ...input,
      key: keyOf(input.parent),
      phase: 'prepared',
      createdAt: this.now(),
      acknowledged: false,
    }
    this.parse({
      id: attempt.key,
      wallet_identity: this.walletIdentity,
      deposit: `${attempt.deposit.txid}:${attempt.deposit.vout}`,
      acknowledged: 0,
      body: JSON.stringify(attempt),
    })
    if (this.active.has(attempt.key)) throw new Error(`direct fill ${attempt.key} is already in flight`)
    this.active.add(attempt.key)
    try {
      const previous = await this.read(attempt.key)
      if (!previous) {
        await this.db.run('INSERT INTO direct_fill_attempt(id, wallet_identity, deposit, body) VALUES (?, ?, ?, ?)', [
          attempt.key,
          this.walletIdentity,
          `${attempt.deposit.txid}:${attempt.deposit.vout}`,
          JSON.stringify(attempt),
        ])
      } else {
        // A parent retries only past an attempt that provably sent nothing and has been closed.
        if (!previous.acknowledged || !['abandoned', 'rejected'].includes(previous.phase)) {
          throw new Error(`direct fill ${attempt.key} still holds an attempt in phase ${previous.phase}`)
        }
        // Another process may have closed the old row, so this one can still hold its pin.
        this.pins.get(attempt.key)?.()
        this.pins.delete(attempt.key)
        const replaced = await this.db.get<{ id: string }>(
          `UPDATE direct_fill_attempt SET deposit = ?, acknowledged = 0, body = ?
           WHERE id = ? AND acknowledged = 1 AND body = ? RETURNING id`,
          [
            `${attempt.deposit.txid}:${attempt.deposit.vout}`,
            JSON.stringify(attempt),
            attempt.key,
            JSON.stringify(previous),
          ],
        )
        if (!replaced) throw new Error(`direct fill ${attempt.key} changed while it was being retried`)
      }
      const stored = await this.read(attempt.key)
      if (!same(stored, attempt)) throw new Error(`direct fill ${attempt.key} critical write did not persist`)
      this.pin(attempt)
      return attempt
    } catch (error) {
      this.active.delete(attempt.key)
      const stored = await this.readBack(attempt.key, error)
      if (stored) this.pin(stored)
      throw error
    }
  }

  async change(expected: DirectFillAttempt, next: DirectFillAttempt): Promise<boolean> {
    if (expected.acknowledged) throw new Error('direct fill already acknowledged')
    const edges: Record<DirectFillAttempt['phase'], readonly DirectFillAttempt['phase'][]> = {
      prepared: ['submitting', 'abandoned'],
      submitting: ['cancelling', 'settled', 'rejected'],
      cancelling: ['settled', 'cancelled'],
      settled: [],
      cancelled: [],
      abandoned: [],
      rejected: [],
    }
    if (expected.phase !== next.phase && !edges[expected.phase].includes(next.phase)) {
      throw new Error(`illegal direct fill transition ${expected.phase} -> ${next.phase}`)
    }
    if (
      expected.key !== next.key ||
      !same(expected.parent, next.parent) ||
      !same(expected.deposit, next.deposit) ||
      !same(expected.funding, next.funding) ||
      expected.offerPkScript !== next.offerPkScript ||
      expected.proceedsScript !== next.proceedsScript ||
      expected.createdAt !== next.createdAt ||
      (expected.graph !== undefined && !same(expected.graph, next.graph)) ||
      (expected.conflict !== undefined && !same(expected.conflict, next.conflict))
    ) {
      throw new Error('direct fill immutable commitment changed')
    }
    const body = JSON.stringify(next)
    this.parse({
      id: next.key,
      wallet_identity: this.walletIdentity,
      deposit: `${next.deposit.txid}:${next.deposit.vout}`,
      acknowledged: Number(next.acknowledged),
      body,
    })
    const changed = await this.db.get<{ id: string }>(
      'UPDATE direct_fill_attempt SET body = ?, acknowledged = ? WHERE id = ? AND body = ? RETURNING id',
      [body, Number(next.acknowledged), expected.key, JSON.stringify(expected)],
    )
    if (!changed) return false
    if (!same(await this.read(next.key), next)) throw new Error(`direct fill ${next.key} CAS readback failed`)
    return true
  }

  finishInvocation(key: string): void {
    this.active.delete(key)
  }
  invocationActive(key: string): boolean {
    return this.active.has(key)
  }

  async acknowledge(expected: DirectFillAttempt): Promise<boolean> {
    const next = { ...expected, acknowledged: true }
    const release = this.pins.get(expected.key)
    try {
      if (!(await this.change(expected, next)) && !same(await this.read(expected.key), next)) return false
    } catch (error) {
      if (!same(await this.readBack(expected.key, error), next)) throw error
    }
    // Only this attempt's own pin: a retry during the await installed the replacement's, which it still holds.
    if (this.pins.get(expected.key) === release) {
      release?.()
      this.pins.delete(expected.key)
      // Neither scan revisits an acknowledged, unpinned row, so a refusal left here would stand for good.
      this.damaged.delete(expected.key)
    }
    return true
  }
}
