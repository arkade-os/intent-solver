/**
 * Happy-path demonstration for the bridge settlement PoC.
 *
 * After the regtest stack, anvil, a funded solver wallet and a minted asset:
 *
 *   E2E_ENV_FILE=.env.regtest node scripts/bridge-settlement-demo.mjs
 */
import { createServer } from 'node:http'
import { join } from 'node:path'
import { hex } from '@scure/base'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { createPriceFeed } from '@arkade-os/solver-core/price/feed.js'
import { poll } from '@arkade-os/solver-core/util/poll.js'
import { offerInventoryFrom } from '@arkade-os/solver-arkade/arkade/offerInventory.js'
import { liveOfferOutpoints, largestOfferOutpoint } from '@arkade-os/solver-arkade/arkade/offerOutpoints.js'
import { offerExitDelay, offerScriptFrom } from '@arkade-os/solver-arkade/arkade/offerTerms.js'
import { quotedOfferSettleFor } from '@arkade-os/solver-arkade/arkade/quotedOfferSettle.js'
import { createArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { createHdWallet } from './wallet.js'
import { AssetRfqSwapService } from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import { AssetRfqSwapStore } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { addressFromPrivateKey } from '@arkade-os/solver-rails-evm/evm/transaction.js'
import { RestEmulatorProvider } from '@arkade-os/sdk'
import {
  BridgeRouteSolver,
  EquivalenceMap,
  MockTyphoonBridge,
  RouteStore,
  TyphoonBridgeAdapter,
  acceptAndFund,
  erc20Balance,
  evmRpc,
  nisHopOf,
  trackRoute,
} from './index.js'

const required = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

const dir = join(process.cwd(), '.data/bridge-poc')
const solver = await createArkadeContext({
  mnemonic: required('WALLET_MNEMONIC'),
  operatorUrl: required('ARKADE_OPERATOR_URL'),
  databasePath: process.env.WALLET_DB_PATH ?? '.data/ark-regtest.sqlite',
  isMainnet: false,
  arkadeHrp: 'tark',
  expectedArkdNetwork: 'regtest',
  esploraUrl: process.env.ESPLORA_URL ?? 'http://localhost:3000/api',
})
const emulatorUrl = required('EMULATOR_URL')
const emulator = await new RestEmulatorProvider(emulatorUrl).getInfo()
const held = ((await solver.wallet.getBalance()).availableAssets ?? []) as { assetId: string; amount: bigint }[]
const assetId = held.find((entry) => BigInt(entry.amount) > 0n)?.assetId
if (!assetId) throw new Error('solver wallet holds no asset; mint one first')

const feed = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ price: '100000000' }))
})
await new Promise<void>((resolve) => feed.listen(0, '127.0.0.1', resolve))
const feedPort = (feed.address() as { port: number }).port

const user = await createArkadeContext({
  mnemonic: generateMnemonic(wordlist),
  operatorUrl: required('ARKADE_OPERATOR_URL'),
  databasePath: join(dir, 'user.sqlite'),
  isMainnet: false,
  arkadeHrp: 'tark',
  expectedArkdNetwork: 'regtest',
  esploraUrl: process.env.ESPLORA_URL ?? 'http://localhost:3000/api',
})
const bridgeWallet = await createHdWallet({
  mnemonic: generateMnemonic(wordlist),
  operatorUrl: required('ARKADE_OPERATOR_URL'),
  databasePath: join(dir, 'bridge.sqlite'),
  isMainnet: false,
  esploraUrl: process.env.ESPLORA_URL ?? 'http://localhost:3000/api',
})
await solver.wallet.send({ address: await user.wallet.getAddress(), amount: 50_000 })
await poll(async () => (Number((await user.wallet.getBalance()).available ?? 0) >= 50_000 ? true : null), {
  attempts: 30,
  intervalMs: 2000,
  whenExhausted: 'user wallet not funded',
})

