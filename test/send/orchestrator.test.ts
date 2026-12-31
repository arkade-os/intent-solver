import { createLightningSendShadow } from '@arkade-os/solver-app/ops/lightningSendShadow.js'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AdmissionControl } from '@arkade-os/solver-core/core/admission.js'
import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import {
  SendSwapService,
  type ArkadeOps,
  type CoupledReceiveRow,
  type SendServiceDeps,
} from '@arkade-os/solver-corridors/send/orchestrator.js'
import { CovenantSwapScript } from '@arkade-os/solver-arkade/arkade/covenant.js'
import { scriptHashFromPaymentHash } from '@arkade-os/solver-core/core/preimage.js'
import { decodeInvoice } from '@arkade-os/solver-core/invoice/decode.js'
import { maxRoutingFeeSats } from '@arkade-os/solver-core/core/limits.js'
import { forgeInvoice, forgeInvoiceWithPreimage } from '@arkade-os/solver-rails-fake/ln/fake/bolt11.js'
import { SwapStore } from '@arkade-os/solver-corridors/db/swaps.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { COLLATERAL_ALREADY_ASSIGNED, openSendCollateral } from '@arkade-os/solver-core/core/sendCollateral.js'
import {
  DEFAULT_LOCKUP_TIMEOUT,
  MIN_CLAIM_WINDOW,
  MIN_INVOICE_WINDOW,
  REFUND_SAFETY_MARGIN,
  ROUTE_CLTV_BUDGET_BLOCKS,
  UNENFORCED_ROUTE_CLTV_BUDGET_BLOCKS,
  SECONDS_PER_BLOCK,
  deadlineContainsHtlc,
  refundLocktimeFor,
  refundWithoutReceiverDelayCovers,
  worstCaseHtlcBlocks,
} from '@arkade-os/solver-core/core/send.js'
import { QUOTE_RATE_LIMIT } from '@arkade-os/solver-core/core/rateLimit.js'
import { TickErrorTracker } from '@arkade-os/solver-app/ops/tickErrors.js'
import { MAX_LOCKUP_SPEND_INPUTS, type FundedOutput } from '@arkade-os/solver-arkade/arkade/wallet.js'
import type { UnrolledSpendRecord } from '@arkade-os/solver-arkade/arkade/unrolledSpend.js'
import { PaymentHashRegistered, PaymentNotStarted } from '@arkade-os/solver-core/ports/lightning.js'
import type {
  EstimateSendFeeParams,
  HoldState,
  PayInvoiceParams,
  PaymentResult,
  SendFeeEstimate,
  SendHtlcState,
} from '@arkade-os/solver-core/ports/lightning.js'
import {
  NO_RECORD_GRACE_SECONDS,
  ORPHANED_REGISTRATION_SECONDS,
} from '@arkade-os/solver-corridors/send/orchestrator.js'
import { RFQ_PAIR_SEND, rfqStateFromRow, rfqStatusPayload } from '@arkade-os/solver-corridors/wire/payloads.js'
import { respondToLightningRfqRequest } from '@arkade-os/solver-corridors/corridors/rfq.js'
import { covenantScriptFromRow } from '@arkade-os/solver-corridors/send/arkadeOps.js'
import { rawDelaySeconds, relativeDelayFrom, secondsForBlockRung } from '@arkade-os/solver-core/core/timelocks.js'
import { giveSatsFor } from '@arkade-os/solver-core/core/corridorPolicy.js'
import { RFQ_CONTRACT_VERSIONS, RFQ_UNIFIED_HTLC_V1 } from '@arkade-os/solver-core/core/rfqContract.js'
import { openRfqPreview } from '@arkade-os/solver-app/ops/openRfq.js'
import type { Services } from '@arkade-os/solver-app/ops/services.js'

/**
 * The CLTV terms, with no route hint and an enforcing backend unless stated.
 *
 * One hint argument, applied to BOTH totals: every case here is about the
 * selected value, and the selection itself (`hintCltvBlocks`) is pinned in
 * `test/core/send.test.ts`.
 */
const cltvOf = (
  minFinalCltvBlocks: number,
  routeHintCltvBlocks = 0,
  routeCltvBudgetBlocks = ROUTE_CLTV_BUDGET_BLOCKS,
  enforcesRouteCltv = true,
) => ({
  minFinalCltvBlocks,
  worstRouteHintCltvBlocks: routeHintCltvBlocks,
  bestRouteHintCltvBlocks: routeHintCltvBlocks,
  routeCltvBudgetBlocks,
  enforcesRouteCltv,
})

/**
 * A real mainnet invoice (same fixture the decode tests use): 2100 sats,
 * timestamp 1734606755, expiry 43200s, final CLTV 180 blocks.
 */
const INVOICE =
  'lnbc21u1pnk8larsp526g88ejh9ac0es9j6juxwenzdzvs6hcrphna5pp3jefpukmtk3hqpp5m206npk0fr6k45u8f90capqw48k3pzymlqhk0j98kyx4mz383pkqdz9235x2gr3w45kx6eqvfex7amwypnx77pqdf6k6urnyphhvetjyp6xsefqd3sh57fqv3hkwxqyp2xqcqz95rzjqv9ruzr6quwpsuwmyshlvenk0xm7djrtt8ugt2ja6cx3dkqtccdgvzzxeyqq28qqqqqqqqqqqqqqq9gq2y9qyysgqvu5k5w9q0xe62envhds058r9h8v5uak09hn3uzlw39sqkcuwh34j44gc53j6x6sg0u6yf6l0durxqqekytupxpf66zc7rc9cpav72ssqpcgv3p'
const PAYMENT_HASH = 'da9fa986cf48f56ad387495f8e840ea9ed10889bf82f67c8a7b10d5d8a27886c'
const AMOUNT = 2100
const INVOICE_TIMESTAMP = 1_734_606_755
const INVOICE_EXPIRES_AT = INVOICE_TIMESTAMP + 43_200

/**
 * A forged invoice whose preimage we KNOW. The orchestrator verifies the
 * backend's preimage against the invoice's payment hash before it will claim, so
 * a claim-path test cannot use an arbitrary preimage — it must be P for this
 * invoice's hash. (The real fixture above has an unknown preimage by design.)
 */
const FORGED = forgeInvoiceWithPreimage({
  network: 'bc',
  amountSats: AMOUNT,
  timestamp: INVOICE_TIMESTAMP,
  expirySeconds: 6 * 3600,
})
const FORGED_PREIMAGE = hex.encode(FORGED.preimage)

const keyBytes = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill))
const key = (fill: number): string => hex.encode(keyBytes(fill))

/** The RFQ family requires a client refund pubkey on every quote. */
const CLIENT_REFUND_PUBKEY = hex.encode(keyBytes(11))

// A real, decodable Arkade address for the client's refund destination.
const REFUND_ADDRESS = new CovenantSwapScript({
  receiver: keyBytes(5),
  server: keyBytes(3),
  preimageHash: new Uint8Array(20).fill(9),
  refundLocktime: 1_800_000_000,
  claimDelay: 4096,
  client: keyBytes(11),
  clientRefundDelay: 1024,
  refundWithoutServerDelay: 2048,
  nonInteractiveParameters: {
    emulatorPubkey: keyBytes(9),
    receiverPkScript: Uint8Array.from([0x51, 0x20, ...keyBytes(13)]),
    senderPkScript: Uint8Array.from([0x51, 0x20, ...keyBytes(5)]),
  },
})
  .address('ark', keyBytes(3))
  .encode()

class FakeLn {
  /**
   * Both settable, and they move together — a deployment does not acquire the
   * ability to cap a route without also changing what it budgets for one. The
   * rail-change test below flips the pair; everything else leaves them alone.
   */
  routeCltvBudgetBlocks: number = ROUTE_CLTV_BUDGET_BLOCKS
  enforcesRouteCltv = true
  payCalls: PayInvoiceParams[] = []
  payResult: PaymentResult = { id: 'pay-1', status: 'pending' }
  payments = new Map<string, PaymentResult>()
  /** When set, payInvoice blocks until the promise resolves. */
  payGate: Promise<void> | null = null
  /** When set, payInvoice throws it — the way a rejected RPC leaves the row. */
  payThrows: Error | null = null
  feeEstimate: SendFeeEstimate | null = null
  feeEstimateThrows: Error | null = null
  feeEstimateCalls: EstimateSendFeeParams[] = []
  balance = { availableSats: Number.MAX_SAFE_INTEGER, incomingSats: 0 }
  balanceCalls = 0

  async getBalance() {
    this.balanceCalls += 1
    return this.balance
  }

  async estimateSendFee(params: EstimateSendFeeParams): Promise<SendFeeEstimate | null> {
    this.feeEstimateCalls.push(params)
    if (this.feeEstimateThrows) throw this.feeEstimateThrows
    return this.feeEstimate
  }

  async payInvoice(params: PayInvoiceParams): Promise<PaymentResult> {
    this.payCalls.push(params)
    if (this.payGate) await this.payGate
    if (this.payThrows) throw this.payThrows
    return this.payResult
  }

  /**
   * The send-side HTLC probe (src/ln/port.ts). Null is the ordinary answer —
   * "nothing was ever committed for this hash" — which is what keeps every
   * pre-existing test in this file on the re-submit path.
   */
  sendHtlc: SendHtlcState | null = null
  sendHtlcCalls: string[] = []

  async getSendHtlcState(paymentHash: string): Promise<SendHtlcState | null> {
    this.sendHtlcCalls.push(paymentHash)
    return this.sendHtlc
  }

  getPaymentCalls: string[] = []

  async getPayment(id: string): Promise<PaymentResult> {
    this.getPaymentCalls.push(id)
    const result = this.payments.get(id)
    if (!result) throw new Error(`payment ${id} not found`)
    return result
  }

  /**
   * The self-payment probe (src/ln/port.ts). Null is the ordinary answer —
   * "not one of ours" — which is what keeps every pre-existing test in this
   * file on the ordinary terminal-failure path.
   */
  ownInvoiceState: HoldState | null = null
  ownInvoiceCalls: string[] = []

  async getOwnInvoiceState(paymentHash: string): Promise<HoldState | null> {
    this.ownInvoiceCalls.push(paymentHash)
    return this.ownInvoiceState
  }
}

interface FakeArkade extends ArkadeOps {
  lockups: FundedOutput[]
  sweptLockups: FundedOutput[]
  /**
   * Whether the script's outputs are PROVABLY spent — set independently of
   * {@link lockups} going empty, because the two facts are exactly what the
   * refund sweep has to tell apart: money genuinely moved, versus a
   * `spendableOnly` read that is merely behind.
   */
  lockupsSpent: boolean
  claimCalls: { rowId: string; outputs: FundedOutput[]; preimage: string }[]
  refundCalls: { rowId: string; outputs: FundedOutput[] }[]
  /**
   * The COUPLED receive lockup — the one the client claims, revealing `P`.
   * Not part of `ArkadeOps`: the coupled path's reads are wired through the
   * `coupling` dep, so these are the data the fakes there close over.
   */
  receiveOutpoints: { txid: string; vout: number }[]
  /** The preimage a claim on those outpoints revealed; null until one lands. */
  receivePreimage: Uint8Array | null
}

const fakeArkade = (): FakeArkade => {
  const arkade: FakeArkade = {
    providerPubkey: key(1),
    serverPubkey: key(3),
    emulatorPubkey: key(9),
    receiverPkScript: hex.encode(Uint8Array.from([0x51, 0x20, ...keyBytes(1)])),
    delays: {
      unilateralClaimDelay: 4096,
      unilateralRefundDelay: 4608,
      unilateralRefundWithoutReceiverDelay: 5120,
    },
    hrp: 'ark',
    lockups: [],
    sweptLockups: [],
    lockupsSpent: false,
    claimCalls: [],
    refundCalls: [],
    receiveOutpoints: [],
    receivePreimage: null,
    findLockups: async () => arkade.lockups,
    lockupProvablySpent: async () => arkade.lockupsSpent,
    lockupSpendEvidence: async () => (arkade.lockupsSpent ? ('spent' as const) : ('unspent' as const)),
    claim: async (row, outputs, preimage) => {
      arkade.claimCalls.push({ rowId: row.id, outputs, preimage })
      return 'claim-txid'
    },
    claimDetailed: async (row, outputs, preimage) => ({
      txid: await arkade.claim(row, outputs, preimage),
      inputsActuallySubmitted: outputs,
    }),
    refund: async (row, outputs) => {
      arkade.refundCalls.push({ rowId: row.id, outputs })
      return 'refund-txid'
    },
  }
  return arkade
}

let clock: number
let store: SwapStore
let ln: FakeLn
let arkade: FakeArkade
let service: SendSwapService

const makeService = (over: Partial<SendServiceDeps> = {}) =>
  new SendSwapService({
    store,
    ln,
    arkade,
    limits: { minSats: 500, maxSats: 10_000 },
    invoicePrefix: 'bc',
    maxExposedSats: 5_000,
    totalCommitted: () => store.committedSats(),
    admission: new AdmissionControl(),
    now: () => clock,
    ...over,
  })

beforeEach(async () => {
  clock = INVOICE_TIMESTAMP + 100
  store = await SwapStore.open(':memory:', () => clock)
  ln = new FakeLn()
  arkade = fakeArkade()
  service = makeService()
})
afterEach(() => store.close())

/** Quote the fixture invoice, asserting acceptance. */
const quoted = async (contractVersion?: string) => {
  const outcome = await service.quote(INVOICE, REFUND_ADDRESS, {
    clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    contractVersion,
  })
  if (!outcome.accepted) throw new Error(`fixture quote refused: ${outcome.reason}`)
  return outcome
}

const batchClaimFake = () => {
  const calls: { rowId: string; outputs: FundedOutput[]; preimage: string; expectedSats: number }[] = []
  const deleteCalls: string[] = []
  let pending = false
  let crashAfterCommitment = false
  arkade.findSweptLockups = async () => arkade.sweptLockups
  arkade.findLockupOutpoints = async () =>
    [...arkade.lockups, ...arkade.sweptLockups].map((output) => ({
      txid: output.txid,
      vout: output.vout,
      value: output.value,
      spent: false,
      unrolled: false,
    }))
  arkade.findClaimPreimage = async () => null
  arkade.deleteSweptClaim = async (deleteProof) => {
    deleteCalls.push(deleteProof)
  }
  arkade.verifySweptClaim = async (journal) =>
    pending || !journal.commitmentTxid
      ? { status: 'pending' }
      : { status: 'claimed', commitmentTxid: journal.commitmentTxid }
  arkade.claimSwept = async (row, outputs, preimage, expectedSats, onRegistered, onCommitmentValidated, onPrepared) => {
    calls.push({ rowId: row.id, outputs: [...outputs], preimage, expectedSats })
    const proofTxid = 'a'.repeat(64)
    const commitmentTxid = 'b'.repeat(64)
    const deleteProof = 'ZGVsZXRl'
    const intentId = `batch-${calls.length}`
    await onPrepared?.({ proofTxid, deleteProof })
    await onRegistered({ intentId, proofTxid, deleteProof })
    await onCommitmentValidated({
      intentId,
      proofTxid,
      deleteProof,
      commitmentTxid,
      payoutOutpoints: outputs.map(({ value }, vout) => ({ txid: 'c'.repeat(64), vout, value })),
    })
    if (crashAfterCommitment) throw new Error('process stopped after batch commitment')
    return commitmentTxid
  }
  return {
    calls,
    deleteCalls,
    setPending: (value: boolean) => (pending = value),
    setCrashAfterCommitment: (value: boolean) => (crashAfterCommitment = value),
  }
}

describe('the solver spread', () => {
  /**
   * 100bps plus 50 flat against a 2100 sat invoice.
   *
   * 2172, not 2171, and the off-by-one is the point: the spread is charged on
   * what the client LOCKS, so it is solved backwards from the payout. At 2171
   * the fee is ceil(21.71) + 50 = 72, leaving 2099 — a sat short of the
   * invoice. At 2172 it is ceil(21.72) + 50 = 72, leaving exactly 2100.
   */
  const FEE = { bps: 100, flatSats: 50 }
  const EXPECTED_LOCKUP = 2172

  const withFee = (fee = FEE) =>
    new SendSwapService({
      store,
      ln,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 50_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
      fee,
    })

  it('quotes a lockup of the invoice PLUS the fee', async () => {
    const outcome = await withFee().quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
    const row = await store.get(outcome.swap.id)
    expect(row.amountSats).toBe(EXPECTED_LOCKUP)
    expect(row.amountSats).toBeGreaterThan(AMOUNT)
  })

  it('replaces the configured flat guess with the backend fee estimate and persists its payment budget', async () => {
    ln.feeEstimate = { feeSats: 75 }

    const outcome = await withFee().quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)

    expect(outcome.swap.amountSats).toBe(2197)
    expect(outcome.swap.quotedRoutingFeeSats).toBe(75)
    expect(ln.feeEstimateCalls).toEqual([{ invoice: INVOICE, timeoutMs: expect.any(Number) }])
  })

  it('surfaces an estimator fault instead of silently quoting the configured fallback', async () => {
    ln.feeEstimateThrows = new Error('backend unavailable')

    await expect(
      withFee().quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY }),
    ).rejects.toThrow('backend unavailable')
    await expect(store.findByPaymentHash(PAYMENT_HASH)).resolves.toBeNull()
  })

  it('uses the persisted quote-time routing budget when the funded swap pays', async () => {
    ln.feeEstimate = { feeSats: 75 }
    const svc = withFee()
    const outcome = await svc.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
    arkade.lockups = [{ txid: 'a'.repeat(64), vout: 0, value: outcome.swap.amountSats }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })

    await svc.tick(outcome.swap.id)

    expect(ln.payCalls[0]?.maxFeeSats).toBe(75)
  })

  it('can subsidize the client quote without lowering the full prepared payment cap', async () => {
    const invoice = forgeInvoice({
      network: 'bc',
      amountSats: 50_000,
      paymentHash: new Uint8Array(32).fill(21),
      timestamp: INVOICE_TIMESTAMP,
      expirySeconds: 43_200,
      minFinalCltvBlocks: 180,
    })
    // The backend expects to spend 278 sats, but the rail has elected to absorb
    // 150 sats of its own provider charge. The client therefore sees only 128
    // sats of dynamic fee.
    ln.feeEstimate = { feeSats: 278, billableFeeSats: 128 }
    const svc = new SendSwapService({
      store,
      ln,
      arkade,
      limits: { minSats: 500, maxSats: 50_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 100_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
      fee: { bps: 30, flatSats: 0 },
    })

    const outcome = await svc.quote(invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })

    expect(outcome).toMatchObject({ accepted: true, swap: { amountSats: 50_279, quotedRoutingFeeSats: 278 } })
    if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)

    arkade.lockups = [{ txid: 'd'.repeat(64), vout: 0, value: outcome.swap.amountSats }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    await svc.tick(outcome.swap.id)

    // 250 is the old 0.5%-of-50k fallback. A fresh prepared quote must never
    // silently fall back to it: payment is authorized for the full 278 sats we
    // actually measured even though the customer was billed only 128 of them.
    expect(ln.payCalls[0]?.maxFeeSats).toBe(278)
    expect(ln.payCalls[0]?.maxFeeSats).not.toBe(maxRoutingFeeSats(50_000))
  })

  it('floors a rail subsidy at the bps cut, so the lockup still covers the routing cost', async () => {
    ln.feeEstimate = { feeSats: 75, billableFeeSats: 0 }

    const outcome = await withFee().quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)

    expect(outcome.swap.amountSats - AMOUNT).toBeGreaterThanOrEqual(75)
  })

  it('caps routing at what the quote charged when the backend gives no estimate', async () => {
    const svc = withFee({ bps: 30, flatSats: 0 })
    const outcome = await svc.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
    arkade.lockups = [{ txid: 'e'.repeat(64), vout: 0, value: outcome.swap.amountSats }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })

    await svc.tick(outcome.swap.id)

    expect(ln.payCalls[0]?.maxFeeSats).toBe(outcome.swap.amountSats - AMOUNT)
  })

  it('admits Lightning float against that capped budget, not the 0.5% fallback', async () => {
    ln.balance = { availableSats: AMOUNT + 7, incomingSats: 0 }

    const outcome = await withFee({ bps: 30, flatSats: 0 }).quote(INVOICE, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })

    expect(outcome).toMatchObject({ accepted: true, swap: { amountSats: AMOUNT + 7 } })
  })

  it('rejects a billable estimate that exceeds the backend cost', async () => {
    ln.feeEstimate = { feeSats: 10, billableFeeSats: 11 }

    await expect(
      withFee().quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY }),
    ).rejects.toThrow(/invalid billableFeeSats/i)
  })

  it('charges nothing when the fee is free, exactly as before it existed', async () => {
    const outcome = await quoted()
    expect((await store.get(outcome.swap.id)).amountSats).toBe(AMOUNT)
  })

  it('REFUSES a lockup funded for the invoice amount — that is underfunding by the fee', async () => {
    const svc = withFee()
    const outcome = await svc.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
    // What a client that ignored `from_amount` and funded the invoice would do.
    arkade.lockups = [{ txid: 'f'.repeat(64), vout: 0, value: AMOUNT }]
    clock += 60
    const row = await svc.tick(outcome.swap.id)
    expect(row.state).toBe('quoted')
    expect(ln.payCalls).toHaveLength(0)
  })

  it('accepts the quoted lockup and pays the invoice, keeping the difference', async () => {
    const svc = withFee()
    const outcome = await svc.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
    arkade.lockups = [{ txid: 'a'.repeat(64), vout: 0, value: EXPECTED_LOCKUP }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    await svc.tick(outcome.swap.id)
    // The payment is the INVOICE, whose amount is its own: the spread is the
    // difference between that and the lockup, and it stays with the solver.
    expect(ln.payCalls.length).toBeGreaterThan(0)
    expect(ln.payCalls[0]?.invoice).toBe(INVOICE)
    // And the routing cap is sized on what is being routed, not on the
    // fee-inflated lockup — otherwise our own spread would raise the ceiling
    // on what we are willing to pay away.
    expect(ln.payCalls[0]?.maxFeeSats).toBe(maxRoutingFeeSats(AMOUNT))
  })

  it('meters exposure against the lockup, which is what the solver is actually owed', async () => {
    const svc = new SendSwapService({
      store,
      ln,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      // One sat short of the fee-inclusive lockup, so the cap must bite.
      maxExposedSats: EXPECTED_LOCKUP - 1,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
      fee: FEE,
    })
    const outcome = await svc.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    expect(outcome.accepted).toBe(false)
    if (!outcome.accepted) expect(outcome.reason).toBe('provider_at_capacity')
  })
})

describe('an open-RFQ bid', () => {
  const FEE = { bps: 30, flatSats: 0 }
  const LIMITS = { minSats: 500, maxSats: 100_000 }
  const SEND = 'arkade:BTC->lightning:BTC'
  let hashes = 0

  const sendService = (backend: FakeLn = ln) =>
    new SendSwapService({
      store,
      ln: backend,
      arkade,
      limits: LIMITS,
      invoicePrefix: 'bc',
      maxExposedSats: 1_000_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
      fee: FEE,
    })

  const bidFor = async (svc: SendSwapService, amount: number, side: 'from' | 'to') => {
    const source = {
      config: { network: 'bitcoin' },
      bootPolicy: { corridorFees: { [SEND]: FEE }, corridorLimits: { [SEND]: LIMITS } },
      policy: { rfqContractVersions: [...RFQ_CONTRACT_VERSIONS] },
      corridors: { get: () => ({}) },
      service: svc,
    }
    const bid = await openRfqPreview(source as unknown as Services, { now: () => clock })({
      v: 1,
      type: 'rfq_open',
      open_id: 'cd'.repeat(32),
      pair: 'arkade:bitcoin/slip44:0->bolt11:bitcoin/slip44:0',
      amount: String(amount),
      amount_side: side,
      bids_until: clock + 5,
    })
    if (!bid) throw new Error('no bid')
    return { from: Number(bid.from_amount), to: Number(bid.to_amount) }
  }

  // The directed close for the bid's invoice, judged as the client's `quoteBid` judges it.
  const closeKeeps = async (svc: SendSwapService, bid: { from: number; to: number }) => {
    const invoice = forgeInvoice({
      network: 'bc',
      amountSats: bid.to,
      paymentHash: new Uint8Array(32).fill(++hashes),
      timestamp: INVOICE_TIMESTAMP,
      expirySeconds: 43_200,
      minFinalCltvBlocks: 180,
    })
    const close = await svc.quote(invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!close.accepted) throw new Error(`close refused: ${close.reason}`)
    return close.swap.amountSats <= bid.from
  }

  for (const side of ['to', 'from'] as const) {
    for (const amount of [2_100, 50_000]) {
      it(`is never beaten by its close while routing stays under the cap (${side} ${amount})`, async () => {
        const svc = sendService()
        const cap = maxRoutingFeeSats(amount)
        for (const estimate of [
          null,
          { feeSats: 0 },
          { feeSats: Math.ceil(cap / 2) },
          { feeSats: cap },
          { feeSats: cap, billableFeeSats: 0 },
        ]) {
          ln.feeEstimate = estimate
          expect(await closeKeeps(svc, await bidFor(svc, amount, side)), JSON.stringify(estimate)).toBe(true)
        }
      })
    }
  }

  it('loses to a close whose routing estimate passes the cap, which the client then refuses', async () => {
    const svc = sendService()
    ln.feeEstimate = { feeSats: maxRoutingFeeSats(50_000) + 1 }
    expect(await closeKeeps(svc, await bidFor(svc, 50_000, 'to'))).toBe(false)
  })

  it('bids the configured fee alone on a backend that cannot estimate routing', () => {
    const svc = sendService(Object.assign(new FakeLn(), { estimateSendFee: undefined }))
    expect(svc.previewAmounts(2_100, 'to')).toEqual({ fromAmount: giveSatsFor(2_100, FEE), toAmount: 2_100 })
    expect(svc.previewAmounts(499, 'to')).toBeUndefined()
  })
})

