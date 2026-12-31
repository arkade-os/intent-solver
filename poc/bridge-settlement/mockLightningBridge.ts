import { randomBytes } from 'node:crypto'
import { decodeInvoice } from '@arkade-os/solver-core/invoice/decode.js'
import { broadcastErc20, deployTestUsdc, evmRpc, waitForReceipt, type EvmRpc } from './evm.js'
import type {
  BridgingClient,
  BridgeRoutePair,
  CreateBridgeRequest,
  CreateBridgeResponse,
  GetBridgeRoutesRequest,
  GetBridgeRoutesResponse,
  GetBridgeStatusRequest,
  GetBridgeStatusResponse,
} from './lightningBridgeTypes.js'

export interface MockBridgingOptions {
  issueInvoice: (amountSats: number, expirySeconds: number) => Promise<{ invoice: string; paymentHash: string }>
  invoiceState: (paymentHash: string) => Promise<{ settled: boolean; state: string }>
  evmRpcUrl: string
  evmPrivateKey: Uint8Array
  tokenAddress?: string
  satsPerUsdcUnit?: bigint
  feeBps?: bigint
  slippageBps?: bigint
  priceTtlSeconds?: number
  invoiceExpirySeconds?: number
}

interface LiveOrder {
  bridgeId: string
  statusToken: string
  paymentHash: string
  amountSats: bigint
  expectedOut: bigint
  minOut: bigint
  recipient: string
  priceExpiresAt: number
  invoiceExpiresAt: number
  status: GetBridgeStatusResponse['status']
  payoutTxHash: string | null
  amountOut: string | null
  failDelivery: boolean
}

/**
 * Mock Lightning bridging client. Issues a real regtest invoice through the
 * injected issuer and pays a test ERC-20 only after that invoice settles.
 */
export class MockBridgingClient implements BridgingClient {
  readonly executionProvider = 'swap-provider'
  tokenAddress = ''
  private readonly orders = new Map<string, LiveOrder>()
  private readonly rpc: EvmRpc
  private failNextDelivery = false
  private tickChain: Promise<void> = Promise.resolve()

  constructor(private readonly options: MockBridgingOptions) {
    this.rpc = evmRpc(options.evmRpcUrl)
  }

  async start(): Promise<void> {
    this.tokenAddress =
      this.options.tokenAddress ?? (await deployTestUsdc(this.rpc, this.options.evmPrivateKey, 1_000_000_000_000n))
  }

  setFailDelivery(fail: boolean): void {
    this.failNextDelivery = fail
  }

  expirePrice(bridgeId: string): void {
    const order = this.orders.get(bridgeId)
    if (!order) throw new Error(`unknown bridge ${bridgeId}`)
    order.priceExpiresAt = Math.floor(Date.now() / 1000) - 1
  }

  async getRoutes(request: GetBridgeRoutesRequest): Promise<GetBridgeRoutesResponse> {
    if (!/^0x[0-9a-fA-F]{40}$/.test(request.recipient)) throw new Error('recipient is not an EVM address')
    const route: BridgeRoutePair = {
      source: { asset: 'BTC', chain: 'lightning', decimals: 0 },
      destination: { asset: 'USDC', chain: 'base', decimals: 6 },
      amountSide: 'source',
      minAmount: '1000',
    }
    return { routes: [route] }
  }

  async createBridge(request: CreateBridgeRequest): Promise<CreateBridgeResponse> {
    if (request.route.source.chain !== 'lightning' || request.route.source.asset !== 'BTC') {
      throw new Error('mock Lightning bridge only funds from Lightning BTC')
    }
    if (request.route.destination.asset !== 'USDC' || request.route.destination.chain !== 'base') {
      throw new Error('mock Lightning bridge only delivers USDC on base')
    }
    if (request.amount === undefined || request.amount <= 0n) throw new Error('amount is required')
    if (request.route.amountSide !== 'source') throw new Error('mock Lightning bridge quotes Lightning source amounts')
    const amountSats = request.amount
    const rate = this.options.satsPerUsdcUnit ?? 10n
    const feeBps = this.options.feeBps ?? 100n
    const slippageBps = this.options.slippageBps ?? 50n
    const gross = amountSats * rate
    const fee = (gross * feeBps) / 10_000n
    const expectedOut = gross - fee
    const minOut = expectedOut - (expectedOut * slippageBps) / 10_000n
    const invoiceExpiry = this.options.invoiceExpirySeconds ?? 3600
    const issued = await this.options.issueInvoice(Number(amountSats), invoiceExpiry)
    const decoded = decodeInvoice(issued.invoice)
    if (decoded.paymentHash !== issued.paymentHash) throw new Error('issued invoice payment hash mismatch')
    if (BigInt(decoded.amountSats) !== amountSats) throw new Error('issued invoice amount mismatch')
    const now = Math.floor(Date.now() / 1000)
    const priceExpiresAt = now + (this.options.priceTtlSeconds ?? 120)
    const bridgeId = randomBytes(16).toString('hex')
    const statusToken = randomBytes(16).toString('hex')
    this.orders.set(bridgeId, {
      bridgeId,
      statusToken,
      paymentHash: issued.paymentHash,
      amountSats,
      expectedOut,
      minOut,
      recipient: request.recipient,
      priceExpiresAt,
      invoiceExpiresAt: decoded.expiresAt,
      status: 'created',
      payoutTxHash: null,
      amountOut: null,
      failDelivery: this.failNextDelivery,
    })
    this.failNextDelivery = false
    return {
      bridgeId,
      statusToken,
      paymentRequest: issued.invoice,
      info: {
        depositAddress: issued.invoice,
        depositAmount: amountSats.toString(),
        expectedReceivedAmount: expectedOut.toString(),
        minReceivedAmount: minOut.toString(),
        destinationAsset: 'USDC',
        serviceFeeAmount: fee.toString(),
        expiresAt: priceExpiresAt,
        executionProvider: this.executionProvider,
      },
    }
  }

  async getBridgeStatus(request: GetBridgeStatusRequest): Promise<GetBridgeStatusResponse> {
    const order = this.orders.get(request.bridgeId)
    if (!order || order.statusToken !== request.statusToken) throw new Error('unknown bridge order')
    return { status: order.status, amountOut: order.amountOut, payoutTxHash: order.payoutTxHash }
  }

  tick(): Promise<void> {
    const run = this.tickChain.then(() => this.tickInner())
    this.tickChain = run.catch(() => undefined)
    return run
  }

  private async tickInner(): Promise<void> {
    for (const order of this.orders.values()) {
      if (order.status === 'completed' || order.status === 'failed' || order.status === 'refunded') continue
      if (order.payoutTxHash) {
        const receipt = await waitForReceipt(this.rpc, order.payoutTxHash)
        if (!receipt) continue
        order.status = receipt.status === '0x1' ? 'completed' : 'failed'
        order.amountOut = receipt.status === '0x1' ? order.expectedOut.toString() : null
        continue
      }
      const invoice = await this.options.invoiceState(order.paymentHash)
      const now = Math.floor(Date.now() / 1000)
      if (!invoice.settled) {
        if (now > order.invoiceExpiresAt && order.status === 'created') order.status = 'expired'
        continue
      }
      order.status = 'pending'
      if (order.failDelivery) {
        order.status = 'failed'
        continue
      }
      const hash = await broadcastErc20(
        this.rpc,
        this.options.evmPrivateKey,
        this.tokenAddress,
        order.recipient,
        order.expectedOut,
      )
      order.payoutTxHash = hash
    }
  }
}
