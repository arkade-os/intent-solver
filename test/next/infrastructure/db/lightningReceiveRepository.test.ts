import { RowStateUnknown } from '@arkade-os/solver-next/domain/swap/error.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { ReceiveSwapStore } from '@arkade-os/solver-corridors/db/receiveSwaps.js'
import { StaleSwap, SwapNotFound, RowUnreadable } from '@arkade-os/solver-next/domain/shared/error.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import type { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import { LightningReceiveRepository } from '@arkade-os/solver-next/infrastructure/db/lightning_receive_repository.js'
import { ref, SECRET, t } from '../../domain/support.js'
import { HISTORY_FAILED, withFailingHistory } from './historyFails.support.js'

const QUOTED_AT = 1_800_000_000
const HOLD_EXPIRES_AT = QUOTED_AT + 50_000
const ID = SwapId.of('swap-1')
const HASH = Hashlock.ofPreimage(SECRET)
const ARMED = Observation.locked({ units: 5_000n, refundOpensAt: t(HOLD_EXPIRES_AT) })
const FUNDED = Observation.locked({ reference: ref('fund:0') })
const CLAIMED = Observation.claimed({ preimage: SECRET })

let now: number
let driver: SqlDriver
let store: ReceiveSwapStore
let swaps: LightningReceiveRepository

beforeEach(async () => {
  now = QUOTED_AT
  driver = betterSqliteDriver(':memory:')
  store = await ReceiveSwapStore.open(driver, () => now)
  swaps = new LightningReceiveRepository(driver, () => t(now))
  await store.insertQuote({
    id: ID,
    paymentHash: HASH,
    amountSats: 5_000,
    payoutSats: 4_950,
    invoice: 'lnbcrt50u1...',
    invoiceExpiresAt: QUOTED_AT + 600,
    payoutAddress: 'tark1client',
    payoutPkScript: '51'.repeat(34),
    payoutPubkey: '22'.repeat(32),
    claimPacket: null,
    refundLocktime: QUOTED_AT + 7_200,
    solverPubkey: '33'.repeat(32),
    serverPubkey: '44'.repeat(32),
    claimDelay: 512,
    refundDelay: 1_024,
    refundWithoutReceiverDelay: 1_536,
    emulatorPubkey: '55'.repeat(32),
    pkScript: '66'.repeat(34),
    lockupAddress: 'tark1lockup',
    solverRefundPkScript: '77'.repeat(34),
    nonInteractiveParameters: true,
  })
})

afterEach(() => store.close())

const loaded = (): Promise<Swap> => swaps.load(ID)
const row = () => store.get(ID)
const history = async () => (await store.history(ID)).map(({ from, to }) => `${from} -> ${to}`)
const set = (columns: string) => driver.exec(`UPDATE receive_swap SET ${columns}`)
const armed = async (): Promise<Swap> => swaps.save((await loaded()).record('from', ARMED, t(now)))
const filling = async (): Promise<Swap> => swaps.save((await armed()).startFill(t(now)))
const funded = async (): Promise<Swap> => swaps.save((await filling()).record('to', FUNDED, t(now)))
const claimed = async (): Promise<Swap> => swaps.save((await funded()).record('to', CLAIMED, t(now)))
const refunding = async (): Promise<Swap> => swaps.save((await funded()).startRefund(t(now)))

