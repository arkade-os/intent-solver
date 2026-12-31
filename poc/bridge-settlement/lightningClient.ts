import { ArkAddress, type IWallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { CovenantSwapScript } from '@arkade-os/solver-arkade/arkade/covenant.js'
import { scriptHashFromPaymentHash } from '@arkade-os/solver-core/core/preimage.js'
import { decodeInvoice } from '@arkade-os/solver-core/invoice/decode.js'
import type { SendSwapRow } from '@arkade-os/solver-corridors/db/swaps.js'
import type { LightningBridgeAdapter } from './lightningBridgeAdapter.js'
import { observeExternalReceipt, evmRpc } from './evm.js'
import { verifyLightningBinding } from './lightningBinding.js'
import { lightningBridgeHopOf, lightningHopOf } from './lightningSolver.js'
import type { RouteStore } from './persist.js'
import type { LightningComposedQuote, RouteRecord } from './types.js'

export interface LightningVerifyInput {
  quote: LightningComposedQuote
  pinnedPubkey: string
  expectedRecipient: string
  expectedToken: string
  expectedChain: string
  expectedRefundDestination: string
  nowSeconds?: number
}

export const verifyLightningComposedQuote = (input: LightningVerifyInput): void => {
  const lightning = lightningHopOf(input.quote)
  const hop = lightningBridgeHopOf(input.quote)
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (input.quote.recipient.toLowerCase() !== input.expectedRecipient.toLowerCase()) {
    throw new Error('composed recipient does not match the approved recipient')
  }
  if (hop.recipient.toLowerCase() !== input.expectedRecipient.toLowerCase()) {
    throw new Error('bridge recipient does not match the approved recipient')
  }
  if (hop.token.toLowerCase() !== input.expectedToken.toLowerCase()) {
    throw new Error('external token does not match the approved mapping')
  }
  if (hop.chain !== input.expectedChain) throw new Error('external chain does not match the approved mapping')
  if (hop.refund_destination !== input.expectedRefundDestination) {
    throw new Error('bridge refund destination does not match the approved route')
  }
  if (input.quote.output_guarantee === 'exact' || hop.output_guarantee === 'exact') {
    throw new Error('Lightning bridge quote must not advertise exact output')
  }
  if (hop.output_guarantee !== 'minimum' && hop.output_guarantee !== 'estimated') {
    throw new Error('bridge output guarantee is missing')
  }
  if (input.quote.to_amount !== hop.expected_out || input.quote.min_out !== hop.min_out) {
    throw new Error('composed output does not match the bridge quote')
  }
  verifyLightningBinding(hop, input.pinnedPubkey)
  const decoded = decodeInvoice(hop.invoice)
  if (decoded.paymentHash !== hop.payment_hash || decoded.paymentHash !== lightning.payment_hash) {
    throw new Error('invoice payment hash does not match the approved route')
  }
  if (decoded.amountSats.toString() !== hop.amount_sats || lightning.amount_sats !== hop.amount_sats) {
    throw new Error('invoice amount does not match the approved route')
  }
  if (lightning.invoice !== hop.invoice) throw new Error('Lightning hop invoice was substituted')
  if (decoded.expiresAt !== hop.invoice_expires_at) throw new Error('invoice expiry does not match the approved route')
  if (hop.price_expires_at <= now) throw new Error('bridge price has expired')
  if (hop.invoice_expires_at <= now) throw new Error('bridge invoice has expired')
  if (lightning.valid_until <= now) throw new Error('Lightning quote has expired')
}

export interface LightningLockupParams {
  serverPubkey: Uint8Array
  emulatorPubkey: Uint8Array
  claimDelay: number
  refundWithoutServerDelay: number
  hrp: string
}

export const deriveLightningLockup = (quote: LightningComposedQuote, params: LightningLockupParams): string => {
  const lightning = lightningHopOf(quote)
  if (!lightning.receiver_pk_script) throw new Error('Lightning quote is missing the solver receive script')
  const local = new CovenantSwapScript({
    receiver: hex.decode(lightning.receiver_pubkey),
    server: params.serverPubkey,
    preimageHash: scriptHashFromPaymentHash(lightning.payment_hash),
    refundLocktime: lightning.refund_locktime,
    claimDelay: params.claimDelay,
    client: hex.decode(lightning.client_refund_pubkey),
    clientRefundDelay: lightning.refund_without_receiver_delay,
    refundWithoutServerDelay: params.refundWithoutServerDelay,
    nonInteractiveParameters: {
      emulatorPubkey: params.emulatorPubkey,
      receiverPkScript: hex.decode(lightning.receiver_pk_script),
      senderPkScript: ArkAddress.decode(lightning.refund_address).pkScript,
    },
  })
  return local.address(params.hrp, params.serverPubkey).encode()
}

export const acceptAndFundLightning = async (deps: {
  wallet: IWallet
  store: RouteStore
  verify: LightningVerifyInput
  lockup: LightningLockupParams
}): Promise<RouteRecord> => {
  const routeId = deps.verify.quote.route_id
  const existing = deps.store.get(routeId)
  if (
    existing?.fundingTxid ||
    existing?.paymentAttempted ||
    existing?.state === 'funded' ||
    existing?.state === 'cancelled'
  ) {
    throw new Error('route already funded or cancelled')
  }
  deps.store.put({
    routeId,
    quote: deps.verify.quote,
    state: 'quoted',
    failureReason: 'funding',
  })
  verifyLightningComposedQuote(deps.verify)
  const lightning = lightningHopOf(deps.verify.quote)
  const derived = deriveLightningLockup(deps.verify.quote, deps.lockup)
  if (derived !== lightning.lockup_address) {
    throw new Error('locally derived HTLC address does not match the solver quote')
  }
  verifyLightningComposedQuote(deps.verify)
  const fundingTxid = await deps.wallet.send({
    address: lightning.lockup_address,
    amount: Number(lightning.amount_sats),
  })
  const record: RouteRecord = {
    routeId,
    quote: deps.verify.quote,
    state: 'funded',
    fundingTxid,
    lightningSwapId: lightning.swap_id,
    paymentAttempted: false,
  }
  deps.store.put(record)
  return record
}

export const trackLightningRoute = async (
  deps: {
    store: RouteStore
    adapter: LightningBridgeAdapter
    evmRpcUrl: string
    token: string
    bridgeEvmAddress: string
    minConfirmations: number
    swapOf: (swapId: string) => Promise<SendSwapRow | null>
    driveSwap: (swapId: string) => Promise<SendSwapRow>
  },
  routeId: string,
): Promise<RouteRecord> => {
  const record = deps.store.get(routeId)
  if (!record) throw new Error(`unknown route ${routeId}`)
  if (record.state === 'settled' || record.state === 'cancelled' || record.state === 'refunded') return record
  const quote = record.quote
  if (quote.composition !== 'lightning_bridge') throw new Error('route is not a Lightning bridge composition')
  const lightning = lightningHopOf(quote)
  const hop = lightningBridgeHopOf(quote)

  let swap = await deps.swapOf(lightning.swap_id)
  if (swap && record.state === 'funded' && !record.paymentAttempted) {
    const priceAlive = hop.price_expires_at > Math.floor(Date.now() / 1000)
    const invoiceAlive = hop.invoice_expires_at > Math.floor(Date.now() / 1000)
    if (!priceAlive || !invoiceAlive) {
      record.state = 'unresolved'
      record.failureReason = 'bridge deadline passed before the invoice was paid'
      deps.store.put(record)
      return record
    }
    record.paymentAttempted = true
    deps.store.put(record)
  }
  if (swap) swap = await deps.driveSwap(swap.id)

  if (swap?.state === 'claimed') {
    record.state = 'htlc_claimed'
  } else if (swap?.state === 'refused' && swap.refundOutcome) {
    record.state = 'cancelled'
    record.failureReason = 'Lightning payment failed; Arkade HTLC refund recorded by the send corridor'
    deps.store.put(record)
    return record
  }

  const bridge = await deps.adapter.progress(hop.order_id)
  if (record.state === 'htlc_claimed' || record.state === 'unknown' || record.state === 'unresolved') {
    if (bridge.status === 'refunded') {
      record.state = 'refunded'
      record.failureReason = 'bridge refunded the Lightning payment; Arkade BTC was already claimed'
      deps.store.put(record)
      return record
    }
    if (bridge.status === 'failed' || bridge.status === 'expired') {
      record.state = 'unresolved'
      record.failureReason = `bridge ${bridge.status} after Lightning payment; Arkade BTC is not refunded`
      deps.store.put(record)
      return record
    }
    if (bridge.payoutTxHash) {
      const claimed = deps.store.list().find((row) => row.payoutTxHash === bridge.payoutTxHash)
      if (claimed && claimed.routeId !== record.routeId) throw new Error('payout receipt already settled another route')
      record.payoutTxHash = bridge.payoutTxHash
      const observation = await observeExternalReceipt(evmRpc(deps.evmRpcUrl), bridge.payoutTxHash, {
        token: deps.token,
        from: deps.bridgeEvmAddress,
        recipient: hop.recipient,
        amount: BigInt(hop.expected_out),
        minConfirmations: deps.minConfirmations,
      })
      if (observation.kind === 'settled' && BigInt(hop.min_out) <= observation.receipt.amount) {
        record.state = 'settled'
        record.failureReason = undefined
      } else if (observation.kind === 'unknown') {
        record.state = 'unknown'
        record.failureReason = observation.reason
      } else {
        record.state = 'unresolved'
        record.failureReason = observation.kind === 'mismatch' ? observation.reason : 'external receipt did not match'
      }
    } else if (record.state === 'htlc_claimed') {
      record.state = 'unknown'
      record.failureReason = 'Lightning invoice paid; external receipt not yet observed'
    }
  }
  deps.store.put(record)
  return record
}
