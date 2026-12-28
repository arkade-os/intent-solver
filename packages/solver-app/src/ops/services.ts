/**
 * The service stack every long-lived mode and every operator command runs on.
 *
 * Separate from `cli.ts` so `src/ops/` can name it without importing the CLI
 * entrypoint, and so the admin console is handed the SAME object the money-mover uses:
 * Arkade coin reservations live in a process-local ledger, so anything that spends has
 * to run inside the process holding them.
 *
 * Owns both the shape and its construction. `createServices` cannot live in
 * `cli.ts`: that module runs `main()` on import, so re-exporting it would run
 * the CLI and exit the consumer's process.
 */

import { rearmPendingClaims } from './claims.js'
import { TickErrorTracker } from './tickErrors.js'
import type { OnchainSendBackend } from '@arkade-os/solver-core/ports/onchain.js'
import type { CorridorSet, CorridorReaderSet } from '@arkade-os/solver-core/core/corridor.js'
/** Aliased: `Corridor` in this file is corridorPolicy's closed union of pair names. */
import type { Corridor as CorridorPlugin } from '@arkade-os/solver-core/core/corridor.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { resolveDbLayout } from '@arkade-os/solver-corridors/db/layout.js'
import {
  findUndrainedOnchainReceive,
  undrainedOnchainReceiveMessage,
} from '@arkade-os/solver-corridors/db/onchainReceiveDrainGuard.js'
import { AdmissionControl } from '@arkade-os/solver-core/core/admission.js'
import { disabledRebalancePolicy, validateRebalancePolicy } from '@arkade-os/solver-core/core/rebalancePolicy.js'
import { RebalanceService } from './rebalance.js'
import { RebalanceStore } from './rebalanceStore.js'
import { createArkadeRebalanceSource } from './rebalanceRoutes.js'
import { createLndRebalanceBackend } from '@arkade-os/solver-rails-lnd/rebalance.js'
import { arkadeFundableSats, arkadeFundingOwed } from './pool.js'
import { covenantCosignerKey } from './cosigner.js'
import { RestEmulatorProvider } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { Address, OutScript } from '@scure/btc-signer'
import { corridorSetFromDeps, readerSetFromDeps, servedContractVersions } from './corridorSet.js'
import { resolveOnchainEsploraUrl, type Config } from '../config.js'
import type { PricingStrategy } from '@arkade-os/solver-core/core/pricing.js'
import { onchainCorridorPricing, onchainFeeRateSampler } from './onchainPricing.js'
import { onchainFloatSampler, type FloatSampler } from './floatSampler.js'
import { fundingTxVsize } from '@arkade-os/solver-rails/onchain/sizing.js'
import { esploraChainTip } from '@arkade-os/solver-rails/onchain/chainTip.js'
import { createEsploraClient } from '@arkade-os/solver-rails-esplora/esplora.js'
import type { Corridor } from '@arkade-os/solver-core/core/corridorPolicy.js'
import { SwapStore } from '@arkade-os/solver-corridors/db/swaps.js'
import { OnchainSendSwapStore } from '@arkade-os/solver-corridors/db/onchainSwaps.js'
import { OnchainSendMachine } from '@arkade-os/solver-corridors/machines/onchainSend.js'
import { EvmSendSwapStore } from '@arkade-os/solver-corridors-evm/db/evmSendSwaps.js'
import { EvmReceiveSwapStore } from '@arkade-os/solver-corridors-evm/db/evmReceiveSwaps.js'
import { setLatencyDiagnostics } from '@arkade-os/solver-core/util/diagnostics.js'
import { createJsonRpc } from '@arkade-os/solver-rails-evm/evm/rpc.js'
import { createEvmHtlcBackend } from '@arkade-os/solver-rails-evm/evm/backend.js'
import { probeLogScanRange } from '@arkade-os/solver-rails-evm/evm/logScanProbe.js'
import { probeTimelockClock } from '@arkade-os/solver-rails-evm/evm/timelockClock.js'
import { assertEvmClaimTraceSupport } from '@arkade-os/solver-rails-evm/evm/claimTraceProbe.js'
import { createEvmBroadcaster, nonceSourceFor } from '@arkade-os/solver-rails-evm/evm/broadcast.js'
import { createMarketPriceFeed } from '@arkade-os/solver-core/price/feed.js'
import { clampedBefore } from '@arkade-os/solver-core/core/limits.js'
import { addressFromPrivateKey } from '@arkade-os/solver-rails-evm/evm/transaction.js'
import { EvmSendSwapService } from '@arkade-os/solver-corridors-evm/send/evmOrchestrator.js'
import { EvmReceiveSwapService } from '@arkade-os/solver-corridors-evm/receive/evmOrchestrator.js'
import { evmSendArkadeDeps } from '@arkade-os/solver-corridors-evm/send/evmArkadeDeps.js'
import { evmReceiveArkadeDeps } from '@arkade-os/solver-corridors-evm/receive/evmArkadeDeps.js'
import {
  createArkadeContext,
  findClaimPreimage,
  findLockupOutpoints,
  MAX_LOCKUP_SPEND_INPUTS,
  type ArkadeContext,
} from '@arkade-os/solver-arkade/arkade/wallet.js'
import type { LightningBackend } from '@arkade-os/solver-core/ports/lightning.js'
import { FakeLightningBackend } from '@arkade-os/solver-rails-fake/ln/fake/backend.js'
import { LndLightningBackendAdapter } from '@arkade-os/solver-rails-lnd/ln/lnd/adapter.js'
import { FakeOnchainBackend } from '@arkade-os/solver-rails-fake/onchain/fake/backend.js'
import { LndOnchainAdapter } from '@arkade-os/solver-rails-lnd/onchain/lnd/adapter.js'
import {
  lightningRailFor,
  type LightningRail,
  type LightningRailHost,
  type EvmPayoutFundingRegistration,
} from './rails.js'
import { ONCHAIN_NETWORKS } from '@arkade-os/solver-rails/onchain/htlc.js'
import { arkadeOpsFromContext } from '@arkade-os/solver-corridors/send/arkadeOps.js'
import { SendSwapService } from '@arkade-os/solver-corridors/send/orchestrator.js'
import { OnchainSendSwapService } from '@arkade-os/solver-corridors/send/onchainOrchestrator.js'
import { ReceiveSwapStore } from '@arkade-os/solver-corridors/db/receiveSwaps.js'
import { AdminStore, type SwapApprovalRequest } from '../admin/db.js'
import { createNotifier } from './notify.js'
import { sinksFrom } from './notifySinks.js'
import { btcSwapSize, createBalanceSampler, createSwapOutcomeReporter } from './businessEvents.js'
import {
  createBalanceReportReader,
  formatBalanceReport,
  formatSourceRecovered,
  UNREADABLE_RETRY_MS,
} from './balanceReport.js'
import { balanceCheckpointScope, checkpointNotices, type BalanceCheckpoint } from './balanceCheckpoints.js'
import { createSwapSummaryReader } from './swapSummary.js'
import { fundSources, type FundSource } from './fundSources.js'
import { assetSource, describeAssetId } from '../admin/assets.js'
import { approvalGateFor } from './approvals.js'
import { sendCollateralFor } from './sendCollateral.js'
import type { ClaimCollateral } from '@arkade-os/solver-core/core/sendCollateral.js'
import { formatSats, type CorridorStates, type TransitionHook } from '@arkade-os/solver-core/core/businessEvent.js'
import { LN_SEND } from '@arkade-os/solver-corridors/corridors/lnSend.js'
import { LN_RECEIVE } from '@arkade-os/solver-corridors/corridors/lnReceive.js'
import { ONCHAIN_SEND } from '@arkade-os/solver-corridors/corridors/onchainSend.js'
import {
  EVM_SEND_NON_TERMINAL,
  EVM_SEND_EXPOSED,
  EVM_RECEIVE_NON_TERMINAL,
  EVM_RECEIVE_EXPOSED,
} from '@arkade-os/solver-core/core/evmSwapState.js'
import { assetMarketPolicy, type AssetMarketPricingView } from '@arkade-os/solver-core/core/assetMarketConfig.js'
import { applyOverrides } from '../admin/settings.js'
import { createOfferRefusalTail, type OfferRefusalRecorder } from '../admin/offerRefusals.js'
import { createRfqRefusalTail, type RfqRefusalRecorder } from '../admin/rfqRefusals.js'
import { ReceiveSwapService } from '@arkade-os/solver-corridors/receive/orchestrator.js'
import { driveCoupledPeers } from '@arkade-os/solver-corridors/coupledHandoff.js'
import { receiveArkadeOpsFromContext } from '@arkade-os/solver-corridors/receive/arkadeOps.js'
import { createAssetRfqShadow } from './assetRfqShadow.js'
import { createOnchainSendShadow } from './onchainSendShadow.js'
import { createReceiveShadow } from './receiveShadow.js'
import { createSendShadow } from './sendShadow.js'
import { json, log, messageOf, nowSeconds } from '@arkade-os/solver-core/util/poll.js'
import { watchRail, type RailWatch } from './railWatch.js'
import { createSerialiser } from '@arkade-os/solver-core/util/serialise.js'
import { QUOTE_RATE_LIMIT, QUOTE_RATE_WINDOW_SECONDS, RateLimiter } from '@arkade-os/solver-core/core/rateLimit.js'
import { committedAcrossCorridors } from './pool.js'
import {
  CANCELLED_BY_CONFLICT,
  OfferFillStore,
  NON_TERMINAL as OFFER_FILL_NON_TERMINAL,
} from '@arkade-os/solver-corridors/db/offerFills.js'
import { AssetOfferService, type AssetMarket } from './assetOffers.js'
import { offerOutputsAt } from '@arkade-os/solver-arkade/arkade/offerOutputs.js'
import { offerSettleFor } from '@arkade-os/solver-arkade/arkade/offerSettle.js'
import {
  AssetRfqSwapStore,
  NON_TERMINAL as ASSET_RFQ_NON_TERMINAL,
  EXPOSED as ASSET_RFQ_EXPOSED,
} from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import {
  AssetRfqSwapService,
  type AssetRfqMarket,
  carrierQuoteLifetimeSeconds,
} from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import type { ReadableAssetRfqMarket } from '@arkade-os/solver-corridors/corridors/assetRfq.js'
import {
  assetRfqMarketsFrom,
  offerMarketsFrom,
  recoverReadableMarkets,
  retainReadableMarkets,
  ungatedAssetSymbols,
} from './assetRfqMarkets.js'
import { marketServingDivergence } from './marketDivergence.js'
import { offerInventoryFor } from '@arkade-os/solver-arkade/arkade/offerFulfill.js'
import { offerExitDelay, offerScriptFrom, xOnlyPubkey } from '@arkade-os/solver-arkade/arkade/offerTerms.js'
import { quoteCosignerKey } from '@arkade-os/solver-arkade/arkade/cosignerKey.js'
import { largestOfferOutpoint, liveOfferOutpoints } from '@arkade-os/solver-arkade/arkade/offerOutpoints.js'
import { quotedOfferHexFor, quotedOfferSettleFor } from '@arkade-os/solver-arkade/arkade/quotedOfferSettle.js'
import { directFillRecoveryFor, unsentDirectFillProof } from './directFillRecovery.js'
import { createCarrierPinLedger, restoreCarrierAttemptPins } from '@arkade-taxi/client/fills'
import { taxiReceiveCarrierFor, taxiReceiveCarrierObserverFor } from './assetRfqTaxiAdapter.js'