describe('swaps kept in the receive_swap table', () => {
  it('leaves the row as it was when its history cannot be written', async () => {
    const before = await row()
    const broken = new LightningReceiveRepository(withFailingHistory(driver), () => t(now))
    const moved = (await broken.load(ID)).record('from', ARMED, t(now))
    await expect(broken.save(moved)).rejects.toThrow(HISTORY_FAILED)
    expect(await row()).toEqual(before)
  })

  it('loads a row in a state no code wrote as left to a person, and never writes over it', async () => {
    await driver.exec(`UPDATE receive_swap SET state = 'archived'`)
    const swap = await swaps.load(ID)
    expect([swap.state, swap.outcomeReason]).toEqual(['stuck', Reason.legacyUnmapped('unknown row state: archived')])
    await expect(swaps.save(swap.halt(Reason.unexpectedError('touched')))).rejects.toBeInstanceOf(RowStateUnknown)
  })

  it('names the row when a value in it makes no swap, so a walk over the table can go on', async () => {
    await driver.exec(`UPDATE receive_swap SET payment_hash = 'not-a-value'`)
    await expect(swaps.load(ID)).rejects.toBeInstanceOf(RowUnreadable)
  })

  it('throws SwapNotFound for an id the table does not hold', async () => {
    await expect(swaps.load(SwapId.of('nobody'))).rejects.toBeInstanceOf(SwapNotFound)
  })

  it('writes each step of a swap the client claims into the columns production reads it from', async () => {
    const paid = await armed()
    expect(await row()).toMatchObject({ state: 'armed', htlcExpiresAt: HOLD_EXPIRES_AT, fundStartedAt: null })

    now += 10
    const started = await swaps.save(paid.startFill(t(now)))
    expect(await row()).toMatchObject({ state: 'armed', fundStartedAt: now, arkadeLockupTxid: null })

    const sent = await swaps.save(started.recordFact('to', 'funding', ref('fund')))
    expect(await row()).toMatchObject({ state: 'armed', arkadeLockupTxid: 'fund', arkadeLockupVout: null })

    const seen = await swaps.save(sent.record('to', FUNDED, t(now)))
    expect(await row()).toMatchObject({
      state: 'funded',
      arkadeLockupTxid: 'fund',
      arkadeLockupVout: 0,
      arkadeLockupValue: 4_950,
    })

    const taken = await swaps.save(seen.record('to', CLAIMED, t(now)))
    expect(await row()).toMatchObject({ state: 'claimed', preimage: SECRET, settleAttemptedAt: null })

    now += 5
    const settling = await swaps.save(taken.startSettle(t(now)))
    expect(await row()).toMatchObject({ state: 'claimed', settleAttemptedAt: now })

    await swaps.save(settling.record('from', Observation.claimed(), t(now)))
    expect(await row()).toMatchObject({ state: 'settled', updatedAt: now, failureReason: null })
    expect(await history()).toEqual([
      'null -> quoted',
      'quoted -> armed',
      'armed -> funded',
      'funded -> claimed',
      'claimed -> settled',
    ])
  })

  it('reads back the swap it saved, at every step', async () => {
    for (const reach of [armed, filling, funded, claimed, refunding]) {
      await set(
        `state = 'quoted', htlc_expires_at = NULL, fund_started_at = NULL, arkade_lockup_txid = NULL,
         arkade_lockup_vout = NULL, arkade_lockup_value = NULL, preimage = NULL`,
      )
      const saved = await reach()
      const again = await loaded()
      expect([again.state, again.from.state, again.to.state, again.version]).toEqual([
        saved.state,
        saved.from.state,
        saved.to.state,
        saved.version,
      ])
    }
  })

  it('gives the lease back when a fill is taken back, and keeps the hold expiry it was armed under', async () => {
    const started = await filling()
    expect((await row()).fundStartedAt).toBe(QUOTED_AT)

    await swaps.save(started.abortFill(t(now)))
    expect(await row()).toMatchObject({ state: 'armed', fundStartedAt: null, htlcExpiresAt: HOLD_EXPIRES_AT })
  })

  it('records our refund with its transaction', async () => {
    const started = await refunding()
    expect((await row()).state).toBe('refunding')

    now += 30
    await swaps.save(started.record('to', Observation.refunded(ref('back')), t(now)))
    expect(await row()).toMatchObject({ state: 'refunded', refundArkTxid: 'back', updatedAt: now })
  })

  it('throws StaleSwap when the row changed since the swap was loaded', async () => {
    const mine = await loaded()
    await armed()
    await expect(swaps.save(mine.record('from', ARMED, t(now)))).rejects.toBeInstanceOf(StaleSwap)

    const stale = await loaded()
    await set(`fund_started_at = ${now}`)
    await expect(swaps.save(stale.startFill(t(now)))).rejects.toBeInstanceOf(StaleSwap)
  })

  it('writes nothing, and keeps updated_at, when the swap says what the row already holds', async () => {
    const paid = await armed()
    now += 60
    const same = await swaps.save(paid)
    expect([same.version, (await row()).updatedAt]).toEqual([paid.version, QUOTED_AT])
  })

  it('words a refusal by whether the hold was ever paid into', async () => {
    const expired = Reason.of(ReasonCode.QuoteExpired)
    await swaps.save((await loaded()).refuse(expired))
    expect(await row()).toMatchObject({ state: 'refused', failureReason: 'invoice expired before it was ever armed' })

    await set(`state = 'quoted', failure_reason = NULL`)
    await swaps.save((await armed()).refuse(expired))
    expect(await row()).toMatchObject({ state: 'refused', failureReason: 'refused to fund: invoice_expired' })
  })

  it('leaves an exposed swap that halts to a person, in the words production uses', async () => {
    const halted = await swaps.save((await refunding()).halt(Reason.refundFailing('server down — exit alone')))
    expect(await row()).toMatchObject({
      state: 'stuck',
      failureReason: 'refund failing past the refund deadline: server down — exit alone',
    })
    expect((await loaded()).outcomeReason).toEqual(halted.outcomeReason)
  })

  it.each([
    'invoice expired before it was ever armed',
    'refused to fund: invoice_expired',
    'refused to fund: htlc_not_armed',
    'refused to fund: settle_window_too_short',
    'refused to fund: refund_deadline_too_late',
    'refused to fund: unilateral_recourse_after_htlc',
    'funding response lost; refund deadline reached with no lockup adopted — review for a stray lockup',
    'funded state with no funded outpoint recorded',
    'refunding state with no funded outpoint recorded',
    'claimed state with no preimage',
    'claimed state with no htlcExpiresAt recorded',
    'settle failing past E: the node is down',
    'refund failing past the refund deadline: server down — exit alone',
    'funded output gone during refunding with no matching claim found; needs review',
    'a sentence written by hand ',
  ])('keeps "%s" byte for byte through a load and a save', async (text) => {
    await driver.run(`UPDATE receive_swap SET state = 'stuck', failure_reason = ?`, [text])
    const swap = await loaded()
    if (!text.includes('by hand')) {
      expect(swap.outcomeReason?.code).not.toBe(ReasonCode.LegacyUnmapped)
    }
    await swaps.save(swap)
    expect((await row()).failureReason).toBe(text)
  })
})
