import { LIGHTNING_SEND } from '@arkade-os/solver-next/domain/swap/routes.js'
import { RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import { CovenantSwapScript } from '@arkade-os/solver-arkade/arkade/covenant.js'
import { MAX_LOCKUP_SPEND_INPUTS, boundedSpendInputs } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { AdmissionControl } from '@arkade-os/solver-core/core/admission.js'
import { ROUTE_CLTV_BUDGET_BLOCKS } from '@arkade-os/solver-core/core/send.js'
import { rawDelaySeconds } from '@arkade-os/solver-core/core/timelocks.js'
import { decodeInvoice } from '@arkade-os/solver-core/invoice/decode.js'
import {
  PaymentHashRegistered as RegisteredToday,
  PaymentNotStarted as NotStartedToday,
} from '@arkade-os/solver-core/ports/lightning.js'
import { refundDeadlineReached, refundDeadlineSeconds } from '@arkade-os/solver-corridors/chainClock.js'
import { SwapStore, type SendSwapRow } from '@arkade-os/solver-corridors/db/swaps.js'
import { SendSwapService } from '@arkade-os/solver-corridors/send/orchestrator.js'
import { lockupLeftover } from '@arkade-os/solver-corridors/unrolledSpendStep.js'
import { SwapService } from '@arkade-os/solver-next/application/swap_service.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Duration, Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { LightningSendRepository } from '@arkade-os/solver-next/infrastructure/db/lightning_send_repository.js'
import { FromArkadeLockup } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup.js'
import { Cover } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup_reader.js'
import { ToLightningPayment } from '@arkade-os/solver-next/infrastructure/legs/to_lightning_payment.js'
import type { ClientLockupContract, ClientLockupSpends, ClientLockups } from '@arkade-os/solver-next/ports/arkade.js'
import type { FillGates } from '@arkade-os/solver-next/ports/gates.js'
import { PaymentHashRegistered, PaymentNotStarted, type PayingNode } from '@arkade-os/solver-next/ports/lightning.js'
import { forgeInvoice } from '@arkade-os/solver-rails-fake/ln/fake/bolt11.js'
import { Side, seeded, sideAt, type Drive, type Tick, type Trace } from './advanceDifference.support.js'
import { fromToday, holdFromToday, toToday, withTxid } from './support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

export interface LightningTick extends Tick {
  /** The first send is over a minute old and the row was written since: the payment was sent again just now. */
  readonly isJustSentAgain: boolean
}

export interface LightningTrace extends Trace {
  readonly quoted: boolean
  /** A receive swap of our own on the same hash was met: out of scope. */
  readonly coupled: boolean
  /** Calls to `payInvoice` that the node answered, so a payment exists for each. */
  readonly paymentsTaken: number
}

const cannotSay = async (): Promise<never> => Promise.reject(new Error('the node cannot say'))

const MOVES_MONEY = /^(ln\.payInvoice|ark\.claim|ark\.refund)\b/
const MAX_PASSES_A_TICK = 12
const STEPS = 45

const KEYS = new Map<number, Uint8Array>()
const keyBytes = (fill: number): Uint8Array => {
  const known = KEYS.get(fill) ?? schnorr.getPublicKey(new Uint8Array(32).fill(fill))
  KEYS.set(fill, known)
  return known
}
const key = (fill: number): string => hex.encode(keyBytes(fill))
const P = new Uint8Array(32).fill(21)
const HASH = sha256(P)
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
const START = 1_800_000_000

type Out = { txid: string; vout: number; value: number; expiresAt?: number; assets?: unknown[] }
type Answer = { id: string; status: string; preimage?: string }

const viewOf = (row: SendSwapRow): Tick['row'] => ({
  state: row.state,
  lockupTxid: row.lockupTxid,
  lockupVout: row.lockupVout,
  lockupValue: row.lockupValue,
  lockupOutpoints: row.lockupOutpoints,
  payAttemptedAt: row.payAttemptedAt,
  idempotencyKey: row.idempotencyKey,
  paymentId: row.paymentId,
  paymentBackend: row.paymentBackend,
  paymentWallet: row.paymentWallet,
  preimage: row.preimage,
  claimArkTxid: row.claimArkTxid,
  refundArkTxid: row.refundArkTxid,
  refundOutcome: row.refundOutcome,
  failureReason: row.failureReason,
})

const outpoints = (outputs: readonly { txid: string; vout: number }[]): string =>
  outputs.map((o) => `${o.txid}:${o.vout}`).join(',')

// The model names the two failures a send can prove in its own port; the node adapter is where they are told apart.
const inPortWords = (error: unknown): never => {
  if (error instanceof NotStartedToday) {
    throw new PaymentNotStarted(error.message)
  }
  if (error instanceof RegisteredToday) {
    throw new PaymentHashRegistered(error.message)
  }
  throw error
}

/**
 * One seeded scenario, driven by today's orchestrator or by the model over the same table and the same fakes.
 * A tick of today is its `tick` and then its refund sweep. A tick of the model is `advance` until nothing changes,
 * and one pass only over a swap already refused, as the sweep takes one.
 */
export const runScenario = async (seed: number, drive: Drive): Promise<LightningTrace> => {
  const rand = seeded(seed)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!
  const chance = (p: number) => rand() < p
  const events: string[] = []
  const ticks: LightningTick[] = []
  let calls: string[] = []
  let now = START + 100
  const clock = () => now

  const amount = pick([2_100, 2_100, 9_000])
  const invoice = forgeInvoice({
    network: 'bc',
    amountSats: amount,
    paymentHash: HASH,
    timestamp: START,
    expirySeconds: pick([3_600, 6 * 3_600, 12 * 3_600]),
    ...(chance(0.3) ? { minFinalCltvBlocks: pick([18, 40, 80, 144]) } : {}),
  } as never)

  const w = {
    throwOnce: new Set<string>(),
    lockups: [] as Out[],
    spent: false,
    gone: [] as Out[],
    claimSeen: null as Uint8Array | null,
    pendingClaim: 'none' as 'none' | 'txid' | 'throw',
    unrolled: [] as Out[],
    providerPubkey: key(1),
    approve: true,
    payMode: 'pending' as 'pending' | 'succeeded' | 'badPreimage' | 'failed' | 'throw' | 'notStarted' | 'registered',
    payment: 'missing' as 'missing' | 'pending' | 'succeeded' | 'failed',
    answeredTheSend: null as Answer | null,
    paymentsTaken: 0,
    htlc: null as null | { status: string; preimage?: string },
    coupled: null as null | Record<string, unknown>,
    failedReceive: null as null | Record<string, unknown>,
    receivePreimage: null as Uint8Array | null,
    receiveOutpoints: [] as { txid: string; vout: number }[],
    ownInvoice: null as null | { status: string; expiresAt: null },
    wallet: 'wallet-a' as string | undefined,
    claim: 'ok' as 'ok' | 'throw',
    lockupOurs: true,
    metAReceiveOfOurOwn: false,
  }
  const guard = (name: string) => {
    calls.push(name)
    if (w.throwOnce.delete(name)) {
      w.metAReceiveOfOurOwn ||= name.startsWith('coupled.')
      throw new Error(`${name} failed`)
    }
  }
  const result = (status: string): Answer => ({
    id: 'pay-1',
    status,
    ...(status === 'succeeded' ? { preimage: hex.encode(P) } : {}),
  })
  const probe = pick(['own', 'own', 'known', 'none'] as const)
  const ln: any = {
    routeCltvBudgetBlocks: pick([ROUTE_CLTV_BUDGET_BLOCKS, ROUTE_CLTV_BUDGET_BLOCKS, 40]),
    enforcesRouteCltv: chance(0.8),
    getBalance: async () => (guard('ln.getBalance'), { availableSats: Number.MAX_SAFE_INTEGER, incomingSats: 0 }),
    estimateSendFee: async () => (guard('ln.estimateSendFee'), null),
    payInvoice: async () => {
      guard('ln.payInvoice')
      if (w.payMode === 'throw') {
        throw new Error('pay blew up')
      }
      if (w.payMode === 'notStarted') {
        throw new NotStartedToday('never left')
      }
      if (w.payMode === 'registered') {
        throw new RegisteredToday('hash already registered')
      }
      const answer =
        w.payMode === 'badPreimage'
          ? { id: 'pay-1', status: 'succeeded', preimage: hex.encode(new Uint8Array(32).fill(1)) }
          : result(w.payMode)
      w.answeredTheSend = answer
      w.payment = 'missing'
      w.paymentsTaken += 1
      return answer
    },
    getSendHtlcState: async () => (guard('ln.getSendHtlcState'), w.htlc),
    getPayment: async (id: string) => {
      guard('ln.getPayment')
      if (w.payment !== 'missing') {
        return result(w.payment)
      }
      if (w.answeredTheSend === null) {
        throw new Error(`payment ${id} not found`)
      }
      return w.answeredTheSend
    },
  }
  if (probe === 'own') {
    ln.getOwnInvoiceState = async () => (guard('ln.getOwnInvoiceState'), w.ownInvoice)
  }
  if (probe === 'known') {
    ln.getKnownInvoiceState = async () => (guard('ln.getKnownInvoiceState'), w.ownInvoice)
  }
  if (probe !== 'none' || chance(0.5)) {
    ln.walletFingerprint = async () => (guard('ln.walletFingerprint'), w.wallet)
  }

  const sameOutpoint = (a: { txid: string; vout: number }) => (b: { txid: string; vout: number }) =>
    a.txid === b.txid && a.vout === b.vout
  // A spend takes what the wallet would: an output about to expire is left where it is.
  const spend = (outputs: Out[]): void => {
    const taken = boundedSpendInputs(outputs as never, clock()) as Out[]
    w.gone = [...w.gone, ...w.lockups.filter((l) => taken.some(sameOutpoint(l)))]
    w.lockups = w.lockups.filter((l) => !taken.some(sameOutpoint(l)))
    w.spent = true
  }
  const arkade: any = {
    get providerPubkey() {
      return w.providerPubkey
    },
    serverPubkey: key(3),
    emulatorPubkey: key(9),
    receiverPkScript: hex.encode(Uint8Array.from([0x51, 0x20, ...keyBytes(1)])),
    delays: { unilateralClaimDelay: 4096, unilateralRefundDelay: 4608, unilateralRefundWithoutReceiverDelay: 5120 },
    hrp: 'ark',
    findLockups: async () => (guard('ark.findLockups'), w.lockups),
    lockupProvablySpent: async () => (guard('ark.lockupProvablySpent'), w.spent),
    lockupSpendEvidence: async () => (
      guard('ark.lockupSpendEvidence'),
      w.spent ? 'spent' : w.lockups.length > 0 ? 'unspent' : 'unknown'
    ),
    claim: async (_row: unknown, outputs: Out[]) => {
      guard(`ark.claim(${outpoints(outputs)})`)
      if (w.claim === 'throw') {
        throw new Error('arkd refused the claim')
      }
      spend(outputs)
      return 'claim-txid'
    },
    refund: async (_row: unknown, outputs: Out[]) => {
      guard(`ark.refund(${outpoints(outputs)})`)
      spend(outputs)
      return 'refund-txid'
    },
  }
  arkade.claimDetailed = async (row: unknown, outputs: never[], preimage: string) => ({
    txid: await arkade.claim(row, outputs, preimage),
    inputsActuallySubmitted: outputs,
  })
  if (chance(0.6)) {
    arkade.findLockupOutpoints = async () => {
      calls.push('ark.findLockupOutpoints')
      return [
        ...w.lockups.map((o) => ({ ...o, spent: false, unrolled: false })),
        ...w.gone.map((o) => ({ ...o, spent: true, unrolled: false })),
        ...w.unrolled.map((o) => ({ ...o, spent: false, unrolled: true })),
      ]
    }
    arkade.findClaimPreimage = async () => (calls.push('ark.findClaimPreimage'), w.claimSeen)
    arkade.finalizePendingClaim = async () => {
      calls.push('ark.finalizePendingClaim')
      if (w.pendingClaim === 'throw') {
        throw new Error('finalize refused')
      }
      return w.pendingClaim === 'txid' ? 'pending-claim-txid' : null
    }
  }
  const coupledSeed = chance(0.35)
  const gated = chance(0.3)
  const store = await SwapStore.open(':memory:', clock)
  const met = <T>(row: T): T => {
    if (row !== null) {
      w.metAReceiveOfOurOwn = true
    }
    return row
  }
  const approvalGate = async () => (
    calls.push('approval'),
    w.approve ? { proceed: true } : { proceed: false, reason: 'held' }
  )
  const serviceDeps: any = {
    store,
    ln,
    arkade,
    limits: { minSats: 500, maxSats: 10_000 },
    invoicePrefix: 'bc',
    maxExposedSats: 50_000,
    totalCommitted: () => store.committedSats(),
    admission: new AdmissionControl(),
    now: clock,
    ...(chance(0.7) ? { backendName: 'node-a' } : {}),
    ...(gated ? { approvalGate } : {}),
    ...(coupledSeed
      ? {
          coupling: {
            receiveStore: {
              findLiveByPaymentHash: async () => (guard('coupled.findLive'), met(w.coupled)),
              findByPaymentHash: async () => (guard('coupled.findAny'), met(w.failedReceive)),
            },
            findLockupOutpoints: async () => (guard('coupled.findLockupOutpoints'), w.receiveOutpoints),
            findClaimPreimage: async () => (guard('coupled.findClaimPreimage'), w.receivePreimage),
          },
        }
      : {}),
  }
  if (chance(0.6)) {
    serviceDeps.claimCollateral = async () => (calls.push('collateral'), w.lockupOurs)
  }
  const unified = chance(0.4)
  const service = new SendSwapService(serviceDeps as never)

  const closed = async (trace: Pick<LightningTrace, 'quoted' | 'coupled'>): Promise<LightningTrace> => {
    await store.close()
    return { ...trace, events, ticks, paymentsTaken: w.paymentsTaken }
  }
  const quotedOutcome: any = await service
    .quote(invoice, REFUND_ADDRESS, {
      clientRefundPubkey: key(11),
      ...(unified ? { contractVersion: 'unified-htlc-v1' } : {}),
    } as never)
    .catch(() => ({ accepted: false }))
  if (!quotedOutcome.accepted) {
    return closed({ quoted: false, coupled: false })
  }
  const swap: SendSwapRow = quotedOutcome.swap
  const id = swap.id
  const give = swap.amountSats

  const decoded = decodeInvoice(invoice, new Set())
  const swaps = new LightningSendRepository(
    (store as any).driver,
    () => Timestamp.ofUnixSeconds(now),
    () => decoded.amountSats,
    async () => ({
      backend: serviceDeps.backendName ?? null,
      wallet: (await ln.walletFingerprint?.().catch(() => undefined)) ?? null,
    }),
  )
  const contractOf = (row: SendSwapRow): ClientLockupContract => ({
    id: SwapId.of(row.id),
    outputScript: OutputScript.of(row.pkScript),
    amountSats: row.amountSats,
    lockedSats: row.lockupValue,
    adopted: row.lockupOutpoints === null ? null : JSON.parse(row.lockupOutpoints),
    quotedAt: Timestamp.ofUnixSeconds(row.createdAt),
    quotedRefundOpensAt: Timestamp.ofUnixSecondsOrNull(row.quotedRefundDeadline),
    refundLocktime: row.refundLocktime,
    refundWithoutReceiverDelay: row.refundWithoutReceiverDelay,
  })
  const lockups: ClientLockups = {
    available: async () => (await arkade.findLockups(swap.pkScript)).map(fromToday),
    isClaimKeyCurrent: () => swap.receiverPubkey === arkade.providerPubkey,
    canClaimExpiredBatch: () => false,
    refundOpensAt: async () =>
      Timestamp.ofUnixSeconds(await refundDeadlineSeconds(swap.refundLocktime, clock, undefined, 'compare with today')),
    unilateralRefundDelay: () => Duration.seconds(rawDelaySeconds(swap.refundWithoutReceiverDelay)),
  }
  const spends: ClientLockupSpends = {
    isRefundOpen: () => refundDeadlineReached(swap.refundLocktime, clock, undefined),
    isSpendProven: async () => (await arkade.lockupSpendEvidence(swap.pkScript)) === 'spent',
    displaced: async () => ({ unrolled: w.unrolled.map(({ txid, vout }) => `${txid}:${vout}`), swept: [] }),
    // The sweep's own test: a refund leaf with no timelock, or a locktime that has passed.
    canRefundNow: async () => swap.clientRefundPubkey !== null || swap.refundLocktime <= now,
    claim: async (_contract, outputs, preimage) => ({
      txid: Txid.of(await arkade.claim(await store.get(id), outputs.map(toToday), preimage)),
      spent: boundedSpendInputs(outputs.map(toToday) as never, clock()).map(withTxid),
    }),
    uncollected: async (_contract, spentNow) => lockupLeftover(arkade, await store.get(id), spentNow, null),
    finalizePendingClaim: async (_contract, preimage) =>
      arkade.finalizePendingClaim ? arkade.finalizePendingClaim(swap, preimage) : null,
    // As today: a Lightning send does not take a spend that shows its preimage for its own claim.
    isClaimedByUs: async () => false,
    refund: async (_contract, outputs) => ({
      txid: Txid.of(await arkade.refund(await store.get(id), outputs.map(toToday))),
      spent: boundedSpendInputs(outputs.map(toToday) as never, clock()).map(withTxid),
    }),
  }
  const gates: FillGates = {
    isApproved: async () => !gated || (await approvalGate()).proceed,
    takeDeposit: async () => !serviceDeps.claimCollateral || serviceDeps.claimCollateral(swap),
  }
  const node: PayingNode = {
    payInvoice: (order) => ln.payInvoice(order).catch(inPortWords),
    getPayment: (paymentId) => ln.getPayment(paymentId),
    getSendHtlcState: () => ln.getSendHtlcState(),
    walletFingerprint: async () => (ln.walletFingerprint ? ln.walletFingerprint() : cannotSay()),
    getOwnInvoiceState: async () => {
      const own = ln.getOwnInvoiceState ? await ln.getOwnInvoiceState() : await cannotSay()
      return own && holdFromToday(own)
    },
  }
  const invoices = {
    of: async () => {
      const row = await store.get(id)
      return {
        invoice: row.invoice,
        quotedRoutingFeeSats: row.quotedRoutingFeeSats,
        idempotencyKey: row.idempotencyKey,
        startedOn: { backend: row.paymentBackend, wallet: row.paymentWallet },
        blocks: {
          finalCltvDelta: decoded.minFinalCltvBlocks,
          maxRouteHintCltvDelta: decoded.worstRouteHintCltvBlocks,
          minRouteHintCltvDelta: decoded.bestRouteHintCltvBlocks,
          routeCltvBudget: ln.routeCltvBudgetBlocks,
          enforcesRouteCltv: ln.enforcesRouteCltv,
        },
      }
    },
  }
  const settings = {
    maxLockupOutputs: MAX_LOCKUP_SPEND_INPUTS,
    maxLockupWait: Duration.seconds(service.lockupTimeout),
    isExpiryRequired: true,
    cover: Cover.AllOutputs,
    neededUntil: null,
  }
  const legs = {
    from: new FromArkadeLockup({ contract: async () => contractOf(await store.get(id)) }, lockups, settings, spends),
    to: new ToLightningPayment(node, invoices, serviceDeps.backendName),
  }
  const model = new SwapService([new RouteLegs(LIGHTNING_SEND, legs, gates)], swaps)
  const tickOf: Record<Side, () => Promise<unknown>> = {
    [Side.Today]: async () => {
      await service.tick(id)
      await service.refundSweep()
    },
    [Side.Model]: async () => {
      for (let pass = 0; pass < MAX_PASSES_A_TICK; pass++) {
        const before = await store.get(id)
        const { hasMoved } = await model.advance(SwapId.of(id), Timestamp.ofUnixSeconds(now))
        const isSweep = before.state === 'refused'
        if (isSweep || (!hasMoved && JSON.stringify(await store.get(id)) === JSON.stringify(before))) {
          return
        }
      }
      throw new Error(`seed ${seed}: still changing after ${MAX_PASSES_A_TICK} passes`)
    },
  }

  const receiveRow = () => ({
    state: pick(['quoted', 'armed', 'funded', 'refused', 'refused', 'refunded']),
    invoice: chance(0.85) ? (chance(0.5) ? invoice : invoice.toUpperCase()) : 'lnbc1other',
    refundLocktime: now + 7_200,
    pkScript: 'receive-pk',
    htlcExpiresAt: chance(0.2) ? now + 3_600 : null,
    fundStartedAt: chance(0.2) ? now - 5 : null,
    invoiceWalletFingerprint: pick(['wallet-a', 'wallet-a', 'wallet-b', null, undefined]),
    invoiceBackendName: pick(['node-a', 'node-a', 'node-b', null, undefined]),
  })
  const fundLockup = () => {
    const expiresAt = pick([undefined, undefined, now + 600, now + 400 * 3_600])
    const out = (txid: string, value: number, extra: object = {}): Out => ({
      txid,
      vout: 0,
      value,
      ...(expiresAt ? { expiresAt } : {}),
      ...extra,
    })
    const asset = { assets: [{ assetId: 'aa', amount: 1n }] }
    w.lockups = pick([
      () => [out('lock', give)],
      () => [out('lock', give)],
      () => [out('lock', give)],
      () => [out('lock', give + 1)],
      () => [out('lock', give - 1)],
      () => [out('lock-a', give - 300), out('lock-b', 300)],
      () => Array.from({ length: 17 }, (_, i) => out(`lock-${i}`, i === 0 ? give - 16 : 1)),
      () => [out('lock', give, asset)],
      () => [out('lock', give - 200), out('asset', 200, asset)],
    ])()
  }
  let detail: string | null = null
  const byHand = (statement: string) => {
    detail = statement.replace('UPDATE send_swap SET ', '')
    return (store as any).driver.exec(statement)
  }
  const failOnce = (read: string): void => {
    detail = read
    w.throwOnce.add(read)
  }
  const held = { status: 'pending', expiresAt: null }

  const eventsByWeight: [number, string, () => void | Promise<void>][] = [
    [30, 'tick', () => {}],
    [5, 'clock', () => void (now += pick([1, 30, 60, 300, 600, 899, 900, 901, 1_800, 3_600]))],
    [
      2,
      'clockToInvoice',
      () => void (now = Math.max(now, swap.invoiceExpiresAt + pick([-3_601, -3_600, -601, -600, -1, 0, 1]))),
    ],
    [
      2,
      'clockToRefund',
      () => void (now = Math.max(now, swap.refundLocktime + pick([-7_200, -3_601, -3_600, -1, 0, 1]))),
    ],
    [
      2,
      'clockToLockupDeadline',
      () => void (now = Math.max(now, swap.createdAt + pick([599, 600, 601, 899, 900, 901]))),
    ],
    [6, 'fundLockup', fundLockup],
    [2, 'lockupGone', () => void ((w.gone = [...w.gone, ...w.lockups]), (w.lockups = []), (w.spent = chance(0.5)))],
    [1, 'unrollLockup', () => void ((w.unrolled = [...w.unrolled, ...w.lockups]), (w.lockups = []))],
    [2, 'claimSeen', () => void (w.claimSeen = pick([P, P, null, new Uint8Array(32).fill(1)]))],
    [1, 'pendingClaim', () => void (w.pendingClaim = pick(['none', 'txid', 'throw']))],
    [1, 'approve', () => void (w.approve = !w.approve)],
    [1, 'lockupTaken', () => void (w.lockupOurs = !w.lockupOurs)],
    [1, 'rotateKey', () => void (w.providerPubkey = key(pick([1, 42])))],
    [
      3,
      'payMode',
      () =>
        void (w.payMode = pick([
          'pending',
          'succeeded',
          'succeeded',
          'badPreimage',
          'failed',
          'throw',
          'notStarted',
          'registered',
        ])),
    ],
    [3, 'payment', () => void (w.payment = pick(['missing', 'pending', 'succeeded', 'succeeded', 'failed']))],
    [
      2,
      'htlc',
      () =>
        void (w.htlc = pick([
          null,
          { status: 'committed' },
          { status: 'settled', preimage: hex.encode(P) },
          { status: 'returned' },
          { status: 'unknown' },
        ])),
    ],
    [3, 'coupled', () => void (w.coupled = chance(0.3) ? null : receiveRow())],
    [3, 'failedReceive', () => void (w.failedReceive = chance(0.2) ? null : receiveRow())],
    [
      2,
      'receiveClaimed',
      () =>
        void ((w.receiveOutpoints = chance(0.8) ? [{ txid: 'payout', vout: 0 }] : []),
        (w.receivePreimage = pick([P, P, null, new Uint8Array(32).fill(1)]))),
    ],
    [
      2,
      'ownInvoice',
      () =>
        void (w.ownInvoice = pick([
          null,
          held,
          { ...held, status: 'cancelled' },
          { ...held, status: 'armed' },
          { ...held, status: 'settled' },
        ])),
    ],
    [1, 'wallet', () => void (w.wallet = pick(['wallet-a', 'wallet-b', undefined]))],
    [1, 'claimMode', () => void (w.claim = pick(['ok', 'throw']))],
    [
      2,
      'throwOnce',
      () =>
        failOnce(
          pick([
            'ark.findLockups',
            'coupled.findLive',
            'coupled.findAny',
            'coupled.findLockupOutpoints',
            'ln.getOwnInvoiceState',
            'ln.walletFingerprint',
            'ln.getPayment',
            'approval',
          ]),
        ),
    ],
    [
      2,
      'corrupt',
      () =>
        byHand(
          pick([
            `UPDATE send_swap SET state = 'quoted'`,
            `UPDATE send_swap SET state = 'funded'`,
            `UPDATE send_swap SET state = 'funded', lockup_value = ${give}`,
            `UPDATE send_swap SET lockup_value = NULL`,
            `UPDATE send_swap SET lockup_value = ${give - 1}`,
            `UPDATE send_swap SET state = 'paying'`,
            `UPDATE send_swap SET lockup_outpoints = NULL`,
          ]),
        ),
    ],
  ]
  const total = eventsByWeight.reduce((sum, [weight]) => sum + weight, 0)
  const choose = () => {
    let at = rand() * total
    for (const event of eventsByWeight) {
      if ((at -= event[0]) < 0) {
        return event
      }
    }
    return eventsByWeight[0]!
  }
  if (chance(0.85)) {
    w.lockups = [{ txid: 'lock', vout: 0, value: give }]
    events.push('funded at start')
  }
  if (coupledSeed && chance(0.6)) {
    w.coupled = { ...receiveRow(), state: 'funded', invoice, htlcExpiresAt: null }
    events.push('coupled at start')
  }

  for (let step = 0; step < STEPS; step++) {
    const [, name, apply] = choose()
    if (name !== 'tick') {
      detail = null
      await Promise.resolve(apply()).catch(() => undefined)
      events.push(`${detail === null ? name : `${name}(${detail})`}@${ticks.length}`)
      continue
    }
    calls = []
    const started = await store.get(id)
    const loaded = viewOf(started)
    const isJustSentAgain =
      started.payAttemptedAt !== null && now - started.payAttemptedAt >= 60 && now - started.updatedAt < 60
    const faults = [...w.throwOnce].sort().join()
    const world = [w.lockups, w.gone, w.unrolled].map(outpoints).join('|')
    const threw = await tickOf[sideAt(drive, ticks.length)]().then(
      () => null,
      (error: unknown) => String(error instanceof Error ? error.message : error).replaceAll(id, 'ID'),
    )
    const moving = calls.filter((call) => MOVES_MONEY.test(call))
    ticks.push({
      at: now - START,
      calls: moving,
      threw,
      loaded,
      row: viewOf(await store.get(id)),
      world,
      faults,
      isJustSentAgain,
    })
  }
  return closed({ quoted: true, coupled: w.metAReceiveOfOurOwn })
}
