export const MOCK_BRIDGE_ID = 'mock-typhoon'

export type AmountSide = 'from' | 'to'

export interface Equivalence {
  bridgeId: string
  arkadeAssetId: string
  wrappedTicker: string
  chain: string
  token: string
  decimals: number
}

export interface BridgeFees {
  serviceFeeBps: bigint
  networkFee: bigint
  minAmount: bigint
}

export interface UnwrapRequest {
  chain: string
  ticker: string
  receiver: string
}

export interface BridgeQuote {
  id: string
  type: 'unwrap'
  chain: string
  ticker: string
  receiver: string
  treasury: string
  status: 'pending' | 'deposited' | 'processing' | 'completed' | 'failed' | 'expired'
  amount: string | null
  fee_amount: string | null
  service_fee_bps: number
  payout_amount: string | null
  min_amount: string
  network_fee_amount: string
  deposit_tx_hash: string | null
  payout_tx_hash: string | null
  expiry: number
  /** Mock-only: Arkade AssetId the treasury must receive. Typhoon names a ticker. */
  wrapped_asset_id: string
  refund_address: string | null
  refunds_short_deposit: boolean
  refunds_excess_deposit: boolean
  identity_pubkey: string
  signature: string
}

export interface BridgeHop {
  kind: 'bridge'
  bridge_id: string
  quote_id: string
  wrapped_asset_id: string
  wrapped_amount: string
  deposit_target: string
  ticker: string
  chain: string
  token: string
  recipient: string
  min_amount: string
  service_fee_bps: number
  network_fee_amount: string
  expiry_ms: number
  refunds_short_deposit: boolean
  refunds_excess_deposit: boolean
  identity_pubkey: string
  signature: string
}

export interface NisHop {
  kind: 'nis'
  pair: string
  rfq_id: string
  from_amount: string
  to_amount: string
  solver_pubkey: string
  valid_until: number
  receive_address: string
  maker_public_key: string
  offer_address: string
  offer_pk_script: string
  carrier_sats?: string
}

export interface ComposedQuote {
  v: 1
  type: 'composed_bridge_quote'
  composition?: 'nis_bridge'
  route_id: string
  amount_side: AmountSide
  public_from: string
  public_to: string
  from_amount: string
  to_amount: string
  recipient: string
  wrapped_asset_id: string
  valid_until: number
  hops: [NisHop, BridgeHop]
}

export type AnyComposedQuote = ComposedQuote | LightningComposedQuote

export type OutputGuarantee = 'exact' | 'minimum' | 'estimated'

export type BridgeFunding =
  | {
      kind: 'arkade'
      address: string
      assetId: string
      amount: bigint
    }
  | {
      kind: 'lightning'
      invoice: string
      paymentHash: string
      amountSats: bigint
      expiresAt: number
    }

export interface LightningHtlcHop {
  kind: 'lightning_htlc'
  swap_id: string
  rfq_id: string
  invoice: string
  payment_hash: string
  amount_sats: string
  invoice_expires_at: number
  lockup_address: string
  lockup_pk_script: string
  refund_address: string
  refund_locktime: number
  client_refund_pubkey: string
  receiver_pubkey: string
  receiver_pk_script: string
  refund_without_receiver_delay: number
  valid_until: number
}

export interface LightningFundedBridgeHop {
  kind: 'bridge'
  funding_kind: 'lightning'
  bridge_id: string
  execution_provider: string
  order_id: string
  invoice: string
  payment_hash: string
  amount_sats: string
  invoice_expires_at: number
  price_expires_at: number
  chain: string
  token: string
  recipient: string
  expected_out: string
  min_out: string
  output_guarantee: OutputGuarantee
  service_fee_amount: string
  refund_destination: string
  identity_pubkey: string
  signature: string
}

export interface LightningComposedQuote {
  v: 1
  type: 'composed_bridge_quote'
  composition: 'lightning_bridge'
  route_id: string
  amount_side: AmountSide
  public_from: string
  public_to: string
  from_amount: string
  to_amount: string
  expected_out: string
  min_out: string
  output_guarantee: OutputGuarantee
  recipient: string
  valid_until: number
  hops: [LightningHtlcHop, LightningFundedBridgeHop]
}

export type RouteState =
  | 'quoted'
  | 'funded'
  | 'nis_filled'
  | 'htlc_claimed'
  | 'settled'
  | 'cancelled'
  | 'expired'
  | 'unresolved'
  | 'unknown'
  | 'refunded'

export interface RouteRecord {
  routeId: string
  quote: AnyComposedQuote
  paymentAttempted?: boolean
  lightningSwapId?: string
  state: RouteState
  offerHex?: string
  offerAddress?: string
  fundingTxid?: string
  fillTxid?: string
  payoutTxHash?: string
  failureReason?: string
}

export interface ExternalReceipt {
  txHash: string
  token: string
  recipient: string
  amount: bigint
  confirmations: number
  status: 'success' | 'reverted'
}

export type SettlementObservation =
  | { kind: 'settled'; receipt: ExternalReceipt }
  | { kind: 'unknown'; reason: string }
  | { kind: 'mismatch'; reason: string }
