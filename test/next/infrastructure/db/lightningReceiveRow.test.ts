import { PayoutExceedsDeposit } from '@arkade-os/solver-next/domain/swap/error.js'
import { describe, expect, it } from 'vitest'
import { LnReceiveMachine } from '@arkade-os/solver-corridors/machines/lnReceive.js'
import { Unhandled } from '@arkade-os/solver-next/domain/shared/error.js'
import { Reason } from '@arkade-os/solver-next/domain/shared/reason.js'
import {
  LightningReceiveRowState,
  swapFromLightningReceiveRow,
  type LightningReceiveRecord,
} from '@arkade-os/solver-next/infrastructure/db/lightning_receive_row.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import { SECRET, t } from '../../domain/support.js'

const HASH = Hashlock.ofPreimage(SECRET)
const NEVER_WRITTEN = 'words nobody wrote'
const UNMAPPED = Reason.legacyUnmapped(NEVER_WRITTEN)

const row = (override: Partial<LightningReceiveRecord> = {}): LightningReceiveRecord => ({
  id: 'swap-1',
  state: 'quoted',
  updatedAt: 1_000,
  paymentHash: HASH,
  amountSats: 5_000,
  payoutSats: 4_950,
  invoiceExpiresAt: 2_000,
  htlcExpiresAt: null,
  fundStartedAt: null,
  arkadeLockupTxid: null,
  arkadeLockupVout: null,
  settleAttemptedAt: null,
  preimage: null,
  refundArkTxid: null,
  failureReason: null,
  rfqId: null,
  ...override,
})

const ARMED = { htlcExpiresAt: 9_000 }
const FUNDED = { ...ARMED, arkadeLockupTxid: 'pay', arkadeLockupVout: 2 }
const CLAIMED = { ...FUNDED, preimage: SECRET }

const read = (override: Partial<LightningReceiveRecord>) => {
  const swap = swapFromLightningReceiveRow(row(override))
  return [swap.state, swap.from.state, swap.to.state]
}