export interface Services {
  directFillRecovery?: Awaited<ReturnType<typeof directFillRecoveryFor>>
  claimLightningCollateral?: ClaimCollateral
  /**
   * The ENVIRONMENT's configuration, exactly as `loadConfig()` read it.
   *
   * Deliberately not the effective policy — see {@link Services.policy}. An
   * override is reverted to it, and may not enable a corridor it disables.
   */
  config: Config
  /**
   * What this process actually quotes: {@link Services.config} with the
   * console's stored overrides. {@link Services.replacePolicy} moves this.
   *
   * The services were constructed from these values and nothing re-reads them,
   * which is why most settings changes need a restart. Anything that must AGREE
   * with what gets quoted — the ingress corridor gate, the open-RFQ bidder,
   * the registry card — reads this rather than `config`, or it would advertise
   * terms the corridor then refuses.
   */
  policy: Config
  /** What `createServices` resolved at startup, NEVER reassigned: the baseline the restart-pending badge diffs
   * against, since `replacePolicy` rewrites `policy` from ALL stored overrides at once. */
  readonly bootPolicy: Config
  /** What {@link Services.bootPolicy} was resolved from, so `pendingRestartKeys` can
   * tell an override already in force from one still waiting. */
  bootOverrides: Record<string, string>
  /**
   * The Arkade asset markets this process trades, from the console's stored rows.
   * {@link Services.replaceMarkets} refreshes it without a restart; EMPTY when none are configured.
   */
  assetMarkets: readonly AssetMarketPricingView[]
  store: SwapStore
  onchainStore: OnchainSendSwapStore
  receiveStore: ReceiveSwapStore
  /**
   * The EVM corridors' stores, or NULL when this deployment serves no token.
   *
   * Nullable rather than always-open, unlike the three BTC stores. Those are
   * opened unconditionally because every deployment has them; opening these
   * unconditionally would create two SQLite files on every solver that has
   * never heard of an ERC20, which is a visible change to a deployment that
   * asked for nothing. `config.evmCorridors` being empty is the signal.
   *
   * One store per DIRECTION, not per token: `token_address` is a column, so all
   * of a deployment's tokens share these two.
   */
  evmSendStore: EvmSendSwapStore | null
  evmReceiveStore: EvmReceiveSwapStore | null
  /**
   * The EVM corridors' orchestrators, or NULL on a deployment serving no token.
   *
   * `null` rather than `undefined`, unlike the three BTC services above. Those
   * are optional because each is independently switched off by
   * `corridorEnabled`; these two exist or do not TOGETHER, on whether a chain
   * is configured at all — the same condition their stores turn on. Matching
   * the stores' nullability keeps "does this deployment serve EVM?" one
   * question with one answer.
   *
   * One service per DIRECTION, not per token, for the reason the stores are:
   * a deployment has one `ERC20Swap` contract and every token it serves locks
   * inside it.
   */
  evmSendService: EvmSendSwapService | null
  evmReceiveService: EvmReceiveSwapService | null
  /**
   * The offer-packet path, or NULL when this deployment serves no market
   * (`OFFER_MARKETS` unset, which is the default).
   *
   * NOT a corridor, and absent from `corridors`/`readers` rather than missing
   * from them: both legs are on Arkade and the maker's covenant obliges the fill
   * to pay them, so there is no HTLC, no deadline and no refund for a corridor's
   * machinery to drive. @see ops/assetOffers.ts
   *
   * Nullable together with its store on one condition, the way the EVM pair is:
   * a deployment serving no market would otherwise get an `offer_fill` table it
   * never asked for and a subscription to a stream it has no use for.
   */
  offerStore: OfferFillStore | null
  assetOffers: AssetOfferService | null
  /** Priced subset of `OFFER_MARKETS` this process will actually fill. */
  liveOfferMarkets: readonly AssetMarket[]
  /** Offers DECLINED. NOT nullable beside the two above: a refusal is not a row. */
  offerRefusals: OfferRefusalRecorder
  rfqRefusals: RfqRefusalRecorder
  /**
   * The atomic class over RFQ. Always constructed, including with an empty
   * market list, so a dashboard row added after boot has a service to attach to.
   *
   * A CORRIDOR, unlike {@link Services.assetOffers} above, and the same
   * settlement: there the maker names the price and this solver decides, here
   * the client asks and this solver names it. Only the second is a negotiation,
   * so only the second has an `rfq_id`, a `valid_until` and rows a registry can
   * dispatch by pair. @see corridors/assetRfq.ts
   *
   * ONE store and ONE service for every market, with a corridor per market per
   * DIRECTION — the shape the EVM family already has, and for the same reason:
   * the pair carries the asset id, so the registry key is per market.
   */
  assetRfqStore: AssetRfqSwapStore
  assetRfqService: AssetRfqSwapService
  assetRfqMarkets: readonly AssetRfqMarket[]
  /** Rebuild in-memory markets from the console store and swap the live corridor set. */
  replaceMarkets(): Promise<void>
  replacePolicy(next: Config): Promise<void>
  /**
   * Settings overrides and the action audit log, in their own database. Open
   * whether or not the console is running: operator actions are auditable from
   * the CLI too.
   */
  adminStore: AdminStore
  arkade: ArkadeContext
  /**
   * Per-swap failure state: what is failing, how often, and which swaps are held off.
   * On Services because the watch loop clears it and the console reads it, and neither
   * is inside createServices.
   */
  tickErrors: TickErrorTracker
  rebalance?: RebalanceService
  rebalanceStore?: RebalanceStore
  /**
   * The BTC rail's two legs, or NULL on a deployment that serves no BTC corridor.
   *
   * Both, not just `SendBackend`: the receive corridor needs the hold-invoice half
   * (`createHoldInvoice`/`getHoldState`/`settleHold`).
   *
   * Nullable together, because they are one wallet (@see ops/rails.ts) and one
   * knob selects them — `config.lnBackend === null`, which `loadConfig` permits
   * only while all three BTC corridors are disabled. Nothing that runs on such a
   * deployment legitimately reads either; `requireLn`/`requireOnchain` are what
   * an accidental read gets, and they say which deployment this is rather than
   * reporting a zero balance.
   */
  ln: LightningBackend | null
  onchain: OnchainSendBackend | null
  /**
   * Present iff the corridor is enabled (`corridorEnabled`). Absent means the
   * pair is refused as unsupported at the ingress — what a solver that does
   * not serve it should say — and the watch loop simply has nothing to drive.
   *
   * Still named individually because `src/ops/` reaches specific corridors for
   * specific operator actions (`reclaimOnchainHtlc`, `settleRefundDeposits`,
   * `refundNow`), and those are per-corridor by nature rather than something
   * the registry generalises. The registry below is what every CORRIDOR-AGNOSTIC
   * caller uses; these three are the deliberate exception, not a leftover.
   */
  service?: SendSwapService
  onchainService?: OnchainSendSwapService
  /** Exposed so `railWithdraw` can drop it: that spend leaves no row to count. */
  onchainFloat?: FloatSampler
  receiveService?: ReceiveSwapService
  /**
   * The corridors this deployment SERVES, keyed by pair.
   *
   * Exactly the enabled ones, because a corridor is registered only when its
   * service exists. The sweep drives this and the transports quote through it.
   *
   * Deliberately NOT the set the console reads — see {@link Services.readers},
   * which is wider by exactly the corridors an operator switched off.
   */
  corridors: CorridorSet
  /**
   * What the console and `rfq_status_request` read. Wider than
   * {@link Services.corridors}: a corridor an operator switched off keeps its
   * in-flight swaps listed and its negotiations answerable.
   */
  readers: CorridorReaderSet
  /**
   * Refresh the balance business events report. ABSENT with no sink configured,
   * sparing an unconfigured deployment the ~951ms wallet read. The daemon drives
   * it; nothing on the money path does. @see ops/businessEvents.ts
   */
  sampleBalances?: () => Promise<void>
  /** Post every fund source's balance to the sinks. ABSENT without a sink or `BALANCE_REPORT_INTERVAL_MINUTES`. */
  reportBalances?: () => Promise<void>
  onBalanceCheckpoint?: (checkpoint: BalanceCheckpoint) => void
  /** Emulator signer key (compressed hex), fetched once at startup. */
  emulatorPubkey: string
  /** Provider x-only pubkey (hex) — the relay address clients send offers to. */
  providerPubkey: string
  close(): Promise<void>
}

/**
 * An endpoint's HOST, for saying which one answered without saying how.
 *
 * RPC urls routinely carry the API key in the path or query
 * (`.../v2/<key>`), so printing one into a log or a crash message hands the
 * credential to whatever aggregator collects them. The host names the provider,
 * which is all an operator needs to act. An unparseable url yields no fragment
 * of itself rather than falling back to the raw string.
 */
export const endpointHost = (raw: string): string => {
  try {
    return new URL(raw).host
  } catch {
    return '(unparseable url)'
  }
}

/**
 * Open the BTC rail `config.lnBackend` names — BOTH legs, from one place.
 *
 * Built-ins are answered here, not through the registry, so a consumer's rail can never shadow them.
 */
/** A refusing LND closes the rail gate within one interval; a stalled probe within three (`watchRail`). */
const RAIL_PROBE_MS = 5_000

const createRail = async (
  config: Config,
  host: LightningRailHost,
): Promise<LightningRail & { probe?: () => Promise<void> }> => {
  if (config.lnBackend === 'fake') {
    return {
      ln: new FakeLightningBackend(config.fakeLnStatePath, config.profile.invoicePrefix),
      onchain: new FakeOnchainBackend(5, 0, ONCHAIN_NETWORKS[config.network]),
    }
  }
  if (config.lnBackend === 'lnd') {
    // loadConfig() only produces lnBackend: 'lnd' together with a populated lnd config. Opened, not probed: a
    // node that is down leaves its corridors refusing (`watchRail`) instead of the whole solver crash-looping.
    const ln = LndLightningBackendAdapter.open(config.lnd!)
    const onchain = LndOnchainAdapter.open({ ...config.lnd!, esploraUrl: resolveOnchainEsploraUrl(config) })
    return { ln, onchain, rebalance: createLndRebalanceBackend(ln, onchain), probe: () => ln.probe() }
  }
  // Non-null: the caller only reaches this for a configured rail.
  const rail = lightningRailFor(config.lnBackend!)
  if (rail === undefined) {
    throw new Error(
      `no lightning rail is registered as '${config.lnBackend}' — registerLightningRail must run before loadConfig`,
    )
  }
  return rail.create(config, host)
}

/**
 * The corridor READERS alone, over the swap stores, touching no network.
 *
 * For read-only reporting — `pnl` today. {@link createServices} cannot serve it:
 * that function creates the Lightning rail, the Arkade context and calls
 * `RestEmulatorProvider.getInfo()` before it returns, so a report of what the
 * book DID would refuse to run whenever a rail is down. That is precisely when
 * an operator wants it, and `timeline` already shows the lighter shape by
 * opening its store directly.
 *
 * Nothing is CONTACTED: the overrides and the asset markets come out of the
 * admin store exactly as `createServices` reads them, so a market an operator
 * configured is reported on without a network call. Not read-only, though —
 * every `open()` runs its own additive migration, so this writes DDL to a
 * database the live solver may also have open.
 *
 * READERS, never corridors: a reader needs only a store, which is the whole
 * reason `CorridorReader` is split from `Corridor`. Nothing returned here can
 * quote or move money. Consumer corridors injected through
 * `createServices({ corridors })` are absent — nothing in this binary passes
 * any, but an embedder's would be counted by `/api/pnl` and not by the CLI.
 */
