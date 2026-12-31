import { randomBytes } from 'node:crypto'
import type { SendSwapService } from '@arkade-os/solver-corridors/send/orchestrator.js'
import type { LightningBridgeAdapter } from './lightningBridgeAdapter.js'
import type { LightningComposedQuote, LightningHtlcHop } from './types.js'

export interface LightningComposeRequest {
  amountSats: bigint
  amountSide: 'from' | 'to'
  recipient: string
  chain: string
  token: string
  refundAddress: string
  clientRefundPubkey: string
  publicTo?: string
}

export class LightningBridgeRouteSolver {
  constructor(
    private readonly deps: {
      adapter: LightningBridgeAdapter
      lightning: SendSwapService
      fillMarginSeconds: number
      now?: () => number
    },
  ) {}

  async quote(request: LightningComposeRequest): Promise<LightningComposedQuote> {
    if (request.amountSide === 'to') throw new Error('Lightning bridge does not guarantee exact output')
    const prepared = await this.deps.adapter.prepare({
      recipient: request.recipient,
      chain: request.chain,
      token: request.token,
      amount: request.amountSats,
      amountSide: 'from',
      refundDestination: request.refundAddress,
    })
    const hop = prepared.hop
    const now = this.deps.now?.() ?? Math.floor(Date.now() / 1000)
    if (hop.price_expires_at <= now) throw new Error('bridge price has expired')
    if (hop.invoice_expires_at <= now) throw new Error('bridge invoice has expired')
    if (hop.invoice_expires_at < hop.price_expires_at) {
      throw new Error('bridge invoice expires before the quoted price')
    }

    const rfqId = randomBytes(32).toString('hex')
    const outcome = await this.deps.lightning.quote(hop.invoice, request.refundAddress, {
      rfqId,
      clientRefundPubkey: request.clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error(`Lightning quote refused: ${outcome.reason}`)
    const swap = outcome.swap
    if (swap.paymentHash !== hop.payment_hash) throw new Error('Lightning quote payment hash does not match the bridge')
    if (BigInt(swap.amountSats) !== BigInt(hop.amount_sats)) {
      throw new Error('Lightning quote amount does not match the bridge invoice')
    }
    if (swap.invoiceExpiresAt < hop.price_expires_at) {
      throw new Error('Lightning invoice expires before the bridge price')
    }

    const lightning: LightningHtlcHop = {
      kind: 'lightning_htlc',
      swap_id: swap.id,
      rfq_id: rfqId,
      invoice: hop.invoice,
      payment_hash: hop.payment_hash,
      amount_sats: hop.amount_sats,
      invoice_expires_at: swap.invoiceExpiresAt,
      lockup_address: swap.lockupAddress,
      lockup_pk_script: swap.pkScript,
      refund_address: request.refundAddress,
      refund_locktime: swap.refundLocktime,
      client_refund_pubkey: request.clientRefundPubkey,
      receiver_pubkey: swap.receiverPubkey,
      receiver_pk_script: swap.receiverPkScript ?? '',
      refund_without_receiver_delay: swap.refundWithoutReceiverDelay,
      valid_until: outcome.lockupDeadline,
    }

    return {
      v: 1,
      type: 'composed_bridge_quote',
      composition: 'lightning_bridge',
      route_id: randomBytes(16).toString('hex'),
      amount_side: 'from',
      public_from: 'arkade:BTC',
      public_to: request.publicTo ?? `eip155:${request.chain}/erc20:${request.token}`,
      from_amount: hop.amount_sats,
      to_amount: hop.expected_out,
      expected_out: hop.expected_out,
      min_out: hop.min_out,
      output_guarantee: hop.output_guarantee,
      recipient: request.recipient,
      valid_until: Math.min(lightning.valid_until, hop.price_expires_at, hop.invoice_expires_at),
      hops: [lightning, hop],
    }
  }
}

export const lightningHopOf = (quote: LightningComposedQuote): LightningHtlcHop => {
  const hop = quote.hops?.[0]
  if (!hop || hop.kind !== 'lightning_htlc') throw new Error('composed quote is missing the Lightning hop')
  return hop
}

export const lightningBridgeHopOf = (quote: LightningComposedQuote) => {
  const hop = quote.hops?.[1]
  if (!hop || hop.kind !== 'bridge' || hop.funding_kind !== 'lightning') {
    throw new Error('composed quote is missing the Lightning-funded bridge hop')
  }
  return hop
}
