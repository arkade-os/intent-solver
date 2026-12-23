import { describe, expect, it } from 'vitest'
import { maxRoutingFeeSats } from '@arkade-os/solver-core/core/limits.js'
import {
  hintCltvBlocks,
  lockupDeadlineFor,
  payableCltvBlocks,
  refundWithoutReceiverDelayCovers,
} from '@arkade-os/solver-core/core/send.js'
import { planPolledPayment, planSend, type SendReads } from '@arkade-os/solver-core/core/sendPlan.js'
import { rawDelaySeconds } from '@arkade-os/solver-core/core/timelocks.js'
import {
  clientMayRefundAloneEarly,
  lockupDeadline,
  whatToDoWithTheLockup,
} from '@arkade-os/solver-next/domain/contract/arkade_lockup.js'
import {
  blocksThePaymentMayTake,
  routingFeeCapSats,
  tooSoonToBelieveNoRecord,
} from '@arkade-os/solver-next/domain/contract/lightning_payment.js'
import type { HtlcBlocks } from '@arkade-os/solver-next/domain/contract/lightning_payment.js'
import { Duration } from '@arkade-os/solver-next/domain/shared/time.js'
import { t } from '../support.js'

const MINUTE = 60
const HOUR = 60 * MINUTE
const NOW = 1_800_000_000
const after = (seconds: number) => NOW + seconds

const BLOCKS: HtlcBlocks = {
  finalHop: 40,
  worstRouteHint: 0,
  bestRouteHint: 0,
  routeBudget: 432,
  nodeCapsTheRoute: true,
}

describe('the payment of a Lightning send', () => {
  it('caps the payment so its HTLC is over two hours before the refund opens', () => {
    expect(blocksThePaymentMayTake(BLOCKS, t(after(2 * HOUR + 100 * 10 * MINUTE)), t(NOW))).toBe(100)
    expect(blocksThePaymentMayTake(BLOCKS, t(after(1_000 * HOUR)), t(NOW))).toBe(40 + 432)
  })

  it('does not believe a missing payment for a minute after sending it', () => {
    expect(tooSoonToBelieveNoRecord(t(after(-59)), t(NOW))).toBe(true)
    expect(tooSoonToBelieveNoRecord(t(after(-60)), t(NOW))).toBe(false)
    expect(tooSoonToBelieveNoRecord(null, t(NOW))).toBe(false)
  })
})

