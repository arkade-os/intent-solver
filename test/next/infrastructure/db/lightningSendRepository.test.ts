import { RowStateUnknown } from '@arkade-os/solver-next/domain/swap/error.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { SwapStore } from '@arkade-os/solver-corridors/db/swaps.js'
import { StaleSwap, SwapNotFound, RowUnreadable } from '@arkade-os/solver-next/domain/shared/error.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import type { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import { LightningSendRepository } from '@arkade-os/solver-next/infrastructure/db/lightning_send_repository.js'
import { ref, SECRET, t } from '../../domain/support.js'
import { HISTORY_FAILED, withFailingHistory } from './historyFails.support.js'

const QUOTED_AT = 1_800_000_000
const ID = SwapId.of('swap-1')
const HASH = Hashlock.ofPreimage(SECRET)
const ADOPTED = Observation.locked({ units: 10_030n, reference: ref('a:0:6030,b:1:4000') })

let now: number
let node: { backend: string | null; wallet: string | null }
let driver: SqlDriver
let store: SwapStore
let swaps: LightningSendRepository

beforeEach(async () => {
  now = QUOTED_AT
  node = { backend: 'node-a', wallet: 'wallet-a' }
  driver = betterSqliteDriver(':memory:')
  store = await SwapStore.open(driver, () => now)
  swaps = new LightningSendRepository(
    driver,
    () => t(now),
    () => 10_000,
    async () => node,
  )
  await store.insertQuote({
    id: ID,
    invoice: 'lnbcrt100u1...',
    paymentHash: HASH,
    amountSats: 10_030,
    invoiceExpiresAt: QUOTED_AT + 600,
    quotedRefundDeadline: QUOTED_AT + 90_000,
    refundLocktime: QUOTED_AT + 90_000,
    senderPubkey: '22'.repeat(32),
    receiverPubkey: '33'.repeat(32),
    serverPubkey: '44'.repeat(32),
    claimDelay: 512,
    refundDelay: 1_024,
    refundWithoutReceiverDelay: 1_536,
    pkScript: '66'.repeat(34),
    lockupAddress: 'tark1lockup',
    nonInteractiveParameters: true,
  })
})

afterEach(() => store.close())

const loaded = (): Promise<Swap> => swaps.load(ID)
const row = () => store.get(ID)
const history = async () => (await store.history(ID)).map(({ from, to, detail }) => detail ?? `${from} -> ${to}`)
const funded = async (): Promise<Swap> => swaps.save((await loaded()).record('from', ADOPTED, t(now)))
const paying = async (): Promise<Swap> => swaps.save((await funded()).startFill(t(now)))

