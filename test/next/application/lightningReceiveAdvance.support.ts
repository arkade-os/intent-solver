import { LIGHTNING_RECEIVE } from '@arkade-os/solver-next/domain/swap/routes.js'
import { NO_GATES, RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import { CovenantSwapScript } from '@arkade-os/solver-arkade/arkade/covenant.js'
import { LockupPreimageReader } from '@arkade-os/solver-arkade/arkade/lockupPreimage.js'
import { AdmissionControl } from '@arkade-os/solver-core/core/admission.js'
import { rawDelaySeconds } from '@arkade-os/solver-core/core/timelocks.js'
import { refundDeadlineReached, refundDeadlineSeconds } from '@arkade-os/solver-corridors/chainClock.js'
import { ReceiveSwapStore, type ReceiveSwapRow } from '@arkade-os/solver-corridors/db/receiveSwaps.js'
import { claimPacketStamp } from '@arkade-os/solver-corridors/receive/claimPacket.js'
import { FundNotSubmittedError } from '@arkade-os/solver-corridors/receive/fundLockup.js'
import { ReceiveSwapService, receiveCovenantRowFor } from '@arkade-os/solver-corridors/receive/orchestrator.js'
import { covenantScriptFromRow } from '@arkade-os/solver-corridors/send/arkadeOps.js'
import { SwapService } from '@arkade-os/solver-next/application/swap_service.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Duration, Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { LightningReceiveRepository } from '@arkade-os/solver-next/infrastructure/db/lightning_receive_repository.js'
import { FromLightningHold } from '@arkade-os/solver-next/infrastructure/legs/from_lightning_hold.js'
import { ToArkadeLockup } from '@arkade-os/solver-next/infrastructure/legs/to_arkade_lockup.js'
import type { ArkadeLockups, LockupContract } from '@arkade-os/solver-next/ports/arkade.js'
import type { HoldInvoiceNode } from '@arkade-os/solver-next/ports/lightning.js'
import { Side, seeded, sideAt, type Drive, type Tick, type Trace } from './advanceDifference.support.js'
import { holdFromToday } from './support.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'

export interface ReceiveTrace extends Trace {
  readonly quoted: boolean
  /** A send swap of our own on the same hash was met: out of scope. */
  readonly coupled: boolean
}

const MOVES_MONEY = /^(ark\.fund|ark\.refund|ln\.settleHold|ln\.cancelHold)\b/
const MAX_PASSES_A_TICK = 12
const STEPS = 45
const START = 1_800_000_000
const MINUTE = 60
const HOUR = 60 * MINUTE

const KEYS = new Map<number, Uint8Array>()
const keyBytes = (fill: number): Uint8Array => {
  const known = KEYS.get(fill) ?? schnorr.getPublicKey(new Uint8Array(32).fill(fill))
  KEYS.set(fill, known)
  return known
}
const key = (fill: number): string => hex.encode(keyBytes(fill))
const p2tr = (program: Uint8Array): Uint8Array => Uint8Array.from([0x51, 0x20, ...program])
const P = new Uint8Array(32).fill(21)
const HASH = hex.encode(sha256(P))
const HRP = 'tark'
const PAYOUT_ADDRESS = new CovenantSwapScript({
  receiver: keyBytes(6),
  server: keyBytes(2),
  preimageHash: new Uint8Array(20).fill(9),
  refundLocktime: START,
  claimDelay: 512,
  client: keyBytes(11),
  clientRefundDelay: 1024,
  refundWithoutServerDelay: 2048,
  nonInteractiveParameters: {
    emulatorPubkey: keyBytes(3),
    receiverPkScript: p2tr(keyBytes(13)),
    senderPkScript: p2tr(keyBytes(6)),
  },
})
  .address(HRP, keyBytes(2))
  .encode()

type Output = { txid: string; vout: number; value: number; is: 'live' | 'spent' | 'expired' }
type Outpoint = { txid: string; vout: number }

const viewOf = (row: ReceiveSwapRow): Tick['row'] => ({
  state: row.state,
  updatedAt: row.updatedAt - START,
  htlcExpiresAt: row.htlcExpiresAt,
  fundStartedAt: row.fundStartedAt,
  arkadeLockupTxid: row.arkadeLockupTxid,
  arkadeLockupVout: row.arkadeLockupVout,
  arkadeLockupValue: row.arkadeLockupValue,
  settleAttemptedAt: row.settleAttemptedAt,
  preimage: row.preimage,
  refundArkTxid: row.refundArkTxid,
  failureReason: row.failureReason,
})

const contractOf = (row: ReceiveSwapRow): LockupContract => ({
  id: SwapId.of(row.id),
  paymentHash: Hashlock.of(row.paymentHash),
  outputScript: OutputScript.of(row.pkScript),
  lockupAddress: row.lockupAddress,
  payoutSats: row.payoutSats,
  payoutAddress: row.payoutAddress,
  claimPacket: row.claimPacket,
  refundLocktime: row.refundLocktime,
  claimDelay: row.claimDelay,
  refundDelay: row.refundDelay,
  refundWithoutReceiverDelay: row.refundWithoutReceiverDelay,
  receiverPubkey: row.payoutPubkey,
  receiverScript: row.payoutPkScript === null ? null : OutputScript.of(row.payoutPkScript),
  operatorPubkey: row.serverPubkey,
  emulatorPubkey: row.emulatorPubkey,
  clientRefundPubkey: null,
  refundScript: row.solverRefundPkScript === null ? null : OutputScript.of(row.solverRefundPkScript),
  nonInteractiveParameters: row.nonInteractiveParameters,
})

const named = (outputs: readonly Outpoint[]): string => outputs.map((o) => `${o.txid}:${o.vout}`).join(',')
const isAt = (wanted: Outpoint) => (output: Outpoint) => output.txid === wanted.txid && output.vout === wanted.vout

// The port says a funding that never left with a null; the wallet says it with its own error.
const cannotSay = async (): Promise<never> => Promise.reject(new Error('the node cannot say'))

const nullWhenNotSubmitted = (error: unknown): null => {
  if (error instanceof FundNotSubmittedError) {
    return null
  }
  throw error
}

/**
 * One seeded scenario, driven by today's orchestrator or by the model over the same table and the same fakes.
 * A tick of today is its `tick`. A tick of the model is `advance` until nothing changes, and one pass only
 * over a swap already refused.
 */
export const runScenario = async (seed: number, drive: Drive): Promise<ReceiveTrace> => {
  const rand = seeded(seed)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!
  const chance = (p: number) => rand() < p
  const events: string[] = []
  const ticks: Tick[] = []
  let calls: string[] = []
  let now = START + 100
  const clock = () => now

  const w = {
    throwOnce: new Set<string>(),
    hold: { status: 'pending', expiresAt: null } as { status: string; expiresAt: number | null },
    outputs: [] as Output[],
    /** The indexer lags: nothing at the lockup shows yet. */
    isLagging: false,
    claimedOn: null as Outpoint | null,
    isClaimReadable: false,
    fund: 'ok' as 'ok' | 'notSubmitted' | 'throw' | 'sentButThrew',
    fundings: 0,
    settle: 'ok' as 'ok' | 'throw' | 'settledButThrew',
    refund: 'ok' as 'ok' | 'throw',
    pendingRefund: 'none' as 'none' | 'txid' | 'throw',
    coupled: null as null | Record<string, unknown>,
    metASendOfOurOwn: false,
  }
  const guard = (name: string) => {
    calls.push(name)
    if (w.throwOnce.delete(name)) {
      w.metASendOfOurOwn ||= name.startsWith('coupled.')
      throw new Error(`${name} failed`)
    }
  }
  const ln: any = {
    createHoldInvoice: async (params: { amountSats: number; paymentHash: string }) => ({
      id: params.paymentHash,
      invoice: 'lnbcrt1receive',
      paymentHash: params.paymentHash,
      payableSats: params.amountSats,
    }),
    getHoldState: async () => (guard('ln.getHoldState'), { ...w.hold }),
    settleHold: async () => {
      guard('ln.settleHold')
      if (w.settle !== 'throw' && w.hold.status === 'armed') {
        w.hold = { status: 'settled', expiresAt: null }
      }
      if (w.settle !== 'ok' || w.hold.status !== 'settled') {
        throw new Error('the node did not confirm the settle')
      }
    },
  }
  if (chance(0.85)) {
    ln.cancelHold = async () => {
      guard('ln.cancelHold')
      if (w.hold.status !== 'pending') {
        throw new Error('not an unpaid invoice')
      }
      w.hold = { status: 'cancelled', expiresAt: null }
    }
  }

  const shown = (): Output[] => (w.isLagging ? [] : w.outputs)
  const arkade: any = {
    solverPubkey: key(1),
    serverPubkey: key(2),
    emulatorPubkey: key(3),
    solverRefundPkScript: hex.encode(p2tr(keyBytes(4))),
    delays: { unilateralClaimDelay: 512, unilateralRefundDelay: 1024, unilateralRefundWithoutReceiverDelay: 1536 },
    hrp: HRP,
    findLockups: async () => (
      guard('ark.findLockups'),
      shown()
        .filter((o) => o.is === 'live')
        .map(({ txid, vout, value }) => ({ txid, vout, value }))
    ),
    findLockupOutpoints: async () => (
      guard('ark.findLockupOutpoints'),
      shown().map(({ txid, vout, value, is }) => ({ txid, vout, value, spent: is === 'spent', unrolled: false }))
    ),
    findClaimPreimage: async (outpoints: readonly Outpoint[]) => {
      guard('ark.findClaimPreimage')
      const isSearched = w.claimedOn !== null && outpoints.some(isAt(w.claimedOn))
      return isSearched && w.isClaimReadable ? P : null
    },
    fund: async (_address: string, amountSats: number) => {
      guard('ark.fund')
      if (w.fund === 'notSubmitted') {
        throw new FundNotSubmittedError('the wallet holds too little')
      }
      if (w.fund === 'throw') {
        throw new Error('arkd timed out')
      }
      w.fundings += 1
      const txid = `fund-${w.fundings}`
      w.outputs = [...w.outputs, { txid, vout: 0, value: amountSats, is: 'live' }]
      if (w.fund === 'sentButThrew') {
        throw new Error('the answer was lost')
      }
      // Today waits eight seconds of real time for a funding the indexer does not show.
      w.isLagging = false
      return txid
    },
    refund: async (_row: unknown, outputs: readonly Outpoint[]) => {
      guard(`ark.refund(${named(outputs)})`)
      if (w.refund === 'throw') {
        throw new Error('arkd refused the refund')
      }
      w.outputs = w.outputs.map((o) => (outputs.some(isAt(o)) ? { ...o, is: 'spent' } : o))
      return 'refund-txid'
    },
  }
  if (chance(0.7)) {
    arkade.finalizePendingRefund = async () => {
      calls.push('ark.finalizePendingRefund')
      if (w.pendingRefund === 'throw') {
        throw new Error('finalize refused')
      }
      return w.pendingRefund === 'txid' ? 'pending-refund-txid' : null
    }
  }

  const isCoupledWired = chance(0.3)
  const acceptUnilateralGap = chance(0.3)
  const store = await ReceiveSwapStore.open(':memory:', clock)
  const service = new ReceiveSwapService({
    store,
    ln,
    arkade,
    acceptUnilateralGap,
    limits: { minSats: 1_000, maxSats: 1_000_000 },
    maxExposedSats: 1_000_000,
    totalCommitted: () => store.committedSats(),
    admission: new AdmissionControl(),
    now: clock,
    ...(chance(0.7) ? { backendName: 'node-a' } : {}),
    ...(chance(0.5) ? { fee: { bps: pick([0, 50]), flatSats: pick([0, 30]) } } : {}),
    ...(isCoupledWired
      ? {
          coupledSendStore: {
            findLiveByPaymentHash: async () => {
              guard('coupled.findLive')
              w.metASendOfOurOwn ||= w.coupled !== null
              return w.coupled
            },
          },
        }
      : {}),
  } as never)

  const closed = async (trace: Pick<ReceiveTrace, 'quoted' | 'coupled'>): Promise<ReceiveTrace> => {
    await store.close()
    return { ...trace, events, ticks }
  }
  const quotedOutcome: any = await service
    .quote({
      paymentHash: HASH,
      amountSats: pick([5_000, 5_000, 40_000]),
      payoutAddress: PAYOUT_ADDRESS,
      payoutPubkey: key(5),
      claimPacket: null,
    })
    .catch(() => ({ accepted: false }))
  if (!quotedOutcome.accepted) {
    return closed({ quoted: false, coupled: false })
  }
  const swap: ReceiveSwapRow = quotedOutcome.swap
  const id = swap.id
  const payout = swap.payoutSats

  const preimages = new LockupPreimageReader(arkade, undefined, () => {})
  const covenant = receiveCovenantRowFor(swap)
  const lockups: ArkadeLockups = {
    canRefundUnrolled: false,
    spendable: () => arkade.findLockups(swap.pkScript),
    history: () => arkade.findLockupOutpoints(swap.pkScript),
    claimPreimage: (_contract, outpoints) => preimages.find(swap, outpoints),
    fund: () =>
      arkade
        .fund(swap.lockupAddress, payout, claimPacketStamp(swap.claimPacket, covenantScriptFromRow(covenant)))
        .catch(nullWhenNotSubmitted),
    refund: async (_contract, outputs) => ({ txid: await arkade.refund(covenant, outputs), spent: outputs }),
    finalizePendingRefund: async () => (arkade.finalizePendingRefund ? arkade.finalizePendingRefund(covenant) : null),
    isRefundOpen: () => refundDeadlineReached(swap.refundLocktime, clock, undefined),
    refundOpensAt: async () =>
      Timestamp.ofUnixSeconds(await refundDeadlineSeconds(swap.refundLocktime, clock, undefined, 'compare with today')),
    unilateralRefundDelay: () => Duration.seconds(rawDelaySeconds(swap.refundWithoutReceiverDelay)),
  }
  const node: HoldInvoiceNode = {
    getHoldState: async () => holdFromToday(await ln.getHoldState()),
    settleHold: () => ln.settleHold(),
    cancelHold: async () => (ln.cancelHold ? ln.cancelHold() : cannotSay()),
  }
  const legs = {
    from: new FromLightningHold(node),
    to: new ToArkadeLockup({ contract: async () => contractOf(await store.get(id)) }, lockups, {
      isUnilateralRefundIgnored: acceptUnilateralGap,
    }),
  }
  const swaps = new LightningReceiveRepository((store as any).driver, () => Timestamp.ofUnixSeconds(now))
  const model = new SwapService([new RouteLegs(LIGHTNING_RECEIVE, legs, NO_GATES)], swaps)
  const tickOf: Record<Side, () => Promise<unknown>> = {
    [Side.Today]: () => service.tick(id),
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

  const lockupOpensAt = swap.refundLocktime
  const pay = () => {
    const expiresAt = pick([
      lockupOpensAt + 15 * MINUTE + pick([-1, 0, 1]),
      now + 90 * MINUTE + pick([-1, 0, 1]),
      now + rawDelaySeconds(swap.refundWithoutReceiverDelay) + 30 * MINUTE + pick([-1, 0, 1]),
      lockupOpensAt + HOUR,
      lockupOpensAt + HOUR,
      lockupOpensAt + 12 * HOUR,
      lockupOpensAt + 12 * HOUR,
      null,
    ])
    w.hold = { status: 'armed', expiresAt }
  }
  const ours = (): Output | undefined => w.outputs.find((o) => o.is === 'live' && o.value === payout)
  const leave = (output: Output | undefined, as: Output['is']): void => {
    w.outputs = w.outputs.map((o) => (o === output ? { ...o, is: as } : o))
  }
  const claimByClient = () => {
    const taken = ours()
    // Drawn whether or not there is an output: both sides must take the same numbers from the seed.
    const isReadable = chance(0.8)
    if (taken !== undefined) {
      leave(taken, 'spent')
      w.claimedOn = { txid: taken.txid, vout: taken.vout }
      w.isClaimReadable = isReadable
    }
  }
  const sendRow = () => ({
    id: 'send-1',
    state: pick(['quoted', 'funded', 'funded', 'refused']),
    pkScript: 'send-pk',
    amountSats: pick([payout, payout, payout - 1]),
    refundLocktime: now + pick([2, 12]) * HOUR,
    refundWithoutReceiverDelay: 1536,
    createdAt: now - 60,
  })
  let editedByHand: string | null = null
  const byHand = (statement: string) => {
    editedByHand = statement.replace('UPDATE receive_swap SET ', '')
    return (store as any).driver.exec(statement)
  }

  const eventsByWeight: [number, string, () => void | Promise<void>][] = [
    [30, 'tick', () => {}],
    [5, 'clock', () => void (now += pick([1, 30, 60, 119, 120, 121, 300, 900, 1_800, 3_600]))],
    [2, 'clockToInvoice', () => void (now = Math.max(now, swap.invoiceExpiresAt + pick([-1, 0, 1])))],
    [3, 'clockToRefund', () => void (now = Math.max(now, lockupOpensAt + pick([-1, 0, 1, 119, 120, 121])))],
    [
      2,
      'clockToHoldExpiry',
      () => void (now = Math.max(now, (w.hold.expiresAt ?? swap.htlcExpiresAt ?? now) + pick([-1, 0, 1]))),
    ],
    [1, 'clockSixHours', () => void (now += 6 * HOUR + pick([-1, 0, 1]))],
    [6, 'pay', pay],
    [
      2,
      'hold',
      () => void (w.hold = { ...w.hold, status: pick(['pending', 'armed', 'settled', 'cancelled', 'unknown']) }),
    ],
    [3, 'fund', () => void (w.fund = pick(['ok', 'ok', 'notSubmitted', 'throw', 'sentButThrew']))],
    [2, 'settle', () => void (w.settle = pick(['ok', 'ok', 'throw', 'settledButThrew']))],
    [2, 'refund', () => void (w.refund = pick(['ok', 'ok', 'throw']))],
    [1, 'pendingRefund', () => void (w.pendingRefund = pick(['none', 'txid', 'throw']))],
    [5, 'claimByClient', claimByClient],
    [2, 'claimReadable', () => void (w.isClaimReadable = !w.isClaimReadable)],
    [2, 'outputGone', () => leave(ours(), pick(['spent', 'expired']))],
    [
      1,
      'strayOutput',
      () =>
        void (w.outputs = [
          ...w.outputs,
          { txid: `stray-${w.outputs.length}`, vout: 1, value: pick([payout, 330]), is: 'live' },
        ]),
    ],
    [2, 'indexerLags', () => void (w.isLagging = !w.isLagging)],
    [3, 'coupled', () => void (w.coupled = chance(0.3) ? null : sendRow())],
    [
      3,
      'throwOnce',
      () =>
        void w.throwOnce.add(
          pick([
            'ln.getHoldState',
            'ark.findLockups',
            'ark.findLockupOutpoints',
            'ark.findClaimPreimage',
            'coupled.findLive',
          ]),
        ),
    ],
    [
      2,
      'corrupt',
      () =>
        byHand(
          pick([
            `UPDATE receive_swap SET state = 'quoted'`,
            `UPDATE receive_swap SET state = 'armed'`,
            `UPDATE receive_swap SET state = 'funded'`,
            `UPDATE receive_swap SET state = 'claimed'`,
            `UPDATE receive_swap SET state = 'refunding'`,
            `UPDATE receive_swap SET preimage = NULL`,
            `UPDATE receive_swap SET arkade_lockup_vout = NULL`,
            `UPDATE receive_swap SET htlc_expires_at = NULL`,
            `UPDATE receive_swap SET fund_started_at = NULL`,
            `UPDATE receive_swap SET settle_attempted_at = NULL`,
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
    pay()
    events.push('paid at start')
  }

  for (let step = 0; step < STEPS; step++) {
    const [, name, apply] = choose()
    if (name !== 'tick') {
      editedByHand = null
      await Promise.resolve(apply()).catch(() => undefined)
      events.push(`${editedByHand === null ? name : `${name}(${editedByHand})`}@${ticks.length}`)
      continue
    }
    calls = []
    const loaded = viewOf(await store.get(id))
    const faults = [...w.throwOnce].sort().join()
    const world = JSON.stringify([now, w.hold, w.outputs, w.isLagging, w.claimedOn])
    const threw = await tickOf[sideAt(drive, ticks.length)]().then(
      () => null,
      (error: unknown) => String(error instanceof Error ? error.message : error).replaceAll(id, 'ID'),
    )
    const moving = calls.filter((call) => MOVES_MONEY.test(call))
    ticks.push({ at: now - START, calls: moving, threw, loaded, row: viewOf(await store.get(id)), world, faults })
  }
  return closed({ quoted: true, coupled: w.metASendOfOurOwn })
}