describe('quote', () => {
  it('withdraws the row when the unified quote fails its schema, freeing the payment hash', async () => {
    const quote = service.quote.bind(service)
    const spy = vi.spyOn(service, 'quote').mockImplementation(async (...args) => {
      const outcome = await quote(...args)
      return outcome.accepted ? { ...outcome, lockupDeadline: 0 } : outcome
    })
    const rfqId = 'ab'.repeat(32)

    await expect(
      respondToLightningRfqRequest(
        service,
        store,
        {
          v: 1,
          type: 'rfq_request',
          rfq_id: rfqId,
          pair: RFQ_PAIR_SEND,
          amount_side: 'to',
          profile: { invoice: INVOICE, refund_address: REFUND_ADDRESS, client_refund_pubkey: CLIENT_REFUND_PUBKEY },
        },
        { contractVersion: RFQ_UNIFIED_HTLC_V1 },
      ),
    ).rejects.toThrow(/quote schema: .*valid_until/)

    expect((await store.findByRfqId(rfqId))?.state).toBe('refused')
    expect(await store.committedSats()).toBe(0)
    spy.mockRestore()
    await quoted(RFQ_UNIFIED_HTLC_V1)
  })

  it('refuses before creating a swap when Lightning float cannot cover the payment and routing fee', async () => {
    ln.feeEstimate = { feeSats: 278 }
    ln.balance = { availableSats: AMOUNT + 277, incomingSats: 1_000_000 }

    const outcome = await service.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })

    expect(outcome).toEqual({ accepted: false, reason: 'insufficient_float' })
    expect(await store.findByPaymentHash(PAYMENT_HASH)).toBeNull()
  })

  it('persists the swap before returning the lockup address', async () => {
    const outcome = await quoted()
    const row = await store.get(outcome.swap.id)
    expect(row.state).toBe('quoted')
    expect(row.paymentHash).toBe(PAYMENT_HASH)
    expect(row.amountSats).toBe(AMOUNT)
    expect(row.invoiceExpiresAt).toBe(INVOICE_EXPIRES_AT)
    expect(row.lockupAddress).toMatch(/^ark1/)
    expect(row.pkScript).toMatch(/^5120/)
    // Everything needed to rebuild the script is on the row, not in memory.
    expect(row.claimDelay).toBe(4096)
    expect(row.senderPubkey).toBe(arkade.providerPubkey)
    expect(row.serverPubkey).toBe(arkade.serverPubkey)
  })

  it('quotes a refund deadline that outlasts the invoice CLTV window', async () => {
    const outcome = await quoted()
    // 180 (the invoice's final delta) + 81 (its route hint — CLTV the invoice
    // itself dictates, which the deadline has to cover) + 432 (the enforcing
    // backend's route budget) blocks at 600s, plus the 2h margin.
    const decoded = decodeInvoice(INVOICE)
    expect(decoded.worstRouteHintCltvBlocks).toBe(81)
    expect(outcome.swap.refundLocktime).toBe(clock + (180 + 81 + 432) * 600 + 2 * 3600)
  })

  it('refuses a second swap for the same invoice', async () => {
    await quoted()
    const second = await service.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    expect(second.accepted).toBe(false)
    if (!second.accepted) expect(second.reason).toBe('duplicate_swap')
  })

  it('lets a non-constraint failure whose message says UNIQUE surface', async () => {
    store.insertQuote = async () => {
      throw new TypeError('UNIQUE quote construction failed')
    }
    await expect(service.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })).rejects.toThrow(
      TypeError,
    )
  })

  it('refuses a hash that is live in ANOTHER corridor’s store — the self-payment blind spot', async () => {
    // The hash belongs to a live receive swap of ours: paying its invoice
    // would be paying ourselves. Each corridor's own store only
    // sees its own rows, so the check has to cross stores.
    const peer = {
      findLiveByPaymentHash: async (hash: string) => (hash === PAYMENT_HASH ? { id: 'receive-row' } : null),
    }
    const svc = new SendSwapService({
      store,
      ln,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
      peerStores: [peer],
    })
    const outcome = await svc.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    expect(outcome).toEqual({ accepted: false, reason: 'duplicate_swap' })
    // Nothing persisted behind the refusal.
    expect(await store.findByPaymentHash(PAYMENT_HASH)).toBeNull()
  })

  it('refuses when concurrent exposure would exceed the cap', async () => {
    // A different swap is already exposed (mid-payment) for 3000 sats.
    await store.insertQuote({
      id: 'other',
      invoice: 'lnbc...',
      paymentHash: 'b'.repeat(64),
      amountSats: 3_000,
      invoiceExpiresAt: clock + 3600,
      quotedRefundDeadline: clock + 7200,
      refundLocktime: clock + 7200,
      senderPubkey: key(1),
      receiverPubkey: key(1),
      serverPubkey: key(3),
      claimDelay: 4096,
      refundDelay: 4608,
      refundWithoutReceiverDelay: 5120,
      pkScript: '5120' + 'ab'.repeat(32),
      lockupAddress: 'ark1qother',
      nonInteractiveParameters: true,
    })
    await store.transition('other', 'quoted', 'funded')
    await store.transition('other', 'funded', 'paying')

    // 3000 exposed + 2100 requested > 5000 cap.
    const outcome = await service.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    expect(outcome).toEqual({ accepted: false, reason: 'provider_at_capacity' })
  })

  it('rate-limits new quotes from one requester key, and never meters keyless callers', async () => {
    // Distinct forged invoices (distinct payment hashes) at the minimum amount,
    // so the exposure cap — 5000 here — cannot fire before the quota does.
    const freshInvoice = () =>
      forgeInvoiceWithPreimage({
        network: 'bc',
        amountSats: 500,
        timestamp: INVOICE_TIMESTAMP,
        expirySeconds: 6 * 3600,
      }).invoice
    const freshQuote = () =>
      service.quote(freshInvoice(), REFUND_ADDRESS, {
        clientRefundPubkey: CLIENT_REFUND_PUBKEY,
        requesterKey: 'ip:attacker',
      })
    for (let i = 0; i < QUOTE_RATE_LIMIT; i++) {
      expect((await freshQuote()).accepted).toBe(true)
    }
    expect(await freshQuote()).toEqual({ accepted: false, reason: 'rate_limited' })

    // A different key keeps its own budget...
    expect(
      (
        await service.quote(freshInvoice(), REFUND_ADDRESS, {
          clientRefundPubkey: CLIENT_REFUND_PUBKEY,
          requesterKey: 'ip:client',
        })
      ).accepted,
    ).toBe(true)
    // ...and an operator-local call with no key is never metered at all.
    expect(
      (await service.quote(freshInvoice(), REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })).accepted,
    ).toBe(true)
  })

  it('refuses an expired invoice', async () => {
    clock = INVOICE_EXPIRES_AT + 1
    const outcome = await service.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    expect(outcome).toEqual({ accepted: false, reason: 'invoice_expired' })
  })

  it('refuses a refund address that does not decode or is for another network', async () => {
    expect(await service.quote(INVOICE, 'not-an-address', { clientRefundPubkey: CLIENT_REFUND_PUBKEY })).toEqual({
      accepted: false,
      reason: 'invalid_refund_address',
    })
    // A testnet-prefixed address must not become a mainnet commitment.
    expect(
      await service.quote(INVOICE, REFUND_ADDRESS.replace(/^ark1/, 'tark1'), {
        clientRefundPubkey: CLIENT_REFUND_PUBKEY,
      }),
    ).toEqual({
      accepted: false,
      reason: 'invalid_refund_address',
    })
  })

  it('refuses a refund address anchored to a different Arkade server', async () => {
    // Same HRP, well-formed, but the embedded server key is another
    // deployment's: a covenant refund would land where the client needs THAT
    // server's cooperation to ever move it again.
    const foreignServer = new CovenantSwapScript({
      receiver: keyBytes(5),
      server: keyBytes(3),
      preimageHash: new Uint8Array(20).fill(9),
      refundLocktime: 1_800_000_000,
      claimDelay: 4096,
      client: keyBytes(11),
      clientRefundDelay: 1024,
      refundWithoutServerDelay: 2048,
      nonInteractiveParameters: {
        emulatorPubkey: keyBytes(9),
        receiverPkScript: Uint8Array.from([0x51, 0x20, ...keyBytes(13)]),
        senderPkScript: Uint8Array.from([0x51, 0x20, ...keyBytes(5)]),
      },
    })
      .address('ark', keyBytes(4)) // key(4), not the provider's server key(3)
      .encode()
    expect(await service.quote(INVOICE, foreignServer, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })).toEqual({
      accepted: false,
      reason: 'invalid_refund_address',
    })
  })

  it('commits the covenant refund parameters to the row', async () => {
    const { swap } = await quoted()
    expect(swap.refundPkScript).toMatch(/^5120/)
    expect(swap.emulatorPubkey).toBe(key(9))
  })

  it('lets a client reproduce the lockup address from its own data plus two trusted fields', async () => {
    // The client-side rule: fund only your own derivation. From the quote a
    // client trusts exactly providerPubkey and refundLocktime; the invoice, the
    // Arkade server key, the emulator key and the refund destination are all
    // things the client already holds. If this derivation ever stops matching,
    // an honest server has broken the protocol — and against a dishonest one it
    // is the whole defence.
    const { swap } = await quoted()
    const decoded = decodeInvoice(INVOICE)
    const local = new CovenantSwapScript({
      receiver: hex.decode(swap.receiverPubkey), // trusted: provider key
      server: keyBytes(3), // client's own aspInfo
      preimageHash: scriptHashFromPaymentHash(decoded.paymentHash), // client's own invoice
      refundLocktime: swap.refundLocktime, // trusted: deadline
      claimDelay: 4096, // client's own aspInfo derivation
      client: keyBytes(11), // the client's OWN key, sent with the request
      clientRefundDelay: swap.refundWithoutReceiverDelay, // binding quote field
      refundWithoutServerDelay: 4608, // client's own aspInfo derivation
      // Every quote the service issues now carries the full covenant suite;
      // matching that here is what makes the derived address agree with
      // `swap.lockupAddress`.
      nonInteractiveParameters: {
        emulatorPubkey: keyBytes(9), // client's own emulator fetch
        receiverPkScript: Uint8Array.from([0x51, 0x20, ...keyBytes(1)]), // returned by the quote
        senderPkScript: hex.decode(swap.refundPkScript!), // client's own address
      },
    })
    expect(local.address('ark', keyBytes(3)).encode()).toBe(swap.lockupAddress)
    expect(hex.encode(local.pkScript)).toBe(swap.pkScript)
  })
})

describe('tick: the full drive', () => {
  it('waits in quoted until the lockup is fully funded', async () => {
    const { swap } = await quoted()
    expect((await service.tick(swap.id)).state).toBe('quoted')

    arkade.lockups = [{ txid: 'f1', vout: 0, value: 1_000 }]
    // Partial funding is not funding.
    expect((await service.tick(swap.id)).state).toBe('quoted')
  })

  it('sums a lockup funded across several outputs', async () => {
    const { swap } = await quoted()
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    arkade.lockups = [
      { txid: 'f1', vout: 0, value: 1_000 },
      { txid: 'f2', vout: 1, value: 1_100 },
    ]
    const row = await service.tick(swap.id)
    expect(row.state).not.toBe('quoted')
    expect(row.lockupValue).toBe(2_100)
  })

  it('refuses a lockup funded in more pieces than one claim can spend, before paying', async () => {
    const { swap } = await quoted()
    const pieces = MAX_LOCKUP_SPEND_INPUTS + 1
    const small = Math.floor(AMOUNT / (2 * pieces))
    arkade.lockups = Array.from({ length: pieces }, (_, vout) => ({ txid: 'f1', vout, value: small }))
    arkade.lockups.push({ txid: 'f1', vout: pieces, value: AMOUNT - pieces * small })

    const row = await service.tick(swap.id)
    expect(row.state).toBe('refused')
    expect(ln.payCalls).toHaveLength(0)
    expect(row.lockupValue).toBe(AMOUNT)
  })

  it('keeps refunding an over-limit lockup until every piece is back', async () => {
    const { swap } = await quoted()
    const pieces = MAX_LOCKUP_SPEND_INPUTS + 1
    const small = Math.floor(AMOUNT / (2 * pieces))
    arkade.lockups = Array.from({ length: pieces }, (_, vout) => ({ txid: 'f1', vout, value: small }))
    arkade.lockups.push({ txid: 'f1', vout: pieces, value: AMOUNT - pieces * small })
    await service.tick(swap.id)

    expect(await service.refundSweep()).toEqual([swap.id])
    expect((await store.get(swap.id)).refundOutcome).toBeNull()
    arkade.lockups = arkade.lockups.slice(MAX_LOCKUP_SPEND_INPUTS)
    expect(await service.refundSweep()).toEqual([swap.id])
    expect((await store.get(swap.id)).refundOutcome).toBe('pushed')
  })

  it('keeps refunding a lockup whose refund had to leave a near-expiry output behind', async () => {
    const { swap } = await quoted()
    arkade.lockups = [
      { txid: 'f1', vout: 0, value: AMOUNT },
      { txid: 'f2', vout: 1, value: AMOUNT, expiresAt: clock + 60 },
    ]
    expect((await service.tick(swap.id)).state).toBe('refused')

    expect(await service.refundSweep()).toEqual([swap.id])
    expect((await store.get(swap.id)).refundOutcome).toBeNull()
  })

  it('refuses at once, and refunds, a lockup funded on an asset-carrying vtxo', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT, assets: [{ assetId: 'ab'.repeat(34), amount: 1n }] }]
    // One tick, no timeout wait: the value is here but unclaimable, so refuse now.
    expect((await service.tick(swap.id)).state).toBe('refused')
    expect(ln.payCalls).toHaveLength(0)
    // The whole lockup, asset vtxo included, goes back through the cooperative refund.
    expect(await service.refundSweep()).toEqual([swap.id])
    expect(arkade.refundCalls.map((c) => c.outputs)).toEqual([arkade.lockups])
  })

  it('claims only the sats outputs when an asset vtxo lands on the paid lockup', async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    const funding = { txid: 'f1', vout: 0, value: AMOUNT }
    arkade.lockups = [funding]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    expect((await service.tick(outcome.swap.id)).state).toBe('paid')

    arkade.lockups = [funding, { txid: 'f2', vout: 0, value: 330, assets: [{ assetId: 'ab'.repeat(34), amount: 1n }] }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE })
    expect((await service.tick(outcome.swap.id)).state).toBe('claimed')
    expect(arkade.claimCalls.map((c) => c.outputs)).toEqual([[funding]])
  })

  it('claims only the adopted funding when the client pays the lockup again after it was paid', async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    const funding = { txid: 'f1', vout: 0, value: AMOUNT }
    arkade.lockups = [funding]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    expect((await service.tick(outcome.swap.id)).state).toBe('paid')

    arkade.lockups = [funding, { txid: 'f2', vout: 0, value: AMOUNT }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE })
    expect((await service.tick(outcome.swap.id)).state).toBe('claimed')
    expect(arkade.claimCalls.map((c) => c.outputs)).toEqual([[funding]])
  })

  describe('a second payment to a paid lockup, found at claim time', () => {
    const SECOND_PAYMENT = { txid: 'f2', vout: 0, value: AMOUNT }
    const claimWithSecondPayment = async () => {
      const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
      if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
      const funding = { txid: 'f1', vout: 0, value: AMOUNT }
      arkade.lockups = [funding]
      ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
      expect((await service.tick(outcome.swap.id)).state).toBe('paid')

      arkade.lockups = [funding, SECOND_PAYMENT]
      ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE })
      return service.tick(outcome.swap.id)
    }

    it('goes back to the client at once', async () => {
      expect((await claimWithSecondPayment()).state).toBe('claimed')
      expect(arkade.refundCalls.map((c) => c.outputs)).toEqual([[SECOND_PAYMENT]])
    })

    it('does not hold the claim back when that refund fails', async () => {
      arkade.refund = async () => Promise.reject(new Error('emulator down'))
      expect((await claimWithSecondPayment()).state).toBe('claimed')
    })
  })

  it('claims the asset vtxo too when the asset-free outputs cannot cover what was paid', async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    expect((await service.tick(outcome.swap.id)).state).toBe('paid')

    const carrying = { txid: 'f1', vout: 0, value: AMOUNT, assets: [{ assetId: 'ab'.repeat(34), amount: 1n }] }
    arkade.lockups = [carrying]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE })
    expect((await service.tick(outcome.swap.id)).state).toBe('claimed')
    expect(arkade.claimCalls.map((c) => c.outputs)).toEqual([[carrying]])
  })

  it('refuses an overfunded lockup rather than claim the excess', async () => {
    // The claim leaf sweeps whole vtxos, so paying an overfunded lockup would
    // keep the excess with no way for the client to recover it. Refusing routes
    // the WHOLE lockup to the refund path, so the client loses nothing.
    const { swap } = await quoted()
    arkade.lockups = [
      { txid: 'f1', vout: 0, value: AMOUNT },
      { txid: 'f2', vout: 1, value: AMOUNT }, // double-funded
    ]
    const row = await service.tick(swap.id)
    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('overfunded')
    expect(row.lockupValue).toBe(2 * AMOUNT) // whole lockup recorded for the refund
    expect(ln.payCalls).toHaveLength(0) // never paid
    await expect(
      service.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY }),
    ).resolves.toMatchObject({ accepted: false, reason: 'duplicate_swap' })
  })

  it('drives a funded swap through payment to paid in one tick', async () => {
    const { swap } = await quoted()
    const onFundingTiming = vi.fn()
    service.onFundingTiming = onFundingTiming
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })

    const row = await service.tick(swap.id)
    expect(row.state).toBe('paid')
    expect(onFundingTiming).toHaveBeenCalledWith(expect.objectContaining({ swapId: swap.id }))
    expect(row.paymentId).toBe('pay-1')
    expect(ln.payCalls).toHaveLength(1)
    // The idempotency key is derived from the payment hash, so a retry from any
    // process produces the same key and cannot pay twice.
    expect(ln.payCalls[0]?.idempotencyKey).toBe(`swap-${PAYMENT_HASH}`)
    expect((await store.history(swap.id)).filter((e) => !e.detail).map((e) => e.to)).toEqual([
      'quoted',
      'funded',
      'paying',
      'paid',
    ])
  })

  /**
   * The realized routing fee, captured off the poll.
   *
   * `quotedRoutingFeeSats` beside it is the budget this swap was priced
   * against; this is what came off the balance. Until this column existed the
   * solver knew what it quoted to keep and never what it kept, which is why the
   * P&L screen had to report every figure as gross.
   */
  it('records what routing actually cost, when the backend reports it', async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    const swap = outcome.swap
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE, feePaidSats: 137 })

    const row = await service.tick(swap.id)
    expect(row.routingFeePaidSats).toBe(137)
  })

  it('leaves the fee NULL when the backend reports none — unmeasured, never free', async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    const swap = outcome.swap
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE })

    const row = await service.tick(swap.id)
    expect(row.routingFeePaidSats).toBeNull()
  })

  it('keeps a zero fee as zero, which is not the same as never having been told', async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    const swap = outcome.swap
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE, feePaidSats: 0 })

    const row = await service.tick(swap.id)
    expect(row.routingFeePaidSats).toBe(0)
  })

  it('claims once the preimage is known, in the same tick', async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    const swap = outcome.swap
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE })

    const row = await service.tick(swap.id)
    expect(row.state).toBe('claimed')
    expect(row.claimArkTxid).toBe('claim-txid')
    // The preimage was committed to disk before the claim was attempted.
    expect(row.preimage).toBe(FORGED_PREIMAGE)
    expect(arkade.claimCalls).toHaveLength(1)
    expect(arkade.claimCalls[0]?.outputs).toHaveLength(1)
  })

  /**
   * The FAST path's fee, which the polled capture cannot see.
   *
   * A payment that settles inside `payInvoice` is claimed straight from the
   * preimage it returned and never reaches `getPayment` — the test below this
   * one pins that, with an empty payments map so a re-fetch would fail rather
   * than pass quietly. `ln.payments` is left empty here for the same reason: if
   * this fee could only arrive by polling, this test would throw instead of
   * recording it.
   */
  it('records the routing fee from a payment that settled inside payInvoice', async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE, feePaidSats: 91 }

    const row = await service.tick(outcome.swap.id)

    expect(row.state).toBe('claimed')
    expect(row.routingFeePaidSats).toBe(91)
    expect(ln.getPaymentCalls).toEqual([])
  })

  it('leaves the fee null when a fast settlement reported none', async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE }

    const row = await service.tick(outcome.swap.id)
    expect(row.routingFeePaidSats).toBeNull()
  })

  it('claims from the preimage payInvoice already returned, with no getPayment round trip', async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    // The pay call itself resolves P. Note `ln.payments` is deliberately left
    // empty: the fake throws on any getPayment, so a re-fetch here would fail
    // this test rather than pass it silently.
    ln.payResult = { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE }

    const row = await service.tick(outcome.swap.id)

    expect(row.state).toBe('claimed')
    expect(row.preimage).toBe(FORGED_PREIMAGE)
    expect(ln.getPaymentCalls).toEqual([])
    expect(arkade.claimCalls).toHaveLength(1)
    // The row still walked every state; only the redundant poll is gone.
    expect((await store.history(row.id)).filter((e) => !e.detail).map((e) => e.to)).toEqual([
      'quoted',
      'funded',
      'paying',
      'paid',
      'claiming',
      'claimed',
    ])
  })

  it('applies the payment-hash gate to a preimage that arrives on the payInvoice response', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    // Same wrong preimage as the polled case, delivered by the shortcut path.
    // The check must live where both callers reach it, not on the poll alone.
    ln.payResult = { id: 'pay-1', status: 'succeeded', preimage: 'aa'.repeat(32) }

    const row = await service.tick(swap.id)

    expect(row.state).toBe('stuck')
    expect(row.failureReason).toContain('does not match the payment hash')
    expect(arkade.claimCalls).toHaveLength(0)
  })

  it('routes to stuck if the backend hands back a preimage that does not match the payment hash', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    // A wrong preimage would fail every claim; catch it before claiming, not after.
    ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: 'aa'.repeat(32) })

    const row = await service.tick(swap.id)
    expect(row.state).toBe('stuck')
    expect(row.failureReason).toContain('does not match the payment hash')
    expect(arkade.claimCalls).toHaveLength(0)
  })

  it('never pays while another tick is already driving the same swap', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]

    let release!: () => void
    ln.payGate = new Promise((resolve) => (release = resolve))

    const first = service.tick(swap.id)
    // Give the first tick time to reach the blocked payInvoice call.
    await new Promise((resolve) => setImmediate(resolve))
    const second = await service.tick(swap.id)

    expect(second.state).toBe('paying')
    expect(ln.payCalls).toHaveLength(1)

    release()
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    expect((await first).state).toBe('paid')
  })
})

