import { ArkAddress, type Identity, type IndexerProvider, type IWallet, type Wallet } from '@arkade-os/sdk'
import type { ReleaseReservation } from '@arkade-os/solver-arkade/arkade/reservations.js'
import { messageOf } from '@arkade-os/solver-core/util/poll.js'
import type { AssetRfqSwapRow } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import type { ReceiveCarrierQuotes } from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import { hex } from '@scure/base'
import type { ArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'
import {
  carrierCoins,
  taxiClientCache,
  taxiReceiveCarrier,
  type CarrierCoin,
  type CarrierOutpoint,
  type CarrierPinLedger,
  type TaxiBudget,
  type TaxiCarrierClient,
  type TaxiReceiveCarrierReader,
} from './assetRfqTaxi.js'
import {
  carrierFillSigner,
  createTaxiReceiveCarrierSettler,
  storedFillRequest,
  type CarrierAttemptStore,
  type CarrierTaxi,
} from './assetRfqTaxiSettle.js'
import {
  CarrierReplayUnsentError,
  createTaxiReceiveCarrierObserver,
  type CarrierChainReader,
  type CarrierProofStore,
} from './assetRfqTaxiProof.js'
import { deadlined } from '@arkade-os/solver-arkade/arkade/directFillGraph.js'
import { createCarrierConflictCanceller, type CarrierConflictStore } from './assetRfqTaxiCancel.js'
import { createCarrierFillRebuilder } from './assetRfqTaxiRebuild.js'
import {
  normalizeTaxiUrl,
  TaxiConnectError,
  TaxiLookupError,
  TaxiRateLimitedError,
  type TaxiUrlPolicy,
} from './taxiUrlGuard.js'

export interface TaxiCarrierFillComposition {
  /** Only a row naming no Taxi of its own needs it. */
  taxiUrl?: string
  policy: TaxiUrlPolicy
  store: CarrierAttemptStore & CarrierProofStore & CarrierConflictStore
  chain: Pick<IndexerProvider, 'getVtxos' | 'getVirtualTxs'>
  pins: CarrierPinLedger
  coins: () => Promise<readonly CarrierCoin[]>
  reserved: () => ReadonlySet<string>
  reserve: (outpoints: readonly CarrierOutpoint[]) => ReleaseReservation
  /** The two `Wallet` members are the conflict spend's, read only once one is due. */
  wallet: IWallet & Pick<Wallet, 'arkProvider' | 'serverUnrollScript'>
  identity: Identity
  operatorUrl: string
  dustSats: bigint
  offerHex: (row: AssetRfqSwapRow) => string
  /** Where a fill pays this solver back — its own address, never the quote's. */
  proceedsAddress: string
  solverKeys: readonly string[]
  serverKey: () => Uint8Array
  now: () => number
  unanswered?: Iterable<string>
  clientFor?: (url?: string, budget?: TaxiBudget) => TaxiCarrierClient
}

/** SDK 0.5.21 starts its own GET timer only AFTER the origin queue and any Retry-After cooldown, then
 * retries thrice and pages `getVtxos` to exhaustion, so nothing bounds the call holding the sweep. */
export const CARRIER_RECONCILE_CHAIN_TIMEOUT_MS = 30_000

/** Per call, not per pass: a timeout REJECTS, so the attempt and its pins survive for the next one. */
const boundedChain = (chain: CarrierChainReader): CarrierChainReader => ({
  getVtxos: (opts) => deadlined(CARRIER_RECONCILE_CHAIN_TIMEOUT_MS, 'the indexer getVtxos', chain.getVtxos(opts)),
  getVirtualTxs: (txids) =>
    deadlined(CARRIER_RECONCILE_CHAIN_TIMEOUT_MS, 'the indexer getVirtualTxs', chain.getVirtualTxs(txids)),
})

/** Only the limiter or a pinned lookup or connect cause proves nothing was sent; an error code alone does not. */
const refusedBeforeSending = (error: unknown): boolean => {
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 4; at = at.cause, depth += 1) {
    if (at instanceof TaxiRateLimitedError || at instanceof TaxiLookupError || at instanceof TaxiConnectError)
      return true
  }
  return false
}

