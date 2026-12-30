/**
 * Arkade wallet construction and the swap-script spends both legs need.
 *
 * Storage is SQLite and is not optional. The SDK defaults to IndexedDB, which
 * does not exist under Node — a wallet built without an explicit repository
 * fails at its first state read. Persistence also has to survive restarts for a
 * second reason: a swap that has paid its invoice but not yet claimed is money we
 * are owed, and losing that row loses the claim.
 */

import Database from 'better-sqlite3'
import {
  ArkAddress,
  assertAllowedSighashTypes,
  assertSubmittedArkTxid,
  buildOffchainTx,
  claimWithPreimageIdentity,
  collectBatchRegistrations,
  ConditionWitness,
  createAssetPacket,
  EmulatorPacket,
  EsploraProvider,
  Extension,
  getArkPsbtFields,
  isVtxoSpent,
  matchServerCheckpoints,
  MnemonicIdentity,
  PrevArkTxField,
  RestEmulatorProvider,
  setArkPsbtField,
  signAndSubmitOffchainTx,
  Transaction,
  Wallet,
  type Outpoint,
  type Recipient,
  type TapLeafScript,
  type VirtualCoin,
} from '@arkade-os/sdk'
import {
  SQLiteBatchRegistrationRepository,
  SQLiteContractRepository,
  SQLiteWalletRepository,
  type SQLExecutor,
} from '@arkade-os/sdk/repositories/sqlite'
import { sha256 } from '@noble/hashes/sha2.js'
import { base64, hex } from '@scure/base'
import {
  deriveUnilateralDelays,
  relativeDelayFrom,
  type TimelockUnit,
  type UnilateralDelays,
} from '@arkade-os/solver-core/core/timelocks.js'
import { isValidBoardingDelay } from '@arkade-os/solver-core/core/onchainSend.js'
import { log, nowSeconds } from '@arkade-os/solver-core/util/poll.js'
import { latencyDiagnosticsEnabled } from '@arkade-os/solver-core/util/diagnostics.js'
import { ensureDatabaseDir } from '@arkade-os/solver-core/util/sqlite.js'
import type { CovenantSwapScript } from './covenant.js'
import { operatorHolds } from './cosignerKey.js'
import { virtualTxPages, vtxoPages } from './indexerPaging.js'
import { SharedSyncIndexerProvider, TimedArkadeProvider, TimedIndexerProvider } from './latencyProviders.js'
import { OffboardObservedArkadeProvider } from './offboardSubmission.js'
import { createReservationLedger, type ReservationLedger } from './reservations.js'
import { DirectFillAttempts, directFillWalletIdentity } from './directFillAttempts.js'

/** What {@link claimSwapScript} spends; CovenantSwapScript satisfies it. */
export interface ClaimableScript {
  claim(): TapLeafScript
  encode(): Uint8Array
  arkadeTweaks?(name: string): Uint8Array[] | undefined
  readonly serverKey?: Uint8Array
  readonly vhtlcOptions: { readonly server: Uint8Array }
}

export const sqliteExecutor = (path: string): SQLExecutor & { close(): void } => {
  ensureDatabaseDir(path)
  const db = new Database(path)
  // WAL keeps a reader (the funding watcher) from blocking a writer (the swap
  // state machine) while a swap is mid-flight.
  db.pragma('journal_mode = WAL')
  // The direct-fill journal lives here too, and NORMAL can lose its last commit on power loss.
  db.pragma('synchronous = FULL')
  return {
    run: async (sql, params = []) => {
      db.prepare(sql).run(...(params as never[]))
    },
    get: async (sql, params = []) => db.prepare(sql).get(...(params as never[])) as never,
    all: async (sql, params = []) => db.prepare(sql).all(...(params as never[])) as never,
    // Without this the WAL is never checkpointed. process.exit() skips it, and
    // the sidecar grows to many times the size of the database it fronts.
    close: () => db.close(),
  }
}

/** The session that may have popped an intent, then one whole session after it. */
const RELEASE_AFTER_SESSIONS = 2

/**
 * The SDK journal, except a registration that ends without a commitment keeps its inputs locked
 * for `releaseDelayMs`. The SDK frees them on a delete ACK or "no matching intents", and neither
 * proves arkd will not batch the intent: it matches before it deletes, and a popped intent matches nothing.
 */
export class DelayedReleaseBatchRegistrations extends SQLiteBatchRegistrationRepository {
  releaseDelayMs = Number.POSITIVE_INFINITY

  override async getLockedVtxoOutpoints(): Promise<Outpoint[]> {
    const [live, ended] = await Promise.all([
      super.getLockedVtxoOutpoints(),
      collectBatchRegistrations(this, { states: ['cancelled', 'batch_failed'] }),
    ])
    const now = Date.now()
    return [...live, ...ended.filter((r) => now - r.updatedAt < this.releaseDelayMs).flatMap((r) => r.proofInputs)]
  }
}

export interface ArkadeWalletConfig {
  mnemonic: string
  operatorUrl: string
  databasePath: string
  isMainnet: boolean
  arkadeHrp: string
  /**
   * Believe THIS unilateral exit delay instead of the one the server advertises
   * at `/v1/info`, in seconds. Unset means believe the server.
   *
   * It exists because arkd can advertise a delay longer than the minimum it
   * actually enforces, and mainnet does: `/v1/info` reports 605184, which is
   * that server's "Public unilateral exit", while the delay covenant leaves are
   * checked against is its plain "Unilateral exit" of 259584 — 2.33x shorter.
   * The advertised number is not merely cosmetic here:
   * every covenant this solver writes takes its CSV timelocks from it, and
   * `minFinalCltvBlocksFor` sizes the invoice's final CLTV delta against it. At
   * 7 days the Lightning receive corridor asks for 4074 blocks and cannot be
   * served at all; at 3 it asks for 1770 and is served with every gate intact.
   *
   * WHICH DIRECTION IS DANGEROUS, because it is not symmetric. Too HIGH is
   * merely wasteful — the server accepts any script at or above its minimum, so
   * a long delay costs recourse latency and nothing else. Too LOW writes a
   * script the server will REJECT, and it rejects at SPEND, not at funding:
   * `INVALID_VTXO_SCRIPT: exit delay is too short` arrives when there is already
   * money in the script. That is why this is an operator assertion about a
   * specific deployment rather than anything this service can discover, and why
   * it must be confirmed with a real spend at a small amount before it carries
   * real ones. What that confirms is that the SERVER ACCEPTS a script built at
   * this delay — a collaborative claim or refund is enough for that. It does not
   * exercise the CSV leaves, which are reachable only through a unilateral exit
   * that nothing in `src/` performs yet.
   *
   * In-flight swaps are unaffected either way: every corridor snapshots these
   * delays onto its row at quote time and reconstructs funded scripts from the
   * snapshot, so changing this moves new swaps only.
   */
  unilateralExitDelayOverride?: number
  /**
   * Where the SDK reads the Bitcoin chain, as an Esplora REST base URL. Unset
   * takes the SDK's own per-network default.
   *
   * Those defaults name PUBLIC deployments and one of them names `localhost`,
   * which is why this has to be settable. On regtest the SDK falls back to
   * `http://localhost:3000/api`; inside a container that resolves to the
   * container itself, nothing answers, and the wallet degrades QUIETLY —
   * "Failed to fetch chain tip; height-based expiry will not be evaluated" is
   * logged once and the process carries on with block-denominated VTXO expiry
   * simply unwatched. Nothing else reports it.
   *
   * Distinct from the Lightning side's explorer, which the onchain corridors
   * configure separately: this one is the ARKADE wallet's view of L1, and the
   * two can legitimately differ.
   */
  esploraUrl?: string
  /** Network name the server must report at /v1/info — refused at startup otherwise. */
  expectedArkdNetwork: string
}

