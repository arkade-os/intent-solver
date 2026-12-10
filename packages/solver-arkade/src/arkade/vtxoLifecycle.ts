/**
 * Keeping the solver's own Arkade coins alive, and its escrow visible.
 *
 * Every other Arkade module here is about ONE SWAP's money. This one is about the
 * solver's OWN: the balance it claims swap proceeds into (`send/arkadeOps.ts`) and
 * funds receive-leg lockups out of (`receive/arkadeOps.ts`). Those are ordinary
 * VTXOs with an ordinary batch expiry, and until this module existed nothing renewed
 * them, recovered them, or even read them. A solver left running long enough walked
 * its whole float into expiry, where the only way out is a unilateral exit this
 * service does not implement.
 *
 * Two jobs, and the distinction between them is the entire design:
 *
 * - **Renewal** re-settles coins that are approaching expiry. It selects
 *   through `getSpendableVtxos`, which is GATED: a contract whose handler
 *   answers `isGenericallySpendable: false` is excluded. `vhtlc-v2` answers
 *   exactly that, so registering a lockup PROTECTS it from renewal rather than
 *   exposing it. Escrow must never be renewed — moving it would pull the
 *   lockup out from under a counterparty still entitled to claim it.
 *
 *   Renewal settles its snapshot MINUS whatever a funding has pinned: `cli.ts`
 *   subtracts {@link ArkadeContext.reservations} from the candidate read before this
 *   module sees it. Without that, `settle` and `sendBitcoin` are two independent
 *   spenders of one float and arkd resolves the collision by failing one of them;
 *   when the loser is a funding, a swap dies for no reason. ArkLabsHQ/coinflip hit
 *   this as a P0.
 *
 *   The pin is only enforceable because funding NAMES its inputs, which is why
 *   `receive/arkadeOps.ts` selects explicitly through {@link selectLockupFunding}
 *   rather than calling `wallet.send`.
 *
 *   That selection carries the other half. A VTXO created by an offchain send stays
 *   in its parent's batch, so a lockup inherits the batch expiry of whatever funded
 *   it — and the SDK's `selectVirtualCoins` sorts SOONEST-EXPIRY-FIRST, because for
 *   an ordinary send spending a near-expiry coin is how you avoid losing it. For
 *   escrow that is inverted: it would hand the lockup the worst available parent, the
 *   gate above then forbids renewal from re-anchoring it, and the guard below holds
 *   recovery back until CLTV. So funding takes the LATEST-expiring coins that outlive
 *   `MAX_REFUND_HORIZON` and refuses rather than minting escrow that cannot survive
 *   its own swap.
 *
 *   NOTE: the inheritance step is inferred from the Arkade model and from
 *   `toBatchExpiry` reading indexer state, not observed. Confirm by funding a lockup
 *   on regtest from a coin of known batch expiry and reading the child's
 *   `virtualStatus.batchExpiry`. If it is wrong the expiry rule is merely
 *   unnecessary — it only ever declines to spend — and the pin still stands.
 *
 * - **Recovery** re-registers already-swept or expired coins into a fresh
 *   batch. It selects through the UNGATED `getVtxos`, so the gate does NOT
 *   exclude a lockup here, and it sweeps everything recoverable into ONE
 *   settlement with no timelock awareness of any kind. That combination is why
 *   {@link runVtxoLifecycle} refuses to call it blind — see the guard below.
 *
 * **Registration is what makes a lockup visible at all.** `getVtxos` and
 * `getSpendableVtxos` both read a CONTRACT SNAPSHOT (`filterSnapshotVtxos` flat-maps
 * the registered contracts' own VTXOs), so an unregistered lockup is not merely
 * ungated, it is absent. It cuts both ways: before registration the solver's lockups
 * were invisible to recovery and therefore safe from it by accident; registering them
 * buys the gate, the balance accounting and a recovery path for a swept lockup, and
 * in the same stroke arms the untimelocked sweep above. The guard is the price of the
 * visibility, not an optional extra.
 */

import {
  ArkAddress,
  ArkadeContractHandler,
  canRecoverOnchain,
  contractHandlers,
  Estimator,
  VHTLCV2ContractHandler,
  type CreateContractParams,
  type IntentFeeConfig,
  type OffchainInput,
} from '@arkade-os/sdk'
import { splitRenewalOutputs, MAX_SPLIT_OUTPUTS, type PoolRung } from './vtxoPool.js'
import { hex } from '@scure/base'
import type { CovenantSwapScript } from './covenant.js'
import { assertCovenantScriptRow, type CovenantScriptRow } from './covenantRow.js'
import type { CorridorReaderSet } from '@arkade-os/solver-core/core/corridor.js'
import { messageOf } from '@arkade-os/solver-core/util/poll.js'

/**
 * The contract type a swap lockup registers as.
 *
 * `vhtlc-v2` and not `vhtlc`: the two versions build different script bytes
 * for identical keys, this corridor's extended covenant wraps `ScriptV2`, and
 * a registration is refused outright unless the stored params re-derive the
 * exact pkScript the row claims. V1 would also answer
 * `isGenericallySpendable: true`, which would put live escrow back into
 * generic selection — the opposite of what registering it is for.
 */
