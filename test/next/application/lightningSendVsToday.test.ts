import { LIGHTNING_SEND } from '@arkade-os/solver-next/domain/swap/routes.js'
import { RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { describe, expect, it } from 'vitest'
import { decodeInvoice } from '@arkade-os/solver-core/invoice/decode.js'
import { planPayment, planSend, type SendReads } from '@arkade-os/solver-core/core/sendPlan.js'
import { rawDelaySeconds } from '@arkade-os/solver-core/core/timelocks.js'
import { SendSwapService } from '@arkade-os/solver-corridors/send/orchestrator.js'
import { FromArkadeLockupReader } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup_reader.js'
import { ToLightningPayment } from '@arkade-os/solver-next/infrastructure/legs/to_lightning_payment.js'
import { lightningSendStep } from '@arkade-os/solver-next/infrastructure/db/lightning_send_step.js'
import {
  swapFromLightningSendRow,
  type LightningSendRecord,
} from '@arkade-os/solver-next/infrastructure/db/lightning_send_row.js'
import type { ClientLockupContract } from '@arkade-os/solver-next/ports/arkade.js'
import { forgeInvoiceWithPreimage } from '@arkade-os/solver-rails-fake/ln/fake/bolt11.js'
import { hex } from '@scure/base'
import type { HtlcBlocks } from '@arkade-os/solver-next/domain/contract/lightning_payment.js'
import type { PayInvoiceParams } from '@arkade-os/solver-next/ports/lightning.js'
import { t, d } from '../domain/support.js'
import { Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { fromToday, toToday, type TodaysOutput, withTxid } from './support.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

const MINUTE = 60
const HOUR = 60 * MINUTE
const NOW = 1_800_000_000
const AMOUNT = 10_030
const STATES = ['quoted', 'funded', 'paying', 'paid', 'claiming', 'claimed', 'refused', 'stuck'] as const

const INVOICES = [9, 40, 144].map((minFinalCltvBlocks) => {
  const forged = forgeInvoiceWithPreimage({
    network: 'bcrt',
    amountSats: 10_000,
    timestamp: NOW - HOUR,
    expirySeconds: 30 * 24 * HOUR,
    minFinalCltvBlocks,
  })
  return { ...decodeInvoice(forged.invoice), preimage: hex.encode(forged.preimage) }
})

interface Situation {
  /** A row whose state was set by hand keeps or lacks a preimage whatever the state says. */
  handEdited: 'no' | 'preimage' | 'no_preimage'
  state: (typeof STATES)[number]
  invoice: (typeof INVOICES)[number]
  quotedAt: number
  invoiceExpiresAt: number
  refundOpensAt: number
  quotedRefundDeadline: number | null
  rawRefundAloneDelay: number
  outputs: TodaysOutput[]
  lockedSats: number | null
  adopted: { txid: string; vout: number; value: number }[] | null
  keyStillOurs: boolean
  approved: boolean
  enforcesRouteCltv: boolean
  routeCltvBudget: number
  batchReady: boolean
  network: string
  maxWait: number
}

// Built once and pointed at one situation at a time.
let s: Situation
const cannotSay = async (): Promise<never> => Promise.reject(new Error('the node cannot say'))
const SILENT = { getSendHtlcState: cannotSay, walletFingerprint: cannotSay, getOwnInvoiceState: cannotSay }

const notCalled = async (): Promise<never> => {
  throw new Error('the decision must not pay')
}

// Today's pay deadline is a private method of the send service. It is called on a stand-in holding only what it reads.
const service = SendSwapService.prototype as unknown as {
  payDeadline(this: unknown, row: unknown, refundDeadline: number): Promise<number>
  availableLockups: unknown
}
const standIn = {
  deps: { arkade: { findLockups: async () => s.outputs, findSweptLockups: async () => [] }, network: '' },
  now: () => NOW,
  batchClaimReady: () => s.batchReady,
  availableLockups: service.availableLockups,
}

const rowOf = (s: Situation) => {
  const funded = !['quoted', 'refused'].includes(s.state)
  const sent = ['paying', 'paid', 'claiming', 'claimed'].includes(s.state)
  const paid = ['paid', 'claiming', 'claimed'].includes(s.state)
  return {
    id: 'swap-1',
    state: s.state,
    createdAt: s.quotedAt,
    updatedAt: NOW - 1,
    invoice: s.invoice.invoice,
    paymentHash: s.invoice.paymentHash,
    amountSats: AMOUNT,
    invoiceSats: s.invoice.amountSats,
    invoiceExpiresAt: s.invoiceExpiresAt,
    quotedRefundDeadline: s.quotedRefundDeadline,
    refundWithoutReceiverDelay: s.rawRefundAloneDelay,
    pkScript: 'pk',
    lockupTxid: funded ? 'tx0' : null,
    lockupVout: funded ? 0 : null,
    lockupValue: funded ? s.lockedSats : null,
    lockupOutpoints: funded && s.adopted !== null ? JSON.stringify(s.adopted) : null,
    payAttemptedAt: sent ? NOW - 30 : null,
    paymentId: sent ? 'pay-1' : null,
    preimage:
      s.handEdited === 'no'
        ? paid
          ? s.invoice.preimage
          : null
        : s.handEdited === 'preimage'
          ? s.invoice.preimage
          : null,
    claimArkTxid: s.state === 'claimed' ? 'claim' : null,
    refundArkTxid: null,
    refundOutcome: null,
    failureReason: ['refused', 'stuck'].includes(s.state) ? 'gave up' : null,
    rfqId: null,
  } satisfies LightningSendRecord & Record<string, unknown>
}

const READS = {
  now: () => NOW,
  lockupTimeout: () => s.maxWait,
  maxLockupOutputs: () => 4,
  providerKeyCurrent: () => s.keyStillOurs,
  invoiceProbe: () => 'own',
  backendName: () => undefined,
  routeCltvBudgetBlocks: () => s.routeCltvBudget,
  enforcesRouteCltv: () => s.enforcesRouteCltv,
  hintDenylist: () => new Set<string>(),
  lockups: async () => ({
    held: s.outputs.reduce((sum, o) => sum + o.value, 0),
    spendable: s.outputs.filter((o) => !o.assets?.length),
  }),
  refundDeadline: async () => s.refundOpensAt,
  coupledReceive: async () => null,
  failedReceive: async () => null,
  payDeadline: (refundDeadline: number) =>
    service.payDeadline.call({ ...standIn, deps: { ...standIn.deps, network: s.network } }, rowOf(s), refundDeadline),
  approved: async () => s.approved,
} as unknown as SendReads

const contractOf = (s: Situation): ClientLockupContract => {
  const row = rowOf(s)
  return {
    id: SwapId.of(row.id),
    outputScript: OutputScript.of(row.pkScript),
    amountSats: AMOUNT,
    lockedSats: row.lockupValue,
    adopted: row.lockupOutpoints === null ? null : (s.adopted?.map(withTxid) ?? null),
    quotedAt: t(s.quotedAt),
    quotedRefundOpensAt: Timestamp.ofUnixSecondsOrNull(s.quotedRefundDeadline),
    refundLocktime: s.refundOpensAt,
    refundWithoutReceiverDelay: s.rawRefundAloneDelay,
  }
}
const blocksOf = (s: Situation): HtlcBlocks => ({
  finalCltvDelta: s.invoice.minFinalCltvBlocks,
  maxRouteHintCltvDelta: s.invoice.worstRouteHintCltvBlocks,
  minRouteHintCltvDelta: s.invoice.bestRouteHintCltvBlocks,
  routeCltvBudget: s.routeCltvBudget,
  enforcesRouteCltv: s.enforcesRouteCltv,
})

const LEGS = {
  from: new FromArkadeLockupReader(
    { contract: async () => contractOf(s) },
    {
      available: async () => s.outputs.map(fromToday),
      isClaimKeyCurrent: () => s.keyStillOurs,
      canClaimExpiredBatch: (contract) => s.network === 'regtest' || (s.batchReady && contract.adopted !== null),
      refundOpensAt: async () => t(s.refundOpensAt),
      unilateralRefundDelay: () => d(rawDelaySeconds(s.rawRefundAloneDelay)),
    },
    {
      maxLockupOutputs: 4,
      maxLockupWait: d(15 * MINUTE),
      isExpiryRequired: true,
      cover: 'all_at_the_address',
      neededUntil: null,
    },
  ),
  to: new ToLightningPayment(
    { ...SILENT, payInvoice: notCalled, getPayment: async (id) => ({ id, status: 'pending' }) },
    {
      of: async () => ({
        invoice: s.invoice.invoice,
        blocks: blocksOf(s),
        quotedRoutingFeeSats: null,
        idempotencyKey: null,
      }),
    },
  ),
}

// Once the payment is started today's planner hands over to code that is not compared yet.
const HANDED_OVER = ['paying', 'paid', 'claiming']

describe('the Lightning send decision', () => {
  it('is the one production makes today, on 5,000 random rows read from the table', async () => {
    let seed = 20261128
    const next = () => (seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296) / 4_294_967_296
    const pick = <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]!
    const reached = new Set<string>()

    for (let i = 0; i < 5_000; i++) {
      const invoice = pick(INVOICES)
      const routeCltvBudget = pick([432, 432, 100])
      const worst = invoice.minFinalCltvBlocks + routeCltvBudget
      const untilRefund = pick([
        90 * MINUTE,
        2 * HOUR + worst * 600,
        2 * HOUR + invoice.minFinalCltvBlocks * 600,
        400 * HOUR,
      ])
      const refundOpensAt = NOW + (next() < 0.5 ? 400 * HOUR : untilRefund + pick([-1, 0, 1, MINUTE]))
      const inFifths = next() < 0.05
      const outputs = Array.from({ length: inFifths ? 5 : pick([0, 1, 1, 1, 2, 5]) }, (_, n) => ({
        txid: `tx${n}`,
        vout: 0,
        value: inFifths ? AMOUNT / 5 : pick([AMOUNT, AMOUNT, AMOUNT, 5_000, 5_030, 1, AMOUNT + 1]),
        ...(!inFifths && next() < 0.05 ? { assets: [{}] } : {}),
        ...(next() < 0.3 ? { expiresAt: NOW + pick([HOUR, 5 * HOUR, 500 * HOUR]) } : {}),
      }))
      const taken = outputs.filter((o) => !('assets' in o)).map(({ txid, vout, value }) => ({ txid, vout, value }))
      const quotedAt = NOW - pick([0, MINUTE, 14 * MINUTE, 15 * MINUTE, 16 * MINUTE])
      const rawRefundAloneDelay = next() < 0.85 ? 4_194_304 - 512 : pick([512, 86_400 + 512])
      const aloneAfter = rawDelaySeconds(rawRefundAloneDelay)
      s = {
        state: pick([...STATES, 'quoted', 'funded', 'funded', 'funded', 'funded']),
        invoice,
        quotedAt,
        invoiceExpiresAt: NOW + pick([0, -1, 2 * MINUTE - 1, 2 * MINUTE, 20 * MINUTE, HOUR, HOUR]),
        refundOpensAt,
        // Around the moment the client could refund alone, so that which deadline is judged decides the answer.
        quotedRefundDeadline: pick([null, refundOpensAt, refundOpensAt, quotedAt + aloneAfter + pick([-1, 0, 1])]),
        rawRefundAloneDelay,
        outputs,
        lockedSats: pick([AMOUNT, AMOUNT, AMOUNT, AMOUNT, null, AMOUNT - 1]),
        adopted: next() < 0.8 && taken.length > 0 ? taken : null,
        keyStillOurs: next() < 0.95,
        approved: next() < 0.9,
        enforcesRouteCltv: next() < 0.5,
        routeCltvBudget,
        batchReady: next() < 0.3,
        network: pick(['regtest', 'mutinynet', 'bitcoin']),
        maxWait: 15 * MINUTE,
        handEdited: next() < 0.9 ? 'no' : pick(['preimage', 'no_preimage'] as const),
      }
      const row = rowOf(s)
      const old = await planSend(row as never, READS)
      const before = swapFromLightningSendRow(row)
      const gates = { isApproved: async () => s.approved, takeDeposit: async () => true }
      const decision = await new RouteLegs(LIGHTNING_SEND, LEGS, gates).decide(before, t(NOW))
      const step = HANDED_OVER.includes(s.state) ? { kind: 'hand_over' } : lightningSendStep(before, decision)
      // On purpose: a funded row holding its preimage is claimed, where today's planner goes by the state.
      if (s.state === 'funded' && s.handEdited === 'preimage') {
        expect(step).toEqual({ kind: 'settle' })
        continue
      }
      const { do: kind, ...details } = old
      expect(step, JSON.stringify({ ...s, invoice: s.invoice.minFinalCltvBlocks })).toEqual({ kind, ...details })
      if (step.kind === 'adopt_lockup') {
        expect((await LEGS.from.read(before)).spendable.map(toToday)).toEqual(outputs.filter((o) => !('assets' in o)))
      }
      reached.add(
        step.kind === 'fail'
          ? (step as { reason: string }).reason.replace(/\d+/g, 'N')
          : `${s.state === 'quoted' || s.state === 'funded' ? s.state : 'later'}:${step.kind}`,
      )
    }
    expect([...reached].sort()).toMatchInlineSnapshot(`
      [
        "funded:start_paying",
        "funded:wait",
        "invoice expired before funding completed",
        "later:hand_over",
        "later:wait",
        "lockup arrived after the funding deadline",
        "lockup funded in N outputs, over N",
        "lockup funded on an asset vtxo a claim cannot spend: N held, N spendable",
        "lockup timeout",
        "lockup timeout with partial N sats",
        "overfunded lockup: N > N sats",
        "provider key rotated since quote; refusing to pay an unclaimable lockup",
        "quoted:adopt_lockup",
        "quoted:wait",
        "refused to pay: claim_window_too_short",
        "refused to pay: cltv_budget_too_short",
        "refused to pay: invoice_expired",
        "refused to pay: invoice_expires_too_soon",
        "refused to pay: lockup_insufficient",
        "refused to pay: uncapped_route_deadline_too_short",
        "refused to proceed: client solo refund opens before the quoted refund",
      ]
    `)
  }, 60_000)

  it('sends the order production would send, on 3,000 random payments', async () => {
    let seed = 20261203
    const next = () => (seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296) / 4_294_967_296
    const pick = <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]!
    let paid = 0

    for (let i = 0; i < 3_000; i++) {
      const invoice = pick(INVOICES)
      const routeCltvBudget = pick([432, 432, 100])
      const enforcesRouteCltv = next() < 0.5
      const payDeadline = NOW + pick([3, 10, 80, 100, 400]) * HOUR + pick([-1, 0, 1, 599, 600])
      const quotedRoutingFeeSats = pick([null, null, 7, 120])
      const old = await planPayment(
        {
          idempotencyKey: `swap-${invoice.paymentHash}`,
          createdAt: NOW - MINUTE,
          invoice: invoice.invoice,
          refundWithoutReceiverDelay: 4_194_304 - 512,
          quotedRefundDeadline: NOW,
          quotedRoutingFeeSats,
        },
        true,
        {
          now: () => NOW,
          providerKeyCurrent: () => true,
          refundDeadline: async () => payDeadline,
          hintDenylist: () => new Set<string>(),
          routeCltvBudgetBlocks: () => routeCltvBudget,
          enforcesRouteCltv: () => enforcesRouteCltv,
          payDeadline: async () => payDeadline,
        },
      )
      if (old.do !== 'pay') {
        continue
      }
      paid += 1

      const orders: PayInvoiceParams[] = []
      const leg = new ToLightningPayment(
        {
          ...SILENT,
          payInvoice: async (order) => (orders.push(order), { id: 'pay-1', status: 'pending' }),
          getPayment: notCalled,
        },
        {
          of: async () => ({
            invoice: invoice.invoice,
            quotedRoutingFeeSats,
            idempotencyKey: null,
            blocks: {
              finalCltvDelta: invoice.minFinalCltvBlocks,
              maxRouteHintCltvDelta: invoice.worstRouteHintCltvBlocks,
              minRouteHintCltvDelta: invoice.bestRouteHintCltvBlocks,
              routeCltvBudget,
              enforcesRouteCltv,
            },
          }),
        },
      )
      s = { ...s, state: 'funded', invoice, handEdited: 'no' }
      const funded = swapFromLightningSendRow(rowOf(s)).record(
        'from',
        { state: 'locked', units: BigInt(AMOUNT), refundOpensAt: t(payDeadline) },
        t(NOW),
      )
      await leg.fill(funded, t(NOW))
      const { do: _pay, ...order } = old
      expect(orders).toEqual([{ invoice: invoice.invoice, ...order }])
    }
    expect(paid).toBeGreaterThan(1_500)
  })
})
