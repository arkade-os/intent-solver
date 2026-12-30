import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import type { BridgeQuote } from './types.js'

export interface BridgeIdentity {
  bridgeId: string
  url: string
  pubkey: string
  evmAddress: string
}

const BINDING_KEYS = [
  'id',
  'type',
  'chain',
  'ticker',
  'receiver',
  'treasury',
  'min_amount',
  'service_fee_bps',
  'network_fee_amount',
  'expiry',
  'wrapped_asset_id',
  'refunds_short_deposit',
  'refunds_excess_deposit',
] as const

export const bindingMessage = (quote: Pick<BridgeQuote, (typeof BINDING_KEYS)[number]>): Uint8Array => {
  const body: Record<string, unknown> = {}
  for (const key of BINDING_KEYS) body[key] = quote[key]
  return new TextEncoder().encode(JSON.stringify(body))
}

export const signBinding = (quote: Pick<BridgeQuote, (typeof BINDING_KEYS)[number]>, secret: Uint8Array): string =>
  hex.encode(schnorr.sign(bindingMessage(quote), secret))

export const verifyBinding = (
  quote: Pick<BridgeQuote, (typeof BINDING_KEYS)[number]> & { signature: string; identity_pubkey: string },
  pinnedPubkey: string,
): void => {
  if (quote.identity_pubkey !== pinnedPubkey) {
    throw new Error('bridge identity pubkey does not match the pinned identity')
  }
  const ok = schnorr.verify(hex.decode(quote.signature), bindingMessage(quote), hex.decode(pinnedPubkey))
  if (!ok) throw new Error('bridge deposit instruction signature is invalid')
}

export const pubkeyOf = (secret: Uint8Array): string => hex.encode(schnorr.getPublicKey(secret))
