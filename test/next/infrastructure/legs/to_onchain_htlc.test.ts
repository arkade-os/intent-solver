import { BoardingExitDelay } from '@arkade-os/solver-next/domain/contract/onchain_boarding_delay.js'
import { Fill, TransferKind } from '@arkade-os/solver-next/ports/leg.js'
import { describe, expect, it } from 'vitest'
import { Duration, type Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { Reason } from '@arkade-os/solver-next/domain/shared/reason.js'
import { StaleSwap } from '@arkade-os/solver-next/domain/shared/error.js'
import { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import { ToOnchainHtlc } from '@arkade-os/solver-next/infrastructure/legs/to_onchain_htlc.js'
import {
  TxOutcome,
  type PayoutChain,
  type PayoutHtlc,
  type PayoutSends,
  type PayoutWallet,
  type RefundSent,
  type SignedFunding,
} from '@arkade-os/solver-next/ports/onchain.js'
import { quoted, rate, ref, t } from '../../domain/support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'

const MINUTE = 60
const HOUR = 60 * MINUTE
const NOW = 1_800_000_000
const HTLC: PayoutHtlc = {
  id: SwapId.of('swap-1'),
  payoutSats: 9_990,
  refundLocktime: t(NOW - 2 * HOUR),
  refundCsvDelay: null,
  minConfirmations: 1,
  funding: null,
  isFundingSigned: false,
  fundingStartedAt: null,
  fundingConfirmedAt: null,
  isRefundSent: false,
  depositRefundOpensAt: t(NOW + 12 * HOUR),
  depositBatchExpiresAt: null,
}
const FUNDED: PayoutHtlc = { ...HTLC, funding: { txid: Txid.of('fund'), vout: 1 }, fundingStartedAt: t(NOW - 3 * HOUR) }
const SIGNED: SignedFunding = { tx: 'fund-hex', txid: Txid.of('fund'), vout: 1 }
const SENT: RefundSent = { txid: Txid.of('refund-2'), feeRate: rate(2), sentAt: t(NOW - 20 * MINUTE) }
const IN_MEMPOOL = { refundOnChain: TxOutcome.Mempool, seenByWallet: ['refund-2'], refundOnRecord: SENT }

interface World {
  htlc?: PayoutHtlc
  atAddress?: readonly number[]
  estimate?: number
  fundingOnRecord?: SignedFunding
  isAnotherFundingSaved?: boolean
  isAnotherRefundSaved?: boolean
  isLeaseHeld?: boolean
  isSigningDown?: boolean
  refundOnRecord?: RefundSent
  refundOnChain?: TxOutcome
  seenByWallet?: readonly string[]
  now?: number
}

/** A wallet and a record that answer as told and log, in order, everything that signs, saves or sends. */
const legIn = (world: World = {}) => {
  const log: string[] = []
  const htlc = world.htlc ?? HTLC
  const chain: PayoutChain = {
    outputsAt: async () =>
      (world.atAddress ?? []).map((valueSats, vout) => ({ txid: Txid.of('seen'), vout, valueSats })),
    spendOf: async () => null,
    fundingOutcome: async () => TxOutcome.Unknown,
    refundOutcome: async () => ({ outcome: world.refundOnChain ?? TxOutcome.Unknown, txid: null }),
  }
  const wallet: PayoutWallet = {
    feeRate: async () => rate(world.estimate ?? 2),
    signFunding: async (_htlc, feeRate) => {
      if (world.isSigningDown) {
        throw new Error('wallet down')
      }
      log.push(`sign funding at ${feeRate.toSatsPerVbyte()}`)
      return SIGNED
    },
    refundVsize: async () => 100,
    signRefund: async (_htlc, feeSats) => (
      log.push(`sign refund paying ${feeSats}`),
      { tx: 'hex', txid: Txid.of('refund') }
    ),
    outcome: async (txid) => ((world.seenByWallet ?? []).includes(txid) ? TxOutcome.Mempool : TxOutcome.Unknown),
    broadcast: async (tx) => void log.push(`send ${tx}`),
  }
  const sends: PayoutSends = {
    takeFundLease: async (_id, at, staleBefore) => {
      log.push(`lease at ${at.toUnixSeconds() - NOW}, stale before ${staleBefore.toUnixSeconds() - NOW}`)
      return !world.isLeaseHeld
    },
    releaseFundLease: async () => void log.push('release lease'),
    signedFunding: async () => world.fundingOnRecord ?? null,
    saveSignedFunding: async (_id, { txid }) => (log.push(`save ${txid}`), !world.isAnotherFundingSaved),
    latestRefund: async () => world.refundOnRecord ?? null,
    saveRefund: async (_id, { txid, feeRate, sentAt }) => {
      log.push(`save ${txid} at ${feeRate.toSatsPerVbyte()}, ${sentAt.toUnixSeconds() - NOW}`)
      return !world.isAnotherRefundSaved
    },
  }
  const operator = { boardingExitDelay: async () => BoardingExitDelay.ofSeconds(512) }
  return { leg: new ToOnchainHtlc({ htlc: async () => htlc }, chain, wallet, sends, operator), log }
}

const DEPOSIT = Observation.locked({ units: 10_000n, refundOpensAt: t(NOW + 12 * HOUR) })
const filling = quoted().record('from', DEPOSIT, t(1_001)).startFill(t(1_002))
const refunding = filling.record('to', Observation.locked({ reference: ref('fund:1') }), t(1_003)).startRefund(t(1_004))

describe('funding an HTLC on Bitcoin', () => {
  it('signs at a whole fee rate under the lease and saves the transaction, sending nothing', async () => {
    const { leg, log } = legIn({ estimate: 2.6 })
    expect(await leg.fill(filling, t(NOW))).toEqual(Fill.prepared())
    expect(log).toEqual(['lease at 0, stale before -600', 'sign funding at 3', 'save fund'])
  })

  it('signs nothing while another pass holds the lease', async () => {
    const { leg, log } = legIn({ isLeaseHeld: true })
    await expect(leg.fill(filling, t(NOW))).rejects.toBeInstanceOf(StaleSwap)
    expect(log).toEqual(['lease at 0, stale before -600'])
  })

  it('gives the lease back when signing fails', async () => {
    const { leg, log } = legIn({ isSigningDown: true })
    await expect(leg.fill(filling, t(NOW))).rejects.toThrow('wallet down')
    expect(log).toEqual(['lease at 0, stale before -600', 'release lease'])
  })

  it('signs no other funding once one is on record, and sends that one as it is', async () => {
    const { leg, log } = legIn({ fundingOnRecord: SIGNED })
    expect(await leg.fill(filling, t(NOW))).toEqual(Fill.sent(ref('fund:1')))
    expect(log).toEqual(['send fund-hex'])
  })

  it('sends nothing the wallet already has', async () => {
    const { leg, log } = legIn({ fundingOnRecord: SIGNED, seenByWallet: ['fund'] })
    expect(await leg.fill(filling, t(NOW))).toEqual(Fill.sent(ref('fund:1')))
    expect(log).toEqual([])
  })

  it('is told the swap is stale when another funding was saved while it signed', async () => {
    const { leg, log } = legIn({ isAnotherFundingSaved: true })
    await expect(leg.fill(filling, t(NOW))).rejects.toBeInstanceOf(StaleSwap)
    expect(log).toEqual(['lease at 0, stale before -600', 'sign funding at 2', 'save fund'])
  })

  it('is seen as funded once the wallet has the transaction on record, whoever sent it', async () => {
    const signed = {
      htlc: { ...HTLC, refundLocktime: t(NOW + 6 * HOUR), isFundingSigned: true },
      fundingOnRecord: SIGNED,
    }
    expect((await legIn(signed).leg.observe(filling, t(NOW))).state).toBe('pending')
    expect(await legIn({ ...signed, seenByWallet: ['fund'] }).leg.observe(filling, t(NOW))).toEqual(
      Observation.locked({ reference: ref('fund:1') }),
    )
  })

  it('is seen as funded by a sent funding even when the time to fund has run out', async () => {
    const late = { htlc: { ...HTLC, isFundingSigned: true }, fundingOnRecord: SIGNED }
    expect((await legIn(late).leg.observe(filling, t(NOW))).state).toBe('unusable')
    expect((await legIn({ ...late, seenByWallet: ['fund'] }).leg.observe(filling, t(NOW))).state).toBe('locked')
  })
})

describe('our refund of an HTLC on Bitcoin', () => {
  const refund = async (world: World) => {
    const { leg, log } = legIn({ htlc: FUNDED, ...world })
    const transfer = await leg.refund(refunding, t(world.now ?? NOW))
    return [transfer.kind === TransferKind.Partial ? transfer.reference : null, log]
  }

  it('is saved with its fee rate before it is sent', async () => {
    expect(await refund({})).toEqual(['refund', ['sign refund paying 200', 'save refund at 2, 0', 'send hex']])
  })

  it('is not sent when another came on record while it was signed', async () => {
    const { leg, log } = legIn({ htlc: FUNDED, isAnotherRefundSaved: true })
    await expect(leg.refund(refunding, t(NOW))).rejects.toBeInstanceOf(StaleSwap)
    expect(log).toEqual(['sign refund paying 200', 'save refund at 2, 0'])
  })

  it('waits twenty minutes in the mempool before one that outbids it', async () => {
    const justSent = { ...SENT, sentAt: t(NOW - 20 * MINUTE + 1) }
    expect(await refund({ ...IN_MEMPOOL, estimate: 5, refundOnRecord: justSent })).toEqual([null, []])
    expect(await refund({ ...IN_MEMPOOL, estimate: 5 })).toEqual([
      'refund',
      ['sign refund paying 500', 'save refund at 5, 0', 'send hex'],
    ])
  })

  it('leaves the refund in the mempool alone when a new one would not pay enough more to be relayed', async () => {
    expect(await refund({ ...IN_MEMPOOL, estimate: 2.9 })).toEqual([null, []])
  })

  it('has no fee to outbid when the newest refund on record never reached the wallet', async () => {
    expect(await refund({ ...IN_MEMPOOL, seenByWallet: [] })).toMatchObject(['refund', { length: 3 }])
  })

  it('is sent again at once when no node has any refund of ours', async () => {
    const lost = { refundOnChain: TxOutcome.Unknown, refundOnRecord: { ...SENT, sentAt: t(NOW - 5) } }
    expect(await refund(lost)).toMatchObject(['refund', { length: 3 }])
  })

  it('is not sent again once one confirmed', async () => {
    expect(await refund({ refundOnChain: TxOutcome.Confirmed, refundOnRecord: SENT })).toEqual([null, []])
  })

  it('pays more the closer the client is to taking the deposit back', async () => {
    const [, log] = await refund({ now: FUNDED.depositRefundOpensAt.toUnixSeconds() - 90 * MINUTE - 40 * MINUTE })
    expect(log).toEqual(['sign refund paying 9660', 'save refund at 96.6, 35400', 'send hex'])
  })
})

describe('a fill the swap has no record of', () => {
  const unfilled = quoted().record('from', DEPOSIT, t(1_001))

  it('is an output of exactly the payout at the address of an HTLC the swap calls unfunded', async () => {
    expect(await legIn({ atAddress: [500, HTLC.payoutSats] }).leg.hasUnrecordedFill(unfilled)).toBe(true)
    expect(await legIn({ atAddress: [500] }).leg.hasUnrecordedFill(unfilled)).toBe(false)
  })

  it('is taken as the funding by a swap that has not started one', async () => {
    const { leg, log } = legIn({ atAddress: [500, HTLC.payoutSats] })
    expect(await leg.observe(unfilled, t(NOW))).toEqual(Observation.locked({ reference: ref('seen:1') }))
    expect(log).toEqual([])
  })

  it('is not looked for once the swap has a fill of its own', async () => {
    expect(await legIn({ atAddress: [HTLC.payoutSats] }).leg.hasUnrecordedFill(refunding)).toBe(false)
  })
})

describe('a refund the HTLC cannot pay for', () => {
  const small = { ...FUNDED, payoutSats: 400 }
  const WORDS = 'a 400 sat HTLC cannot pay for its own 100 vB refund and still clear the 330 sat dust limit'
  const seenAt = (now: Timestamp, world: World = {}) => legIn({ htlc: small, ...world }).leg.observe(refunding, now)

  it('throws, so that it is tried again, unless a refund is already out', async () => {
    await expect(legIn({ htlc: small }).leg.refund(refunding, t(NOW))).rejects.toThrow(WORDS)
    const { leg, log } = legIn({ htlc: small, ...IN_MEMPOOL })
    expect([(await leg.refund(refunding, t(NOW))).kind, log]).toEqual([TransferKind.NotSent, []])
  })

  it('is left to a person only once the client can take the deposit back', async () => {
    expect((await seenAt(small.depositRefundOpensAt.minus(Duration.seconds(1)))).state).toBe('refundable')
    expect(await seenAt(small.depositRefundOpensAt)).toEqual(
      Observation.unusable(Reason.refundUnaffordable({ payoutSats: 400, vsize: 100 })),
    )
  })

  it('is not given up on while a refund of ours waits in the mempool, or when it can be paid', async () => {
    const sent = { ...small, isRefundSent: true }
    expect((await seenAt(small.depositRefundOpensAt, { htlc: sent, ...IN_MEMPOOL })).state).toBe('refundable')
    expect((await seenAt(small.depositRefundOpensAt, { htlc: sent })).state).toBe('unusable')
    expect((await seenAt(FUNDED.depositRefundOpensAt, { htlc: FUNDED })).state).toBe('refundable')
  })
})
