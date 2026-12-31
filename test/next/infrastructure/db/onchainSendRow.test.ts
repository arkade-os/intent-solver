import { describe, expect, it } from 'vitest'
import type { OnchainSendSwapRow } from '@arkade-os/solver-corridors/db/onchainSwaps.js'
import { OnchainSendMachine } from '@arkade-os/solver-corridors/machines/onchainSend.js'
import { Unhandled } from '@arkade-os/solver-next/domain/shared/error.js'
import { Reason } from '@arkade-os/solver-next/domain/shared/reason.js'
import { RefundOutcome } from '@arkade-os/solver-next/infrastructure/db/refund_outcome.js'
import { modelWords } from '@arkade-os/solver-next/infrastructure/db/reason_words.js'
import {
  OnchainSendRowState,
  swapFromOnchainSendRow,
  type OnchainSendSwapRecord,
} from '@arkade-os/solver-next/infrastructure/db/onchain_send_row.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import { SECRET, t } from '../../domain/support.js'

const HASH = Hashlock.ofPreimage(SECRET)
const NEVER_WRITTEN = 'words nobody wrote'
const UNMAPPED = Reason.legacyUnmapped(NEVER_WRITTEN)
const MINUTE = 60
const HTLC_LOCKTIME = 50_000
const DELAY = 34 * 512

const row = (override: Partial<OnchainSendSwapRecord> = {}): OnchainSendSwapRecord => ({
  id: 'swap-1',
  state: 'quoted',
  updatedAt: 1_000,
  paymentHash: HASH,
  amountSats: 10_030,
  payoutSats: 10_000,
  refundLocktime: 90_000,
  htlcLocktime: HTLC_LOCKTIME,
  onchainLockupTxid: null,
  onchainLockupVout: null,
  fundingTxid: null,
  fundingVout: null,
  fundingTx: null,
  fundStartedAt: null,
  preimage: null,
  claimArkTxid: null,
  onchainRefundTxid: null,
  onchainRefundPriorTxids: [],
  refundArkTxid: null,
  refundOutcome: null,
  failureReason: null,
  rfqId: null,
  ...override,
})

const LOCKED = { onchainLockupTxid: 'lock', onchainLockupVout: 1 }
const STARTED = { ...LOCKED, fundStartedAt: 1_100 }
const FUNDED = { ...STARTED, fundingTxid: 'fund', fundingVout: 0 }
const CLAIMED = { ...FUNDED, preimage: SECRET }

const read = (override: Partial<OnchainSendSwapRecord>) => {
  const swap = swapFromOnchainSendRow(row(override))
  return [swap.state, swap.from.state, swap.to.state]
}

