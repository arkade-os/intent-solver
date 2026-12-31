import { RowStateUnknown } from '@arkade-os/solver-next/domain/swap/error.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { OnchainSendSwapStore } from '@arkade-os/solver-corridors/db/onchainSwaps.js'
import { StaleSwap, SwapNotFound, RowUnreadable } from '@arkade-os/solver-next/domain/shared/error.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import type { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import { OnchainSendRepository } from '@arkade-os/solver-next/infrastructure/db/onchain_send_repository.js'
import { onchainSendQuote } from '../../application/support.js'
import { ref, SECRET, t } from '../../domain/support.js'
import { HISTORY_FAILED, withFailingHistory } from './historyFails.support.js'

const QUOTED_AT = 1_800_000_000
const HTLC_LOCKTIME = QUOTED_AT + 11_400
const MTP_LAG = 5_400
const DELAY = 34 * 512
const ID = SwapId.of('swap-1')
const HASH = Hashlock.ofPreimage(SECRET)
const EXPIRES_AT = QUOTED_AT + 500_000
const ADOPTED = Observation.locked({ units: 10_030n, reference: ref(`a:0:6030:${EXPIRES_AT},b:1:4000`) })
const FUNDED = Observation.locked({ reference: ref('fund:1') })

let now: number
let driver: SqlDriver
let store: OnchainSendSwapStore
let swaps: OnchainSendRepository

beforeEach(async () => {
  now = QUOTED_AT
  driver = betterSqliteDriver(':memory:')
  store = await OnchainSendSwapStore.open(driver, () => now)
  swaps = new OnchainSendRepository(driver, () => t(now))
  await store.insertQuote(onchainSendQuote(ID, HASH, QUOTED_AT))
})

afterEach(() => store.close())

const loaded = (): Promise<Swap> => swaps.load(ID)
const row = () => store.get(ID)
const history = async () => (await store.history(ID)).map(({ from, to }) => `${from} -> ${to}`)
const set = (columns: string) => driver.exec(`UPDATE send_onchain_swap SET ${columns}`)
const adopted = async (): Promise<Swap> => swaps.save((await loaded()).record('from', ADOPTED, t(now)))
const funding = async (): Promise<Swap> => swaps.save((await adopted()).startFill(t(now)))
const funded = async (): Promise<Swap> => swaps.save((await funding()).record('to', FUNDED, t(now)))
const refunding = async (): Promise<Swap> => swaps.save((await funded()).startRefund(t(now)))

