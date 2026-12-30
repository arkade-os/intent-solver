/**
 * `arkade:<X>->arkade:<Y>` as a first-class `Corridor` — one per served market
 * per direction.
 *
 * Thin, the same call the four built-in adapters make: the money path lives in
 * `asset/assetRfqOrchestrator.ts` and is not touched here. This only wraps it so
 * the registry-driven hosts — RFQ ingress, the sweep loop, the admin console —
 * reach it like any other corridor.
 *
 * A CORRIDOR PER DIRECTION, like the EVM family and unlike the four built-ins.
 * The pair carries the asset id, so the registry key is per market per
 * direction and so is the env stem (`ASSET_USDA_BUY`). A market with a
 * direction disabled (`max: 0n`) still registers and refuses by amount, which
 * is the honest answer — the pair IS served, at no size.
 *
 * WHAT THIS CORRIDOR DOES NOT HAVE, each stated rather than silently omitted,
 * because `Corridor`'s contract says an absent capability is a documented
 * degradation:
 *
 * - No `refundSweep` and no `refundNow`. § 7.2's refund is `cancel`, a 2-of-2
 *   of the FUNDER and the Arkade Service. This solver holds neither key, so
 *   there is no refund it could push on a client's behalf — the client
 *   withdraws its own unfilled deposit whenever it likes. An operator button
 *   here would be one that cannot work.
 * - No `tickHot`. Latency here is dominated by waiting for a client deposit,
 *   which the ordinary sweep observes.
 * - No `liveLockups`/`lockupFor`. Those report ARKADE LOCKUPS OF OURS that the
 *   settlement layer must register for renewal and recovery, and this corridor
 *   funds none: the covenant holding money is the CLIENT's offer deposit, and
 *   it is the client's contract manager that watches it. Absence here means
 *   "no such lockup of mine", which is the truth, rather than "skip me".
 */

import { parkVia, type Corridor, type CorridorReader } from '@arkade-os/solver-core/core/corridor.js'
import type { CorridorDescriptor } from '@arkade-os/solver-core/core/corridorDescriptor.js'
import {
  RFQ_ASSET_SWAP_V2,
  SPONSORED_RFQ_CONTRACT_VERSIONS,
  assetRfqContractVersionsFor,
} from '@arkade-os/solver-core/core/rfqContract.js'
import { diagnose, phaseOfStates, type AdminSwap } from '@arkade-os/solver-core/core/swapView.js'
import type { CorridorRfqOutcome as RfqOutcome, QuoteOptions } from '@arkade-os/solver-core/core/corridor.js'
import { rfqRefusalPayload } from '../wire/payloads.js'
import { parseRfq } from './rfq.js'
import {
  AssetRfqRequest,
  assetRfqCarrierChoice,
  assetRfqOutcome,
  assetRfqPairFor,
  assetRfqQuotePayload,
  assetRfqStatusPayload,
} from '../wire/assetRfqPayloads.js'
import {
  EXPOSED,
  NON_TERMINAL,
  OPERATOR_PARK,
  type AssetRfqSwapRow,
  type AssetRfqSwapState,
  type AssetRfqSwapStore,
} from '../db/assetRfqSwaps.js'
import type { AssetRfqMarket, AssetRfqSwapService } from '../asset/assetRfqOrchestrator.js'
import { assetRfqEconomics } from './economics.js'

/** Which way round a market is being served. */
export type AssetRfqDirection = 'sell_base' | 'buy_base'

/**
 * The env stem for one market and direction.
 *
 * Built from the market's SYMBOL rather than its asset id, for the reason the
 * EVM family gives: an env stem must be a legal shell identifier, and a 68-hex
 * asset id makes `ASSET_<68 chars>_BUY` — technically legal and unusable. The
 * symbol is operator-facing config, so a collision between two markets is an
 * operator's own naming and the registry refuses it at composition time.
 */
export const assetRfqEnvStem = (market: { symbol: string }, direction: AssetRfqDirection): string =>
  `ASSET_${market.symbol.toUpperCase()}_${direction === 'sell_base' ? 'BUY' : 'SELL'}`

/**
 * The legs of a market in one direction: what the client gives and gets.
 *
 * `sell_base` is the client GIVING base — the naming is the maker's side, kept
 * identical to `assetOfferPrice.ts`'s `OfferDirection` so the two paths do not
 * describe one direction with two words.
 */
export const assetRfqLegs = (
  market: Pick<AssetRfqMarket, 'base' | 'quote'>,
  direction: AssetRfqDirection,
): { from: string | null; to: string | null } =>
  direction === 'sell_base' ? { from: market.base, to: market.quote } : { from: market.quote, to: market.base }