describe('tick: refusals before money moves', () => {
  it('expires an unfunded quote after the lockup timeout', async () => {
    const { swap } = await quoted()
    clock += DEFAULT_LOCKUP_TIMEOUT + 1
    const row = await service.tick(swap.id)
    expect(row.state).toBe('refused')
    expect(row.failureReason).toBe('lockup timeout')
  })

  it('records a partial lockup when expiring, for the operator', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: 500 }]
    clock += DEFAULT_LOCKUP_TIMEOUT + 1
    const row = await service.tick(swap.id)
    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('partial 500')
    await expect(
      service.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY }),
    ).resolves.toMatchObject({ accepted: false, reason: 'duplicate_swap' })
  })

  it('never pays a lockup observed after the funding deadline', async () => {
    const { swap } = await quoted()
    // Full funding, but first seen well after the lockup deadline — the exact
    // shape of a drive-later or crash-recovery that an always-on watcher would
    // have timed out. refundLocktime is anchored at quote time, so paying now
    // would shrink the claim window we quoted against.
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    clock = swap.createdAt + 16 * 60

    const row = await service.tick(swap.id)
    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('after the funding deadline')
    expect(row.lockupValue).toBe(AMOUNT) // recorded so the sweep can refund it
    expect(ln.payCalls).toHaveLength(0)
    await expect(
      service.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY }),
    ).resolves.toMatchObject({ accepted: false, reason: 'duplicate_swap' })
  })

  it('clamps the CLTV ceiling to what is left of the deadline when funding was slow', async () => {
    // The deadline is absolute and set at QUOTE time; the ceiling handed to the
    // backend is a delta from the moment we PAY. A long funding window makes the
    // two diverge, and an unclamped ceiling would authorise an HTLC that outlives
    // the client's refund — refund the lockup, then settle the invoice, both
    // sides taken. A six-hour window is legal since the cap was removed.
    const svc = new SendSwapService({
      store,
      ln,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      lockupTimeout: 6 * 3600,
      now: () => clock,
    })
    const outcome = await svc.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)

    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    clock = outcome.swap.createdAt + 4 * 3600
    const payAt = clock
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    await svc.tick(outcome.swap.id)

    const call = ln.payCalls[0]
    if (call === undefined) throw new Error('expected the payment to be attempted')
    const decoded = decodeInvoice(INVOICE)
    const unclamped = worstCaseHtlcBlocks(cltvOf(decoded.minFinalCltvBlocks, decoded.worstRouteHintCltvBlocks))
    expect(call.maxCltvBlocks).toBeLessThan(unclamped)
    // The invariant, stated as the thing that must be true rather than a number:
    // an HTLC living the whole ceiling still resolves a safety margin before the
    // client's refund opens.
    expect(payAt + call.maxCltvBlocks * SECONDS_PER_BLOCK + REFUND_SAFETY_MARGIN).toBeLessThanOrEqual(
      outcome.swap.refundLocktime,
    )
  })

  describe('without batch claim support, the lockup expiry still bounds payment', () => {
    it('caps the route so the HTLC ends a margin before the lockup is swept', async () => {
      const outcome = await quoted()
      const expiresAt = clock + 2 * 24 * 3600
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT, expiresAt }]
      ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
      await service.tick(outcome.swap.id)

      const call = ln.payCalls[0]
      if (call === undefined) throw new Error('expected the payment to be attempted')
      const decoded = decodeInvoice(INVOICE)
      expect(call.maxCltvBlocks).toBeLessThan(
        worstCaseHtlcBlocks(cltvOf(decoded.minFinalCltvBlocks, decoded.worstRouteHintCltvBlocks)),
      )
      expect(clock + call.maxCltvBlocks * SECONDS_PER_BLOCK + REFUND_SAFETY_MARGIN).toBeLessThanOrEqual(expiresAt)
    })

    it('refuses to pay a lockup swept before a claim could land', async () => {
      const outcome = await quoted()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT, expiresAt: clock + 3600 }]
      const row = await service.tick(outcome.swap.id)

      expect(row.state).toBe('refused')
      expect(row.failureReason).toContain('claim_window_too_short')
      expect(ln.payCalls).toHaveLength(0)
    })

    it('refuses to pay a funded row whose lockup is no longer spendable', async () => {
      const { swap } = await quoted()
      await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
      const row = await service.tick(swap.id)

      expect(row.state).toBe('refused')
      expect(ln.payCalls).toHaveLength(0)
    })

    it('ignores an output someone added later that is swept sooner', async () => {
      const { swap } = await quoted()
      await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
      const expiresAt = clock + 2 * 24 * 3600
      arkade.lockups = [
        { txid: 'f1', vout: 0, value: AMOUNT, expiresAt },
        { txid: 'spray', vout: 0, value: 1, expiresAt: clock + 3600 },
      ]
      ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
      await service.tick(swap.id)

      const call = ln.payCalls[0]
      if (call === undefined) throw new Error('expected the payment to be attempted')
      expect(clock + call.maxCltvBlocks * SECONDS_PER_BLOCK + REFUND_SAFETY_MARGIN).toBeLessThanOrEqual(expiresAt)
    })

    describe('on regtest, whose batches are shorter than any HTLC', () => {
      const regtest = () =>
        new SendSwapService({
          store,
          ln,
          arkade,
          limits: { minSats: 500, maxSats: 10_000 },
          invoicePrefix: 'bc',
          maxExposedSats: 5_000,
          totalCommitted: () => store.committedSats(),
          admission: new AdmissionControl(),
          network: 'regtest',
          now: () => clock,
        })

      it('does not cap the route by the expiry', async () => {
        const svc = regtest()
        const outcome = await svc.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
        if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)
        arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT, expiresAt: clock + 3600 }]
        ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
        await svc.tick(outcome.swap.id)

        expect(ln.payCalls).toHaveLength(1)
      })

      it('still refuses a funded row whose lockup is gone', async () => {
        const svc = regtest()
        const outcome = await svc.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
        if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)
        await store.transition(outcome.swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
        const row = await svc.tick(outcome.swap.id)

        expect(row.state).toBe('refused')
        expect(ln.payCalls).toHaveLength(0)
      })
    })
  })

  describe('batch claims for swept lockups', () => {
    const first = { txid: '1'.repeat(64), vout: 0, value: AMOUNT }
    const second = { txid: '2'.repeat(64), vout: 0, value: AMOUNT / 2 }
    const third = { txid: '3'.repeat(64), vout: 0, value: AMOUNT / 2 }

    const claimingAdopted = async (outputs: FundedOutput[]) => {
      const { swap } = await quoted()
      await store.transition(swap.id, 'quoted', 'funded', {
        lockup_value: AMOUNT,
        lockup_outpoints: JSON.stringify(outputs.map(({ txid, vout, value }) => ({ txid, vout, value }))),
      })
      await store.transition(swap.id, 'funded', 'paying', { idempotency_key: 'batch-test' })
      await store.transition(swap.id, 'paying', 'paid', { payment_id: 'pay-1' })
      await store.transition(swap.id, 'paid', 'claiming', { preimage: 'cc'.repeat(32) })
      return store.get(swap.id)
    }

    it('pays a funded output whose remaining lifetime is shorter than the route', async () => {
      batchClaimFake()
      const { swap } = await quoted()
      arkade.lockups = [{ ...first, expiresAt: clock + 60 }]
      ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })

      const row = await service.tick(swap.id)
      expect(row.state).toBe('paid')
      expect(ln.payCalls).toHaveLength(1)
      expect(ln.payCalls[0]!.maxCltvBlocks * SECONDS_PER_BLOCK).toBeGreaterThan(60)
      expect(row.lockupOutpoints).toContain(first.txid)
    })

    it('claims a swept output in a batch after the Lightning preimage arrives', async () => {
      const batch = batchClaimFake()
      const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
      if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)
      arkade.lockups = [{ ...first, expiresAt: clock + 60 }]
      ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
      expect((await service.tick(outcome.swap.id)).state).toBe('paid')

      arkade.lockups = []
      arkade.sweptLockups = [first]
      ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE })
      const row = await service.tick(outcome.swap.id)

      expect(row.state).toBe('claimed')
      expect(row.claimArkTxid).toBe('b'.repeat(64))
      expect(batch.calls).toEqual([
        { rowId: row.id, outputs: [first], preimage: FORGED_PREIMAGE, expectedSats: AMOUNT },
      ])
      expect(JSON.parse(row.claimBatch!)).toMatchObject([{ fundingOutpoints: [first], commitmentTxid: 'b'.repeat(64) }])
      expect(arkade.claimCalls).toHaveLength(0)
    })

    it('claims a swept unified-htlc-v1 lockup in a batch', async () => {
      const batch = batchClaimFake()
      const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, {
        clientRefundPubkey: CLIENT_REFUND_PUBKEY,
        contractVersion: RFQ_UNIFIED_HTLC_V1,
      })
      if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)
      const output = { txid: first.txid, vout: 0, value: outcome.swap.amountSats }
      arkade.lockups = [{ ...output, expiresAt: clock + 60 }]
      ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
      expect((await service.tick(outcome.swap.id)).state).toBe('paid')

      arkade.lockups = []
      arkade.sweptLockups = [output]
      ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE })
      const row = await service.tick(outcome.swap.id)

      expect(row.state).toBe('claimed')
      expect(batch.calls).toMatchObject([{ outputs: [output], expectedSats: output.value }])
    })

    it('recovers a finalized batch after a crash without registering another claim', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([first])
      arkade.sweptLockups = [first]
      batch.setCrashAfterCommitment(true)

      await expect(service.tick(row.id)).rejects.toThrow('process stopped after batch commitment')
      expect((await store.get(row.id)).claimBatch).toContain('b'.repeat(64))
      batch.setCrashAfterCommitment(false)
      service = new SendSwapService({
        store,
        ln,
        arkade,
        limits: { minSats: 500, maxSats: 10_000 },
        invoicePrefix: 'bc',
        maxExposedSats: 5_000,
        totalCommitted: () => store.committedSats(),
        admission: new AdmissionControl(),
        now: () => clock,
      })

      const done = await service.tick(row.id)
      expect(done.state).toBe('claimed')
      expect(batch.calls).toHaveLength(1)
      expect(done.claimArkTxid).toBe('b'.repeat(64))
    })

    it('claims only the adopted swept and spendable outpoints in a mixed lockup', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([second, third])
      arkade.lockups = [third, { txid: '4'.repeat(64), vout: 0, value: 1 }]
      arkade.sweptLockups = [second]

      const done = await service.tick(row.id)
      expect(done.state).toBe('claimed')
      expect(batch.calls[0]).toMatchObject({ outputs: [second], expectedSats: AMOUNT / 2 })
      expect(arkade.claimCalls).toMatchObject([{ outputs: [third] }])
      expect(done.claimBatch).toContain(second.txid)
      expect(done.claimArkTxid).toBe('claim-txid')
    })

    it('keeps a pending L1 claim advancing when the Arkade claim fails past the refund deadline', async () => {
      batchClaimFake()
      const row = await claimingAdopted([second, third])
      arkade.lockups = [third]
      arkade.findLockupOutpoints = async () => [
        { ...second, spent: false, unrolled: true },
        { ...third, spent: false, unrolled: false },
      ]
      const unrolledCalls: string[] = []
      arkade.claimUnrolled = async (_row, output, record, save) => {
        unrolledCalls.push(output.txid)
        const claim = record ?? { txid: 'l1-claim', tx: null, feeRate: 10, broadcastAt: clock, cpfpTxid: null }
        if (!record) await save(claim)
        return { kind: 'pending', record: claim }
      }
      clock = row.refundLocktime + 1
      arkade.claim = async () => {
        throw new Error('arkd down')
      }

      await expect(service.tick(row.id)).rejects.toThrow('arkd down')
      expect((await store.get(row.id)).state).toBe('claiming')
      expect(unrolledCalls).toEqual([second.txid])
    })

    it('claims only adopted spendable outputs when no batch is needed', async () => {
      batchClaimFake()
      const row = await claimingAdopted([first])
      const later = { txid: '4'.repeat(64), vout: 0, value: 1 }
      arkade.lockups = [first, later]
      arkade.findLockupOutpoints = async () => [
        { ...first, spent: false, unrolled: false },
        { ...later, spent: false, unrolled: true },
      ]
      const unrolledCalls: string[] = []
      arkade.claimUnrolled = async (_row, output) => {
        unrolledCalls.push(output.txid)
        return { kind: 'waiting' }
      }
      await store.patch(row.id, {
        unrolled_claim: JSON.stringify({ [`${later.txid}:0`]: { kind: 'pending', record: {} } }),
      })

      const done = await service.tick(row.id)
      expect(done.state).toBe('claimed')
      expect(arkade.claimCalls).toMatchObject([{ outputs: [first] }])
      expect(unrolledCalls).toHaveLength(0)
    })

    it('keeps a pending unrolled claim active at the refund deadline', async () => {
      batchClaimFake()
      const row = await claimingAdopted([first])
      arkade.findLockupOutpoints = async () => [{ ...first, spent: false, unrolled: true }]
      arkade.claimUnrolled = async function () {
        expect(this).toBe(arkade)
        return { kind: 'waiting' }
      }
      clock = row.refundLocktime + 1

      expect((await service.tick(row.id)).state).toBe('claiming')
      expect((await store.get(row.id)).failureReason).toBeNull()
    })

    it('does not credit an input the wallet omitted when it rechecked expiry', async () => {
      batchClaimFake()
      const row = await claimingAdopted([first])
      arkade.lockups = [first]
      arkade.claimDetailed = async () => ({ txid: 'claim-txid', inputsActuallySubmitted: [] })

      await expect(service.tick(row.id)).rejects.toThrow(`lockup output(s) ${first.txid}:0 not yet collected`)
      expect((await store.get(row.id)).state).toBe('claiming')
    })

    it('waits for a too-young output to sweep and then batch-claims it', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([first])
      arkade.lockups = [{ ...first, expiresAt: clock + 60 }]

      await expect(service.tick(row.id)).rejects.toThrow(`lockup output(s) ${first.txid}:0 not yet collected`)
      arkade.lockups = []
      arkade.sweptLockups = [first]
      expect((await service.tick(row.id)).state).toBe('claimed')
      expect(batch.calls).toHaveLength(1)
      expect(arkade.claimCalls).toHaveLength(0)
    })

    it('does not mark a mixed lockup claimed when the other adopted output disappears', async () => {
      batchClaimFake()
      const row = await claimingAdopted([second, third])
      arkade.sweptLockups = [second]

      await expect(service.tick(row.id)).rejects.toThrow(`lockup output(s) ${third.txid}:0 not yet collected`)
      expect((await store.get(row.id)).state).toBe('claiming')
      expect((await store.get(row.id)).claimBatch).toContain(second.txid)
      expect(arkade.claimCalls).toHaveLength(0)
    })

    it('refuses payment when an adopted lockup was spent and another deposit has the same value', async () => {
      batchClaimFake()
      const { swap } = await quoted()
      await store.transition(swap.id, 'quoted', 'funded', {
        lockup_value: AMOUNT,
        lockup_outpoints: JSON.stringify([first]),
      })
      arkade.lockups = [{ txid: '5'.repeat(64), vout: 0, value: AMOUNT }]

      const row = await service.tick(swap.id)
      expect(row.state).toBe('refused')
      expect(ln.payCalls).toHaveLength(0)
    })

    it('keeps the expiry cap on legacy funded rows without adopted outpoints', async () => {
      batchClaimFake()
      const { swap } = await quoted()
      await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
      arkade.lockups = [{ ...first, expiresAt: clock + 60 }]

      const row = await service.tick(swap.id)
      expect(row.state).toBe('refused')
      expect(ln.payCalls).toHaveLength(0)
    })

    it('collects another adopted output while an earlier batch is pending', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([second, third])
      arkade.sweptLockups = [second]
      batch.setPending(true)
      expect((await service.tick(row.id)).state).toBe('claiming')

      arkade.sweptLockups = [second, third]
      expect((await service.tick(row.id)).state).toBe('claiming')
      expect(batch.calls.map((call) => call.outputs)).toEqual([[second], [third]])
      expect(JSON.parse((await store.get(row.id)).claimBatch!)).toHaveLength(2)
    })

    it('keeps a registered journal when delete succeeds but selection may have raced it', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([first])
      arkade.sweptLockups = [first]
      arkade.claimSwept = async (_row, _outputs, _preimage, _expected, onRegistered) => {
        await onRegistered({ intentId: 'registered-only', proofTxid: 'a'.repeat(64), deleteProof: 'ZGVsZXRl' })
        throw new Error('stream ended before batch commitment')
      }
      await expect(service.tick(row.id)).rejects.toThrow('stream ended')

      clock += 8 * 60
      await expect(service.tick(row.id)).rejects.toThrow('cancellation is unverified')
      expect(batch.deleteCalls).toEqual(['ZGVsZXRl'])
      expect(batch.calls).toHaveLength(0)
      const pending = await store.get(row.id)
      expect(pending.state).toBe('claiming')
      expect(pending.claimBatch).toContain('registered-only')
    })

    it('keeps an unknown registration reserved after an ambiguous delete response', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([first])
      arkade.sweptLockups = [first]
      arkade.claimSwept = async (_row, _outputs, _preimage, _expected, _registered, _committed, onPrepared) => {
        await onPrepared?.({ proofTxid: 'a'.repeat(64), deleteProof: 'ZGVsZXRl' })
        throw new Error('registration reply lost')
      }
      await expect(service.tick(row.id)).rejects.toThrow('registration reply lost')
      expect(JSON.parse((await store.get(row.id)).claimBatch!)).toMatchObject([{ intentId: null }])

      expect((await service.tick(row.id)).state).toBe('claiming')
      expect(batch.calls).toHaveLength(0)
      expect(batch.deleteCalls).toHaveLength(0)
      clock += 8 * 60
      await expect(service.tick(row.id)).rejects.toThrow('cancellation is unverified')
      expect(batch.deleteCalls).toEqual(['ZGVsZXRl'])
      expect(batch.calls).toHaveLength(0)
      const pending = await store.get(row.id)
      expect(pending.state).toBe('claiming')
      expect(JSON.parse(pending.claimBatch!)).toMatchObject([{ intentId: null }])
    })

    it('keeps a prepared batch reserved when its cancellation cannot be confirmed', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([first])
      arkade.sweptLockups = [first]
      arkade.claimSwept = async (_row, _outputs, _preimage, _expected, _registered, _committed, onPrepared) => {
        await onPrepared?.({ proofTxid: 'a'.repeat(64), deleteProof: 'ZGVsZXRl' })
        throw new Error('registration reply lost')
      }
      await expect(service.tick(row.id)).rejects.toThrow('registration reply lost')
      clock += 8 * 60
      arkade.deleteSweptClaim = async () => {
        throw new Error('delete intent unavailable')
      }

      await expect(service.tick(row.id)).rejects.toThrow('delete intent unavailable')
      expect((await store.get(row.id)).state).toBe('claiming')
      expect(JSON.parse((await store.get(row.id)).claimBatch!)).toMatchObject([{ intentId: null }])
      expect(batch.calls).toHaveLength(0)
    })

    it('escalates a batch whose cancellation keeps failing PAST the refund deadline', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([first])
      arkade.sweptLockups = [first]
      arkade.claimSwept = async (_row, _outputs, _preimage, _expected, onRegistered) => {
        await onRegistered({ intentId: 'registered-only', proofTxid: 'a'.repeat(64), deleteProof: 'ZGVsZXRl' })
        throw new Error('stream ended before batch commitment')
      }
      await expect(service.tick(row.id)).rejects.toThrow('stream ended')
      arkade.deleteSweptClaim = async () => {
        throw new Error('delete intent unavailable')
      }
      clock = row.refundLocktime + 1

      const done = await service.tick(row.id)
      expect(done.state).toBe('stuck')
      expect(done.failureReason).toContain('delete intent unavailable')
      expect(done.failureReason).toContain('unilateralClaim')
      expect(done.claimBatch).toContain('registered-only')
      expect(batch.calls).toHaveLength(0)
    })

    it('collects another swept output when cancellation of the first batch fails', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([second, third])
      arkade.sweptLockups = [second]
      const healthyClaim = arkade.claimSwept!
      arkade.claimSwept = async (_row, _outputs, _preimage, _expected, onRegistered) => {
        await onRegistered({ intentId: 'registered-only', proofTxid: 'a'.repeat(64), deleteProof: 'ZGVsZXRl' })
        throw new Error('stream ended')
      }
      await expect(service.tick(row.id)).rejects.toThrow('stream ended')

      arkade.claimSwept = healthyClaim
      arkade.deleteSweptClaim = async () => {
        throw new Error('delete intent unavailable')
      }
      arkade.sweptLockups = [second, third]
      clock += 8 * 60
      await expect(service.tick(row.id)).rejects.toThrow('delete intent unavailable')
      expect(batch.calls.map((call) => call.outputs)).toEqual([[third]])
      expect(JSON.parse((await store.get(row.id)).claimBatch!)).toHaveLength(2)
      expect((await store.get(row.id)).state).toBe('claiming')
    })

    it('retains a registered journal when cancellation or exact recovery evidence is uncertain', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([first])
      arkade.sweptLockups = [first]
      arkade.claimSwept = async (_row, _outputs, _preimage, _expected, onRegistered) => {
        await onRegistered({ intentId: 'registered-only', proofTxid: 'a'.repeat(64), deleteProof: 'ZGVsZXRl' })
        throw new Error('stream ended before batch commitment')
      }
      await expect(service.tick(row.id)).rejects.toThrow('stream ended')
      clock += 8 * 60
      arkade.deleteSweptClaim = async () => {
        throw new Error('delete intent unavailable')
      }

      await expect(service.tick(row.id)).rejects.toThrow('delete intent unavailable')
      expect((await store.get(row.id)).state).toBe('claiming')
      expect((await store.get(row.id)).claimBatch).toContain('registered-only')
      expect(batch.calls).toHaveLength(0)
    })

    it('keeps the journal when deletion succeeds but the swept input is no longer visible', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([first])
      arkade.sweptLockups = [first]
      arkade.claimSwept = async (_row, _outputs, _preimage, _expected, onRegistered) => {
        await onRegistered({ intentId: 'registered-only', proofTxid: 'a'.repeat(64), deleteProof: 'ZGVsZXRl' })
        throw new Error('stream ended before batch commitment')
      }
      await expect(service.tick(row.id)).rejects.toThrow('stream ended')
      clock += 8 * 60
      arkade.sweptLockups = []

      await expect(service.tick(row.id)).rejects.toThrow('cancellation is unverified')
      expect(batch.deleteCalls).toEqual(['ZGVsZXRl'])
      expect((await store.get(row.id)).claimBatch).toContain('registered-only')
    })

    it('reports an unverified commitment after timeout without cancelling it', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([first])
      arkade.sweptLockups = [first]
      batch.setPending(true)
      expect((await service.tick(row.id)).state).toBe('claiming')

      clock += 8 * 60
      await expect(service.tick(row.id)).rejects.toThrow('awaits exact payout evidence')
      expect((await store.get(row.id)).state).toBe('claiming')
      expect(batch.deleteCalls).toHaveLength(0)
      expect(batch.calls).toHaveLength(1)
    })

    it('rejects a batch receipt whose funding is outside the adopted outpoints', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([first])
      arkade.sweptLockups = [first]
      batch.setPending(true)
      expect((await service.tick(row.id)).state).toBe('claiming')
      const kept = JSON.parse((await store.get(row.id)).claimBatch!)
      kept[0].fundingOutpoints = [{ txid: second.txid, vout: 0, value: AMOUNT }]
      await store.patch(row.id, { claim_batch: JSON.stringify(kept) })

      const done = await service.tick(row.id)
      expect(done.state).toBe('stuck')
      expect(done.failureReason).toContain('does not match adopted')
    })

    it('advances a pending L1 claim across ticks while the swept claim fails before it journals anything', async () => {
      batchClaimFake()
      const row = await claimingAdopted([second, third])
      arkade.sweptLockups = [second]
      arkade.findLockupOutpoints = async () => [
        { ...second, spent: false, unrolled: false },
        { ...third, spent: false, unrolled: true },
      ]
      const unrolledCalls: string[] = []
      arkade.claimUnrolled = async (_row, output, record, save) => {
        unrolledCalls.push(output.txid)
        const claim = record ?? { txid: 'l1-claim', tx: null, feeRate: 10, broadcastAt: clock, cpfpTxid: null }
        if (!record) await save(claim)
        return { kind: 'pending', record: claim }
      }
      arkade.claimSwept = async () => {
        throw new Error('no fee coin can cover the batch')
      }

      await expect(service.tick(row.id)).rejects.toThrow('no fee coin')
      clock = row.refundLocktime + 1
      await expect(service.tick(row.id)).rejects.toThrow('no fee coin')
      expect((await store.get(row.id)).state).toBe('claiming')
      expect(unrolledCalls).toEqual([third.txid, third.txid])
    })

    it('stays claiming past the deadline when the swept claim fails and the outpoint read fails too', async () => {
      batchClaimFake()
      const row = await claimingAdopted([second, third])
      arkade.sweptLockups = [second]
      arkade.findLockupOutpoints = async () => {
        throw new Error('indexer unavailable')
      }
      arkade.claimUnrolled = async () => ({ kind: 'waiting' })
      arkade.claimSwept = async () => {
        throw new Error('no fee coin can cover the batch')
      }
      clock = row.refundLocktime + 1

      await expect(service.tick(row.id)).rejects.toThrow('no fee coin')
      expect((await store.get(row.id)).state).toBe('claiming')
    })

    it('keeps a pending L1 claim advancing while a batch awaits evidence at the refund deadline', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([second, third])
      arkade.sweptLockups = [second]
      arkade.findLockupOutpoints = async () => [
        { ...second, spent: false, unrolled: false },
        { ...third, spent: false, unrolled: true },
      ]
      const unrolledCalls: string[] = []
      arkade.claimUnrolled = async (_row, output, record, save) => {
        unrolledCalls.push(output.txid)
        const claim = record ?? { txid: 'l1-claim', tx: null, feeRate: 10, broadcastAt: clock, cpfpTxid: null }
        if (!record) await save(claim)
        return { kind: 'pending', record: claim }
      }
      batch.setPending(true)
      expect((await service.tick(row.id)).state).toBe('claiming')

      clock = row.refundLocktime + 1
      await expect(service.tick(row.id)).rejects.toThrow('awaits exact payout evidence')
      expect((await store.get(row.id)).state).toBe('claiming')
      expect(unrolledCalls).toEqual([third.txid, third.txid])
    })

    it('never marks a journaled batch claimed from an empty indexer view', async () => {
      const batch = batchClaimFake()
      const row = await claimingAdopted([first])
      arkade.sweptLockups = [first]
      batch.setPending(true)
      expect((await service.tick(row.id)).state).toBe('claiming')

      arkade.sweptLockups = []
      expect((await service.tick(row.id)).state).toBe('claiming')
      expect((await store.get(row.id)).claimArkTxid).toBeNull()
      expect(batch.calls).toHaveLength(1)
    })
  })

  it('builds the ceiling from the same hint the deadline was sized on', async () => {
    // The third `HtlcCltv` literal, and the one no gate builds for it —
    // `submitPayment`'s own `cltv`, whose output IS `max_timeout_height`.
    //
    // A Wallet of Satoshi shape: hints of [40] and [40000], of which the fake
    // (an enforcing rail) is bound only by the 40. Had this site kept building
    // on the worst while the deadline moved to the best, `payableCltvBlocks`'
    // first term would go huge and the `min` would silently degrade to
    // `blocksLeft` — handing the backend everything remaining before the refund
    // deadline instead of the route budget. Inside the deadline, so no
    // double-collect, and exactly the disagreement between the two consumers
    // that `worstCaseHtlcBlocks` exists to prevent.
    const badAlternate = forgeInvoiceWithPreimage({
      network: 'bc',
      amountSats: AMOUNT,
      timestamp: INVOICE_TIMESTAMP,
      expirySeconds: 6 * 3600,
      minFinalCltvBlocks: 60,
      routeHints: [[40], [40_000]],
    })
    const outcome = await service.quote(badAlternate.invoice, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)

    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    await service.tick(outcome.swap.id)

    const call = ln.payCalls[0]
    if (call === undefined) throw new Error('expected the payment to be attempted')
    expect(call.maxCltvBlocks).toBe(60 + 40 + ROUTE_CLTV_BUDGET_BLOCKS)
  })

  it('times a short invoice out at its own fitted deadline, not the full lockup timeout', async () => {
    // A ten-minute invoice is quoted now rather than refused, so its funding
    // window has to end where the invoice does — `expiry - MIN_INVOICE_WINDOW`,
    // five minutes before `DEFAULT_LOCKUP_TIMEOUT` would have. The reason
    // matters as much as the state: timing out later would let the lockup reach
    // `funded` and be refused by the PAYMENT gate for expiry, which is exactly
    // the "funded, then refused" outcome the window exists to make unreachable.
    const short = forgeInvoiceWithPreimage({
      network: 'bc',
      amountSats: AMOUNT,
      timestamp: clock,
      expirySeconds: 10 * 60,
    }).invoice
    const outcome = await service.quote(short, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`expected an accepted quote, got ${outcome.reason}`)
    expect(outcome.lockupDeadline).toBe(clock + 10 * 60 - MIN_INVOICE_WINDOW)

    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    clock = outcome.lockupDeadline + 1

    const row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('after the funding deadline')
    expect(ln.payCalls).toHaveLength(0)
  })

  it('refuses to pay when the invoice expired between funding and payment', async () => {
    // Crafted funded row so the pre-payment gate itself is exercised: this is
    // the belt-and-suspenders expiry check that runs immediately before paying,
    // per the money rule that an expired BOLT11 is never funded.
    await store.insertQuote({
      id: 'expiring',
      invoice: INVOICE,
      paymentHash: 'f'.repeat(64),
      amountSats: AMOUNT,
      invoiceExpiresAt: clock + 5,
      quotedRefundDeadline: clock + 100_000,
      refundLocktime: clock + 100_000,
      senderPubkey: key(1),
      receiverPubkey: key(1),
      serverPubkey: key(3),
      claimDelay: 4096,
      refundDelay: 4608,
      refundWithoutReceiverDelay: 100_352,
      pkScript: '5120' + 'ef'.repeat(32),
      lockupAddress: 'ark1qexpiring',
      nonInteractiveParameters: true,
    })
    await store.transition('expiring', 'quoted', 'funded', { lockup_value: AMOUNT })
    clock += 10

    const row = await service.tick('expiring')
    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('invoice_expired')
    expect(ln.payCalls).toHaveLength(0)
  })

  it('refuses to pay too close to the refund deadline', async () => {
    // Crafted row rather than a quoted one: a quote can never produce a refund
    // deadline this tight, which is exactly why the payment gate re-checks it —
    // it guards against clock drift and rows written by older code.
    await store.insertQuote({
      id: 'tight',
      invoice: INVOICE,
      paymentHash: 'd'.repeat(64),
      amountSats: AMOUNT,
      invoiceExpiresAt: clock + 3600,
      quotedRefundDeadline: clock + MIN_CLAIM_WINDOW - 10,
      refundLocktime: clock + MIN_CLAIM_WINDOW - 10,
      senderPubkey: key(1),
      receiverPubkey: key(1),
      serverPubkey: key(3),
      claimDelay: 4096,
      refundDelay: 4608,
      refundWithoutReceiverDelay: 5632,
      pkScript: '5120' + 'cd'.repeat(32),
      lockupAddress: 'ark1qtight',
      nonInteractiveParameters: true,
    })
    await store.transition('tight', 'quoted', 'funded', { lockup_value: AMOUNT })

    const row = await service.tick('tight')
    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('claim_window_too_short')
    expect(ln.payCalls).toHaveLength(0)
  })

  it('refuses a legacy row whose solo refund opens before its absolute refund', async () => {
    await store.insertQuote({
      id: 'legacy-timing',
      invoice: INVOICE,
      paymentHash: 'c'.repeat(64),
      amountSats: AMOUNT,
      invoiceExpiresAt: clock + 3600,
      quotedRefundDeadline: clock + 100_000,
      refundLocktime: clock + 100_000,
      senderPubkey: key(1),
      receiverPubkey: key(1),
      serverPubkey: key(3),
      claimDelay: 4096,
      refundDelay: 4608,
      refundWithoutReceiverDelay: 5120,
      pkScript: '5120' + 'bc'.repeat(32),
      lockupAddress: 'ark1qlegacytiming',
      nonInteractiveParameters: true,
    })
    await store.transition('legacy-timing', 'quoted', 'funded', { lockup_value: AMOUNT })

    const row = await service.tick('legacy-timing')

    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('solo refund opens before')
    expect(ln.payCalls).toHaveLength(0)
  })

  it('refuses to pay a lockup whose claim key is no longer the configured one', async () => {
    // Key rotation mid-flight: the row was quoted under key(7), the service now
    // runs key(1). Paying would buy a lockup the live key can never claim, so
    // the gate fails the swap (funded -> refused) and the lockup takes the
    // covenant refund path back to the client.
    await store.insertQuote({
      id: 'rotated',
      invoice: INVOICE,
      paymentHash: 'e'.repeat(64),
      amountSats: AMOUNT,
      invoiceExpiresAt: clock + 3600,
      quotedRefundDeadline: clock + 100_000,
      refundLocktime: clock + 100_000,
      senderPubkey: key(7),
      receiverPubkey: key(7),
      serverPubkey: key(3),
      claimDelay: 4096,
      refundDelay: 4608,
      refundWithoutReceiverDelay: 5120,
      pkScript: '5120' + 'ab'.repeat(32),
      lockupAddress: 'ark1qrotated',
      nonInteractiveParameters: true,
    })
    await store.transition('rotated', 'quoted', 'funded', { lockup_value: AMOUNT })

    const row = await service.tick('rotated')
    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('provider key rotated')
    expect(ln.payCalls).toHaveLength(0)
  })

  it('refuses a rotated row recovered in `paying` rather than re-submitting it', async () => {
    const { swap } = await quoted()
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: swap.amountSats })
    await store.transition(swap.id, 'funded', 'paying', {
      idempotency_key: `swap-${swap.paymentHash}`,
      pay_attempted_at: clock - NO_RECORD_GRACE_SECONDS,
    })
    arkade.lockups = [{ txid: 'f1', vout: 0, value: swap.amountSats }]
    arkade.providerPubkey = key(7)

    const row = await service.tick(swap.id)

    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('provider key rotated')
    expect(ln.payCalls).toHaveLength(0)
  })

  it('withholds a rotated row’s refusal while its own submission could still be executing', async () => {
    const { swap } = await quoted()
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: swap.amountSats })
    await store.transition(swap.id, 'funded', 'paying', {
      idempotency_key: `swap-${swap.paymentHash}`,
      pay_attempted_at: clock,
    })
    arkade.lockups = [{ txid: 'f1', vout: 0, value: swap.amountSats }]
    arkade.providerPubkey = key(7)

    const held = await service.tick(swap.id)

    // `refused` here is what the sweep refunds, so a probe that merely raced the
    // submission would give the lockup back under a payment that then settles.
    expect(held.state).toBe('paying')
    expect(held.failureReason).toBeNull()
    expect(ln.payCalls).toHaveLength(0)
    expect(await service.refundSweep()).toEqual([])

    clock += NO_RECORD_GRACE_SECONDS

    const row = await service.tick(swap.id)

    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('provider key rotated')
    expect(ln.payCalls).toHaveLength(0)
  })
})

