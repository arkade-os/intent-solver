import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { ArkAddress, asset, RestIndexerProvider, Transaction } from '@arkade-os/sdk'
import { TaxiClient } from '@arkade-taxi/client'
import { decodeOffer, offerVtxoScript, requestArkadeSwap } from '@arkade-os/swap/protocol'
import { RFQ_ASSET_SWAP_DIRECTED, RFQ_ASSET_SWAP_DIRECTED_NONCE_V2 } from '@arkade-os/solver-core/core/rfqContract.js'
import { receiverPaidTransport } from './support/receiverPaidTransport.js'
import { nostrRfqTransport } from '@arkade-os/swap/nostr'
import { attesting } from '@arkade-os/swap/advanced'
import { base64, hex } from '@scure/base'
import { createArkadeContext, type ArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { envToDocument } from '@arkade-os/solver-app/config/fromEnv.js'
import { legacyEnvNames } from '@arkade-os/solver-app/config/load.js'
import { AdminStore } from '@arkade-os/solver-app/admin/db.js'
import { runFloatLifecycle } from '@arkade-os/solver-app/ops/float.js'
import type { Services } from '@arkade-os/solver-app/ops/services.js'
import { createCorridorReaderSet } from '@arkade-os/solver-core/core/corridor.js'
import { DEFAULT_SERVING } from '@arkade-os/solver-core/core/assetMarketConfig.js'
import { betterSqliteDriver } from '@arkade-os/solver-db/driver.js'
import { NETWORKS } from '@arkade-os/solver-core/core/networks.js'
import { GiveUp, messageOf, poll } from '@arkade-os/solver-core/util/poll.js'
import { openArkadeBefore, SETUP_TIMEOUT_MS, SWAP_TIMEOUT_MS, type E2eArkade } from './support/stack.js'

let taxiUrl = 'http://localhost:8080'
let relayUrl = 'ws://localhost:7777'
let solverAdminPort = '8788'
let arkade: E2eArkade
let solver: ArkadeContext
let buyer: ArkadeContext
let taxi: TaxiClient
let assetId: string
let daemon: ChildProcess
let feed: Server
let workdir: string
let daemonLog = ''
let solverPublicKey = ''
let buyerBefore: { sats: number; assets: bigint }
let solverBefore: { sats: number; assets: bigint }
let taxiBefore: { sats: bigint; assets: string[] }
let originalTaxiRules: Record<string, unknown>[] | undefined
let originalTaxiQuoteTtl: number | undefined

/** Must exceed `ASSET_CARRIER_FUNDING_WINDOW_SECONDS` + 60 plus latency; a policy saved at the old 60 leaves no window. */
const TAXI_QUOTE_TTL_SECONDS = 180
let forwardedTaxiUrl = ''
const fillBodies: string[] = []
let acceptedFills = 0
let droppedFillReplies = 0

type TaxiFareWire = {
  id: string
  currency: 'sats' | 'sameAsset' | 'token'
  assetId?: { txid: string; groupIndex: number }
  pricing: Record<string, unknown>
}

type TaxiRuleWire = {
  assetId: null | '*' | { txid: string; groupIndex: number }
  enabled: boolean
  claim: 'recycle' | 'purchase' | 'either'
  maxTopupSats: string | null
  fares: TaxiFareWire[]
  unclaimedMode?: string
}

const adminUrl = () => process.env.TAXI_ADMIN_URL || 'http://localhost:8081'

const patchTaxiRules = async (rules: Record<string, unknown>[], quoteTtlSeconds?: number): Promise<void> => {
  const response = await fetch(`${adminUrl()}/admin/api/policy`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-taxi-operator': 'intent-solver-e2e' },
    body: JSON.stringify({ assetRules: rules, ...(quoteTtlSeconds === undefined ? {} : { quoteTtlSeconds }) }),
    signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok) throw new Error(`Taxi policy update returned HTTP ${response.status}: ${await response.text()}`)
}

const policyRulesForPatch = (rules: TaxiRuleWire[]): Record<string, unknown>[] =>
  rules.map((rule) => ({
    assetId: rule.assetId,
    enabled: rule.enabled,
    claim: rule.claim,
    maxTopupSats: rule.maxTopupSats,
    fares: rule.fares.map(({ id, currency, assetId: fareAssetId, pricing }) => ({
      id,
      currency: { kind: currency, ...(currency === 'token' ? { assetId: fareAssetId } : {}) },
      pricing,
    })),
  }))

const ensureTaxiAssetTerms = async (id: string, deadline: AbortSignal): Promise<void> => {
  const response = await fetch(`${adminUrl()}/admin/api/policy`, { signal: deadline })
  if (!response.ok) throw new Error(`Taxi policy read returned HTTP ${response.status}`)
  const policy = (await response.json()) as { assetRules: TaxiRuleWire[]; quoteTtlSeconds?: number }
  originalTaxiRules = policyRulesForPatch(policy.assetRules)
  originalTaxiQuoteTtl = policy.quoteTtlSeconds
  const wire = assetWire(id)
  const assetRuleId = { txid: hex.encode(wire.txid), groupIndex: wire.groupIndex }
  const preserved = policy.assetRules.filter(
    (rule) =>
      typeof rule.assetId !== 'object' ||
      rule.assetId === null ||
      rule.assetId.txid !== assetRuleId.txid ||
      rule.assetId.groupIndex !== assetRuleId.groupIndex,
  )
  deadline.throwIfAborted()
  await patchTaxiRules(
    [
      ...policyRulesForPatch(preserved),
      {
        assetId: assetRuleId,
        enabled: true,
        claim: 'recycle',
        maxTopupSats: null,
        fares: [{ id: 'sats', currency: { kind: 'sats' }, pricing: { kind: 'flat', units: '0' } }],
      },
    ],
    TAXI_QUOTE_TTL_SECONDS,
  )
}

const assetWire = (id: string) => {
  const parsed = asset.AssetId.fromString(id)
  return { txid: Uint8Array.from(parsed.txid).reverse(), groupIndex: parsed.groupIndex }
}

const feedServer = async (): Promise<string> => {
  feed = createServer(async (request, response) => {
    if (!request.url?.startsWith('/v1/')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ price: '100000000' }))
      return
    }
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks).toString()
      const fill = request.method === 'POST' && request.url === '/v1/fills'
      if (fill) fillBodies.push(body)
      const upstream = await fetch(`${taxiUrl}${request.url}`, {
        method: request.method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body } : {}),
      })
      const upstreamBody = await upstream.text()
      if (fill && upstream.ok) {
        acceptedFills++
        droppedFillReplies++
        response.destroy()
        return
      }
      response.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
      })
      response.end(upstreamBody)
    } catch {
      response.writeHead(502)
      response.end('Taxi forwarding failed')
    }
  })
  await new Promise<void>((resolve) => feed.listen(0, '127.0.0.1', resolve))
  const address = feed.address()
  if (!address || typeof address === 'string') throw new Error('price feed did not start')
  forwardedTaxiUrl = `http://127.0.0.1:${address.port}`
  return `${forwardedTaxiUrl}/price`
}

