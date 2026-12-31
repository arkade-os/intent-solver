import { LIGHTNING_RECEIVE } from '@arkade-os/solver-next/domain/swap/routes.js'
import { NO_GATES, RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { hex } from '@scure/base'
import { describe, expect, it } from 'vitest'
import { planReceive, type ReceivePlanRow, type ReceiveReads } from '@arkade-os/solver-core/core/receivePlan.js'
import { rawDelaySeconds } from '@arkade-os/solver-core/core/timelocks.js'
import { adoptFunding } from '@arkade-os/solver-corridors/legs/arkadeLockup.js'
import { FromLightningHold } from '@arkade-os/solver-next/infrastructure/legs/from_lightning_hold.js'
import { ToArkadeLockup } from '@arkade-os/solver-next/infrastructure/legs/to_arkade_lockup.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import {
  swapFromLightningReceiveRow,
  type LightningReceiveRecord,
} from '@arkade-os/solver-next/infrastructure/db/lightning_receive_row.js'
import {
  collapseRefunds,
  lightningReceiveStep,
  type LightningReceiveStep,
} from '@arkade-os/solver-next/infrastructure/db/lightning_receive_step.js'
import type { LockupOutpoint } from '@arkade-os/solver-next/ports/arkade.js'
import type { HoldState } from '@arkade-os/solver-core/ports/lightning.js'
import { SECRET, t, d } from '../domain/support.js'
import { lockupContract, holdFromToday } from './support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'

const MINUTE = 60
const PAYOUT = 4_950
const HASH = Hashlock.ofPreimage(SECRET)
const QUOTED_AT = 1_800_000_000
const INVOICE_EXPIRES_AT = QUOTED_AT + 30 * MINUTE
const REFUND_OPENS_AT = QUOTED_AT + 120 * MINUTE

// Seeded so a failure can be replayed.
const random = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296
}

type State =
  | 'quoted'
  | 'armed'
  | 'armed_fill_started'
  | 'funded'
  | 'claimed'
  | 'refunding'
  | 'settled'
  | 'refunded'
  | 'refused'
  | 'stuck'

/** One moment of one swap: what is on record, and what the node and Arkade show. */
interface Situation {
  state: State
  /** A row whose state was set by hand keeps or lacks a preimage whatever the state says. */
  handEdited: 'no' | 'preimage' | 'no_preimage'
  now: number
  hold: HoldState
  /** What the swap saved when it was armed. */
  savedHtlcExpiresAt: number | null
  history: LockupOutpoint[]
  /** Our output sits in a batch that expired: the history calls it unspent, and it cannot be spent. */
  batchExpired: boolean
  claimedOn: string | null
  pendingRefund: string | null
  /** The row says it was filled and names no output: it should never happen, and both sides must say the same. */
  outpointMissing: 'no' | 'txid' | 'vout'
  canRefundUnrolled: boolean
  /** An admin refunded by hand: the transaction is on the row, and the row is still refunding. */
  refundOnRecord: boolean
  rawRefundAloneDelay: number
  isUnilateralRefundIgnored: boolean
  enteredStateAt: number
}

const RECORDED = { txid: Txid.of('pay'), vout: 0 }
const isRecorded = (o: { txid: string; vout: number }) => o.txid === RECORDED.txid && o.vout === RECORDED.vout
const spendableOf = (s: Situation) =>
  s.history.filter((o) => !o.spent && !o.unrolled && !(s.batchExpired && isRecorded(o)))
const preimageOn = (s: Situation, outpoints: readonly { txid: string; vout: number }[]) =>
  outpoints.some((o) => `${o.txid}:${o.vout}` === s.claimedOn)

/** The row as `receive_swap` holds it. Both sides read this one. */
const rowOf = (s: Situation): LightningReceiveRecord & ReceivePlanRow => {
  const fillStarted = s.state === 'armed_fill_started'
  const lockupRecorded = !['quoted', 'armed', 'armed_fill_started', 'refused'].includes(s.state)
  const claimed = s.state === 'claimed' || s.state === 'settled'
  return {
    id: 'swap-1',
    state: s.state === 'armed_fill_started' ? 'armed' : s.state,
    updatedAt: s.enteredStateAt,
    paymentHash: HASH,
    amountSats: 5_000,
    payoutSats: PAYOUT,
    invoiceExpiresAt: INVOICE_EXPIRES_AT,
    htlcExpiresAt: s.state === 'quoted' ? null : s.savedHtlcExpiresAt,
    fundStartedAt: fillStarted ? s.enteredStateAt : null,
    refundWithoutReceiverDelay: s.rawRefundAloneDelay,
    arkadeLockupTxid: lockupRecorded && s.outpointMissing !== 'txid' ? RECORDED.txid : null,
    arkadeLockupVout: lockupRecorded && s.outpointMissing === 'no' ? RECORDED.vout : null,
    settleAttemptedAt: s.state === 'settled' ? s.enteredStateAt : null,
    preimage: s.handEdited === 'no' ? (claimed ? SECRET : null) : s.handEdited === 'preimage' ? SECRET : null,
    refundArkTxid: s.state === 'refunded' || (s.state === 'refunding' && s.refundOnRecord) ? 'refund-tx' : null,
    failureReason: s.state === 'refused' || s.state === 'stuck' ? 'a reason' : null,
    rfqId: null,
  }
}