describe('a receive_swap row read as a swap', () => {
  it('gives each state of the row its pair of legs', () => {
    expect(read({ state: 'quoted' })).toEqual(['quoted', 'pending', 'pending'])
    expect(read({ state: 'armed', ...ARMED })).toEqual(['funded', 'locked', 'pending'])
    expect(read({ state: 'armed', ...ARMED, fundStartedAt: 1_100 })).toEqual(['filling', 'locked', 'locking'])
    expect(read({ state: 'funded', ...FUNDED })).toEqual(['awaiting_claim', 'locked', 'locked'])
    expect(read({ state: 'claimed', ...CLAIMED })).toEqual(['filled', 'locked', 'claimed'])
    expect(read({ state: 'claimed', ...CLAIMED, settleAttemptedAt: 1_200 })).toEqual([
      'settling',
      'claiming',
      'claimed',
    ])
    expect(read({ state: 'settled', ...CLAIMED, settleAttemptedAt: 1_200 })).toEqual(['settled', 'claimed', 'claimed'])
    expect(read({ state: 'refunding', ...FUNDED })).toEqual(['refunding', 'locked', 'refunding'])
    expect(read({ state: 'refunded', ...FUNDED, refundArkTxid: 'back' })).toEqual(['refunded', 'locked', 'refunded'])
  })

  it('carries the money, the times and the facts', () => {
    const swap = swapFromLightningReceiveRow(
      row({ state: 'refunded', ...FUNDED, refundArkTxid: 'back', rfqId: 'rfq-7' }),
    )
    expect([swap.id, swap.rfqId, swap.hashlock, swap.version]).toEqual(['swap-1', 'rfq-7', HASH, 1_000])
    expect([swap.from.amount.units, swap.to.amount.units, swap.quote.pricing.fee.units]).toEqual([5_000n, 4_950n, 50n])
    expect([swap.quote.validUntil, swap.from.refundOpensAt, swap.to.since]).toEqual([t(2_000), t(9_000), t(1_000)])
    expect([swap.to.fact('funding'), swap.to.fact('refund')]).toEqual(['pay:2', 'back'])
  })

  it('times a fill in flight from when it was started, not from the last write', () => {
    const swap = swapFromLightningReceiveRow(row({ state: 'armed', ...ARMED, fundStartedAt: 1_100, updatedAt: 1_300 }))
    expect([swap.to.since, swap.from.since]).toEqual([t(1_100), t(1_300)])
  })

  it('keeps a lockup recorded without its output index as a bare txid, and guesses nothing', () => {
    const swap = swapFromLightningReceiveRow(row({ state: 'funded', ...ARMED, arkadeLockupTxid: 'pay' }))
    expect(swap.to.fact('funding')).toBe('pay')
  })

  it('reads a failed row as its outcome, on the furthest legs its columns still prove', () => {
    const refused = swapFromLightningReceiveRow(row({ state: 'refused', failureReason: 'too late', ...ARMED }))
    expect([refused.state, refused.outcomeReason, refused.from.state, refused.to.state]).toEqual([
      'refused',
      Reason.legacyUnmapped('too late'),
      'locked',
      'pending',
    ])
    const stuckAt = (override: Partial<LightningReceiveRecord>) => {
      const swap = swapFromLightningReceiveRow(row({ state: 'stuck', failureReason: 'x', ...override }))
      return [swap.state, swap.from.state, swap.to.state]
    }
    expect(stuckAt({})).toEqual(['stuck', 'pending', 'pending'])
    expect(stuckAt({ fundStartedAt: 1_100 })).toEqual(['stuck', 'locked', 'locking'])
    expect(stuckAt(FUNDED)).toEqual(['stuck', 'locked', 'locked'])
    expect(stuckAt(CLAIMED)).toEqual(['stuck', 'locked', 'claimed'])
  })

  it('takes an empty preimage as none', () => {
    const swap = swapFromLightningReceiveRow(row({ state: 'funded', ...FUNDED, preimage: '' }))
    expect([swap.preimage, swap.state]).toEqual([null, 'awaiting_claim'])
    expect(swapFromLightningReceiveRow(row({ state: 'stuck', ...FUNDED, preimage: '' })).to.state).toBe('locked')
  })

  it('carries the contract version of our lockup, and none for a row written before versions', () => {
    const unified = swapFromLightningReceiveRow(row({ contractVersion: 'unified-htlc-v1' }))
    expect([unified.from.terms.version, unified.to.terms.version]).toEqual([null, 'unified-htlc-v1'])
    expect(swapFromLightningReceiveRow(row()).to.terms.version).toBeNull()
  })

  it('ignores a preimage on a row whose state says the payout was never claimed', () => {
    for (const state of ['armed', 'funded', 'refunding'] as const) {
      expect(swapFromLightningReceiveRow(row({ state, ...FUNDED, preimage: SECRET })).preimage, state).toBeNull()
    }
  })

  it('makes no swap of a row that pays out more than it takes', () => {
    expect(() => swapFromLightningReceiveRow(row({ payoutSats: 6_000 }))).toThrow(PayoutExceedsDeposit)
  })
})

describe('every receive_swap row production can write', () => {
  it('has a state the reader knows, and the reader knows no other', () => {
    expect(Object.values(LightningReceiveRowState).sort()).toEqual([...LnReceiveMachine.states].sort())
  })

  it.each(LnReceiveMachine.states)('loads in %s with nothing else on the row', (state) => {
    expect(swapFromLightningReceiveRow(row({ state })).id).toBe('swap-1')
  })

  it.each(LnReceiveMachine.states)('loads in %s with words no code wrote', (state) => {
    const swap = swapFromLightningReceiveRow(row({ state, failureReason: NEVER_WRITTEN }))
    expect(swap.outcomeReason ?? UNMAPPED).toEqual(UNMAPPED)
  })

  it('throws on a state production never wrote', () => {
    expect(() => swapFromLightningReceiveRow(row({ state: NEVER_WRITTEN as never }))).toThrow(Unhandled)
  })
})