const assetUnits = async (wallet: ArkadeContext['wallet']): Promise<bigint> => {
  const balance = await wallet.getBalance()
  return (balance.availableAssets ?? [])
    .filter((entry) => entry.assetId === assetId)
    .reduce((total, entry) => total + BigInt(entry.amount), 0n)
}

const readRfqState = async (rfqId: string): Promise<unknown> => {
  const db = betterSqliteDriver(join(workdir, 'solver-swaps.sqlite'))
  try {
    return await db.get(
      `SELECT id, state, failure_reason, valid_until, deposit_txid, deposit_vout, fill_txid, fill_phase,
              json_extract(carrier_attempt, '$.phase') AS carrier_attempt_phase
         FROM asset_rfq_swap WHERE rfq_id = ?`,
      [rfqId],
    )
  } finally {
    await db.close()
  }
}

const boundGraph = async (rfqId: string): Promise<{ ark_tx: string; checkpoints: string[] }> => {
  const db = betterSqliteDriver(join(workdir, 'solver-swaps.sqlite'))
  try {
    const row = await db.get<{ carrier_attempt: string }>(
      'SELECT carrier_attempt FROM asset_rfq_swap WHERE rfq_id = ?',
      [rfqId],
    )
    return JSON.parse(row!.carrier_attempt).binding.graph
  } finally {
    await db.close()
  }
}

/** Who signed the deposit (input 0) of the graph the solver bound and posted, on the Ark tx and its checkpoint. */
const depositSigners = async (rfqId: string): Promise<{ ark: string[]; checkpoint: string[] }> => {
  const graph = await boundGraph(rfqId)
  const keys = (psbt: string, index: number) =>
    (Transaction.fromPSBT(base64.decode(psbt)).getInput(index).tapScriptSig ?? []).map(([data]) =>
      hex.encode(data.pubKey),
    )
  return { ark: keys(graph.ark_tx, 0), checkpoint: keys(graph.checkpoints[0]!, 0) }
}

