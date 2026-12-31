import { decodeInvoice } from '@arkade-os/solver-core/invoice/decode.js'
import type { BridgePreparation, BridgePrepareRequest, PreparedBridge } from './adapter.js'
import type { BridgingClient } from './lightningBridgeTypes.js'
import { pubkeyOf } from './identity.js'
import { signLightningBinding } from './lightningBinding.js'
import type { BridgeOrderStore } from './orderStore.js'
import type { LightningFundedBridgeHop } from './types.js'

export interface LightningBridgeAdapterOptions {
  client: BridgingClient
  orders: BridgeOrderStore
  identitySecret: Uint8Array
  bridgeId?: string
}

/**
 * Maps a Lightning bridging client onto a Lightning funding instruction.
 * Exact-out is refused: SDK 0.32 turns a destination amount into an exact-in quote.
 */
export class LightningBridgeAdapter implements BridgePreparation {
  readonly bridgeId: string
  readonly identityPubkey: string

  constructor(private readonly options: LightningBridgeAdapterOptions) {
    this.bridgeId = options.bridgeId ?? 'lightning-bridge'
    this.identityPubkey = pubkeyOf(options.identitySecret)
  }

  async prepare(input: BridgePrepareRequest): Promise<PreparedBridge & { hop: LightningFundedBridgeHop }> {
    if (input.amountSide === 'to') {
      throw new Error('Lightning bridge does not guarantee exact output')
    }
    if (!input.refundDestination) throw new Error('lightning bridge refund destination is required')
    const { routes } = await this.options.client.getRoutes({ recipient: input.recipient })
    const route = routes.find(
      (entry) =>
        entry.source.chain === 'lightning' &&
        entry.source.asset === 'BTC' &&
        entry.destination.chain === input.chain &&
        entry.destination.asset === 'USDC',
    )
    if (!route) throw new Error(`no Lightning route to ${input.chain} USDC`)
    if (
      route.destination.contractAddress &&
      route.destination.contractAddress.toLowerCase() !== input.token.toLowerCase()
    ) {
      throw new Error('route token does not match the requested token')
    }
    const created = await this.options.client.createBridge({
      recipient: input.recipient,
      route,
      amount: input.amount,
      refundAddress: input.refundDestination,
      feePolicy: 'feesExcluded',
    })
    const decoded = decodeInvoice(created.paymentRequest)
    if (created.info.depositAmount !== decoded.amountSats.toString()) {
      throw new Error('bridge deposit amount does not match the invoice')
    }
    this.options.orders.put({
      orderId: created.bridgeId,
      statusToken: created.statusToken,
      bridgeId: this.bridgeId,
      executionProvider: created.info.executionProvider,
    })
    const hop: LightningFundedBridgeHop = {
      kind: 'bridge',
      funding_kind: 'lightning',
      bridge_id: this.bridgeId,
      execution_provider: created.info.executionProvider,
      order_id: created.bridgeId,
      invoice: created.paymentRequest,
      payment_hash: decoded.paymentHash,
      amount_sats: decoded.amountSats.toString(),
      invoice_expires_at: decoded.expiresAt,
      price_expires_at: created.info.expiresAt,
      chain: input.chain,
      token: input.token,
      recipient: input.recipient,
      expected_out: created.info.expectedReceivedAmount,
      min_out: created.info.minReceivedAmount,
      output_guarantee: 'minimum',
      service_fee_amount: created.info.serviceFeeAmount,
      refund_destination: input.refundDestination,
      identity_pubkey: this.identityPubkey,
      signature: '',
    }
    hop.signature = signLightningBinding(hop, this.options.identitySecret)
    return {
      hop,
      funding: {
        kind: 'lightning',
        invoice: hop.invoice,
        paymentHash: hop.payment_hash,
        amountSats: BigInt(hop.amount_sats),
        expiresAt: hop.invoice_expires_at,
      },
      guarantee: 'minimum',
      expectedOut: BigInt(hop.expected_out),
      minOut: BigInt(hop.min_out),
      inputAmount: BigInt(hop.amount_sats),
      priceExpiresAt: hop.price_expires_at,
      orderId: hop.order_id,
    }
  }

  async progress(orderId: string) {
    const stored = this.options.orders.get(orderId)
    if (!stored) throw new Error(`unknown bridge order ${orderId}`)
    const status = await this.options.client.getBridgeStatus({
      bridgeId: orderId,
      statusToken: stored.statusToken,
    })
    return { status: status.status, payoutTxHash: status.payoutTxHash, amountOut: status.amountOut }
  }
}