export const LOCKUP_CONTRACT_TYPE = 'vhtlc-v2'
const ARKADE_HTLC_CONTRACT_TYPE = 'solver-arkade-htlc'
export const LOCKUP_CONTRACT_TYPES = [LOCKUP_CONTRACT_TYPE, ARKADE_HTLC_CONTRACT_TYPE]

const unifiedHtlcHandler: typeof ArkadeContractHandler = {
  ...ArkadeContractHandler,
  type: ARKADE_HTLC_CONTRACT_TYPE,
  deriveTapscripts(script) {
    const path = script.functionByName('refundWithoutReceiver')
    if (!path) throw new Error('UnifiedHTLC is missing its sender refund leaf')
    return {
      forfeitTapLeafScript: path.tapLeafScript,
      proofTapLeafScript: path.tapLeafScript,
      tapTree: script.encode(),
      operatorKeyTweaks: script.operatorKeyTweaks(path),
    }
  },
  assertSpendableNow(script, contract, context) {
    const refund = script.functionByName('refundWithoutReceiver')?.tapLeafScript
    const paths = ArkadeContractHandler.getSpendablePaths!(script, contract, context)
    if (!context.walletDescriptor || !paths.some((path) => path.leaf === refund)) {
      throw new Error(`UnifiedHTLC ${contract.script} requires its sender and a mature refund locktime`)
    }
  },
}
if (!contractHandlers.get(ARKADE_HTLC_CONTRACT_TYPE)) contractHandlers.register(unifiedHtlcHandler)

/** Names these rows in an operator's contract listing; carries no behaviour. */
export const LOCKUP_CONTRACT_LABEL = 'Lightning swap lockup'

/** Distinguishes our rows from any other consumer's in the same wallet. */
export const LOCKUP_CONTRACT_KIND = 'lnswap-lockup'

/**
 * The registration for a lockup. The params come from the script's own
 * `vhtlcOptions` rather than being rebuilt from the row, so the row this was
 * derived from and the contract that gets stored cannot disagree.
 */
export const lockupContractRegistration = (script: CovenantSwapScript, address: string): CreateContractParams => {
  const htlc = script.unifiedHtlc
  return {
    type: htlc ? ARKADE_HTLC_CONTRACT_TYPE : LOCKUP_CONTRACT_TYPE,
    params: htlc
      ? unifiedHtlcHandler.serializeParams({
          program: htlc.program,
          args: htlc.args,
          operatorKey: htlc.keys.operatorKey,
        })
      : VHTLCV2ContractHandler.serializeParams(script.vhtlcOptions),
    script: hex.encode(script.pkScript),
    address,
    label: LOCKUP_CONTRACT_LABEL,
    // Belt-and-braces. `vhtlc-v2`'s handler hardcodes `isGenericallySpendable:
    // false` and never consults metadata, so this changes nothing today; it is
    // written so that a row re-typed to a metadata-driven handler (`arkade`
    // reads exactly this key) cannot silently become spendable.
    metadata: { genericallySpendable: false, kind: LOCKUP_CONTRACT_KIND },
  }
}

/**
 * The lockups the SDK cannot get out of its own way for, read out of the
 * REGISTERED contracts — the inverse of {@link lockupContractRegistration}.
 * Live rows cannot name them: retirement needs `!live && !funded` and a swept
 * output has no terminal spend, so a TERMINAL send leg stays registered.
 *
 * ONLY the not-ours ones, or this over-blocks: `recoverVtxos` drops an input
 * its contract refuses and keeps the batch, and `assertVhtlcSpendableNow`
 * refuses only a pre-CLTV lockup whose wallet is the `sender` — ours. The
 * trader-sender leaf it never refuses is the one we can never sign.
 *
 * Every entry is `refundable: false`, so its `refundLocktime` is never
 * compared — only the immature arm reads the clock. An unreadable row is
 * skipped and said, not blocked: blocking would wedge recovery with no remedy.
 */
export const registeredLockupDeadlines = (
  contracts: readonly { script: string; type?: string; params: Record<string, string> }[],
  solverPubkey: string,
  log: (line: string) => void = () => {},
): LockupDeadline[] => {
  const deadlines: LockupDeadline[] = []
  for (const contract of contracts) {
    if (!contract.type || !LOCKUP_CONTRACT_TYPES.includes(contract.type)) continue
    try {
      const params =
        contract.type === ARKADE_HTLC_CONTRACT_TYPE
          ? ArkadeContractHandler.deserializeParams(contract.params).args
          : VHTLCV2ContractHandler.deserializeParams(contract.params)
      if (!(params.sender instanceof Uint8Array)) throw new Error('missing lockup sender')
      if (hex.encode(params.sender) === solverPubkey) continue
      deadlines.push({
        script: contract.script,
        refundLocktime: Number(params.refundLocktime),
        refundable: false,
      })
    } catch (error) {
      log(`registered lockup ${contract.script} cannot be read, recovery is unguarded for it: ${messageOf(error)}`)
    }
  }
  return deadlines
}

/**
 * Every live lockup across every REGISTERED corridor, as rows `covenantScriptFromRow` rebuilds.
 * Takes the READER set, never `Services.corridors`: a switched-off corridor keeps its store and
 * its in-flight lockups, which still need registering — an unregistered lockup is invisible to
 * `getVtxos`, so it loses the renewal gate and the recovery path.
 */
