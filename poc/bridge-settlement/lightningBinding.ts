import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import type { LightningFundedBridgeHop } from './types.js'

const KEYS = [
  'bridge_id',
  'execution_provider',
  'order_id',
  'payment_hash',
  'amount_sats',
  'invoice_expires_at',
  'price_expires_at',
  'chain',
  'token',
  'recipient',
  'expected_out',
  'min_out',
  'output_guarantee',
  'refund_destination',
] as const

export const lightningBindingMessage = (hop: Pick<LightningFundedBridgeHop, (typeof KEYS)[number]>): Uint8Array => {
  const body: Record<string, unknown> = {}
  for (const key of KEYS) body[key] = hop[key]
  return new TextEncoder().encode(JSON.stringify(body))
}

export const signLightningBinding = (
  hop: Pick<LightningFundedBridgeHop, (typeof KEYS)[number]>,
  secret: Uint8Array,
): string => hex.encode(schnorr.sign(lightningBindingMessage(hop), secret))

export const verifyLightningBinding = (hop: LightningFundedBridgeHop, pinnedPubkey: string): void => {
  if (hop.identity_pubkey !== pinnedPubkey) {
    throw new Error('bridge identity pubkey does not match the pinned identity')
  }
  const ok = schnorr.verify(hex.decode(hop.signature), lightningBindingMessage(hop), hex.decode(pinnedPubkey))
  if (!ok) throw new Error('bridge payout instruction signature is invalid')
}