/** Narrower than `AssetRfqMarket` on purpose: a market recovered from a live
 * swap row has no configured pricing, and this leaves nowhere to invent any. */
export type ReadableAssetRfqMarket = Pick<AssetRfqMarket, 'base' | 'quote' | 'symbol'>

const ASSET_RFQ_STATES: CorridorDescriptor<AssetRfqSwapState>['states'] = {
  live: NON_TERMINAL,
  exposed: EXPOSED,
  delivered: ['filled'],
}

export { ASSET_RFQ_CONTRACT_VERSIONS } from '@arkade-os/solver-core/core/rfqContract.js'

export const assetRfqDescriptor = (
  market: ReadableAssetRfqMarket,
  direction: AssetRfqDirection,
): CorridorDescriptor<AssetRfqSwapState> => {
  const legs = assetRfqLegs(market, direction)
  return {
    pair: assetRfqPairFor(legs.from, legs.to),
    envStem: assetRfqEnvStem(market, direction),
    contractVersion: RFQ_ASSET_SWAP_V2,
    // The baseline is left out, so a request that does not negotiate is refused rather than quoted v2.
    contractVersions: assetRfqContractVersionsFor(legs),
    // Both legs are Arkade, so the payout always comes out of the Arkade float
    // — whether it is paid in sats or in an asset.
    payoutRail: 'arkade',
    states: ASSET_RFQ_STATES,
  }
}

/**
 * One row for the console.
 *
 * `amountSats`/`payoutSats` are the console's own vocabulary and are SATS by
 * contract, so they carry a leg only when that leg really is sats. On the other
 * direction they are null rather than an asset amount rendered as if it were
 * sats — a number labelled sats that is actually 10^18 units of a stablecoin is
 * worse than no number.
 */
export const projectAssetRfq = (row: AssetRfqSwapRow): AdminSwap => {
  const state = assetRfqOutcome(row)
  return {
    ...diagnose(state, row.failureReason),
    id: row.id,
    corridor: row.pair,
    state,
    phase: phaseOfStates(ASSET_RFQ_STATES, state),
    amountSats: row.fromAssetId === null ? Number(row.fromAmount) : 0,
    payoutSats: row.toAssetId === null ? Number(row.toAmount) : null,
    // No hash lock anywhere in this class, so there is no payment hash to show.
    paymentHash: null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    failureReason: row.failureReason,
  }
}

const jsonSafeBigints = (value: unknown): unknown => {
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(jsonSafeBigints)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, jsonSafeBigints(v)]))
  }
  return value
}

export const assetRfqReader = (descriptor: CorridorDescriptor, store: AssetRfqSwapStore): CorridorReader => ({
  descriptor,
  statusFor: async (rfqId) => {
    const row = await store.findByRfqId(rfqId)
    // Only OUR rows, and null for anything else: a refusal here would end the
    // host's fall-through and hide a live swap belonging to the next corridor.
    // A row is ours only if its pair is the one this corridor serves — one
    // store backs every asset market, so the id alone does not decide it.
    return row && row.pair === descriptor.pair ? assetRfqStatusPayload(row, rfqId) : null
  },
  findRecoverable: async () =>
    (await store.listNonTerminal())
      .filter((row) => row.pair === descriptor.pair)
      // The script worth watching is the CLIENT's offer deposit — the only
      // contract in this corridor that holds money.
      .map((row) => ({ id: row.id, pkScript: row.offerPkScript })),
  // Narrowed like every other read here: one store backs every market.
  committedSats: () => store.committedSats(descriptor.pair),
  // Narrowed IN SQL, not afterwards. One store backs every market, so a filter
  // applied after the store's `LIMIT` would let a busy market's rows evict a
  // quiet one's from the window — under-reporting that corridor to zero while
  // the screen looks healthy. It is also what makes `truncated` a fact about
  // THIS corridor rather than about the table.
  economics: async (window) => {
    const { rows, truncated } = await store.ledgerRows(window, descriptor.pair)
    return { corridor: descriptor.pair, records: rows.map((row) => assetRfqEconomics(row, descriptor)), truncated }
  },
  page: async (options) => {
    const { rows, nextCursor } = await store.page(options)
    return { swaps: rows.filter((row) => row.pair === descriptor.pair).map(projectAssetRfq), nextCursor }
  },
  detail: async (id) => {
    try {
      const raw = await store.get(id)
      if (raw.pair !== descriptor.pair) return null
      // The console ships `raw` as JSON and JSON.stringify throws on a bigint, so the row's
      // atomic amounts (and any nested mantissa) leave as strings, like projectAssetRfq's do.
      return { raw: jsonSafeBigints(raw), swap: projectAssetRfq(raw), history: await store.history(id) }
    } catch {
      return null
    }
  },
  close: () => store.close(),
})