export interface ArkadeContext {
  wallet: Awaited<ReturnType<typeof Wallet.create>>
  identity: MnemonicIdentity
  /** The server the wallet was built against. Carried because the SDK's own
   * entry points take it separately — the wallet does not expose it. */
  operatorUrl: string
  /** Unilateral delays this server will accept, derived from its own minimum. */
  unilateralDelays: UnilateralDelays
  /** As advertised, BEFORE `ARKADE_UNILATERAL_EXIT_DELAY`: a client compiles an
   * offer's exit leaf from this, so that covenant follows the server. */
  advertisedExitDelay: number
  boardingExitDelay: number
  dustSats: bigint
  vtxoMinSats: bigint
  /**
   * Which clock this deployment's covenant timelocks count on, INFERRED from the
   * server's own advertised exit delay rather than configured beside it.
   *
   * Also decides the absolute `refundLocktime`: a block-typed deployment writes a
   * HEIGHT, so every deadline in a swap matures the same way — by mining — rather than a
   * ladder that mines and a refund that waits out median-time-past.
   */
  timelockUnit: TimelockUnit
  /** bech32 prefix for Arkade addresses on this network. */
  hrp: string
  /**
   * Coins an in-flight operation has claimed. One ledger per context, because
   * its whole purpose is to be shared: lockup funding pins what it is about to
   * spend, and the renewal settle skips whatever is pinned. Two ledgers would
   * agree on nothing. @see reservations.ts
   */
  reservations: ReservationLedger
  directFills: DirectFillAttempts
  pendingWithdrawalInputs?: () => Promise<ReadonlySet<string>>
  batchRegistrations?: Pick<SQLiteBatchRegistrationRepository, 'getBatchRegistrationsPage'>
  observeOffboardSubmission?<T>(send: () => Promise<T>): Promise<T>
  /** Drain wallet resources before checkpointing and releasing SQLite. */
  close(): Promise<void>
}

/**
 * Which clock this deployment's covenant timelocks count on, plus whatever boot has to
 * say out loud about it.
 *
 * THE UNIT COMES FROM THE SERVER, not from an environment variable.
 * `deriveUnilateralDelays` already takes the exit delay from arkd because it cannot be
 * hardcoded — the server refuses any script below its own minimum. The unit is part of
 * that same fact: an arkd configured with block delays advertises a value that IS blocks
 * by the SDK's own `toTimelock` rule, so believing it is one source of truth rather than
 * two that can drift. An `ARKADE_TIMELOCK_UNIT` knob was considered and dropped for exactly
 * that: a disagreement there writes a script whose leaves count a different clock than
 * the server enforcing them.
 *
 * Pure, and separate from `createArkadeContext`, so its two boot-time refusals are
 * reachable without a live arkd — neither is observable at runtime by anything short of
 * a spend against money already locked.
 */
export const resolveTimelockUnit = (params: {
  /** What arkd reports at `/v1/info`, in its own unit. */
  advertisedExitDelay: number
  /** `ARKADE_UNILATERAL_EXIT_DELAY`, if the operator set one. */
  unilateralExitDelayOverride?: number
  isMainnet: boolean
}): { unit: TimelockUnit; notices: string[] } => {
  const { advertisedExitDelay, unilateralExitDelayOverride, isMainnet } = params
  const unit = relativeDelayFrom(advertisedExitDelay).unit
  const notices: string[] = []

  if (unilateralExitDelayOverride !== undefined) {
    const overrideUnit = relativeDelayFrom(unilateralExitDelayOverride).unit
    // REFUSED rather than converted. An override in the other unit is almost always a
    // typo with a catastrophic reading, in both directions: against a block-typed server
    // `4096` looks like "a bit over an hour" and would be taken as seconds, and against a
    // seconds-typed one `300` reads as 300 blocks — two days where five minutes were
    // meant. Converting either would be this service quietly deciding which of two
    // disagreeing sources was right.
    if (overrideUnit !== unit) {
      throw new Error(
        `rails.arkade.unilateralExitDelay ${unilateralExitDelayOverride} is ${overrideUnit}, but this server ` +
          `advertises ${advertisedExitDelay}, which is ${unit} — an override must be expressed in the ` +
          'same unit as the server it overrides',
      )
    }
    // Said out loud rather than applied quietly. This changes the timelocks in
    // every covenant the process writes from here on, so an operator reading a
    // boot log has to be able to see that the scripts do not match what the
    // server claims to require — and to see BOTH numbers, since the whole reason
    // the override exists is that they disagree.
    notices.push(
      `rails.arkade.unilateralExitDelay ${unilateralExitDelayOverride} ${overrideUnit} overrides the ` +
        `${advertisedExitDelay} ${unit} this server advertises; every covenant written from now uses the override`,
    )
  }

  // Blocks are a REGTEST capability — the SDK's own timelock policy sets
  // `requireSeconds: true` on every other network. An operator who has pointed this
  // service at a block-typed arkd on mainnet has almost certainly misconfigured arkd
  // rather than chosen this, and block-interval variance is far too wide to hold a
  // Lightning HTLC deadline against — so it is refused there, and said loudly elsewhere
  // instead of being discovered when a deadline behaves unlike its name. Same rule shape
  // as `LN_BACKEND=fake`'s.
  if (unit === 'blocks') {
    if (isMainnet) {
      throw new Error(
        `this Arkade server advertises a block-typed unilateral exit delay (${advertisedExitDelay}), which is a ` +
          'regtest configuration: block-interval variance is far too wide to hold a Lightning HTLC deadline ' +
          'against, and it is refused on mainnet',
      )
    }
    notices.push(
      `this Arkade server advertises a BLOCK-typed unilateral exit delay (${advertisedExitDelay} blocks); ` +
        'every covenant written from now carries block-typed timelocks, which mature by mining rather than ' +
        'by the passage of time',
    )
  }

  return { unit, notices }
}