describe('an onchain send row read as a swap', () => {
  it('gives each state of the row its pair of legs', () => {
    expect(read({ state: 'quoted' })).toEqual(['quoted', 'pending', 'pending'])
    expect(read({ state: 'funded', ...LOCKED })).toEqual(['funded', 'locked', 'pending'])
    expect(read({ state: 'funding_onchain', ...STARTED })).toEqual(['filling', 'locked', 'locking'])
    expect(read({ state: 'awaiting_claim', ...FUNDED })).toEqual(['awaiting_claim', 'locked', 'locked'])
    expect(read({ state: 'claiming', ...CLAIMED })).toEqual(['settling', 'claiming', 'claimed'])
    expect(read({ state: 'claimed', ...CLAIMED, claimArkTxid: 'claim' })).toEqual(['settled', 'claimed', 'claimed'])
    expect(read({ state: 'refunding_onchain', ...FUNDED })).toEqual(['refunding', 'locked', 'refunding'])
    expect(read({ state: 'refunded', ...FUNDED })).toEqual(['refunded', 'locked', 'refunded'])
    expect(read({ state: 'refunded', ...FUNDED, refundArkTxid: 'part' })).toEqual(['refunded', 'locked', 'refunded'])
    const back = { refundArkTxid: 'back', refundOutcome: 'pushed' }
    expect(read({ state: 'refunded', ...FUNDED, ...back })).toEqual(['refunded', 'refunded', 'refunded'])
  })

  it('is a lockup on Arkade against an HTLC on Bitcoin, with the fee between the two amounts', () => {
    const swap = swapFromOnchainSendRow(row({ rfqId: 'rfq-9', contractVersion: 'v3' }))
    expect([swap.from.rail, swap.from.contract, swap.from.terms.version]).toEqual(['arkade', 'vhtlc', 'v3'])
    expect([swap.to.rail, swap.to.contract, swap.to.terms.version]).toEqual(['onchain', 'onchain-htlc', null])
    expect([swap.from.amount.units, swap.to.amount.units, swap.quote.pricing.fee.units]).toEqual([
      10_030n,
      10_000n,
      30n,
    ])
    expect([swap.hashlock, swap.rfqId, swap.version, swap.quote.validUntil]).toEqual([HASH, 'rfq-9', 1_000, null])
  })

  it('carries the references, every refund of ours oldest first', () => {
    const swap = swapFromOnchainSendRow(
      row({
        state: 'refunding_onchain',
        ...FUNDED,
        onchainRefundTxid: 'refund-3',
        onchainRefundPriorTxids: ['refund-2', 'refund-1'],
      }),
    )
    expect([swap.from.fact('funding'), swap.to.fact('funding')]).toEqual(['lock:1', 'fund:0'])
    expect(swap.to.facts.refund).toEqual(['refund-1', 'refund-2', 'refund-3'])
    expect(
      swapFromOnchainSendRow(row({ state: 'awaiting_claim', ...FUNDED, fundingVout: null })).to.fact('funding'),
    ).toBe('fund')
  })

  it('knows when the client can take the lockup back, and when a funding was started', () => {
    const swap = swapFromOnchainSendRow(row({ state: 'funding_onchain', ...STARTED }))
    expect([swap.from.refundOpensAt, swap.to.since, swap.to.refundOpensAt]).toEqual([t(90_000), t(1_100), null])
  })

  it('knows when our refund opens only once the HTLC is funded', () => {
    const opens = (override: Partial<OnchainSendSwapRecord>) => swapFromOnchainSendRow(row(override)).to.refundOpensAt
    expect(opens({ state: 'funded', ...LOCKED })).toBeNull()
    expect(opens({ state: 'awaiting_claim', ...FUNDED })).toEqual(t(HTLC_LOCKTIME + 90 * MINUTE))
    expect(opens({ state: 'refunding_onchain', ...FUNDED })).toEqual(t(HTLC_LOCKTIME + 90 * MINUTE))
    const delayed = { state: 'awaiting_claim', ...FUNDED, htlcRefundDelay: DELAY } as const
    expect(opens(delayed)).toBeNull()
    expect(opens({ ...delayed, fundingConfirmedAt: 2_000 })).toEqual(t(2_000 + DELAY + 20 * MINUTE))
  })

  it('keeps the preimage only on a row that says the HTLC was claimed', () => {
    expect(swapFromOnchainSendRow(row({ state: 'claiming', ...CLAIMED })).preimage).toBe(SECRET)
    const typedIn = swapFromOnchainSendRow(row({ state: 'funded', ...LOCKED, preimage: SECRET }))
    expect([typedIn.preimage, typedIn.to.state]).toEqual([null, 'pending'])
    const wrong = swapFromOnchainSendRow(row({ state: 'claiming', ...FUNDED, preimage: 'ab'.repeat(32) }))
    expect([wrong.preimage, wrong.from.state, wrong.to.state]).toEqual([null, 'claiming', 'claimed'])
  })

  it('reads a failed row at the furthest state its columns still prove', () => {
    const failed = (override: Partial<OnchainSendSwapRecord>) => {
      const swap = swapFromOnchainSendRow(row({ state: 'stuck', failureReason: 'why', ...override }))
      return [swap.state, swap.outcomeReason && modelWords(swap.outcomeReason), swap.from.state, swap.to.state]
    }
    expect(failed({})).toEqual(['stuck', 'why', 'pending', 'pending'])
    expect(failed(LOCKED)).toEqual(['stuck', 'why', 'locked', 'pending'])
    expect(failed(STARTED)).toEqual(['stuck', 'why', 'locked', 'locking'])
    expect(failed({ ...LOCKED, fundingTx: 'signed' })).toEqual(['stuck', 'why', 'locked', 'locking'])
    expect(failed(FUNDED)).toEqual(['stuck', 'why', 'locked', 'locked'])
    expect(failed({ ...FUNDED, onchainRefundPriorTxids: ['refund-1'] })).toEqual([
      'stuck',
      'why',
      'locked',
      'refunding',
    ])
    expect(failed(CLAIMED)).toEqual(['stuck', 'why', 'locked', 'claimed'])
    expect(failed({ ...LOCKED, preimage: SECRET })).toEqual(['stuck', 'why', 'locked', 'pending'])
    expect(read({ state: 'refused', failureReason: 'no' })).toEqual(['refused', 'locked', 'pending'])
  })

  it('lets a stuck row that holds its preimage be driven again', () => {
    expect(swapFromOnchainSendRow(row({ state: 'stuck', failureReason: 'why', ...CLAIMED })).canRearm).toBe(true)
    expect(swapFromOnchainSendRow(row({ state: 'stuck', failureReason: 'why', ...FUNDED })).canRearm).toBe(false)
  })

  it('reads a row set back behind its funding with the HTLC out', () => {
    expect(read({ state: 'funded', ...FUNDED })).toEqual(['awaiting_claim', 'locked', 'locked'])
    expect(read({ state: 'funded', ...STARTED, fundingTx: 'signed' })).toEqual(['filling', 'locked', 'locking'])
    expect(read({ state: 'funded', ...STARTED })).toEqual(['funded', 'locked', 'pending'])
  })

  it('reads a refused row that names a funding as still running, with the HTLC out', () => {
    expect(read({ state: 'refused', failureReason: 'no', ...FUNDED })).toEqual(['awaiting_claim', 'locked', 'locked'])
    expect(read({ state: 'refused', ...FUNDED, refundOutcome: 'pushed' })).toEqual([
      'awaiting_claim',
      'locked',
      'locked',
    ])
    expect(read({ state: 'refused', ...FUNDED, onchainRefundTxid: 'refund-1' })[0]).toBe('refunding')
    expect(read({ state: 'refused', ...STARTED, fundingTx: 'signed' })).toEqual(['filling', 'locked', 'locking'])
    expect(swapFromOnchainSendRow(row({ state: 'refused', ...FUNDED })).hasDepositToReturn).toBe(false)
  })

  it('reads a refused row as owing whatever its lockup holds until it left, unless a funding was signed', () => {
    const refused = (override: Partial<OnchainSendSwapRecord>) => {
      const swap = swapFromOnchainSendRow(row({ state: 'refused', failureReason: 'no', ...override }))
      return [swap.from.state, swap.to.state, swap.hasDepositToReturn]
    }
    expect(refused({})).toEqual(['locked', 'pending', true])
    expect(refused(LOCKED)).toEqual(['locked', 'pending', true])
    expect(refused(STARTED)).toEqual(['locked', 'pending', true])
    expect(refused({ ...STARTED, fundingTx: 'signed' })).toEqual(['locked', 'locking', false])
    expect(refused({ ...LOCKED, refundOutcome: 'pushed' })).toEqual(['refunded', 'pending', false])
  })
})