describe('tick: failure and recovery', () => {
  it.each([false, true])(
    'records a terminal failure despite a refund ownership failure (store error %s)',
    async (unavailable) => {
      const claimError = new Error('allocation store unavailable')
      service = makeService({
        claimCollateral: async () => {
          if (ln.payCalls.length === 0) return true
          if (unavailable) throw claimError
          return false
        },
      })
      const reported = vi.fn()
      service.onTickError = reported
      const { swap } = await quoted()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
      ln.payResult = { id: 'pay-1', status: 'failed' }

      expect(await service.tick(swap.id)).toMatchObject({
        state: 'stuck',
        refundOutcome: null,
        refundAttempt: unavailable ? null : 'collateral-assigned-elsewhere',
      })
      expect(arkade.refundCalls).toHaveLength(0)
      if (unavailable) expect(reported).toHaveBeenCalledWith(swap.id, claimError)
      else expect(reported).not.toHaveBeenCalled()
    },
  )

  it('keeps an unpaid self-payment refused and reports that its refund was held', async () => {
    service = makeService({ claimCollateral: async () => ln.payCalls.length === 0 })
    const reported = vi.fn()
    service.onTickError = reported
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'failed' }
    ln.ownInvoiceState = { status: 'pending', expiresAt: null, amountSats: AMOUNT }

    expect(await service.tick(swap.id)).toMatchObject({ state: 'refused', refundOutcome: null })
    expect(arkade.refundCalls).toHaveLength(0)
    expect(reported).toHaveBeenCalledExactlyOnceWith(swap.id, new Error(COLLATERAL_ALREADY_ASSIGNED))
  })

  it('CLOSES a terminally failed payment once the client has been refunded', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'failed' }

    const row = await service.tick(swap.id)

    // `refused`, not `stuck`. Lightning fails often, and a `stuck` queue full of
    // rows that need nothing is one an operator learns to skim — burying the
    // rows that do. The only risk that would justify the flag is an in-flight
    // payment settling AFTER the refund, and `toPaymentStatus` forecloses it:
    // `failed` comes from a three-status allowlist and everything unrecognised
    // stays `pending`, so a `failed` verdict means terminal.
    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('refunded')
    // The payment id is still recorded so the failure can be verified later.
    expect(row.paymentId).toBe('pay-1')
    // The probe ANSWERED "not ours" — which is what makes closing it safe, as
    // distinct from a probe that could not be asked (see the self-payment
    // exception below, which still parks).
    expect(ln.ownInvoiceCalls).toEqual([PAYMENT_HASH])
    expect(arkade.refundCalls).toHaveLength(1)
  })

  it('does not record a terminally-failed refund as pushed when it could only cover part of the lockup', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'pending' }
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    expect((await service.tick(swap.id)).state).toBe('paid')

    // A near-expiry output lands before the payment dies: the refund can spend f1 but not f2.
    arkade.lockups = [
      { txid: 'f1', vout: 0, value: AMOUNT },
      { txid: 'f2', vout: 0, value: AMOUNT, expiresAt: clock + 60 },
    ]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'failed' })

    expect((await service.tick(swap.id)).state).toBe('refused')
    expect(arkade.refundCalls).toHaveLength(1)
    expect((await store.get(swap.id)).refundOutcome).toBeNull()
    expect(await service.refundSweep()).toEqual([swap.id])
  })

  it('still parks in stuck when the refund could NOT be pushed', async () => {
    const { swap } = await quoted()
    // Funded, then nothing at the script when the refund runs: the client is
    // not whole, and only a human can work out why.
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'pending' }
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    await service.tick(swap.id)
    arkade.lockups = []
    ln.payments.set('pay-1', { id: 'pay-1', status: 'failed' })

    const row = await service.tick(swap.id)

    expect(row.refundOutcome).toBeNull()
    expect(row.state).toBe('stuck')
  })

  it('records that the automatic refund was pushed, not just that it happened', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'failed' }

    const row = await service.tick(swap.id)
    expect(row.refundAttempt).toBe('pushed')
  })

  /**
   * The most dangerous line this column can carry: `failed:` against a refund
   * that actually broadcast. `stuck` means a human reads the row and acts on
   * what it says, so a note that inverts the truth is worse than no note.
   *
   * It was reachable because the post-broadcast `patch` sat inside the same
   * `try` as the push, so a transient store fault was written up as a refund
   * failure.
   */
  it('never writes off a refund that broadcast as a refund that failed', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'failed' }
    const realPatch = store.patch.bind(store)
    const reported: string[] = []
    service.onTickError = (_id, error) => reported.push(error instanceof Error ? error.message : String(error))
    // Only the bookkeeping write fails. The push itself succeeded.
    store.patch = async (id, patch) => {
      if ('refund_outcome' in patch) throw new Error('SQLITE_BUSY')
      return realPatch(id, patch)
    }

    const row = await service.tick(swap.id)
    expect(arkade.refundCalls).toHaveLength(1)
    // Nothing claims the refund failed.
    expect(row.refundAttempt ?? '').not.toContain('failed')
    // And the txid reaches the operator by the only other durable route.
    expect(reported.join(' ')).toContain('broadcast but could not be recorded')
  })

  it('does not call an empty script a broken refund when it is the STORE that broke', async () => {
    // `nothing-at-script` sat inside the try too, so a store fault on that write
    // was recorded as `failed: SQLITE_BUSY` against a script that was simply
    // empty — the opposite of what happened.
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'failed' }
    const realFind = arkade.findLockups.bind(arkade)
    arkade.findLockups = async (pkScript: string) => (ln.payCalls.length === 0 ? realFind(pkScript) : [])
    const realPatch = store.patch.bind(store)
    store.patch = async (id, patch) => {
      if (patch.refund_attempt === 'nothing-at-script') throw new Error('SQLITE_BUSY')
      return realPatch(id, patch)
    }

    const row = await service.tick(swap.id)
    expect(row.state).toBe('stuck')
    // The write was lost, which is bad — but it does not invent a refund
    // failure that never happened, and it never touches the one-way door.
    expect(row.refundAttempt ?? '').not.toContain('failed')
    expect(row.refundOutcome).toBeNull()
  })

  it('records a refund that THREW, instead of leaving the row silent', async () => {
    // The gap this closes, observed on mainnet: a 50,151-sat row parked in
    // `stuck` with a funded lockup, `refundOutcome` null, and the only evidence
    // in a log line that had scrolled away. `stuck` is excluded from
    // `findRefundable` on purpose — a false "failed" verdict plus an automatic
    // refund is a double payout — so nothing retries it and the OPERATOR is the
    // retry. They cannot be, if the row will not say what happened.
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'failed' }
    arkade.refund = async () => {
      throw new Error('arkade unreachable')
    }

    const row = await service.tick(swap.id)
    expect(row.state).toBe('stuck')
    // Says it was tried, and why it did not land.
    expect(row.refundAttempt).toContain('failed')
    expect(row.refundAttempt).toContain('arkade unreachable')
    // And still NOT recorded as refunded: `refundOutcome` is the one-way door
    // that tells the client their money came back, and it did not.
    expect(row.refundOutcome).toBeNull()
    expect(row.refundArkTxid).toBeNull()
  })

  it('distinguishes an empty script from a refund never attempted', async () => {
    // The lockup has to FUND for the swap to reach `paying` at all, and then be
    // gone by the time the refund reads it — a script already swept between the
    // two reads, which is the only way this branch is reachable in the wild.
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'failed' }
    const realFind = arkade.findLockups.bind(arkade)
    arkade.findLockups = async (pkScript: string) => (ln.payCalls.length === 0 ? realFind(pkScript) : [])

    const row = await service.tick(swap.id)
    expect(row.refundAttempt).toBe('nothing-at-script')
    // Still not `refunded`: one empty read is not proof the sats moved, which
    // is exactly why `refundOutcome` is left alone here.
    expect(row.refundOutcome).toBeNull()
  })

  // The same terminal fact, discovered one tick later. A payment that goes in
  // flight before it dies leaves `submitPayment` behind, so only the poll ever
  // sees the failure — and the ordinary refund was wired into the immediate
  // path alone. Without this the client waits out `refundLocktime` for a swap
  // the solver already knows is dead, which is the exact case that refund set
  // out to end.
  it('refunds a terminally failed payment the POLL discovered, exactly as the immediate one', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    // Inconclusive on the way out, terminal on the poll: the tick loop chains
    // through both, so the whole arc still lands in one call.
    ln.payResult = { id: 'pay-1', status: 'pending' }
    ln.payments.set('pay-1', { id: 'pay-1', status: 'failed' })

    const row = await service.tick(swap.id)
    // `stuck` for the same reason the immediate path uses it: `paid` is
    // EXPOSED, so an operator should still see that a payment died, even
    // though the client is now whole.
    // `refused` now: the client is whole and a `failed` verdict is terminal by
    // construction, so nothing is left for a human — see settleTerminalFailure.
    expect(row.state).toBe('refused')
    // The probe was asked and said "not ours", so this is the ORDINARY refund
    // rule rather than the self-payment exception.
    expect(ln.ownInvoiceCalls).toEqual([PAYMENT_HASH])
    expect(arkade.refundCalls).toHaveLength(1)
  })

  /**
   * Paying an invoice OUR OWN node minted. The payment fails
   * terminally (LND will not route to itself), and the one place the sats
   * could have ended up is ours — so when our own node says it was never
   * paid, the lockup is refunded immediately through the non-interactive
   * covenant leaf instead of parking in `stuck` until `refundLocktime`.
   */
  describe('the self-payment exception', () => {
    /** Quote via the RFQ family (clientRefundPubkey present) — the extended, eight-leaf script. */
    const quotedExtended = async () => {
      const outcome = await service.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: key(7) })
      if (!outcome.accepted) throw new Error(`fixture quote refused: ${outcome.reason}`)
      return outcome
    }

    it('refunds the lockup IMMEDIATELY when our own node says it was never paid', async () => {
      const { swap } = await quotedExtended()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
      ln.payResult = { id: 'pay-1', status: 'failed' }
      ln.ownInvoiceState = { status: 'pending', expiresAt: null, amountSats: AMOUNT }

      const row = await service.tick(swap.id)
      expect(row.state).toBe('refused')
      expect(row.failureReason).toContain('self-payment')
      expect(arkade.refundCalls).toHaveLength(1)
      expect(row.refundOutcome).toBe('pushed')
      expect(row.refundArkTxid).toBe('refund-txid')
    })

    it('applies on the POLLED failure path too, not just the immediate one', async () => {
      const { swap } = await quotedExtended()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
      // The immediate answer is inconclusive; the poll is what turns failed —
      // and the tick loop chains straight through it, so the whole arc lands
      // in one call.
      ln.payResult = { id: 'pay-1', status: 'pending' }
      ln.payments.set('pay-1', { id: 'pay-1', status: 'failed' })
      ln.ownInvoiceState = { status: 'pending', expiresAt: null, amountSats: AMOUNT }

      const row = await service.tick(swap.id)
      expect(row.state).toBe('refused')
      expect(row.failureReason).toContain('self-payment')
      expect(arkade.refundCalls).toHaveLength(1)
      expect(row.refundOutcome).toBe('pushed')
    })

    it('stays stuck when the status is UNKNOWN — the probe vouches for nothing', async () => {
      const { swap } = await quotedExtended()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
      ln.payResult = { id: 'pay-1', status: 'failed' }
      // A backend reporting a status this build has never compiled against.
      // This side's fail-safe is to WITHHOLD, and it needs no branch for the
      // value: the refund is released only on an exact `pending` or
      // `cancelled`, so anything else suppresses it. Pinned because that is
      // half of why `HoldStatus` can afford to refuse to guess — the other half
      // is the receive path, which acts only on an exact `armed`.
      ln.ownInvoiceState = { status: 'unknown', expiresAt: clock + 3600, amountSats: AMOUNT }

      const row = await service.tick(swap.id)
      expect(row.state).toBe('stuck')
      expect(arkade.refundCalls).toHaveLength(0)
    })

    it('stays stuck when our node holds an ARMED htlc — money may still be in play', async () => {
      const { swap } = await quotedExtended()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
      ln.payResult = { id: 'pay-1', status: 'failed' }
      ln.ownInvoiceState = { status: 'armed', expiresAt: clock + 3600, amountSats: AMOUNT }

      const row = await service.tick(swap.id)
      expect(row.state).toBe('stuck')
      // Zero is a VETO, not merely the self-payment path declining. An armed
      // htlc against our own invoice may still settle, and the payer-side
      // "failed" cannot see it — so this is the one case where the probe
      // suppresses the ordinary terminal-failure refund as well. Refunding
      // here would hand back the lockup on a swap we might yet collect.
      expect(arkade.refundCalls).toHaveLength(0)
    })

    // The veto has to reach the POLLED path too, and that is newly load-bearing:
    // while the polled failure had no ordinary refund of its own, there was
    // nothing there for an armed htlc to suppress. Now that it refunds like the
    // immediate path, a veto that failed to apply here would hand back the
    // lockup on a swap our own node may yet settle — paying the client twice.
    it('vetoes the ordinary refund on the POLLED path too when an htlc is ARMED', async () => {
      const { swap } = await quotedExtended()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
      ln.payResult = { id: 'pay-1', status: 'pending' }
      ln.payments.set('pay-1', { id: 'pay-1', status: 'failed' })
      ln.ownInvoiceState = { status: 'armed', expiresAt: clock + 3600, amountSats: AMOUNT }

      const row = await service.tick(swap.id)
      expect(row.state).toBe('stuck')
      expect(row.failureReason).toBe(
        'lightning payment failed terminally; refund withheld — our own node may still collect against this hash',
      )
      expect(arkade.refundCalls).toHaveLength(0)
    })

    it('stays stuck when our node says the invoice SETTLED — a contradiction a human must read', async () => {
      const { swap } = await quotedExtended()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
      ln.payResult = { id: 'pay-1', status: 'failed' }
      ln.ownInvoiceState = { status: 'settled', expiresAt: null, amountSats: AMOUNT }

      const row = await service.tick(swap.id)
      expect(row.state).toBe('stuck')
      // Vetoed for the same reason, and harder: our own node says this invoice
      // was PAID while the payer side says the payment failed. Exactly one of
      // those is wrong, and refunding the lockup on the strength of the losing
      // one would pay the client twice. A human reads it instead.
      expect(arkade.refundCalls).toHaveLength(0)
    })

    it('stays stuck when the probe cannot be asked — the verdict alone was never enough', async () => {
      const { swap } = await quotedExtended()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
      ln.payResult = { id: 'pay-1', status: 'failed' }
      ln.getOwnInvoiceState = async () => {
        throw new Error('node unreachable')
      }

      const row = await service.tick(swap.id)
      // No `refused`: an unreachable probe vouches for nothing, so the narrow
      // self-payment exception stays shut.
      expect(row.state).toBe('stuck')
      // It does NOT veto the ordinary refund either. A probe that could not be
      // asked learned nothing about an htlc on our side — unlike the armed and
      // settled cases above, there is no positive evidence to withhold on, and
      // the payer-side proof stands on its own.
      expect(arkade.refundCalls).toHaveLength(1)
      // The case #102 spent four CI reproductions failing to name.
      expect(row.failureReason).toBe(
        'lightning payment failed terminally; client refunded, but the self-payment probe could not be asked',
      )
    })
  })

  it('refunds the client immediately instead of leaving them to wait out the deadline', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'failed' }

    const row = await service.tick(swap.id)

    // The whole point: the sats go back NOW. `status: 'failed'` only ever comes
    // from LND's own terminal state, so the payment provably did not leave and
    // cannot later — there is nothing to wait for.
    expect(arkade.refundCalls).toHaveLength(1)
    expect(arkade.refundCalls[0]?.rowId).toBe(swap.id)
    expect(row.refundOutcome).toBe('pushed')
    expect(row.refundArkTxid).toBe('refund-txid')
    // Still stuck: the client is whole, but a terminal payment failure is an
    // operator's business.
    // `refused` now: the client is whole and a `failed` verdict is terminal by
    // construction, so nothing is left for a human — see settleTerminalFailure.
    expect(row.state).toBe('refused')
  })

  it('reports that swap to the CLIENT as refunded, not stuck', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'failed' }
    await service.tick(swap.id)

    // Telling someone their swap is stuck when their money is already back is
    // the answer most likely to make them act on a problem they do not have.
    expect(rfqStateFromRow(await store.get(swap.id))).toBe('refunded')
  })

  it('reports a POLLED failure to the client as refunded too', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payResult = { id: 'pay-1', status: 'pending' }
    ln.payments.set('pay-1', { id: 'pay-1', status: 'failed' })
    await service.tick(swap.id)

    // The client's question is only ever "where is my money", and the answer is
    // the same whichever call spotted the failure.
    expect(rfqStateFromRow(await store.get(swap.id))).toBe('refunded')
  })

  describe('what the rail said about the fill', () => {
    it('records the backend’s verdict on the row', async () => {
      const { swap } = await quoted()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
      ln.payResult = { id: 'pay-1', status: 'pending' }
      ln.payments.set('pay-1', { id: 'pay-1', status: 'pending', evidence: 'in_flight' })

      await service.tick(swap.id)
      expect((await store.get(swap.id)).paymentEvidence).toBe('in_flight')
    })

    // The distinction the operator actually needed: "nobody could route to them"
    // and "someone else had already settled this invoice" are the same row, in
    // the same state, carrying the same failure sentence. Only the rail can tell
    // them apart, and it was being thrown away.
    it('records WHY the rail failed, separately from our own account of it', async () => {
      const { swap } = await quoted()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
      ln.payResult = { id: 'pay-1', status: 'pending' }
      ln.payments.set('pay-1', {
        id: 'pay-1',
        status: 'failed',
        evidence: 'terminal',
        failureReason: 'rejected_by_destination',
      })
      await service.tick(swap.id)

      const row = await store.get(swap.id)
      expect(row.paymentFailureReason).toBe('rejected_by_destination')
      // Ours stays ours. They are facts about different things — what the rail
      // reported about the payment, and what we concluded about the swap — and
      // collapsing them into one column loses a diagnosis.
      expect(row.failureReason).toContain('lightning payment failed terminally')
    })

    it('carries both to the client WITHOUT inventing a new lifecycle state', async () => {
      const { swap } = await quoted()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
      ln.payResult = { id: 'pay-1', status: 'pending' }
      ln.payments.set('pay-1', {
        id: 'pay-1',
        status: 'failed',
        evidence: 'terminal',
        failureReason: 'rejected_by_destination',
      })
      await service.tick(swap.id)

      const payload = rfqStatusPayload(await store.get(swap.id), 'rfq-1')
      const profile = payload.profile as Record<string, unknown>
      // § 8's vocabulary is shared by every corridor and clients switch on it,
      // so this rides in the profile where an older client ignores it.
      // `refunded` because the polled terminal failure now refunds.
      expect(payload.state).toBe('refunded')
      expect(profile.payment_evidence).toBe('terminal')
      expect(profile.payment_failure_reason).toBe('rejected_by_destination')
    })

    it('says nothing a backend never offered', async () => {
      const { swap } = await quoted()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
      ln.payResult = { id: 'pay-1', status: 'pending' }
      ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
      await service.tick(swap.id)

      const profile = rfqStatusPayload(await store.get(swap.id), 'rfq-1').profile as Record<string, unknown>
      expect('payment_evidence' in profile).toBe(false)
      expect('payment_failure_reason' in profile).toBe(false)
    })
  })

  it('does not claim a refund it could not push', async () => {
    const { swap } = await quoted()
    // Funded per the row, but nothing spendable at the script by the time we
    // look — the one-way-door case refundSweep documents. Recording `pushed`
    // here would tell a client they were refunded when they were not.
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    const realFind = arkade.findLockups.bind(arkade)
    arkade.findLockups = async (pkScript: string) => (ln.payCalls.length === 0 ? realFind(pkScript) : [])
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    ln.payResult = { id: 'pay-1', status: 'failed' }

    const row = await service.tick(swap.id)
    expect(row.state).toBe('stuck')
    expect(row.refundOutcome).toBeNull()
    expect(row.failureReason).toBe('lightning payment failed terminally; the refund did not land — see refund_attempt')
    expect(arkade.refundCalls).toHaveLength(0)
  })

  it('still records the failure when the refund push throws', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    arkade.refund = async () => {
      throw new Error('emulator unreachable')
    }
    ln.payResult = { id: 'pay-1', status: 'failed' }

    // Best effort: a refund that cannot be pushed must not stop the row being
    // recorded, or a transient emulator outage would leave the swap in `paying`
    // and re-attempt the payment forever.
    const row = await service.tick(swap.id)
    expect(row.state).toBe('stuck')
    expect(row.refundOutcome).toBeNull()
  })

  it('resumes a swap that died mid-payment by reusing the idempotency key', async () => {
    // Simulate the worst crash: state committed to `paying`, process died
    // before the backend's response was recorded. No payment id on disk.
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', {
      pay_attempted_at: clock - NO_RECORD_GRACE_SECONDS,
      idempotency_key: `swap-${PAYMENT_HASH}`,
    })
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })

    const row = await service.tick(swap.id)
    expect(row.state).toBe('paid')
    expect(ln.payCalls).toHaveLength(1)
    expect(ln.payCalls[0]?.idempotencyKey).toBe(`swap-${PAYMENT_HASH}`)
  })

  it('refuses to re-submit a mid-payment row recovered on a different Lightning backend', async () => {
    // The pure double-pay the CLTV gate cannot catch: a backend that WOULD pay
    // the same invoice, on a different node whose probe naturally knows nothing
    // of the hash. Bound to node-a at `funded -> paying`, recovery on node-b
    // parks instead of paying twice.
    const svc = new SendSwapService({
      store,
      ln,
      arkade,
      backendName: 'node-b',
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
    })
    const outcome = await svc.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)
    const swap = outcome.swap
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', {
      pay_attempted_at: clock - NO_RECORD_GRACE_SECONDS,
      idempotency_key: `swap-${swap.paymentHash}`,
      payment_backend: 'node-a',
    })
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })

    const row = await svc.tick(swap.id)
    expect(row.state).toBe('stuck')
    expect(ln.payCalls).toHaveLength(0)
    expect(row.failureReason).toContain('reconcile before retry')
  })

  it('does not re-submit a mid-payment row while the live Lightning node cannot be identified', async () => {
    const { swap } = await quoted()
    Object.defineProperty(ln, 'walletFingerprint', {
      value: async () => {
        throw new Error('node unreachable')
      },
      configurable: true,
    })
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', {
      pay_attempted_at: clock - NO_RECORD_GRACE_SECONDS,
      idempotency_key: `swap-${PAYMENT_HASH}`,
      payment_wallet: 'wallet-a',
    })
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })

    await expect(service.tick(swap.id)).rejects.toThrow()
    expect(ln.payCalls).toHaveLength(0)
    expect((await store.get(swap.id)).state).toBe('paying')
  })

  describe('a row with a payment id, polled as failed', () => {
    const polledAsFailed = async (
      state: 'paying' | 'paid',
      stamped: { payment_backend?: string; payment_wallet?: string },
      liveWallet?: () => Promise<string>,
    ) => {
      if (liveWallet) Object.defineProperty(ln, 'walletFingerprint', { value: liveWallet, configurable: true })
      const svc = new SendSwapService({
        store,
        ln,
        arkade,
        backendName: 'node-b',
        limits: { minSats: 500, maxSats: 10_000 },
        invoicePrefix: 'bc',
        maxExposedSats: 5_000,
        totalCommitted: () => store.committedSats(),
        admission: new AdmissionControl(),
        now: () => clock,
      })
      const outcome = await svc.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
      if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)
      const id = outcome.swap.id
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
      await store.transition(id, 'quoted', 'funded', { lockup_value: AMOUNT })
      await store.transition(id, 'funded', 'paying', {
        pay_attempted_at: clock - NO_RECORD_GRACE_SECONDS,
        idempotency_key: `swap-${outcome.swap.paymentHash}`,
        payment_id: 'pay-1',
        ...stamped,
      })
      if (state === 'paid') await store.transition(id, 'paying', 'paid')
      ln.payments.set('pay-1', { id: 'pay-1', status: 'failed', evidence: 'no_record' })
      return { svc, id }
    }
    const untouched = async (id: string, state: string) => {
      const row = await store.get(id)
      expect(arkade.refundCalls).toHaveLength(0)
      expect(row.state).toBe(state)
      expect(row.paymentEvidence).toBeNull()
    }

    it.each(['paying', 'paid'] as const)('waits in %s when a different backend answers', async (state) => {
      const { svc, id } = await polledAsFailed(state, { payment_backend: 'node-a' })
      await expect(svc.tick(id)).rejects.toThrow('not believing that the payment failed')
      await untouched(id, state)
    })

    it('waits when the backend has the same name but another wallet', async () => {
      const { svc, id } = await polledAsFailed(
        'paid',
        { payment_backend: 'node-b', payment_wallet: 'wallet-a' },
        async () => 'wallet-b',
      )
      await expect(svc.tick(id)).rejects.toThrow('wallet-a')
      await untouched(id, 'paid')
    })

    it('waits when the paying wallet is known and the live one cannot be read', async () => {
      const { svc, id } = await polledAsFailed(
        'paid',
        { payment_backend: 'node-b', payment_wallet: 'wallet-a' },
        async () => {
          throw new Error('node unreachable')
        },
      )
      await expect(svc.tick(id)).rejects.toThrow('cannot read which Lightning node is answering')
      await untouched(id, 'paid')
    })

    it('resumes by itself once the paying node answers again', async () => {
      let wallet = 'wallet-b'
      const { svc, id } = await polledAsFailed(
        'paid',
        { payment_backend: 'node-b', payment_wallet: 'wallet-a' },
        async () => wallet,
      )
      await expect(svc.tick(id)).rejects.toThrow('not believing')
      wallet = 'wallet-a'
      ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE })

      expect((await svc.tick(id)).state).toBe('claimed')
    })

    it('still refunds a failure reported by the node that paid', async () => {
      const { svc, id } = await polledAsFailed(
        'paid',
        { payment_backend: 'node-b', payment_wallet: 'wallet-a' },
        async () => 'wallet-a',
      )
      const row = await svc.tick(id)
      expect(row.state).toBe('refused')
      expect(arkade.refundCalls).toHaveLength(1)
    })

    it('still refunds a row that recorded neither backend nor wallet', async () => {
      const { svc, id } = await polledAsFailed('paid', {}, async () => 'wallet-b')
      const row = await svc.tick(id)
      expect(row.state).toBe('refused')
      expect(arkade.refundCalls).toHaveLength(1)
    })

    it('still claims on a success from a different backend, which its preimage proves', async () => {
      const { svc, id } = await polledAsFailed('paid', { payment_backend: 'node-a' })
      ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE })
      expect((await svc.tick(id)).state).toBe('claimed')
    })
  })

  it('does not re-submit a recovered row until its last submission is old enough to be absent', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', {
      pay_attempted_at: clock,
      idempotency_key: `swap-${PAYMENT_HASH}`,
    })
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })

    expect((await service.tick(swap.id)).state).toBe('paying')
    expect(ln.payCalls).toHaveLength(0)

    clock += NO_RECORD_GRACE_SECONDS

    expect((await service.tick(swap.id)).state).toBe('paid')
    expect(ln.payCalls).toHaveLength(1)
  })

  it('refuses to submit an unsafe pre-upgrade row already persisted as paying', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', {
      pay_attempted_at: clock - NO_RECORD_GRACE_SECONDS,
      idempotency_key: `swap-${PAYMENT_HASH}`,
    })
    await (store as unknown as { driver: { run: (sql: string, params: unknown[]) => Promise<unknown> } }).driver.run(
      'UPDATE send_swap SET refund_without_receiver_delay = ? WHERE id = ?',
      [512, swap.id],
    )
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })

    const row = await service.tick(swap.id)

    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('client_solo_refund_too_soon')
    expect(ln.sendHtlcCalls).toEqual([swap.paymentHash])
    expect(ln.payCalls).toHaveLength(0)
  })

  it('refuses to re-submit a mid-payment row after the rail lost its CLTV ceiling', async () => {
    // The crash-recovery door into the rail-change hole. `whenFunded` asks
    // `evaluateSendPayment` before committing to `paying`; `whenPaying` asks
    // nothing — it re-submits — so a row that died between the transition and
    // `payInvoice` is paid by whatever backend the process came back up with.
    // A crash is exactly when a deployment gets restarted, and a restart is
    // when LN_BACKEND changes.
    //
    // Quoted while the rail could cap the route, so the deadline was sized off
    // the BEST hint of a Wallet of Satoshi shape.
    const badAlternate = forgeInvoiceWithPreimage({
      network: 'bc',
      amountSats: AMOUNT,
      timestamp: INVOICE_TIMESTAMP,
      expirySeconds: 6 * 3600,
      minFinalCltvBlocks: 60,
      routeHints: [[40], [800]],
    })
    const outcome = await service.quote(badAlternate.invoice, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)
    const swap = outcome.swap
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', { idempotency_key: `swap-${swap.paymentHash}` })

    // The deployment comes back on a rail that caps nothing.
    ln.enforcesRouteCltv = false
    ln.routeCltvBudgetBlocks = UNENFORCED_ROUTE_CLTV_BUDGET_BLOCKS
    // Non-vacuous: the deadline this row carries cannot hold what that rail may
    // now build, which is the whole reason re-submitting is unsafe.
    expect(
      deadlineContainsHtlc(cltvOf(60, 800, UNENFORCED_ROUTE_CLTV_BUDGET_BLOCKS, false), swap.refundLocktime, clock),
    ).toBe(false)

    // What this test is actually for: the rail changed under the row, so it
    // must NOT re-submit. That is `payCalls`, and it is unchanged.
    //
    // The disposal is `refused` rather than `stuck` because this backend HAS a
    // probe and it answered "nothing committed" — see the test below, and the
    // one after it for the backend that cannot be asked and so still parks.
    const row = await service.tick(swap.id)
    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('uncapped_route_deadline_too_short')
    expect(ln.payCalls).toHaveLength(0)
  })

  it('refunds a route-deadline refusal the probe proves was never submitted', async () => {
    // `whenPaying` reaches `submitPayment` only AFTER `getSendHtlcState` has
    // answered "nothing committed" for this hash, so a refusal here provably
    // paid nothing out. `store.fail`'s EXPOSED rule parked it in `stuck`
    // anyway, and `findRefundable` excludes `stuck` — so the one refusal that
    // is least ambiguous was the one nothing ever refunded.
    const badAlternate = forgeInvoiceWithPreimage({
      network: 'bc',
      amountSats: AMOUNT,
      timestamp: INVOICE_TIMESTAMP,
      expirySeconds: 6 * 3600,
      minFinalCltvBlocks: 60,
      routeHints: [[40], [800]],
    })
    const outcome = await service.quote(badAlternate.invoice, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)
    const swap = outcome.swap
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', { idempotency_key: `swap-${swap.paymentHash}` })

    ln.enforcesRouteCltv = false
    ln.routeCltvBudgetBlocks = UNENFORCED_ROUTE_CLTV_BUDGET_BLOCKS
    // The fact that makes the refund safe, set explicitly rather than relied on
    // as a default: the probe RAN and found nothing committed.
    ln.sendHtlc = null

    const row = await service.tick(swap.id)
    expect(ln.sendHtlcCalls).toEqual([swap.paymentHash])
    expect(row.state).toBe('refused')
    expect(row.failureReason).toContain('uncapped_route_deadline_too_short')
    expect(ln.payCalls).toHaveLength(0)

    // The point of the whole change: the sweep takes it unattended, with no
    // operator and no wait for `refundLocktime`.
    expect(clock).toBeLessThan(row.refundLocktime)
    expect(await service.refundSweep()).toEqual([row.id])
    expect((await store.get(row.id)).refundOutcome).toBe('pushed')
  })

  it('still parks a route-deadline refusal on a backend that has no probe', async () => {
    // The other half of `nothingCommitted`, and why it is the CALLER's fact
    // rather than one read off the row. A backend with no `getSendHtlcState`
    // has contradicted nothing — its silence is not "holds nothing" — so the
    // attempt that died may well have paid, and refunding on that would be the
    // empty read recorded as a refund. Keeps `lnd` and `fake` where they were.
    const withoutProbe = {
      routeCltvBudgetBlocks: UNENFORCED_ROUTE_CLTV_BUDGET_BLOCKS,
      enforcesRouteCltv: false,
      getBalance: () => ln.getBalance(),
      payInvoice: (p: PayInvoiceParams) => ln.payInvoice(p),
      getPayment: (id: string) => ln.getPayment(id),
      getOwnInvoiceState: (h: string) => ln.getOwnInvoiceState(h),
    }
    const svc = new SendSwapService({
      store,
      ln: withoutProbe,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
    })

    // Quoted on the CAPPING rail, so the deadline is sized short; ticked on the
    // uncapped one, which is the rail-change this gate exists for.
    const badAlternate = forgeInvoiceWithPreimage({
      network: 'bc',
      amountSats: AMOUNT,
      timestamp: INVOICE_TIMESTAMP,
      expirySeconds: 6 * 3600,
      minFinalCltvBlocks: 60,
      routeHints: [[40], [800]],
    })
    const outcome = await service.quote(badAlternate.invoice, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)
    const swap = outcome.swap
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', { idempotency_key: `swap-${swap.paymentHash}` })

    const row = await svc.tick(swap.id)
    expect(row.state).toBe('stuck')
    expect(row.failureReason).toContain('uncapped_route_deadline_too_short')
    expect(ln.payCalls).toHaveLength(0)
    // And the sweep leaves it exactly there, for a human.
    expect(await svc.refundSweep()).toEqual([])
    expect(arkade.refundCalls).toHaveLength(0)
  })

  it('re-submits a mid-payment row on a rail that still caps the route', async () => {
    // The other side of the same gate, so it cannot be read as "recovery is
    // refused when the deadline is tight". Nothing changed under this row, and
    // the ceiling is enforced, so the crash-recovery path pays exactly as it did.
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    const swap = outcome.swap
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', { idempotency_key: `swap-${swap.paymentHash}` })
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })

    expect((await service.tick(swap.id)).state).toBe('paid')
    expect(ln.payCalls).toHaveLength(1)
  })

  it.each<[string, FundedOutput[]]>([
    ['gone', []],
    ['short of what funded it', [{ txid: 'f1', vout: 0, value: AMOUNT / 2 }]],
  ])('refuses to re-submit a mid-payment row once its lockup is %s', async (_, lockups) => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    const swap = outcome.swap
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', { idempotency_key: `swap-${swap.paymentHash}` })
    arkade.lockups = lockups

    const row = await service.tick(swap.id)
    expect(ln.payCalls).toHaveLength(0)
    expect(row.failureReason).toContain('cltv_budget_too_short')
  })

  it('resumes a swap that died after payment by polling the recorded id', async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    const swap = outcome.swap
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', { idempotency_key: `swap-${swap.paymentHash}` })
    await store.patch(swap.id, { payment_id: 'pay-9' })
    ln.payments.set('pay-9', { id: 'pay-9', status: 'succeeded', preimage: FORGED_PREIMAGE })

    const row = await service.tick(swap.id)
    expect(row.state).toBe('claimed')
    // Recovered via getPayment, never a second payInvoice.
    expect(ln.payCalls).toHaveLength(0)
  })

  /** Put a swap in `claiming` with a preimage, at the given clock. */
  const claiming = async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', { idempotency_key: 'k' })
    await store.transition(swap.id, 'paying', 'paid', { payment_id: 'pay-1' })
    await store.transition(swap.id, 'paid', 'claiming', { preimage: 'cc'.repeat(32) })
    return store.get(swap.id)
  }

  it('never records claimed from an empty script — we hold no claim txid to prove it', async () => {
    // The loss the review found: findLockups returns [] for a swept, renewed or
    // lagging vtxo just as it does after our own spend, so "empty" is not proof
    // our claim landed. Booking it `claimed` (no txid) buries a full-amount loss.
    const row = await claiming()
    arkade.lockups = []
    arkade.lockupsSpent = true
    expect(clock).toBeLessThan(row.refundLocktime) // even BEFORE the deadline

    const done = await service.tick(row.id)
    expect(done.state).toBe('stuck')
    expect(done.claimArkTxid).toBeNull()
    expect(done.failureReason).toContain('no claim txid')
    expect(arkade.claimCalls).toHaveLength(0)
  })

  it('finalizes our own claim arkd accepted but never finalized, and records its txid', async () => {
    const row = await claiming()
    arkade.lockups = []
    arkade.lockupsSpent = true
    arkade.finalizePendingClaim = async () => 'pending-claim-txid'

    const done = await service.tick(row.id)
    expect(done.state).toBe('claimed')
    expect(done.claimArkTxid).toBe('pending-claim-txid')
  })

  it('keeps claiming while finalizing our pending claim fails, so the sweep retries it', async () => {
    const row = await claiming()
    arkade.lockups = []
    arkade.lockupsSpent = true
    arkade.finalizePendingClaim = async () => {
      throw new Error('INVALID_SIGNATURE (18): invalid signature in checkpoint tx')
    }

    await expect(service.tick(row.id)).rejects.toThrow(/INVALID_SIGNATURE/)
    expect((await store.get(row.id)).state).toBe('claiming')
  })

  it('parks a lockup that holds only a dust asset vtxo after the clean funding was swept', async () => {
    // claimOutputs falls back to EVERY output when the asset-free ones fall short; if even
    // all of them are below the amount, the clean funding went after we paid.
    const row = await claiming()
    arkade.lockups = [{ txid: 'f2', vout: 0, value: 330, assets: [{ assetId: 'ab'.repeat(34), amount: 1n }] }]
    arkade.lockupsSpent = true
    expect(clock).toBeLessThan(row.refundLocktime) // even BEFORE the deadline

    const done = await service.tick(row.id)
    expect(done.state).toBe('stuck')
    expect(done.claimArkTxid).toBeNull()
    expect(done.failureReason).toContain('no claim txid')
    expect(arkade.claimCalls).toHaveLength(0)
  })

  it('keeps an UNPROVEN empty script in claiming, and claims it when the lockup reappears', async () => {
    // The lagging view `pushRefund` already refuses to act on; `stuck` is terminal.
    const row = await claiming()
    arkade.lockups = []
    arkade.lockupsSpent = false
    const errors: string[] = []
    service.onTickError = (id) => errors.push(id)

    await service.tickAll()
    expect((await store.get(row.id)).state).toBe('claiming')
    expect(errors).toEqual([row.id])
    expect(arkade.claimCalls).toHaveLength(0)

    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    const done = await service.tick(row.id)
    expect(done.state).toBe('claimed')
    expect(done.claimArkTxid).toBe('claim-txid')
  })

  it('escalates an unproven empty script once the refund deadline has passed', async () => {
    const row = await claiming()
    arkade.lockups = []
    arkade.lockupsSpent = false
    clock = row.refundLocktime + 1

    const done = await service.tick(row.id)
    expect(done.state).toBe('stuck')
    expect(done.claimArkTxid).toBeNull()
  })

  it('records claimed only with our own claim txid in hand', async () => {
    // The one path that reaches `claimed`: funds present, the collaborative
    // claim runs and returns a txid.
    const row = await claiming()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]

    const done = await service.tick(row.id)
    expect(done.state).toBe('claimed')
    expect(done.claimArkTxid).toBe('claim-txid')
    expect(arkade.claimCalls).toHaveLength(1)
  })

  it('keeps retrying a failing claim BEFORE the deadline', async () => {
    const row = await claiming()
    arkade.claim = async () => {
      throw new Error('arkade server briefly unreachable')
    }
    const errors: string[] = []
    service.onTickError = (id) => errors.push(id)

    await service.tickAll()
    // Still claiming, error surfaced, will retry next sweep.
    expect((await store.get(row.id)).state).toBe('claiming')
    expect(errors).toEqual([row.id])
  })

  it('escalates a claim that keeps failing PAST the deadline to stuck', async () => {
    // The collaborative claim cannot win the race with the client refund once
    // the deadline has passed, so looping it is pointless. Surface it.
    const row = await claiming()
    clock = row.refundLocktime + 1
    arkade.claim = async () => {
      throw new Error('arkade server censoring the claim')
    }
    const done = await service.tick(row.id)
    expect(done.state).toBe('stuck')
    expect(done.failureReason).toContain('past the refund deadline')
  })

  /**
   * The other half of the same escalation, and the leg where the roles invert.
   *
   * Here the CLIENT funds and the solver is the covenant receiver, so the
   * solver's solo path is `unilateralClaim` — the leaf that reveals the preimage
   * this row already holds. Naming the refund leaf instead would point an
   * operator at the client's own recourse.
   */
  it('names the server-independent recourse on the row it parks', async () => {
    const row = await claiming()
    clock = row.refundLocktime + 1
    arkade.claim = async () => {
      throw new Error('arkade server censoring the claim')
    }
    const done = await service.tick(row.id)
    expect(done.failureReason).toContain('unilateralClaim')
    expect(done.failureReason).not.toContain('unilateralRefundWithoutReceiver')
    expect(done.failureReason).toContain(String(row.claimDelay))
  })

  // The client, holding the HTLC as payee, unrolls a lockup output before settling it.
  describe('an output the client unrolled', () => {
    let outpoints: { txid: string; vout: number; unrolled: boolean }[]
    const l1 = {
      calls: [] as { lockup: string; record: UnrolledSpendRecord | null; preimage: string }[],
      confirmed: new Set<string>(),
      spent: new Set<string>(),
      failing: new Set<string>(),
    }

    beforeEach(() => {
      outpoints = [{ txid: 'u1', vout: 0, unrolled: true }]
      l1.calls.length = 0
      l1.confirmed.clear()
      l1.spent.clear()
      l1.failing.clear()
      arkade.lockups = []
      arkade.findLockupOutpoints = async () => outpoints.map((o) => ({ ...o, spent: false }))
      arkade.claimUnrolled = async (_row, lockup, record, save, preimage) => {
        const key = `${lockup.txid}:${lockup.vout}`
        l1.calls.push({ lockup: key, record, preimage })
        if (l1.failing.has(key)) throw new Error(`explorer cannot serve ${key}`)
        if (l1.spent.has(key)) return { kind: 'spent' }
        const claim = record ?? { txid: `l1-claim-${key}`, tx: null, feeRate: 10, broadcastAt: clock, cpfpTxid: null }
        if (!record) await save(claim)
        return { kind: l1.confirmed.has(key) ? 'confirmed' : 'pending', record: claim }
      }
    })

    it('claims it on L1 with the preimage, and records claimed once that claim confirms', async () => {
      const row = await claiming()
      arkade.lockups = []

      expect((await service.tick(row.id)).state).toBe('claiming')
      expect(l1.calls).toEqual([{ lockup: 'u1:0', record: null, preimage: 'cc'.repeat(32) }])

      l1.confirmed.add('u1:0')
      const done = await service.tick(row.id)
      expect(done.state).toBe('claimed')
      expect(l1.calls[1]!.record).toMatchObject({ txid: 'l1-claim-u1:0' })
      expect(JSON.parse(done.unrolledClaim!)).toMatchObject({ 'u1:0': { kind: 'confirmed' } })
      expect(arkade.claimCalls).toHaveLength(0)
    })

    it('claims what is still on Arkade at once, but records claimed only once the L1 claim confirms', async () => {
      const row = await claiming()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT / 2 }]
      outpoints = [{ txid: 'f1', vout: 0, unrolled: false }, ...outpoints]

      const first = await service.tick(row.id)
      expect(first.state).toBe('claiming')
      expect(first.claimArkTxid).toBe('claim-txid')
      expect(l1.calls.map((c) => c.lockup)).toEqual(['u1:0'])

      arkade.lockups = []
      l1.confirmed.add('u1:0')
      const done = await service.tick(row.id)
      expect(done.state).toBe('claimed')
      expect(done.claimArkTxid).toBe('claim-txid')
      expect(arkade.claimCalls).toHaveLength(1)
    })

    it('keeps a pending L1 claim advancing when the Arkade claim fails past the refund deadline', async () => {
      const row = await claiming()
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT / 2 }]
      outpoints = [{ txid: 'f1', vout: 0, unrolled: false }, ...outpoints]
      clock = row.refundLocktime + 1
      arkade.claim = async () => {
        throw new Error('arkd down')
      }

      await expect(service.tick(row.id)).rejects.toThrow('arkd down')
      expect((await store.get(row.id)).state).toBe('claiming')
      expect(l1.calls.map((c) => c.lockup)).toEqual(['u1:0'])
    })

    it('stays claiming while an adopted output is hidden by a lagging read, then claims it', async () => {
      const { swap } = await quoted()
      const adopted = [
        { txid: 'f1', vout: 0, value: AMOUNT / 2 },
        { txid: 'u1', vout: 0, value: AMOUNT / 2 },
      ]
      await store.transition(swap.id, 'quoted', 'funded', {
        lockup_value: AMOUNT,
        lockup_outpoints: JSON.stringify(adopted),
      })
      await store.transition(swap.id, 'funded', 'paying', { idempotency_key: 'k' })
      await store.transition(swap.id, 'paying', 'paid', { payment_id: 'pay-1' })
      await store.transition(swap.id, 'paid', 'claiming', { preimage: 'cc'.repeat(32) })
      arkade.lockups = []
      outpoints = [{ txid: 'f1', vout: 0, unrolled: false }, ...outpoints]
      l1.confirmed.add('u1:0')

      await expect(service.tick(swap.id)).rejects.toThrow('lockup output(s) f1:0 not yet collected')
      expect((await store.get(swap.id)).state).toBe('claiming')

      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT / 2 }]
      expect((await service.tick(swap.id)).state).toBe('claimed')
      expect(arkade.claimCalls).toHaveLength(1)
    })

    it('stays claiming for an adopted output the claim left out as too close to expiry', async () => {
      const { swap } = await quoted()
      const healthy = { txid: 'f1', vout: 0, value: AMOUNT / 2 }
      const expiring = { txid: 'f2', vout: 0, value: AMOUNT / 2, expiresAt: clock + 60 }
      await store.transition(swap.id, 'quoted', 'funded', {
        lockup_value: AMOUNT,
        lockup_outpoints: JSON.stringify([healthy, { txid: 'f2', vout: 0, value: AMOUNT / 2 }]),
      })
      await store.transition(swap.id, 'funded', 'paying', { idempotency_key: 'k' })
      await store.transition(swap.id, 'paying', 'paid', { payment_id: 'pay-1' })
      await store.transition(swap.id, 'paid', 'claiming', { preimage: 'cc'.repeat(32) })
      arkade.lockups = [healthy, expiring]
      outpoints = [healthy, expiring].map((o) => ({ txid: o.txid, vout: 0, unrolled: false }))

      await expect(service.tick(swap.id)).rejects.toThrow('lockup output(s) f2:0 not yet collected')
      expect((await store.get(swap.id)).state).toBe('claiming')
    })

    it('follows a claim through when a later read stops reporting its output', async () => {
      const row = await claiming()
      expect((await service.tick(row.id)).state).toBe('claiming')

      outpoints = []
      arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT / 2 }]
      const second = await service.tick(row.id)
      expect(second.state).toBe('claiming')
      expect(second.claimArkTxid).toBe('claim-txid')

      arkade.lockups = []
      l1.confirmed.add('u1:0')
      expect((await service.tick(row.id)).state).toBe('claimed')
      expect(l1.calls.map((c) => c.lockup)).toEqual(['u1:0', 'u1:0', 'u1:0'])
    })

    it('keeps a claim saved before arkd answered when the step then throws', async () => {
      const row = await claiming()
      arkade.claimUnrolled = async (_row, _lockup, record, save) => {
        if (record) return { kind: 'pending', record }
        await save({ txid: 'l1-claim', tx: null, feeRate: 10, broadcastAt: clock, cpfpTxid: null })
        throw new Error('arkd broadcast it, and the reply never arrived')
      }

      await expect(service.tick(row.id)).rejects.toThrow('reply never arrived')
      const kept = JSON.parse((await store.get(row.id)).unrolledClaim!)
      expect(kept).toEqual({ 'u1:0': { kind: 'pending', record: expect.objectContaining({ txid: 'l1-claim' }) } })
    })

    it('advances every unrolled output when one throws, then surfaces the error', async () => {
      const row = await claiming()
      outpoints = [...outpoints, { txid: 'u2', vout: 1, unrolled: true }]
      l1.failing.add('u1:0')

      await expect(service.tick(row.id)).rejects.toThrow('explorer cannot serve u1:0')
      expect(l1.calls.map((c) => c.lockup)).toEqual(['u1:0', 'u2:1'])
      expect(JSON.parse((await store.get(row.id)).unrolledClaim!)).toMatchObject({ 'u2:1': { kind: 'pending' } })
    })

    it('parks the row once one is lost, naming the solo claim, but not while another is still out', async () => {
      const row = await claiming()
      outpoints = [...outpoints, { txid: 'u2', vout: 1, unrolled: true }]
      l1.spent.add('u1:0')

      expect((await service.tick(row.id)).state).toBe('claiming')

      l1.confirmed.add('u2:1')
      const done = await service.tick(row.id)
      expect(done.state).toBe('stuck')
      expect(done.failureReason).toContain('u1:0 spent on L1 by an unrecognized transaction; destination needs review')
      expect(done.failureReason).toContain('unilateralClaim')
    })

    it('advances a recorded claim when the outpoint read fails, then surfaces the error', async () => {
      const row = await claiming()
      expect((await service.tick(row.id)).state).toBe('claiming')
      l1.calls.length = 0
      arkade.findLockupOutpoints = async () => {
        throw new Error('indexer unavailable')
      }

      await expect(service.tick(row.id)).rejects.toThrow('indexer unavailable')
      expect(l1.calls.map((c) => c.lockup)).toEqual(['u1:0'])
    })
  })
})