// Built once and pointed at one situation at a time: sixty thousand sets of them is what a busy test worker chokes on.
let s: Situation
const CONTRACT = lockupContract(HASH, PAYOUT)
const SECRET_BYTES = hex.decode(SECRET)

// As the orchestrator builds them today.
const READS: ReceiveReads = {
  now: () => s.now,
  acceptsUnilateralGap: () => s.isUnilateralRefundIgnored,
  canRefundUnrolled: () => s.canRefundUnrolled,
  hold: async () => s.hold,
  coupledSend: async () => null,
  coupledRefundDeadline: async () => 0,
  coupledLockupFunded: async () => false,
  earlierFunding: async () => adoptFunding(s.history, PAYOUT),
  refundDeadline: async () => REFUND_OPENS_AT,
  spendable: async () => spendableOf(s),
  refundOpen: async () => s.now >= REFUND_OPENS_AT,
  claim: async () => {
    const searched = s.history.some(isRecorded) ? s.history : [...s.history, RECORDED]
    return { history: s.history, preimage: preimageOn(s, searched) ? SECRET : null }
  },
  ownRefund: async () => s.pendingRefund,
  holdSettled: async () => s.hold.status === 'settled',
}

const legsWith = (isUnilateralRefundIgnored: boolean, canRefundUnrolled: boolean) => ({
  from: new FromLightningHold({
    getHoldState: async () => holdFromToday(s.hold),
    settleHold: async () => undefined,
    cancelHold: async () => undefined,
  }),
  to: new ToArkadeLockup(
    { contract: async () => CONTRACT },
    {
      canRefundUnrolled,
      spendable: async () => spendableOf(s),
      history: async () => s.history,
      claimPreimage: async (_contract, outpoints) => (preimageOn(s, outpoints) ? SECRET_BYTES : null),
      fund: async () => null,
      refund: async (_contract, outputs) => ({ txid: Txid.of('refund-tx'), spent: outputs }),
      finalizePendingRefund: async () => (s.pendingRefund === null ? null : Txid.of(s.pendingRefund)),
      isRefundOpen: async () => s.now >= REFUND_OPENS_AT,
      refundOpensAt: async () => t(REFUND_OPENS_AT),
      unilateralRefundDelay: () => d(rawDelaySeconds(s.rawRefundAloneDelay)),
    },
    { isUnilateralRefundIgnored },
  ),
})
const LEGS = [false, true].map((accepts) => [false, true].map((unrolled) => legsWith(accepts, unrolled)))
const legs = () => LEGS[Number(s.isUnilateralRefundIgnored)]![Number(s.canRefundUnrolled)]!

const today = (row: ReceivePlanRow): Promise<{ do: string; reason?: string }> => planReceive(row, READS)

// Where the new decision differs from today's on purpose. Each is safer, and takes one tick less.
const intended = (s: Situation, old: { do: string }, step: LightningReceiveStep): string | null => {
  const claimReadable = preimageOn(s, s.history.some(isRecorded) ? s.history : [...s.history, RECORDED])
  if (s.state === 'funded' && old.do === 'start_refund' && step.kind === 'record_claim' && claimReadable) {
    return 'refund open and our output still there: today starts the refund and reads the claim a tick later'
  }
  if (s.state === 'refused' && s.handEdited === 'preimage' && step.kind === 'stuck') {
    return 'a refused row that holds the preimage: the client took our lockup, so a person looks at it'
  }
  const ourOutput = s.history.find(isRecorded)
  const neitherSpentNorSpendable = ourOutput?.spent === false && !spendableOf(s).some(isRecorded)
  if (s.state === 'refunding' && old.do === 'record_refund' && neitherSpentNorSpendable) {
    return 'our output is neither spent nor spendable: a refund the server finished cannot have spent it'
  }
  return null
}