describe('the Lightning send rules against production', () => {
  const random = (seed: number) => () => {
    seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296
    return seed / 4_294_967_296
  }

  // `expect` is too slow for a loop this long.
  const same = (ours: unknown, today: unknown, what: string): void => {
    if (ours !== today && JSON.stringify(ours) !== JSON.stringify(today)) {
      throw new Error(`${what}: ours ${JSON.stringify(ours)}, today ${JSON.stringify(today)}`)
    }
  }

  it('agree on 300,000 random situations, 20,000 of them with a lockup', async () => {
    const next = random(20261127)
    const pick = <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]!
    const around = (center: number) => center + pick([-1, 0, 1, -MINUTE, MINUTE, -HOUR, HOUR, 0, 0])
    let s = { heldSats: 0, spendable: [] as { value: number }[], longestWait: 0, maxOutputs: 0 }
    const reads = {
      now: () => NOW,
      lockupTimeout: () => s.longestWait,
      maxLockupOutputs: () => s.maxOutputs,
      lockups: async () => ({ held: s.heldSats, spendable: s.spendable }),
    } as unknown as SendReads
    const reached = new Set<string>()

    for (let i = 0; i < 300_000; i++) {
      const blocks: HtlcBlocks = {
        finalHop: pick([9, 18, 40, 80, 144, 500]),
        worstRouteHint: pick([0, 0, 40, 144, 1_000]),
        bestRouteHint: pick([0, 0, 40, 144]),
        routeBudget: pick([432, 2_016, 100]),
        nodeCapsTheRoute: next() < 0.5,
      }
      const cltv = {
        minFinalCltvBlocks: blocks.finalHop,
        worstRouteHintCltvBlocks: blocks.worstRouteHint,
        bestRouteHintCltvBlocks: blocks.bestRouteHint,
        routeCltvBudgetBlocks: blocks.routeBudget,
        enforcesRouteCltv: blocks.nodeCapsTheRoute,
      }
      const hint = hintCltvBlocks(cltv)
      const worst = blocks.finalHop + hint + blocks.routeBudget
      const untilRefund = pick([
        0,
        90 * MINUTE,
        2 * HOUR,
        2 * HOUR + worst * 600,
        2 * HOUR + (blocks.finalHop + hint) * 600,
      ])
      const refundOpensAt = after(around(next() < 0.7 ? untilRefund : 400 * HOUR))
      const invoiceExpiresAt = after(around(pick([0, 2 * MINUTE, 17 * MINUTE, HOUR, HOUR])))
      const cap = payableCltvBlocks(cltv, refundOpensAt, NOW)
      same(blocksThePaymentMayTake(blocks, t(refundOpensAt), t(NOW)), cap, `cap ${i}`)

      const amountSats = pick([10_000, 1, 4_999, 5_001, 123_457, 1_000_000])
      same(routingFeeCapSats(amountSats), maxRoutingFeeSats(amountSats), `fee cap ${i}`)

      const quotedAt = after(-pick([0, MINUTE, 14 * MINUTE, 15 * MINUTE, 16 * MINUTE, HOUR]))
      const longestWait = pick([15 * MINUTE, 15 * MINUTE, 5 * MINUTE, 2 * HOUR])
      same(
        lockupDeadline(t(quotedAt), t(invoiceExpiresAt), Duration.seconds(longestWait)).toUnixSeconds(),
        lockupDeadlineFor(quotedAt, invoiceExpiresAt, longestWait),
        `lockup deadline ${i}`,
      )
      const rawDelay = pick([512, 1_024, 4_096, 86_400 + 512, 144, 12])
      same(
        clientMayRefundAloneEarly(Duration.seconds(rawDelaySeconds(rawDelay)), t(refundOpensAt), t(quotedAt)),
        !refundWithoutReceiverDelayCovers(rawDelay, refundOpensAt, quotedAt),
        `refund alone ${i}`,
      )

      // Today's lockup verdict is only reachable through an async call, and a long loop of awaits is slow on Node 22.
      if (i % 15 === 0) {
        const spendableSats = Array.from({ length: pick([0, 1, 1, 1, 2, 5]) }, () =>
          pick([10_000, 5_000, 2_000, 1, 10_001]),
        )
        const heldSats = spendableSats.reduce((sum, sats) => sum + sats, 0) + pick([0, 0, 0, 10_000, 3])
        const maxOutputs = pick([1, 4])
        s = { heldSats, spendable: spendableSats.map((value) => ({ value })), longestWait, maxOutputs }
        const row = { state: 'quoted', createdAt: quotedAt, invoice: '', invoiceExpiresAt, amountSats: 10_000 }
        const old = await planSend(row as never, reads)
        const step = whatToDoWithTheLockup(
          { heldSats, spendableSats },
          {
            amountSats: 10_000,
            maxOutputs,
            quotedAt: t(quotedAt),
            invoiceExpiresAt: t(invoiceExpiresAt),
            longestWait: Duration.seconds(longestWait),
          },
          t(NOW),
        )
        const expected =
          old.do === 'fail'
            ? { kind: 'refuse', reason: old.reason, heldSats: old.lockupValue ?? null }
            : { kind: old.do === 'adopt_lockup' ? 'adopt' : 'wait' }
        same(step, expected, `lockup ${i}`)
        reached.add(step.kind === 'refuse' ? step.reason.replace(/\d+/g, 'N') : step.kind)
      }

      const sentAt = pick([null, after(-59), after(-60), after(-1), after(-HOUR)])
      const polled = pick([
        { status: 'failed', evidence: 'no_record' },
        { status: 'failed', evidence: 'terminal' },
        { status: 'failed' },
        { status: 'pending' },
        { status: 'succeeded' },
      ] as const)
      const noRecord = polled.status === 'failed' && 'evidence' in polled && polled.evidence === 'no_record'
      same(
        noRecord && tooSoonToBelieveNoRecord(sentAt === null ? null : t(sentAt), t(NOW)),
        planPolledPayment({ payAttemptedAt: sentAt }, polled, () => NOW) === 'wait',
        `polled ${i}`,
      )
    }

    expect([...reached].sort()).toEqual([
      'adopt',
      'invoice expired before funding completed',
      'lockup arrived after the funding deadline',
      'lockup funded in N outputs, over N',
      'lockup funded on an asset vtxo a claim cannot spend: N held, N spendable',
      'lockup timeout',
      'lockup timeout with partial N sats',
      'overfunded lockup: N > N sats',
      'wait',
    ])
  }, 60_000)
})