/** Keyed on the row's MODE, never on URL equality: a named Taxi spelling `TAXI_URL` is still a payer's input. */
export const carrierTaxiFor = (
  deps: Pick<TaxiCarrierFillComposition, 'taxiUrl' | 'policy' | 'clientFor'>,
): ((row: AssetRfqSwapRow) => CarrierTaxi) => {
  const configured = deps.taxiUrl?.trim() || undefined
  const clientFor = deps.clientFor ?? taxiClientCache({ configuredUrl: configured, policy: deps.policy })
  return (row) => {
    const terms = row.carrierTerms
    if (terms?.mode === 'recycle_receiver') {
      let provider: string
      try {
        provider = normalizeTaxiUrl(terms.taxiUrl ?? '', deps.policy)
      } catch (cause) {
        throw new Error(
          `carrier fill ${row.id} names Taxi ${String(terms.taxiUrl)}, which this solver's URL policy refuses: ${messageOf(cause)}`,
          { cause },
        )
      }
      return { provider, providerKey: terms.taxiKey, fills: clientFor(provider, 'fill') }
    }
    // Throws first when no Taxi is configured, so `configured` is set below.
    const fills = clientFor(undefined)
    return { provider: configured!, fills }
  }
}

export const completeTaxiReceiveCarrier = (
  reader: TaxiReceiveCarrierReader,
  deps: TaxiCarrierFillComposition,
): ReceiveCarrierQuotes => {
  const proceedsScript = ArkAddress.decode(deps.proceedsAddress).pkScript
  const taxiFor = carrierTaxiFor(deps)
  const unanswered = new Set(deps.unanswered)
  const chain = boundedChain(deps.chain)
  return {
    available: reader.available,
    resolve: reader.resolve,
    ...createTaxiReceiveCarrierSettler({
      store: deps.store,
      taxiFor,
      unanswered,
      resolve: reader.resolve,
      receiveQuote: reader.verified,
      coins: deps.coins,
      reserved: deps.reserved,
      reserve: deps.reserve,
      pins: deps.pins,
      dustSats: deps.dustSats,
      offerHex: deps.offerHex,
      proceedsScript,
      solverKeys: deps.solverKeys,
      serverKey: deps.serverKey,
      fill: {
        rebuild: createCarrierFillRebuilder({ wallet: deps.wallet, operatorUrl: deps.operatorUrl }),
        sign: carrierFillSigner(deps.identity),
      },
      now: deps.now,
    }),
    ...createTaxiReceiveCarrierObserver({
      store: deps.store,
      chain,
      pins: deps.pins,
      unanswered,
      resubmit: async (row, attempt) => {
        const request = storedFillRequest(row, attempt)
        if (deps.now() >= (request.validUntil ?? 0)) return
        const taxi = taxiFor(row)
        if (taxi.provider !== attempt.snapshot.provider) {
          throw new CarrierReplayUnsentError(
            `carrier fill ${row.id} is bound to ${String(attempt.snapshot.provider)}, not ${taxi.provider}`,
          )
        }
        try {
          await taxi.fills.submitFill(request)
        } catch (error) {
          if (!refusedBeforeSending(error)) throw error
          throw new CarrierReplayUnsentError(`carrier fill ${row.id} was not replayed: ${messageOf(error)}`)
        }
      },
      cancel: createCarrierConflictCanceller({
        store: deps.store,
        chain,
        pins: deps.pins,
        ark: () => deps.wallet.arkProvider,
        serverUnrollScript: () => deps.wallet.serverUnrollScript,
        signer: deps.identity,
        coins: deps.coins,
        solverKeys: deps.solverKeys,
        serverKey: deps.serverKey,
        now: deps.now,
      }),
    }),
  }
}