export const openReportReaders = async (
  config: Config,
): Promise<{ readers: CorridorReaderSet; close: () => Promise<void> }> => {
  // Named as they open, so a throw partway through still closes what already
  // did — and so each close is isolated the way `Services.close()` isolates its
  // own. A close that throws out of the CLI's `finally` would otherwise replace
  // the real error with itself.
  const opened: Array<[string, { close: () => Promise<void> }]> = []
  const track = <T extends { close: () => Promise<void> }>(name: string, store: T): T => {
    opened.push([name, store])
    return store
  }
  const close = async () => {
    for (const [name, store] of [...opened].reverse()) {
      try {
        await store.close()
      } catch (error) {
        log(`close(${name}) failed:`, error instanceof Error ? error.message : String(error))
      }
    }
  }

  try {
    const layout = resolveDbLayout(config.swapDbPath)
    const swapFile = betterSqliteDriver(config.swapDbPath)
    const shared = layout.consolidated ? swapFile : undefined
    const store = track('store', await SwapStore.open(swapFile))
    const onchainStore = track('onchainStore', await OnchainSendSwapStore.open(shared ?? layout.onchainSend))
    const receiveStore = track('receiveStore', await ReceiveSwapStore.open(shared ?? layout.receive))
    const servesEvm = config.evmCorridors.length > 0
    const evmSendStore = servesEvm ? track('evmSendStore', await EvmSendSwapStore.open(swapFile)) : null
    const evmReceiveStore = servesEvm ? track('evmReceiveStore', await EvmReceiveSwapStore.open(swapFile)) : null
    const adminStore = track('adminStore', await AdminStore.open(shared ?? layout.admin))

    const policy = applyOverrides(config, await adminStore.getOverrides())
    const assetMarkets = assetMarketPolicy(await adminStore.listMarkets())
    // Zero dust, and no wallet asked for one: this set only ever READS rows.
    const assetRfqMarkets = assetRfqMarketsFrom(assetMarkets.pricing, { dustSats: 0n, pricedByDefault: false })
    // Opened with an EMPTY market list too, or a negotiation a deleted market
    // left live has no reader and no later `rebuild` to build one. Gated on the
    // table rather than opened outright, because `open()` would create it.
    const openAssetRfq = assetRfqMarkets.length > 0 || (await AssetRfqSwapStore.tableExists(swapFile))
    const assetRfqStore = openAssetRfq ? track('assetRfqStore', await AssetRfqSwapStore.open(swapFile)) : null
    const readableAssetRfqMarkets = assetRfqStore
      ? recoverReadableMarkets(assetRfqMarkets, await assetRfqStore.listNonTerminal())
      : assetRfqMarkets

    const readers = readerSetFromDeps({
      store,
      onchainStore,
      receiveStore,
      ...(evmSendStore ? { evmSendStore } : {}),
      ...(evmReceiveStore ? { evmReceiveStore } : {}),
      evmCorridors: policy.evmCorridors,
      ...(assetRfqStore ? { assetRfqStore } : {}),
      assetRfqMarkets: readableAssetRfqMarkets,
    })

    return { readers, close }
  } catch (error) {
    await close()
    throw error
  }
}

/**
 * Build the full service stack.
 *
 * The Lightning and Arkade wallets are initialised SEQUENTIALLY on purpose: two
 * Lightning-backend wallets in one process tear each other down when brought up
 * concurrently, and keeping every init serial means no command can ever hit
 * that, whatever combination of wallets it needs.
 *
 * Only ENABLED corridors get a service (`<CORRIDOR>_ENABLED`; see
 * `corridorEnabled` in src/config.ts): a disabled one is refused by name at
 * the ingress rather than quoted and failed per swap. The stores stay open
 * regardless — rows a corridor wrote while it was enabled stay readable, and
 * its own refund tooling keeps working (`opts.allCorridors`, used by the
 * one-shot operator commands that unwind EXISTING rows and never open an
 * ingress; disabling a corridor must not strand the tools that refund it).
 *
 * `opts.corridors` registers consumer corridors beside the built-ins: same
 * sweep, same ingress, same status route. They are not subject to
 * `corridorEnabled`, which is keyed by the closed union of built-in pairs — a
 * consumer passes the corridors it wants served.
 *
 * `opts.rebalance: 'active'` makes this process the one that drives wallet rebalancing; omitted, it only
 * reads that state. The daemon commands pass it, and so must an embedding host that wants rebalancing.
 * `opts.directFills: 'active'` likewise makes this the process that recovers journalled direct fills at
 * boot. A one-shot must not: its sweep would abandon the daemon's fill between journal and submission.
 */