// A word production adds does not compile here until it is given its own.
const REFUND_OUTCOMES: Record<NonNullable<OnchainSendSwapRow['refundOutcome']>, string> = {
  pushed: RefundOutcome.Pushed,
  external: RefundOutcome.External,
}

describe('every send_onchain_swap row production can write', () => {
  it('has a state the reader knows, and the reader knows no other', () => {
    expect(Object.values(OnchainSendRowState).sort()).toEqual([...OnchainSendMachine.states].sort())
    expect(Object.values(RefundOutcome).sort()).toEqual(Object.keys(REFUND_OUTCOMES).sort())
  })

  it.each(OnchainSendMachine.states)('loads in %s with nothing else on the row', (state) => {
    expect(swapFromOnchainSendRow(row({ state })).id).toBe('swap-1')
  })

  it.each(OnchainSendMachine.states)('loads in %s with words no code wrote', (state) => {
    const swap = swapFromOnchainSendRow(row({ state, failureReason: NEVER_WRITTEN, refundOutcome: NEVER_WRITTEN }))
    expect(swap.outcomeReason ?? UNMAPPED).toEqual(UNMAPPED)
  })

  it('reads any refund outcome, known or not, as a lockup given back', () => {
    for (const refundOutcome of [...Object.values(REFUND_OUTCOMES), NEVER_WRITTEN]) {
      expect(read({ state: 'refused', ...LOCKED, refundOutcome }), refundOutcome).toEqual([
        'refused',
        'refunded',
        'pending',
      ])
    }
  })

  it('throws on a state production never wrote', () => {
    expect(() => swapFromOnchainSendRow(row({ state: NEVER_WRITTEN as never }))).toThrow(Unhandled)
  })
})
