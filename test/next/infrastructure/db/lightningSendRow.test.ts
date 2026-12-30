import { PayoutExceedsDeposit } from '@arkade-os/solver-next/domain/swap/error.js'
import { describe, expect, it } from 'vitest'
import { LnSendMachine } from '@arkade-os/solver-corridors/machines/lnSend.js'
import type { SendSwapRow } from '@arkade-os/solver-corridors/db/swaps.js'
import { Unhandled } from '@arkade-os/solver-next/domain/shared/error.js'
import { Reason } from '@arkade-os/solver-next/domain/shared/reason.js'
import { RefundOutcome } from '@arkade-os/solver-next/infrastructure/db/refund_outcome.js'
import { modelWords } from '@arkade-os/solver-next/infrastructure/db/reason_words.js'
import {
  LightningSendRowState,
  swapFromLightningSendRow,
  type LightningSendRecord,
} from '@arkade-os/solver-next/infrastructure/db/lightning_send_row.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import { SECRET, t } from '../../domain/support.js'

const HASH = Hashlock.ofPreimage(SECRET)
const NEVER_WRITTEN = 'words nobody wrote'
const UNMAPPED = Reason.legacyUnmapped(NEVER_WRITTEN)

const row = (override: Partial<LightningSendRecord> = {}): LightningSendRecord => ({
  id: 'swap-1',
  state: 'quoted',
  updatedAt: 1_000,
  paymentHash: HASH,
  amountSats: 10_030,
  invoiceSats: 10_000,
  invoiceExpiresAt: 2_000,
  quotedRefundDeadline: 90_000,
  lockupTxid: null,
  lockupVout: null,
  lockupValue: null,
  payAttemptedAt: null,
  paymentId: null,
  preimage: null,
  claimArkTxid: null,
  refundArkTxid: null,
  refundOutcome: null,
  failureReason: null,
  rfqId: null,
  ...override,
})

const FUNDED = { lockupTxid: 'lock', lockupVout: 1 }
const SENT = { ...FUNDED, payAttemptedAt: 1_100, paymentId: 'pay-1' }
const PAID = { ...SENT, preimage: SECRET }

const read = (override: Partial<LightningSendRecord>) => {
  const swap = swapFromLightningSendRow(row(override))
  return [swap.state, swap.from.state, swap.to.state]
}