describe('refundSweep', () => {
  it.each([false, true])(
    'reports a non-owner without refunding or booking external spend (spent %s)',
    async (spent) => {
      service = makeService({ claimCollateral: async () => false })
      const reported = vi.fn()
      service.onTickError = reported
      const { swap } = await quoted()
      await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
      await store.fail(swap.id, 'funded', 'refund required')
      arkade.lockups = spent ? [] : [{ txid: 'f1', vout: 0, value: AMOUNT }]
      arkade.lockupsSpent = spent

      expect(await service.refundSweep()).toEqual([])
      expect((await store.get(swap.id)).refundOutcome).toBeNull()
      expect(arkade.refundCalls).toHaveLength(0)
      expect(reported).toHaveBeenCalledExactlyOnceWith(swap.id, new Error(COLLATERAL_ALREADY_ASSIGNED))
    },
  )

  /** Drive a quoted fixture swap into `refused` with money still at the script. */
  const refusedWithLockup = async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    clock = INVOICE_EXPIRES_AT + 1
    const row = await service.tick(swap.id)
    expect(row.state).toBe('refused')
    return row
  }

  it('sweeps an EXTENDED row immediately — its refund leaf carries no timelock', async () => {
    // A pre-payment refusal provably paid nothing out, and the RFQ family's
    // non-interactive leaf (server + receiver + emulator) has no CLTV to wait
    // for. Deferring it to `refundLocktime` parked the client's sats for days
    // on the one failure that is least ambiguous — while a failure AFTER a
    // payment attempt already refunds at once (`refundAfterTerminalFailure`).
    const outcome = await service.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: key(7) })
    if (!outcome.accepted) throw new Error(`fixture quote refused: ${outcome.reason}`)
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    clock = INVOICE_EXPIRES_AT + 1
    const row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('refused')

    // Nowhere near the deadline — that is the whole point.
    expect(clock).toBeLessThan(row.refundLocktime)
    expect(await service.refundSweep()).toEqual([row.id])
    expect(arkade.refundCalls).toHaveLength(1)
    expect((await store.get(row.id)).refundOutcome).toBe('pushed')
  })

  it('pushes the covenant refund, records the txid, and never pushes twice', async () => {
    // The deadline half of this test is gone with the base three-leaf script.
    // It asserted that a refused row waits for `refundLocktime` — true only of
    // the legacy shape, whose refund leaf carried a CLTV. Every row is now the
    // extended shape, whose non-interactive leaf has no timelock, so the sweep
    // takes it at once; that is pinned by "sweeps an EXTENDED row immediately"
    // above. What still needs pinning is what the push RECORDS, and that it
    // happens exactly once.
    const row = await refusedWithLockup()

    expect(await service.refundSweep()).toEqual([row.id])
    expect(arkade.refundCalls).toHaveLength(1)
    expect((await store.get(row.id)).refundArkTxid).toBe('refund-txid')

    // and never twice
    expect(await service.refundSweep()).toEqual([])
    expect(arkade.refundCalls).toHaveLength(1)
  })

  it('closes the row without a push when someone else already moved the funds', async () => {
    const row = await refusedWithLockup()
    clock = row.refundLocktime + 1
    arkade.lockups = []
    // The spend is readable — that is what makes this an external refund
    // rather than a read that is merely behind.
    arkade.lockupsSpent = true
    expect(await service.refundSweep()).toEqual([])
    expect(arkade.refundCalls).toHaveLength(0)
    const closed = await store.get(row.id)
    // The outcome discriminator records it; the txid column never carries a sentinel.
    expect(closed.refundOutcome).toBe('external')
    expect(closed.refundArkTxid).toBeNull()
  })

  it('leaves the row alone when the lockup reads empty but no spend is provable', async () => {
    const row = await refusedWithLockup()
    clock = row.refundLocktime + 1
    // ONE STALE READ and nothing else wrong: the `spendableOnly` view answers
    // empty while every sat is still at the script, so no spend is provable.
    arkade.lockups = []
    arkade.lockupsSpent = false

    expect(await service.refundSweep()).toEqual([])
    expect(arkade.refundCalls).toHaveLength(0)

    // NOT written off. `findRefundable` filters `refund_outcome IS NULL`, so
    // an `external` here would be a one-way door — the row would never be
    // looked at again, and `rfqStateFromRow` would report the swap `refunded`
    // to a client whose money never moved.
    const after = await store.get(row.id)
    expect(after.refundOutcome).toBeNull()
    expect(after.refundArkTxid).toBeNull()
  })

  it('pushes the refund on the next sweep once the stale read resolves', async () => {
    const row = await refusedWithLockup()
    clock = row.refundLocktime + 1
    const lockups = arkade.lockups
    arkade.lockups = []
    expect(await service.refundSweep()).toEqual([])

    // The view catches up and the money is exactly where it always was. The
    // row must still be ELIGIBLE for this to be reachable at all — which is
    // the half of the defect the store's filter owns.
    arkade.lockups = lockups
    expect(await service.refundSweep()).toEqual([row.id])
    expect(arkade.refundCalls).toHaveLength(1)
    expect((await store.get(row.id)).refundOutcome).toBe('pushed')
  })

  it('keeps retrying when the push fails, rather than marking anything', async () => {
    const row = await refusedWithLockup()
    clock = row.refundLocktime + 1
    arkade.refund = async () => {
      throw new Error('FORFEIT_CLOSURE_LOCKED')
    }
    const errors: string[] = []
    service.onTickError = (id) => errors.push(id)

    expect(await service.refundSweep()).toEqual([])
    expect(errors).toEqual([row.id])
    expect((await store.get(row.id)).refundArkTxid).toBeNull()
  })

  it('ignores swaps that never had a lockup', async () => {
    const { swap } = await quoted()
    clock += 16 * 60 // lockup timeout, nothing funded
    await service.tick(swap.id)
    expect((await store.get(swap.id)).state).toBe('refused')

    clock = (await store.get(swap.id)).refundLocktime + 1
    expect(await service.refundSweep()).toEqual([])
    expect(arkade.refundCalls).toHaveLength(0)
  })

  it('never auto-refunds a stuck swap — it may have been paid', async () => {
    // A stuck swap reached failure THROUGH an exposed state (its invoice may
    // have been paid). Pushing its refund would hand the client the lockup on a
    // swap the provider could still claim — a certain double loss. It goes to a
    // human, never the automatic sweep.
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', { idempotency_key: 'k' })
    await store.transition(swap.id, 'paying', 'paid', { payment_id: 'p' })
    await store.fail(swap.id, 'paid', 'claim blocked by an arkade outage') // -> stuck
    expect((await store.get(swap.id)).state).toBe('stuck')

    clock = (await store.get(swap.id)).refundLocktime + 1
    expect(await service.refundSweep()).toEqual([])
    expect(arkade.refundCalls).toHaveLength(0)
  })
})