export const liveLockupRows = async (
  corridors: CorridorReaderSet,
  log: (line: string) => void = () => {},
): Promise<CovenantScriptRow[]> => {
  const mute: string[] = []
  const readers: { pair: string; rows: Promise<readonly unknown[]> }[] = []
  for (const corridor of corridors) {
    if (!corridor.liveLockups) {
      mute.push(corridor.descriptor.pair)
      continue
    }
    readers.push({ pair: corridor.descriptor.pair, rows: corridor.liveLockups() })
  }
  const loaded = await Promise.all(
    readers.map(async ({ pair, rows: pending }) => {
      const parsed: CovenantScriptRow[] = []
      for (const row of await pending) {
        // Checked, not cast. `liveLockups` is typed `readonly unknown[]` so core
        // need not name this row, and a plugged-in corridor is third-party code:
        // a cast would carry a malformed row into `covenantScriptFromRow` and
        // build a wrong script from it. See `assertCovenantScriptRow`.
        parsed.push(assertCovenantScriptRow(row, pair))
      }
      return parsed
    }),
  )
  const rows = loaded.flat()
  const answered = readers.map((reader) => reader.pair)
  // A non-empty set in which NOTHING answered is a wiring fault, not an idle
  // solver: every built-in corridor supplies `liveLockups`, so the only way to
  // get here is a set assembled wrong. Returning [] would report every contract
  // as no longer live, and that is what drives retirement — so it stops instead.
  if (corridors.size > 0 && answered.length === 0) {
    throw new Error(`no corridor supplied live lockups across ${corridors.size} registered corridor(s)`)
  }
  // PARTIAL silence is the case the throw above cannot see, and it is the
  // dangerous one. If one corridor answers, `answered.length` is non-zero and
  // the guard passes — so a second corridor that holds real lockups and simply
  // omits `liveLockups` has them dropped from this list silently. They then
  // lose renewal protection and their recovery path, which is capital, not
  // display.
  //
  // It cannot throw: a corridor with no Arkade lockups to report is entitled to
  // omit the method, and this layer cannot tell the two apart — only the
  // operator who wired the set can. So it names them and leaves the judgement
  // where the knowledge is.
  if (answered.length > 0 && mute.length > 0) {
    log(
      `live lockups: ${mute.length} of ${corridors.size} corridors do not implement liveLockups (${mute.join(', ')}) — ` +
        'any of them that funds Arkade lockups has no renewal protection and no recovery path for them',
    )
  }
  return rows
}

/** The slice of a VTXO the guard needs: which script it sits at. */
export interface LifecycleVtxo {
  txid: string
  vout: number
  /** pkScript hex — what ties a coin back to the contract it belongs to. */
  script: string
  /**
   * `canRecoverOnchain` said yes, rather than the coin being in this set only
   * as {@link recoverableVtxosFrom}'s height-expiry guess. `undefined` counts
   * as confirmed: absent information must not switch a block off.
   */
  confirmedRecoverable?: boolean
}

/** A registered lockup and the deadline its recovery must wait for. */
export interface LockupDeadline {
  /** pkScript hex. */
  script: string
  /**
   * Absolute refund deadline: unix seconds, or a HEIGHT on a block-typed arkd. Only the
   * `immature` arm of `runVtxoLifecycle` compares it, as seconds — see SECONDS ONLY there.
   */
  refundLocktime: number
  /**
   * Whether this wallet holds the lockup's `sender` key. `vhtlc-v2` stamps the
   * `refundWithoutReceiver` leaf (client + server) on every VTXO role-blind, so a
   * send-leg lockup can never be recovered by us and would fail `recoverVtxos`'
   * all-or-nothing batch on every pass. `undefined` means no opinion: CLTV only.
   */
  refundable?: boolean
}

/**
 * The server's intent-fee policy and the limits a renewal has to price against.
 *
 * Straight off `ArkProvider.getInfo()`. Every field is operator policy, not
 * protocol constant: two servers on the same network can and do differ.
 */
export interface RenewalPolicy {
  /** CEL programs pricing each input and output. See {@link renewExpiringVtxos}. */
  intentFee: IntentFeeConfig
  /** Per-output ceiling; `-1n` means no limit. */
  vtxoMaxAmount: bigint
  /** Below this an output is unspendable, so a renewal producing one is pointless. */
  dust: bigint
}

/** The slice of a spendable coin a renewal has to read to price and schedule it. */
export interface RenewableVtxo {
  value: number
  /** When the coin was minted — the fee policy may price by age. */
  createdAt: Date
  /** Batch expiry as a timestamp, when the coin carries one. */
  expiresAt?: Date
  /** Batch expiry as a block height, for coins denominated that way. */
  expiresAtHeight?: number
  /** Already swept by the server, so it prices as `recoverable` rather than `vtxo`. */
  isSwept?: boolean
}

/**
 * The wallet reads and writes a renewal needs, shaped for injection.
 *
 * Deliberately four narrow callbacks rather than a wallet: the whole point of
 * this module is that its dependencies can be driven by a test, and a real
 * settlement is the one thing a unit test must never perform.
 */