const rows = function* (seed: number, count: number): Generator<LightningReceiveRecord & ReceivePlanRow> {
  const next = random(seed)
  const pick = <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]!
  const TIMES = [-1, 0, 1].flatMap((d) => [INVOICE_EXPIRES_AT + d, REFUND_OPENS_AT + d, REFUND_OPENS_AT + 120 + d])
  const anyTime = () => (next() < 0.5 ? pick(TIMES) : QUOTED_AT + Math.floor(next() * 400 * MINUTE))
  const lockup = (): LockupOutpoint[] => {
    const outputs: LockupOutpoint[] = []
    if (next() < 0.7) {
      outputs.push({ txid: Txid.of('pay'), vout: 0, value: PAYOUT, spent: next() < 0.5, unrolled: next() < 0.15 })
    }
    if (next() < 0.3) {
      outputs.push({ txid: Txid.of('dust'), vout: 0, value: 330, spent: next() < 0.3, unrolled: false })
    }
    if (next() < 0.15) {
      outputs.push({ txid: Txid.of('twin'), vout: 1, value: PAYOUT, spent: next() < 0.5, unrolled: false })
    }
    return outputs
  }

  for (let i = 0; i < count; i++) {
    const now = anyTime()
    const history = lockup()
    s = {
      state: pick([
        ...(['quoted', 'armed', 'armed_fill_started', 'funded', 'claimed', 'refunding'] as const),
        ...(['quoted', 'armed', 'armed_fill_started', 'funded', 'claimed', 'refunding'] as const),
        ...(['settled', 'refunded', 'refused', 'stuck'] as const),
      ]),
      handEdited: next() < 0.9 ? 'no' : pick(['preimage', 'no_preimage'] as const),
      now,
      hold: {
        status: pick(['pending', 'armed', 'armed', 'armed', 'settled', 'cancelled', 'unknown'] as const),
        expiresAt: next() < 0.1 ? null : now + Math.floor((next() * 300 - 20) * MINUTE),
      },
      savedHtlcExpiresAt: next() < 0.1 ? null : pick([now - 1, now, now + 1, now + 200 * MINUTE]),
      history,
      batchExpired: next() < 0.2,
      claimedOn: next() < 0.4 ? pick(['pay:0', 'twin:1', 'dust:0']) : null,
      pendingRefund: next() < 0.2 ? 'refund-tx' : null,
      outpointMissing: next() < 0.97 ? 'no' : pick(['txid', 'vout'] as const),
      canRefundUnrolled: next() < 0.7,
      refundOnRecord: next() < 0.15,
      rawRefundAloneDelay: pick([6, 144, 512, 1024, 4096, 20_480]),
      isUnilateralRefundIgnored: next() < 0.3,
      enteredStateAt: pick([now, now - 119, now - 120, now - 121, now - 10_000]),
    }
    // Only what can really happen: a claim needs a spent output, and a swap is recorded funded once its output was seen.
    const claimed = history.find((o) => `${o.txid}:${o.vout}` === s.claimedOn)
    if (s.claimedOn !== null && claimed?.spent !== true) {
      s.claimedOn = null
    }
    if (s.hold.expiresAt !== null && s.hold.expiresAt < 0) {
      s.hold = { ...s.hold, expiresAt: null }
    }

    yield rowOf(s)
  }
}

describe('the Lightning receive decision', () => {
  it('is the one production makes today, on 10,000 random rows read from the table', async () => {
    const counts: Record<string, number> = {}
    const onPurpose = new Set<string>()
    for (const row of rows(20261127, 10_000)) {
      const said = await today(row)
      const old = collapseRefunds(said)
      const before = swapFromLightningReceiveRow(row)
      const ours = lightningReceiveStep(
        before,
        await new RouteLegs(LIGHTNING_RECEIVE, legs(), NO_GATES).decide(before, t(s.now)),
      )
      counts[old.kind] = (counts[old.kind] ?? 0) + 1
      const same = old.kind === ours.kind && (old.reason ?? null) === (ours.reason ?? null)
      const why = same ? null : intended(s, said, ours)
      if (why !== null) {
        onPurpose.add(why)
      }
      if (!same && why === null) {
        throw new Error(`differs on ${JSON.stringify(s)}: today ${JSON.stringify(old)}, ours ${JSON.stringify(ours)}`)
      }
    }
    expect(onPurpose.size).toBe(3)
    expect(Object.keys(counts).sort()).toEqual(
      ['adopt', 'arm', 'fail', 'fund', 'record_claim', 'record_refund', 'refund', 'settle', 'stuck', 'wait'].sort(),
    )
  }, 60_000)
})