/**
 * Reconciliation alone, for a restart that left `TAXI_URL` unset over an open attempt.
 * No `resubmit` and no `unanswered` refuses the replay: the observer needs both to POST.
 */
export const taxiReceiveCarrierObserverFor = async (args: {
  ctx: ArkadeContext
  store: CarrierProofStore & CarrierConflictStore
  pins: CarrierPinLedger
}): Promise<Pick<ReceiveCarrierQuotes, 'reconcile'>> => {
  const { ctx } = args
  const chain = boundedChain(ctx.wallet.indexerProvider)
  const solverKeys = [hex.encode(await ctx.identity.xOnlyPublicKey())]
  const serverKey = () => ctx.wallet.arkServerPublicKey
  const now = () => Math.floor(Date.now() / 1000)
  return createTaxiReceiveCarrierObserver({
    store: args.store,
    chain,
    pins: args.pins,
    cancel: createCarrierConflictCanceller({
      store: args.store,
      chain,
      pins: args.pins,
      ark: () => ctx.wallet.arkProvider,
      serverUnrollScript: () => ctx.wallet.serverUnrollScript,
      signer: ctx.identity,
      coins: () => carrierCoins(ctx.wallet),
      solverKeys,
      serverKey,
      now,
    }),
  })
}

/** The whole Taxi receive carrier over one wallet context: the reader, the settle and the observation. */
export const taxiReceiveCarrierFor = async (args: {
  ctx: ArkadeContext
  store: TaxiCarrierFillComposition['store']
  taxiUrl: string
  policy: TaxiUrlPolicy
  quoteValiditySeconds: number
  tipHeight?: () => Promise<number>
  offerHex: (row: AssetRfqSwapRow) => string
  pins: CarrierPinLedger
  unanswered?: Iterable<string>
}): Promise<ReceiveCarrierQuotes> => {
  const { ctx } = args
  const coins = () => carrierCoins(ctx.wallet)
  const reserved = () => ctx.reservations.reserved()
  const solverKeys = [hex.encode(await ctx.identity.xOnlyPublicKey())]
  const serverKey = () => ctx.wallet.arkServerPublicKey
  const clientFor = taxiClientCache({ configuredUrl: args.taxiUrl.trim() || undefined, policy: args.policy })
  const reader = await taxiReceiveCarrier({
    taxiUrl: args.taxiUrl,
    policy: args.policy,
    clientFor,
    trust: async () => ({
      dustSats: ctx.dustSats,
      vtxoMinAmount: ctx.vtxoMinSats,
      hrp: ctx.hrp,
      locktimeDomain: ctx.timelockUnit === 'blocks' ? 'height' : 'time',
      inputExpiryMargin: BigInt(ctx.advertisedExitDelay),
    }),
    // What the carrier itself is worth: no more than one dust to recycle one.
    maxServiceFareSats: ctx.dustSats,
    coins,
    reserved,
    solverKeys,
    serverKey,
    quoteValiditySeconds: args.quoteValiditySeconds,
    tipHeight: args.tipHeight,
  })
  return completeTaxiReceiveCarrier(reader, {
    taxiUrl: args.taxiUrl,
    policy: args.policy,
    clientFor,
    store: args.store,
    chain: ctx.wallet.indexerProvider,
    pins: args.pins,
    coins,
    reserved,
    reserve: (outpoints) => ctx.reservations.reserve(outpoints),
    wallet: ctx.wallet,
    identity: ctx.identity,
    operatorUrl: ctx.operatorUrl,
    dustSats: ctx.dustSats,
    offerHex: args.offerHex,
    proceedsAddress: await ctx.wallet.getAddress(),
    solverKeys,
    serverKey,
    now: () => Math.floor(Date.now() / 1000),
    unanswered: args.unanswered,
  })
}