export interface RenewVtxoDeps<V extends RenewableVtxo> {
  /** `ArkProvider.getInfo()`, narrowed to what pricing needs. */
  serverInfo(): Promise<RenewalPolicy>
  /**
   * Renewal candidates: the GATED near-expiry read
   * (`IVtxoManager.getExpiringVtxos`). Gated is load-bearing — it is what keeps
   * live escrow out of renewal; see this module's header.
   */
  expiringVtxos(): Promise<readonly V[]>
  /** Where the renewed output lands — the solver's own address. */
  destination(): Promise<string>
  /** `IWallet.settle`: several outputs, so a renewal hands the float back already split. @see splitRenewalOutputs */
  settle(inputs: readonly V[], outputs: readonly { address: string; amount: bigint }[]): Promise<string>
  /**
   * The pool shape a renewal should carve its proceeds into.
   *
   * Optional: absent means one output, unless the batch is past the ceiling.
   */
  poolTarget?: readonly PoolRung[]
  /** Folded into `VtxoLifecycleReport.failures`, where the all-refused case throws. */
  warn?(message: string): void
  /** Wall clock, unix MILLISECONDS. Injected so a test can place the deadline. */
  nowMs(): number
}

/**
 * Inputs per settlement, mirroring the SDK's own `MAX_VTXOS_PER_SETTLEMENT`.
 *
 * Copied rather than imported because the SDK does not export it. Being stale
 * here is a deferral, not a loss: the overflow is renewed on the next pass.
 */
const MAX_VTXOS_PER_SETTLEMENT = 50

/**
 * How long before batch expiry a coin becomes worth renewing, matching the
 * SDK's `DEFAULT_RENEWAL_CONFIG.thresholdMs`.
 *
 * Only ever an upper bound — {@link renewalThresholdMs} caps it against the
 * coin's own batch lifetime.
 */
export const RENEWAL_THRESHOLD_MS = 3 * 24 * 60 * 60 * 1000

/**
 * Batch expiry as the FEE PROGRAMS are fed it — never as a clock.
 *
 * Multiplying a height by 1000 is dimensionally meaningless, but it is exactly
 * what the SDK's `toBatchExpiry` does, and `toOffchainInputFeeParams` hands
 * that number to the operator's CEL program. The server evaluates the same
 * program over its own copy, so matching it is what keeps our price and the
 * server's identical. Deliberately matched rather than corrected: correcting it
 * here would silently price against a different expiry than the server uses.
 *
 * Only {@link offchainInputFeeParams} and the ordering may use this. Anything
 * comparing against wall-clock time wants {@link scheduleExpiryMs}, which is a
 * different question with a different right answer.
 */
const batchExpiryMs = (vtxo: RenewableVtxo): number | undefined => {
  if (vtxo.expiresAt !== undefined) return vtxo.expiresAt.getTime()
  if (vtxo.expiresAtHeight !== undefined) return vtxo.expiresAtHeight * 1000
  return undefined
}

/**
 * Batch expiry as a WALL-CLOCK instant, for scheduling — `undefined` for a
 * height-denominated coin: a height is not a time without a chain tip, and the
 * SDK's own `isVtxoExpiringSoon` answers the same. Never `expiresAtHeight * 1000`
 * here: that lands in 1970, reads every such coin as expired by decades, and
 * disables the treadmill cap in {@link renewalThresholdMs}.
 */
const scheduleExpiryMs = (vtxo: RenewableVtxo): number | undefined => vtxo.expiresAt?.getTime()

/**
 * The renewal threshold actually applied to one coin: {@link RENEWAL_THRESHOLD_MS},
 * capped at HALF that coin's own batch lifetime.
 *
 * The cap is not a refinement, it is what stops a fee treadmill. A renewal
 * costs the operator's intent fee every time it runs (1% of each input on the
 * corridor's regtest stack), and it mints a coin with a FRESH full lifetime. So
 * whenever the flat threshold exceeds the batch lifetime — which it does by
 * more than 40x on a stack with a 6144-second expiry against the SDK's 3-day
 * default — the coin renewal just minted is instantly due again, and the float
 * is re-settled on every pass until the fees eat it. That is strictly worse
 * than the expiry this module exists to prevent, and it is invisible until
 * renewal starts working, which is why it lands in the same change.
 *
 * Half is the largest cap with that property: a coin one tick past renewal has
 * its whole lifetime left, which is always more than half of it, so a
 * successful renewal cannot immediately re-trigger. Taking less would only
 * shrink the retry window for no further benefit. Where the flat threshold is
 * already the smaller number — a mainnet-shaped four-week batch against three
 * days — this changes nothing at all.
 */
export const renewalThresholdMs = (vtxo: RenewableVtxo): number => {
  const expiry = scheduleExpiryMs(vtxo)
  if (expiry === undefined) return RENEWAL_THRESHOLD_MS
  const lifetime = Math.max(0, expiry - vtxo.createdAt.getTime())
  return Math.min(RENEWAL_THRESHOLD_MS, lifetime / 2)
}