describe('swaps kept in the send_onchain_swap table', () => {
  it('leaves the row as it was when its history cannot be written', async () => {
    const before = await row()
    const broken = new OnchainSendRepository(withFailingHistory(driver), () => t(now))
    const moved = (await broken.load(ID)).record('from', ADOPTED, t(now))
    await expect(broken.save(moved)).rejects.toThrow(HISTORY_FAILED)
    expect(await row()).toEqual(before)
  })

  it('loads a row in a state no code wrote as left to a person, and never writes over it', async () => {
    await driver.exec(`UPDATE send_onchain_swap SET state = 'archived'`)
    const swap = await swaps.load(ID)
    expect([swap.state, swap.outcomeReason]).toEqual(['stuck', Reason.legacyUnmapped('unknown row state: archived')])
    await expect(swaps.save(swap.halt(Reason.unexpectedError('touched')))).rejects.toBeInstanceOf(RowStateUnknown)
  })

  it('names the row when a value in it makes no swap, so a walk over the table can go on', async () => {
    await driver.exec(`UPDATE send_onchain_swap SET payment_hash = 'not-a-value'`)
    await expect(swaps.load(ID)).rejects.toBeInstanceOf(RowUnreadable)
  })

  it('throws SwapNotFound for an id the table does not hold', async () => {
    await expect(swaps.load(SwapId.of('nobody'))).rejects.toBeInstanceOf(SwapNotFound)
  })

  it('writes each step of a swap the client claims into the columns production reads it from', async () => {
    const locked = await adopted()
    expect(await row()).toMatchObject({
      state: 'funded',
      onchainLockupTxid: 'a',
      onchainLockupVout: 0,
      onchainLockupValue: 10_030,
      lockupOutpoints: JSON.stringify([
        { txid: 'a', vout: 0, value: 6_030, expiresAt: EXPIRES_AT },
        { txid: 'b', vout: 1, value: 4_000 },
      ]),
    })

    now += 10
    const started = await swaps.save(locked.startFill(t(now)))
    expect(await row()).toMatchObject({ state: 'funding_onchain', fundStartedAt: null, fundingTxid: null })

    const sent = await swaps.save(started.recordFact('to', 'funding', ref('fund:1')))
    expect(await row()).toMatchObject({ state: 'funding_onchain', fundingTxid: 'fund', fundingVout: 1 })

    const seen = await swaps.save(sent.record('to', FUNDED, t(now)))
    expect(await row()).toMatchObject({ state: 'awaiting_claim', fundingConfirmedAt: null, preimage: null })

    const paid = await swaps.save(seen.record('to', Observation.claimed({ preimage: SECRET }), t(now)))
    expect(await row()).toMatchObject({ state: 'claiming', preimage: SECRET, claimArkTxid: null })

    const settling = await swaps.save(paid.startSettle(t(now)))
    const partly = await swaps.save(settling.recordFact('from', 'claim', ref('claim-tx')))
    expect(await row()).toMatchObject({ state: 'claiming', claimArkTxid: 'claim-tx' })

    now += 5
    await swaps.save(partly.record('from', Observation.claimed({ reference: ref('claim-tx') }), t(now)))
    expect(await row()).toMatchObject({ state: 'claimed', claimArkTxid: 'claim-tx', updatedAt: now })
    expect(await history()).toEqual([
      'null -> quoted',
      'quoted -> funded',
      'funded -> funding_onchain',
      'funding_onchain -> awaiting_claim',
      'awaiting_claim -> claiming',
      'claiming -> claimed',
    ])
  })

  it('writes a refund of ours as refunding, and its txid once one confirmed', async () => {
    const started = await refunding()
    expect(await row()).toMatchObject({ state: 'refunding_onchain', onchainRefundTxid: null })

    await store.patch(ID, { onchain_refund_txid: 'refund-2', onchain_refund_prior_txids: 'refund-1' })
    const sent = await swaps.save(started.recordFact('to', 'refund', ref('refund-2')))
    await swaps.save(sent.record('to', Observation.refunded(ref('refund-1')), t(now)))
    expect(await row()).toMatchObject({ state: 'refunded', onchainRefundTxid: 'refund-1', refundOutcome: null })
    expect((await loaded()).state).toBe('refunded')
  })

  it('does not write over the refund the payout leg saved while this pass held the swap', async () => {
    const started = await refunding()
    await store.patch(ID, { onchain_refund_txid: 'refund-2' })
    const halted = await swaps.save(
      started.recordFact('to', 'refund', ref('refund-1')).halt(Reason.of(ReasonCode.FillNeverSeen)),
    )
    expect(await row()).toMatchObject({ state: 'stuck', onchainRefundTxid: 'refund-2' })
    expect(halted.version).toBe((await loaded()).version)
  })

  it('is made stale by the funding the payout leg signed: only a pass that read it can go on', async () => {
    const started = await funding()
    expect(await store.recordFundingTx(ID, 'signed-hex')).toBe(true)
    await expect(swaps.save(started.halt(Reason.unexpectedError('too late')))).rejects.toBeInstanceOf(StaleSwap)
    await swaps.save((await loaded()).recordFact('to', 'funding', ref('fund:1')))
    expect(await row()).toMatchObject({ fundingTx: 'signed-hex', fundingTxid: 'fund', fundingVout: 1 })
  })

  it('reads back the swap it wrote', async () => {
    now += 5
    const started = await funding()
    const again = await loaded()
    expect([again.state, again.from.fact('funding'), again.to.since, again.version]).toEqual([
      'filling',
      'a:0',
      t(now),
      started.version,
    ])
  })

  it('writes when a delayed refund was first seen to count from, and reads the same opening back', async () => {
    await set(`unified_htlc = '${JSON.stringify({ refundDelay: DELAY })}'`)
    const seen = await funded()
    expect([(await row()).fundingConfirmedAt, seen.to.refundOpensAt]).toEqual([null, null])

    const opensAt = t(now + DELAY + 1_200)
    await swaps.save(seen.record('to', Observation.locked({ refundOpensAt: opensAt }), t(now)))
    expect([(await row()).fundingConfirmedAt, (await loaded()).to.refundOpensAt]).toEqual([now, opensAt])
  })

  it('knows when a refund that waits for no confirmation opens', async () => {
    expect((await funded()).to.refundOpensAt).toBeNull()
    expect((await loaded()).to.refundOpensAt).toEqual(t(HTLC_LOCKTIME + MTP_LAG))
  })

  it('words a refusal and a halt as production does', async () => {
    const refusals = [
      [ReasonCode.SettleWindowTooShort, 'refused to fund: refund window closing'],
      [ReasonCode.DepositTakenElsewhere, 'lockup already assigned to another swap'],
      [ReasonCode.KeyRotated, 'refusing to fund an unclaimable'],
      [ReasonCode.LockupTimeout, 'lockup timeout'],
      [ReasonCode.LockupArrivedLate, 'lockup timeout with partial '],
      [ReasonCode.NoFundingOutpoint, 'quoted state with no funding txid/vout'],
    ] as const
    for (const [code, words] of refusals) {
      await set(`state = 'quoted', failure_reason = NULL`)
      await swaps.save((await loaded()).refuse(Reason.of(code)))
      expect(await row(), code).toMatchObject({ state: 'refused', failureReason: expect.stringContaining(words) })
    }
    await set(`state = 'quoted', failure_reason = NULL`)
    const halted = (await funded()).halt(Reason.settleFailedRefundOpen(Reason.unexpectedError('server down')))
    await swaps.save(halted)
    expect(await row()).toMatchObject({
      state: 'stuck',
      failureReason: 'claim failing past the refund deadline: server down',
    })
  })

  it('writes nothing, and keeps the time of the last change, when the swap says nothing new', async () => {
    const first = await adopted()
    now += 60
    const unchanged = await swaps.save(first.record('to', Observation.pending(), t(now)))
    expect([(await row()).updatedAt, unchanged.version]).toEqual([QUOTED_AT, first.version])
  })

  it('keeps what a hand put in a column the swap does not vouch for', async () => {
    await adopted()
    await set(`onchain_lockup_value = 77, funding_confirmed_at = 5`)
    await swaps.save((await loaded()).refuse(Reason.of(ReasonCode.SettleWindowTooShort)))
    expect(await row()).toMatchObject({ state: 'refused', onchainLockupValue: 77, fundingConfirmedAt: 5 })
  })
})