describe('tickHot', () => {
  it('drives a swap waiting on its preimage but leaves one waiting on the client', async () => {
    // A: funded and ready to pay, but waiting on client action — the full
    // sweep's job, not the hot loop's.
    const waiting = await quoted()
    // B: already paying, so the provider is exposed until it claims.
    const exposed = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!exposed.accepted) throw new Error(`forged quote refused: ${exposed.reason}`)
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    expect((await service.tick(exposed.swap.id)).state).toBe('paid')

    // The preimage lands between sweeps: the hot loop must not wait for one.
    ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE })
    const driven = await service.tickHot()

    expect(driven.map((r) => r.id)).toEqual([exposed.swap.id])
    expect((await store.get(exposed.swap.id)).state).toBe('claimed')
    // A never moved, despite its lockup being visible and payable.
    expect((await store.get(waiting.swap.id)).state).toBe('quoted')
  })

  it('costs nothing when no swap has money in flight', async () => {
    await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]

    expect(await service.tickHot()).toEqual([])
    expect(ln.payCalls).toHaveLength(0)
    expect(arkade.claimCalls).toHaveLength(0)
  })
})

/**
 * The tracker and the loop it is supposed to slow down, driven TOGETHER.
 *
 * `test/ops/tickErrors.test.ts` proves `TickErrorTracker` escalates in
 * isolation. Nothing proved it escalated once wired to an orchestrator, and it
 * did not: `driveRows` returns rows that were held off and rows whose tick
 * THREW alongside rows that advanced, so the host's clear loop deleted the
 * backoff that had just been recorded. The whole feature was inert, and every
 * test passed.
 */
describe('a swap that fails identically on every hot tick', () => {
  const HOT_TICK_MS = 250
  /** The mainnet observation this exists for: 96 lines in 36 seconds. */
  const RUN_MS = 28_000

  /**
   * A `paid` row whose backend cannot answer — the first mainnet fault
   * verbatim. Nothing about the row changes, so the hot loop re-selects it
   * every 250ms for as long as the outage lasts.
   */
  const wedgedOnBackend = async (): Promise<{ id: string; attempts: () => number }> => {
    const exposed = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!exposed.accepted) throw new Error(`forged quote refused: ${exposed.reason}`)
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    expect((await service.tick(exposed.swap.id)).state).toBe('paid')

    let attempts = 0
    ln.getPayment = async () => {
      attempts += 1
      throw new Error('BackendSdkError: authentication error: network error')
    }
    return { id: exposed.swap.id, attempts: () => attempts }
  }

  it('is asked once per backoff step, not once per tick', async () => {
    const { attempts } = await wedgedOnBackend()

    // The tracker's own clock, in ms. The service clock is in seconds and
    // deliberately frozen: the row must stay `paid` for the whole run.
    let nowMs = 0
    const tracker = new TickErrorTracker(() => nowMs)
    const lines: string[] = []
    service.onTickError = (id, error) => {
      const { line } = tracker.record(id, error)
      if (line !== null) lines.push(line)
    }
    service.onTickSuccess = (id) => tracker.clear(id)
    service.shouldSkipTick = (id) => tracker.shouldSkip(id)

    for (let elapsed = 0; elapsed < RUN_MS; elapsed += HOT_TICK_MS) {
      await service.tickHot()
      nowMs += HOT_TICK_MS
    }

    // 112 tick opportunities. The ladder lets six through — at 0, 500, 1500,
    // 3500, 7500 and 15500ms — because each failure doubles the delay before
    // the next is allowed.
    expect(attempts()).toBe(6)
    // And it says so three times, not ninety-six: reported on the 1st, 2nd and
    // 4th consecutive failure, each line carrying the count since the last.
    expect(lines).toHaveLength(3)
  })

  /**
   * The hold-off is for the SWEEP, which re-asks on a timer. A human who has
   * just fixed the backend and pressed `recheck` is not re-asking on a timer,
   * and must not be told to come back in a minute.
   */
  it('still ticks on demand while the sweep is holding the swap off', async () => {
    const { id, attempts } = await wedgedOnBackend()

    let nowMs = 0
    const tracker = new TickErrorTracker(() => nowMs)
    service.onTickError = (swapId, error) => void tracker.record(swapId, error)
    service.onTickSuccess = (swapId) => tracker.clear(swapId)
    service.shouldSkipTick = (swapId) => tracker.shouldSkip(swapId)

    await service.tickHot()
    expect(attempts()).toBe(1)
    expect(tracker.shouldSkip(id)).toBe(true)

    // The sweep declines, as it should.
    nowMs += HOT_TICK_MS
    await service.tickHot()
    expect(attempts()).toBe(1)

    // The operator does not. This is `actions.ts`'s recheck, the lockup-watcher
    // callback, and a one-shot CLI tick — all of which call `tick` directly.
    await expect(service.tick(id)).rejects.toThrow('authentication error')
    expect(attempts()).toBe(2)
  })
})

describe('tickAll', () => {
  it('drives every non-terminal swap and survives one of them throwing', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    // A second, corrupt swap whose arkade lookups explode.
    await store.insertQuote({
      id: 'broken',
      invoice: 'lnbc...',
      paymentHash: 'e'.repeat(64),
      amountSats: 500,
      invoiceExpiresAt: clock + 3600,
      quotedRefundDeadline: clock + 7200,
      refundLocktime: clock + 7200,
      senderPubkey: key(1),
      receiverPubkey: key(1),
      serverPubkey: key(3),
      claimDelay: 4096,
      refundDelay: 4608,
      refundWithoutReceiverDelay: 5120,
      pkScript: 'not-a-script',
      lockupAddress: 'ark1qbroken',
      nonInteractiveParameters: true,
    })
    const originalFind = arkade.findLockups
    arkade.findLockups = async (pkScript) => {
      if (pkScript === 'not-a-script') throw new Error('indexer choked')
      return originalFind(pkScript)
    }
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })

    const errors: string[] = []
    service.onTickError = (id) => errors.push(id)
    const rows = await service.tickAll()

    expect(rows.find((r) => r.id === swap.id)?.state).toBe('paid')
    // The broken one kept its state and was reported, not silently dropped.
    expect(rows.find((r) => r.id === 'broken')?.state).toBe('quoted')
    expect(errors).toEqual(['broken'])
  })

  it('honors a configured sweepConcurrency instead of the hardcoded default', async () => {
    const localService = new SendSwapService({
      store,
      ln,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 50_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
      sweepConcurrency: 2,
    })
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    // Four independent swaps, all sitting in `paying` — tickAll's next step
    // for every one of them is ln.payInvoice, so the sweep must fan out across
    // all four, capped at sweepConcurrency rather than the module's default of 8.
    for (let i = 0; i < 4; i++) {
      const forged = forgeInvoiceWithPreimage({
        network: 'bc',
        amountSats: AMOUNT,
        timestamp: INVOICE_TIMESTAMP,
        expirySeconds: 6 * 3600,
      })
      const outcome = await localService.quote(forged.invoice, REFUND_ADDRESS, {
        clientRefundPubkey: CLIENT_REFUND_PUBKEY,
      })
      if (!outcome.accepted) throw new Error(`fixture quote refused: ${outcome.reason}`)
      await store.transition(outcome.swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
      await store.transition(outcome.swap.id, 'funded', 'paying', {
        idempotency_key: `swap-${outcome.swap.paymentHash}`,
      })
    }

    let inFlight = 0
    let maxInFlight = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    ln.payInvoice = async (params) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await gate
      inFlight--
      return { id: `pay-${params.idempotencyKey}`, status: 'pending' }
    }

    const sweep = localService.tickAll()
    await vi.waitFor(() => expect(inFlight).toBe(2))
    // Give any excess (incorrect) fan-out a chance to happen before asserting
    // the ceiling held — a bug here would show up as a THIRD call landing.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(inFlight).toBe(2)

    release()
    await sweep

    expect(maxInFlight).toBe(2)
  })
})

/**
 * The self-payment refresh — see
 * docs/superpowers/specs/2026-08-12-self-payment-refresh-design.md.
 *
 * A client who quotes lightning:BTC->arkade:BTC and then arkade:BTC->lightning:BTC
 * against that same bolt11 is refreshing Arkade funds through us. Its hash is
 * live in our own receive store, which the cross-corridor guard above refuses.
 * That refusal stays right for every OTHER corridor; this is the one exception.
 */
describe('coupling a self-payment at quote time', () => {
  /** `Ds`: what a quote taken at `clock` commits to, on the fixture invoice. */
  const sendRefundLocktime = (): number =>
    refundLocktimeFor(cltvOf(180, decodeInvoice(INVOICE).worstRouteHintCltvBlocks), 4096, clock)

  /** Hashes the coupled store was asked about — proof the path ran at all. */
  let consulted: string[]
  beforeEach(() => {
    consulted = []
  })

  const withCoupledReceive = (row: CoupledReceiveRow | null): SendSwapService =>
    new SendSwapService({
      store,
      ln,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
      coupling: {
        receiveStore: {
          findLiveByPaymentHash: async (hash) => {
            consulted.push(hash)
            return hash === PAYMENT_HASH ? row : null
          },
          findByPaymentHash: async (hash) => (hash === PAYMENT_HASH ? row : null),
        },
        findLockupOutpoints: async () => arkade.receiveOutpoints,
        findClaimPreimage: async () => arkade.receivePreimage,
      },
    })

  /** A receive row whose `Dr` sits exactly one claim window below our `Ds`. */
  const safeRow = (over: Partial<CoupledReceiveRow> = {}): CoupledReceiveRow => ({
    state: 'quoted',
    // The bolt11 THIS row minted, and the one every quote below is made
    // against: a coupling is our own invoice handed back, so a fake carrying
    // any other string would be modelling a request the gate now refuses.
    invoice: INVOICE,
    refundLocktime: sendRefundLocktime() - MIN_CLAIM_WINDOW,
    pkScript: hex.encode(Uint8Array.from([0x51, 0x20, ...keyBytes(7)])),
    htlcExpiresAt: null,
    fundStartedAt: null,
    ...over,
  })

  it('couples a live, still-quoted receive row on the same hash', async () => {
    // The request that returned quote_conflict before this existed.
    const outcome = await withCoupledReceive(safeRow()).quote(INVOICE, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    expect(outcome.accepted).toBe(true)
    // Asserted because acceptance ALONE is what an unwired dep produces: with
    // no peer store set this quote is accepted whether or not the coupling
    // path exists. Consulting the store is the part only the feature does.
    expect(consulted).toContain(PAYMENT_HASH)
  })

  it('accepts the exact 420-block invoice it minted and moves the solo refund behind both legs', async () => {
    const invoice = forgeInvoice({
      network: 'bc',
      amountSats: AMOUNT,
      paymentHash: hex.decode(PAYMENT_HASH),
      timestamp: INVOICE_TIMESTAMP,
      expirySeconds: 43_200,
      minFinalCltvBlocks: 420,
    })
    const receiveRefundLocktime = clock + 2 * 3600
    const outcome = await withCoupledReceive(safeRow({ invoice, refundLocktime: receiveRefundLocktime })).quote(
      invoice,
      REFUND_ADDRESS,
      { clientRefundPubkey: CLIENT_REFUND_PUBKEY },
    )

    expect(outcome.accepted).toBe(true)
    if (!outcome.accepted) return
    expect(outcome.swap.refundLocktime).toBe(receiveRefundLocktime + MIN_CLAIM_WINDOW)
    expect(rawDelaySeconds(outcome.swap.refundWithoutReceiverDelay)).toBeGreaterThanOrEqual(
      outcome.swap.refundLocktime - outcome.swap.createdAt,
    )
    expect(ln.feeEstimateCalls).toHaveLength(0)
    expect(ln.balanceCalls).toBe(0)
  })

  it('does not price or reserve Lightning float for a coupled quote', async () => {
    ln.balance = { availableSats: 0, incomingSats: 0 }
    ln.feeEstimate = { feeSats: 278 }

    const outcome = await withCoupledReceive(safeRow()).quote(INVOICE, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })

    expect(outcome.accepted).toBe(true)
    expect(ln.feeEstimateCalls).toHaveLength(0)
    expect(ln.balanceCalls).toBe(0)
  })

  it('does not count a coupled row against a later Lightning payout', async () => {
    const svc = withCoupledReceive(safeRow())
    const coupled = await svc.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!coupled.accepted) throw new Error(`coupled quote refused: ${coupled.reason}`)
    ln.balance = { availableSats: AMOUNT + maxRoutingFeeSats(AMOUNT), incomingSats: 0 }

    const ordinary = await svc.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })

    expect(ordinary.accepted).toBe(true)
  })

  it('still refuses once the receive row has armed', async () => {
    // An armed row took a REAL htlc from somewhere: a genuine conflict, not a
    // self-payment. Coupling must never override it.
    const outcome = await withCoupledReceive(safeRow({ state: 'armed' })).quote(INVOICE, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    expect(outcome).toEqual({ accepted: false, reason: 'duplicate_swap' })
  })

  it('refuses a coupling against a bolt11 we did not mint', async () => {
    // The hash is NOT proof of a coupling. On the receive corridor `H` is
    // client-chosen, so the client knows `P` from the start and can mint an
    // invoice on that hash for any amount they like. Cheaper than the receive
    // quote is the whole exploit: we fund their payout in full and the only
    // thing left to collect is a lockup sized to this invoice instead.
    //
    // Same hash, same final CLTV — so the deadline gate is satisfied and the
    // ONLY thing left to refuse on is that this is not our bolt11.
    const cheap = forgeInvoice({
      network: 'bc',
      amountSats: 600,
      paymentHash: hex.decode(PAYMENT_HASH),
      timestamp: INVOICE_TIMESTAMP,
      expirySeconds: 43_200,
      minFinalCltvBlocks: 180,
    })
    const outcome = await withCoupledReceive(safeRow()).quote(cheap, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    // Its own reason, so a log says WHICH coupling gate refused. What the
    // client is told is unchanged: `toRfqReason` folds this and
    // `duplicate_swap` alike to `quote_conflict` — asserted in
    // `test/wire/rfqRefusalReason.test.ts` so the two cannot drift apart.
    expect(outcome).toEqual({ accepted: false, reason: 'coupled_invoice_mismatch' })
  })

  it('extends a coupling whose initial deadline does not clear the claim window', async () => {
    const row = safeRow({ refundLocktime: sendRefundLocktime() - MIN_CLAIM_WINDOW + 1 })
    const outcome = await withCoupledReceive(row).quote(INVOICE, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    expect(outcome.accepted).toBe(true)
    if (!outcome.accepted) return
    expect(outcome.swap.refundLocktime).toBe(row.refundLocktime + MIN_CLAIM_WINDOW)
  })

  it('still refuses a hash live in an opaque peer store', async () => {
    // The guard's original job, untouched: `peerStores` cannot say WHICH
    // corridor answered, so every hit it reports stays a refusal.
    const svc = new SendSwapService({
      store,
      ln,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
      coupling: {
        receiveStore: { findLiveByPaymentHash: async () => null, findByPaymentHash: async () => null },
        findLockupOutpoints: async () => arkade.receiveOutpoints,
        findClaimPreimage: async () => arkade.receivePreimage,
      },
      peerStores: [{ findLiveByPaymentHash: async () => ({ id: 'onchain-row' }) }],
    })
    expect(await svc.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })).toEqual({
      accepted: false,
      reason: 'duplicate_swap',
    })
  })
})

/**
 * The collect half of a coupled self-payment.
 *
 * No Lightning payment happens on this flow, so the backend never hands us a
 * preimage. `P` becomes visible only when the client claims the payout we made
 * on the RECEIVE leg — and we read it back off that Arkade claim witness.
 */