describe('swaps kept in the send_swap table', () => {
  it('leaves the row as it was when its history cannot be written', async () => {
    const before = await row()
    const broken = new LightningSendRepository(
      withFailingHistory(driver),
      () => t(now),
      () => 10_000,
      async () => node,
    )
    const moved = (await broken.load(ID)).record('from', ADOPTED, t(now))
    await expect(broken.save(moved)).rejects.toThrow(HISTORY_FAILED)
    expect(await row()).toEqual(before)
  })

  it('loads a row in a state no code wrote as left to a person, and never writes over it', async () => {
    await driver.exec(`UPDATE send_swap SET state = 'archived'`)
    const swap = await swaps.load(ID)
    expect([swap.state, swap.outcomeReason]).toEqual(['stuck', Reason.legacyUnmapped('unknown row state: archived')])
    await expect(swaps.save(swap.halt(Reason.unexpectedError('touched')))).rejects.toBeInstanceOf(RowStateUnknown)
  })

  it('names the row when a value in it makes no swap, so a walk over the table can go on', async () => {
    await driver.exec(`UPDATE send_swap SET payment_hash = 'not-a-value'`)
    await expect(swaps.load(ID)).rejects.toBeInstanceOf(RowUnreadable)
  })

  it('throws SwapNotFound for an id the table does not hold', async () => {
    await expect(swaps.load(SwapId.of('nobody'))).rejects.toBeInstanceOf(SwapNotFound)
  })

  it('writes each step of a swap into the columns production reads it from', async () => {
    const adopted = await funded()
    expect(await row()).toMatchObject({
      state: 'funded',
      lockupTxid: 'a',
      lockupVout: 0,
      lockupValue: 10_030,
      lockupOutpoints: JSON.stringify([
        { txid: 'a', vout: 0, value: 6_030 },
        { txid: 'b', vout: 1, value: 4_000 },
      ]),
    })

    now += 10
    const started = await swaps.save(adopted.startFill(t(now)))
    expect(await row()).toMatchObject({
      state: 'paying',
      payAttemptedAt: now,
      idempotencyKey: `swap-${HASH}`,
      paymentId: null,
      paymentBackend: 'node-a',
      paymentWallet: 'wallet-a',
    })

    now += 5
    const sent = await swaps.save(started.recordFact('to', 'funding', ref('pay-1')))
    expect(await row()).toMatchObject({ state: 'paid', paymentId: 'pay-1', payAttemptedAt: now, preimage: null })

    const paid = await swaps.save(sent.record('to', Observation.claimed({ preimage: SECRET }), t(now)))
    expect(await row()).toMatchObject({ state: 'claiming', preimage: SECRET, claimArkTxid: null })

    const settling = await swaps.save(paid.startSettle(t(now)))
    expect((await row()).state).toBe('claiming')

    const partly = await swaps.save(settling.recordFact('from', 'claim', ref('claim-tx')))
    expect(await row()).toMatchObject({ state: 'claiming', claimArkTxid: 'claim-tx' })

    await swaps.save(partly.record('from', Observation.claimed({ reference: ref('claim-tx') }), t(now)))
    expect(await row()).toMatchObject({ state: 'claimed', claimArkTxid: 'claim-tx', updatedAt: now })
    expect(await history()).toEqual([
      'null -> quoted',
      'funding a:0 — 6,030 sats',
      'funding b:1 — 4,000 sats',
      'quoted -> funded',
      'funded -> paying',
      'paying -> paid',
      'paid -> claiming',
      'claiming -> claimed',
    ])
  })

  it('reads back the swap it wrote', async () => {
    now += 5
    const started = await paying()
    const again = await loaded()
    expect([again.state, again.from.fact('funding'), again.to.since, again.version]).toEqual([
      'filling',
      'a:0',
      t(now),
      started.version,
    ])
  })

  it('words a refusal and a halt as production does', async () => {
    const refusals = [
      [Reason.of(ReasonCode.QuoteExpired), 'refused to pay: invoice_expired'],
      [Reason.of(ReasonCode.DepositTakenElsewhere), 'lockup already assigned to another swap'],
      [Reason.of(ReasonCode.FillNotSent), 'refused before Lightning submission'],
      [Reason.of(ReasonCode.LockupTimeout), 'lockup timeout'],
    ] as const
    for (const [reason, words] of refusals) {
      await driver.exec(`UPDATE send_swap SET state = 'quoted', failure_reason = NULL`)
      await swaps.save((await loaded()).refuse(reason))
      expect(await row(), words).toMatchObject({ state: 'refused', failureReason: words })
    }
    await driver.exec(`UPDATE send_swap SET state = 'quoted', failure_reason = NULL`)
    const halted = (await paying()).halt(Reason.settleFailedRefundOpen(Reason.unexpectedError('server down')))
    await swaps.save(halted)
    expect(await row()).toMatchObject({
      state: 'stuck',
      failureReason: 'claim failing past the refund deadline: server down',
    })
  })

  it('writes nothing, and keeps the time of the last change, when the swap says nothing new', async () => {
    const first = await funded()
    now += 60
    const unchanged = await swaps.save(first.record('to', Observation.pending(), t(now)))
    expect([(await row()).updatedAt, unchanged.version]).toEqual([QUOTED_AT, first.version])
  })

  it('keeps what a hand put in a column the swap does not vouch for', async () => {
    await driver.exec(`UPDATE send_swap SET lockup_value = 77, payment_backend = 'by-hand'`)
    await swaps.save((await loaded()).refuse(Reason.of(ReasonCode.QuoteExpired)))
    expect(await row()).toMatchObject({ state: 'refused', lockupValue: 77, paymentBackend: 'by-hand' })
  })

  it('keeps the node a payment started on when another one is answering by the time it is read', async () => {
    const started = await paying()
    node = { backend: 'node-b', wallet: 'wallet-b' }
    await swaps.save(started.halt(Reason.of(ReasonCode.FillNeverSeen)))
    expect(await row()).toMatchObject({ state: 'stuck', paymentBackend: 'node-a', paymentWallet: 'wallet-a' })
  })
})