// Anvil account 0 and a repeated-byte identity secret. Local PoC only.
const mock = new MockTyphoonBridge({
  ctx: bridgeWallet,
  wrappedAssetId: assetId,
  wrappedTicker: 'USDC-CX',
  chain: 'base',
  evmRpcUrl: process.env.EVM_E2E_RPC_URL ?? 'http://localhost:8545',
  evmPrivateKey: hex.decode('5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'),
  fees: { serviceFeeBps: 30n, networkFee: 15n, minAmount: 100n },
  ttlMs: 180_000,
  identitySecret: hex.decode('11'.repeat(32)),
})
await mock.start()
const token = mock.tokenAddress
const recipient = `0x${hex.encode(addressFromPrivateKey(hex.decode('7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6')))}`
const identity = {
  bridgeId: 'mock-typhoon',
  url: mock.url,
  pubkey: mock.identityPubkey,
  evmAddress: mock.evmAddress,
}
const adapter = new TyphoonBridgeAdapter(
  identity,
  new EquivalenceMap([
    { bridgeId: 'mock-typhoon', arkadeAssetId: assetId, wrappedTicker: 'USDC-CX', chain: 'base', token, decimals: 6 },
  ]),
)
const solverPubkey = hex.encode(await solver.identity.xOnlyPublicKey())
const store = await AssetRfqSwapStore.open(join(dir, 'nis.sqlite'))
const service = new AssetRfqSwapService({
  store,
  markets: [
    {
      base: null,
      quote: assetId,
      symbol: 'USDCCX',
      baseDecimals: 8,
      quoteDecimals: 0,
      feeBps: 50,
      sellBase: { min: 1n, max: 10n ** 12n },
      buyBase: { min: 1n, max: 10n ** 12n },
      feedUrl: `http://127.0.0.1:${feedPort}/price`,
      pricePath: '/price',
      carrierSats: solver.dustSats,
    },
  ],
  solverPubkey,
  quoteValiditySeconds: 90,
  dustSats: solver.dustSats,
  deriveOffer: offerScriptFrom({
    serverPubkey: solver.wallet.arkServerPublicKey,
    emulatorPubkey: hex.decode(emulator.signerPubkey).slice(-32),
    hrp: 'tark',
    exitDelay: offerExitDelay(solver.advertisedExitDelay),
    taker: hex.decode(solverPubkey),
  }),
  depositAt: async (offerPkScript) => largestOfferOutpoint(await liveOfferOutpoints(solver, offerPkScript), null),
  balance: async () => offerInventoryFrom(await solver.wallet.getBalance()),
  fetchPrice: createPriceFeed(),
  settle: quotedOfferSettleFor({
    ctx: solver,
    emulatorUrl,
    derivation: {
      serverPubkey: solver.wallet.arkServerPublicKey,
      emulatorPubkey: hex.decode(emulator.signerPubkey).slice(-32),
      hrp: 'tark',
      exitDelay: offerExitDelay(solver.advertisedExitDelay),
      taker: hex.decode(solverPubkey),
    },
  }),
})
const composer = new BridgeRouteSolver({
  adapter,
  assetRfq: service,
  nisValiditySeconds: 90,
  fillMarginSeconds: 20,
})
const routes = new RouteStore(join(dir, 'routes.json'))
const makerPublicKey = hex.encode(await user.identity.xOnlyPublicKey())
const before = await erc20Balance(evmRpc(process.env.EVM_E2E_RPC_URL ?? 'http://localhost:8545'), token, recipient)
const quote = await composer.quote({
  amount: 1000n,
  amountSide: 'to',
  recipient,
  chain: 'base',
  token,
  makerPublicKey,
  publicTo: `eip155:8453/erc20:${token}`,
})
console.log('composed quote', JSON.stringify(quote, null, 2))
await acceptAndFund({
  wallet: user.wallet,
  store: routes,
  emulatorPubkey: emulator.signerPubkey,
  verify: {
    quote,
    identity,
    adapter,
    expectedRecipient: recipient,
    expectedAssetId: assetId,
    expectedTicker: 'USDC-CX',
    expectedToken: token,
    expectedChain: 'base',
    makerPublicKey,
    fillMarginSeconds: 20,
  },
})
const settled = await poll(
  async () => {
    await service.tickAll()
    await mock.tick()
    const record = await trackRoute(
      {
        store: routes,
        adapter,
        evmRpcUrl: process.env.EVM_E2E_RPC_URL ?? 'http://localhost:8545',
        token,
        bridgeEvmAddress: identity.evmAddress,
        minConfirmations: 1,
        nisFilled: async (rfqId) => {
          const row = await store.findByRfqId(rfqId)
          return { filled: row?.state === 'filled', fillTxid: row?.fillTxid ?? undefined }
        },
      },
      quote.route_id,
    )
    return record.state === 'settled' ? record : null
  },
  { attempts: 40, intervalMs: 2000, whenExhausted: 'route did not settle' },
)
const after = await erc20Balance(evmRpc(process.env.EVM_E2E_RPC_URL ?? 'http://localhost:8545'), token, recipient)
console.log('nis rfq', nisHopOf(quote).rfq_id)
console.log('settled', settled.payoutTxHash, 'net', after - before)
await mock.stop()
feed.close()
await store.close()
await user.close()
await bridgeWallet.close()
await solver.close()