describe('claiming a coupled self-payment', () => {
  const FORGED_DECODED = decodeInvoice(FORGED.invoice)
  const FORGED_HASH = FORGED_DECODED.paymentHash
  const RECEIVE_PKSCRIPT = hex.encode(Uint8Array.from([0x51, 0x20, ...keyBytes(7)]))

  /** The coupled receive row, mutated across a test as its own leg advances. */
  let receiveRow: CoupledReceiveRow
  beforeEach(() => {
    receiveRow = {
      state: 'quoted',
      // The bolt11 this row minted — the forged one, because that is what the
      // quotes below are made against and a coupling is only ever our own
      // invoice handed back.
      invoice: FORGED.invoice,
      // Exactly one claim window below what THIS invoice's quote commits to, so
      // the coupling is accepted. Derived from the forged invoice's own final
      // CLTV rather than the fixture's — the two differ.
      refundLocktime: refundLocktimeFor(cltvOf(FORGED_DECODED.minFinalCltvBlocks), 4096, clock) - MIN_CLAIM_WINDOW,
      pkScript: RECEIVE_PKSCRIPT,
      htlcExpiresAt: null,
      fundStartedAt: null,
    }
  })

  const coupledService = (backendName?: string): SendSwapService =>
    new SendSwapService({
      store,
      ln,
      backendName,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
      coupling: {
        receiveStore: {
          findLiveByPaymentHash: async () => (receiveRow.state === 'refused' ? null : receiveRow),
          findByPaymentHash: async () => receiveRow,
        },
        findLockupOutpoints: async () => arkade.receiveOutpoints,
        findClaimPreimage: async () => arkade.receivePreimage,
      },
    })

  /** Quote the forged invoice coupled, then fund its lockup. */
  const fundedCoupledSwap = async (svc: SendSwapService): Promise<string> => {
    const outcome = await svc.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`coupled quote refused: ${outcome.reason}`)
    // The client's lockup lands; their receive leg has been paid out by now.
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    receiveRow = { ...receiveRow, state: 'funded' }
    return outcome.swap.id
  }

  it('refunds the client when its coupled payout was refused before any funding attempt', async () => {
    const svc = coupledService()
    const id = await fundedCoupledSwap(svc)
    receiveRow = { ...receiveRow, state: 'refused' }
    ln.ownInvoiceState = { status: 'cancelled', expiresAt: null, amountSats: AMOUNT }

    const row = await svc.tick(id)

    expect(row.state).toBe('refused')
    expect(row.refundOutcome).toBe('pushed')
    expect(arkade.refundCalls).toHaveLength(1)
    expect(ln.payCalls).toHaveLength(0)
  })

  it('uses a DB-proven invoice probe when the backend cannot identify arbitrary own invoices', async () => {
    const svc = coupledService('probe-backend')
    const id = await fundedCoupledSwap(svc)
    receiveRow = {
      ...receiveRow,
      state: 'refused',
      invoiceWalletFingerprint: 'probe-wallet',
      invoiceBackendName: 'probe-backend',
    }
    Object.defineProperty(ln, 'getOwnInvoiceState', { value: undefined })
    Object.defineProperty(ln, 'walletFingerprint', { value: async () => 'probe-wallet' })
    const probe = vi.fn(async () => ({ status: 'pending' as const, expiresAt: null }))
    Object.defineProperty(ln, 'getKnownInvoiceState', { value: probe })

    const row = await svc.tick(id)

    expect(probe).toHaveBeenCalledWith(FORGED_HASH)
    expect(row.state).toBe('refused')
    expect(row.refundOutcome).toBe('pushed')
  })

  it('withholds the coupled refund when the DB-proven invoice probe sees a live HTLC', async () => {
    const svc = coupledService('probe-backend')
    const id = await fundedCoupledSwap(svc)
    receiveRow = {
      ...receiveRow,
      state: 'refused',
      invoiceWalletFingerprint: 'probe-wallet',
      invoiceBackendName: 'probe-backend',
    }
    Object.defineProperty(ln, 'getOwnInvoiceState', { value: undefined })
    Object.defineProperty(ln, 'walletFingerprint', { value: async () => 'probe-wallet' })
    Object.defineProperty(ln, 'getKnownInvoiceState', {
      value: async () => ({ status: 'armed', expiresAt: clock + 3600 }),
    })

    const row = await svc.tick(id)

    expect(row.state).toBe('funded')
    expect(arkade.refundCalls).toHaveLength(0)
  })

  it('withholds the known-invoice refund after the Lightning wallet changes', async () => {
    const svc = coupledService('probe-backend')
    const id = await fundedCoupledSwap(svc)
    receiveRow = {
      ...receiveRow,
      state: 'refused',
      invoiceWalletFingerprint: 'old-wallet',
      invoiceBackendName: 'probe-backend',
    }
    Object.defineProperty(ln, 'getOwnInvoiceState', { value: undefined })
    Object.defineProperty(ln, 'walletFingerprint', { value: async () => 'new-wallet' })
    const probe = vi.fn()
    Object.defineProperty(ln, 'getKnownInvoiceState', { value: probe })

    const row = await svc.tick(id)

    expect(row.state).toBe('funded')
    expect(arkade.refundCalls).toHaveLength(0)
    expect(probe).not.toHaveBeenCalled()
  })

  it('withholds the known-invoice refund after switching Lightning backends', async () => {
    const svc = coupledService('probe-backend')
    const id = await fundedCoupledSwap(svc)
    receiveRow = {
      ...receiveRow,
      state: 'refused',
      invoiceWalletFingerprint: 'probe-wallet',
      invoiceBackendName: 'other-backend',
    }
    Object.defineProperty(ln, 'getOwnInvoiceState', { value: undefined })
    Object.defineProperty(ln, 'walletFingerprint', { value: async () => 'probe-wallet' })
    const probe = vi.fn()
    Object.defineProperty(ln, 'getKnownInvoiceState', { value: probe })

    const row = await svc.tick(id)

    expect(row.state).toBe('funded')
    expect(arkade.refundCalls).toHaveLength(0)
    expect(probe).not.toHaveBeenCalled()
  })

  it('retries a coupled refund on the ordinary sweep when the first push fails', async () => {
    const svc = coupledService()
    const id = await fundedCoupledSwap(svc)
    receiveRow = { ...receiveRow, state: 'refused' }
    ln.ownInvoiceState = { status: 'cancelled', expiresAt: null, amountSats: AMOUNT }
    arkade.refund = async () => {
      throw new Error('emulator unavailable')
    }

    const row = await svc.tick(id)
    expect(row.state).toBe('refused')
    expect(row.refundOutcome).toBeNull()

    arkade.refund = async () => 'retried-refund'
    expect(await svc.refundSweep()).toEqual([id])
    expect((await store.get(id)).refundArkTxid).toBe('retried-refund')
  })

  it('withholds the coupled refund after an ambiguous payout attempt', async () => {
    const svc = coupledService()
    const id = await fundedCoupledSwap(svc)
    receiveRow = { ...receiveRow, state: 'refused', fundStartedAt: clock }
    ln.ownInvoiceState = { status: 'cancelled', expiresAt: null, amountSats: AMOUNT }

    const row = await svc.tick(id)

    expect(row.state).toBe('funded')
    expect(arkade.refundCalls).toHaveLength(0)
    expect(ln.payCalls).toHaveLength(0)
  })

  it('withholds the coupled refund while its own invoice has an armed htlc', async () => {
    const svc = coupledService()
    const id = await fundedCoupledSwap(svc)
    receiveRow = { ...receiveRow, state: 'refused' }
    ln.ownInvoiceState = { status: 'armed', expiresAt: clock + 3600, amountSats: AMOUNT }

    const row = await svc.tick(id)

    expect(row.state).toBe('funded')
    expect(arkade.refundCalls).toHaveLength(0)
    expect(ln.payCalls).toHaveLength(0)
  })

  it('reports when the backend cannot prove its own invoice safe to refund', async () => {
    const svc = coupledService()
    const id = await fundedCoupledSwap(svc)
    receiveRow = { ...receiveRow, state: 'refused' }
    Object.defineProperty(ln, 'getOwnInvoiceState', { value: undefined })
    const errors: string[] = []
    svc.onTickError = (_id, error) => errors.push(String(error))

    const row = await svc.tick(id)

    expect(row.state).toBe('funded')
    expect(arkade.refundCalls).toHaveLength(0)
    expect(errors).toEqual([expect.stringContaining('cannot probe its own invoice')])
  })

  it('claims the send lockup with the preimage revealed on our payout', async () => {
    const svc = coupledService()
    const id = await fundedCoupledSwap(svc)
    arkade.receiveOutpoints = [{ txid: 'r1', vout: 0 }]
    arkade.receivePreimage = FORGED.preimage

    const row = await svc.tick(id)

    expect(row.state).toBe('claimed')
    expect(row.preimage).toBe(FORGED_PREIMAGE)
    expect(arkade.claimCalls).toHaveLength(1)
    // The whole point of the flow: no payment was made, or could be.
    expect(ln.payCalls).toHaveLength(0)
    expect(FORGED_HASH).toBe(row.paymentHash)
  })

  it('waits in funded while nothing has claimed our payout yet', async () => {
    const svc = coupledService()
    const id = await fundedCoupledSwap(svc)
    arkade.receiveOutpoints = [{ txid: 'r1', vout: 0 }]
    // Routine on every tick before the client acts — not an error.
    arkade.receivePreimage = null

    const row = await svc.tick(id)

    expect(row.state).toBe('funded')
    expect(arkade.claimCalls).toHaveLength(0)
    expect(ln.payCalls).toHaveLength(0)
  })

  it('never claims with a preimage that does not open the script', async () => {
    // Unreachable through the real adapter — `findClaimPreimage` verifies and
    // returns null instead — so this is defence against a swapped one.
    const svc = coupledService()
    const id = await fundedCoupledSwap(svc)
    arkade.receiveOutpoints = [{ txid: 'r1', vout: 0 }]
    arkade.receivePreimage = new Uint8Array(32).fill(7)

    const row = await svc.tick(id)

    expect(row.state).not.toBe('claiming')
    expect(row.state).not.toBe('claimed')
    expect(arkade.claimCalls).toHaveLength(0)
  })

  it('does not collect when the receive took a real lightning payment', async () => {
    const svc = coupledService()
    const id = await fundedCoupledSwap(svc)
    receiveRow = { ...receiveRow, htlcExpiresAt: clock + 3600 }
    arkade.receiveOutpoints = [{ txid: 'r1', vout: 0 }]
    arkade.receivePreimage = FORGED.preimage

    const row = await svc.tick(id)

    expect(row.state).toBe('refused')
    expect(arkade.claimCalls).toHaveLength(0)
    expect(ln.payCalls).toHaveLength(0)
  })
})

/**
 * The failure mode where the backend's commitment outlives the id that names it.
 *
 * A rail's pay call can commit our funds against the payment hash BEFORE the
 * call that mints the request id — observed in production — with that first
 * step keyed on the hash rather than on our idempotency key, so it is not
 * replayable. A failure in between leaves sats committed with nothing on disk
 * naming them, and re-submitting can only ever hit ALREADY_EXISTS.
 */
describe('a payment whose commitment outlived its id', () => {
  /** Drive a swap to `paying` with no payment id, the way a throwing payInvoice leaves it. */
  const wedgedInPaying = async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payThrows = new Error('ALREADY_EXISTS: preimage request already exists for paymentHash')
    await expect(service.tick(outcome.swap.id)).rejects.toThrow(/ALREADY_EXISTS/)
    const row = await store.get(outcome.swap.id)
    expect(row.state).toBe('paying')
    expect(row.paymentId).toBeNull()
    return row
  }

  it('claims on the preimage the backend already holds instead of re-submitting', async () => {
    const wedged = await wedgedInPaying()
    ln.sendHtlc = { status: 'settled', preimage: FORGED_PREIMAGE }
    const submitted = ln.payCalls.length

    const row = await service.tick(wedged.id)

    expect(row.state).toBe('claimed')
    expect(row.preimage).toBe(FORGED_PREIMAGE)
    expect(arkade.claimCalls).toHaveLength(1)
    // The whole point: no second submit. That call cannot succeed, and making
    // it is what kept this row spinning.
    expect(ln.payCalls).toHaveLength(submitted)
  })

  it.each([
    ['settled', { status: 'settled', preimage: FORGED_PREIMAGE }],
    ['returned', { status: 'returned' }],
  ] as const)('acts on a %s commitment only as far as an unreadable node allows', async (_, htlc) => {
    Object.defineProperty(ln, 'walletFingerprint', { value: async () => 'wallet-a', configurable: true })
    const wedged = await wedgedInPaying()
    Object.defineProperty(ln, 'walletFingerprint', {
      value: async () => {
        throw new Error('node unreachable')
      },
    })
    ln.sendHtlc = htlc

    if (htlc.status === 'settled') expect((await service.tick(wedged.id)).state).toBe('claimed')
    else await expect(service.tick(wedged.id)).rejects.toThrow(/cannot read which Lightning node/)
    expect(arkade.refundCalls).toHaveLength(0)
  })

  it('refunds when the backend says the commitment was returned', async () => {
    const wedged = await wedgedInPaying()
    ln.sendHtlc = { status: 'returned' }

    const row = await service.tick(wedged.id)

    // Returned means the leaves came back: the sats provably did not leave, so
    // the client gets their lockup back now rather than waiting out the deadline.
    expect(row.state).toBe('stuck')
    expect(row.refundOutcome).toBe('pushed')
    expect(arkade.refundCalls).toHaveLength(1)
  })

  it('parks a settled commitment that carries NO preimage, and refunds nothing', async () => {
    const wedged = await wedgedInPaying()
    // Settled means the sats left. Without a preimage there is nothing to claim
    // with, so this is the one branch where the row must go to a human — and
    // above all must NOT refund, because the client was already paid.
    ln.sendHtlc = { status: 'settled' }
    const submitted = ln.payCalls.length

    const row = await service.tick(wedged.id)

    expect(row.state).toBe('stuck')
    expect(row.failureReason).toMatch(/no preimage/i)
    expect(arkade.refundCalls).toHaveLength(0)
    expect(arkade.claimCalls).toHaveLength(0)
    expect(ln.payCalls).toHaveLength(submitted)
  })

  it('waits, without re-submitting, while the commitment is still undecided', async () => {
    const wedged = await wedgedInPaying()
    ln.sendHtlc = { status: 'committed' }
    const submitted = ln.payCalls.length

    const row = await service.tick(wedged.id)

    // Undecided: the sats are committed and the Lightning backend may still
    // reveal the preimage. Nothing
    // may be pushed on that, but re-submitting is still pointless.
    expect(row.state).toBe('paying')
    expect(arkade.refundCalls).toHaveLength(0)
    expect(arkade.claimCalls).toHaveLength(0)
    expect(ln.payCalls).toHaveLength(submitted)
  })

  it('still re-submits when the backend never heard of the hash', async () => {
    const wedged = await wedgedInPaying()
    clock += NO_RECORD_GRACE_SECONDS
    // Null is "nothing was committed" â€” the crash-before-the-call case, where
    // re-submitting is exactly right and is the only way to learn the id.
    ln.sendHtlc = null
    ln.payThrows = null
    ln.payResult = { id: 'pay-2', status: 'pending' }
    ln.payments.set('pay-2', { id: 'pay-2', status: 'pending' })

    const row = await service.tick(wedged.id)

    expect(row.state).toBe('paid')
    expect(row.paymentId).toBe('pay-2')
  })

  it('claims a recovered preimage on a later tick when the claim write died first', async () => {
    const wedged = await wedgedInPaying()
    ln.sendHtlc = { status: 'settled', preimage: FORGED_PREIMAGE }
    const write = store.transition.bind(store)
    let failed = false
    const spy = vi.spyOn(store, 'transition').mockImplementation(async (id, from, to, fields) => {
      if (to === 'claiming' && !failed) {
        failed = true
        throw new Error('store write failed')
      }
      return write(id, from, to, fields)
    })

    await expect(service.tick(wedged.id)).rejects.toThrow('store write failed')
    const stranded = await store.get(wedged.id)
    expect(stranded.state).toBe('paid')
    expect(stranded.paymentId).toBeNull()
    expect(stranded.preimage).toBe(FORGED_PREIMAGE)

    spy.mockRestore()
    const row = await service.tick(wedged.id)

    expect(row.state).toBe('claimed')
    expect(arkade.claimCalls).toHaveLength(1)
    expect(arkade.refundCalls).toHaveLength(0)
  })
})

describe('a no_record lookup after an ambiguous submission', () => {
  const ambiguouslySubmitted = async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: swap.amountSats }]
    ln.payResult = { id: 'pay-1', status: 'pending' }
    ln.payments.set('pay-1', { id: 'pay-1', status: 'failed', evidence: 'no_record' })
    return swap
  }

  it('withholds the refund inside the grace, and pushes it once the grace has passed', async () => {
    const swap = await ambiguouslySubmitted()

    const held = await service.tick(swap.id)

    expect(held.state).toBe('paid')
    expect(held.paymentEvidence).toBe('no_record')
    expect(arkade.refundCalls).toHaveLength(0)

    clock += NO_RECORD_GRACE_SECONDS

    const row = await service.tick(swap.id)

    expect(row.state).toBe('refused')
    expect(row.refundOutcome).toBe('pushed')
    expect(arkade.refundCalls).toHaveLength(1)
  })

  it('measures the grace from the LAST submission, not the first', async () => {
    const { swap } = await quoted()
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: swap.amountSats })
    await store.transition(swap.id, 'funded', 'paying', {
      idempotency_key: `swap-${swap.paymentHash}`,
      pay_attempted_at: clock - 10 * NO_RECORD_GRACE_SECONDS,
    })
    arkade.lockups = [{ txid: 'f1', vout: 0, value: swap.amountSats }]
    ln.payResult = { id: 'pay-1', status: 'pending' }
    ln.payments.set('pay-1', { id: 'pay-1', status: 'failed', evidence: 'no_record' })

    const row = await service.tick(swap.id)

    expect(ln.payCalls).toHaveLength(1)
    expect(row.state).toBe('paid')
    expect(arkade.refundCalls).toHaveLength(0)
  })

  it('still refunds a terminal failure at once', async () => {
    const { swap } = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: swap.amountSats }]
    ln.payResult = { id: 'pay-1', status: 'pending' }
    ln.payments.set('pay-1', { id: 'pay-1', status: 'failed', evidence: 'terminal' })

    const row = await service.tick(swap.id)

    expect(row.state).toBe('refused')
    expect(arkade.refundCalls).toHaveLength(1)
  })
})

describe('a payment refused before submission', () => {
  it('terminally refuses and refunds immediately after durably stopping retries', async () => {
    const outcome = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payThrows = new PaymentNotStarted('lightning fee 26 sat exceeds this swap budget')
    let stateAtRefund: string | undefined
    arkade.refund = async (row, outputs) => {
      stateAtRefund = (await store.get(row.id)).state
      arkade.refundCalls.push({ rowId: row.id, outputs })
      return 'refund-txid'
    }

    const row = await service.tick(outcome.swap.id)

    expect(row.state).toBe('refused')
    expect(row.refundOutcome).toBe('pushed')
    expect(row.paymentId).toBeNull()
    expect(stateAtRefund).toBe('refused')
    expect(arkade.refundCalls).toHaveLength(1)
  })

  it('does not refund a recovered paying row when no hash probe proves the earlier attempt absent', async () => {
    const outcome = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payThrows = new Error('transport failed after an unknown submission point')
    await expect(service.tick(outcome.swap.id)).rejects.toThrow(/unknown submission point/)

    Object.defineProperty(ln, 'getSendHtlcState', { value: undefined })
    ln.payThrows = new PaymentNotStarted('this invocation stopped before submission')
    await expect(service.tick(outcome.swap.id)).rejects.toThrow(PaymentNotStarted)

    expect((await store.get(outcome.swap.id)).state).toBe('paying')
    expect(arkade.refundCalls).toHaveLength(0)
  })

  it('records a refusal and refunds when submission was disproven without a payee-side probe', async () => {
    const outcome = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    Object.defineProperty(ln, 'getOwnInvoiceState', { value: undefined })
    ln.payThrows = new PaymentNotStarted('wallet balance is insufficient before submission')

    const row = await service.tick(outcome.swap.id)

    expect(row.state).toBe('refused')
    expect(row.refundOutcome).toBe('pushed')
    expect(row.paymentId).toBeNull()
    expect(arkade.refundCalls).toHaveLength(1)
  })

  it('blocks a same-hash requote until a failed immediate refund is proven spent', async () => {
    const outcome = await quoted()
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    arkade.refund = async () => {
      throw new Error('refund transport unavailable')
    }
    ln.payThrows = new PaymentNotStarted('fee moved above the persisted budget')
    await service.tick(outcome.swap.id)

    const retry = await service.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })

    expect(retry).toMatchObject({ accepted: false, reason: 'duplicate_swap' })
  })

  it.each([undefined, RFQ_UNIFIED_HTLC_V1])(
    'pays a same-clock %s retry after refunding the earlier quote',
    async (version) => {
      const collateral = betterSqliteDriver(':memory:')
      try {
        const reserve = await openSendCollateral(collateral, async () => [])
        service = new SendSwapService({
          store,
          ln,
          arkade,
          limits: { minSats: 500, maxSats: 10_000 },
          invoicePrefix: 'bc',
          maxExposedSats: 5_000,
          totalCommitted: () => store.committedSats(),
          admission: new AdmissionControl(),
          claimCollateral: (row) => reserve(row.pkScript, row.id),
          now: () => clock,
        })

        ln.feeEstimate = { feeSats: 42 }
        const first = (await quoted(version)).swap
        expect(first.amountSats).toBe(AMOUNT + 42)
        arkade.lockups = [{ txid: 'f1', vout: 0, value: first.amountSats }]
        ln.payThrows = new PaymentNotStarted('route unavailable before submission')
        expect(await service.tick(first.id)).toMatchObject({ state: 'refused', refundOutcome: 'pushed' })

        const retry = (await quoted(version)).swap
        expect(retry).toMatchObject({ contractVersion: version ?? null, amountSats: first.amountSats })
        expect(retry.pkScript).not.toBe(first.pkScript)
        expect(hex.encode(covenantScriptFromRow(retry).pkScript)).toBe(retry.pkScript)
        expect(retry.refundLocktime).toBe(first.refundLocktime + 1)
        expect(retry.quotedRefundDeadline).toBe(retry.refundLocktime)

        arkade.lockups = [{ txid: 'f2', vout: 0, value: retry.amountSats }]
        ln.payThrows = null
        ln.payments.set('pay-1', ln.payResult)
        expect((await service.tick(retry.id)).state).toBe('paid')
        expect(ln.payCalls).toHaveLength(2)
        expect(arkade.refundCalls.map((call) => call.rowId)).toEqual([first.id])
      } finally {
        await collateral.close()
      }
    },
  )
})

/**
 * The contradiction that identified the orphaned registration, and that nothing
 * acted on for six days.
 *
 * The probe says the backend holds NOTHING for this hash. The pay call says it
 * refuses BECAUSE something already exists for this hash. Both cannot be true
 * of a healthy backend: together they mean a registration with no commitment
 * behind it, which permanently blocks the hash and which no retry can clear.
 *
 * It parks the row. It does NOT refund: on the real incident `queryHTLC`
 * answered null from every role while a request demonstrably existed, so the
 * probe's null is not proof that nothing moved — only transfer arithmetic was.
 * Moving money on this evidence is the mistake, so a human is handed the row.
 */
describe('a hash the backend blocks but holds nothing for', () => {
  const blocked = () => new PaymentHashRegistered('preimage request already exists for paymentHash 2ffe1de3')

  /** Funded, wedged on the contradiction, with the clock at the pay attempt. */
  const wedged = async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`forged quote refused: ${outcome.reason}`)
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.sendHtlc = null // the probe: nothing committed
    ln.payThrows = blocked() // the pay call: the hash is taken
    await expect(service.tick(outcome.swap.id)).rejects.toThrow(PaymentHashRegistered)
    return outcome.swap.id
  }

  it('keeps retrying while the contradiction could still be transient', async () => {
    const id = await wedged()
    clock += ORPHANED_REGISTRATION_SECONDS - 1

    await expect(service.tick(id)).rejects.toThrow(PaymentHashRegistered)

    // Still live: a backend that has not caught up yet must not be called dead.
    expect((await store.get(id)).state).toBe('paying')
  })

  it('parks the row once the contradiction has outlasted any transient', async () => {
    const id = await wedged()
    clock += ORPHANED_REGISTRATION_SECONDS

    const row = await service.tick(id)

    expect(row.state).toBe('stuck')
    expect(row.failureReason).toMatch(/orphan/i)
  })

  it('does NOT refund on the probe’s word alone', async () => {
    const id = await wedged()
    clock += ORPHANED_REGISTRATION_SECONDS
    await service.tick(id)

    // The evidence that settles refund-versus-claim is transfer arithmetic, not
    // this probe — which answered null on mainnet while a request existed.
    expect(arkade.refundCalls).toHaveLength(0)
    expect(arkade.claimCalls).toHaveLength(0)
  })

  it('stops calling the backend once parked', async () => {
    const id = await wedged()
    clock += ORPHANED_REGISTRATION_SECONDS
    await service.tick(id)
    const spent = ln.payCalls.length

    clock += 86_400
    await service.tickAll()

    // `stuck` is terminal and outside the sweep: the six-day storm ends here.
    expect(ln.payCalls).toHaveLength(spent)
  })

  it('leaves a row alone when the backend DOES hold a commitment', async () => {
    const id = await wedged()
    // No contradiction any more — the probe found it, so the recovery path owns
    // this row and the bound must not pre-empt it.
    ln.sendHtlc = { status: 'committed' }
    clock += ORPHANED_REGISTRATION_SECONDS

    const row = await service.tick(id)

    expect(row.state).toBe('paying')
    expect(row.failureReason).toBeNull()
  })

  it('does NOT park a backend that cannot be asked, even on the same error', async () => {
    // Guard 1, pinned. A backend with no `getSendHtlcState` has contradicted
    // nothing — its silence is not "holds nothing" — so the bound must not fire
    // there however long the error persists. That is what keeps every rail
    // without the probe, `lnd` and `fake` included, untouched by a rule written
    // for the one rail that has it.
    const withoutProbe = {
      routeCltvBudgetBlocks: ln.routeCltvBudgetBlocks,
      enforcesRouteCltv: ln.enforcesRouteCltv,
      getBalance: () => ln.getBalance(),
      payInvoice: (p: PayInvoiceParams) => ln.payInvoice(p),
      getPayment: (id: string) => ln.getPayment(id),
      getOwnInvoiceState: (h: string) => ln.getOwnInvoiceState(h),
    }
    const svc = new SendSwapService({
      store,
      ln: withoutProbe,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
    })
    const outcome = await svc.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error('refused')
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payThrows = blocked()
    await expect(svc.tick(outcome.swap.id)).rejects.toThrow(PaymentHashRegistered)

    clock += ORPHANED_REGISTRATION_SECONDS * 5
    await expect(svc.tick(outcome.swap.id)).rejects.toThrow(PaymentHashRegistered)

    expect((await store.get(outcome.swap.id)).state).toBe('paying')
  })

  it('does not park on an ordinary error, however long it persists', async () => {
    const outcome = await service.quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error('refused')
    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payThrows = new Error('service provider error: network error')
    await expect(service.tick(outcome.swap.id)).rejects.toThrow(/network/)

    clock += ORPHANED_REGISTRATION_SECONDS * 10
    await expect(service.tick(outcome.swap.id)).rejects.toThrow(/network/)

    // An unreachable backend is not a blocked hash. Only the specific
    // contradiction parks a row.
    expect((await store.get(outcome.swap.id)).state).toBe('paying')
  })
})