describe('the lockup of a refused send', () => {
  const refused = async (): Promise<Swap> =>
    swaps.save((await paying()).abortFill(t(now)).refuse(Reason.of(ReasonCode.PaymentFailed)))

  it('words a failed payment by how handing the lockup back went, as production does', async () => {
    const failed = (await paying()).abortFill(t(now)).refuse(Reason.of(ReasonCode.PaymentFailed))
    await swaps.save(failed.record('from', Observation.refunded(ref('refund-tx')), t(now)))
    expect(await row()).toMatchObject({
      state: 'refused',
      failureReason: 'lightning payment failed terminally; client refunded',
      refundOutcome: 'pushed',
    })
    await driver.exec(`UPDATE send_swap SET state = 'paying', failure_reason = NULL, refund_outcome = NULL`)
    const notReturned = Reason.depositNotReturned(Reason.of(ReasonCode.PaymentFailed))
    await swaps.save((await loaded()).halt(notReturned))
    expect(await row()).toMatchObject({
      state: 'stuck',
      failureReason: 'lightning payment failed terminally; the refund did not land',
    })
  })

  it('leaves a halted row as it is when it is saved as loaded, whatever older words it holds', async () => {
    await refused()
    await driver.exec(
      `UPDATE send_swap SET state = 'stuck', failure_reason = 'lightning payment failed terminally', refund_outcome = 'pushed'`,
    )
    const before = await row()
    now += 60
    await swaps.save(await loaded())
    expect(await row()).toEqual(before)
  })

  it('is still owed after a reload, though the row names the attempt that failed', async () => {
    await refused()
    const again = await loaded()
    expect([again.state, again.from.state, again.to.state, again.hasDepositToReturn]).toEqual([
      'refused',
      'locked',
      'pending',
      true,
    ])
  })

  it('keeps the transaction of a part handed back, and is done only when all of it is', async () => {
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

  it('is not owed by a refused row that holds the preimage of its payment', async () => {
    await refused()
    await driver.exec(`UPDATE send_swap SET preimage = '${SECRET}'`)
    expect((await loaded()).hasDepositToReturn).toBe(false)
  })
})

describe('a lockup refused before it was adopted', () => {
  const overfunded = Observation.unusableHolding(
    Reason.lockupOverfunded({ claimableSats: 10_031, amountSats: 10_030 }),
    { units: 10_031n, reference: ref('a:0:10031') },
  )

  it('leaves only what it holds on the row, and is handed back from there', async () => {
    await swaps.save((await loaded()).record('from', overfunded, t(now)))
    expect(await row()).toMatchObject({
      state: 'refused',
      lockupValue: 10_031,
      lockupTxid: null,
      lockupOutpoints: null,
      failureReason: 'overfunded lockup: 10031 > 10030 sats',
    })
    const again = await loaded()
    expect([again.from.state, again.hasDepositToReturn]).toEqual(['locked', true])
    await swaps.save(again.record('from', Observation.refunded(ref('refund-tx')), t(now)))
    expect(await row()).toMatchObject({ refundArkTxid: 'refund-tx', refundOutcome: 'pushed', lockupTxid: null })
    expect((await loaded()).hasDepositToReturn).toBe(false)
  })

  it('keeps the outputs a row set back to quoted by hand had adopted before', async () => {
    await funded()
    await driver.exec(`UPDATE send_swap SET state = 'quoted'`)
    await swaps.save((await loaded()).record('from', overfunded, t(now)))
    expect(await row()).toMatchObject({
      state: 'refused',
      lockupValue: 10_031,
      lockupTxid: 'a',
      lockupOutpoints: JSON.stringify([
        { txid: 'a', vout: 0, value: 6_030 },
        { txid: 'b', vout: 1, value: 4_000 },
      ]),
    })
  })
})

describe('a save over a send someone else changed', () => {
  it('throws StaleSwap, even when both writes fall in the same second', async () => {
    const [mine, theirs] = [await loaded(), await loaded()]
    await swaps.save(theirs.record('from', ADOPTED, t(now)))
    await expect(swaps.save(mine.refuse(Reason.of(ReasonCode.QuoteExpired)))).rejects.toBeInstanceOf(StaleSwap)
    expect((await row()).state).toBe('funded')
  })

  it('throws StaleSwap when production wrote in between', async () => {
    const mine = await funded()
    await store.transition(ID, 'funded', 'refused', { failure_reason: 'by production' })
    await expect(swaps.save(mine.startFill(t(now)))).rejects.toBeInstanceOf(StaleSwap)
  })

  it('lets only one of two passes start the payment', async () => {
    await funded()
    const [one, other] = [await loaded(), await loaded()]
    const outcomes = await Promise.allSettled([swaps.save(one.startFill(t(now))), swaps.save(other.startFill(t(now)))])
    expect(outcomes.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(outcomes.find(({ status }) => status === 'rejected')).toMatchObject({ reason: expect.any(StaleSwap) })
  })
})