/**
 * Whether a coin is close enough to its batch expiry to be worth the fee.
 *
 * A coin with no expiry at all is never due: nothing is going to strand it, so
 * paying to re-mint it would be pure loss.
 *
 * A HEIGHT-denominated coin is always due — a decision, not an artifact of the
 * arithmetic. It cannot be scheduled ({@link scheduleExpiryMs} explains why a height
 * is not a time), so the only question is which way to fail, and that follows from
 * which of these coins can reach here. `expiringVtxos` is the SDK's GATED near-expiry
 * read, filtered on `isVtxoExpiringSoon(...) || canRecoverOnchain(...) ||
 * isSubdust(...)`. The near-expiry arm reads `normalizeVtxo(vtxo).expiresAt` and
 * returns false without one, so it never surfaces a height-denominated coin on
 * APPROACH to expiry — the state in which renewing early would be the waste. What can
 * surface one is `canRecoverOnchain` (already swept or already past expiry) and
 * `isSubdust`. Renewing the first two at once is right; deferring them stalls until
 * they strand, because treating them as not-due hands them to `recoverVtxos` and its
 * zero-fee defect. A subdust coin drops out at the dust check below instead.
 *
 * The fee treadmill the cap guards against needs a coin re-selected pass after pass,
 * and none of these are: a renewal mints a coin that is neither swept nor past expiry
 * nor subdust, so it drops straight back out of the gated read.
 */
export const isRenewalDue = (vtxo: RenewableVtxo, nowMs: number): boolean => {
  const expiry = scheduleExpiryMs(vtxo)
  if (expiry === undefined) return vtxo.expiresAtHeight !== undefined
  return expiry - nowMs <= renewalThresholdMs(vtxo)
}

/** The fee-program inputs a coin contributes, mirroring the SDK's `toOffchainInputFeeParams`. */
export const offchainInputFeeParams = (vtxo: RenewableVtxo): OffchainInput => {
  const expiry = batchExpiryMs(vtxo)
  return {
    amount: BigInt(vtxo.value),
    type: vtxo.isSwept ? 'recoverable' : 'vtxo',
    // The SDK passes zero here too: the intent fee prices the coin, not the
    // witness that will spend it.
    weight: 0,
    birth: vtxo.createdAt,
    expiry: expiry === undefined ? undefined : new Date(expiry),
  }
}

/**
 * Renew the solver's expiring float, paying the operator's intent fee.
 *
 * **Why this exists instead of `IVtxoManager.renewVtxos`.** NOT the fee any more
 * — that defect is fixed upstream in `@arkade-os/sdk@0.4.70`, `recoverVtxos`
 * too. Two things still keep it, and switching gives up each silently:
 *
 *  - THE RESERVATION FILTER. `expiringVtxos` arrives already filtered against
 *    the ledger; funding and renewal are two spenders of one float and arkd
 *    kills whichever loses. `renewVtxos` selects for itself, unexcludable.
 *  - THE TREADMILL CAP. {@link renewalThresholdMs} is per coin; one flat
 *    `thresholdSeconds` re-settles a short-expiry float until fees eat it.
 *
 * Throws rather than returning a status, so {@link runVtxoLifecycle}'s classification
 * keeps working unchanged: the two "nothing to do" outcomes reuse the SDK's own
 * wording, which `BENIGN_RENEWAL` already matches.
 */
