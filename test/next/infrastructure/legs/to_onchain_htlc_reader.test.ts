import { describe, expect, it } from 'vitest'
import { BoardingExitDelay } from '@arkade-os/solver-next/domain/contract/onchain_boarding_delay.js'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { ToOnchainHtlcReader } from '@arkade-os/solver-next/infrastructure/legs/to_onchain_htlc_reader.js'
import { hex } from '@scure/base'
import type { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import type { HtlcSpend, PayoutChain, PayoutHtlc, TxOutcome } from '@arkade-os/solver-next/ports/onchain.js'
import { d, quoted, ref, SECRET, t } from '../../domain/support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

const MINUTE = 60
const HOUR = 60 * MINUTE
const NOW = 1_800_000_000
const DELAY = 34 * 512
const REFUND_NOT_BEFORE = NOW + 3 * HOUR
const DEPOSIT_REFUND = REFUND_NOT_BEFORE + 4 * HOUR
const P = hex.decode(SECRET)

const HTLC: PayoutHtlc = {
  id: SwapId.of('swap-1'),
  payoutSats: 9_990,
  refundLocktime: t(REFUND_NOT_BEFORE),
  refundCsvDelay: null,
  minConfirmations: 1,
  funding: null,
  isFundingSigned: false,
  fundingStartedAt: null,
  fundingConfirmedAt: null,
  isRefundSent: false,
  depositRefundOpensAt: t(DEPOSIT_REFUND),
  depositBatchExpiresAt: null,
}
const FUNDED: PayoutHtlc = { ...HTLC, funding: { txid: Txid.of('fund'), vout: 0 }, fundingStartedAt: t(NOW - MINUTE) }
const DELAYED: PayoutHtlc = { ...FUNDED, refundCsvDelay: d(DELAY) }

interface Chain {
  boardingExitDelay?: BoardingExitDelay
  outputs?: { txid: Txid; vout: number; valueSats: number }[]
  spend?: HtlcSpend | null
  funding?: TxOutcome
  refund?: { outcome: TxOutcome; txid: Txid | null }
}

/** A chain that answers what it is told to and remembers what it was asked. */
const legOn = (htlc: PayoutHtlc, answers: Chain = {}) => {
  const asked: string[] = []
  const answer = <K extends keyof Chain>(name: K): NonNullable<Chain[K]> | null => {
    asked.push(name)
    if (answers[name] === undefined) {
      throw new Error(`the test has no answer for ${name}`)
    }
    return answers[name] ?? null
  }
  const chain: PayoutChain = {
    outputsAt: async () => answer('outputs')!,
    spendOf: async () => answer('spend'),
    fundingOutcome: async () => answer('funding')!,
    refundOutcome: async () => answer('refund')!,
  }
  const operator = { boardingExitDelay: async () => answer('boardingExitDelay')! }
  return { leg: new ToOnchainHtlcReader({ htlc: async () => htlc }, chain, operator), asked }
}
const see = (swap: Swap, htlc: PayoutHtlc, answers?: Chain, now = NOW) => legOn(htlc, answers).leg.observe(swap, t(now))

const locked = quoted().record('from', { state: 'locked', units: 10_000n, refundOpensAt: t(DEPOSIT_REFUND) }, t(1_001))
const funding = locked.startFill(t(1_002))
const awaiting = funding.record('to', { state: 'locked', reference: ref('fund:0') }, t(1_003))
const refunding = awaiting.startRefund(t(1_004))

describe('an HTLC on Bitcoin before it is funded', () => {
  it('is pending, with the moment our refund would open', async () => {
    expect(await see(locked, HTLC)).toEqual({
      state: 'pending',
      refundOpensAt: t(REFUND_NOT_BEFORE),
      sent: 'maybe',
      resend: 'unsafe',
    })
    const asksNoMore = { boardingExitDelay: BoardingExitDelay.ofSeconds(DELAY) }
    expect(await see(locked, { ...HTLC, refundCsvDelay: d(DELAY) }, asksNoMore)).toEqual({
      state: 'pending',
      refundOpensAt: t(REFUND_NOT_BEFORE + DELAY),
      sent: 'maybe',
      resend: 'unsafe',
    })
  })

  it.each([
    ['asks a longer delay than the refund waits', BoardingExitDelay.ofSeconds(DELAY + 512)],
    ['asks a delay no timelock can hold', BoardingExitDelay.ofSeconds(DELAY + 1)],
    ['gives no delay', BoardingExitDelay.unusable()],
  ])('is unusable with a delayed refund once the operator %s', async (_, boardingExitDelay) => {
    expect(await see(locked, { ...HTLC, refundCsvDelay: d(DELAY) }, { boardingExitDelay })).toEqual({
      state: 'unusable',
      reason: Reason.of(ReasonCode.BoardingExitDelayNotMet),
      sent: 'maybe',
    })
  })

  it('does not ask the operator about a refund that waits no delay', async () => {
    const { leg, asked } = legOn(HTLC)
    await leg.observe(locked, t(NOW))
    expect(asked).toEqual([])
  })

  it.each([
    [1, 100 * MINUTE],
    [6, 150 * MINUTE],
  ])('is unusable once a %i-confirmation claim would not fit before the timelock', async (confirmations, needed) => {
    const htlc = { ...HTLC, minConfirmations: confirmations }
    expect((await see(locked, htlc, {}, REFUND_NOT_BEFORE - needed - 1)).state).toBe('pending')
    expect(await see(locked, htlc, {}, REFUND_NOT_BEFORE - needed)).toEqual({
      state: 'unusable',
      reason: Reason.claimWindowTooShort({
        secondsLeft: needed,
        secondsNeeded: needed,
        refundNotBefore: REFUND_NOT_BEFORE,
        confirmationsToClaim: confirmations,
        depositRefundOpensAt: DEPOSIT_REFUND,
      }),
      sent: 'maybe',
    })
  })

  it('says when a claim could last need the deposit', async () => {
    expect(await legOn(HTLC).leg.depositNeededUntil(locked)).toEqual(t(REFUND_NOT_BEFORE + 5 * HOUR))
  })
})

describe('an HTLC on Bitcoin while its funding is being sent', () => {
  it('is locked as soon as a funding is on record, without asking the chain', async () => {
    const { leg, asked } = legOn(FUNDED)
    expect(await leg.observe(funding, t(NOW))).toEqual({ state: 'locked', reference: 'fund:0' })
    expect(await see(funding, { ...FUNDED, funding: { txid: Txid.of('fund'), vout: null } })).toMatchObject({
      reference: 'fund',
    })
    expect(asked).toEqual([])
  })

  it('takes an output of exactly the payout at its address for the funding, and no other', async () => {
    const dust = { txid: Txid.of('dust'), vout: 0, valueSats: 330 }
    const ours = { txid: Txid.of('found'), vout: 1, valueSats: 9_990 }
    expect(await see(funding, HTLC, { outputs: [dust, ours] })).toEqual({ state: 'locked', reference: 'found:1' })
    expect(await see(funding, HTLC, { outputs: [dust] })).toEqual({
      state: 'pending',
      refundOpensAt: t(REFUND_NOT_BEFORE),
      resend: 'safe',
      sent: 'maybe',
    })
  })

  it('sends a signed funding again as it is, without looking for another', async () => {
    const { leg, asked } = legOn({ ...HTLC, isFundingSigned: true })
    expect(await leg.observe(funding, t(NOW))).toMatchObject({ state: 'pending', resend: 'safe' })
    expect(asked).toEqual([])
  })

  it('is not sent again while the pass that may be signing it holds its lease, even past its window', async () => {
    const LEASE = 10 * MINUTE
    const leased = { ...HTLC, fundingStartedAt: t(NOW - LEASE + 1) }
    const late = await see(funding, { ...leased, refundLocktime: t(NOW + HOUR) }, { outputs: [] })
    expect(late).toEqual({ state: 'pending', resend: 'unsafe', sent: 'maybe' })
    const stale = { ...leased, fundingStartedAt: t(NOW - LEASE) }
    expect(await see(funding, stale, { outputs: [] })).toMatchObject({ resend: 'safe' })
    expect(await see(funding, { ...leased, isFundingSigned: true })).toMatchObject({ resend: 'safe' })
  })

  it('is unusable, not sent again, once a claim would no longer fit', async () => {
    const late = await see(funding, { ...HTLC, isFundingSigned: true }, {}, REFUND_NOT_BEFORE - HOUR)
    expect(late).toMatchObject({ state: 'unusable', reason: { code: ReasonCode.ClaimWindowTooShort } })
  })
})

describe('a funded HTLC on Bitcoin', () => {
  const OPENS_AT = REFUND_NOT_BEFORE + 90 * MINUTE

  it('is unusable with no funded output on record', async () => {
    const lost = { state: 'unusable', reason: Reason.of(ReasonCode.NoFundingOutpoint), sent: 'maybe' }
    expect(await see(awaiting, HTLC)).toEqual(lost)
    expect(await see(refunding, { ...FUNDED, funding: { txid: Txid.of('fund'), vout: null } })).toEqual(lost)
  })

  it('is locked until our refund opens, a lag after its timelock, and refundable from then', async () => {
    expect(await see(awaiting, FUNDED, { spend: null })).toEqual({ state: 'locked', refundOpensAt: t(OPENS_AT) })
    const { leg, asked } = legOn(FUNDED, { spend: null })
    expect(await leg.observe(awaiting, t(OPENS_AT))).toEqual({ state: 'refundable', refundOpensAt: t(OPENS_AT) })
    expect(asked).toEqual(['spend'])
  })

  it('warns about a funding still unconfirmed after 20 minutes, and only then asks', async () => {
    const stuck = { ...FUNDED, fundingStartedAt: t(NOW - 20 * MINUTE) }
    expect(await see(awaiting, stuck, { spend: null, funding: 'confirmed' })).toEqual({
      state: 'locked',
      refundOpensAt: t(OPENS_AT),
    })
    expect(await see(awaiting, stuck, { spend: null, funding: 'mempool' })).toEqual({
      state: 'locked',
      refundOpensAt: t(OPENS_AT),
      warning: {
        code: 'funding_unconfirmed',
        figures: {
          txid: 'fund',
          unconfirmedFor: 20 * MINUTE,
          depositRefundOpensAt: DEPOSIT_REFUND,
          refundNotBefore: REFUND_NOT_BEFORE,
        },
      },
    })
  })

  it('is claimed once a spend shows the preimage, warning when little time is left to collect', async () => {
    const spend = { preimage: P }
    expect(await see(awaiting, FUNDED, { spend })).toEqual({ state: 'claimed', preimage: SECRET })
    expect(await see(refunding, FUNDED, { spend }, DEPOSIT_REFUND - 90 * MINUTE)).toEqual({
      state: 'claimed',
      preimage: SECRET,
    })
    expect(await see(awaiting, FUNDED, { spend }, DEPOSIT_REFUND - 90 * MINUTE + 1)).toEqual({
      state: 'claimed',
      preimage: SECRET,
      warning: {
        code: 'claim_races_the_deadline',
        figures: {
          secondsLeft: 90 * MINUTE - 1,
          secondsNeeded: 90 * MINUTE,
          depositRefundOpensAt: DEPOSIT_REFUND,
          refundNotBefore: REFUND_NOT_BEFORE,
        },
      },
    })
  })

  it('is unusable when something else spent it', async () => {
    const other = new Uint8Array(32).fill(7)
    for (const preimage of [null, other, P.slice(1)]) {
      expect(await see(awaiting, FUNDED, { spend: { preimage } })).toEqual({
        state: 'unusable',
        reason: Reason.of(ReasonCode.SpentByAnother),
        sent: 'maybe',
      })
    }
    const offchain = { preimage: null, refundedOffchain: { outputScript: OutputScript.of('5120ab') } }
    expect(await see(refunding, DELAYED, { spend: offchain })).toEqual({
      state: 'unusable',
      reason: Reason.refundedOffchain(OutputScript.of('5120ab')),
      sent: 'maybe',
    })
  })

  it('believes a refund of ours only once we sent one, and only confirmed', async () => {
    const sent = { ...FUNDED, isRefundSent: true }
    const confirmed = { outcome: 'confirmed', txid: Txid.of('refund-1') } as const
    expect(await see(refunding, sent, { refund: confirmed })).toEqual({ state: 'refunded', reference: 'refund-1' })
    expect(await see(refunding, sent, { refund: { outcome: 'mempool', txid: Txid.of('refund-1') } })).toEqual({
      state: 'refundable',
    })
    const unseen = { refund: { outcome: 'unknown', txid: null }, spend: { preimage: P } } as const
    expect((await see(refunding, sent, unseen)).state).toBe('claimed')
    const { leg, asked } = legOn(sent, { spend: null })
    await leg.observe(awaiting, t(NOW))
    expect(asked).toEqual(['spend'])
  })

  it('shows a refund begun before it opens as locked until then, like one not begun', async () => {
    expect(await see(refunding, FUNDED, { spend: null })).toEqual({ state: 'locked', refundOpensAt: t(OPENS_AT) })
    expect(await see(refunding, FUNDED, { spend: null }, OPENS_AT)).toEqual({
      state: 'refundable',
      refundOpensAt: t(OPENS_AT),
    })
  })
})

describe('a funded HTLC whose refund waits for its confirmation', () => {
  const CONFIRMED_AT = NOW - HOUR
  const OPENS_AT = CONFIRMED_AT + DELAY + 20 * MINUTE
  const confirmed = { ...DELAYED, fundingConfirmedAt: t(CONFIRMED_AT) }

  it('counts from the confirmation on record, without asking again', async () => {
    const { leg, asked } = legOn(confirmed, { spend: null })
    expect(await leg.observe(awaiting, t(OPENS_AT - 1))).toEqual({ state: 'locked', refundOpensAt: t(OPENS_AT) })
    expect(await leg.observe(refunding, t(OPENS_AT - 1))).toEqual({ state: 'locked', refundOpensAt: t(OPENS_AT) })
    expect(await leg.observe(refunding, t(OPENS_AT))).toEqual({ state: 'refundable', refundOpensAt: t(OPENS_AT) })
    expect(asked).toEqual(['spend', 'spend', 'spend'])
  })

  it('starts counting when the funding is first seen confirmed', async () => {
    expect(await see(awaiting, DELAYED, { spend: null, funding: 'confirmed' })).toEqual({
      state: 'locked',
      refundOpensAt: t(NOW + DELAY + 20 * MINUTE),
    })
  })

  it('cannot say when the refund opens while the funding is unconfirmed', async () => {
    expect(await see(awaiting, DELAYED, { spend: null, funding: 'mempool' })).toEqual({ state: 'locked' })
    expect(await see(refunding, DELAYED, { spend: null, funding: 'unknown' })).toEqual({ state: 'locked' })
  })

  it('warns that a late funding must confirm soon, by the batch of the deposit where that ends first', async () => {
    const stuck = { ...DELAYED, fundingStartedAt: t(NOW - HOUR) }
    const noReturn = DEPOSIT_REFUND - DELAY
    const warning = async (htlc: PayoutHtlc, now = NOW) => {
      const seen = await see(awaiting, htlc, { spend: null, funding: 'mempool' }, now)
      return 'warning' in seen ? seen.warning : undefined
    }
    const common = { txid: 'fund', unconfirmedFor: HOUR, depositRefundOpensAt: DEPOSIT_REFUND, noReturn }
    expect(await warning(stuck)).toEqual({
      code: 'funding_must_confirm_soon',
      figures: { ...common, confirmBy: noReturn - 90 * MINUTE - 30 * MINUTE },
    })
    const batchEnds = DEPOSIT_REFUND - HOUR
    expect(await warning({ ...stuck, depositBatchExpiresAt: t(batchEnds) })).toMatchObject({
      figures: { confirmBy: batchEnds - DELAY - 90 * MINUTE - 30 * MINUTE },
    })
    expect(await warning({ ...stuck, fundingStartedAt: t(noReturn - HOUR) }, noReturn)).toEqual({
      code: 'funding_confirms_too_late',
      figures: common,
    })
  })

  it('treats an unconfirmed refund that anyone may send as nothing settled, and a confirmed one as our refund', async () => {
    const byAnyone = (isConfirmed: boolean) => ({
      preimage: null,
      refundToUs: { txid: Txid.of('cov'), confirmed: isConfirmed },
    })
    expect(await see(awaiting, confirmed, { spend: byAnyone(false) }, OPENS_AT - 1)).toEqual({
      state: 'locked',
      refundOpensAt: t(OPENS_AT),
    })
    expect(await see(awaiting, confirmed, { spend: byAnyone(true) })).toEqual({ state: 'refunded', reference: 'cov' })
  })
})

describe('an HTLC on Bitcoin we refunded, read again before the deposit is handed back', () => {
  const REFUNDED_AT = NOW
  const SETTLED_AT = REFUNDED_AT + HOUR
  const sent = { ...FUNDED, isRefundSent: true }
  const confirmed = { outcome: 'confirmed', txid: Txid.of('refund-1') } as const
  const refunded = refunding.record('to', { state: 'refunded', reference: ref('refund-1') }, t(REFUNDED_AT))

  it('says nothing for an hour, without asking the chain', async () => {
    const { leg, asked } = legOn(sent)
    expect(await leg.observe(refunded, t(SETTLED_AT - 1))).toEqual({ state: 'unknown' })
    expect(asked).toEqual([])
  })

  it('is refunded from then on, while a confirmed refund still spends it', async () => {
    const spend = { preimage: null }
    expect(await see(refunded, sent, { spend, refund: confirmed }, SETTLED_AT)).toEqual({ state: 'refunded' })
    const byAnyone = { preimage: null, refundToUs: { txid: Txid.of('other'), confirmed: true } }
    const unseen = { outcome: 'unknown', txid: null } as const
    expect(await see(refunded, sent, { spend: byAnyone, refund: unseen }, SETTLED_AT)).toEqual({ state: 'refunded' })
  })

  it('is locked again when nothing spends it, or only a refund that is not confirmed', async () => {
    expect(await see(refunded, sent, { spend: null }, SETTLED_AT)).toEqual({ state: 'locked' })
    const inMempool = { outcome: 'mempool', txid: null } as const
    expect(await see(refunded, sent, { spend: { preimage: null }, refund: inMempool }, SETTLED_AT)).toEqual({
      state: 'locked',
    })
  })

  it('is claimed when the spend shows the preimage', async () => {
    expect(await see(refunded, sent, { spend: { preimage: P } }, SETTLED_AT)).toEqual({
      state: 'claimed',
      preimage: SECRET,
    })
  })

  it('says nothing when the row names no funded output to read', async () => {
    expect(await see(refunded, { ...sent, funding: null }, {}, SETTLED_AT)).toEqual({ state: 'unknown' })
  })
})

describe('an HTLC on Bitcoin that is over', () => {
  it('says nothing', async () => {
    const claimed = awaiting.record('to', { state: 'claimed', preimage: SECRET }, t(1_005))
    expect(await see(claimed, FUNDED)).toEqual({ state: 'unknown' })
  })
})
