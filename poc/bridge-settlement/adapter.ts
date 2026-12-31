import { EquivalenceMap } from './mapping.js'
import { verifyBinding, type BridgeIdentity } from './identity.js'
import type { BridgeFunding, BridgeHop, BridgeQuote, Equivalence, OutputGuarantee } from './types.js'

export interface BridgePrepareRequest {
  recipient: string
  chain: string
  token: string
  amount: bigint
  amountSide: 'from' | 'to'
  refundDestination?: string
}

export interface PreparedBridge {
  funding: BridgeFunding
  guarantee: OutputGuarantee
  expectedOut: bigint
  minOut: bigint
  inputAmount: bigint
  priceExpiresAt: number
  orderId: string
}

export interface BridgeAdapter {
  prepareUnwrap(input: {
    recipient: string
    chain: string
    token: string
    wrappedAmount?: bigint
    netOut?: bigint
  }): Promise<{ hop: BridgeHop; quote: BridgeQuote; mapping: Equivalence }>
  progress(quoteId: string): Promise<BridgeQuote>
}

export interface BridgePreparation {
  prepare(input: BridgePrepareRequest): Promise<PreparedBridge>
  progress(orderId: string): Promise<{
    status: string
    payoutTxHash: string | null
    amountOut: string | null
  }>
}

const json = async (url: string, init?: RequestInit): Promise<unknown> => {
  const response = await fetch(url, init)
  const body = (await response.json()) as unknown
  if (!response.ok) {
    const message =
      body && typeof body === 'object' && 'message' in body
        ? String((body as { message: unknown }).message)
        : response.statusText
    throw new Error(`bridge ${response.status}: ${message}`)
  }
  return body
}

/** Typhoon-like HTTP adapter. Ticker mapping stays inside this module. */
export class TyphoonBridgeAdapter implements BridgeAdapter {
  constructor(
    private readonly identity: BridgeIdentity,
    private readonly mapping: EquivalenceMap,
  ) {}

  async prepareUnwrap(input: {
    recipient: string
    chain: string
    token: string
    wrappedAmount?: bigint
    netOut?: bigint
  }): Promise<{ hop: BridgeHop; quote: BridgeQuote; mapping: Equivalence }> {
    const mapped = this.mapping.byPublicTo(input.chain, input.token)
    if (mapped.bridgeId !== this.identity.bridgeId) {
      throw new Error(`mapping bridge ${mapped.bridgeId} is not ${this.identity.bridgeId}`)
    }
    const quote = (await json(`${this.identity.url}/unwrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chain: mapped.chain,
        ticker: mapped.wrappedTicker,
        receiver: input.recipient,
        ...(input.wrappedAmount !== undefined ? { amount: input.wrappedAmount.toString() } : {}),
        ...(input.netOut !== undefined ? { net_out: input.netOut.toString() } : {}),
      }),
    })) as BridgeQuote
    this.assertQuote(quote, mapped, input.recipient)
    const wrappedAmount = input.wrappedAmount ?? BigInt(quote.min_amount)
    return {
      mapping: mapped,
      quote,
      hop: {
        kind: 'bridge',
        bridge_id: mapped.bridgeId,
        quote_id: quote.id,
        wrapped_asset_id: mapped.arkadeAssetId,
        wrapped_amount: wrappedAmount.toString(),
        deposit_target: quote.treasury,
        ticker: quote.ticker,
        chain: mapped.chain,
        token: mapped.token,
        recipient: input.recipient,
        min_amount: quote.min_amount,
        service_fee_bps: quote.service_fee_bps,
        network_fee_amount: quote.network_fee_amount,
        expiry_ms: quote.expiry,
        refunds_short_deposit: quote.refunds_short_deposit,
        refunds_excess_deposit: quote.refunds_excess_deposit,
        identity_pubkey: quote.identity_pubkey,
        signature: quote.signature,
      },
    }
  }

  async prepare(input: BridgePrepareRequest): Promise<PreparedBridge> {
    if (input.amountSide === 'to') {
      const prepared = await this.prepareUnwrap({
        recipient: input.recipient,
        chain: input.chain,
        token: input.token,
        netOut: input.amount,
      })
      const amount = BigInt(prepared.hop.wrapped_amount)
      return {
        funding: {
          kind: 'arkade',
          address: prepared.hop.deposit_target,
          assetId: prepared.hop.wrapped_asset_id,
          amount,
        },
        guarantee: 'exact',
        expectedOut: input.amount,
        minOut: input.amount,
        inputAmount: amount,
        priceExpiresAt: Math.floor(prepared.hop.expiry_ms / 1000),
        orderId: prepared.hop.quote_id,
      }
    }
    const prepared = await this.prepareUnwrap({
      recipient: input.recipient,
      chain: input.chain,
      token: input.token,
      wrappedAmount: input.amount,
    })
    return {
      funding: {
        kind: 'arkade',
        address: prepared.hop.deposit_target,
        assetId: prepared.hop.wrapped_asset_id,
        amount: input.amount,
      },
      guarantee: 'exact',
      expectedOut: input.amount,
      minOut: input.amount,
      inputAmount: input.amount,
      priceExpiresAt: Math.floor(prepared.hop.expiry_ms / 1000),
      orderId: prepared.hop.quote_id,
    }
  }

  async progress(quoteId: string): Promise<BridgeQuote> {
    const quote = (await json(`${this.identity.url}/quote/${quoteId}`)) as BridgeQuote
    verifyBinding(quote, this.identity.pubkey)
    return quote
  }

  private assertQuote(quote: BridgeQuote, mapped: Equivalence, recipient: string): void {
    verifyBinding(quote, this.identity.pubkey)
    if (quote.type !== 'unwrap') throw new Error('bridge quote is not an unwrap')
    if (quote.chain !== mapped.chain) throw new Error('bridge quote chain mismatch')
    if (quote.ticker !== mapped.wrappedTicker) throw new Error('bridge quote ticker mismatch')
    if (quote.receiver.toLowerCase() !== recipient.toLowerCase()) throw new Error('bridge quote recipient mismatch')
    if (quote.wrapped_asset_id !== mapped.arkadeAssetId) throw new Error('bridge quote asset mismatch')
  }
}