export const renewExpiringVtxos = async <V extends RenewableVtxo>(deps: RenewVtxoDeps<V>): Promise<string> => {
  const candidates = await deps.expiringVtxos()
  const now = deps.nowMs()
  const due = candidates.filter((vtxo) => isRenewalDue(vtxo, now))
  if (due.length === 0) throw new Error('No VTXOs available to renew')

  const [{ intentFee, vtxoMaxAmount, dust }, address] = await Promise.all([deps.serverInfo(), deps.destination()])
  const estimator = new Estimator(intentFee)
  const script = hex.encode(ArkAddress.decode(address).pkScript)
  const outputFeeOn = (amount: bigint): bigint => BigInt(estimator.evalOffchainOutput({ amount, script }).satoshis)

  // Soonest-expiring first, so that when a cap bites it is the most urgent
  // coins that make the cut rather than whichever the indexer listed first.
  const ordered = [...due].sort((a, b) => (batchExpiryMs(a) ?? Infinity) - (batchExpiryMs(b) ?? Infinity))

  // WHAT THE BATCH AS A WHOLE MAY CARRY. The ceiling bounds each OUTPUT and the
  // split emits several, so judging the running total against a single one capped
  // every pass at one ceiling's worth (#27). Bounded, not dropped: `settle` pays
  // the operator whatever the outputs do not claim.
  const capacity = vtxoMaxAmount < 0n ? -1n : BigInt(MAX_SPLIT_OUTPUTS) * (vtxoMaxAmount + outputFeeOn(vtxoMaxAmount))

  const inputs: V[] = []
  let gross = 0n
  let refusedByCeiling = 0
  for (const vtxo of ordered) {
    if (inputs.length >= MAX_VTXOS_PER_SETTLEMENT) break
    const fee = BigInt(estimator.evalOffchainInput(offchainInputFeeParams(vtxo)).satoshis)
    // Renewing a coin worth less than its own fee destroys value outright.
    if (fee >= BigInt(vtxo.value)) continue
    const net = BigInt(vtxo.value) - fee
    // Judged ALONE: refused on every pass until something cuts it into pieces.
    if (vtxoMaxAmount >= 0n && net - outputFeeOn(net) > vtxoMaxAmount) {
      refusedByCeiling += 1
      continue
    }
    // A real deferral, unlike the refusal above: the next pass starts empty.
    if (capacity >= 0n && gross + net > capacity) continue
    inputs.push(vtxo)
    gross += net
  }
  if (refusedByCeiling > 0 && inputs.length === 0) {
    // `gross` never left zero, so each refusal was the coin judged ALONE and no
    // later pass changes it. Worded to miss `BENIGN_RENEWAL` on purpose.
    throw new Error(
      `${refusedByCeiling} expiring coin(s) exceed the operator's ${vtxoMaxAmount} sat per-output ceiling on their ` +
        'own and can never be renewed whole; split the float so each piece lands under it',
    )
  }
  if (inputs.length === 0) throw new Error('No VTXOs available to renew: every expiring coin is below its own fee')

  // Said not thrown: the settlement below must still happen. Silent before (#27).
  if (refusedByCeiling > 0) {
    deps.warn?.(
      `${refusedByCeiling} expiring coin(s) exceed the operator's ${vtxoMaxAmount} sat per-output ceiling on their ` +
        'own and were left out of this renewal; split the float so each piece lands under it',
    )
  }

  // SPLIT DURING THE SETTLEMENT, not after it. `settle` takes a list of outputs,
  // so the float can come back already in the shape that lets it fund several
  // swaps at once — one batch instead of a renewal followed by a separate split,
  // no window where the whole float sits on a single coin, and one intent-fee
  // round rather than two.
  //
  // Every piece is costed at its own size: an operator's intent fee is a CEL
  // expression and a live server answers things like `"amount * 0.01"`, so
  // neither `gross - n * fee` nor a single evaluation at `gross` is right.
  const pieces = splitRenewalOutputs({
    gross,
    target: deps.poolTarget ?? [],
    dust,
    outputFeeOn,
    maxOutputs: MAX_SPLIT_OUTPUTS,
    maxAmount: vtxoMaxAmount,
  })
  // An empty target, or too little to make even one rung, yields exactly one
  // piece — the behaviour this had before the split existed.
  const first = pieces[0]
  if (first === undefined || first < dust) {
    throw new Error(`Renewal output ${first ?? 0n} is below dust threshold ${dust}`)
  }

  return deps.settle(
    inputs,
    pieces.map((amount) => ({ address, amount })),
  )
}

/** The narrow slice of the wallet and its managers this needs, shaped for injection. */
export interface VtxoLifecycleDeps {
  /** Renews the expiring float. Resolves to a settlement txid. */
  renewVtxos(): Promise<string>
  /**
   * Re-shape the float after a renewal consolidated it. Resolves to a
   * settlement txid, or null when the float was already the right shape.
   *
   * A SAFETY NET, not the mechanism: {@link renewExpiringVtxos} settles straight
   * into the pool's shape when a target is configured, and into ONE output only
   * when none is. This covers what that cannot reach — too little to carve, or a
   * float reshaped by something other than a renewal — and a consolidated float
   * matters most once it holds an Arkade asset: settle carries assets onto the
   * wallet's own output, so one asset-bearing coin may not fund a sats lockup.
   *
   * Optional so a deployment that has no pool — or a test that is not about
   * this — can leave it out and get the previous behaviour exactly.
   */
  resplitFloat?(): Promise<string | null>
  /**
   * `IVtxoManager.recoverVtxos`, narrowed; resolves to a settlement txid. Left on
   * the SDK: its subdust-sensitive input selection cannot be reproduced from the
   * public surface.
   */
  recoverVtxos(): Promise<string>
  /**
   * Exactly what `recoverVtxos` would sweep: the UNGATED read, already
   * narrowed to the coins it would actually select. The guard has to see the
   * same set the sweep will, or it is guarding a different question.
   */
  recoverableVtxos(): Promise<readonly LifecycleVtxo[]>
  /** Every registered lockup's script and deadline. */
  lockupDeadlines(): Promise<readonly LockupDeadline[]>
  /** Wall clock, unix seconds. Injected so a test can place the deadline. */
  nowSeconds(): number
}

export interface BlockedLockupOutput {
  txid: string
  vout: number
  script: string
  reason: string
  /** The arm no clock clears: no refund key of ours. @see LockupDeadline.refundable */
  notOurs: boolean
}

