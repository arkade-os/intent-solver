import { randomBytes } from 'node:crypto'
import { ArkAddress } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import type { AssetRfqSwapService } from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import { assetRfqPairFor } from '@arkade-os/solver-corridors/wire/assetRfqPayloads.js'
import type { BridgeAdapter } from './adapter.js'
import { payoutOf } from './fees.js'
import type { AmountSide, BridgeHop, ComposedQuote, NisHop } from './types.js'

export interface ComposeQuoteRequest {
  amount: bigint
  amountSide: AmountSide
  recipient: string
  chain: string
  token: string
  makerPublicKey: string
  publicFrom?: string
  publicTo?: string
}

export interface BridgeRouteSolverDeps {
  adapter: BridgeAdapter
  assetRfq: AssetRfqSwapService
  nisValiditySeconds: number
  fillMarginSeconds: number
  now?: () => number
}

const SAFETY_DEFAULT_MARGIN = 30

/**
 * Experimental composition: prepare the unwrap, then quote the existing
 * BTC→wrapped-asset NIS with the treasury as the payout script.
 */
export class BridgeRouteSolver {
  private readonly now: () => number

  constructor(private readonly deps: BridgeRouteSolverDeps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000))
  }

  async quote(request: ComposeQuoteRequest): Promise<ComposedQuote> {
    const unwrap = await this.deps.adapter.prepareUnwrap({
      recipient: request.recipient,
      chain: request.chain,
      token: request.token,
      ...(request.amountSide === 'to' ? { netOut: request.amount } : {}),
    })
    const hop = unwrap.hop
    const bridgeExpirySec = Math.floor(hop.expiry_ms / 1000)
    const nisValidUntil = this.now() + this.deps.nisValiditySeconds
    const margin = this.deps.fillMarginSeconds || SAFETY_DEFAULT_MARGIN
    if (bridgeExpirySec < nisValidUntil + margin) {
      throw new Error('bridge quote expires before the NIS fill window plus safety margin')
    }

    let wrappedAmount: bigint
    if (request.amountSide === 'to') {
      wrappedAmount = BigInt(hop.min_amount)
    } else {
      wrappedAmount = 0n
    }

    const rfqId = randomBytes(32).toString('hex')
    const treasuryScript = hex.encode(ArkAddress.decode(hop.deposit_target).pkScript)
    const pair = assetRfqPairFor(null, unwrap.mapping.arkadeAssetId)

    const nisAmount = request.amountSide === 'to' ? wrappedAmount : request.amount
    const outcome = await this.deps.assetRfq.quote({
      rfqId,
      pair,
      amount: nisAmount,
      amountSide: request.amountSide === 'to' ? 'to' : 'from',
      makerPkScript: treasuryScript,
      makerPublicKey: request.makerPublicKey,
    })
    if (!outcome.accepted) {
      throw new Error(`NIS quote refused: ${outcome.reason}${outcome.detail ? ` (${outcome.detail})` : ''}`)
    }
    if (bridgeExpirySec < outcome.swap.validUntil + margin) {
      throw new Error('bridge quote expires before the quoted NIS fill window plus safety margin')
    }

    if (request.amountSide === 'from') {
      wrappedAmount = outcome.swap.toAmount
      hop.wrapped_amount = wrappedAmount.toString()
      if (wrappedAmount < BigInt(hop.min_amount)) {
        throw new Error('NIS payout is below the bridge minimum deposit')
      }
    } else if (outcome.swap.toAmount !== wrappedAmount) {
      throw new Error('NIS to_amount does not match the wrapped amount the bridge requires')
    }

    const externalNet = payoutOf(wrappedAmount, BigInt(hop.service_fee_bps), BigInt(hop.network_fee_amount))
    if (externalNet <= 0n) throw new Error('bridge fees consume the external payout')
    if (request.amountSide === 'to' && externalNet !== request.amount) {
      throw new Error('bridge minimum prevents the requested exact output')
    }

    const nis: NisHop = {
      kind: 'nis',
      pair,
      rfq_id: rfqId,
      from_amount: outcome.swap.fromAmount.toString(),
      to_amount: outcome.swap.toAmount.toString(),
      solver_pubkey: outcome.swap.solverPubkey,
      valid_until: outcome.swap.validUntil,
      receive_address: hop.deposit_target,
      maker_public_key: request.makerPublicKey,
      offer_address: outcome.swap.offerAddress,
      offer_pk_script: outcome.swap.offerPkScript,
      ...(outcome.carrierSats > 0n ? { carrier_sats: outcome.carrierSats.toString() } : {}),
    }

    const publicTo = request.publicTo ?? `eip155:${request.chain}/erc20:${request.token}`
    return {
      v: 1,
      type: 'composed_bridge_quote',
      route_id: randomBytes(16).toString('hex'),
      amount_side: request.amountSide,
      public_from: request.publicFrom ?? 'arkade:BTC',
      public_to: publicTo,
      from_amount: nis.from_amount,
      to_amount: externalNet.toString(),
      recipient: request.recipient,
      wrapped_asset_id: unwrap.mapping.arkadeAssetId,
      valid_until: Math.min(nis.valid_until, bridgeExpirySec - margin),
      hops: [nis, hop],
    }
  }

  progress(quoteId: string) {
    return this.deps.adapter.progress(quoteId)
  }
}

export const bridgeHopOf = (quote: ComposedQuote): BridgeHop => {
  const hop = quote.hops?.[1]
  if (!hop || hop.kind !== 'bridge') throw new Error('composed quote is missing the bridge hop')
  return hop
}

export const nisHopOf = (quote: ComposedQuote): NisHop => {
  const hop = quote.hops?.[0]
  if (!hop || hop.kind !== 'nis') throw new Error('composed quote is missing the NIS hop')
  return hop
}