export const createArkadeContext = async (config: ArkadeWalletConfig): Promise<ArkadeContext> => {
  const identity = MnemonicIdentity.fromMnemonic(config.mnemonic, { isMainnet: config.isMainnet })
  const executor = sqliteExecutor(config.databasePath)
  const latencyDiagnostics = latencyDiagnosticsEnabled()
  const intentRepository = new DelayedReleaseBatchRegistrations(executor)
  const arkProvider = latencyDiagnostics
    ? new TimedArkadeProvider(config.operatorUrl)
    : new OffboardObservedArkadeProvider(config.operatorUrl)

  const wallet = await Wallet.create({
    identity,
    arkProvider,
    // The SDK's own default is a plain `RestIndexerProvider` at this same URL.
    indexerProvider: latencyDiagnostics
      ? new TimedIndexerProvider(config.operatorUrl)
      : new SharedSyncIndexerProvider(config.operatorUrl),
    storage: {
      walletRepository: new SQLiteWalletRepository(executor),
      contractRepository: new SQLiteContractRepository(executor),
      intentRepository,
    },
    // Passing undefined is safe and is NOT the same as passing a hole: the SDK takes
    // `config.onchainProvider || new EsploraProvider(default)` (SDK
    // `ReadonlyWallet.setupWalletConfig`), so an explicit undefined falls through
    // to the per-network default rather than blanking the provider.
    onchainProvider: config.esploraUrl === undefined ? undefined : new EsploraProvider(config.esploraUrl),
    // NOT a performance tweak, and UNSET IS NOT OFF. The SDK folds an absent
    // `settlementConfig` into its DEFAULT (`pollIntervalMs` 60s) and starts a
    // boarding poll that calls `getSpendableVtxos()` — an UNFILTERED
    // `getContractsWithVtxos()`, which syncs every registered contract against
    // the indexer — every minute, forever, whatever this service is doing. That
    // is the one cost `arkade/contractLifecycle.ts` cannot scope, because the
    // snapshot takes no filter and the poll is not ours to pace.
    //
    // It also makes this service the single renewal authority. The SDK's own
    // renewal was running alongside ours outside its `renewalInProgress` mutex,
    // which `vtxoLifecycle.ts` documents and the e2e run prints as
    // INTENT_INSUFFICIENT_FEE against a pass this repo never asked for.
    //
    // WHAT IT COSTS, checked rather than assumed:
    //   - boarding settle: real, so it MOVED rather than went away. `ops/float.ts`
    //     now settles boarded sats. @see arkade/boardingSettle.ts
    //   - deprecated-signer migration: real, so it MOVED rather than went away.
    //     `ops/float.ts` now runs `migrateDeprecatedSignerVtxos()` on the
    //     lifecycle pass. @see arkade/signerMigration.ts
    //
    // The contract event stream is untouched: `settlementConfig` is read only by
    // `VtxoManager` and the `Wallet` that constructs it, never by
    // `ContractManager` or `ContractWatcher`, so `initialize()` still starts the
    // watcher the lockup fast path subscribes to.
    settlementConfig: false,
  })

  let closing: Promise<void> | undefined
  const close = () =>
    (closing ??= (async () => {
      await wallet.dispose()
      executor.close()
    })())

  try {
    // Everything else the swap needs -- the providers, the server key, the unroll
    // script -- the wallet already built and exposes. Only the server's minimum
    // exit delay still has to be fetched.
    const info = await wallet.arkProvider.getInfo()

    // The URL alone does not prove which chain the server is on, and every other
    // network fact (invoice prefix, address HRP, key derivation) came from config.
    // A mismatch means paying this network's invoices to claim vtxos on another
    // chain — refuse to start rather than discover it with money in flight.
    if (info.network !== config.expectedArkdNetwork) {
      throw new Error(
        `Arkade server at ${config.operatorUrl} reports network '${info.network}', ` +
          `expected '${config.expectedArkdNetwork}' — check rails.arkade.operatorUrl / network`,
      )
    }

    const dustSats = BigInt(info.dust)
    // A quote prices against this; zero would remove the sats leg's dust floor.
    if (dustSats <= 0n) {
      throw new Error(`Arkade server at ${config.operatorUrl} reports dust=${info.dust}, which no asset can ride on`)
    }
    const vtxoMinSats = BigInt(info.vtxoMinAmount ?? 0)
    if (vtxoMinSats < 0n || vtxoMinSats > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Arkade server at ${config.operatorUrl} reports invalid vtxoMinAmount=${info.vtxoMinAmount}`)
    }
    const sessionSeconds = Number(info.sessionDuration)
    if (!Number.isSafeInteger(sessionSeconds) || sessionSeconds <= 0) {
      throw new Error(
        `Arkade server at ${config.operatorUrl} reports sessionDuration=${info.sessionDuration}, ` +
          'which gives an abandoned intent no time to leave a batch',
      )
    }
    intentRepository.releaseDelayMs = RELEASE_AFTER_SESSIONS * sessionSeconds * 1000

    const advertisedExitDelay = Number(info.unilateralExitDelay)
    const { unit: advertisedUnit, notices } = resolveTimelockUnit({
      advertisedExitDelay,
      unilateralExitDelayOverride: config.unilateralExitDelayOverride,
      isMainnet: config.isMainnet,
    })
    const boardingExitDelay = Number(info.boardingExitDelay)
    if (!isValidBoardingDelay(boardingExitDelay)) {
      notices.push(
        `Arkade server at ${config.operatorUrl} reports boardingExitDelay=${info.boardingExitDelay}. ` +
          'Unified Bitcoin sends are disabled until the server advertises a valid BIP68 delay in seconds.',
      )
    }
    for (const notice of notices) log(notice)

    const reservations = createReservationLedger()
    const directFills = await DirectFillAttempts.open(
      executor,
      reservations,
      directFillWalletIdentity(config.operatorUrl, await identity.xOnlyPublicKey()),
      hex.encode(ArkAddress.decode(await wallet.getAddress()).pkScript),
      undefined,
      () => wallet.getWalletScripts(),
    )
    return {
      wallet,
      identity,
      operatorUrl: config.operatorUrl,
      unilateralDelays: deriveUnilateralDelays(config.unilateralExitDelayOverride ?? advertisedExitDelay),
      advertisedExitDelay,
      boardingExitDelay,
      dustSats,
      vtxoMinSats,
      timelockUnit: advertisedUnit,
      hrp: config.arkadeHrp,
      reservations,
      directFills,
      batchRegistrations: intentRepository,
      observeOffboardSubmission: arkProvider.observeOffboardSubmission,
      close,
    }
  } catch (error) {
    await close().catch((cleanup) =>
      log('Arkade wallet did not dispose after a failed start; SQLite stays open:', cleanup),
    )
    throw error
  }
}

/** A confirmed output sitting at a swap script. */
export interface FundedOutput {
  txid: string
  vout: number
  value: number
  /** Mint time used by the server's intent fee program. */
  createdAt?: Date
  /** Assets carried, when any. Absent rather than empty on a sats lockup. */
  assets?: readonly FundedAsset[]
  /** Batch expiry in unix seconds, when the server gave a wall-clock one. The block-typed `expiresAtHeight` needs a chain tip, and stays unmapped. */
  expiresAt?: number
}

/** One asset balance on a funded output. `assetId` is the canonical 68-hex serialization. */
export interface FundedAsset {
  assetId: string
  amount: bigint
}

export interface ArkadeClaimAttempt {
  txid: string
  inputs: Pick<FundedOutput, 'txid' | 'vout' | 'value'>[]
}

const txidPattern = /^[0-9a-f]{64}$/i

export const hasCompetingClaim = async (
  ctx: Pick<ArkadeContext, 'wallet'>,
  expected: ArkadeClaimAttempt,
): Promise<boolean> => {
  if (!txidPattern.test(expected.txid) || expected.inputs.length === 0) return false
  const saved = new Map(expected.inputs.map(({ txid, vout, value }) => [`${txid.toLowerCase()}:${vout}`, value]))
  const outpoints = expected.inputs.map(({ txid, vout }) => ({ txid, vout }))
  const match = new Map<string, boolean>()
  let namesExpected = false
  try {
    for await (const batch of vtxoPages(ctx.wallet.indexerProvider, { outpoints })) {
      for (const coin of batch) {
        const key = `${coin.txid.toLowerCase()}:${coin.vout}`
        if (!saved.has(key)) continue
        const spender =
          coin.value === saved.get(key) &&
          isVtxoSpent(coin) &&
          txidPattern.test(coin.spentBy ?? '') &&
          coin.arkTxId !== undefined &&
          txidPattern.test(coin.arkTxId)
            ? coin.arkTxId.toLowerCase()
            : null
        const original = spender === expected.txid.toLowerCase()
        namesExpected ||= original
        match.set(key, !match.has(key) && spender !== null && !original)
      }
    }
  } catch {
    return false
  }
  return !namesExpected && [...match.values()].some(Boolean)
}

/**
 * Every spendable output locked up at a script.
 *
 * All of them, not the first: a client may fund a lockup in more than one send,
 * and a gate that reads only `vtxos[0]` refuses a fully funded swap — or worse,
 * claims part of the money and strands the rest at the script. The same goes
 * for PAGES: the indexer paginates, and a truncated first page undercounts the
 * lockup the exact-amount gate compares against, so every page is walked.
 *
 * This read is the AUTHORITY on whether a lockup exists, and the failsafe that
 * finds one no matter what else fails — a poll cannot silently die and leave a
 * swap waiting forever. {@link LockupWatcher} sits in front of it purely to cut
 * latency: it subscribes to the same scripts and nudges the orchestrator to tick
 * sooner, and every tick still lands here before anything is believed. So this
 * being a poll is deliberate and unchanged by the subscription; what the
 * subscription removed is the wait, not the check.
 */
export const findLockups = async (ctx: ArkadeContext, pkScriptHex: string): Promise<FundedOutput[]> =>
  lockupsMatching(ctx, pkScriptHex, { spendableOnly: true })

/**
 * The outputs {@link findLockups} cannot see: SWEPT but unspent. Every refund
 * path built on that `spendableOnly` read goes blind the moment arkd sweeps the
 * batch a lockup sat in, and a swept output has no spend fact either — so
 * nothing retires the swap. @see refundSweptSwapScript
 */
export const findSweptLockups = async (ctx: ArkadeContext, pkScriptHex: string): Promise<FundedOutput[]> =>
  lockupsMatching(ctx, pkScriptHex, { recoverableOnly: true })

const lockupsMatching = async (
  ctx: ArkadeContext,
  pkScriptHex: string,
  filter: { spendableOnly: true } | { recoverableOnly: true },
): Promise<FundedOutput[]> => {
  const outputs: FundedOutput[] = []
  for await (const batch of vtxoPages(ctx.wallet.indexerProvider, { scripts: [pkScriptHex], ...filter })) {
    for (const vtxo of batch) {
      // 256-bit, and the indexer reports it as a STRING: never a `number`.
      const assets = ((vtxo as { assets?: { assetId: string; amount: bigint | string }[] }).assets ?? [])
        .map((entry) => ({ assetId: entry.assetId, amount: BigInt(entry.amount) }))
        .filter((entry) => entry.amount > 0n)
      outputs.push({
        txid: vtxo.txid,
        vout: vtxo.vout,
        value: Number(vtxo.value),
        ...(vtxo.createdAt ? { createdAt: vtxo.createdAt } : {}),
        ...(assets.length > 0 ? { assets } : {}),
        ...(vtxo.expiresAt ? { expiresAt: Math.floor(vtxo.expiresAt.getTime() / 1000) } : {}),
      })
    }
  }
  return outputs
}

/** `sha256(candidate)` compared against a wire-form payment hash — same check `send/orchestrator.ts`'s `preimageMatchesHash` makes before trusting a Lightning-side preimage. */
const hashMatches = (candidate: Uint8Array, paymentHashHex: string): boolean =>
  hex.encode(sha256(candidate)) === paymentHashHex

/**
 * Every candidate witness item a spend of ONE input might carry, in the order
 * worth trying: the Arkade-specific condition field first (the mechanism this
 * repo's claims use, via the SDK's `claimWithPreimageIdentity` — `setArkPsbtField(...,
 * ConditionWitness, [preimage])` — confirmed to survive a `toPSBT()`/`fromPSBT()`
 * round trip against the pinned SDK version), then whatever the input's own
 * finalized script witness holds, in case a caller only inspects the raw
 * witness stack. Neither source is trusted blindly — see {@link findClaimPreimage}.
 */
const candidateWitnessItems = (tx: InstanceType<typeof Transaction>, inputIndex: number): Uint8Array[] => {
  const fromConditionField = getArkPsbtFields(tx, inputIndex, ConditionWitness).flat()
  const fromFinalWitness = tx.getInput(inputIndex).finalScriptWitness ?? []
  return [...fromConditionField, ...fromFinalWitness]
}

/**
 * The preimage from whichever transaction claimed one of `outpoints`,
 * verified against `paymentHashHex` — a matching witness SHAPE is not proof. Null means
 * nothing provable yet. `spentBy` names the CHECKPOINT tx, whose input carries the claim
 * leaf's witness; so does the Arkade tx spending it at vout 0, from submit, before any finalize.
 */
export const findClaimPreimage = async (
  ctx: ArkadeContext,
  outpoints: readonly { txid: string; vout: number }[],
  paymentHashHex: string,
): Promise<Uint8Array | null> => {
  if (outpoints.length === 0) return null
  // Paged: `arkd` clamps a page below the size the SDK asks for, so one read of a
  // long outpoint list stops short and a claim past the ceiling never reveals `P`.
  const vtxos: VirtualCoin[] = []
  for await (const batch of vtxoPages(ctx.wallet.indexerProvider, { outpoints: [...outpoints] })) {
    vtxos.push(...batch)
  }

  // Both spend facts, not just `spentBy` — see lockupSpendEvidence. Truthiness, never
  // presence: both are "" rather than absent for an output they do not apply to.
  const spendingTxids = [
    ...new Set(vtxos.flatMap((v) => [v.spentBy, v.settledBy, v.arkTxId]).filter((id): id is string => !!id)),
  ]
  if (spendingTxids.length === 0) return null
  const spent = new Set([
    ...outpoints.map((o) => `${o.txid}:${o.vout}`),
    ...vtxos.filter((v) => v.spentBy).map((v) => `${v.spentBy}:0`),
  ])

  // Same reason the vtxo read above is paged: a padded script names more spending
  // transactions than one request carries back. A match stops the later chunks too.
  for await (const batch of virtualTxPages(ctx.wallet.indexerProvider, spendingTxids)) {
    for (const raw of batch) {
      // No options object, as everywhere else in this file: confirmed against the
      // pinned SDK that the default preserves ConditionWitness through this trip.
      const tx = Transaction.fromPSBT(base64.decode(raw))
      for (let i = 0; i < tx.inputsLength; i++) {
        const input = tx.getInput(i)
        if (!input.txid || !spent.has(`${hex.encode(input.txid)}:${input.index}`)) continue
        for (const candidate of candidateWitnessItems(tx, i)) {
          if (hashMatches(candidate, paymentHashHex)) return candidate
        }
      }
    }
  }
  return null
}

export const totalValue = (outputs: readonly FundedOutput[]): number =>
  outputs.reduce((sum, output) => sum + output.value, 0)

/** The address is public: uncapped, sprayed dust pushes every spend past arkd's 40000 `maxTxWeight` (16 run near 13k). */
// TODO: stopgap. The real bound is arkd's `maxTxWeight` (/v1/info); compute the cap from it
// with a margin and a pinned per-input weight instead of assuming 16.
export const MAX_LOCKUP_SPEND_INPUTS = 16

const LOCKUP_SPEND_EXPIRY_MARGIN = 5 * 60

/**
 * One near-expiry input sinks the whole spend. Value picks WHICH outputs, never their
 * order: the covenant refund is index-aligned against the caller's array.
 */
export const boundedSpendInputs = (funded: readonly FundedOutput[], now: number): FundedOutput[] => {
  const usable = funded.filter(
    (output) => output.expiresAt === undefined || output.expiresAt - now > LOCKUP_SPEND_EXPIRY_MARGIN,
  )
  if (usable.length <= MAX_LOCKUP_SPEND_INPUTS) return usable
  const kept = new Set([...usable].sort((a, b) => b.value - a.value).slice(0, MAX_LOCKUP_SPEND_INPUTS))
  return usable.filter((output) => kept.has(output))
}

/**
 * What to write down after a refund of `outputs` went out. One spend takes only what
 * {@link boundedSpendInputs} selects, and `refund_outcome` takes the row out of every sweep for good, so it is
 * recorded only when that was all of them. Otherwise the row stays refundable for the rest.
 */
export const refundRecord = (
  outputs: readonly FundedOutput[],
  txid: string,
  now: number,
): { refund_ark_txid: string; refund_outcome?: 'pushed' } =>
  boundedSpendInputs(outputs, now).length === outputs.length
    ? { refund_outcome: 'pushed', refund_ark_txid: txid }
    : { refund_ark_txid: txid }

const spendable = (funded: readonly FundedOutput[], verb: string): FundedOutput[] => {
  const inputs = boundedSpendInputs(funded, nowSeconds())
  if (inputs.length === 0) {
    throw new Error(`nothing to ${verb}: every one of the ${funded.length} funded outputs expires too soon to spend`)
  }
  return inputs
}

/**
 * The outputs a BTC lockup is made of. Anyone can send an asset vtxo to the public lockup address,
 * and sats riding on one are not what the quote asked for. Refunds still take every output.
 */
export const satsOutputs = <O extends { assets?: readonly unknown[] }>(outputs: readonly O[]): O[] =>
  outputs.filter((o) => !o.assets?.length)

/**
 * What a claim spends: the asset-free outputs when they cover `amountSats`, else every output, so a
 * lockup that was paid out against an asset vtxo is still collected (the claim declares its assets).
 */
export const claimOutputs = (outputs: readonly FundedOutput[], amountSats: number): FundedOutput[] => {
  const clean = satsOutputs(outputs)
  return totalValue(clean) >= amountSats ? clean : [...outputs]
}

/**
 * Every outpoint this script has ever held — SPENT ONES INCLUDED, unlike {@link findLockups},
 * so {@link findClaimPreimage} can still find the claimed outpoint. `value` lets the receive
 * leg tell its own funding from a dust payment to a public address. Paged like findLockups;
 * unfiltered and `isVtxoSpent` for the reasons at {@link lockupSpendEvidence}.
 * `unrolled` is the SDK's `isUnrolled` — where the output lives, not whether it was
 * consumed: an unrolled one is spent on BITCOIN, out of {@link findClaimPreimage}'s reach.
 */
export const findLockupOutpoints = async (
  ctx: Pick<ArkadeContext, 'wallet'>,
  pkScriptHex: string,
): Promise<{ txid: string; vout: number; value: number; spent: boolean; unrolled: boolean }[]> => {
  const outpoints: { txid: string; vout: number; value: number; spent: boolean; unrolled: boolean }[] = []
  for await (const batch of vtxoPages(ctx.wallet.indexerProvider, { scripts: [pkScriptHex] })) {
    for (const vtxo of batch) {
      outpoints.push({
        txid: vtxo.txid,
        vout: vtxo.vout,
        value: Number(vtxo.value),
        spent: isVtxoSpent(vtxo),
        unrolled: vtxo.isUnrolled === true,
      })
    }
  }
  return outpoints
}

/**
 * Whether this script's money is provably GONE: it held at least one output and every one
 * is spent. `findLockups` is `spendableOnly`, so its empty answer cannot tell a spend from
 * a view that has not caught up — this asks for the spend itself. @see lockupSpendEvidence
 */
export const lockupProvablySpent = async (ctx: Pick<ArkadeContext, 'wallet'>, pkScriptHex: string): Promise<boolean> =>
  (await lockupSpendEvidence(ctx, pkScriptHex)) === 'spent'

/** The same read {@link lockupProvablySpent} makes, keeping the answer its boolean folds away: `unknown` — no output at all — is permanent, where `unspent` is a view that may still catch up. */
export type LockupSpendEvidence = 'unknown' | 'unspent' | 'spent'

/**
 * Unfiltered on purpose — every `getVtxos` state filter is opt-in narrowing, so none keeps
 * spent outputs. `isVtxoSpent`, not a `spentBy` test: the wire contract permits
 * `isSpent: true` with an empty `spentBy`. A SWEPT output is not a terminal spend, so a
 * swept batch stays actionable; no output at all is `unknown` (lag), never proof.
 * `spent` needs every page, being the one answer that lets a caller stop collecting.
 */
export const lockupSpendEvidence = async (
  ctx: Pick<ArkadeContext, 'wallet'>,
  pkScriptHex: string,
): Promise<LockupSpendEvidence> => {
  let seen = false
  for await (const batch of vtxoPages(ctx.wallet.indexerProvider, { scripts: [pkScriptHex] })) {
    for (const vtxo of batch) {
      seen = true
      if (!isVtxoSpent(vtxo)) return 'unspent'
    }
  }
  return seen ? 'spent' : 'unknown'
}

const withoutConditionWitness = (tx: Transaction): Transaction => {
  const copy = tx.clone()
  for (let i = 0; i < copy.inputsLength; i++) {
    const unknown = copy.getInput(i).unknown ?? []
    copy.updateInput(i, { unknown: unknown.filter((field) => ConditionWitness.decode(field) === null) })
  }
  return copy
}

/** Replaces rather than appends: arkd echoes a submitted witness back, and btcd refuses a duplicate PSBT key. */
const preimageSigner = (identity: ArkadeContext['identity'], preimage: Uint8Array) =>
  claimWithPreimageIdentity(
    { sign: (tx: Transaction, inputIndexes?: number[]) => identity.sign(withoutConditionWitness(tx), inputIndexes) },
    preimage,
  )

/** Spend a swap script's claim leaf, revealing the preimage; throws on any server response the SDK cannot verify. */
export const claimSwapScriptDetailed = async (
  ctx: ArkadeContext,
  script: ClaimableScript,
  funded: readonly FundedOutput[],
  preimage: Uint8Array,
  destination: string,
  beforeSubmit?: (attempt: ArkadeClaimAttempt) => Promise<void>,
  retry?: ArkadeClaimAttempt,
): Promise<{ txid: string; inputsActuallySubmitted: FundedOutput[] }> => {
  if (funded.length === 0) throw new Error('nothing to claim: no funded outputs')
  if (
    retry &&
    (funded.length > MAX_LOCKUP_SPEND_INPUTS ||
      funded.length !== retry.inputs.length ||
      funded.some(({ txid, vout, value }, i) => {
        const expected = retry.inputs[i]
        return expected?.txid !== txid || expected.vout !== vout || expected.value !== value
      }))
  ) {
    throw new Error('Arkade claim inputs differ from the recorded attempt')
  }
  // A retry already reserved these inputs. The caller has freshly checked that they remain spendable.
  const inputs = retry ? [...funded] : spendable(funded, 'claim')
  // Anyone can add an asset to a lockup; without its packet arkd refuses the claim, after we already paid.
  const assetPacket = refundAssetPacket(inputs, 'aggregate')
  const spend = {
    inputs: inputs.map((output) => ({
      txid: output.txid,
      vout: output.vout,
      value: output.value,
      tapLeafScript: script.claim(),
      tapTree: script.encode(),
      operatorKeyTweaks: script.arkadeTweaks?.('claim'),
    })),
    outputs: [
      { script: ArkAddress.decode(destination).pkScript, amount: BigInt(totalValue(inputs)) },
      ...(assetPacket ? [Extension.create([assetPacket]).txOut()] : []),
    ],
    serverUnrollScript: ctx.wallet.serverUnrollScript,
  }
  if (beforeSubmit || retry) {
    const { arkTx } = buildOffchainTx(spend.inputs, spend.outputs, spend.serverUnrollScript)
    if (retry && arkTx.id !== retry.txid) throw new Error('Arkade claim transaction differs from the recorded attempt')
    await beforeSubmit?.({ txid: arkTx.id, inputs: inputs.map(({ txid, vout, value }) => ({ txid, vout, value })) })
  }
  const txid = await signAndSubmitOffchainTx({
    ...spend,
    // Signs every checkpoint before submit, so each carries the preimage arkd demands there.
    identity: preimageSigner(ctx.identity, preimage),
    provider: ctx.wallet.arkProvider,
    // The leaf's own key, not the wallet's live one: a lockup quoted before a signer rotation is co-signed under it.
    verifyServerSignatures: { serverPubkey: script.serverKey ?? script.vhtlcOptions.server },
  })
  return { txid, inputsActuallySubmitted: inputs }
}

export const claimSwapScript = async (
  ctx: ArkadeContext,
  script: ClaimableScript,
  funded: readonly FundedOutput[],
  preimage: Uint8Array,
  destination: string,
): Promise<string> => (await claimSwapScriptDetailed(ctx, script, funded, preimage, destination)).txid

/**
 * Finalize OUR spend that arkd accepted and never finalized, which leaves the lockup spent with no output;
 * arkd answers finalizeTx on a tx it already finalized, as a one-shot submit does, with success.
 * Null unless every spent output went into one Arkade transaction through `leaf`: only that leaf rebuilds
 * the checkpoint txid arkd names as the spender, and it needs our signature.
 */
const finalizePendingSpend = async (
  ctx: ArkadeContext,
  leaf: TapLeafScript,
  tapTree: Uint8Array,
  pkScriptHex: string,
  signer: Pick<ArkadeContext['identity'], 'sign'>,
  expected?: ArkadeClaimAttempt,
): Promise<string | null> => {
  const spent: VirtualCoin[] = []
  const query = expected ? { outpoints: expected.inputs } : { scripts: [pkScriptHex] }
  for await (const batch of vtxoPages(ctx.wallet.indexerProvider, query)) {
    spent.push(...batch.filter((vtxo) => isVtxoSpent(vtxo)))
  }
  const arkadeTxids = new Set(spent.map((vtxo) => vtxo.arkTxId))
  const [arkTxid] = arkadeTxids
  if (spent.length === 0 || arkadeTxids.size !== 1 || !arkTxid) return null
  if (
    expected &&
    (expected.txid !== arkTxid ||
      spent.length !== expected.inputs.length ||
      !expected.inputs.every((input) =>
        spent.some((coin) => coin.txid === input.txid && coin.vout === input.vout && coin.value === input.value),
      ))
  ) {
    return null
  }
  const { checkpoints } = buildOffchainTx(
    spent.map(({ txid, vout, value }) => ({ txid, vout, value, tapLeafScript: leaf, tapTree })),
    [{ script: hex.decode(pkScriptHex), amount: BigInt(spent.reduce((sum, vtxo) => sum + vtxo.value, 0)) }],
    ctx.wallet.serverUnrollScript,
  )
  if (checkpoints.some((checkpoint, i) => checkpoint.id !== spent[i]!.spentBy)) return null
  // finalizeTx replaces arkd's stored signatures with the ones sent, so the server's must ride along. Only
  // its signatures are taken from the indexer's copy: what we sign is the checkpoint we rebuilt.
  const stored = new Map<string, Transaction>()
  for await (const batch of virtualTxPages(
    ctx.wallet.indexerProvider,
    checkpoints.map((c) => c.id),
  )) {
    for (const raw of batch) {
      const tx = Transaction.fromPSBT(base64.decode(raw))
      stored.set(tx.id, tx)
    }
  }
  const ours = hex.encode(await ctx.identity.xOnlyPublicKey())
  const signed = await Promise.all(
    checkpoints.map(async (checkpoint) => {
      const theirs = stored.get(checkpoint.id)
      if (!theirs) throw new Error(`pending spend ${arkTxid}: the indexer served no checkpoint ${checkpoint.id}`)
      const tx = await signer.sign(checkpoint, [0])
      const serverSigs = (theirs.getInput(0).tapScriptSig ?? []).filter(([key]) => hex.encode(key.pubKey) !== ours)
      tx.updateInput(0, { tapScriptSig: [...(tx.getInput(0).tapScriptSig ?? []), ...serverSigs] })
      return base64.encode(tx.toPSBT())
    }),
  )
  await ctx.wallet.arkProvider.finalizeTx(arkTxid, signed)
  return arkTxid
}

/** {@link finalizePendingSpend} through the claim leaf. */
export const finalizePendingClaim = (
  ctx: ArkadeContext,
  script: ClaimableScript,
  pkScriptHex: string,
  preimage: Uint8Array,
  expected?: ArkadeClaimAttempt,
): Promise<string | null> =>
  finalizePendingSpend(
    ctx,
    script.claim(),
    script.encode(),
    pkScriptHex,
    preimageSigner(ctx.identity, preimage),
    expected,
  )

/** {@link finalizePendingSpend} through the `refundWithoutReceiver` leaf. */
export const finalizePendingRefund = (
  ctx: ArkadeContext,
  script: CovenantSwapScript,
  pkScriptHex: string,
): Promise<string | null> =>
  finalizePendingSpend(ctx, script.refundWithoutReceiver(), script.encode(), pkScriptHex, ctx.identity)

/** Raw witness encoding of an empty stack: varint item count 0. */
export const EMPTY_RAW_WITNESS = Uint8Array.from([0x00])

/**
 * Insert the Extension OP_RETURN carrying the emulator packets, before the P2A
 * anchor that `buildOffchainTx` appends last. (The SDK has an equivalent helper
 * but keeps it module-private.)
 */
export const attachEmulatorPackets = (tx: Transaction, packets: Parameters<typeof Extension.create>[0]): void => {
  const out = Extension.create(packets).txOut()
  const anchorIndex = tx.outputsLength - 1
  const anchor = tx.getOutput(anchorIndex)
  if (!anchor?.script) throw new Error('transaction has no anchor output to displace')
  tx.updateOutput(anchorIndex, { script: out.script, amount: out.amount })
  tx.addOutput({ script: anchor.script, amount: anchor.amount ?? 0n })
}

/**
 * `per-input` is the covenant shape — its clause inspects the output at the
 * CURRENT INPUT'S index — and `aggregate` the signature-leaf shape.
 */
export type RefundOutputLayout = 'per-input' | 'aggregate'

/**
 * The asset packet a refund or claim of `funded` needs, or null when it carries none.
 * EVERY asset on EVERY input must be declared, not just the denominating one:
 * omitting one is refused with ASSET_NOT_FOUND, omitting all with `no asset packet`.
 */
export const refundAssetPacket = (
  funded: readonly FundedOutput[],
  layout: RefundOutputLayout,
): ReturnType<typeof createAssetPacket> | null => {
  const inputAssets = new Map<number, FundedAsset[]>()
  funded.forEach((output, vin) => {
    const assets = (output.assets ?? []).filter((entry) => entry.amount > 0n)
    if (assets.length === 0) return
    if (layout === 'per-input' && assets.length > 1) {
      throw new Error(
        `input ${vin} carries ${assets.length} assets, and the covenant bounds its output to exactly one asset: ` +
          'such a refund is unsatisfiable, and the emulator would report only OP_VERIFY failed',
      )
    }
    inputAssets.set(vin, [...assets])
  })
  if (inputAssets.size === 0) return null

  const outputCount = layout === 'per-input' ? funded.length : 1
  const totals = Array.from({ length: outputCount }, () => new Map<string, bigint>())
  for (const [vin, assets] of inputAssets) {
    const bucket = totals[layout === 'per-input' ? vin : 0]!
    for (const entry of assets) bucket.set(entry.assetId, (bucket.get(entry.assetId) ?? 0n) + entry.amount)
  }
  // Positional: receivers[i] IS output i, hence the elided `Recipient.address`.
  // `Omit` narrows the cast to that one field, so a later SDK field fails to compile.
  const receivers: Omit<Recipient, 'address'>[] = totals.map((bucket) => ({
    assets: [...bucket].map(([assetId, amount]) => ({ assetId, amount })),
  }))
  return createAssetPacket(inputAssets, receivers as Recipient[])
}

/**
 * Push a covenant refund: spend the funded outputs {@link boundedSpendInputs}
 * selects back to the refund destination the script commits to.
 *
 * The base program's refund leaf needs no signature of ours — its signers are
 * the Arkade server and the covenant-tweaked emulator key — so historically
 * the transaction went to the emulator unsigned. The extended (RFQ-family)
 * program's `refund` leaf is `nonInteractiveRefund`: server + RECEIVER +
 * emulator-tweaked key (confirmed in the SDK's own `ScriptV2`, which encodes
 * it as `MultisigTapscript([server, receiver, arkadeScriptKey])`). So we
 * always attempt to sign before submitting: on the base leaf our key is not
 * among its two signers, so the underlying signer finds nothing of ours to
 * sign and leaves the transaction untouched (same "sign what's ours, skip the
 * rest" contract {@link claimSwapScript} already relies on) — on the extended
 * leaf it supplies the one signature nothing else here can.
 *
 * ONLY VALID WHERE THE RECEIVER IS US. That holds on the SEND legs, where
 * `arkadeOpsFromContext` publishes `ctx.identity` as `providerPubkey`/receiver.
 * It does NOT hold on either RECEIVE leg: there the CLIENT is the receiver (it
 * is the beneficiary and generated `P`), so this function cannot produce the
 * receiver signature and a solver-initiated refund through this leaf will not
 * finalize without the client's cooperation.
 *
 * The receive legs therefore use {@link refundWithoutReceiverSwapScript} instead,
 * which spends `refundWithoutReceiver` (`client` + server after `refundLocktime`, no
 * receiver key). Not `refundUnilateral`: that drops the SERVER as well as the
 * receiver, so it is reachable only through the on-chain exit flow in
 * `arkade/unilateralExit.ts` — slow, paid for in the solver's own onchain fees,
 * and worth reaching for only once the Service has stopped answering at all.
 * `refundWithoutReceiver` keeps the server, so it is an ordinary offchain spend, and
 * its ABSOLUTE timelock is the same `refundLocktime` the receive orchestrators
 * already gate on.
 *
 * Once signed (or left alone), the transaction is submitted to the emulator —
 * or to arkd itself when arkd lists the covenant's co-signer key — which
 * executes the ArkadeScript against it, co-signs for the tweaked key
 * when it passes, and finalizes with the Arkade server. If the covenant does
 * not hold (wrong destination, short value), the emulator refuses, which is
 * the security model working, not an error to route around.
 *
 * Before `refundLocktime` matures, the server rejects with
 * FORFEIT_CLOSURE_LOCKED. Seconds-based locktimes mature against the chain
 * tip's timestamp, not wall clock, so a push right at the deadline can be
 * refused until the next block lands — callers should defer and retry.
 */
export const refundSwapScript = async (
  ctx: ArkadeContext,
  emulatorUrl: string,
  script: CovenantSwapScript,
  funded: readonly FundedOutput[],
  refundPkScript: Uint8Array,
): Promise<string> => {
  if (funded.length === 0) throw new Error('nothing to refund: no funded outputs')
  const inputs = spendable(funded, 'refund')

  const { arkTx, checkpoints } = buildOffchainTx(
    inputs.map((output) => ({
      txid: output.txid,
      vout: output.vout,
      value: output.value,
      tapLeafScript: script.refund(),
      tapTree: script.encode(),
      operatorKeyTweaks: script.arkadeTweaks('nonInteractiveRefund'),
    })),
    // One output PER input, index-aligned: the covenant inspects the output at
    // the CURRENT INPUT'S index (PUSHCURRENTINPUTINDEX ... INSPECTOUTPUTSCRIPTPUBKEY),
    // so input i's check is satisfied by output i and nothing else. A single
    // aggregate output would fail every input past the first.
    inputs.map((output) => ({ script: refundPkScript, amount: BigInt(output.value) })),
    ctx.wallet.serverUnrollScript,
  )

  const fundingTxids = [...new Set(inputs.map((output) => output.txid))]
  const { txs: fundingTxs } = await ctx.wallet.indexerProvider.getVirtualTxs(fundingTxids)
  const fundingByTxid = new Map<string, Uint8Array>()
  for (const raw of fundingTxs) {
    const tx = Transaction.fromPSBT(base64.decode(raw))
    fundingByTxid.set(tx.id, tx.toBytes(true))
  }
  inputs.forEach((output, vin) => {
    const sourceTx = fundingByTxid.get(output.txid)
    if (!sourceTx) throw new Error(`indexer produced no virtual tx for ${output.txid}: cannot prove the refund prevout`)
    setArkPsbtField(arkTx, vin, PrevArkTxField, sourceTx)
  })

  const assetPacket = refundAssetPacket(inputs, 'per-input')
  attachEmulatorPackets(arkTx, [
    EmulatorPacket.create(
      inputs.map((_, vin) => ({ vin, script: script.refundArkadeScript, witness: EMPTY_RAW_WITNESS })),
    ),
    ...(assetPacket ? [assetPacket] : []),
  ])

  // No index list: every input spends the same refund leaf, so all are
  // signed — same as claimSwapScript. Signed AFTER attaching the emulator
  // packets: those change the output set, and a signature over the
  // pre-packet outputs would not match the transaction actually submitted.
  // The unindexed form is what makes "skip leaves that aren't ours" work: the
  // SDK's own `Transaction.sign()` catches each input's "No taproot scripts
  // signed" internally and only surfaces an aggregate "No inputs signed",
  // which the SDK's identity wrapper specifically swallows.
  const signedArkTx = await ctx.identity.sign(arkTx)
  // Each checkpoint carries exactly one relevant input, index 0.
  // Unlike the arkTx above, an INDEXED sign call (`[0]`) goes straight to
  // `signIdx`, bypassing `Transaction.sign()`'s per-input try/catch — so on
  // the base program's refund leaf (no receiver signer), `signIdx` throws
  // "No taproot scripts signed" uncaught instead of leaving the checkpoint
  // untouched. Caught here to restore that same "sign what's ours, skip the
  // rest" contract claimSwapScript's checkpoint round gets for free.
  const signOurs = async (checkpoint: Transaction): Promise<Transaction> => {
    try {
      return await ctx.identity.sign(checkpoint, [0])
    } catch (error) {
      if (error instanceof Error && error.message.includes('No taproot scripts signed')) return checkpoint
      throw error
    }
  }

  const covenantKey = script.emulatorKey
  if (
    script.unifiedHtlc ||
    (covenantKey && operatorHolds(hex.encode(covenantKey), await ctx.wallet.arkProvider.getInfo()))
  ) {
    const response = await ctx.wallet.arkProvider.submitTx(
      base64.encode(signedArkTx.toPSBT()),
      checkpoints.map((c) => base64.encode(c.toPSBT())),
    )
    assertSubmittedArkTxid(response, signedArkTx, 'submitTx')
    const finals = await Promise.all(
      matchServerCheckpoints(response.signedCheckpointTxs, checkpoints, 'submitTx').map(async ({ server }) => {
        assertAllowedSighashTypes(server)
        return base64.encode((await signOurs(server)).toPSBT())
      }),
    )
    await ctx.wallet.arkProvider.finalizeTx(response.arkTxid, finals)
    return response.arkTxid
  }

  // The emulator verifies "non-arkd" signatures on checkpoints BEFORE it does
  // its own arkd-side handshake — this is a single submitTx call, so the
  // receiver's checkpoint signature has to be in place upfront.
  const signedCheckpoints = await Promise.all(checkpoints.map(signOurs))

  const emulator = new RestEmulatorProvider(emulatorUrl)
  const result = await emulator.submitTx(
    base64.encode(signedArkTx.toPSBT()),
    signedCheckpoints.map((c) => base64.encode(c.toPSBT())),
  )
  // We sign nothing here, but the recorded txid must still be OUR transaction:
  // witnesses cannot change a txid, so any other value means a misrouted or
  // forged response, and persisting it as the refund's txid would bury that.
  const returned = Transaction.fromPSBT(base64.decode(result.signedArkTx))
  if (returned.id !== arkTx.id) {
    throw new Error(`emulator returned Arkade transaction ${returned.id}, expected ${arkTx.id}`)
  }
  return returned.id
}

/**
 * Spend the `refundWithoutReceiver` leaf — `client` + Arkade server after
 * `refundLocktime`, with no receiver key and no emulator.
 *
 * This is the RECEIVE legs' solver recourse. There the solver funds the lockup
 * (so it plays the covenant's `client`) and the trader is `receiver`, which
 * makes {@link refundSwapScript}'s leaf unusable: it needs the signature of
 * the very party who benefits from withholding it.
 *
 * Because the leaf keeps the server and drops the covenant, this is an
 * ordinary arkd submission — the same shape {@link claimSwapScript}
 * uses — rather than the emulator round trip. Two consequences worth stating:
 *
 * - No emulator packets, so no ArkadeScript pins the destination. That is safe
 *   here precisely because the solver is BOTH the signer and the beneficiary;
 *   the covenant on {@link refundSwapScript} exists to make "anyone can push"
 *   safe for a client that holds no key, which is not this situation.
 * - A single aggregate output, not one per input. The per-input, index-aligned
 *   shape {@link refundSwapScript} needs is a covenant requirement
 *   (PUSHCURRENTINPUTINDEX ... INSPECTOUTPUTSCRIPTPUBKEY); without the covenant
 *   there is nothing to align against.
 *
 * The CLTV needs no handling here: `buildOffchainTx` reads `absoluteTimelock`
 * off the input tapscripts, sets the transaction's `lockTime` to the largest,
 * and makes the sequence non-final so it is enforced. Callers still must not
 * push before `refundLocktime` — the server rejects with FORFEIT_CLOSURE_LOCKED,
 * and seconds-based locktimes mature against the chain tip's timestamp rather
 * than wall clock, so a push right at the deadline can be refused until the
 * next block lands.
 */
export const refundWithoutReceiverSwapScript = async (
  ctx: ArkadeContext,
  script: CovenantSwapScript,
  funded: readonly FundedOutput[],
  refundPkScript: Uint8Array,
): Promise<string> => {
  if (funded.length === 0) throw new Error('nothing to refund: no funded outputs')
  const inputs = spendable(funded, 'refund')
  const assetPacket = refundAssetPacket(inputs, 'aggregate')
  return signAndSubmitOffchainTx({
    identity: ctx.identity,
    provider: ctx.wallet.arkProvider,
    inputs: inputs.map((output) => ({
      txid: output.txid,
      vout: output.vout,
      value: output.value,
      tapLeafScript: script.refundWithoutReceiver(),
      tapTree: script.encode(),
      operatorKeyTweaks: script.arkadeTweaks('refundWithoutReceiver'),
    })),
    outputs: [
      { script: refundPkScript, amount: BigInt(totalValue(inputs)) },
      ...(assetPacket ? [Extension.create([assetPacket]).txOut()] : []),
    ],
    serverUnrollScript: ctx.wallet.serverUnrollScript,
    verifyServerSignatures: { serverPubkey: script.serverKey },
  })
}