const readCarrierEvidence = async (rfqId: string): Promise<unknown> => {
  const db = betterSqliteDriver(join(workdir, 'solver-swaps.sqlite'))
  try {
    const row = await db.get<{ carrier_attempt: string; deposit_txid: string; deposit_vout: number }>(
      'SELECT carrier_attempt, deposit_txid, deposit_vout FROM asset_rfq_swap WHERE rfq_id = ?',
      [rfqId],
    )
    if (!row?.carrier_attempt) return null
    const graph = JSON.parse(row.carrier_attempt).binding?.graph as
      { ark_tx: string; checkpoints: string[] } | undefined
    if (!graph) return null
    const summarize = (psbt: string) => {
      const tx = Transaction.fromPSBT(base64.decode(psbt))
      return {
        id: tx.id,
        inputs: Array.from({ length: tx.inputsLength }, (_, index) => {
          const input = tx.getInput(index)
          return {
            script: input.witnessUtxo?.script && hex.encode(input.witnessUtxo.script),
            value: input.witnessUtxo?.amount.toString(),
          }
        }),
      }
    }
    const expected = [graph.ark_tx, ...graph.checkpoints].map(summarize)
    const indexer = arkade.ctx.wallet.indexerProvider
    const { vtxos } = await indexer.getVtxos({ outpoints: [{ txid: row.deposit_txid, vout: row.deposit_vout }] })
    const { txs } = await indexer.getVirtualTxs(expected.map(({ id }) => id))
    return {
      expected,
      observed: txs.map(summarize),
      deposit: vtxos.map(({ txid, vout, spentBy, arkTxId, settledBy }) => ({
        txid,
        vout,
        spentBy,
        arkTxId,
        settledBy,
      })),
    }
  } finally {
    await db.close()
  }
}

const spendableSatInventory = async (wallet: ArkadeContext['wallet']) => {
  const coins = await wallet.getSpendableVtxos({ withRecoverable: false, genericallySpendableOnly: true })
  return {
    total: coins.reduce((sum, coin) => sum + BigInt(coin.value), 0n),
    withoutAssets: coins.filter((coin) => !coin.assets?.length).reduce((sum, coin) => sum + BigInt(coin.value), 0n),
    carryingAssets: coins.filter((coin) => coin.assets?.length).reduce((sum, coin) => sum + BigInt(coin.value), 0n),
  }
}

const taxiInventory = async (): Promise<{ sats: bigint; assets: string[] }> => {
  const adminUrl = process.env.TAXI_ADMIN_URL || 'http://localhost:8081'
  const response = await fetch(`${adminUrl}/admin/api/funding`)
  if (!response.ok) throw new Error(`Taxi funding API returned HTTP ${response.status}`)
  const funding = (await response.json()) as { arkAddress: string }
  const script = hex.encode(ArkAddress.decode(funding.arkAddress).pkScript)
  const { vtxos } = await new RestIndexerProvider(process.env.ARKADE_OPERATOR_URL).getVtxos({
    scripts: [script],
    spendableOnly: true,
  })
  const assets = new Map<string, bigint>()
  for (const coin of vtxos) {
    for (const entry of coin.assets ?? []) {
      assets.set(entry.assetId, (assets.get(entry.assetId) ?? 0n) + BigInt(entry.amount))
    }
  }
  return {
    sats: vtxos.reduce((total, coin) => total + BigInt(coin.value), 0n),
    assets: [...assets].map(([id, amount]) => `${id}:${amount}`).sort(),
  }
}

const party = async (mnemonic = generateMnemonic(wordlist, 128)): Promise<ArkadeContext> => {
  const profile = NETWORKS.regtest!
  return createArkadeContext({
    mnemonic,
    operatorUrl: process.env.ARKADE_OPERATOR_URL!,
    esploraUrl: process.env.ARKADE_ESPLORA_URL ?? process.env.ESPLORA_URL,
    databasePath: join(workdir, `wallet-${Math.random().toString(16).slice(2)}.sqlite`),
    isMainnet: false,
    arkadeHrp: profile.arkadeHrp,
    expectedArkdNetwork: profile.arkdNetwork,
  })
}

const waitForDaemon = async (): Promise<void> => {
  try {
    await poll(
      async () => {
        const stopped = daemon.exitCode ?? daemon.signalCode
        if (stopped !== null) throw new GiveUp(`solver exited ${stopped}`)
        const health = await fetch(`http://127.0.0.1:${solverAdminPort}/api/healthz`).then(
          async (response) => (await response.json()) as { ok?: boolean },
          () => null,
        )
        return health?.ok && daemonLog.includes('relay ingress open') ? true : null
      },
      { attempts: 60, intervalMs: 500, whenExhausted: 'solver did not become ready' },
    )
  } catch (error) {
    throw new Error(`${messageOf(error)}: ${daemonLog}`, { cause: error })
  }
}

