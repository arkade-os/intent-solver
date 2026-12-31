/** Shapes mirrored from a standalone Lightning bridging client. No wallet is required. */

export type BridgeAmountSide = 'source' | 'destination'

export interface BridgeRoutePairSide {
  asset: string
  chain: string
  decimals: number
  contractAddress?: string
}

export interface BridgeRoutePair {
  source: BridgeRoutePairSide
  destination: BridgeRoutePairSide
  amountSide: BridgeAmountSide
  minAmount?: string
}

export interface GetBridgeRoutesRequest {
  recipient: string
}

export interface GetBridgeRoutesResponse {
  routes: BridgeRoutePair[]
}

export interface CreateBridgeRequest {
  recipient: string
  route: BridgeRoutePair
  amount?: bigint
  refundAddress?: string
  feePolicy?: 'feesExcluded' | 'feesIncluded'
  maxSlippageBps?: number
}

export interface CreateBridgeResponse {
  bridgeId: string
  statusToken: string
  paymentRequest: string
  info: {
    depositAddress: string
    depositAmount: string
    expectedReceivedAmount: string
    minReceivedAmount: string
    destinationAsset: string
    serviceFeeAmount: string
    expiresAt: number
    executionProvider: string
  }
}

export type BridgeStatus = 'created' | 'pending' | 'completed' | 'refunded' | 'failed' | 'expired'

export interface GetBridgeStatusRequest {
  bridgeId: string
  statusToken: string
}

export interface GetBridgeStatusResponse {
  status: BridgeStatus
  amountOut: string | null
  payoutTxHash: string | null
}

export interface BridgingClient {
  getRoutes(request: GetBridgeRoutesRequest): Promise<GetBridgeRoutesResponse>
  createBridge(request: CreateBridgeRequest): Promise<CreateBridgeResponse>
  getBridgeStatus(request: GetBridgeStatusRequest): Promise<GetBridgeStatusResponse>
}