/** Where a parked row lands — this corridor's own two terminal words. */
const ASSET_RFQ_PARKED: readonly AssetRfqSwapState[] = ['stuck', 'refused']

export const assetRfqCorridor = (
  descriptor: CorridorDescriptor,
  service: AssetRfqSwapService,
  store: AssetRfqSwapStore,
): Corridor => ({
  ...assetRfqReader(descriptor, store),
  contractVersionsFor: (payload) => {
    const request = AssetRfqRequest.safeParse(payload)
    return request.success && request.data.profile.carrier?.mode === 'recycle_receiver'
      ? SPONSORED_RFQ_CONTRACT_VERSIONS
      : undefined
  },
  quote: (payload, options) => respondToAssetRfqRequest(service, descriptor.pair, payload, options),
  tick: (id) => service.tick(id),
  tickAll: async () => (await service.tickAll()).length,
  // Wrapped rather than prefixed before the call, so `parkVia` still validates the operator's raw text.
  park: async (id, reason) => {
    let recorded = false
    let observed: AssetRfqSwapRow
    const parked = await parkVia(
      {
        get: async (swapId) => {
          observed = await store.get(swapId)
          if (observed.pair !== descriptor.pair) throw new Error(`no asset rfq swap ${swapId} for ${descriptor.pair}`)
          return { state: assetRfqOutcome(observed) }
        },
        fail: async (swapId, from, why) => {
          if (
            from === 'stuck' &&
            observed.carrierTerms?.mode === 'recycle_receiver' &&
            !observed.failureReason?.startsWith(OPERATOR_PARK)
          )
            throw new Error(
              `Taxi recovery already stopped for swap ${swapId}. Check the recorded failure before intervening.`,
            )
          recorded = from !== 'stuck' && (await store.failByOperator(swapId, from, why))
          if (!recorded && (from === 'stuck' || from === 'filling'))
            recorded = await store.parkStuckDirectFill(observed, why)
          if (from === 'stuck' && !recorded) throw new Error(`swap ${swapId} is already stuck`)
          return recorded
        },
      },
      { live: [...NON_TERMINAL, 'stuck'], parked: ASSET_RFQ_PARKED },
      id,
      reason,
    )
    // A sweep that parked it first left no marker, so a no-send journal proof can still reopen the row.
    if (parked.state === 'stuck' && !recorded && !(await store.get(id)).failureReason?.startsWith(OPERATOR_PARK)) {
      throw new Error(`swap ${id} went stuck on its own before the park was recorded, so it is not operator-parked`)
    }
    return parked
  },
})

/**
 * This corridor's own RFQ arm: validate against ITS schema, then quote or
 * refuse.
 *
 * The refusal vocabulary stays the closed RFQ set — `rfqRefusalPayload` maps
 * every internal reason through `toRfqReason`, and the host checks it again on
 * the way out precisely because a corridor is third-party code from where it
 * sits.
 */
export const respondToAssetRfqRequest = async (
  service: AssetRfqSwapService,
  servedPair: string,
  payload: unknown,
  options?: QuoteOptions,
): Promise<RfqOutcome> => {
  // Byte-for-byte against the pair THIS corridor serves. § 2 is explicit that
  // asset ids are compared without normalisation, so a differently-spelled pair
  // that reached the right corridor is still refused rather than served.
  const parsed = parseRfq(
    AssetRfqRequest,
    payload,
    servedPair,
    'asset rfq_request schema',
    (pair) => `pair '${pair}' reached the corridor serving '${servedPair}'`,
  )
  if ('invalid' in parsed) return parsed.invalid
  const { request } = parsed

  const outcome = await service.quote({
    rfqId: request.rfq_id,
    pair: request.pair,
    amount: request.amount,
    amountSide: request.amount_side,
    makerPkScript: request.profile.maker_pk_script,
    makerPublicKey: request.profile.maker_public_key,
    emulatorPubkey: request.profile.emulator_pubkey,
    requesterKey: options?.requesterKey,
    contractVersion: options?.contractVersion,
    ...(request.profile.carrier === undefined ? {} : { carrier: assetRfqCarrierChoice(request.profile) }),
  })
  if (outcome.accepted) {
    // Off the OUTCOME, not the service: the serialiser wraps `quote` alone, and nothing revalidates this
    // figure afterwards — `evaluateAssetFill` compares the asset leg only.
    return { kind: 'quote', payload: assetRfqQuotePayload(outcome.swap, request.rfq_id, outcome.carrierSats) }
  }
  return {
    kind: 'refused',
    payload: rfqRefusalPayload(request.rfq_id, outcome.reason),
    detail: outcome.detail ? `${outcome.reason}: ${outcome.detail}` : outcome.reason,
  }
}