describe('a row whose state a hand set back behind a funding that is on it', () => {
  it('is read with the HTLC out, so it is watched and refunded, never refused', async () => {
    await funded()
    await set(`state = 'funded'`)
    const again = await loaded()
    expect([again.state, again.to.state, again.to.fact('funding')]).toEqual(['awaiting_claim', 'locked', 'fund:1'])
    expect(() => again.refuse(Reason.of(ReasonCode.SettleWindowTooShort))).toThrow('our payout may be out')
  })

  it('is read as still funding when the funding is signed and no outpoint is on it', async () => {
    await funding()
    await store.recordFundingTx(ID, 'signed-hex')
    await set(`state = 'funded'`)
    expect((await loaded()).to.state).toBe('locking')
  })
})

describe('the lockup of a refused onchain send', () => {
  const refused = async (): Promise<Swap> =>
    swaps.save((await adopted()).refuse(Reason.of(ReasonCode.SettleWindowTooShort)))

  it('is written with all it holds when it is refused before it is adopted', async () => {
    const held = { units: 20_060n, reference: ref('asset:0:10030,a:0:6030,b:1:4000') }
    const unusable = Observation.unusableHolding(
      Reason.lockupOnAssetOutput({ heldSats: 20_060, spendableSats: 10_030 }),
      held,
    )
    await swaps.save((await loaded()).record('from', unusable, t(now)))
    expect(await row()).toMatchObject({
      state: 'refused',
      onchainLockupValue: 20_060,
      onchainLockupTxid: null,
      lockupOutpoints: null,
    })
    expect((await loaded()).hasDepositToReturn).toBe(true)
  })

  it('is written with no value when nothing is there', async () => {
    await swaps.save((await loaded()).refuse(Reason.of(ReasonCode.LockupTimeout)))
    expect(await row()).toMatchObject({ state: 'refused', onchainLockupValue: null })
  })

  it('is still owed after a reload, and is done only when all of it is handed back', async () => {
    const partly = await swaps.save((await refused()).recordFact('from', 'refund', ref('part')))
    expect(await row()).toMatchObject({ refundArkTxid: 'part', refundOutcome: null })
    expect((await loaded()).hasDepositToReturn).toBe(true)

    await swaps.save(partly.record('from', Observation.refunded(ref('rest')), t(now)))
    expect(await row()).toMatchObject({ state: 'refused', refundArkTxid: 'rest', refundOutcome: 'pushed' })
    const again = await loaded()
    expect([again.from.state, again.hasDepositToReturn]).toEqual(['refunded', false])
  })

  it('is recorded as taken by someone else when it left without a transaction of ours', async () => {
    await swaps.save((await refused()).record('from', Observation.refunded(), t(now)))
    expect(await row()).toMatchObject({ refundArkTxid: null, refundOutcome: 'external' })
  })

  it('is owed by a row refused over a funding that was started and never signed', async () => {
    await funding()
    await set(`state = 'refused'`)
    expect((await loaded()).hasDepositToReturn).toBe(true)
    await set(`funding_tx = 'signed-hex'`)
    expect((await loaded()).hasDepositToReturn).toBe(false)
  })
})

