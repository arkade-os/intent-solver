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

export type RouteState =
  'quoted' | 'funded' | 'nis_filled' | 'settled' | 'cancelled' | 'expired' | 'unresolved' | 'unknown'

export interface RouteRecord {
  routeId: string
  quote: ComposedQuote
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