export interface VtxoLifecycleReport {
  /**
   * Settlement txid that turned boarded L1 sats into float. Always null here —
   * `runFloatLifecycle` owns that step. @see arkade/boardingSettle.ts
   */
  boarded: string | null
  /** Settlement txid, or null when nothing needed renewing. */
  renewed: string | null
  /** Split txid, or null when the float needed no re-shaping after renewal. */
  resplit: string | null
  /** Settlement txid, or null when nothing was recovered. */
  recovered: string | null
  /** Why recovery did not run, when it was deliberately held back. */
  recoverySkipped: string | null
  /**
   * The same outputs as data, so a caller can ACT on the block rather than only
   * log it. Optional and absent-rather-than-empty: a consumer compiled against
   * the earlier shape — a fork, or a test building this literal — must work.
   */
  recoveryBlockedBy?: readonly BlockedLockupOutput[]
  /**
   * Inputs moved off deprecated signers this pass, by the cooperative
   * migration `runFloatLifecycle` owns since `settlementConfig: false` stopped
   * the SDK's poll. Zero on `runVtxoLifecycle`'s own report, which does not
   * migrate. The number exists so an operator can tell the cooperative path
   * ran at all — without it, every input quietly taking sweep-then-recover
   * instead would look identical to migration working.
   */
  migrated: number
  /**
   * Anything that went wrong, as text. Both steps are always attempted and
   * nothing here throws: this runs on a watch loop whose other entries are
   * unguarded money-path work, and a transient settlement failure must not be
   * able to end that loop. The next pass retries whatever this one missed.
   */
  failures: string[]
}

/**
 * The renew-side outcomes that are ordinary rather than wrong.
 *
 * A wallet with nothing near expiry, nothing above dust, or a renewal already
 * in flight has not failed at anything — the SDK simply reports these by
 * throwing. Matched on message because that is the only form they take; the
 * SDK's own event-driven renewal filters the same set the same way.
 */
const BENIGN_RENEWAL = [
  'No VTXOs available to renew',
  'below the dust threshold',
  'is below dust threshold',
  'Renewal already in progress',
]

/**
 * How far past `refundLocktime` a lockup must be before its recovery is
 * treated as safe to attempt.
 *
 * Same quantity, same reasoning and deliberately the same figure as
 * `HTLC_REFUND_MTP_MARGIN` in `send/onchainOrchestrator.ts`: an absolute
 * locktime matures against MEDIAN-TIME-PAST, which lags wall clock by roughly
 * an hour on mainnet, so a lockup that looks due by `Date.now()` can still be
 * refused. The consequence here is worse than there, which is why the margin
 * is applied to the SKIP side rather than the push side: a premature refund
 * broadcast is one rejected transaction, but a premature recovery is one
 * rejected SETTLEMENT that takes every unrelated coin in the batch with it.
 * Waiting out the margin costs nothing — these deadlines are hours wide and
 * the pass simply runs again.
 */
export const LOCKUP_RECOVERY_MTP_MARGIN_SECONDS = 90 * 60

const isBenignRenewal = (error: unknown): boolean => {
  const message = messageOf(error)
  return BENIGN_RENEWAL.some((benign) => message.includes(benign))
}

/**
 * One lifecycle pass: renew what is expiring, recover what has been swept —
 * unless recovering right now would take a live swap down with it.
 *
 * **The guard.** `recoverVtxos` puts every recoverable output into a single
 * settlement. A registered lockup's annotation leaf is `refundWithoutReceiver`,
 * which carries the swap's `refundLocktime` as an absolute CLTV, and the SDK
 * checks no timelock before including it. So one immature lockup does not fail
 * only itself — it fails the whole batch, including the operating-balance
 * coins that were the reason for recovering at all. When that is the case the
 * pass declines to recover and says so; the deadline matures on its own and
 * the next pass proceeds.
 *
 * The check is deliberately narrow in one direction and wide in the other. A
 * pre-CLTV lockup that is NOT itself recoverable cannot be in the sweep set,
 * so it does not block anything — blocking on every open swap would wedge
 * recovery for as long as the solver had business. But when a pre-CLTV lockup
 * IS in that set, the whole round is skipped rather than some subset attempted:
 * the settlement is all-or-nothing, so there is no partial version of this to
 * get right.
 *
 * Renewal is attempted first and independently. It is gated, so it cannot
 * touch a lockup, and its failure says nothing about whether recovery should
 * run — a solver whose float has already expired needs recovery MOST in
 * exactly the pass where renewal has nothing left to save.
 */