beforeAll(async () => {
  // vitest abandons a timed-out hook without stopping it: setup gives up first, leaving the PATCH its own 5s.
  const deadline = AbortSignal.timeout(SETUP_TIMEOUT_MS - 10_000)
  arkade = await openArkadeBefore(deadline)
  taxiUrl = process.env.TAXI_URL || taxiUrl
  relayUrl = process.env.E2E_NOSTR_RELAY_URL ?? relayUrl
  solverAdminPort = process.env.SOLVER_E2E_ADMIN_PORT ?? solverAdminPort
  const held = (await arkade.ctx.wallet.getBalance()).availableAssets?.find((entry) => BigInt(entry.amount) > 0n)
  if (!held) throw new Error('asset RFQ Taxi E2E requires the asset group to mint ARFQ first')
  assetId = held.assetId
  taxi = new TaxiClient({ baseUrl: taxiUrl })
  await ensureTaxiAssetTerms(assetId, deadline)
  workdir = mkdtempSync(join(tmpdir(), 'solver-taxi-rfq-'))
  const solverMnemonic = generateMnemonic(wordlist, 128)
  solver = await party(solverMnemonic)
  buyer = await party()
  solverPublicKey = hex.encode(await solver.identity.xOnlyPublicKey())
  const solverAddress = await solver.wallet.getAddress()
  const buyerAddress = await buyer.wallet.getAddress()
  const swapDbPath = join(workdir, 'solver-swaps.sqlite')
  const admin = await AdminStore.open(betterSqliteDriver(swapDbPath))
  try {
    await admin.putMarket({
      ...DEFAULT_SERVING,
      symbol: 'ARFQ',
      base: null,
      quote: assetId,
      baseDecimals: 8,
      quoteDecimals: 0,
      feedUrl: await feedServer(),
      pricePath: '/price',
      toleranceBps: 0,
      feeBps: 0,
      sellBase: { min: 1n, max: 1_000_000_000n },
      buyBase: { min: 1n, max: 1_000_000_000n },
      enabled: true,
    })
  } finally {
    await admin.close()
  }
  const solverFunding = await arkade.ctx.wallet.send({
    address: solverAddress,
    amount: 40_000,
    assets: [{ assetId, amount: 500_000n }],
  })
  const buyerFunding = await arkade.ctx.wallet.send({ address: buyerAddress, amount: 100_000 })
  await poll(
    async () => {
      const coins = await solver.wallet.getSpendableVtxos({ withRecoverable: false, genericallySpendableOnly: true })
      return coins.some(
        (coin) =>
          coin.txid === solverFunding &&
          coin.value >= 40_000 &&
          coin.assets?.some((entry) => entry.assetId === assetId && entry.amount === 500_000n),
      )
        ? true
        : null
    },
    { attempts: 30, intervalMs: 1_000, whenExhausted: 'solver did not receive its real sats-and-asset inventory' },
  )
  await poll(
    async () =>
      (await buyer.wallet.getSpendableVtxos({ withRecoverable: false, genericallySpendableOnly: true })).some(
        (coin) => coin.txid === buyerFunding && coin.value >= 100_000,
      )
        ? true
        : null,
    { attempts: 30, intervalMs: 1_000, whenExhausted: 'receiver did not receive its sats float' },
  )
  buyerBefore = { sats: (await buyer.wallet.getBalance()).available, assets: await assetUnits(buyer.wallet) }
  solverBefore = { sats: (await solver.wallet.getBalance()).available, assets: await assetUnits(solver.wallet) }
  taxiBefore = await taxiInventory()
  const coins = await solver.wallet.getSpendableVtxos({ withRecoverable: false, genericallySpendableOnly: true })
  expect(coins.length).toBeGreaterThan(0)
  const release = solver.reservations.reserve(coins)
  try {
    const report = await runFloatLifecycle({
      arkade: solver,
      config: { limits: arkade.limits, maxExposedSats: arkade.limits.maxSats * 3 },
      readers: createCorridorReaderSet([]),
    } as unknown as Services)
    expect(report.migrated).toBe(0)
    expect(report.renewed).toBeNull()
    expect(report.failures).toEqual([])
    expect(solver.reservations.reserved()).toEqual(new Set(coins.map(({ txid, vout }) => `${txid}:${vout}`)))
    expect((await solver.wallet.getBalance()).available).toBe(solverBefore.sats)
    expect(await assetUnits(solver.wallet)).toBe(solverBefore.assets)
  } finally {
    release()
  }
  expect(solver.reservations.reserved().size).toBe(0)
  expect(taxiBefore.sats).toBeGreaterThan(0n)
  const relayCheck = await fetch(relayUrl.replace(/^ws/, 'http'), {
    headers: { accept: 'application/nostr+json' },
    signal: AbortSignal.timeout(5_000),
  })
  if (!relayCheck.ok) throw new Error(`regtest Nostr relay unavailable: HTTP ${relayCheck.status}`)

  const env = {
    ...process.env,
    SWAP_NETWORK: 'regtest',
    LN_BACKEND: 'fake',
    WALLET_MNEMONIC: solverMnemonic,
    ARKADE_OPERATOR_URL: process.env.ARKADE_OPERATOR_URL!,
    EMULATOR_URL: process.env.EMULATOR_URL!,
    ESPLORA_URL: process.env.ESPLORA_URL ?? 'http://localhost:3000/api',
    ARKADE_ESPLORA_URL: process.env.ARKADE_ESPLORA_URL ?? process.env.ESPLORA_URL ?? 'http://localhost:3000/api',
    SWAP_DB_PATH: swapDbPath,
    WALLET_DB_PATH: join(workdir, 'solver-wallet.sqlite'),
    RELAY_URL: relayUrl,
    RELAY_PROTOCOL: 'nostr',
    TAXI_URL: taxiUrl,
    TAXI_RECEIVER_ALLOW_PRIVATE: '1',
    ASSET_MARKETS: `ARFQ:${assetId}`,
    OPEN_RFQ_MAX_BIDS_PER_MIN: '0',
    NOSTR_AD_PUBLISH: 'off',
    POOL_AUTO_MINT: 'false',
    ADMIN_PORT: solverAdminPort,
    ADMIN_HOST: '127.0.0.1',
  }
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    SOLVER_CONFIG: undefined,
    SOLVER_CONFIG_JSON: JSON.stringify(envToDocument(env, [])),
  }
  for (const name of legacyEnvNames(childEnv)) delete childEnv[name]
  const cli = join(process.cwd(), 'packages/solver-app/dist/cli.js')
  deadline.throwIfAborted()
  daemon = spawn(process.execPath, ['--enable-source-maps', '--experimental-eventsource', cli, 'relay'], {
    cwd: process.cwd(),
    env: childEnv,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const append = (chunk: Buffer) => {
    daemonLog = `${daemonLog}${chunk.toString()}`.slice(-12_000)
  }
  daemon.stdout!.on('data', append)
  daemon.stderr!.on('data', append)
  await waitForDaemon()
  await taxi.info()
}, SETUP_TIMEOUT_MS)

const stopDaemon = async (): Promise<void> => {
  if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return
  const exited = (ms: number) =>
    once(daemon, 'exit', { signal: AbortSignal.timeout(ms) }).then(
      () => true,
      () => false,
    )
  daemon.kill('SIGTERM')
  if (await exited(10_000)) return
  daemon.kill('SIGKILL')
  if (!(await exited(5_000))) throw new Error(`solver ${daemon.pid} did not exit after SIGKILL`)
}

afterAll(async () => {
  const failures: unknown[] = []
  const attempt = async (step: () => unknown): Promise<boolean> => {
    try {
      await step()
      return true
    } catch (error) {
      failures.push(error)
      return false
    }
  }
  const rules = originalTaxiRules
  if (rules) await attempt(() => patchTaxiRules(rules, originalTaxiQuoteTtl))
  const daemonStopped = await attempt(stopDaemon)
  const partiesClosed = await Promise.all([buyer, solver].map((party) => attempt(() => party?.close())))
  await attempt(() => arkade?.close())
  if (feed) await attempt(() => new Promise<void>((resolve) => feed.close(() => resolve())))
  if (workdir) {
    const target = resolve(workdir)
    // The daemon and both parties keep SQLite files in workdir, so one that did not close keeps it.
    if (!daemonStopped || !partiesClosed.every(Boolean)) {
      console.error(`keeping E2E temp path, a database in it may still be open: ${target}`)
    } else if (dirname(target) === resolve(tmpdir()) && basename(target).startsWith('solver-taxi-rfq-')) {
      await attempt(() => rmSync(target, { recursive: true, force: true }))
    } else {
      console.error(`refusing to remove unexpected E2E temp path: ${target}`)
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'asset RFQ Taxi E2E teardown failed')
}, SETUP_TIMEOUT_MS)

describe('running solver to Taxi on regtest', () => {
  it(
    'answers a wallet RFQ, reconciles a Taxi fill after its reply is lost, and the receiver recycles the asset claim',
    async () => {
      const info = await taxi.info()
      const advertised = await (await fetch(`${taxiUrl}/v1/info`, { signal: AbortSignal.timeout(5_000) })).json()
      expect(advertised).toMatchObject({ protocolVersion: 2 })
      expect(advertised).not.toHaveProperty('emulatorKey')
      expect(advertised).not.toHaveProperty('emulatorUrl')
      const buyerAddress = await buyer.wallet.getAddress()
      const makerPublicKey = await buyer.identity.xOnlyPublicKey()
      const now = Math.floor(Date.now() / 1000)
      const { verified } = await taxi.requestVerifiedReceiveQuote({
        receiverAddress: buyerAddress,
        senderKey: makerPublicKey,
        assetId: assetWire(assetId),
        payer: 'receiver',
        trustedServerKey: arkade.ctx.wallet.arkServerPublicKey,
        dust: arkade.ctx.dustSats,
        vtxoMinAmount: arkade.ctx.vtxoMinSats,
        hrp: arkade.profile.arkadeHrp,
        expect: {
          maxServiceFareSats: 0n,
          minRecoveryLocktime: { kind: 'time', value: 1n },
          minInputExpiryFloor: { kind: 'time', value: BigInt(now + 1) },
        },
      })
      expect(verified.descriptor.loanSats).toBe(arkade.ctx.dustSats)
      expect(verified.descriptor.serviceFareSats).toBe(0n)
      const rfqId = randomBytes(32).toString('hex')
      const transport = nostrRfqTransport({ relays: [relayUrl], solverPubkey: solverPublicKey })
      let carrier: ReturnType<typeof receiverPaidTransport>
      let swap: Awaited<ReturnType<typeof requestArkadeSwap>>
      try {
        carrier = receiverPaidTransport(
          transport,
          verified.descriptor,
          { url: forwardedTaxiUrl, operatorKey: info.operatorKey },
          asset.AssetId.fromString(assetId),
          process.env.ARKADE_OPERATOR_URL!,
        )
        // The wrapper builds a new transport, so the responder the directed taker check needs is attested here.
        swap = await requestArkadeSwap(buyer.wallet, attesting(carrier.transport, solverPublicKey), {
          rfqId,
          amount: 10_000,
          wantAsset: asset.AssetId.fromString(assetId),
          receiveAddress: verified.descriptor.receiveAddress,
        })
      } finally {
        await transport.close()
      }
      expect(carrier.assertQuote(swap.quote).mode).toBe('recycle_receiver')
      expect(swap.quote.contract_version).toBe(RFQ_ASSET_SWAP_DIRECTED_NONCE_V2)
      const { swapPkScript: recordedScript, ...freshTerms } = decodeOffer(hex.decode(swap.offerHex))
      // The v2 nonce variant, taker included, and not the plain directed covenant the same terms compile to.
      expect(freshTerms.taker).toEqual(hex.decode(solverPublicKey))
      const compiled = offerVtxoScript(
        freshTerms,
        arkade.ctx.wallet.arkServerPublicKey,
        RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
      )
      const baseline = offerVtxoScript(
        { ...freshTerms, nonce: undefined },
        arkade.ctx.wallet.arkServerPublicKey,
        RFQ_ASSET_SWAP_DIRECTED,
      )
      const compiledPkScript = hex.encode(compiled.pkScript)
      expect(compiledPkScript).toBe(hex.encode(recordedScript))
      expect(compiledPkScript).toBe(hex.encode(swap.swapPkScript))
      expect(compiled.address(arkade.profile.arkadeHrp, arkade.ctx.wallet.arkServerPublicKey).encode()).toBe(
        swap.address,
      )
      expect(compiledPkScript).not.toBe(hex.encode(baseline.pkScript))
      const validUntil = Math.min(swap.quote.valid_until, verified.descriptor.expiresAt)
      const inputExpiryFloor = {
        kind: verified.quote.inputExpiryFloor.kind,
        value: BigInt(verified.quote.inputExpiryFloor.value),
      }
      expect(Math.floor(Date.now() / 1_000)).toBeLessThan(validUntil)
      const fundingTxid = await buyer.wallet.send({
        recipients: [{ address: swap.address, amount: Number(swap.fundAmount), extensions: [swap.extension] }],
        validUntil,
        inputExpiryFloor,
      })
      expect(fundingTxid).toMatch(/^[0-9a-f]{64}$/)

      const claim = await poll(
        async () => {
          const snapshot = await taxi.listClaims({ receiverAddresses: [buyerAddress] })
          return snapshot.claims.find((entry) => entry.claimable && entry.claim) ?? null
        },
        { attempts: 120, intervalMs: 1_000, whenExhausted: 'no real Taxi claim appeared' },
      ).catch(async (error: unknown) => {
        let rfqState: unknown
        try {
          rfqState = await readRfqState(rfqId)
        } catch (diagnosticError) {
          rfqState = {
            diagnosticError: diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError),
          }
        }
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}; rfq: ${JSON.stringify({ rfqId, fundingTxid, state: rfqState ?? null, fillAttempts: fillBodies.length, acceptedFills, droppedFillReplies })}; solver: ${daemonLog}`,
          { cause: error },
        )
      })
      const status = await taxi.status(claim.transferId)
      const transfer = await taxi.verifyIncomingClaim(
        claim,
        {
          receiverAddress: buyerAddress,
          assetId: assetWire(assetId),
          assetUnits: BigInt(swap.quote.to_amount),
          recoveryRecipient: 'receiver',
          claimMode: 'recycle',
        },
        {
          serverKey: arkade.ctx.wallet.arkServerPublicKey,
          operatorKey: hex.decode(info.operatorKey),
          vtxoMinAmount: arkade.ctx.vtxoMinSats,
          hrp: arkade.profile.arkadeHrp,
        },
        {
          arkdUrl: process.env.ARKADE_OPERATOR_URL!,
          network: 'regtest',
          serverUnrollScript: hex.encode(buyer.wallet.serverUnrollScript.script),
        },
      )
      const floor = BigInt(verified.quote.inputExpiryFloor.value)
      const input = (await buyer.wallet.getSpendableVtxos({ withRecoverable: false, genericallySpendableOnly: true }))
        .filter(
          (coin) =>
            !coin.assets?.length &&
            coin.value >= Number(arkade.ctx.dustSats) &&
            coin.expiresAt !== undefined &&
            BigInt(Math.floor(coin.expiresAt.getTime() / 1000)) >= floor,
        )
        .sort((a, b) => b.value - a.value)[0]
      if (!input?.expiresAt) throw new Error('receiver has no time-expiring sats coin to repay Taxi')
      const claimedTxid = await taxi.recycle(
        transfer,
        {
          input: {
            txid: input.txid,
            vout: input.vout,
            value: BigInt(input.value),
            tapTree: input.tapTree,
            tapLeafScript: input.forfeitTapLeafScript,
          },
          expiry: { kind: 'time', value: BigInt(Math.floor(input.expiresAt.getTime() / 1000)) },
          identity: buyer.identity,
        },
        ArkAddress.decode(buyerAddress).pkScript,
      )
      expect(claimedTxid).toMatch(/^[0-9a-f]{64}$/)
      let lastLedger: Record<string, unknown> = { state: 'not-observed' }
      let settledBalances: Record<string, unknown>
      const observeLedger = async () => {
        const balance = await buyer.wallet.getBalance()
        const buyerAssets = await assetUnits(buyer.wallet)
        const buyerSatInventory = await spendableSatInventory(buyer.wallet)
        const solverBalance = await solver.wallet.getBalance()
        const solverAssets = await assetUnits(solver.wallet)
        const currentTaxi = await taxiInventory()
        const checks = {
          buyerAssets: buyerAssets === BigInt(swap.quote.to_amount),
          solverAssets: solverAssets === solverBefore.assets - BigInt(swap.quote.to_amount),
          buyerSpendableSats: buyerSatInventory.total === BigInt(buyerBefore.sats - Number(swap.fundAmount)),
          buyerDustReserveSats: buyerSatInventory.total - BigInt(balance.available) === arkade.ctx.dustSats,
          buyerAvailableSats: balance.available === Number(buyerSatInventory.total - arkade.ctx.dustSats),
          solverSats: solverBalance.available === solverBefore.sats + Number(swap.quote.from_amount),
          taxiSats: currentTaxi.sats === taxiBefore.sats,
          taxiAssets: currentTaxi.assets.join(',') === taxiBefore.assets.join(','),
        }
        return {
          checks,
          expected: {
            buyerAssets: String(swap.quote.to_amount),
            solverAssets: String(solverBefore.assets - BigInt(swap.quote.to_amount)),
            buyerSpendableSats: buyerBefore.sats - Number(swap.fundAmount),
            buyerDustReserveSats: String(arkade.ctx.dustSats),
            buyerAvailableSats: buyerBefore.sats - Number(swap.fundAmount) - Number(arkade.ctx.dustSats),
            solverSats: solverBefore.sats + Number(swap.quote.from_amount),
            taxi: { sats: String(taxiBefore.sats), assets: taxiBefore.assets },
          },
          observed: {
            buyerAssets: String(buyerAssets),
            solverAssets: String(solverAssets),
            buyerSpendableSats: String(buyerSatInventory.total),
            buyerBareSats: String(buyerSatInventory.withoutAssets),
            buyerAssetBearingSats: String(buyerSatInventory.carryingAssets),
            buyerDustReserveSats: String(buyerSatInventory.total - BigInt(balance.available)),
            buyerAvailableSats: balance.available,
            solverSats: solverBalance.available,
            taxi: { sats: String(currentTaxi.sats), assets: currentTaxi.assets },
          },
        }
      }
      try {
        settledBalances = await poll(
          async () => {
            lastLedger = await observeLedger()
            const checks = lastLedger.checks as Record<string, boolean>
            return Object.values(checks).every(Boolean) ? lastLedger : null
          },
          {
            attempts: 30,
            intervalMs: 1_000,
            whenExhausted: 'ledger did not settle in 30s',
          },
        )
      } catch (error) {
        lastLedger = await observeLedger().catch((cause) => ({ error: String(cause) }))
        const taxiState = await taxi.status(claim.transferId).catch((cause) => ({ error: String(cause) }))
        const finalClaims = await taxi
          .listClaims({ receiverAddresses: [buyerAddress] })
          .catch((cause) => ({ error: String(cause) }))
        const statusTransport = nostrRfqTransport({ relays: [relayUrl], solverPubkey: solverPublicKey })
        let rfqStatus: unknown
        try {
          rfqStatus = await statusTransport.status(rfqId)
        } catch (cause) {
          rfqStatus = { error: String(cause) }
        } finally {
          await statusTransport.close()
        }
        throw new Error(
          `${String(error)}; ledger=${JSON.stringify(lastLedger)}; taxiStatus=${JSON.stringify(taxiState)}; claims=${JSON.stringify(finalClaims)}; rfqStatus=${JSON.stringify(rfqStatus)}`,
        )
      }
      const finalTaxiStatus = await poll(
        async () => {
          const status = await taxi.status(claim.transferId)
          return status.state === 'recycled' && status.spentTxid === claimedTxid ? status : null
        },
        { attempts: 30, intervalMs: 1_000, whenExhausted: 'Taxi did not record the receiver recycle' },
      )
      expect(finalTaxiStatus).toMatchObject({ state: 'recycled', spentTxid: claimedTxid })
      const remainingClaims = (await taxi.listClaims({ receiverAddresses: [buyerAddress] })).claims
      expect(remainingClaims.some((entry) => entry.transferId === claim.transferId)).toBe(false)
      expect(settledBalances.checks).toEqual({
        buyerAssets: true,
        solverAssets: true,
        buyerSpendableSats: true,
        buyerDustReserveSats: true,
        buyerAvailableSats: true,
        solverSats: true,
        taxiSats: true,
        taxiAssets: true,
      })
      const statusTransport = nostrRfqTransport({ relays: [relayUrl], solverPubkey: solverPublicKey })
      let lastRfqStatus: unknown
      try {
        const status = await poll(
          async () => {
            const latest = await statusTransport.status(rfqId)
            lastRfqStatus = latest
            return latest?.state === 'settled' ? latest : null
          },
          { attempts: 30, intervalMs: 1_000, whenExhausted: 'solver did not publish the settled RFQ status' },
        )
        expect(status).toMatchObject({ type: 'rfq_status', state: 'settled' })
        // Reconciliation settles a carrier fill on the bound Ark tx, not on the receiver's later recycle.
        const bound = await boundGraph(rfqId)
        const boundArkTxid = Transaction.fromPSBT(base64.decode(bound.ark_tx)).id
        expect(status?.profile['fill_txid']).toBe(boundArkTxid)
        expect(new Set(fillBodies).size).toBe(1)
        expect(fillBodies.length).toBeLessThanOrEqual(2)
        expect(acceptedFills).toBe(fillBodies.length)
        expect(droppedFillReplies).toBe(fillBodies.length)
        for (const body of fillBodies) {
          const { arkTx, checkpoints } = JSON.parse(body) as { arkTx: string; checkpoints: string[] }
          expect({ arkTx, checkpoints }).toEqual({ arkTx: bound.ark_tx, checkpoints: bound.checkpoints })
        }
        // The Taxi gates the deposit but cannot sign as its taker: the posted graph carried this solver's signature.
        expect(await depositSigners(rfqId)).toEqual({ ark: [solverPublicKey], checkpoint: [solverPublicKey] })
        console.log(
          'COMPILED_RFQ_PROOF',
          JSON.stringify({
            rfqId,
            contractVersion: swap.quote.contract_version,
            swapPkScript: compiledPkScript,
            address: swap.address,
            fundingBounds: {
              validUntil,
              inputExpiryFloor: { ...inputExpiryFloor, value: String(inputExpiryFloor.value) },
            },
            fundingTxid,
            fillTxid: status?.profile['fill_txid'],
            claimTxid: claimedTxid,
          }),
        )
      } catch (error) {
        const state = await readRfqState(rfqId).catch((cause: unknown) => ({ error: String(cause) }))
        const evidence = await readCarrierEvidence(rfqId).catch((cause: unknown) => ({ error: String(cause) }))
        throw new Error(
          `${String(error)}; rfqState=${JSON.stringify(state)}; rfqStatus=${JSON.stringify(lastRfqStatus)}; evidence=${JSON.stringify(evidence)}; solver=${daemonLog}`,
          { cause: error },
        )
      } finally {
        await statusTransport.close()
      }
    },
    SWAP_TIMEOUT_MS,
  )
})