describe('a save over an onchain send someone else changed', () => {
  it('throws StaleSwap, even when both writes fall in the same second', async () => {
    const [mine, theirs] = [await loaded(), await loaded()]
    await swaps.save(theirs.record('from', ADOPTED, t(now)))
    await expect(swaps.save(mine.refuse(Reason.of(ReasonCode.LockupTimeout)))).rejects.toBeInstanceOf(StaleSwap)
    expect((await row()).state).toBe('funded')
  })

  it('throws StaleSwap when production wrote in between', async () => {
    const mine = await adopted()
    await store.transition(ID, 'funded', 'refused', { failure_reason: 'by production' })
    await expect(swaps.save(mine.startFill(t(now)))).rejects.toBeInstanceOf(StaleSwap)
  })

  it("saves over a fund lease taken since the load: the lease is the payout leg's, not the swap's", async () => {
    const mine = await funding()
    expect(await store.claimFundLease(ID, 'funding_onchain')).toBe(true)
    await swaps.save(mine.recordFact('to', 'funding', ref('fund:1')))
    expect(await row()).toMatchObject({ fundingTxid: 'fund', fundStartedAt: now })
  })

  it('lets only one of two passes start the funding', async () => {
    await adopted()
    const [one, other] = [await loaded(), await loaded()]
    const outcomes = await Promise.allSettled([swaps.save(one.startFill(t(now))), swaps.save(other.startFill(t(now)))])
    expect(outcomes.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(outcomes.find(({ status }) => status === 'rejected')).toMatchObject({ reason: expect.any(StaleSwap) })
  })
})