export const runVtxoLifecycle = async (deps: VtxoLifecycleDeps): Promise<VtxoLifecycleReport> => {
  const failures: string[] = []
  let renewed: string | null = null
  let resplit: string | null = null
  let recovered: string | null = null
  let recoverySkipped: string | null = null

  try {
    renewed = await deps.renewVtxos()
  } catch (error) {
    if (!isBenignRenewal(error)) failures.push(`renew: ${messageOf(error)}`)
  }

  // Only after a renewal that actually settled. A renewal that found nothing to
  // do consolidated nothing, so there is nothing to undo — and re-planning the
  // pool every idle pass would read the wallet for no reason. This is the exact
  // moment the float went from many coins to one.
  //
  // Failure is recorded, never thrown: a float left consolidated still funds
  // sats swaps, so this is a degradation rather than an outage, and it must not
  // stop the recovery step below.
  if (renewed !== null && deps.resplitFloat) {
    try {
      resplit = await deps.resplitFloat()
    } catch (error) {
      failures.push(`resplit: ${messageOf(error)}`)
    }
  }

  try {
    const recoverable = await deps.recoverableVtxos()
    if (recoverable.length === 0) {
      return { boarded: null, renewed, resplit, recovered, recoverySkipped, migrated: 0, failures }
    }

    const deadlines = await deps.lockupDeadlines()
    const now = deps.nowSeconds()
    // Two ways a lockup is unsafe to sweep, and the second is not a clock
    // question at all.
    //
    // IMMATURE: its leaf has not opened yet. A matured lockup in the sweep set
    // is fine — its leaf is spendable, which is the whole point of waiting.
    //
    // SECONDS ONLY, and knowingly so: against a block-typed arkd
    // (`core/timelocks.ts`) `refundLocktime` is a HEIGHT, so this comparison
    // reads every lockup as matured and the guard is simply off. Closing it
    // needs a chain tip threaded through the lifecycle pass, which no caller
    // has one to give today. The cost is bounded and self-announcing — a
    // recovery settlement rejected for an immature CLTV, retried next pass —
    // and block mode is a regtest capability, so it is recorded rather than
    // fixed here.
    //
    // NOT OURS: the leaf will never open FOR US, however long we wait. See
    // {@link LockupDeadline.refundable} — a send-leg lockup's annotation leaf
    // names the trader, so recovery cannot sign it at any time. Waiting out
    // the CLTV does not help, and once it matures the immature arm stops
    // holding the input back, which is precisely when the batch starts
    // failing. Checked first so its reason is the one reported.
    //
    // CONFIRMED outputs only, unlike the immature arm. An unswept height-expiry
    // is a guess here (no chain tip): blocking on it wedges a block-typed stack
    // for good. The cost is a window once that height passes but before arkd
    // sweeps — the SDK, which has the height, includes it and the batch fails —
    // closing when the sweep confirms it and this arm starts blocking.
    const notOurs = new Map<string, string>()
    const immature = new Map<string, string>()
    for (const lockup of deadlines) {
      if (lockup.refundable === false) {
        notOurs.set(lockup.script, 'no refund key of ours: its annotation leaf needs the lockup’s sender')
      } else if (now < lockup.refundLocktime + LOCKUP_RECOVERY_MTP_MARGIN_SECONDS) {
        immature.set(lockup.script, `not yet safely past CLTV, refundLocktime ${lockup.refundLocktime}`)
      }
    }
    const blocking = recoverable.flatMap((vtxo) => {
      const notOursReason = vtxo.confirmedRecoverable === false ? undefined : notOurs.get(vtxo.script)
      const reason = notOursReason ?? immature.get(vtxo.script)
      if (reason === undefined) return []
      return [{ txid: vtxo.txid, vout: vtxo.vout, script: vtxo.script, reason, notOurs: notOursReason !== undefined }]
    })
    if (blocking.length > 0) {
      const named = blocking.map((output) => `${output.txid}:${output.vout} at ${output.script} (${output.reason})`)
      recoverySkipped = `${blocking.length} recoverable lockup output(s) not safe to sweep at ${now}: ${named.join(', ')}`
      return {
        boarded: null,
        renewed,
        resplit,
        recovered,
        recoverySkipped,
        recoveryBlockedBy: blocking,
        migrated: 0,
        failures,
      }
    }

    recovered = await deps.recoverVtxos()
  } catch (error) {
    failures.push(`recover: ${messageOf(error)}`)
  }

  return { boarded: null, renewed, resplit, recovered, recoverySkipped, migrated: 0, failures }
}

/**
 * `recoverableVtxos` over a real wallet: the same ungated read `recoverVtxos`
 * performs, narrowed by the SDK's own recoverability predicate so the guard
 * and the sweep agree on what "recoverable" means rather than this module
 * re-deriving it.
 *
 * **This set must never be NARROWER than the sweep's**, or the guard can miss
 * the very output it exists to catch. One place it could be: `recoverVtxos`
 * resolves its `TimeHeight` with a chain tip when the wallet has an onchain
 * provider, and neither that resolver nor the provider is on the SDK's public
 * surface, so this cannot obtain the same height. Without one, height-encoded
 * expiry is documented to read as NOT expired — which would drop exactly the
 * VTXOs the sweep still picks up. Any output carrying a height expiry is
 * therefore treated as potentially recoverable rather than evaluated, making
 * this a superset by construction. Being too wide only ever costs a deferred
 * recovery round; being too narrow costs the batch.
 */
export const recoverableVtxosFrom = async (wallet: {
  getVtxos(filter?: {
    withRecoverable?: boolean
    withUnrolled?: boolean
  }): Promise<readonly (LifecycleVtxo & { expiresAtHeight?: number } & Parameters<typeof canRecoverOnchain>[0])[]>
}): Promise<LifecycleVtxo[]> => {
  const vtxos = await wallet.getVtxos({ withRecoverable: true, withUnrolled: false })
  // Wall clock and no height, matching what the SDK's own offline-first paths
  // pass; the height gap is covered by the `expiresAtHeight` arm below.
  const now = { timestamp: new Date() }
  return vtxos
    .filter((vtxo) => canRecoverOnchain(vtxo, now) || vtxo.expiresAtHeight !== undefined)
    .map((vtxo) => ({
      txid: vtxo.txid,
      vout: vtxo.vout,
      script: vtxo.script,
      // Which arm admitted it. `isSwept` needs no height, so a swept coin still
      // confirms whatever its expiry counts in.
      confirmedRecoverable: canRecoverOnchain(vtxo, now),
    }))
}
