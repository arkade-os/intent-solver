import { FeeRate } from '@arkade-os/solver-next/domain/shared/fee_rate.js'
import { ONCHAIN_SEND } from '@arkade-os/solver-next/domain/swap/routes.js'
import { RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import { SigHash, Transaction } from '@scure/btc-signer'
import { CovenantSwapScript } from '@arkade-os/solver-arkade/arkade/covenant.js'
import { MAX_LOCKUP_SPEND_INPUTS, boundedSpendInputs } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { AdmissionControl } from '@arkade-os/solver-core/core/admission.js'
import {
  CLIENT_LOCKUP_RELEASE_DELAY_SECONDS,
  DEFAULT_ONCHAIN_LOCKUP_TIMEOUT,
} from '@arkade-os/solver-core/core/onchainSend.js'
import { paymentHashFromPreimage } from '@arkade-os/solver-core/core/preimage.js'
import { RFQ_UNIFIED_HTLC_V1 } from '@arkade-os/solver-core/core/rfqContract.js'
import { rawDelaySeconds } from '@arkade-os/solver-core/core/timelocks.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { OnchainSendSwapStore, type OnchainSendSwapRow } from '@arkade-os/solver-corridors/db/onchainSwaps.js'
import { providerKeyCurrent } from '@arkade-os/solver-corridors/legs/arkadeLockup.js'
import { OnchainSendSwapService, covenantRowFor } from '@arkade-os/solver-corridors/send/onchainOrchestrator.js'
import { buildUnifiedOnchainHtlc } from '@arkade-os/solver-corridors/send/unifiedOnchainHtlc.js'
import { lockupLeftover } from '@arkade-os/solver-corridors/unrolledSpendStep.js'
import { SwapService } from '@arkade-os/solver-next/application/swap_service.js'
import { BoardingExitDelay } from '@arkade-os/solver-next/domain/contract/onchain_boarding_delay.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Duration, Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { OnchainSendRepository } from '@arkade-os/solver-next/infrastructure/db/onchain_send_repository.js'
import { FromArkadeLockup } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup.js'
import { Cover } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup_reader.js'
import { ToOnchainHtlc } from '@arkade-os/solver-next/infrastructure/legs/to_onchain_htlc.js'
import type { ClientLockupContract, ClientLockupSpends, ClientLockups } from '@arkade-os/solver-next/ports/arkade.js'
import type { FillGates } from '@arkade-os/solver-next/ports/gates.js'
import type {
  HtlcSpend,
  OperatorTerms,
  PayoutChain,
  PayoutHtlc,
  PayoutSends,
  PayoutWallet,
  SignedFunding,
} from '@arkade-os/solver-next/ports/onchain.js'
import { Side, seeded, sideAt, type Drive, type Tick, type Trace } from './advanceDifference.support.js'
import { FakeOnchainBackend } from '@arkade-os/solver-rails-fake/onchain/fake/backend.js'
import { outcomeOfAny } from '@arkade-os/solver-rails/onchain/feeBump.js'
import { ONCHAIN_NETWORKS, buildOnchainHtlc } from '@arkade-os/solver-rails/onchain/htlc.js'
import {
  buildOnchainRefundTx,
  estimateRefundTxVsize,
  signOnchainRefundTx,
} from '@arkade-os/solver-rails/onchain/refund.js'
import { fromToday, toToday, withTxid } from './support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

export interface OnchainTick extends Tick {
  /** A funding of ours was out when the tick began, and no refund of ours had confirmed. */
  readonly isFundingOut: boolean
  /** Production's sweep is passing this row over, for an hour after a lockup it could not read. */
  readonly isSetAside: boolean
  /** The row was written within the hour: production's sweep leaves a refunded row alone that long. */
  readonly isFreshlyWritten: boolean
  /** The node, as it was made to answer, calls a refund of the HTLC confirmed: one the row names, or one to us. */
  readonly isRefundConfirmedToNode: boolean
  /** A transaction the row does not name spends the HTLC. */
  readonly isSpentByUnnamed: boolean
}

export interface OnchainTrace extends Trace {
  readonly ticks: readonly OnchainTick[]
  readonly quoted: boolean
  /** Fundings of ours the chain held at once, at most: two would pay the HTLC twice. */
  readonly maxFundingsOut: number
}

const DELAYS = {
  unilateralClaimDelay: 605_184,
  unilateralRefundDelay: 1_210_368,
  unilateralRefundWithoutReceiverDelay: 1_815_552,
}

type Network = 'regtest' | 'mutinynet'
type Columns = Tick['row']

const MOVES_MONEY = /^(chain\.signFunding|chain\.broadcastFunding|chain\.broadcastRefund|ark\.claim|ark\.refund)\b/
const MAX_PASSES_A_TICK = 12
const INJECTED_FAULT = /^(\w+ failed|indexer down|finalize refused)$/
const STEPS = 45
/** One scenario in this many quotes the unified Bitcoin HTLC. Told by the seed, so the others draw as they always did. */
const UNIFIED_EVERY = 4
const BIP68_UNIT = 512
const MAX_BIP68_SECONDS = 0xffff * BIP68_UNIT
const BOARDING_EXIT_DELAY = 20 * BIP68_UNIT
const MAX_NETWORK_FEE_SATS = 500
const MIN = 60
const START = 1_800_000_000

const KEYS = new Map<number, Uint8Array>()
const keyBytes = (fill: number): Uint8Array => {
  const known = KEYS.get(fill) ?? schnorr.getPublicKey(new Uint8Array(32).fill(fill))
  KEYS.set(fill, known)
  return known
}
const p2tr = (program: Uint8Array): Uint8Array => Uint8Array.from([0x51, 0x20, ...program])
const P = new Uint8Array(32).fill(9)
const PAYMENT_HASH = hex.encode(sha256(P))
const SOLVER_KEY = new Uint8Array(32).fill(7)
const REFUND_DESTINATION = p2tr(keyBytes(8))
const REFUND_ADDRESS = new CovenantSwapScript({
  receiver: keyBytes(4),
  server: keyBytes(5),
  preimageHash: new Uint8Array(20).fill(9),
  refundLocktime: 1_800_000_000,
  claimDelay: 512,
  client: keyBytes(11),
  clientRefundDelay: 1024,
  refundWithoutServerDelay: 2048,
  nonInteractiveParameters: {
    emulatorPubkey: keyBytes(6),
    receiverPkScript: p2tr(keyBytes(13)),
    senderPkScript: p2tr(keyBytes(4)),
  },
})
  .address('tark', keyBytes(5))
  .encode()

const signer = {
  sign: async (tx: any, inputIndexes?: number[]) => {
    const clone = tx.clone()
    for (const index of inputIndexes ?? [0]) {
      clone.signIdx(SOLVER_KEY, index, [SigHash.DEFAULT], new Uint8Array(32))
    }
    return clone
  },
}

const adopted = (row: OnchainSendSwapRow): boolean => row.state !== 'quoted' && row.state !== 'refused'
const trackedRefunds = (row: OnchainSendSwapRow): string[] =>
  row.onchainRefundTxid === null ? row.onchainRefundPriorTxids : [row.onchainRefundTxid, ...row.onchainRefundPriorTxids]

const batchExpiry = (row: OnchainSendSwapRow, network: Network): number | null => {
  if (network === 'regtest' || row.lockupOutpoints === null) {
    return null
  }
  const expiries = (JSON.parse(row.lockupOutpoints) as { expiresAt?: number }[]).flatMap((output) =>
    output.expiresAt === undefined ? [] : [output.expiresAt],
  )
  return expiries.length > 0 ? Math.min(...expiries) : null
}

const contractOf = (row: OnchainSendSwapRow): ClientLockupContract => ({
  id: SwapId.of(row.id),
  outputScript: OutputScript.of(row.pkScript),
  amountSats: row.amountSats,
  lockedSats: row.onchainLockupValue,
  adopted: row.lockupOutpoints === null ? null : JSON.parse(row.lockupOutpoints),
  quotedAt: Timestamp.ofUnixSeconds(row.createdAt),
  quotedRefundOpensAt: null,
  refundLocktime: row.refundLocktime,
  refundWithoutReceiverDelay: row.refundWithoutReceiverDelay,
})

const htlcOf = (row: OnchainSendSwapRow, network: Network): PayoutHtlc => ({
  id: SwapId.of(row.id),
  payoutSats: row.payoutSats,
  refundLocktime: Timestamp.ofUnixSeconds(row.htlcLocktime),
  refundCsvDelay: row.htlcRefundDelay == null ? null : Duration.seconds(row.htlcRefundDelay),
  minConfirmations: row.minConfirmations,
  funding: row.fundingTxid === null ? null : { txid: Txid.of(row.fundingTxid), vout: row.fundingVout },
  isFundingSigned: row.fundingTx !== null,
  fundingStartedAt: Timestamp.ofUnixSecondsOrNull(row.fundStartedAt),
  fundingConfirmedAt: Timestamp.ofUnixSecondsOrNull(row.fundingConfirmedAt ?? null),
  isRefundSent: trackedRefunds(row).length > 0,
  depositRefundOpensAt: Timestamp.ofUnixSeconds(row.refundLocktime),
  depositBatchExpiresAt: Timestamp.ofUnixSecondsOrNull(batchExpiry(row, network)),
})

const fundingOutputOf = (tx: string, row: OnchainSendSwapRow): SignedFunding => {
  const parsed = Transaction.fromRaw(hex.decode(tx), { allowUnknownInputs: true, allowUnknownOutputs: true })
  const vouts: number[] = []
  for (let vout = 0; vout < parsed.outputsLength; vout++) {
    const { script, amount } = parsed.getOutput(vout)
    if (script && hex.encode(script) === row.onchainPkScript && amount === BigInt(row.payoutSats)) {
      vouts.push(vout)
    }
  }
  if (vouts.length !== 1) {
    throw new Error(`recorded funding ${parsed.id} pays this HTLC ${vouts.length} times`)
  }
  return { tx, txid: Txid.of(parsed.id), vout: vouts[0]! }
}

const onchainHtlcOf = (row: OnchainSendSwapRow, network: Network) => {
  const terms = {
    network: ONCHAIN_NETWORKS[network],
    paymentHash: row.paymentHash,
    claimPubkey: hex.decode(row.payoutPubkey),
    refundPubkey: hex.decode(row.htlcPubkey),
    refundLocktime: row.htlcLocktime,
  }
  const unified = row.unifiedHtlc
  if (!unified) {
    return { ...buildOnchainHtlc(terms), covenantRefundScripts: [] as Uint8Array[] }
  }
  return buildUnifiedOnchainHtlc({
    ...terms,
    operatorPubkey: hex.decode(row.serverPubkey).subarray(-32),
    refundDelay: unified.refundDelay,
    claimDelay: unified.claimDelay,
    payoutPkScript: hex.decode(unified.payoutPkScript),
    refundPkScript: hex.decode(unified.refundPkScript),
    amountSats: row.payoutSats,
    maxNetworkFeeSats: unified.maxNetworkFeeSats,
  })
}

type ChainSpend = { txid: string; witness: Uint8Array[]; outputs: { pkScript: Uint8Array; valueSats: number }[] }

/** A spend of our HTLC as production's own read tells it: a unified HTLC can also be refunded by anyone, to us. */
const htlcSpendOf = async (
  row: OnchainSendSwapRow,
  network: Network,
  spend: ChainSpend,
  isConfirmed: (txid: string) => Promise<boolean>,
): Promise<HtlcSpend> => {
  const unified = row.unifiedHtlc
  if (!unified) {
    return { preimage: spend.witness[1] ?? null }
  }
  const opensHashlock = (item: Uint8Array) => item.length === 32 && paymentHashFromPreimage(item) === row.paymentHash
  const preimage = spend.witness.find(opensHashlock) ?? null
  if (preimage !== null) {
    return { preimage }
  }
  const paysUs = (output: ChainSpend['outputs'][number]) =>
    hex.encode(output.pkScript) === unified.refundPkScript && output.valueSats >= row.payoutSats
  if (spend.outputs.some(paysUs)) {
    return { preimage, refundToUs: { txid: Txid.of(spend.txid), confirmed: await isConfirmed(spend.txid) } }
  }
  const leaf = spend.witness.at(-2)
  const refundLeaves = onchainHtlcOf(row, network).covenantRefundScripts.map((script) => hex.encode(script))
  return leaf !== undefined && refundLeaves.includes(hex.encode(leaf))
    ? { preimage, refundedOffchain: { outputScript: OutputScript.of(unified.refundPkScript) } }
    : { preimage }
}

const refundOf = (row: OnchainSendSwapRow, network: Network, feeSats: number) => {
  if (row.fundingTxid === null || row.fundingVout === null) {
    throw new Error('no funded output to refund')
  }
  return {
    htlc: onchainHtlcOf(row, network),
    fundingTxid: row.fundingTxid,
    fundingVout: row.fundingVout,
    fundingValueSats: row.payoutSats,
    destinationScript: REFUND_DESTINATION,
    payoutAmountSats: BigInt(row.payoutSats - feeSats),
  }
}

const viewOf = (row: OnchainSendSwapRow): Columns => ({
  state: row.state,
  onchainLockupTxid: row.onchainLockupTxid,
  onchainLockupVout: row.onchainLockupVout,
  onchainLockupValue: row.onchainLockupValue,
  lockupOutpoints: row.lockupOutpoints,
  fundStartedAt: row.fundStartedAt,
  fundingTxid: row.fundingTxid,
  fundingVout: row.fundingVout,
  fundingTx: row.fundingTx,
  fundingConfirmedAt: row.fundingConfirmedAt,
  preimage: row.preimage,
  claimArkTxid: row.claimArkTxid,
  onchainRefundTxid: row.onchainRefundTxid,
  onchainRefundPriorTxids: row.onchainRefundPriorTxids.join(' '),
  onchainRefundFeeRate: row.onchainRefundFeeRate,
  onchainRefundBroadcastAt: row.onchainRefundBroadcastAt,
  refundArkTxid: row.refundArkTxid,
  refundOutcome: row.refundOutcome,
  failureReason: row.failureReason,
})

/**
 * One seeded scenario, driven by today's orchestrator or by the model over the same table and the same fakes.
 * A tick of today is its `tick` and then its refund sweep. A tick of the model is `advance` until nothing changes,
 * and one pass only over a swap already refused, as the sweep takes one.
 */
export const runScenario = async (seed: number, drive: Drive): Promise<OnchainTrace> => {
  const rand = seeded(seed)
  const isUnified = seed % UNIFIED_EVERY === UNIFIED_EVERY - 1
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!
  const chance = (p: number) => rand() < p
  const events: string[] = []
  const ticks: OnchainTick[] = []
  let calls: string[] = []
  let now = START
  const clock = () => now

  const w = {
    throwOnce: new Set<string>(),
    outcome: 'real' as 'real' | 'unknown' | 'mempool' | 'confirmed',
    evidence: 'real' as 'real' | 'spent' | 'unspent' | 'unknown',
    claim: 'ok' as 'ok' | 'throw',
    approve: true,
    lockupOurs: true,
    fundings: new Map<string, string>(),
    providerPubkey: hex.encode(schnorr.getPublicKey(SOLVER_KEY)),
    lockups: [] as { txid: string; vout: number; value: number; expiresAt?: number; assets?: unknown[] }[],
    spent: false,
    gone: [] as { txid: string; vout: number; value: number }[],
    claimSeen: null as Uint8Array | null,
    pendingClaim: 'none' as 'none' | 'txid' | 'throw',
    unrolled: [] as { txid: string; vout: number; value: number }[],
    boardingExitDelay: BOARDING_EXIT_DELAY as number | undefined,
  }
  const realOnchain = new FakeOnchainBackend(5, 0)
  const onchain = new Proxy(realOnchain, {
    get(target, prop: string) {
      const value = (target as any)[prop]
      if (typeof value !== 'function') {
        return value
      }
      return (...args: any[]) => {
        const sent = prop === 'broadcastRaw' ? (w.fundings.has(args[0]) ? 'Funding' : 'Refund') : null
        calls.push(sent === null ? `chain.${prop}` : `chain.broadcast${sent}(${args[0]})`)
        if (w.throwOnce.delete(prop)) {
          return Promise.reject(new Error(`${prop} failed`))
        }
        if (prop === 'transactionOutcome' && w.outcome !== 'real') {
          return Promise.resolve(w.outcome)
        }
        const answer = value.apply(target, args)
        if (prop !== 'signFunding') {
          return answer
        }
        return answer.then((signed: { tx: string }) => {
          w.fundings.set(signed.tx, Transaction.fromRaw(hex.decode(signed.tx), { allowUnknownOutputs: true }).id)
          return signed
        })
      }
    },
  })
  // A spend takes what the wallet would: an output about to expire is left where it is.
  const spend = (outputs: { txid: string; vout: number }[]): void => {
    const taken = boundedSpendInputs(outputs as never, now) as { txid: string; vout: number }[]
    const isTaken = (l: { txid: string; vout: number }) => taken.some((o) => o.txid === l.txid && o.vout === l.vout)
    w.gone = [...w.gone, ...w.lockups.filter(isTaken)]
    w.lockups = w.lockups.filter((l) => !isTaken(l))
    w.spent = true
  }
  const arkade: any = {
    get providerPubkey() {
      return w.providerPubkey
    },
    get boardingExitDelay() {
      return w.boardingExitDelay
    },
    serverPubkey: hex.encode(keyBytes(5)),
    emulatorPubkey: hex.encode(keyBytes(6)),
    receiverPkScript: hex.encode(p2tr(keyBytes(11))),
    delays: DELAYS,
    hrp: 'tark',
    findLockups: async () => {
      calls.push('ark.findLockups')
      if (w.throwOnce.delete('findLockups')) {
        throw new Error('indexer down')
      }
      return w.lockups
    },
    lockupProvablySpent: async () => (calls.push('ark.lockupProvablySpent'), w.spent),
    lockupSpendEvidence: async () => {
      calls.push('ark.lockupSpendEvidence')
      if (w.evidence !== 'real') {
        return w.evidence
      }
      return w.spent ? 'spent' : w.lockups.length > 0 ? 'unspent' : 'unknown'
    },
    claim: async (_row: unknown, outputs: { txid: string; vout: number }[]) => {
      calls.push(`ark.claim(${outputs.map((o) => `${o.txid}:${o.vout}`).join(',')})`)
      if (w.claim === 'throw') {
        throw new Error('arkd refused the claim')
      }
      spend(outputs)
      return 'claim-ark-txid'
    },
    refund: async (_row: unknown, outputs: { txid: string; vout: number }[]) => {
      calls.push(`ark.refund(${outputs.map((o) => `${o.txid}:${o.vout}`).join(',')})`)
      spend(outputs)
      return 'refund-ark-txid'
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

  const driver = betterSqliteDriver(':memory:')
  const store = await OnchainSendSwapStore.open(driver, clock)
  const network: Network = pick(['regtest', 'regtest', 'mutinynet'] as const)
  const gated = chance(0.3)
  const approval = async () => (calls.push('approval'), w.approve)
  const claimCollateral = chance(0.6) ? async () => (calls.push('collateral'), w.lockupOurs) : undefined
  const service = new OnchainSendSwapService({
    store,
    onchain,
    arkade,
    limits: { minSats: 1_000, maxSats: 1_000_000 },
    maxExposedSats: 1_000_000,
    totalCommitted: () => store.committedSats(),
    admission: new AdmissionControl(),
    network,
    signer,
    refundDestinationScript: REFUND_DESTINATION,
    now: clock,
    ...(claimCollateral ? { claimCollateral } : {}),
    ...(gated
      ? { approvalGate: async () => ((await approval()) ? { proceed: true } : { proceed: false, reason: 'held' }) }
      : {}),
  } as never)

  // Production's sweep swallows what it throws. A fault this harness injected there is still that tick's throw.
  let sweepFault: string | null = null
  service.onTickError = (_id, error) => {
    const text = error instanceof Error ? error.message : String(error)
    if (INJECTED_FAULT.test(text)) {
      sweepFault ??= text
    }
  }

  const quoted = await service.quote({
    paymentHash: PAYMENT_HASH,
    amountSats: pick([50_000, 50_000, 5_000]),
    payoutPubkey: hex.encode(new Uint8Array(32).fill(3)),
    refundAddress: REFUND_ADDRESS,
    clientRefundPubkey: hex.encode(keyBytes(10)),
    ...(isUnified
      ? {
          contractVersion: RFQ_UNIFIED_HTLC_V1,
          unifiedHtlc: { payoutPkScript: hex.encode(p2tr(keyBytes(3))), maxNetworkFeeSats: MAX_NETWORK_FEE_SATS },
        }
      : {}),
  } as never)
  if (!quoted.accepted) {
    await store.close()
    return { quoted: false, events, ticks, maxFundingsOut: 0 }
  }
  const swap = quoted.swap
  const id = swap.id
  const amount = swap.amountSats
  const fresh = () => store.get(id)

  const swaps = new OnchainSendRepository(driver, () => Timestamp.ofUnixSeconds(now))
  const chain: PayoutChain = {
    outputsAt: async () => (await onchain.findOutputs({ address: swap.onchainAddress })).map(withTxid),
    spendOf: async () => {
      const row = await fresh()
      const spend = await onchain.findSpend({
        txid: row.fundingTxid!,
        vout: row.fundingVout!,
        outputScript: hex.decode(row.onchainPkScript),
      })
      const isConfirmed = async (txid: string) => (await onchain.transactionOutcome(txid)) === 'confirmed'
      return spend === null ? null : htlcSpendOf(row, network, spend, isConfirmed)
    },
    fundingOutcome: async () => onchain.transactionOutcome((await fresh()).fundingTxid!),
    refundOutcome: async () => {
      const { outcome, txid } = await outcomeOfAny(onchain, trackedRefunds(await fresh()))
      return { outcome, txid: txid === null ? null : Txid.of(txid) }
    },
  }
  const wallet: PayoutWallet = {
    feeRate: async () => FeeRate.satsPerVbyte(await onchain.estimateFeeRate()),
    signFunding: async (htlc, feeRate) => {
      const request = {
        address: swap.onchainAddress,
        amountSats: htlc.payoutSats,
        feeRateSatPerVbyte: feeRate.toSatsPerVbyte(),
      }
      return fundingOutputOf((await onchain.signFunding(request)).tx, swap)
    },
    refundVsize: async () => estimateRefundTxVsize(refundOf(await fresh(), network, 0)),
    signRefund: async (_htlc, feeSats) => {
      const signed = await signOnchainRefundTx(buildOnchainRefundTx(refundOf(await fresh(), network, feeSats)), signer)
      return { tx: hex.encode(signed.extract()), txid: Txid.of(signed.id) }
    },
    outcome: (txid) => onchain.transactionOutcome(txid),
    broadcast: async (tx) => void (await onchain.broadcastRaw(tx)),
  }
  const sends: PayoutSends = {
    signedFunding: async () => {
      const row = await fresh()
      return row.fundingTx === null ? null : fundingOutputOf(row.fundingTx, row)
    },
    takeFundLease: () => store.claimFundLease(id, 'funding_onchain'),
    releaseFundLease: () => store.releaseFundLease(id),
    saveSignedFunding: (_id, funding) => store.recordFundingTx(id, funding.tx),
    latestRefund: async () => {
      const row = await fresh()
      if (trackedRefunds(row).length === 0) {
        return null
      }
      const feeRate = row.onchainRefundFeeRate === null ? null : FeeRate.satsPerVbyte(row.onchainRefundFeeRate)
      const sentAt = Timestamp.ofUnixSeconds(row.onchainRefundBroadcastAt ?? row.updatedAt)
      const txid = row.onchainRefundTxid === null ? null : Txid.of(row.onchainRefundTxid)
      return { txid, feeRate, sentAt }
    },
    saveRefund: async (_id, refund, replaced) => {
      if ((await fresh()).onchainRefundTxid !== (replaced?.txid ?? null)) {
        return false
      }
      const earlier = [...new Set(trackedRefunds(await fresh()))].filter((txid) => txid !== refund.txid)
      await store.patch(id, {
        onchain_refund_txid: refund.txid,
        onchain_refund_prior_txids: earlier.join(' '),
        onchain_refund_fee_rate: refund.feeRate.toSatsPerVbyte(),
        onchain_refund_broadcast_at: refund.sentAt.toUnixSeconds(),
      })
      return true
    },
  }
  const lockups: ClientLockups = {
    available: async () => (await arkade.findLockups(swap.pkScript)).map(fromToday),
    isClaimKeyCurrent: () => providerKeyCurrent(swap.providerPubkey, arkade.providerPubkey),
    canClaimExpiredBatch: () => network === 'regtest',
    refundOpensAt: async () => Timestamp.ofUnixSeconds(swap.refundLocktime),
    unilateralRefundDelay: () => Duration.seconds(rawDelaySeconds(swap.refundWithoutReceiverDelay)),
  }
  const spends: ClientLockupSpends = {
    isRefundOpen: async () => now >= swap.refundLocktime,
    isSpendProven: async () => (await arkade.lockupSpendEvidence(swap.pkScript)) === 'spent',
    displaced: async () => ({ unrolled: w.unrolled.map(({ txid, vout }) => `${txid}:${vout}`), swept: [] }),
    // The sweep's own test: a refund leaf with no timelock, or a locktime that has passed.
    canRefundNow: async () => swap.clientRefundPubkey !== null || swap.refundLocktime <= now,
    claim: async (_contract, outputs, preimage) => ({
      txid: Txid.of(await arkade.claim(covenantRowFor(await fresh()), outputs.map(toToday), preimage)),
      spent: boundedSpendInputs(outputs.map(toToday) as never, now).map(withTxid),
    }),
    uncollected: async (_contract, spentNow) => lockupLeftover(arkade, await fresh(), spentNow, null),
    finalizePendingClaim: async (_contract, preimage) =>
      arkade.finalizePendingClaim ? arkade.finalizePendingClaim(covenantRowFor(await fresh()), preimage) : null,
    isClaimedByUs: async () => {
      const row = await fresh()
      const outpoints = (await arkade.findLockupOutpoints?.(swap.pkScript)) ?? []
      const ours = outpoints.length > 0 && (await arkade.findClaimPreimage?.(outpoints, swap.paymentHash))
      return Boolean(ours) && row.lockupOutpoints !== null && (await lockupLeftover(arkade, row, [], null)).length === 0
    },
    refund: async (_contract, outputs) => ({
      txid: Txid.of(await arkade.refund(covenantRowFor(await fresh()), outputs.map(toToday))),
      spent: boundedSpendInputs(outputs.map(toToday) as never, now).map(withTxid),
    }),
  }
  const gates: FillGates = {
    isApproved: async () => !gated || approval(),
    takeDeposit: async () => claimCollateral === undefined || claimCollateral(),
  }
  const operator: OperatorTerms = {
    boardingExitDelay: async () =>
      w.boardingExitDelay === undefined
        ? BoardingExitDelay.unusable()
        : BoardingExitDelay.ofSeconds(w.boardingExitDelay),
  }
  const to = new ToOnchainHtlc({ htlc: async () => htlcOf(await fresh(), network) }, chain, wallet, sends, operator)
  const settings = {
    maxLockupOutputs: MAX_LOCKUP_SPEND_INPUTS,
    maxLockupWait: Duration.seconds(DEFAULT_ONCHAIN_LOCKUP_TIMEOUT),
    isExpiryRequired: false,
    cover: Cover.PlainOutputs,
    neededUntil: (it: Parameters<typeof to.depositNeededUntil>[0]) => to.depositNeededUntil(it),
  }
  const from = new FromArkadeLockup({ contract: async () => contractOf(await fresh()) }, lockups, settings, spends)
  const model = new SwapService([new RouteLegs(ONCHAIN_SEND, { from, to }, gates)], swaps)

  const tickOf: Record<Side, () => Promise<unknown>> = {
    [Side.Today]: async () => {
      await service.tick(id)
      await service.refundSweep()
    },
    [Side.Model]: async () => {
      for (let pass = 0; pass < MAX_PASSES_A_TICK; pass++) {
        const before = await fresh()
        const { hasMoved } = await model.advance(SwapId.of(id), Timestamp.ofUnixSeconds(now))
        const isSweep = before.state === 'refused'
        if (isSweep || (!hasMoved && JSON.stringify(await fresh()) === JSON.stringify(before))) {
          return
        }
      }
      throw new Error(`seed ${seed}: still changing after ${MAX_PASSES_A_TICK} passes`)
    },
  }

  // The fake chain draws random txids, so each long hex string is named by the order it first shows up.
  const names = new Map<string, string>()
  const clean = (text: string): string =>
    text.replaceAll(id, 'ID').replace(/[0-9a-f]{64,}/g, (found) => {
      if (!names.has(found)) {
        names.set(found, `H${names.size}`)
      }
      return names.get(found)!
    })
  const cleaned = (columns: Columns): Columns =>
    Object.fromEntries(
      Object.entries(columns).map(([column, value]) => [column, typeof value === 'string' ? clean(value) : value]),
    )

  const fundLockup = () => {
    const expiresAt = pick([
      undefined,
      undefined,
      now + 600,
      swap.htlcLocktime + 4 * 3_600,
      swap.htlcLocktime + 400 * 3_600,
    ])
    const out = (txid: string, value: number, extra: object = {}) => ({
      txid,
      vout: 0,
      value,
      ...(expiresAt ? { expiresAt } : {}),
      ...extra,
    })
    w.lockups = pick([
      () => [out('lock', amount)],
      () => [out('lock', amount)],
      () => [out('lock', amount)],
      () => [out('lock', amount + 1)],
      () => [out('lock', amount - 1)],
      () => [out('lock-a', amount - 1_000), out('lock-b', 1_000)],
      () => Array.from({ length: 17 }, (_, i) => out(`lock-${i}`, i === 0 ? amount - 16 : 1)),
      () => [out('lock', amount, { assets: [{ assetId: 'aa', amount: 1n }] })],
      () => [out('lock', amount - 500), out('asset', 500, { assets: [{ assetId: 'aa', amount: 1n }] })],
    ])()
  }
  const witnessFor = () =>
    pick([
      [new Uint8Array(64), P],
      [new Uint8Array(64), P],
      [new Uint8Array(64), new Uint8Array(32).fill(1)],
      [new Uint8Array(64)],
      [],
    ])
  const sql = (statement: string) => driver.exec(statement)

  const moves: [number, string, () => void | Promise<void>][] = [
    [30, 'tick', () => {}],
    [5, 'clock', () => void (now += pick([1, 30, 60, 300, 600, 899, 900, 901, 1_199, 1_200, 1_201, 3_600]))],
    [2, 'clockToLockupTimeout', () => void (now = Math.max(now, swap.createdAt + 15 * MIN + pick([-1, 0, 1])))],
    [3, 'clockToHtlc', () => void (now = Math.max(now, swap.htlcLocktime + 90 * MIN + pick([-1, 0, 1, 600, 3_600])))],
    [
      2,
      'clockToRefund',
      () => void (now = Math.max(now, swap.refundLocktime + pick([-90 * MIN - 1, -90 * MIN, -3_600, -1, 0, 1]))),
    ],
    [6, 'fundLockup', fundLockup],
    [2, 'lockupGone', () => void ((w.gone = [...w.gone, ...w.lockups]), (w.lockups = []), (w.spent = chance(0.5)))],
    [1, 'unrollLockup', () => void ((w.unrolled = [...w.unrolled, ...w.lockups]), (w.lockups = []))],
    [2, 'claimSeen', () => void (w.claimSeen = pick([P, P, null, new Uint8Array(32).fill(1)]))],
    [1, 'pendingClaim', () => void (w.pendingClaim = pick(['none', 'txid', 'throw']))],
    [1, 'approve', () => void (w.approve = !w.approve)],
    [1, 'lockupTaken', () => void (w.lockupOurs = !w.lockupOurs)],
    [1, 'rotateKey', () => void (w.providerPubkey = hex.encode(keyBytes(pick([7, 42]))))],
    [3, 'mine', () => realOnchain.mineBlocks(pick([1, 1, 6]))],
    [
      3,
      'clientClaims',
      async () => {
        // Drawn whatever the row holds: both sides must meet the same events after this one.
        const witness = witnessFor()
        const row = await fresh()
        if (row.fundingTxid === null || row.fundingVout === null) {
          return
        }
        try {
          realOnchain.spendClaim(row.fundingTxid, row.fundingVout, witness)
        } catch {}
      },
    ],
    [
      1,
      'dropFunding',
      async () => {
        const row = await fresh()
        if (row.fundingTxid) {
          realOnchain.dropFromMempool(row.fundingTxid)
        }
      },
    ],
    [1, 'feeRate', () => realOnchain.setFeeRate(pick([1, 5, 50, 400, 100_000]))],
    [
      1,
      'strayPayout',
      () =>
        void realOnchain.receiveExternal({ address: swap.onchainAddress, amountSats: pick([swap.payoutSats, 330]) }),
    ],
    [
      2,
      'throwOnce',
      () =>
        void w.throwOnce.add(
          pick([
            'findSpendWitness',
            'transactionOutcome',
            'estimateFeeRate',
            'signFunding',
            'broadcastRaw',
            'findOutputs',
            'findLockups',
          ]),
        ),
    ],
    [1, 'outcomeMode', () => void (w.outcome = pick(['real', 'real', 'unknown', 'mempool', 'confirmed']))],
    [1, 'evidenceMode', () => void (w.evidence = pick(['real', 'spent', 'unspent', 'unknown']))],
    [1, 'claimMode', () => void (w.claim = pick(['ok', 'throw']))],
    [
      2,
      'corrupt',
      () =>
        sql(
          pick([
            `UPDATE send_onchain_swap SET funding_txid = NULL`,
            `UPDATE send_onchain_swap SET funding_txid = NULL, funding_tx = NULL`,
            `UPDATE send_onchain_swap SET funding_vout = NULL`,
            `UPDATE send_onchain_swap SET fund_started_at = ${now - pick([5, 1_199, 1_200, 5_000])}`,
            `UPDATE send_onchain_swap SET fund_started_at = NULL`,
            `UPDATE send_onchain_swap SET state = 'funded'`,
            `UPDATE send_onchain_swap SET state = 'funding_onchain'`,
            `UPDATE send_onchain_swap SET state = 'awaiting_claim'`,
            `UPDATE send_onchain_swap SET state = 'refunding_onchain'`,
            `UPDATE send_onchain_swap SET state = 'refused'`,
            `UPDATE send_onchain_swap SET onchain_refund_txid = NULL, onchain_refund_prior_txids = ''`,
          ]),
        ),
    ],
  ]
  const refundDelay = swap.htlcRefundDelay ?? 0
  const changeBoardingDelay = () =>
    void (w.boardingExitDelay = pick([
      BOARDING_EXIT_DELAY,
      refundDelay,
      refundDelay + BIP68_UNIT,
      refundDelay + BIP68_UNIT,
      refundDelay + 1,
      MAX_BIP68_SECONDS + BIP68_UNIT,
      undefined,
    ]))
  // A refund anyone may send: it pays our script on Bitcoin, or shows the refund leaf and pays us within Arkade.
  const refundByAnyone = async () => {
    const isOnBitcoin = chance(0.7)
    const row = await fresh()
    if (row.fundingTxid === null || row.fundingVout === null || !row.unifiedHtlc) {
      return
    }
    const [leaf] = onchainHtlcOf(row, network).covenantRefundScripts
    const pays = [{ pkScript: hex.decode(row.unifiedHtlc.refundPkScript), valueSats: row.payoutSats }]
    realOnchain.spendClaim(row.fundingTxid, row.fundingVout, [leaf!, new Uint8Array(33)], isOnBitcoin ? pays : [])
  }
  if (isUnified) {
    moves.push([2, 'boardingDelay', changeBoardingDelay], [2, 'refundByAnyone', refundByAnyone])
  }
  const total = moves.reduce((sum, [weight]) => sum + weight, 0)
  const choose = () => {
    let at = rand() * total
    for (const move of moves) {
      if ((at -= move[0]) < 0) {
        return move
      }
    }
    return moves[0]!
  }
  if (chance(0.85)) {
    w.lockups = [{ txid: 'lock', vout: 0, value: amount }]
    events.push('funded at start')
  }
  if (isUnified && chance(0.4)) {
    changeBoardingDelay()
    events.push('boardingDelay@0')
  }

  const fundingsOut = async (): Promise<number> => {
    const outcomes = await Promise.all([...w.fundings.values()].map((txid) => realOnchain.transactionOutcome(txid)))
    return outcomes.filter((outcome) => outcome !== 'unknown').length
  }
  const htlcSpend = async () => {
    const row = await fresh()
    if (row.fundingTxid === null || row.fundingVout === null) {
      return null
    }
    const outpoint = { txid: row.fundingTxid, vout: row.fundingVout, outputScript: hex.decode(row.onchainPkScript) }
    return realOnchain.findSpend(outpoint)
  }
  type OutcomeOf = (txid: string) => Promise<string>
  const onChain: OutcomeOf = (txid) => realOnchain.transactionOutcome(txid)
  const toNode: OutcomeOf = async (txid) => (w.outcome === 'real' ? onChain(txid) : w.outcome)
  // Read from the chain, not the row: a hand can wipe the refund a row names, and the HTLC stays refunded.
  const isRefundedByAnyone = async (outcomeOf: OutcomeOf): Promise<boolean> => {
    const spend = await htlcSpend()
    if (spend === null) {
      return false
    }
    const isConfirmed = async (txid: string) => (await outcomeOf(txid)) === 'confirmed'
    return (await htlcSpendOf(await fresh(), network, spend, isConfirmed)).refundToUs?.confirmed === true
  }
  let maxFundingsOut = 0
  try {
    for (let step = 0; step < STEPS; step++) {
      const [, name, apply] = choose()
      if (name !== 'tick') {
        const failed = await Promise.resolve()
          .then(apply)
          .then(
            () => '',
            () => ' failed',
          )
        events.push(`${name}${failed}@${ticks.length}`)
        continue
      }
      calls = []
      const loaded = cleaned(viewOf(await fresh()))
      const faults = [...w.throwOnce].sort().join()
      const refunds = trackedRefunds(await fresh())
      const shownToNode = await Promise.all(refunds.map(toNode))
      const isRefundConfirmedToNode = shownToNode.includes('confirmed') || (await isRefundedByAnyone(toNode))
      // A node made to call every transaction confirmed shows a refund neither side can tell from a real one.
      const isRefundShown =
        isRefundConfirmedToNode ||
        (await outcomeOfAny(realOnchain, refunds)).outcome === 'confirmed' ||
        (await isRefundedByAnyone(onChain))
      const isFundingOut = (await fundingsOut()) > 0 && !isRefundShown
      const parked = (service as unknown as { unknownLockups: Map<string, { until: number }> }).unknownLockups.get(id)
      const isSetAside = parked !== undefined && parked.until > now
      const started = await fresh()
      const spentBy = (await htlcSpend())?.txid
      const isSpentByUnnamed = spentBy !== undefined && !refunds.includes(spentBy)
      const isFreshlyWritten = now - started.updatedAt < CLIENT_LOCKUP_RELEASE_DELAY_SECONDS
      const named = [started.fundingTxid, ...trackedRefunds(started)].filter((txid) => txid !== null)
      const chain = (await Promise.all(named.map((txid) => realOnchain.transactionOutcome(txid)))).join(',')
      const at = (outputs: readonly { txid: string; vout: number }[]) =>
        outputs.map((o) => `${o.txid}:${o.vout}`).join(' ')
      // What stands at the HTLC address, spent or not: a side that never sent a funding reads another chain.
      const atAddress = await realOnchain.findOutputs({ address: swap.onchainAddress })
      const outputScript = hex.decode(started.onchainPkScript)
      const spends = await Promise.all(atAddress.map((output) => realOnchain.findSpend({ ...output, outputScript })))
      const payouts = `${atAddress.length} paid, ${spends.filter((spend) => spend !== null).length} spent`
      const world = `${chain}|${at(w.lockups)}|${at(w.gone)}|${at(w.unrolled)}|${payouts}`
      const message = (error: unknown) => clean(String(error instanceof Error ? error.message : error))
      sweepFault = null
      const thrown = await tickOf[sideAt(drive, ticks.length)]().then(() => null, message)
      const threw = thrown ?? (sweepFault === null ? null : clean(sweepFault))
      const moving = calls.filter((call) => MOVES_MONEY.test(call)).map(clean)
      maxFundingsOut = Math.max(maxFundingsOut, await fundingsOut())
      ticks.push({
        at: now - START,
        calls: moving,
        threw,
        loaded,
        row: cleaned(viewOf(await fresh())),
        isFundingOut,
        isSetAside,
        isFreshlyWritten,
        isRefundConfirmedToNode,
        isSpentByUnnamed,
        world,
        faults,
      })
    }
    return { quoted: true, events, ticks, maxFundingsOut }
  } finally {
    await store.close()
  }
}