export const createServices = async (
  config: Config,
  opts?: {
    allCorridors?: boolean
    corridors?: readonly CorridorPlugin[]
    rebalance?: 'active'
    directFills?: 'active'
  },
): Promise<Services> => {
  setLatencyDiagnostics(config.latencyDiagnostics)
  const settingPath = (id: string): string => config.configPaths?.get(id) ?? id
  // One file on a fresh install, the five it already has on an existing one —
  // see src/db/layout.ts for why nothing ever moves rows between them.
  const layout = resolveDbLayout(config.swapDbPath)
  // The swap file is opened in BOTH layouts: consolidated it holds every
  // corridor, split it still holds the Lightning send tables AND the EVM ones
  // (src/db/layout.ts explains why a corridor with no previous release has no
  // legacy file to preserve). One driver for it either way, so the EVM stores
  // never open a second connection to a file this process already has open.
  const swapFile = betterSqliteDriver(config.swapDbPath)
  // Consolidated, every store shares ONE connection. Safe because no two
  // stores name the same table or index, and the driver makes every other
  // statement wait while a `driver.transaction()` is open on this handle.
  // Each store still gets its own `close()`; better-sqlite3's is a no-op after
  // the first, and `Services.close()` isolates each step anyway.
  const shared = layout.consolidated ? swapFile : undefined
  // Refuse to drive money while a corridor #292 retired still has live rows this
  // build cannot touch; the override lets an operator proceed and abandon them.
  const undrained = await findUndrainedOnchainReceive(config.swapDbPath, swapFile)
  if (undrained.count > 0 && !config.allowUndrainedOnchainReceive) {
    await swapFile.close()
    throw new Error(undrainedOnchainReceiveMessage(undrained))
  }
  const store = await SwapStore.open(swapFile)
  const onchainFile = shared ?? betterSqliteDriver(layout.onchainSend)
  const receiveFile = shared ?? betterSqliteDriver(layout.receive)
  const onchainStore = await OnchainSendSwapStore.open(onchainFile)
  const receiveStore = await ReceiveSwapStore.open(receiveFile)
  // NOT opened unconditionally, unlike the three above. A deployment serving no
  // token would otherwise get EVM tables it never asked for, which is a visible
  // change for a solver that has never heard of an ERC20. One store per
  // DIRECTION rather than per token — `token_address` is a column.
  const servesEvm = config.evmCorridors.length > 0
  const evmSendStore = servesEvm ? await EvmSendSwapStore.open(swapFile) : null
  const evmReceiveStore = servesEvm ? await EvmReceiveSwapStore.open(swapFile) : null
  const claimCollateral = await sendCollateralFor(swapFile, onchainFile, receiveFile)
  const evmSendPeers = evmSendStore ? [evmSendStore] : []
  // Opened unconditionally, even when the console is off: the audit log is
  // written by operator actions the CLI can run too, and a store that exists
  // only sometimes is a branch every caller would have to think about.
  const adminStore = await AdminStore.open(shared ?? layout.admin, nowSeconds, {
    // `config`, not `policy`: neither field is override-able, and `policy` is not resolved until below this.
    offerMarkets: config.offerMarkets,
    tokens: config.assetRfqTokens,
    markets: config.documentMarkets,
  })
  for (const line of adminStore.seededMarkets) log(`market — ${line}`)
  for (const line of adminStore.repairedServing) log(`market serving repaired — ${line}`)
  // Empty sinks make `post` a no-op, so a deployment that configures nothing
  // gets today's behaviour exactly: no timer, no network call, no failure.
  const notifySinks = sinksFrom(config.notify, globalThis.fetch as never)
  const notifier = createNotifier({
    sinks: notifySinks,
    label: config.solverName ?? undefined,
    onDeliveryFailed: (sinkName, error) =>
      log(`notification to ${sinkName} failed:`, error instanceof Error ? error.message : String(error)),
  })

  // Sampled on a timer, never on the event path: `getBalance()` awaits the same
  // unfiltered `contractSnapshot()` as `getSpendableVtxos()` (~951ms measured)
  // and races a `getBoardingUtxos()`. The Lightning read is the same class of
  // call. The swap's own amount is read off its row later, not here.
  const balances = createBalanceSampler({
    readArkadeAvailableSats: async () => (await arkade.wallet.getBalance()).available,
    ...(config.lnBackend === null
      ? {}
      : {
          readLightning: async () => {
            if (rail === null) throw new Error('lightning balance sampled with no rail')
            const balance = await rail.ln.getBalance()
            return { availableSats: balance.availableSats, incomingSats: balance.incomingSats }
          },
        }),
    now: nowSeconds,
    onError: (error) => log('balance sample failed:', error instanceof Error ? error.message : String(error)),
  })

  const satsTerms =
    (load: (id: string) => Promise<{ amountSats: number; payoutSats: number | null }>) =>
    async (id: string): Promise<string> => {
      const row = await load(id)
      return btcSwapSize(row.amountSats, row.payoutSats)
    }

  const announceOutcomes = (
    target: { onTransition?: TransitionHook },
    corridor: string,
    states: CorridorStates,
    terms: (id: string) => Promise<string>,
    resolved?: (id: string) => Promise<boolean>,
  ) => {
    target.onTransition = createSwapOutcomeReporter({
      corridor,
      states,
      balances,
      lightning: config.lnBackend !== null,
      terms,
      ...(resolved ? { resolved } : {}),
      post: (text) => notifier.post(text),
      now: nowSeconds,
      onError: (error) => log('business event failed:', error instanceof Error ? error.message : String(error)),
    })
  }

  // Against each store's OWN descriptor, never a shared word list.
  // Lightning send quotes the invoice and has no payout column.
  announceOutcomes(
    store,
    LN_SEND.pair,
    LN_SEND.states,
    satsTerms(async (id) => {
      const row = await store.get(id)
      return { amountSats: row.amountSats, payoutSats: null }
    }),
  )
  announceOutcomes(
    onchainStore,
    ONCHAIN_SEND.pair,
    ONCHAIN_SEND.states,
    satsTerms(async (id) => {
      const row = await onchainStore.get(id)
      return { amountSats: row.amountSats, payoutSats: row.payoutSats }
    }),
  )
  announceOutcomes(
    receiveStore,
    LN_RECEIVE.pair,
    LN_RECEIVE.states,
    satsTerms(async (id) => {
      const row = await receiveStore.get(id)
      return { amountSats: row.amountSats, payoutSats: row.payoutSats }
    }),
  )
  // Both EVM stores serve every token, so the label names the LEG.
  if (evmSendStore) {
    announceOutcomes(
      evmSendStore,
      'arkade:BTC->ethereum',
      {
        live: EVM_SEND_NON_TERMINAL,
        exposed: EVM_SEND_EXPOSED,
        delivered: ['claimed'],
      },
      satsTerms(async (id) => {
        const row = await evmSendStore.get(id)
        return { amountSats: row.amountSats, payoutSats: row.payoutSats }
      }),
    )
  }
  if (evmReceiveStore) {
    announceOutcomes(
      evmReceiveStore,
      'ethereum->arkade:BTC',
      {
        live: EVM_RECEIVE_NON_TERMINAL,
        exposed: EVM_RECEIVE_EXPOSED,
        delivered: ['claimed'],
      },
      satsTerms(async (id) => {
        const row = await evmReceiveStore.get(id)
        return { amountSats: row.amountSats, payoutSats: row.payoutSats }
      }),
    )
  }

  /**
   * ONE control for every corridor, deliberately. Each service would happily
   * make its own, and that still bounds a corridor against itself — but the
   * cap is global, so two corridors quoting at once must contend for the
   * same headroom or the bound is only ever per-corridor again.
   */
  let runtimeRebalance: RebalanceService | undefined
  let rebalanceTimer: ReturnType<typeof setInterval> | undefined
  const inventoryAdmission: AdmissionControl = new AdmissionControl(async (request) => {
    const rebalancePolicy = runtimeRebalance?.policy()
    if (
      !request.pair.includes('->arkade:') ||
      (!rebalancePolicy?.maxDebitSats && inventoryAdmission.outstandingInventorySats('arkade') === 0)
    ) {
      return undefined
    }
    return {
      poolId: 'arkade',
      requiredSats: request.giveSats,
      available: { sats: await arkadeFundableSats(arkade), ageMs: 0 },
      owedSats: async () => (rebalancePolicy?.reserveSats ?? 0) + (await arkadeFundingOwed(services.readers)),
    }
  })
  const admission = inventoryAdmission
  const quoteLimiter = new RateLimiter(QUOTE_RATE_LIMIT, QUOTE_RATE_WINDOW_SECONDS, nowSeconds)
  /**
   * ONE tracker for every corridor: the backoff exists so a FAILING BACKEND is
   * not hammered, and the corridors share their backends.
   */
  const tickErrors = new TickErrorTracker()
  const tickErrorLogger =
    (label: string) =>
    (id: string, error: unknown): void => {
      const { line } = tickErrors.record(id, error)
      if (line) log(`${label} ${id} failed:`, line)
    }
  const wireTickErrors = (
    service: {
      onTickError?: (id: string, error: unknown) => void
      onTickSuccess?: (id: string) => void
      shouldSkipTick?: (id: string) => boolean
    },
    label: string,
  ): void => {
    service.onTickError = tickErrorLogger(label)
    service.onTickSuccess = (id) => tickErrors.clear(id)
    service.shouldSkipTick = (id) => tickErrors.shouldSkip(id)
  }
  const bootOverrides = await adminStore.getOverrides()
  const policy = applyOverrides(config, bootOverrides)
  const rangesOf = (of: Config) => ({
    ...of.corridorLimits,
    ...Object.fromEntries(of.evmCorridors.map((evm) => [evm.corridor, evm.limits])),
  })
  const liveRanges = rangesOf(policy)
  const unclamped = clampedBefore(config.network, config.limits, rangesOf(config))
  if (unclamped.length > 0) {
    // stderr, so it outlives a boot log nobody reads: these bounds were capped until this release.
    console.warn(
      `[${new Date().toISOString()}] WARNING limits — ${unclamped.length} configured bound(s) were capped by releases before this and now apply as set: ` +
        `${unclamped.map(({ corridor, field }) => `${corridor ?? 'deployment'}.${field}`).join(', ')}; re-check them against limits.maxExposedSats`,
    )
  }
  for (const { corridor, field, now, was } of unclamped) {
    const [bound, before] = field === 'maxSats' ? ['max', 'at most'] : ['min', 'at least']
    const live = (corridor === null ? policy.limits : liveRanges[corridor]!)[field]
    log(
      `limits — the config sets ${corridor ?? 'the deployment (limits.maxSwapSats)'} ${bound} to ${now} sats; releases before this allowed ${before} ${was}` +
        (live === now ? '' : `; a console override makes it ${live}`),
    )
  }
  if (unclamped.length > 0) {
    log(
      `limits — admission caps the total in flight at ${policy.maxExposedSats} sats (limits.maxExposedSats or its console override; unset, 3 × the deployment max)`,
    )
  }

  const assetThresholds = new Map<string, bigint>(
    config.assetRfqTokens.flatMap((token) =>
      token.approvalThresholdUnits === null ? [] : [[token.assetId, token.approvalThresholdUnits] as const],
    ),
  )
  const assetSymbols = new Map(config.assetRfqTokens.map((token) => [token.assetId, token.symbol]))

  // Logged, not refused: gating only some assets is legitimate, but a silently
  // ungated one is the belief gap this gate exists to close. OFFER_MARKETS is
  // enumerated too — its assets carry no symbol, so no threshold can name them.
  if (policy.approvalThresholdSats !== null || assetThresholds.size > 0) {
    const ungated = ungatedAssetSymbols(config.assetRfqTokens)
    if (ungated.length > 0) {
      log(`approval gate: no approvalThreshold in assets for ${ungated.join(', ')} — payouts in them are ungated`)
    }
    const offerAssets = [...new Set(policy.offerMarkets.flatMap((m) => [m.a, m.b]))].filter(
      (id): id is string => id !== null && !assetThresholds.has(id),
    )
    if (offerAssets.length > 0) {
      log(
        `approval gate: offers.markets pays ${offerAssets.join(', ')} with no threshold — ` +
          'list the asset in assets to give it an approvalThreshold',
      )
    }
  }

  const heldAmount = (request: SwapApprovalRequest): string =>
    request.assetId === null
      ? `${formatSats(Number(request.amount))} sats`
      : `${request.amount} ${assetSymbols.get(request.assetId) ?? request.assetId} units`

  /** One send leg's gate, or nothing. Send legs only — @see ops/approvals.ts */
  const gateFor = (corridor: string) =>
    approvalGateFor({
      thresholdSats: policy.approvalThresholdSats,
      assetThresholds,
      corridor,
      store: adminStore,
      onUngatedAsset: (assetId) =>
        log(`approval gate: ${corridor} paid out ${assetSymbols.get(assetId) ?? assetId}, which has no threshold`),
      onHeld: (request) => {
        log(`swap ${request.swapId} on ${request.corridor} held for approval: ${heldAmount(request)}`)
        notifier.post(
          `APPROVAL NEEDED — ${request.corridor} — ${request.swapId} — ${heldAmount(request)}.\n` +
            'The solver will NOT pay until this is approved in the console (approve-swap), and will refuse it ' +
            'automatically if the swap’s own deadline passes first.',
        )
      },
    })
  /**
   * The asset markets, read once from the same store and validated HERE.
   *
   * THROWS on a stored market that no longer validates instead of silently
   * dropping operator state. This is deliberately stricter than a bad override,
   * which is only a preference and may be skipped without changing what markets
   * the deployment trades.
   *
   * NO FEED PROBE. Whether the URL answers today is deliberately not a boot
   * condition: it was checked when the market was written, the runtime already
   * fails closed on a read that fails, and making a solver's startup depend on a
   * third party's uptime would take three unrelated BTC corridors down with a
   * price API. @see admin/routes/markets.ts
   */
  const marketRows = await adminStore.listMarkets()
  for (const line of marketServingDivergence(
    marketRows,
    {
      offerMarkets: config.offerMarkets,
      tokens: config.assetRfqTokens,
    },
    config.configPaths,
  )) {
    log(`market serving divergence — ${line}`)
  }
  const assetMarkets = assetMarketPolicy(marketRows)
  // NULL exactly when `config.lnBackend` is, which `loadConfig` permits only
  // while all three BTC corridors are disabled — a deployment serving EVM or
  // asset flow alone, which has no use for a Lightning node and is not made to
  // stand one up. Nothing below constructs a BTC corridor without it.
  const rail =
    config.lnBackend === null
      ? null
      : await createRail(config, {
          sql: swapFile,
          assertNoPendingOutgoing: async () => {
            const pending =
              (await store.countByStates(['funded', 'paying', 'paid', 'claiming', 'stuck'])) +
              (await onchainStore.countByStates(OnchainSendMachine.where('outgoing')))
            if (pending > 0) throw new Error('cannot initialize wallet budget with pending outgoing swaps')
          },
        })
  const railUpAtBoot = rail?.probe
    ? await rail.probe().then(
        () => true,
        () => false,
      )
    : true
  const arkade = await createArkadeContext(config.arkade)
  // The emulator key is read at startup and snapshotted per swap; a rotation
  // only affects new quotes, never the reconstruction of funded scripts.
  const emulatorInfo = await new RestEmulatorProvider(config.emulatorUrl).getInfo()
  const emulatorPubkey = covenantCosignerKey(config.network, emulatorInfo.signerPubkey)
  if (emulatorPubkey !== emulatorInfo.signerPubkey) {
    log(`emulator reports ${emulatorInfo.signerPubkey}; covenants keep the pinned ${emulatorPubkey}`)
  }
  const arkadeOps = await arkadeOpsFromContext(arkade, { url: config.emulatorUrl, pubkey: emulatorPubkey })

  /**
   * The offer-packet path. Off unless a market is named, like the EVM pair, and
   * in the swap file for the reason `db/layout.ts` gives about the EVM tables:
   * `offer_fill` has no previous release and so no legacy split file to preserve.
   *
   * The solver is always the TAKER here, and nothing in this construction can
   * publish an offer — there is no maker seam to configure.
   *
   * Read off `policy`, not `config`, by the rule this file states for anything
   * that decides what gets served. No override touches these three today, so the
   * two carry the same values — reading `policy` is what keeps that true if one
   * is ever added, rather than something to remember at that point.
   */
  // The env opener is kept one release for a deployment that has not seeded yet.
  // RESTART-GATED either way: a row flipped on a process that booted without
  // either reaches `assetOffers?.replaceMarkets` on a NULL service and no-ops.
  const servesOffers = policy.offerMarkets.length > 0 || marketRows.some((row) => row.enabled && row.servesOffer)
  const liveOfferMarkets = offerMarketsFrom(assetMarkets.pricing)
  const recoverOffers = (await arkade.directFills.list()).some((attempt) => attempt.parent.kind === 'offer')
  // Gated on the table, never opened outright: `open` would add DDL to one that never served offers.
  const openOffers = servesOffers || recoverOffers || (await OfferFillStore.tableExists(swapFile))
  const offerStore = openOffers ? await OfferFillStore.open(swapFile) : null
  // The daemon alone, as for the journal sweep: unserved, it claims no row until restart, so `selecting` sent nothing.
  if (offerStore && !servesOffers && opts?.directFills === 'active')
    for (const row of await offerStore.listNonTerminal())
      if (row.state === 'filling' && row.fillPhase === 'selecting') await offerStore.revertUnsubmitted(row.id)
  const leg = (assetId: string | null, amount: bigint) =>
    `${amount} ${assetId === null ? 'sats' : (assetSymbols.get(assetId) ?? assetId.slice(0, 8))}`
  // NOT a corridor, so no descriptor: an offer fill has no HTLC, deadline or
  // refund, hence no exposed set. `lost` — someone else took it — is `failed`.
  if (offerStore) {
    announceOutcomes(
      offerStore,
      'arkade offer fill',
      {
        live: OFFER_FILL_NON_TERMINAL,
        exposed: [],
        delivered: ['filled'],
      },
      async (id) => {
        const row = await offerStore.findById(id)
        if (!row) throw new Error(`offer fill ${id} not found`)
        return `receive ${leg(row.offerAssetId, row.offerAmount)} -> pay ${leg(row.wantAssetId, row.wantAmount)}`
      },
      // As the RFQ store already reports it, which lands a proven cancellation in `refused`.
      async (id) => {
        const row = await offerStore.findById(id)
        if (!row) throw new Error(`offer fill ${id} not found`)
        return row.fillTxid === null && (row.failureReason?.startsWith(CANCELLED_BY_CONFLICT) ?? false)
      },
    )
  }
  const offerRefusals = createOfferRefusalTail()
  const rfqRefusals = createRfqRefusalTail()
  const servedOfferStore = servesOffers ? offerStore : null
  const assetOffers = servedOfferStore
    ? new AssetOfferService({
        store: servedOfferStore,
        markets: liveOfferMarkets,
        // The console's market rows, in the shape this service consumes. Every
        // served market is in here by construction — see the serve list above.
        pricing: assetMarkets.pricing,
        // Same reader the EVM corridors price from — the market config
        // deliberately speaks `evmCorridorConfig.ts`'s feed-plus-pointer dialect
        // so one implementation serves both.
        fetchPrice: createMarketPriceFeed(),
        carrierSats: arkade.dustSats,
        chargesDeliveredCarrier: policy.offerChargesDeliveredCarrier,
        minFillAmount: policy.offerMinFillAmount,
        maxFillAmount: policy.offerMaxFillAmount,
        contractVersions: new Set(policy.offerContractVersions),
        // AVAILABLE, never total, and read fresh per decision. @see offerInventory.ts
        balance: () => arkade.wallet.getBalance(),
        outputsAt: (offerPkScript) => offerOutputsAt(arkade, offerPkScript),
        // Swap Protocol V1 § 5.1 is a MUST, and the key it needs is one this
        // process already holds — so it is passed rather than left optional.
        // Absent, `consider()` documents itself as skipping that check.
        serverPubkey: arkade.wallet.arkServerPublicKey,
        // THE SPEND. Wired here because this is where the wallet and the
        // emulator meet; every guard on it lives in `arkade/offerSettle.ts`.
        settle: offerSettleFor({
          ctx: arkade,
          emulatorUrl: config.emulatorUrl,
          contractVersions: new Set(policy.offerContractVersions),
        }),
        approvalGate: gateFor('arkade offer fill'),
        // A store opened below on purpose (markets resolve before any file); called only after discovery.
        rfqOwnsLegacyScript: (pkScript) => assetRfqStore.hasLegacyDirectedQuote(pkScript),
        rfqHolds: (pkScript) => assetRfqStore.heldByLiveNegotiation(pkScript),
        solverPubkey: arkadeOps.providerPubkey,
        unsentDirectFill: unsentDirectFillProof(arkade.directFills, 'offer'),
        onError: (id, error) => log(`offer ${id} failed:`, error instanceof Error ? error.message : String(error)),
        // Not a failure either: nothing was submitted, so the row waits a sweep.
        onDeferred: (id, error) => log(`offer ${id} deferred:`, error instanceof Error ? error.message : String(error)),
        // Refusals are NOT errors, so they never reached `onError` above. The log
        // line alone is invisible to an operator in a browser, so the console's
        // tail is fed from the same handler.
        onRefused: (outpoint, reason, detail) => {
          log(`offer ${outpoint} refused: ${reason} — ${detail}`)
          offerRefusals.record({ at: nowSeconds(), outpoint, reason, detail })
        },
      })
    : null

  /**
   * The atomic class over RFQ. Always constructed, even with an empty list, so
   * a first dashboard market has a service to attach to. In the swap file for
   * the reason the EVM tables are: no previous release, so no legacy split file
   * to preserve.
   *
   * The four Arkade seams are wired here because this is where the wallet, the
   * emulator key and the network prefix meet. Every guard on the spend lives in
   * `arkade/quotedOfferSettle.ts`.
   */
  const rfqCarrier = { dustSats: arkade.dustSats, pricedByDefault: policy.assetCarrierPricing }
  const assetRfqMarkets = assetRfqMarketsFrom(assetMarkets.pricing, rfqCarrier)
  const assetRfqStore = await AssetRfqSwapStore.open(swapFile)
  // One store serves every asset pair, so the label names the LEG.
  announceOutcomes(
    assetRfqStore,
    'arkade asset RFQ',
    {
      live: ASSET_RFQ_NON_TERMINAL,
      exposed: ASSET_RFQ_EXPOSED,
      delivered: ['filled'],
    },
    async (id) => {
      const row = await assetRfqStore.get(id)
      return `amount ${leg(row.fromAssetId, row.fromAmount)} -> payout ${leg(row.toAssetId, row.toAmount)}`
    },
  )
  const assetRfqDerivation = {
    serverPubkey: arkade.wallet.arkServerPublicKey,
    // X-ONLY. The emulator advertises a compressed key and the covenant takes
    // 32 bytes, so the wrong spelling compiles an address no client derives.
    emulatorPubkey: xOnlyPubkey(hex.decode(emulatorPubkey)),
    hrp: arkade.hrp,
    // Boot-captured beside the two keys above, all three from one `getInfo()`.
    exitDelay: offerExitDelay(arkade.advertisedExitDelay),
    // The same key the quote names as `solver_pubkey` below, so the client derives this covenant.
    taker: hex.decode(arkadeOps.providerPubkey),
  }
  // On ROWS, not on TAXI_URL: unsetting the knob over an open attempt must not free the coins it may spend.
  const carrierPins = createCarrierPinLedger()
  const unresolvedAttempts = await assetRfqStore.listUnresolvedCarrierAttempts()
  const repinned = await restoreCarrierAttemptPins({
    attempts: async () => unresolvedAttempts.records,
    quarantined: unresolvedAttempts.quarantined,
    reserve: (outpoints) => arkade.reservations.reserve(outpoints),
    pins: carrierPins,
  })
  if (repinned.length > 0) log(`receive carrier: re-pinned the inputs of ${repinned.length} unresolved attempt(s)`)
  for (const { id, reason } of unresolvedAttempts.quarantined) {
    log(`receive carrier: quarantined asset_rfq_swap row ${id}, pinned and never replayed: ${reason}`)
  }
  let receiveCarrierQuotes: Awaited<ReturnType<typeof taxiReceiveCarrierFor>> | undefined
  if (config.taxiUrl) {
    const allowPrivate = process.env.TAXI_RECEIVER_ALLOW_PRIVATE === '1'
    if (config.arkade.isMainnet && allowPrivate)
      throw new Error('TAXI_RECEIVER_ALLOW_PRIVATE=1 is not allowed on mainnet')
    receiveCarrierQuotes = await taxiReceiveCarrierFor({
      ctx: arkade,
      store: assetRfqStore,
      taxiUrl: config.taxiUrl,
      policy: { isMainnet: config.arkade.isMainnet, allowPrivate },
      // The admission slack must cover the carrier quote's whole life, not the plain quote window.
      quoteValiditySeconds: carrierQuoteLifetimeSeconds(policy.assetCarrierFundingWindowSeconds),
      // Uncached, unlike the shared tip: a new block can move the input expiry floor.
      tipHeight: esploraChainTip(createEsploraClient(resolveOnchainEsploraUrl(config, config.chainTipEsploraUrl)), {
        cacheMs: 0,
      }).height,
      offerHex: quotedOfferHexFor(assetRfqDerivation),
      pins: carrierPins,
      // Replayed once after a restart, as a lost reply is: the Taxi answers a same-terms repeat idempotently.
      unanswered: unresolvedAttempts.records
        .filter(({ attempt }) => attempt.phase === 'submitting')
        .map(({ row }) => row.id),
    })
  }
  const receiveCarrierObserver = receiveCarrierQuotes
    ? undefined
    : await taxiReceiveCarrierObserverFor({ ctx: arkade, store: assetRfqStore, pins: carrierPins })
  const assetRfqService = new AssetRfqSwapService({
    quoteLimiter,
    store: assetRfqStore,
    markets: assetRfqMarkets,
    solverPubkey: arkadeOps.providerPubkey,
    unsentDirectFill: unsentDirectFillProof(arkade.directFills, 'rfq'),
    quoteValiditySeconds: policy.assetQuoteValiditySeconds,
    carrierFundingWindowSeconds: policy.assetCarrierFundingWindowSeconds,
    dustSats: arkade.dustSats,
    minOutputSats: arkade.dustSats > arkade.vtxoMinSats ? arkade.dustSats : arkade.vtxoMinSats,
    deriveOffer: offerScriptFrom(assetRfqDerivation),
    // Nonce and directed fills still go through the emulator, which cannot co-sign arkd's key, so only the
    // default is accepted here. v2 never asks: its leaves name no co-signer key, and arkd co-signs its fills.
    cosignerKey: async (requested) => {
      const key = await quoteCosignerKey({ emulatorPubkey: arkadeOps.emulatorPubkey }, requested)
      // x-only, as the offer carries it; the hash-lock corridors store the compressed form instead.
      return key === null ? null : hex.encode(xOnlyPubkey(hex.decode(key)))
    },
    depositAt: async (offerPkScript, depositLeg, acceptDeposit) =>
      largestOfferOutpoint(await liveOfferOutpoints(arkade, offerPkScript), depositLeg, acceptDeposit),
    balance: () => offerInventoryFor(arkade),
    fetchPrice: createMarketPriceFeed(),
    settle: quotedOfferSettleFor({
      ctx: arkade,
      emulatorUrl: config.emulatorUrl,
      derivation: assetRfqDerivation,
    }),
    ...(receiveCarrierQuotes ? { receiveCarrierQuotes } : {}),
    ...(receiveCarrierObserver ? { receiveCarrierObserver } : {}),
    approvalGate: gateFor('arkade asset RFQ'),
    onDriven: config.assetRfqShadow
      ? createAssetRfqShadow({ nowWhereTheTickReadNoClock: nowSeconds, log }).compare
      : undefined,
    onError: (id, error) => log(`asset rfq ${id} failed:`, error instanceof Error ? error.message : String(error)),
    onDeferred: (id, error) => log(`asset rfq ${id} deferred:`, error instanceof Error ? error.message : String(error)),
  })
  const directFillRecovery = await directFillRecoveryFor(
    arkade,
    (kind) =>
      kind === 'offer'
        ? offerStore
        : {
            // Through the service, so a recovery waits out the fill it would race and marks the price.
            recoverDirectFill: (proof, txid) => assetRfqService.recoverDirectFill(proof, txid),
            cancelDirectFill: (proof, txid) => assetRfqStore.cancelDirectFill(proof, txid),
            revertDirectFill: (proof) => assetRfqStore.revertDirectFill(proof),
          },
    tickErrorLogger('direct fill recovery'),
    tickErrors,
  )
  if (opts?.directFills === 'active') await directFillRecovery.sweep({ localOnly: true })

  // ONE reading, whole house: a narrower one lends out headroom another corridor
  // holds. EVM and asset read direct — their readers narrow per token and pair.
  const totalCommitted = async (): Promise<number> => {
    const totals = await Promise.all([
      committedAcrossCorridors(readerSetFromDeps({ store, onchainStore, receiveStore })),
      evmSendStore?.committedSats() ?? 0,
      evmReceiveStore?.committedSats() ?? 0,
      assetRfqStore.committedSats(),
    ])
    return totals.reduce((sum, value) => sum + value, 0)
  }

  /**
   * Whether to build a BTC corridor's service — its own switch, and a rail to
   * run on.
   *
   * The rail half is not a second policy: all three take both their legs from it,
   * so with `LN_BACKEND` unset there is nothing to construct them against.
   * `opts.allCorridors` deliberately does NOT override that — it exists so a
   * one-shot command can unwind rows of a corridor an operator switched off,
   * and no amount of asking makes a wallet exist. Those commands already refuse
   * by name when a service is absent (`src/ops/refunds.ts`).
   *
   * `rail!` below is read off this: every construction sits inside a branch this
   * predicate guarded, and the predicate is false without a rail.
   */
  const enabled = (corridor: Corridor): boolean =>
    rail !== null && (opts?.allCorridors === true || policy.corridorEnabled[corridor])

  /**
   * Whether to wire the coupled self-payment refresh, decided ONCE for both
   * legs. It takes both Lightning corridors — the client quotes one, then the
   * other against the bolt11 it was handed — so with either disabled there is
   * no flow to serve.
   *
   * Read once and used on both services on purpose: wiring the receive half
   * alone would let this solver fund a payout it has no path to collect on.
   */
  const selfPaymentCoupling = enabled('arkade:BTC->lightning:BTC') && enabled('lightning:BTC->arkade:BTC')

  /**
   * ONE sampled sats/vbyte reading, shared by BOTH onchain corridors, and null
   * unless a corridor asked for live pricing — which is the default.
   *
   * Sampled rather than read per quote because `PricingStrategy` is synchronous
   * on purpose: see `core/pricing.ts` on why a quote must not become an
   * upstream call a taker can trigger. The cadence comes from `config` rather
   * than `policy` because it is not a console-editable knob and must not become
   * one by riding along in the overrides object.
   */
  const onchainFeeRate =
    rail === null
      ? null
      : onchainFeeRateSampler({
          bounds: policy.corridorNetworkFees,
          estimateFeeRate: () => rail.onchain.estimateFeeRate(),
          refreshAfterMs: config.onchainFeeRateRefreshMs,
          staleAfterMs: config.onchainFeeRateStaleMs,
        })

  // Cadence borrowed from the fee rate's knobs: same backend, same "not per
  // quote" question. @see ops/floatSampler.ts
  const onchainFloat =
    rail === null
      ? undefined
      : onchainFloatSampler({
          getBalance: () => rail.onchain.getBalance(),
          refreshAfterMs: config.onchainFeeRateRefreshMs,
          staleAfterMs: config.onchainFeeRateStaleMs,
          onStale: (ageMs) => log(`onchain float: admitting against a reading ${Math.round(ageMs / 1000)}s old`),
          onSharedPool: () =>
            log(
              'onchain float: this backend reports ONE pool shared with lightning, so the float gate is ADVISORY here — lightning spends it through paths that leave no swap row',
            ),
        })

  /** This corridor's pricing, or undefined to leave it exactly as it was. @see ops/onchainPricing.ts */
  const onchainPricingFor = (corridor: Corridor, vsize: number): PricingStrategy | undefined =>
    onchainCorridorPricing({
      bounds: policy.corridorNetworkFees[corridor],
      base: policy.corridorFees[corridor],
      feeRate: onchainFeeRate,
      vsize,
    })

  /**
   * Where to read the chain tip, for a deployment whose timelocks count blocks.
   *
   * Built once and shared by both Lightning services so every swap in a tick resolves
   * its deadlines against ONE height — two swaps in a tick deciding against different
   * heights is how one refund gets pushed and its neighbour does not.
   */
  const chainTip = esploraChainTip(createEsploraClient(resolveOnchainEsploraUrl(config, config.chainTipEsploraUrl)))

  const sendShadow =
    config.sendShadow && enabled('arkade:BTC->lightning:BTC')
      ? createSendShadow({
          providerPubkey: () => arkadeOps.providerPubkey,
          ln: rail!.ln,
          backendName: config.lnBackend ?? undefined,
          hintDenylist: config.sendHintScidDenylist,
          lockupTimeout: config.lockupTimeoutSeconds,
          maxLockupOutputs: MAX_LOCKUP_SPEND_INPUTS,
          now: nowSeconds,
          log,
        })
      : undefined
  const service = enabled('arkade:BTC->lightning:BTC')
    ? new SendSwapService({
        quoteLimiter,
        store,
        claimCollateral: claimCollateral('lightning'),
        chainTip,
        ln: rail!.ln,
        arkade: arkadeOps,
        backendName: config.lnBackend ?? undefined,
        limits: policy.corridorLimits['arkade:BTC->lightning:BTC'],
        fee: policy.corridorFees['arkade:BTC->lightning:BTC'],
        invoicePrefix: config.profile.invoicePrefix,
        maxExposedSats: policy.maxExposedSats,
        totalCommitted,
        admission,
        sweepConcurrency: config.sweepConcurrency,
        lockupTimeout: config.lockupTimeoutSeconds,
        sendHintScidDenylist: config.sendHintScidDenylist,
        network: config.network,
        approvalGate: gateFor('arkade:BTC->lightning:BTC'),
        onPlanned: sendShadow?.compare,
        onStepped: sendShadow?.compareStep,
        // Every other corridor's store, so a hash that is live anywhere is
        // spoken for here too.
        //
        // `receiveStore` moves OUT of this list exactly when coupling is on,
        // because it is then passed below instead: a live row there becomes
        // the one cross-corridor hit that can be legitimate, and this loop
        // cannot tell that case apart — it answers `unknown`. In both places
        // at once, the loop would re-refuse every coupling. In neither, the
        // duplicate check against that store would silently disappear, so with
        // coupling off it stays here, exactly as it always was.
        peerStores: selfPaymentCoupling
          ? [onchainStore, ...evmSendPeers]
          : [onchainStore, receiveStore, ...evmSendPeers],
        // Recognise-and-collect, wired as one unit: the store that spots a
        // coupling, plus the two indexer reads that later recover `P` from the
        // client's claim on our payout. Half of this would mean accepting
        // couplings we could never collect on.
        coupling: selfPaymentCoupling
          ? {
              receiveStore,
              findLockupOutpoints: (pkScriptHex) => findLockupOutpoints(arkade, pkScriptHex),
              findClaimPreimage: (outpoints, paymentHashHex) => findClaimPreimage(arkade, outpoints, paymentHashHex),
            }
          : undefined,
      })
    : undefined
  if (service) {
    wireTickErrors(service, 'tick')
    // The denylist's only trace outside a config file. Logged at quote time,
    // where the number it changes (the refund deadline) is being decided.
    service.onDroppedRouteHints = ({ paymentHash, dropped, worstRouteHintCltvBlocks }) => {
      const listed = dropped.map((hint) => `scid ${hint.scid}, ${hint.cltv} blocks`).join('; ')
      log(
        `quote ${paymentHash}: dropped ${dropped.length} denylisted route hint(s) (${listed});` +
          ` pricing the worst surviving hint at ${worstRouteHintCltvBlocks} blocks`,
      )
    }
    const rearmed = await rearmPendingClaims(store)
    if (rearmed.length > 0) log(`re-armed the claim of stuck swap(s) ${rearmed.join(', ')}`)
  }

  // The solver's own destination for reclaimed onchain HTLC funds — an address
  // on the SAME onchain backend that funded the HTLC, so a reclaim lands back
  // in the wallet the money left and is reusable straight away. NOT an Arkade
  // boarding address: that money never came from Arkade, and routing it there
  // forces an onboard now and an offboard again before the next HTLC can be
  // funded. Resolved once here (not per-refund), same as the emulator key.
  //
  // Hoisted out of the constructor call because the funding transaction's
  // SIZE depends on it: this is the solver's own script, and so the best
  // evidence available of what its wallet's change output will look like.
  // Still resolved only when the corridor is on — a disabled corridor must not
  // put an address request to a backend nothing is going to use.
  let onchainService: OnchainSendSwapService | undefined
  // Kept across retries: each `newReceiveAddress` advances LND's address index, and a fault after it would
  // otherwise mint a fresh one on every probe.
  let onchainRefundAddress: string | undefined
  const buildOnchainSend = async (): Promise<void> => {
    if (!enabled('arkade:BTC->onchain:BTC') || onchainService) return
    onchainRefundAddress ??= await rail!.onchain.newReceiveAddress({ taproot: true })
    const onchainRefundDestinationScript = OutScript.encode(
      Address(ONCHAIN_NETWORKS[config.network]).decode(onchainRefundAddress),
    )
    onchainService = new OnchainSendSwapService({
      quoteLimiter,
      store: onchainStore,
      claimCollateral: claimCollateral('onchain'),
      onchain: rail!.onchain,
      arkade: arkadeOps,
      limits: policy.corridorLimits['arkade:BTC->onchain:BTC'],
      fee: policy.corridorFees['arkade:BTC->onchain:BTC'],
      // The transaction this corridor's solver broadcasts is the FUNDING of
      // the client's HTLC. The client pays for its own claim, so pricing this
      // side off a claim's vbytes would bill for a spend the solver never
      // makes.
      pricing: onchainPricingFor(
        'arkade:BTC->onchain:BTC',
        fundingTxVsize({
          network: ONCHAIN_NETWORKS[config.network],
          changeScript: onchainRefundDestinationScript,
        }),
      ),
      network: config.network,
      maxExposedSats: policy.maxExposedSats,
      totalCommitted,
      admission,
      signer: { sign: (tx, inputIndexes) => arkade.identity.sign(tx, inputIndexes) },
      refundDestinationScript: onchainRefundDestinationScript,
      approvalGate: gateFor('arkade:BTC->onchain:BTC'),
      onPlanned: config.onchainSendShadow
        ? createOnchainSendShadow({
            providerPubkey: () => arkadeOps.providerPubkey,
            network: config.network,
            maxLockupOutputs: MAX_LOCKUP_SPEND_INPUTS,
            now: nowSeconds,
            log,
          }).compare
        : undefined,
      peerStores: [store, receiveStore, ...evmSendPeers],
      feeRate: onchainFeeRate ?? undefined,
      float: onchainFloat && {
        read: () => onchainFloat.read(),
        // Unreadable rate falls back to the same flat `networkFeePricing` bills,
        // so the gate requires exactly what the quote charged.
        fundingFeeSats: () => {
          const rate = onchainFeeRate?.()
          return rate === null || rate === undefined
            ? policy.corridorFees['arkade:BTC->onchain:BTC'].flatSats
            : Math.ceil(
                fundingTxVsize({
                  network: ONCHAIN_NETWORKS[config.network],
                  changeScript: onchainRefundDestinationScript,
                }) * rate,
              )
        },
      },
    })
    wireTickErrors(onchainService, 'onchain tick')
  }

  // The receive legs. Their Arkade ops are built from the SAME context and
  // emulator info as the send legs' — the difference between the two is which
  // covenant role the solver plays (funder here, receiver there), which the
  // ops factories encode, not a second wallet.
  // Hoisted rather than built inline, because the EVM receive leg below needs
  // the SAME ops. Two calls would derive two identical objects from the same
  // context, which works and gives the corridors two places to drift apart.
  const receiveOps = await receiveArkadeOpsFromContext(arkade, {
    url: config.emulatorUrl,
    pubkey: emulatorPubkey,
  })
  const receiveService = enabled('lightning:BTC->arkade:BTC')
    ? new ReceiveSwapService({
        quoteLimiter,
        store: receiveStore,
        chainTip,
        ln: rail!.ln,
        backendName: config.lnBackend ?? undefined,
        arkade: receiveOps,
        onchain: rail!.onchain,
        limits: policy.corridorLimits['lightning:BTC->arkade:BTC'],
        fee: policy.corridorFees['lightning:BTC->arkade:BTC'],
        // From `config`, not `policy`: this is not a console-editable knob and
        // must not become one by riding along in the overrides object. Accepting
        // a loss is a deployment decision with a restart behind it, not a dial
        // an unauthenticated admin port can turn.
        acceptUnilateralGap: config.lnReceiveAcceptUnilateralGap,
        maxExposedSats: policy.maxExposedSats,
        totalCommitted,
        admission,
        // The send store leaves this list on exactly the same condition, and
        // for the same reason, as `receiveStore` leaves the send corridor's:
        // with coupling on, a live send row on our hash is the coupled leg,
        // not a conflict, and refusing it here would kill the flow at the
        // quote that creates it.
        peerStores: selfPaymentCoupling ? [onchainStore] : [store, onchainStore],
        // Gated on the SAME value the send corridor's `coupling` is, so the
        // pay half can never be wired without the collect half.
        coupledSendStore: selfPaymentCoupling ? store : undefined,
        onPlanned: config.receiveShadow
          ? createReceiveShadow({
              ln: rail!.ln,
              arkade: receiveOps,
              onchain: rail!.onchain,
              chainTip,
              coupledSend: async (paymentHash) =>
                selfPaymentCoupling ? store.findLiveByPaymentHash(paymentHash) : null,
              now: nowSeconds,
              acceptUnilateralGap: config.lnReceiveAcceptUnilateralGap,
              log,
            }).compare
          : undefined,
        claimCoupledCollateral: selfPaymentCoupling ? claimCollateral('lightning') : undefined,
      })
    : undefined
  if (receiveService) wireTickErrors(receiveService, 'receive tick')
  if (service && receiveService && selfPaymentCoupling) {
    driveCoupledPeers({
      send: service,
      receive: receiveService,
      sendStore: store,
      receiveStore,
      onError: (error) => log('coupled peer tick failed:', error instanceof Error ? error.message : String(error)),
      onTiming: config.latencyDiagnostics ? (sample) => log('coupled_handoff_timing', json(sample)) : undefined,
    })
  }

  // The onchain send leg needs an LND address, and `createChainAddress` is a write with no deadline: asked only of a
  // node that just answered, else a half-open one would hang boot. A missing leg is built when it next answers.
  const onchainLegsMissing = (): boolean => enabled('arkade:BTC->onchain:BTC') && !onchainService
  let onchainLegsError: string | undefined
  const buildOnchainLegs = async (): Promise<void> => {
    try {
      await buildOnchainSend()
    } catch (error) {
      const message = messageOf(error)
      if (message !== onchainLegsError) log(`onchain corridors wait for LND: ${message}`)
      onchainLegsError = message
    }
  }
  if (railUpAtBoot) await buildOnchainLegs()
  else if (onchainLegsMissing()) log('onchain corridors wait for LND: it did not answer at boot')

  // The EVM corridors. BOTH LEGS OR NEITHER, unlike the three above: each of
  // those is switched off independently by `corridorEnabled`, whereas these two
  // share one chain, one contract, one signing key and — critically — one nonce
  // sequence, so there is nothing to turn off separately.
  //
  // A HALF-CONFIGURED chain is refused rather than degraded. Tokens named with
  // no `EVM_RPC_URL` still populate `config.evmCorridors` and still open both
  // stores, so the ingress would quote `ethereum:<token>->arkade:BTC` and accept
  // a client's ERC20 lock that no orchestrator exists to answer: the client's
  // money locked against a corridor this process cannot drive. That is the same
  // failure `evm/config.ts` refuses one level down — "a half-configured chain
  // must not start, because the missing half is always a safety knob."
  const evmChain = config.evmChain
  if (servesEvm && evmChain === null) {
    throw new Error(
      `assets lists erc20 tokens but ${settingPath('EVM_RPC_URL')} is not set — ` +
        'the ingress would quote swaps no orchestrator exists to drive',
    )
  }
  let evmSendService: EvmSendSwapService | null = null
  let evmReceiveService: EvmReceiveSwapService | null = null
  let payoutFundingRegistration: EvmPayoutFundingRegistration | null = null
  if (evmChain !== null && evmSendStore !== null && evmReceiveStore !== null) {
    const rpc = createJsonRpc({ url: evmChain.rpcUrl })
    const evm = createEvmHtlcBackend({
      contractAddress: evmChain.contractAddress,
      rpc,
      logScanRange: evmChain.logScanRange,
      timelockClockIsHeight: evmChain.timelockCadence === null,
    })
    // @see logScanProbe.ts on why this is asked at boot, and on the split.
    const probe = await probeLogScanRange({
      rpc,
      contractAddress: evmChain.contractAddress,
      logScanRange: evmChain.logScanRange,
    })
    if (probe.kind === 'range_rejected') {
      throw new Error(
        `${settingPath('EVM_LOG_SCAN_RANGE')} ${evmChain.logScanRange} is wider than ${endpointHost(evmChain.rpcUrl)} allows: ` +
          `${probe.message}. Lower it to the endpoint's cap; too low only costs round trips, ` +
          'too high loses claims silently.',
      )
    }
    if (probe.kind === 'inconclusive') {
      // NOT fatal: a node that blinked is not evidence about the setting.
      log(
        `evm: could not verify ${settingPath('EVM_LOG_SCAN_RANGE')} ${evmChain.logScanRange} against ${endpointHost(evmChain.rpcUrl)}`,
        probe.message,
      )
    } else if (probe.blocks < BigInt(evmChain.logScanRange)) {
      log(
        `evm: ${settingPath('EVM_LOG_SCAN_RANGE')} ${evmChain.logScanRange} unproven — the chain is only ${probe.blocks} blocks long`,
      )
    }
    // Boot only fails fast; every timelock read re-checks, so an inconclusive probe cannot let a mismatch through.
    const clock = await probeTimelockClock(rpc)
    if (clock.kind === 'distinct' && evmChain.timelockCadence === null) {
      throw new Error(
        `${endpointHost(evmChain.rpcUrl)} is at block ${clock.height} but contracts read block.number ${clock.clock}: ` +
          `set ${settingPath('EVM_TIMELOCK_FASTEST_SECONDS_PER_BLOCK')} and ${settingPath('EVM_TIMELOCK_SLOWEST_SECONDS_PER_BLOCK')} for that clock`,
      )
    }
    if (clock.kind === 'inconclusive') {
      log(`evm: could not compare block.number with the height of ${endpointHost(evmChain.rpcUrl)}`, clock.message)
    }
    // Number, not bigint, because that is what both orchestrators' deps take.
    // Safe for as long as block heights stay under 2^53 — nine orders of
    // magnitude away on every chain this could serve.
    const blockHeight = async (): Promise<number> => Number(await evm.currentBlock())
    const timelockHeight = () => evm.timelockClock()
    const timelockCadence = evmChain.timelockCadence ?? evmChain.cadence
    // ONE broadcaster across both legs, and the nonce source is why. It is
    // per-ACCOUNT, not per-corridor: both legs sign with the same key, so two
    // sources would hand out the same nonce twice and one of the two
    // transactions would be dropped by the node with no error either leg could
    // see. @see evm/nonce.ts
    const broadcast = createEvmBroadcaster({
      rpc,
      privateKey: evmChain.privateKey,
      chainId: evmChain.chainId,
      nonces: nonceSourceFor(rpc),
      gasLimit: evmChain.gasLimit,
      maxFeeCeilingPerGas: evmChain.maxFeeCeilingPerGas,
      headroomSeconds: evmChain.headroomSeconds,
      fastestSecondsPerBlock: evmChain.cadence.fastestSecondsPerBlock,
      // Logged, never swallowed. The ceiling binding means the corridor is
      // bidding below what the chain currently wants, so the transaction may sit
      // unmined until the base fee falls — an operator needs to know that from
      // the log rather than infer it from swaps that stop settling.
      onCappedByPolicy: (call) =>
        log(
          `evm fee capped by policy on a call to ${call.to} — raise ${settingPath('EVM_MAX_FEE_PER_GAS_CEILING')} or wait`,
        ),
    })
    // Keyed by token address: one store per DIRECTION serves every token, so one
    // service does too. @see EvmSendServiceDeps.markets
    const marketsFor = (direction: 'send' | 'receive') =>
      new Map(
        policy.evmCorridors
          .filter((c) => c.direction === direction && c.enabled)
          .flatMap((c) => {
            const market = config.evmMarkets.find((m) => m.token.address === c.token.address)
            // No market means the two lists disagree (`loadConfig` refuses that at boot): skip, never guess.
            return market
              ? [
                  [
                    c.token.address,
                    { token: c.token, market, limits: c.limits, tokenLimits: c.tokenLimits, fee: c.fee },
                  ] as const,
                ]
              : []
          }),
      )
    payoutFundingRegistration =
      (await rail?.createEvmPayoutFunding?.({
        sql: swapFile,
        config,
        chain: evmChain,
        rpc,
        backend: evm,
        sendStore: evmSendStore,
      })) ?? null
    evmSendService = new EvmSendSwapService({
      quoteLimiter,
      store: evmSendStore,
      claimCollateral: claimCollateral('evm'),
      evm,
      broadcast,
      payoutFunding: payoutFundingRegistration?.adapter,
      acceptingQuotes: payoutFundingRegistration?.acceptingQuotes,
      assertClaimTraceSupport: evmChain.directClaimsOnly
        ? async () => {}
        : (tokenAddress) => assertEvmClaimTraceSupport(rpc, tokenAddress),
      blockHeight,
      timelockHeight,
      ...evmSendArkadeDeps(arkadeOps),
      arkade: arkadeOps,
      // The account the broadcaster signs from, so the allowance read below
      // describes the same account the contract will pull from.
      solverEvmAddress: addressFromPrivateKey(evmChain.privateKey),
      // ONE gate for every token: `token_address` is a column, not a store.
      approvalGate: gateFor('arkade:BTC->ethereum'),
      maxExposedSats: policy.maxExposedSats,
      totalCommitted,
      // The SAME control the other three corridors hold. A private one would
      // bound this corridor alone, which is not what the cap means.
      admission,
      markets: marketsFor('send'),
      fetchPrice: createMarketPriceFeed(),
      chain: {
        contractAddress: hex.encode(evmChain.contractAddress),
        chainId: evmChain.chainId,
        minConfirmations: evmChain.minConfirmations,
        minAgeSeconds: evmChain.minAgeSeconds,
        cadence: evmChain.cadence,
        timelockCadence,
        quoteValiditySeconds: evmChain.quoteValiditySeconds,
        orderMarginSeconds: evmChain.orderMarginSeconds,
      },
      peerStores: [store, onchainStore, receiveStore],
      // The late-lock watch reports here too; a bare log line gave it no dedup and no `failing` panel.
      onTickError: tickErrorLogger('evm send tick'),
    })
    evmReceiveService = new EvmReceiveSwapService({
      quoteLimiter,
      store: evmReceiveStore,
      evm,
      broadcast,
      blockHeight,
      timelockHeight,
      ...evmReceiveArkadeDeps(receiveOps, rail?.onchain, tickErrorLogger('evm receive tick')),
      arkade: receiveOps,
      markets: marketsFor('receive'),
      fetchPrice: createMarketPriceFeed(),
      // Where the SOLVER claims the client's tokens to. Derived from the same
      // key that signs the claim, so the contract pays the account that asked.
      evmClaimAddress: '0x' + hex.encode(addressFromPrivateKey(evmChain.privateKey)),
      chain: {
        contractAddress: hex.encode(evmChain.contractAddress),
        chainId: evmChain.chainId,
        minConfirmations: evmChain.minConfirmations,
        minAgeSeconds: evmChain.minAgeSeconds,
        timelockCadence,
        quoteValiditySeconds: evmChain.quoteValiditySeconds,
        orderMarginSeconds: evmChain.orderMarginSeconds,
      },
      maxExposedSats: policy.maxExposedSats,
      totalCommitted,
      // The SAME control the other three corridors hold. A private one would
      // bound this corridor alone, which is not what the cap means.
      admission,
      peerStores: [store, onchainStore, receiveStore],
      onTickError: tickErrorLogger('evm receive tick'),
    })
  }

  // AT BOOT, because `retainReadableMarkets` is reached only from `rebuild` —
  // so the gap reopened on every restart and closed only on the next save.
  let readableMarkets: readonly ReadableAssetRfqMarket[] = recoverReadableMarkets(
    assetRfqMarkets,
    await assetRfqStore.listNonTerminal(),
  )
  const replaceQueue = createSerialiser()
  const extraCorridors = opts?.corridors ?? []
  let railWatch: RailWatch | undefined
  const setsFrom = (
    livePolicy: Config,
    serving: readonly AssetRfqMarket[],
    readable: readonly ReadableAssetRfqMarket[] = serving,
  ) => {
    const shared = {
      service,
      store,
      onchainService,
      onchainFloat,
      onchainStore,
      receiveService,
      receiveStore,
      evmSendService,
      evmSendStore,
      evmReceiveService,
      evmReceiveStore,
      evmCorridors: livePolicy.evmCorridors,
      assetRfqService,
      assetRfqStore,
      rfqContractVersions: servedContractVersions(livePolicy.rfqContractVersions, extraCorridors),
      railUp: rail?.probe ? () => railWatch?.up() ?? false : undefined,
    }
    return {
      corridors: corridorSetFromDeps({ ...shared, assetRfqMarkets: serving }, extraCorridors),
      readers: readerSetFromDeps({ ...shared, assetRfqMarkets: readable }, extraCorridors),
    }
  }
  const { corridors, readers } = setsFrom(policy, assetRfqMarkets, readableMarkets)

  const rebuild = async (livePolicy: Config): Promise<void> => {
    const next = assetMarketPolicy(await adminStore.listMarkets())
    const rfq = assetRfqMarketsFrom(next.pricing, {
      dustSats: arkade.dustSats,
      pricedByDefault: livePolicy.assetCarrierPricing,
    })
    const offers = offerMarketsFrom(next.pricing)
    const live = await assetRfqStore.listNonTerminal()
    const readable = retainReadableMarkets(rfq, readableMarkets, live)
    const nextSets = setsFrom(livePolicy, rfq, readable)
    await assetRfqService.replaceMarkets(rfq)
    await assetOffers?.replaceMarkets({ markets: offers, pricing: next.pricing })
    services.corridors.replace([...nextSets.corridors])
    services.readers.replace([...nextSets.readers])
    services.assetMarkets = next.pricing
    services.assetRfqMarkets = rfq
    services.liveOfferMarkets = offers
    readableMarkets = readable
  }

  // Built OUTSIDE `replaceQueue`: the address write has no deadline, and a hang inside the queue would also hang
  // every market save behind it. Only the registration, which makes no call, is queued.
  let onchainLegsBuilding = false
  const completeOnchainLegs = (): void => {
    if (onchainLegsBuilding || !onchainLegsMissing()) return
    onchainLegsBuilding = true
    const had = { send: onchainService }
    buildOnchainLegs()
      .then(() => {
        if (onchainService === had.send) return
        return replaceQueue(async () => {
          services.onchainService = onchainService
          services.corridors.replace([
            ...setsFrom(services.policy, services.assetRfqMarkets, readableMarkets).corridors,
          ])
          log('onchain corridors built: LND answers')
        })
      })
      .catch((error: unknown) => log('onchain corridor registration failed:', messageOf(error)))
      .finally(() => {
        onchainLegsBuilding = false
      })
  }

  const readBalanceReport = createBalanceReportReader()
  // The boot report covers the interval before boot; each later one, what finished since.
  const readSwapSummary = createSwapSummaryReader({
    now: nowSeconds,
    firstSince: nowSeconds() - (config.balanceReportIntervalMinutes ?? 0) * 60,
  })
  let balanceReportInFlight: Promise<void> | undefined
  // Silent until a source answers, so a long outage costs one report line, not a message per retry.
  let unreadableRetry: ReturnType<typeof setTimeout> | undefined
  let unreadableFollow = 0
  let balanceReportsClosed = false
  const followUnreadable = (sources: FundSource[], follow = ++unreadableFollow): void => {
    clearTimeout(unreadableRetry)
    if (balanceReportsClosed || sources.length === 0) return
    unreadableRetry = setTimeout(() => {
      void readBalanceReport
        .readSources(sources)
        .then((reads) => {
          if (follow !== unreadableFollow) return
          reads.forEach(({ label, balance }) => {
            if (balance.error === null) notifier.post(formatSourceRecovered(config.network, label, balance.value))
          })
          followUnreadable(
            sources.filter((_, i) => reads[i]!.balance.error !== null),
            follow,
          )
        })
        .catch((error: unknown) => log('balance source retry failed:', messageOf(error)))
    }, UNREADABLE_RETRY_MS)
    unreadableRetry.unref()
  }
  const postBalanceReport = (): Promise<void> => {
    if (balanceReportInFlight) return balanceReportInFlight
    followUnreadable([])
    balanceReportInFlight = (async () => {
      const sources = fundSources(services)
      const report = await readBalanceReport({
        network: config.network,
        sources,
        readAssets: async () => {
          const source = assetSource(arkade.wallet)
          const { assets } = await arkade.wallet.getBalance()
          return Promise.all(
            (assets ?? []).map(async (a) => ({
              ...(await describeAssetId(a.assetId, source)),
              amount: a.amount.toString(),
            })),
          )
        },
        readCommittedSats: () => totalCommitted(),
        readSwaps: () => readSwapSummary(services.readers),
        readCheckpoint: async () => {
          const scope = balanceCheckpointScope(services)
          const [current, previous] = await Promise.all([
            adminStore.latestBalanceCheckpoint(scope),
            adminStore.previousBalanceReportCheckpoint(scope),
          ])
          return { current: current ?? null, previous: previous ?? null }
        },
      })
      notifier.post(formatBalanceReport(report))
      followUnreadable(sources.filter((_, i) => report.sources[i]!.balance.error !== null))
      const checkpoint = report.checkpoint?.value?.current
      if (checkpoint?.totalSats != null) await adminStore.markBalanceReportCheckpoint(checkpoint.id)
    })().finally(() => {
      balanceReportInFlight = undefined
    })
    return balanceReportInFlight
  }

  const services: Services = {
    config,
    policy,
    bootPolicy: policy,
    directFillRecovery,
    bootOverrides,
    claimLightningCollateral: claimCollateral('lightning'),
    assetMarkets: assetMarkets.pricing,
    store,
    onchainStore,
    receiveStore,
    evmSendStore,
    evmReceiveStore,
    evmSendService,
    evmReceiveService,
    offerStore,
    assetOffers,
    liveOfferMarkets,
    offerRefusals,
    rfqRefusals,
    assetRfqStore,
    assetRfqService,
    assetRfqMarkets,
    replaceMarkets: (): Promise<void> => replaceQueue(() => rebuild(services.policy)),
    /** Same queue as `replaceMarkets`, so the two cannot interleave. Assignment LAST, so a `rebuild` that throws
     * leaves `services.policy` naming the config the lists really hold — it takes the policy as a parameter and
     * needs nothing from the field. ASSIGNS, which is what keeps `bootPolicy`. */
    replacePolicy: (next: Config): Promise<void> =>
      replaceQueue(async () => {
        await rebuild(next)
        services.policy = next
      }),
    adminStore,
    arkade,
    ln: rail?.ln ?? null,
    onchain: rail?.onchain ?? null,
    service,
    onchainService,
    receiveService,
    corridors,
    readers,
    // ABSENT with no sink configured, which is what spares an unconfigured
    // deployment the ~951ms wallet read.
    sampleBalances: notifySinks.length > 0 ? () => balances.sample() : undefined,
    reportBalances:
      notifySinks.length > 0 && config.balanceReportIntervalMinutes !== null ? postBalanceReport : undefined,
    onBalanceCheckpoint:
      notifySinks.length > 0 ? checkpointNotices(config.network, (text) => notifier.post(text)) : undefined,
    tickErrors,
    emulatorPubkey,
    providerPubkey: arkadeOps.providerPubkey,
    close: async () => {
      // Each step isolated: one resource's close() throwing must never skip
      // the rest — ln/onchain matter most (an open gRPC channel left
      // dangling through a forced process.exit() crashes on Windows), and a
      // sequential await chain with no isolation would skip both if
      // store.close() (first, and least likely to matter) threw first.
      const steps: Array<[string, () => Promise<void> | void]> = [
        [
          'balanceReport',
          () => {
            balanceReportsClosed = true
            followUnreadable([])
            return balanceReportInFlight
          },
        ],
        [
          'rebalance',
          async () => {
            clearInterval(rebalanceTimer)
            await runtimeRebalance?.close()
          },
        ],
        ['assetRfqService', () => assetRfqService.stop()],
        // An in-flight rebalance can post its final notice while closing.
        ['notifier', () => notifier.flush()],
        ['railWatch', () => railWatch?.stop()],
        ['payoutFunding', () => payoutFundingRegistration?.close?.()],
        ['store', () => store.close()],
        ['onchainStore', () => onchainStore.close()],
        ['receiveStore', () => receiveStore.close()],
        ['offerStore', () => offerStore?.close()],
        ['assetRfqStore', () => assetRfqStore.close()],
        ['adminStore', () => adminStore.close()],
        ['arkade', () => arkade.close()],
        ['ln', () => rail?.ln.close?.()],
        ['onchain', () => rail?.onchain.close?.()],
      ]
      for (const [name, step] of steps) {
        try {
          await step()
        } catch (error) {
          log(`close(${name}) failed:`, error instanceof Error ? error.message : String(error))
        }
      }
    },
  }
  if (rail?.probe) {
    railWatch = watchRail({ probe: rail.probe, intervalMs: RAIL_PROBE_MS, log, onReachable: completeOnchainLegs })
  }
  if (rail?.rebalance) {
    const storedPolicy = bootOverrides.REBALANCE_POLICY
    const rebalancePolicy =
      storedPolicy === undefined ? disabledRebalancePolicy() : validateRebalancePolicy(JSON.parse(storedPolicy))
    const rebalanceStore = await RebalanceStore.open(swapFile)
    services.rebalanceStore = rebalanceStore
    // Only the long-lived daemon drives rebalancing; a one-shot CLI shares this db but must not
    // reserve coins or rewrite in-flight rows (both process-local) under the running daemon.
    const active = opts?.rebalance === 'active'
    const source = await createArkadeRebalanceSource(
      services,
      swapFile,
      inventoryAdmission,
      active ? 'active' : 'passive',
    )
    runtimeRebalance = await RebalanceService.create(
      {
        store: rebalanceStore,
        backend: rail.rebalance,
        source,
        policy: rebalancePolicy,
        savePolicy: async (next) => adminStore.setOverride('REBALANCE_POLICY', JSON.stringify(next)),
        postNotice: active ? (text) => notifier.post(text) : undefined,
        overlapCheckpoint: active
          ? () => adminStore.latestCompleteBalanceCheckpoint(balanceCheckpointScope(services))
          : undefined,
      },
      active ? 'active' : 'passive',
    )
    services.rebalance = runtimeRebalance
    if (active) {
      const tickRebalance = (): void => {
        void runtimeRebalance
          ?.tick()
          .catch((error) => log('rebalance pass failed:', error instanceof Error ? error.message : String(error)))
      }
      rebalanceTimer = setInterval(tickRebalance, 60_000)
      rebalanceTimer.unref()
      tickRebalance()
    }
  }
  return services
}