describe('a send row read as a swap', () => {
  it('gives each state of the row its pair of legs', () => {
    expect(read({ state: 'quoted' })).toEqual(['quoted', 'pending', 'pending'])
    expect(read({ state: 'funded', ...FUNDED })).toEqual(['funded', 'locked', 'pending'])
    expect(read({ state: 'paying', ...SENT })).toEqual(['filling', 'locked', 'locking'])
    expect(read({ state: 'paid', ...PAID, paymentId: null })).toEqual(['filled', 'locked', 'claimed'])
    expect(read({ state: 'claiming', ...PAID })).toEqual(['settling', 'claiming', 'claimed'])
    expect(read({ state: 'claimed', ...PAID, claimArkTxid: 'claim' })).toEqual(['settled', 'claimed', 'claimed'])
  })

  it('keeps a payment the node calls paid in flight until its preimage is read', () => {
    expect(read({ state: 'paid', ...SENT })).toEqual(['filling', 'locked', 'locking'])
  })

  it('carries the amounts, the fee, the references and the times', () => {
    const swap = swapFromLightningSendRow(row({ state: 'claimed', ...PAID, claimArkTxid: 'claim', rfqId: 'rfq-9' }))
    expect([swap.from.amount.units, swap.to.amount.units, swap.quote.pricing.fee.units]).toEqual([
      10_030n,
      10_000n,
      30n,
    ])
    expect([swap.from.fact('funding'), swap.from.fact('claim'), swap.to.fact('funding')]).toEqual([
      'lock:1',
      'claim',
      'pay-1',
    ])
    expect([swap.hashlock, swap.preimage, swap.rfqId, swap.version]).toEqual([HASH, SECRET, 'rfq-9', 1_000])
    expect(swap.from.refundOpensAt).toEqual(t(90_000))
    expect(swapFromLightningSendRow(row({ state: 'paying', ...SENT })).to.since).toEqual(t(1_100))
  })

  it('keeps a lockup recorded without its output index as a bare txid', () => {
    expect(swapFromLightningSendRow(row({ state: 'funded', lockupTxid: 'lock' })).from.fact('funding')).toBe('lock')
  })

  it('reads a failed row at the furthest state its columns still prove', () => {
    const failed = (override: Partial<LightningSendRecord>) => {
      const swap = swapFromLightningSendRow(row({ state: 'stuck', failureReason: 'why', ...override }))
      return [swap.state, swap.outcomeReason && modelWords(swap.outcomeReason), swap.from.state, swap.to.state]
    }
    expect(failed({})).toEqual(['stuck', 'why', 'pending', 'pending'])
    expect(failed(FUNDED)).toEqual(['stuck', 'why', 'locked', 'pending'])
    expect(failed(SENT)).toEqual(['stuck', 'why', 'locked', 'locking'])
    expect(failed({ ...FUNDED, payAttemptedAt: 1_100 })).toEqual(['stuck', 'why', 'locked', 'locking'])
    expect(failed({ ...FUNDED, paymentId: 'pay-1' })).toEqual(['stuck', 'why', 'locked', 'locking'])
    expect(failed(PAID)).toEqual(['stuck', 'why', 'locked', 'claimed'])
    expect(swapFromLightningSendRow(row({ state: 'refused', failureReason: 'late' })).state).toBe('refused')
  })

  it('reads a refused row as the refund sweep does: it holds what it wrote down, until that is given back', () => {
    const refused = { state: 'refused', failureReason: 'late' } as const
    const owed = (override: Partial<LightningSendRecord>) =>
      swapFromLightningSendRow(row({ ...refused, ...override })).hasDepositToReturn
    expect(read({ ...refused, lockupValue: 10_031 })).toEqual(['refused', 'locked', 'pending'])
    expect([owed({}), owed({ lockupValue: 10_031 }), owed({ ...SENT, lockupValue: 10_030 })]).toEqual([
      false,
      true,
      true,
    ])
    expect(owed({ ...FUNDED })).toBe(false)
    expect(read({ ...refused, lockupValue: 10_031, refundOutcome: 'pushed' })).toEqual([
      'refused',
      'refunded',
      'pending',
    ])
    expect(owed({ ...PAID, lockupValue: 10_030 })).toBe(false)
  })

  it('takes an empty preimage as none, and makes no swap of a row that pays out more than it takes', () => {
    expect(swapFromLightningSendRow(row({ state: 'paid', ...SENT, preimage: '' })).preimage).toBeNull()
    expect(() => swapFromLightningSendRow(row({ invoiceSats: 10_031 }))).toThrow(PayoutExceedsDeposit)
  })

  it('reads the payment as claimed wherever the row holds the preimage that opens its hashlock', () => {
    for (const state of ['funded', 'paying', 'paid'] as const) {
      const swap = swapFromLightningSendRow(row({ state, ...PAID }))
      expect([swap.state, swap.to.state, swap.preimage], state).toEqual(['filled', 'claimed', SECRET])
    }
    const typed = swapFromLightningSendRow(row({ state: 'paying', ...SENT, preimage: SECRET.toUpperCase() }))
    expect(typed.preimage).toBe(SECRET)
  })

  it('carries the contract version of the lockup, and none for a row written before versions', () => {
    const unified = swapFromLightningSendRow(row({ contractVersion: 'unified-htlc-v1' }))
    expect([unified.from.terms.version, unified.to.terms.version]).toEqual(['unified-htlc-v1', null])
    expect(swapFromLightningSendRow(row()).from.terms.version).toBeNull()
    expect(swapFromLightningSendRow(row({ contractVersion: null })).from.terms.version).toBeNull()
  })

  it('treats a preimage that does not open the hashlock, or is not one, as absent', () => {
    for (const preimage of ['22'.repeat(32), 'not a preimage', '11'.repeat(31)]) {
      const swap = swapFromLightningSendRow(row({ state: 'paying', ...SENT, preimage }))
      expect([swap.to.state, swap.preimage], preimage).toEqual(['locking', null])
    }
  })

  it('does not claim against a lockup that was never adopted, whatever the row holds', () => {
    const swap = swapFromLightningSendRow(row({ state: 'quoted', preimage: SECRET }))
    expect([swap.state, swap.preimage]).toEqual(['quoted', null])
  })
})

// A word production adds does not compile here until it is given its own.
const REFUND_OUTCOMES: Record<NonNullable<SendSwapRow['refundOutcome']>, string> = {
  pushed: RefundOutcome.Pushed,
  external: RefundOutcome.External,
}

describe('every send_swap row production can write', () => {
  it('has a state the reader knows, and the reader knows no other', () => {
    expect(Object.values(LightningSendRowState).sort()).toEqual([...LnSendMachine.states].sort())
    expect(Object.values(RefundOutcome).sort()).toEqual(Object.keys(REFUND_OUTCOMES).sort())
  })

  it.each(LnSendMachine.states)('loads in %s with nothing else on the row', (state) => {
    expect(swapFromLightningSendRow(row({ state })).id).toBe('swap-1')
  })

  it.each(LnSendMachine.states)('loads in %s with words no code wrote', (state) => {
    const swap = swapFromLightningSendRow(row({ state, failureReason: NEVER_WRITTEN, refundOutcome: NEVER_WRITTEN }))
    expect(swap.outcomeReason ?? UNMAPPED).toEqual(UNMAPPED)
  })

  it('reads any refund outcome, known or not, as a lockup given back', () => {
    const given = { state: 'refused', lockupValue: 10_030 } as const
    for (const refundOutcome of [...Object.values(REFUND_OUTCOMES), NEVER_WRITTEN]) {
      expect(read({ ...given, refundOutcome }), refundOutcome).toEqual(['refused', 'refunded', 'pending'])
    }
  })

  it('throws on a state production never wrote', () => {
    expect(() => swapFromLightningSendRow(row({ state: NEVER_WRITTEN as never }))).toThrow(Unhandled)
  })
})