/**
 * The route-hint scid denylist, driven end to end on the rail it exists for.
 *
 * A Wallet of Satoshi invoice carries hints of `[40]` and `[40000]`. Hints are
 * alternatives, so every real payer settles it on the 40 — but on a rail that
 * cannot cap the route it picks the solver is bound by the worst and refuses
 * the invoice. Where the operator has CONFIRMED that the 40000 hint's channel
 * cannot route (never inferred from the scid — see docs/runbook.md), listing it
 * stops a refund deadline being priced against a route nobody can take.
 *
 * Three things are pinned here that no unit test can be: the invoice is quoted
 * rather than refused, the deadline is sized off the route a payer can actually
 * take, and — the reason the denylist is threaded into every decode of the
 * row's string rather than only the quote — the row still pays when the pay-time
 * gates re-decode it.
 */
describe('a denylisted route hint', () => {
  const DENIED = 'aaaaaaaaaaaaaaaa'
  const KEPT = '0102030405060708'

  /** The WoS shape: an ordinary hint and an unroutable alternative. */
  const wosInvoice = () =>
    forgeInvoiceWithPreimage({
      network: 'bc',
      amountSats: AMOUNT,
      timestamp: INVOICE_TIMESTAMP,
      expirySeconds: 6 * 3600,
      minFinalCltvBlocks: 60,
      routeHints: [[{ cltv: 40, scid: KEPT }], [{ cltv: 40_000, scid: DENIED }]],
    })

  /** A service on a rail that caps nothing, where the worst hint binds. */
  const uncapped = (denylist?: ReadonlySet<string>) => {
    ln.enforcesRouteCltv = false
    ln.routeCltvBudgetBlocks = UNENFORCED_ROUTE_CLTV_BUDGET_BLOCKS
    return new SendSwapService({
      store,
      ln,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      sendHintScidDenylist: denylist,
      now: () => clock,
    })
  }

  it('refuses the invoice with no denylist set, which is the status quo', async () => {
    // Non-vacuous: everything below turns on this refusal, and it must stay the
    // answer for a deployment that has not listed the scid — which is every
    // deployment until an operator has authoritative grounds to list one.
    const outcome = await uncapped().quote(wosInvoice().invoice, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    expect(outcome).toMatchObject({ accepted: false, reason: 'cltv_too_large' })
  })

  it('quotes it once the hint is denylisted, against the route a payer can take', async () => {
    const service = uncapped(new Set([DENIED]))
    const dropped: unknown[] = []
    service.onDroppedRouteHints = (event) => dropped.push(event)

    const invoice = wosInvoice()
    const outcome = await service.quote(invoice.invoice, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)

    // The deadline is the point, not merely acceptance. It holds an HTLC built
    // on the surviving 40 and NOT one built on the 40000 — which is what
    // "priced against the real route" means, stated as the two readings.
    const surviving = cltvOf(60, 40, UNENFORCED_ROUTE_CLTV_BUDGET_BLOCKS, false)
    const denied = cltvOf(60, 40_000, UNENFORCED_ROUTE_CLTV_BUDGET_BLOCKS, false)
    expect(deadlineContainsHtlc(surviving, outcome.swap.refundLocktime, clock)).toBe(true)
    expect(deadlineContainsHtlc(denied, outcome.swap.refundLocktime, clock)).toBe(false)
    // And stated as the difference from an otherwise identical invoice with no
    // hints at all: 40 blocks of extra deadline, not 40000. Accepting the WoS
    // shape by widening the deadline to cover the dropped hint would have been a
    // ~292-day refund clock — a quote nobody wants and the outcome the
    // acceptance gate refuses rather than produces.
    const hintless = await service.quote(
      forgeInvoiceWithPreimage({
        network: 'bc',
        amountSats: AMOUNT,
        timestamp: INVOICE_TIMESTAMP,
        expirySeconds: 6 * 3600,
        minFinalCltvBlocks: 60,
      }).invoice,
      REFUND_ADDRESS,
      { clientRefundPubkey: CLIENT_REFUND_PUBKEY },
    )
    if (!hintless.accepted) throw new Error(`hintless quote refused: ${hintless.reason}`)
    expect(outcome.swap.refundLocktime - hintless.swap.refundLocktime).toBe(40 * SECONDS_PER_BLOCK)

    // Logged, because a filter nobody can see is a filter nobody can audit.
    expect(dropped).toEqual([
      {
        paymentHash: hex.encode(invoice.paymentHash),
        dropped: [{ scid: DENIED, cltv: 40_000 }],
        worstRouteHintCltvBlocks: 40,
      },
    ])
  })

  it('pays the row it quoted, rather than refusing it when the pay gates re-decode', async () => {
    // THE regression the threading exists to close. `whenFunded` and
    // `submitPayment` each re-decode `row.invoice` — deliberately, so no second
    // copy can go stale against `refundLocktime` — and a raw reading there
    // would put the 40000 back, fail `deadlineContainsHtlc` against the
    // deadline this row was quoted with, and refuse
    // `uncapped_route_deadline_too_short`: the exact refusal the denylist was
    // added to remove, arriving one state later with the client's funds
    // already locked up.
    const service = uncapped(new Set([DENIED]))
    const outcome = await service.quote(wosInvoice().invoice, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)

    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    const row = await service.tick(outcome.swap.id)

    expect(row.state).toBe('paid')
    expect(row.failureReason).toBeNull()
    // The ceiling handed to the backend is built on the surviving hint too, so
    // the deadline and the ceiling agree about which route is being paid for.
    expect(ln.payCalls[0]?.maxCltvBlocks).toBe(60 + 40 + UNENFORCED_ROUTE_CLTV_BUDGET_BLOCKS)
  })

  it('re-submits it on the crash-recovery path, where no pay-time gate ran before', async () => {
    // `whenPaying` re-submits without re-asking `evaluateSendPayment`, so
    // `submitPayment` carries the uncapped invariant itself. That is the second
    // of the two pay-time decodes, and it is reached only from here — a row
    // that committed intent and died before `payInvoice`.
    const service = uncapped(new Set([DENIED]))
    const outcome = await service.quote(wosInvoice().invoice, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)
    const swap = outcome.swap

    arkade.lockups = [{ txid: 'f1', vout: 0, value: AMOUNT }]
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying', { idempotency_key: `swap-${swap.paymentHash}` })
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })

    const row = await service.tick(swap.id)
    expect(row.state).toBe('paid')
    expect(row.failureReason).toBeNull()
    expect(ln.payCalls).toHaveLength(1)
  })
})

/**
 * BLOCK-TYPED TIMELOCKS on the send leg.
 *
 * Two things this leg has that the receive leg does not: the deadline is chosen
 * by `refundLocktimeFor` before it is converted, and it must reach BOTH the
 * covenant and the row as the same value. They derive each other, so a second
 * conversion anywhere writes a script the row cannot spend.
 */
describe('SendSwapService — block-typed timelocks', () => {
  const BLOCK_DELAYS = {
    unilateralClaimDelay: 20,
    unilateralRefundDelay: 20,
    unilateralRefundWithoutReceiverDelay: 28,
  }
  const TIP = 800
  const NOMINAL = 600

  const blockService = (chainTip?: { height(): Promise<number> }, over: SwapStore = store) =>
    new SendSwapService({
      store: over,
      ln,
      arkade: { ...arkade, delays: BLOCK_DELAYS },
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => over.committedSats(),
      admission: new AdmissionControl(),
      chainTip,
      now: () => clock,
    })

  const staticTip = { height: async () => TIP }

  it('assigns a fresh height and matching wall-clock deadline to a retry', async () => {
    const service = blockService(staticTip)
    const options = { clientRefundPubkey: CLIENT_REFUND_PUBKEY }
    const first = await service.quote(FORGED.invoice, REFUND_ADDRESS, options)
    if (!first.accepted) throw new Error(`refused: ${first.reason}`)
    await store.fail(first.swap.id, 'quoted', 'lockup timeout')

    const retry = await service.quote(FORGED.invoice, REFUND_ADDRESS, options)
    if (!retry.accepted) throw new Error(`refused: ${retry.reason}`)
    expect(retry.swap.pkScript).not.toBe(first.swap.pkScript)
    expect(retry.swap.refundLocktime).toBe(first.swap.refundLocktime + 1)
    expect(retry.swap.quotedRefundDeadline! - first.swap.quotedRefundDeadline!).toBe(NOMINAL)
  })

  it('writes the refund deadline as a HEIGHT that still carries the unilateral bound', async () => {
    const outcome = await blockService(staticTip).quote(FORGED.invoice, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
    const row = await store.get(outcome.swap.id)

    // A height, not a timestamp — and out ahead of the tip.
    expect(row.refundLocktime).toBeLessThan(500_000_000)
    expect(row.refundLocktime).toBeGreaterThan(TIP)

    // The money claim, projected back: the client's refund still opens after our
    // own server-independent claim could. 20 blocks left raw would put it 20
    // seconds out, which is the double-collect window the bound exists to close.
    const asSeconds = clock + (row.refundLocktime - TIP) * NOMINAL
    expect(asSeconds).toBeGreaterThanOrEqual(clock + BLOCK_DELAYS.unilateralClaimDelay * NOMINAL + REFUND_SAFETY_MARGIN)
  })

  it('builds the covenant from that same height, so the row can spend its own lockup', async () => {
    const outcome = await blockService(staticTip).quote(FORGED.invoice, REFUND_ADDRESS, {
      clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    })
    if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
    const row = await store.get(outcome.swap.id)
    // `assertScriptMatchesRow` runs this same check before every claim and
    // refund: a second conversion anywhere derives a script the row cannot spend.
    expect(hex.encode(covenantScriptFromRow(row).pkScript)).toBe(row.pkScript)
  })

  it('refuses to quote at all when block mode has nowhere to read a height', async () => {
    await expect(
      blockService(undefined).quote(FORGED.invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY }),
    ).rejects.toThrow(/no chainTip provider is wired/)
  })

  it('re-clocks an uncapped route whose horizon overflows blocks, instead of refusing it', async () => {
    // INVOICE carries an 81-block hint (decode tests pin it); on the uncapped
    // rail the 2016-block budget prices the horizon near 2300 blocks — past
    // anything a block-typed CSV can hold. The quote still happens, on a
    // seconds ladder the row can spend.
    ln.enforcesRouteCltv = false
    ln.routeCltvBudgetBlocks = UNENFORCED_ROUTE_CLTV_BUDGET_BLOCKS
    const svc = blockService(staticTip)
    const outcome = await svc.quote(INVOICE, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`refused: ${outcome.reason} ${outcome.detail ?? ''}`)
    const row = await store.get(outcome.swap.id)

    expect(row.claimDelay).toBe(secondsForBlockRung(20))
    expect(row.refundDelay).toBe(secondsForBlockRung(20))
    expect(relativeDelayFrom(row.refundWithoutReceiverDelay).unit).toBe('seconds')
    expect(refundWithoutReceiverDelayCovers(row.refundWithoutReceiverDelay, row.refundLocktime, row.createdAt)).toBe(
      true,
    )
    // The absolute deadline flipped clocks with the ladder: seconds, not a height.
    expect(row.refundLocktime).toBeGreaterThanOrEqual(500_000_000)
    expect(hex.encode(covenantScriptFromRow(row).pkScript)).toBe(row.pkScript)
  })

  it('gives ONE funded row the same verdict before and after a block lands', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'send-tip-'))
    try {
      const seedFile = join(dir, 'seed.db')
      const seed = await SwapStore.open(seedFile, () => clock)
      const outcome = await blockService(staticTip, seed).quote(FORGED.invoice, REFUND_ADDRESS, {
        clientRefundPubkey: CLIENT_REFUND_PUBKEY,
      })
      if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
      await seed.transition(outcome.swap.id, 'quoted', 'funded', { lockup_value: outcome.swap.amountSats })
      arkade.lockups = [{ txid: 'f1', vout: 0, value: outcome.swap.amountSats }]
      seed.close()
      // Funding is not instant, and the gate's whole subject is the gap.
      clock += 60
      ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })

      const verdictAt = async (tip: number) => {
        const file = join(dir, `tip-${tip}.db`)
        copyFileSync(seedFile, file)
        const copy = await SwapStore.open(file, () => clock)
        try {
          const row = await blockService({ height: async () => tip }, copy).tick(outcome.swap.id)
          return { state: row.state, failureReason: row.failureReason }
        } finally {
          copy.close()
        }
      }

      const before = await verdictAt(TIP)
      expect(before).toEqual(await verdictAt(TIP + 1))
      // Not vacuous: agreeing on a refusal would break the ladder's own guarantee.
      expect(before).toEqual({ state: 'paid', failureReason: null })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('leaves a seconds-typed deployment writing a unix-seconds deadline, as it always did', async () => {
    // The additive claim at this level: the default service has no `chainTip`,
    // its ladder is seconds, and nothing about block mode reaches it.
    const outcome = await quoted()
    const row = await store.get(outcome.swap.id)
    expect(row.refundLocktime).toBeGreaterThanOrEqual(500_000_000)
    // The unilateral bound, unconverted because a seconds delay converts to
    // itself — which is the whole additive claim, at the one term that changed.
    expect(row.refundLocktime).toBeGreaterThanOrEqual(clock + arkade.delays.unilateralClaimDelay + REFUND_SAFETY_MARGIN)
    expect(row.quotedRefundDeadline).toBe(row.refundLocktime)
  })
})

/**
 * `findLockups` is `spendableOnly`, so once arkd sweeps the batch a lockup sat
 * in, `pushRefund` reads empty, `lockupProvablySpent` is false for want of a
 * spend fact, and the row waits on a sweep that reads the same answer forever.
 */
describe('refundSweptLockup', () => {
  const SWEPT = [{ txid: 'f'.repeat(64), vout: 0, value: 1505 }]

  const withSweptOps = () => {
    const refundSwept = vi.fn(async () => 'batch-txid')
    Object.assign(arkade, { findSweptLockups: async () => SWEPT, refundSwept })
    return refundSwept
  }

  it('refunds a refused row whose lockup has been swept, and records what was there', async () => {
    const refundSwept = withSweptOps()
    const { swap } = await quoted()
    // The incident's shape exactly: refused on a lockup timeout, so
    // `lockup_value` was never written and the deadline-gated sweep skips it.
    await store.fail(swap.id, 'quoted', 'lockup timeout')

    const outcome = await service.refundSweptLockup((await store.get(swap.id)).pkScript)

    expect(refundSwept).toHaveBeenCalledOnce()
    expect(outcome).toEqual({ swapId: swap.id, txid: 'batch-txid', recorded: true })
    const row = await store.get(swap.id)
    expect(row.refundOutcome).toBe('pushed')
    expect(row.refundArkTxid).toBe('batch-txid')
    expect(row.lockupValue).toBe(1505)
  })

  it('does not touch an exposed row without a verdict, and names it instead', async () => {
    const refundSwept = withSweptOps()
    const { swap } = await quoted()
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying')
    await store.fail(swap.id, 'paying', 'lightning payment failed terminally')

    const row = await store.get(swap.id)
    expect(await service.refundSweptLockup(row.pkScript)).toEqual({ swapId: swap.id, heldInState: 'stuck' })
    expect(refundSwept).not.toHaveBeenCalled()
  })

  it('refunds and closes an exposed row once a verdict clears it', async () => {
    const refundSwept = withSweptOps()
    const { swap } = await quoted()
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.transition(swap.id, 'funded', 'paying')
    await store.fail(swap.id, 'paying', 'lightning payment failed terminally')

    const row = await store.get(swap.id)
    const outcome = await service.refundSweptLockup(row.pkScript, async () => ({
      refund: true,
      reason: 'the htlc came back',
    }))

    expect(refundSwept).toHaveBeenCalledOnce()
    expect(outcome).toMatchObject({ swapId: swap.id, txid: 'batch-txid', closedFrom: 'stuck' })
    const closed = await store.get(swap.id)
    expect(closed.state).toBe('refused')
    expect(closed.failureReason).toBe('the htlc came back')
  })

  it('answers null for a script no row of ours holds', async () => {
    withSweptOps()
    expect(await service.refundSweptLockup('ab'.repeat(17))).toBeNull()
  })

  it('answers null rather than throwing when the ops bridge predates this path', async () => {
    // Both methods are optional on `ArkadeOps`: a build compiled against the
    // earlier interface must keep working rather than crash the float pass.
    const { swap } = await quoted()
    await store.fail(swap.id, 'quoted', 'lockup timeout')
    const row = await store.get(swap.id)
    expect(await service.refundSweptLockup(row.pkScript)).toBeNull()
  })

  it('is NOT reachable from the unattended refund sweep', async () => {
    // The scope rule this change turns on: a batch round inside the 60s sweep
    // would stall the hot tick that drives in-flight Lightning payments.
    const refundSwept = withSweptOps()
    const { swap } = await quoted()
    await store.transition(swap.id, 'quoted', 'funded', { lockup_value: AMOUNT })
    await store.fail(swap.id, 'funded', 'lockup timeout')
    arkade.lockups = []

    expect(await service.refundSweep()).toEqual([])
    expect(refundSwept).not.toHaveBeenCalled()
  })
})

describe('SendSwapService.tick — onPlanned', () => {
  type OnPlanned = NonNullable<ConstructorParameters<typeof SendSwapService>[0]['onPlanned']>
  const watched = (onPlanned: OnPlanned) =>
    new SendSwapService({
      store,
      ln,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
      onPlanned,
    })
  const lines: string[] = []
  const shadow = (override: Partial<Parameters<typeof createLightningSendShadow>[0]> = {}) =>
    createLightningSendShadow({
      alert: () => {},
      providerPubkey: () => arkade.providerPubkey,
      ln,
      hintDenylist: new Set(),
      lockupTimeout: service.lockupTimeout,
      maxLockupOutputs: 16,
      now: () => clock,
      log: (line) => lines.push(line),
      ...override,
    })
  const fundedWith = async (svc: SendSwapService, value = AMOUNT, invoice = INVOICE) => {
    const outcome = await svc.quote(invoice, REFUND_ADDRESS, { clientRefundPubkey: CLIENT_REFUND_PUBKEY })
    if (!outcome.accepted) throw new Error(`fixture quote refused: ${outcome.reason}`)
    arkade.lockups = [{ txid: 'f1', vout: 0, value }]
    ln.payments.set('pay-1', { id: 'pay-1', status: 'pending' })
    return outcome.swap.id
  }

  beforeEach(() => {
    lines.length = 0
  })

  it('is told the step and the reads behind it, before the step is carried out', async () => {
    const told: unknown[] = []
    const svc = watched(async (row, next, seen) => {
      told.push([row.state, next.do, seen.available?.length, seen.payDeadline !== undefined, ln.payCalls.length])
    })
    await svc.tick(await fundedWith(svc))
    expect(told).toEqual([
      ['quoted', 'adopt_lockup', 1, false, 0],
      ['funded', 'start_paying', 1, true, 0],
    ])
    expect(ln.payCalls).toHaveLength(1)
  })

  it('stops waiting for a listener that never answers', async () => {
    const silent = watched(() => new Promise<void>(() => {}))
    const id = await fundedWith(silent)
    vi.useFakeTimers()
    try {
      const ticked = silent.tick(id)
      await vi.advanceTimersByTimeAsync(10_000)
      await ticked
    } finally {
      vi.useRealTimers()
    }
    expect((await store.get(id)).state).toBe('paid')
    expect(ln.payCalls).toHaveLength(1)
  })

  it('goes on as planned when the listener throws', async () => {
    const svc = watched(async () => {
      throw new Error('listener broke')
    })
    expect((await svc.tick(await fundedWith(svc))).state).toBe('paid')
  })

  it('lets the new model agree on a swap driven from the quote to the payment', async () => {
    const it = shadow()
    const svc = watched(it.compare)
    expect((await svc.tick(await fundedWith(svc))).state).toBe('paid')
    expect(lines).toEqual([])
    expect(it.counts()).toEqual({ compared: 2, same: 2, different: 0, skipped: 0, failed: 0, onPurpose: 0 })
  })

  it('lets the new model agree on a refusal, with what the client has to take back', async () => {
    const it = shadow()
    const svc = watched(it.compare)
    const row = await svc.tick(await fundedWith(svc, AMOUNT + 1))
    expect([row.state, row.lockupValue]).toEqual(['refused', AMOUNT + 1])
    expect(lines).toEqual([])
    expect(it.counts()).toMatchObject({ compared: 1, same: 1 })
  })

  it('logs one line where the new model differs, with no invoice and no payment hash in it', async () => {
    const it = shadow({ lockupTimeout: 1 })
    const svc = watched(it.compare)
    const id = await fundedWith(svc)
    arkade.lockups = []
    clock += 5
    await svc.tick(id)
    await svc.tick(id)
    expect(lines).toEqual([
      `send_shadow_diff {"swapId":"${id}","state":"quoted","old":"wait","next":"fail","nextReason":"lockup timeout"}`,
    ])
    expect(lines[0]).not.toContain(PAYMENT_HASH)
    expect(it.counts()).toMatchObject({ compared: 2, different: 2 })
  })

  it('is told where each step left a row whose payment is started, and what the node answered', async () => {
    const told: unknown[] = []
    const svc = new SendSwapService({
      store,
      ln,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
      onStepped: async (before, after, seen) => {
        told.push([before.state, after.state, seen.payment?.status])
      },
    })
    const id = await fundedWith(svc, AMOUNT, FORGED.invoice)
    await svc.tick(id)
    expect(told).toEqual([['paid', 'paid', 'pending']])
    ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE })
    await svc.tick(id)
    expect(told[1]).toEqual(['paid', 'claiming', 'succeeded'])
  })

  it('is not told about a step that threw', async () => {
    const told: string[] = []
    const svc = watched(async () => undefined)
    const id = await fundedWith(svc)
    await svc.tick(id)
    const listening = new SendSwapService({
      store,
      ln,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
      onStepped: async (before) => void told.push(before.state),
    })
    ln.payments.delete('pay-1')
    await expect(listening.tick(id)).rejects.toThrow()
    expect(told).toEqual([])
  })

  it('lets the new model agree on a payment in flight and on one that shows its preimage', async () => {
    const it = shadow()
    const svc = new SendSwapService({
      store,
      ln,
      arkade,
      limits: { minSats: 500, maxSats: 10_000 },
      invoicePrefix: 'bc',
      maxExposedSats: 5_000,
      totalCommitted: () => store.committedSats(),
      admission: new AdmissionControl(),
      now: () => clock,
      onStepped: it.compareStep,
    })
    const id = await fundedWith(svc, AMOUNT, FORGED.invoice)
    await svc.tick(id)
    ln.payments.set('pay-1', { id: 'pay-1', status: 'succeeded', preimage: FORGED_PREIMAGE })
    await svc.tick(id)
    expect(lines).toEqual([])
    expect(it.counts()).toEqual({ compared: 2, same: 2, different: 0, skipped: 0, failed: 0, onPurpose: 0 })
  })

  it('logs where a step left a row somewhere the new model would not, with the reason the row was given', async () => {
    const it = shadow()
    const svc = watched(async () => undefined)
    const paid = await svc.tick(await fundedWith(svc))
    await it.compareStep(
      paid,
      { ...paid, state: 'stuck', failureReason: 'a reason' },
      {
        canAskByHash: false,
        canAskOwnInvoice: false,
        claimsOutlastTheBatch: false,
        payment: { id: 'pay-1', status: 'pending' },
      },
    )
    expect(lines).toEqual([
      `send_shadow_diff {"swapId":"${paid.id}","state":"paid","old":"stuck","next":"in_flight","note":"a reason"}`,
    ])
  })

  it('counts apart, and does not log, a row the new model claims on the preimage it holds', async () => {
    const it = shadow()
    const svc = watched(async () => undefined)
    const funded = await store.get(await fundedWith(svc, AMOUNT, FORGED.invoice))
    await it.compare(
      { ...funded, state: 'funded', preimage: FORGED_PREIMAGE },
      { do: 'start_paying' },
      {
        claimsOutlastTheBatch: false,
      },
    )
    expect(lines).toEqual([])
    expect(it.counts()).toMatchObject({ compared: 0, onPurpose: 1 })
  })

  it('counts what it does not compare yet, and a comparison it could not make, without throwing', async () => {
    const it = shadow()
    const svc = watched(async () => undefined)
    const row = await store.get(await fundedWith(svc))
    await it.compare(row, { do: 'hand_over' }, { claimsOutlastTheBatch: false })
    await it.compare(row, { do: 'wait' }, { claimsOutlastTheBatch: false, coupledReceive: {} as never })
    await it.compare(row, { do: 'wait' }, { claimsOutlastTheBatch: false })
    expect(it.counts()).toEqual({ compared: 0, same: 0, different: 0, skipped: 2, failed: 1, onPurpose: 0 })
    expect(lines).toEqual([
      `send_shadow_failed {"swapId":"${row.id}","state":"quoted","error":"today's planner did not read the lockup"}`,
    ])
  })
})
