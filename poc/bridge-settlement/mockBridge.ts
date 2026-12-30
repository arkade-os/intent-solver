import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { ArkAddress, isVtxoSpent } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { addressFromPrivateKey } from '@arkade-os/solver-rails-evm/evm/transaction.js'
import type { HdWalletHandle } from './wallet.js'
import { depositForNet, payoutOf, serviceFeeOf } from './fees.js'
import { pubkeyOf, signBinding } from './identity.js'
import { broadcastErc20, deployTestUsdc, evmRpc, observeExternalReceipt, waitForReceipt, type EvmRpc } from './evm.js'
import type { BridgeFees, BridgeQuote } from './types.js'

export interface MockBridgeOptions {
  ctx: Pick<HdWalletHandle, 'wallet'>
  wrappedAssetId: string
  wrappedTicker: string
  chain: string
  evmRpcUrl: string
  evmPrivateKey: Uint8Array
  fees: BridgeFees
  ttlMs: number
  identitySecret: Uint8Array
  tokenAddress?: string
  refundAddress?: string
}

interface LiveQuote extends BridgeQuote {
  requiredDeposit: bigint
  treasuryScript: string
  payoutPending?: boolean
}

const readBody = async (request: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

const send = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

const errorBody = (status: number, message: string) => ({
  statusCode: status,
  error: status === 404 ? 'Not Found' : 'Bad Request',
  message,
})

/**
 * Local Typhoon-like custodial unwrap. Owns its Arkade wallet and EVM account.
 * Extra fields and signed deposit instructions are documented in the design note.
 */
export class MockTyphoonBridge {
  readonly identityPubkey: string
  readonly evmAddress: string
  tokenAddress = ''
  private readonly quotes = new Map<string, LiveQuote>()
  private readonly rpc: EvmRpc
  private server: Server | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private failPayouts = false
  private tickChain: Promise<void> = Promise.resolve()
  url = ''

  constructor(private readonly options: MockBridgeOptions) {
    this.identityPubkey = pubkeyOf(options.identitySecret)
    this.evmAddress = `0x${hex.encode(addressFromPrivateKey(options.evmPrivateKey))}`
    this.rpc = evmRpc(options.evmRpcUrl)
  }

  setFailPayouts(fail: boolean): void {
    this.failPayouts = fail
  }

  expireQuote(id: string): void {
    const quote = this.quotes.get(id)
    if (!quote) throw new Error(`unknown quote ${id}`)
    quote.expiry = Date.now() - 1
    if (quote.status === 'pending') quote.status = 'expired'
  }

  async start(port = 0): Promise<string> {
    await this.rpc('anvil_setBlockTimestampInterval', [0]).catch(() => undefined)
    this.tokenAddress =
      this.options.tokenAddress ?? (await deployTestUsdc(this.rpc, this.options.evmPrivateKey, 1_000_000_000_000n))
    this.server = createServer((request, response) => {
      void this.handle(request, response)
    })
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve))
    const address = this.server.address()
    if (address === null || typeof address === 'string') throw new Error('mock bridge did not bind')
    this.url = `http://127.0.0.1:${address.port}`
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined)
    }, 500)
    return this.url
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    if (!this.server) return
    await new Promise<void>((resolve, reject) => this.server!.close((error) => (error ? reject(error) : resolve())))
    this.server = undefined
  }

  tick(): Promise<void> {
    const run = this.tickChain.then(() => this.tickInner())
    this.tickChain = run.catch(() => undefined)
    return run
  }

  private async tickInner(): Promise<void> {
    for (const quote of this.quotes.values()) {
      try {
        await this.driveQuote(quote)
      } catch {
        // One quote's payout must not stop the rest of the poll.
      }
    }
  }

  private async driveQuote(quote: LiveQuote): Promise<void> {
    if (quote.status === 'completed' || quote.status === 'failed') return
    if (quote.payout_tx_hash) {
      const receipt = await waitForReceipt(this.rpc, quote.payout_tx_hash)
      if (!receipt) return
      quote.status = receipt.status === '0x1' ? 'completed' : 'failed'
      quote.payoutPending = false
      return
    }
    const deposit = await this.depositAt(quote.treasuryScript)
    const now = Date.now()
    if (deposit) {
      quote.amount = deposit.amount.toString()
      quote.deposit_tx_hash = deposit.txid
      if (quote.status === 'pending' || quote.status === 'expired') quote.status = 'deposited'
    }
    if (!deposit) {
      if (now > quote.expiry && quote.status === 'pending') quote.status = 'expired'
      return
    }
    if (deposit.assetId !== this.options.wrappedAssetId) {
      quote.status = 'failed'
      return
    }
    if (deposit.amount < quote.requiredDeposit || deposit.amount < BigInt(quote.min_amount)) {
      if (now > quote.expiry) quote.status = 'expired'
      return
    }
    if (now > quote.expiry) {
      quote.status = 'expired'
      return
    }
    if (this.failPayouts) {
      quote.status = 'failed'
      return
    }
    quote.status = 'processing'
    const fee = serviceFeeOf(deposit.amount, BigInt(quote.service_fee_bps))
    const payout = payoutOf(deposit.amount, BigInt(quote.service_fee_bps), BigInt(quote.network_fee_amount))
    quote.fee_amount = fee.toString()
    quote.payout_amount = payout.toString()
    if (payout <= 0n) {
      quote.status = 'failed'
      return
    }
    const hash = await broadcastErc20(this.rpc, this.options.evmPrivateKey, this.tokenAddress, quote.receiver, payout)
    quote.payout_tx_hash = hash
    quote.payoutPending = true
    const receipt = await waitForReceipt(this.rpc, hash)
    if (!receipt) return
    quote.status = receipt.status === '0x1' ? 'completed' : 'failed'
    quote.payoutPending = false
  }

  private async depositAt(script: string): Promise<{ txid: string; assetId: string; amount: bigint } | null> {
    const { vtxos } = await this.options.ctx.wallet.indexerProvider.getVtxos({ scripts: [script] })
    const live = (vtxos ?? []).filter((vtxo) => !isVtxoSpent(vtxo) && vtxo.isSwept !== true)
    let amount = 0n
    let txid = ''
    let other: { txid: string; assetId: string; amount: bigint } | null = null
    for (const vtxo of live) {
      const assets = ((vtxo as { assets?: { assetId: string; amount: bigint }[] }).assets ?? []).map((entry) => ({
        assetId: entry.assetId,
        amount: BigInt(entry.amount),
      }))
      const held = assets.find((entry) => entry.assetId === this.options.wrappedAssetId)
      if (held && held.amount > 0n) {
        amount += held.amount
        if (!txid) txid = vtxo.txid
        continue
      }
      if (!other && assets[0]) other = { txid: vtxo.txid, assetId: assets[0].assetId, amount: assets[0].amount }
    }
    if (amount > 0n) return { txid, assetId: this.options.wrappedAssetId, amount }
    return other
  }

  private snapshot(quote: LiveQuote): BridgeQuote {
    const { requiredDeposit: _required, treasuryScript: _script, payoutPending: _pending, ...rest } = quote
    return rest
  }

  private sign(quote: LiveQuote): void {
    quote.identity_pubkey = this.identityPubkey
    quote.signature = signBinding(quote, this.options.identitySecret)
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (request.method === 'GET' && url.pathname === '/health') return send(response, 200, { ok: true })
      if (request.method === 'GET' && url.pathname === '/identity') {
        return send(response, 200, {
          bridge_id: 'mock-typhoon',
          identity_pubkey: this.identityPubkey,
          evm_address: this.evmAddress,
        })
      }
      if (request.method === 'POST' && url.pathname === '/unwrap') {
        const body = (await readBody(request)) as {
          chain?: string
          ticker?: string
          receiver?: string
          amount?: string
          net_out?: string
        }
        if (!body.chain || !body.ticker || !body.receiver) {
          return send(response, 400, errorBody(400, 'chain, ticker and receiver are required'))
        }
        if (body.chain !== this.options.chain || body.ticker !== this.options.wrappedTicker) {
          return send(response, 400, errorBody(400, `Unsupported unwrap: ${body.chain}/${body.ticker}`))
        }
        if (!/^0x[0-9a-fA-F]{40}$/.test(body.receiver)) {
          return send(response, 400, errorBody(400, 'Invalid receiver address'))
        }
        const [minted] = await this.options.ctx.wallet.getNewAddresses({ forceNew: true })
        if (!minted) throw new Error('bridge wallet did not allocate a treasury address')
        let required = this.options.fees.minAmount
        if (body.net_out) {
          required = depositForNet(
            BigInt(body.net_out),
            this.options.fees.serviceFeeBps,
            this.options.fees.networkFee,
            this.options.fees.minAmount,
          )
        } else if (body.amount) {
          required = BigInt(body.amount)
          if (required < this.options.fees.minAmount) required = this.options.fees.minAmount
        }
        const quote: LiveQuote = {
          id: randomBytes(16).toString('hex'),
          type: 'unwrap',
          chain: body.chain,
          ticker: body.ticker,
          receiver: body.receiver,
          treasury: minted.address,
          status: 'pending',
          amount: null,
          fee_amount: null,
          service_fee_bps: Number(this.options.fees.serviceFeeBps),
          payout_amount: null,
          min_amount: required.toString(),
          network_fee_amount: this.options.fees.networkFee.toString(),
          deposit_tx_hash: null,
          payout_tx_hash: null,
          expiry: Date.now() + this.options.ttlMs,
          wrapped_asset_id: this.options.wrappedAssetId,
          refund_address: this.options.refundAddress ?? null,
          refunds_short_deposit: false,
          refunds_excess_deposit: false,
          identity_pubkey: this.identityPubkey,
          signature: '',
          requiredDeposit: required,
          treasuryScript: hex.encode(ArkAddress.decode(minted.address).pkScript),
        }
        this.sign(quote)
        this.quotes.set(quote.id, quote)
        return send(response, 200, this.snapshot(quote))
      }
      const quoteMatch = /^\/quote\/([^/]+)$/.exec(url.pathname)
      if (request.method === 'GET' && quoteMatch) {
        const quote = this.quotes.get(quoteMatch[1]!)
        if (!quote) return send(response, 404, errorBody(404, 'Quote not found'))
        if (Date.now() > quote.expiry && quote.status === 'pending') quote.status = 'expired'
        this.sign(quote)
        return send(response, 200, this.snapshot(quote))
      }
      send(response, 404, errorBody(404, 'not found'))
    } catch (error) {
      send(response, 500, errorBody(500, error instanceof Error ? error.message : String(error)))
    }
  }

  observePayout(txHash: string, recipient: string, amount: bigint) {
    return observeExternalReceipt(this.rpc, txHash, {
      token: this.tokenAddress,
      from: this.evmAddress,
      recipient,
      amount,
      minConfirmations: 1,
    })
  }
}
