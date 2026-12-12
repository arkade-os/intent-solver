import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { mineBlocks, regtestDir } from './support/chain.js'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { ArkAddress } from '@arkade-os/sdk'
import { readEvmReceiveQuote, readEvmSendQuote, evmReceiveRequest, evmSendRequest } from '@arkade-os/swap/advanced'
import { AdmissionControl } from '@arkade-os/solver-core/core/admission.js'
import { evmCorridorPolicies } from '@arkade-os/solver-core/core/evmCorridorConfig.js'
import {
  createArkadeContext,
  findLockups,
  refundWithoutReceiverSwapScript,
} from '@arkade-os/solver-arkade/arkade/wallet.js'
import { clientFundedLockupScript } from '@arkade-os/solver-arkade/arkade/quoteLockup.js'
import { arkadeOpsFromContext } from '@arkade-os/solver-corridors/send/arkadeOps.js'
import { receiveArkadeOpsFromContext } from '@arkade-os/solver-corridors/receive/arkadeOps.js'
import { EvmSendSwapStore } from '@arkade-os/solver-corridors-evm/db/evmSendSwaps.js'
import { EvmReceiveSwapStore } from '@arkade-os/solver-corridors-evm/db/evmReceiveSwaps.js'
import { EvmSendSwapService } from '@arkade-os/solver-corridors-evm/send/evmOrchestrator.js'
import { EvmReceiveSwapService } from '@arkade-os/solver-corridors-evm/receive/evmOrchestrator.js'
import { evmSendArkadeDeps } from '@arkade-os/solver-corridors-evm/send/evmArkadeDeps.js'
import { evmReceiveArkadeDeps } from '@arkade-os/solver-corridors-evm/receive/evmArkadeDeps.js'
import { evmSendCorridor, evmReceiveCorridor } from '@arkade-os/solver-corridors-evm/corridors/evmCorridors.js'
import { createCorridorSet, createCorridorReaderSet } from '@arkade-os/solver-core/core/corridor.js'
import { buildApp } from '@arkade-os/solver-transport/http/server.js'
import { createEvmHtlcBackend } from '@arkade-os/solver-rails-evm/evm/backend.js'
import {
  LOCK_PREPAY_MINERFEE_SIGNATURE,
  CLAIM_SIGNATURE,
  LOCK_SIGNATURE,
  REFUND_SIGNATURE,
  selectorFor,
} from '@arkade-os/solver-rails-evm/evm/erc20Swap.js'
import { createEvmBroadcaster, nonceSourceFor } from '@arkade-os/solver-rails-evm/evm/broadcast.js'
import { addressFromPrivateKey } from '@arkade-os/solver-rails-evm/evm/transaction.js'
import { assertEvmClaimTraceSupport } from '@arkade-os/solver-rails-evm/evm/claimTraceProbe.js'
import { openArkade, tempStoreDir, e2eNetwork } from './support/stack.js'
import { clientClaimLockup } from './support/clientClaim.js'
import {
  SOLVER_KEY,
  SWAP_ADDRESS,
  WETH,
  evmRpc,
  evmRpcUrl,
  pinAnvilClock,
  installContracts,
  balanceOf,
  setEth,
  fundWithWeth,
  abiCall,
  word,
  waitForReceipt,
} from './support/evmChain.js'

const random = () => crypto.getRandomValues(new Uint8Array(32))
const address = (bytes: Uint8Array) => '0x' + hex.encode(bytes)
const runtime = (name: string) => readFileSync(new URL('./fixtures/' + name + '.runtime.hex', import.meta.url), 'utf8')
const nativeSats = 4_000_000
const weiPerSat = 10n ** 18n / BigInt(nativeSats)
const pricing = {
  gasTokenSats: nativeSats,
  gasLimit: 150_000n,
  claimGasLimit: 65_000n,
  maxFeeCeilingPerGas: 2_000_000_000n,
}
const token = { symbol: 'WETH', address: address(WETH), decimals: 18 }
type Step = { title: string; detail: string; txid?: string; gasWei?: string }
type Scenario = {
  id: 'send' | 'refund' | 'receive' | 'offline'
  grossSats: number
  gasSats: number
  feeSats: number
  principalSats: number
  tokenWei: string
  topupWei: string
  unwrapWei: string
  solverGasWei: string
  clientGasWei: string
  steps: Step[]
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string) {
  const end = Date.now() + 45_000
  do {
    const value = await read()
    if (done(value)) return value
    await sleep(350)
  } while (Date.now() < end)
  throw new Error('Timed out waiting for ' + label)
}

async function localChain() {
  expect(e2eNetwork()).toBe('regtest')
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(evmRpcUrl()).hostname)
  const rpc = evmRpc()
  expect(await rpc('eth_chainId', [])).toBe('0x7a69')
  expect(await rpc('web3_clientVersion', [])).toMatch(/^anvil/i)
  await pinAnvilClock(rpc)
  // Give a fresh Anvil node the same base fee headroom as a warm run.
  await rpc('anvil_mine', ['0x20'])
  await installContracts(rpc, runtime('erc20swap'), runtime('weth9'))
  await setEth(rpc, addressFromPrivateKey(SOLVER_KEY), 10n ** 20n)
  await fundWithWeth(rpc, SOLVER_KEY, 10n ** 18n)
  return { rpc, evm: createEvmHtlcBackend({ contractAddress: SWAP_ADDRESS, rpc }) }
}

it('funds a direct zero-ETH claim once, settles both directions and refunds the full input on abandonment', async () => {
  const { rpc, evm } = await localChain()
  const solver = addressFromPrivateKey(SOLVER_KEY)
  const key = random()
  const customer = addressFromPrivateKey(key)
  const eth = async (account: Uint8Array) =>
    BigInt((await rpc('eth_getBalance', [address(account), 'latest'])) as string)
  expect(await eth(customer)).toBe(0n)

  const dir = tempStoreDir()
  const host = await openArkade()
  const client = await createArkadeContext({
    mnemonic: generateMnemonic(wordlist, 128),
    databasePath: join(dir, 'client.db'),
    operatorUrl: host.ctx.operatorUrl,
    expectedArkdNetwork: 'regtest',
    isMainnet: false,
    arkadeHrp: host.ctx.hrp,
    esploraUrl: process.env.ARKADE_ESPLORA_URL ?? process.env.ESPLORA_URL,
  })
  const sends = await EvmSendSwapStore.open(join(dir, 'send.db'))
  const receives = await EvmReceiveSwapStore.open(join(dir, 'receive.db'))
  try {
    const wallet = await client.wallet.getAddress()
    const pubkey = hex.encode(await client.identity.xOnlyPublicKey())
    const walletScript = ArkAddress.decode(wallet).pkScript
    const owned = async (txid: string, amount: number) =>
      until(
        () => findLockups(client, hex.encode(walletScript)),
        (coins) => coins.some((c) => c.txid === txid && c.value === amount),
        'client VTXO ' + txid,
      )
    const seed = await host.ctx.wallet.send({ address: wallet, amount: 400_000 })
    await owned(seed, 400_000)
    const sender = await arkadeOpsFromContext(host.ctx, host.emulator)
    const receiver = await receiveArkadeOpsFromContext(host.ctx, host.emulator)
    const cadence = { fastestSecondsPerBlock: 1, slowestSecondsPerBlock: 1 }
    const chain = {
      chainId: 31337,
      contractAddress: hex.encode(SWAP_ADDRESS),
      minConfirmations: 1,
      minAgeSeconds: 0,
      cadence,
      timelockCadence: cadence,
      quoteValiditySeconds: 90,
      orderMarginSeconds: 600,
    }
    const signer = (privateKey: Uint8Array, gasLimit: bigint, maxFeeCeilingPerGas: bigint) =>
      createEvmBroadcaster({
        rpc,
        privateKey,
        contractAddress: SWAP_ADDRESS,
        gasLimit,
        maxFeeCeilingPerGas,
        chainId: 31337,
        nonces: nonceSourceFor(rpc),
        headroomSeconds: 60,
        fastestSecondsPerBlock: 1,
      })
    const solverSign = signer(SOLVER_KEY, pricing.gasLimit, pricing.maxFeeCeilingPerGas)
    const claimSign = signer(key, pricing.claimGasLimit, pricing.maxFeeCeilingPerGas)
    const withdrawSign = signer(key, 46_000n, 1_200_000_000n)
    const userSign = signer(key, 115_000n, 1_200_000_000n)
    const policies = evmCorridorPolicies(
      [token],
      { minSats: 1_000, maxSats: 1_000_000 },
      (name) => (name.endsWith('_FEE_BPS') ? '100' : undefined),
      pricing,
    )
    const market = (direction: 'send' | 'receive') =>
      new Map([
        [
          token.address,
          {
            ...policies.find((p) => p.direction === direction)!,
            market: { token, priceFeed: 'local', pricePath: '/btc/weth' },
          },
        ],
      ])
    const scenarios: Scenario[] = []
    let steps: Step[] = []
    let solverGas = 0n,
      clientGas = 0n,
      before = await eth(solver)
    async function record(hash: string, side: 'solver' | 'client', title: string, detail: string) {
      const receipt = (await waitForReceipt(rpc, hash)) as {
        status: string
        blockNumber: string
        gasUsed: string
        effectiveGasPrice: string
      }
      expect(receipt.status).toBe('0x1')
      const gas = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)
      if (side === 'solver') solverGas += gas
      else clientGas += gas
      steps.push({ title, detail, txid: hash, gasWei: String(gas) })
    }
    const swapCalls = new Map([
      [hex.encode(selectorFor(CLAIM_SIGNATURE)), 'Solver claims WETH'],
      [hex.encode(selectorFor(REFUND_SIGNATURE)), 'Solver recovers WETH'],
      [hex.encode(selectorFor(LOCK_SIGNATURE)), 'Solver locks WETH'],
      [hex.encode(selectorFor(LOCK_PREPAY_MINERFEE_SIGNATURE)), 'Solver locks WETH and funds one claim'],
    ])
    const common = {
      evm,
      chain,
      blockHeight: async () => Number(await evm.currentBlock()),
      timelockHeight: () => evm.timelockClock(),
      admission: new AdmissionControl(),
      maxExposedSats: 1_000_000,
      totalCommitted: async () => (await sends.committedSats()) + (await receives.committedSats()),
      fetchPrice: async () => ({ mantissa: 25n, scale: 0 }),
      broadcast: async (call: Parameters<typeof solverSign>[0]) => {
        const hash = await solverSign(call)
        const title =
          address(call.to) === token.address ? 'Solver approves WETH' : swapCalls.get(hex.encode(call.data.slice(0, 4)))
        if (!title) throw new Error('Unexpected solver call')
        await record(
          hash,
          'solver',
          title,
          call.value
            ? 'The same transaction sends the wallet 0.00013 ETH for its own claim.'
            : 'The solver pays this transaction’s gas.',
        )
        return hash
      },
    }
    const send = new EvmSendSwapService({
      ...common,
      store: sends,
      gasRiskBudgetSats: 10_640,
      arkade: sender,
      ...evmSendArkadeDeps(sender),
      markets: market('send'),
      solverEvmAddress: solver,
      assertClaimTraceSupport: (t) => assertEvmClaimTraceSupport(rpc, t),
    })
    const receive = new EvmReceiveSwapService({
      ...common,
      store: receives,
      arkade: receiver,
      ...evmReceiveArkadeDeps(receiver),
      markets: market('receive'),
      evmClaimAddress: address(solver),
    })
    const corridors = [
      evmSendCorridor(
        policies.find((p) => p.direction === 'send')!,
        send,
        sends,
      ),
      evmReceiveCorridor(
        policies.find((p) => p.direction === 'receive')!,
        receive,
        receives,
      ),
    ]
    const app = buildApp({
      network: 'regtest',
      evmChainId: 31337,
      corridors: createCorridorSet(corridors),
      readers: createCorridorReaderSet(corridors),
    })
    const requestQuote = async (body: unknown, status = 201) => {
      const response = await app.request('/v1/swap', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = (await response.json()) as Record<string, unknown>
      expect(response.status, JSON.stringify(payload)).toBe(status)
      return payload
    }
    async function finish(data: Omit<Scenario, 'solverGasWei' | 'clientGasWei' | 'steps'>) {
      const outlay = solverGas + BigInt(data.topupWei)
      expect(before - (await eth(solver))).toBe(outlay)
      expect(outlay).toBeLessThanOrEqual(BigInt(data.id === 'refund' ? 5320 : data.gasSats) * weiPerSat)
      scenarios.push({
        ...data,
        solverGasWei: String(solverGas),
        clientGasWei: String(clientGas),
        steps,
      })
      steps = []
      solverGas = clientGas = 0n
      before = await eth(solver)
    }

    const refunds: { deadline: number; spend: () => Promise<void> }[] = []
    async function outbound(id: 'send' | 'refund' | 'offline') {
      const secret = random()
      const hash = hex.encode(sha256(secret))
      const claimAddress = id === 'send' ? customer : addressFromPrivateKey(random())
      const stipend = pricing.claimGasLimit * pricing.maxFeeCeilingPerGas
      const request = {
        tokenAddress: token.address,
        rfqId: hex.encode(random()),
        amountSats: 100_000,
        paymentHash: hash,
        evmClaimAddress: address(claimAddress),
        refundAddress: wallet,
        senderPubkey: hex.decode(pubkey),
      }
      const rq = evmSendRequest(request)
      if (id === 'send')
        await requestQuote(
          {
            ...rq,
            profile: { ...(rq.profile as object), max_prepaid_gas_sats: 6000 },
          },
          400,
        )
      const result = await requestQuote(rq)
      const q = readEvmSendQuote(result, { ...request, chainId: chain.chainId })
      expect(q.profile.evm_contract_address).toBe(address(SWAP_ADDRESS))
      const p = q.profile as typeof q.profile & {
        lockup_address: string
        solver_gas_sats: number
        claim_gas_wei: string
        receiver_pk_script: string
        evm_timeout_block: number
        evm_refund_address: string
      }
      const row = (await sends.findByRfqId(request.rfqId))!
      expect(p.solver_gas_sats).toBe(5320)
      expect(p.claim_gas_wei).toBe(String(stipend))
      expect(row.claimGasWei).toBe(p.claim_gas_wei)
      expect(row.solverGasSats).toBe(p.solver_gas_sats)
      expect(p).not.toHaveProperty('gas_address')
      expect(p).not.toHaveProperty('prepaid_gas_sats')
      expect(q.from_amount).toBe(request.amountSats)
      expect(row.amountSats).toBe(request.amountSats)
      expect(q.to_amount).toBe(String(93_680n * weiPerSat))
      const blocksLeft = BigInt(p.evm_timeout_block) - (await evm.currentBlock())
      expect(blocksLeft).toBeGreaterThan(60n)
      expect(Number(q.refund_locktime)).toBeGreaterThan(
        Math.floor(Date.now() / 1000) + Number(blocksLeft) * cadence.slowestSecondsPerBlock,
      )
      const covenant = clientFundedLockupScript(
        {
          providerPubkey: String(q.solver_pubkey),
          receiverPkScript: p.receiver_pk_script,
          serverPubkey: hex.encode(client.wallet.arkServerPublicKey),
          emulatorPubkey: host.emulator.pubkey,
        },
        {
          paymentHash: hash,
          clientRefundPubkey: pubkey,
          refundLocktime: Number(q.refund_locktime),
          delays: client.unilateralDelays,
          refundPkScript: walletScript,
        },
      )
      expect(hex.encode(covenant.pkScript)).toBe(hex.encode(ArkAddress.decode(p.lockup_address).pkScript))
      const tick = async () => {
        await send.tick(row.id)
        const latest = await sends.get(row.id)
        expect(latest.failureReason).toBeNull()
        return latest
      }
      const opening = await eth(claimAddress)
      expect(opening).toBe(0n)
      const tokens = await balanceOf(rpc, WETH, claimAddress)
      const inventory = await balanceOf(rpc, WETH, solver)
      await tick()
      expect(solverGas).toBe(0n)
      const txid = await client.wallet.send({ address: p.lockup_address, amount: request.amountSats })
      steps.push({
        title: 'Client locks 100,000 sats',
        detail: 'The full input goes into one refundable contract. The solver receives no direct payment.',
        txid,
      })
      const collateral = await until(
        () => sender.findLockups(row.pkScript),
        (xs) => xs.some((x) => x.txid === txid),
        'full refundable input',
      )
      expect(collateral).toHaveLength(1)
      expect(collateral[0]!.value).toBe(request.amountSats)
      const directPayment = async () => (await sender.findLockups(row.receiverPkScript)).some((x) => x.txid === txid)
      expect(await directPayment()).toBe(false)
      const lock = {
        preimageHash: sha256(secret),
        tokenAddress: WETH,
        amount: BigInt(String(q.to_amount)),
        timelock: BigInt(p.evm_timeout_block),
        claimAddress,
        refundAddress: hex.decode(p.evm_refund_address.slice(2)),
      }
      if (id === 'offline') {
        const blocked = await requestQuote(
          evmSendRequest({ ...request, rfqId: hex.encode(random()), paymentHash: hex.encode(sha256(random())) }),
          422,
        )
        expect(blocked.reason).toBe('exposure_cap')
        steps.push({ title: 'Solver goes offline', detail: 'No WETH lock is published. The client keeps the secret.' })
        expect((await sends.get(row.id)).evmLockTxid).toBeNull()
        expect(solverGas).toBe(0n)
      } else {
        await until(tick, (r) => r.evmLockTxid !== null, 'WETH lock')
        const observedAt = await evm.currentBlock()
        expect(await evm.isLocked(lock)).toBe(true)
        await rpc('anvil_mine', ['0x5'])
        await until(tick, (r) => r.state === 'awaiting_claim', 'confirmations')
        expect((await evm.currentBlock()) - observedAt).toBeGreaterThanOrEqual(BigInt(chain.minConfirmations))
        expect(await evm.isLocked(lock)).toBe(true)
        expect(await eth(claimAddress)).toBe(stipend)
        expect(await balanceOf(rpc, WETH, claimAddress)).toBe(tokens)
        expect(inventory - (await balanceOf(rpc, WETH, solver))).toBe(lock.amount)
        const lockTx = (await rpc('eth_getTransactionByHash', [(await sends.get(row.id)).evmLockTxid])) as {
          from: string
          to: string
          value: string
        }
        expect(lockTx.from.toLowerCase()).toBe(address(solver))
        expect(lockTx.to.toLowerCase()).toBe(address(SWAP_ADDRESS))
        expect(BigInt(lockTx.value)).toBe(stipend)
        await tick()
        expect(await eth(claimAddress)).toBe(stipend)
      }

      if (id === 'send') {
        expect(lock.timelock - (await evm.currentBlock())).toBeGreaterThan(60n)
        const claim = await claimSign(evm.claimCall(secret, lock))
        await record(
          claim,
          'client',
          'Wallet claims WETH directly',
          'The wallet checks the token lock and ETH, then signs and broadcasts its own claim. No other party receives the secret in advance.',
        )
        const tx = (await rpc('eth_getTransactionByHash', [claim])) as { from: string; to: string }
        expect(tx.from.toLowerCase()).toBe(address(customer))
        expect(tx.to.toLowerCase()).toBe(address(SWAP_ADDRESS))
        expect((await balanceOf(rpc, WETH, customer)) - tokens).toBe(lock.amount)
        expect(await eth(customer)).toBe(stipend - clientGas)
        const paid = await until(tick, (r) => r.state === 'claimed', 'solver Arkade claim')
        expect(paid.preimage).toBe(hex.encode(secret))
        expect(paid.claimArkTxid).toMatch(/^[a-f0-9]{64}$/)
        await until(
          () => sender.findLockups(row.receiverPkScript),
          (coins) => coins.some((c) => c.txid === paid.claimArkTxid && c.value === request.amountSats),
          'solver settlement output',
        )
        steps.push({
          title: 'Solver collects 100,000 sats',
          detail:
            'The solver verifies the EVM claim and uses its published secret to collect the full lock, including fees.',
          txid: paid.claimArkTxid!,
        })
      } else {
        if (id === 'refund') {
          const remaining = lock.timelock - (await evm.currentBlock()) + 1n
          expect(remaining).toBeGreaterThan(0n)
          await rpc('anvil_mine', ['0x' + remaining.toString(16)])
          steps.push({
            title: 'Client walks away',
            detail: 'Anvil advances past the refund block. The client never reveals the secret.',
          })
          const closed = await until(tick, (r) => r.state === 'refunded', 'solver refund')
          expect(closed.preimage).toBeNull()
          expect(solverGas).toBeGreaterThan(0n)
        }
        expect(await balanceOf(rpc, WETH, solver)).toBe(inventory)
        expect(await balanceOf(rpc, WETH, claimAddress)).toBe(tokens)
        expect(await eth(claimAddress)).toBe(id === 'refund' ? stipend : 0n)
        expect(
          (await sender.findLockups(row.pkScript)).some((x) => x.txid === txid && x.value === request.amountSats),
        ).toBe(true)
        const timeline = steps
        refunds.push({
          deadline: row.refundLocktime,
          spend: async () => {
            const refund = await refundAfterMaturity(() =>
              refundWithoutReceiverSwapScript(client, covenant, collateral, walletScript),
            )
            await owned(refund, request.amountSats)
            expect(await directPayment()).toBe(false)
            expect((await sends.get(row.id)).claimArkTxid).toBeNull()
            timeline.push({
              title: 'Client recovers 100,000 sats',
              detail: 'After the Arkade deadline the wallet signs the full refund without the solver.',
              txid: refund,
            })
          },
        })
      }
      expect(await evm.isLocked(lock)).toBe(false)
      await finish({
        id,
        grossSats: request.amountSats,
        principalSats: row.amountSats,
        gasSats: id === 'send' ? p.solver_gas_sats : 0,
        feeSats: id === 'send' ? 1000 : 0,
        tokenWei: id === 'send' ? String(lock.amount) : '0',
        topupWei: id === 'offline' ? '0' : String(stipend),
        unwrapWei: '0',
      })
    }

    await outbound('send')
    const secret = random()
    const ethLeft = await eth(customer)
    const unwrap = 1200n * weiPerSat
    const initialWeth = await balanceOf(rpc, WETH, customer)
    await record(
      await withdrawSign({ to: WETH, data: abiCall('2e1a7d4d', word(unwrap)) }),
      'client',
      'Wallet unwraps 0.0003 WETH',
      'The wallet converts some of its own WETH into ETH for approval and locking.',
    )
    expect(await eth(customer)).toBe(ethLeft + unwrap - clientGas)
    const amount = await balanceOf(rpc, WETH, customer)
    expect(initialWeth - amount).toBe(unwrap)
    const inventory = await balanceOf(rpc, WETH, solver)
    const request = {
      tokenAddress: token.address,
      rfqId: hex.encode(random()),
      paymentHash: hex.encode(sha256(secret)),
      evmAmount: amount,
      evmTimeoutBlock: Number(await evm.currentBlock()) + 3600,
      evmRefundAddress: address(customer),
      payoutAddress: wallet,
      payoutPubkey: hex.decode(pubkey),
    }
    const result = await requestQuote(evmReceiveRequest(request))
    const received = readEvmReceiveQuote(result, { ...request, chainId: chain.chainId })
    expect(received.profile.evm_contract_address).toBe(address(SWAP_ADDRESS))
    expect(received.profile).toMatchObject({ solver_gas_sats: 1200 })
    expect(received.to_amount).toBe(90_355)
    const row = (await receives.findByRfqId(request.rfqId))!
    const lock = evmReceiveArkadeDeps(receiver).lockFor(row)
    expect(lock.amount).toBe(amount)
    for (const call of evm.lockCalls(lock, await evm.allowance(WETH, customer))) {
      await record(
        await userSign(call),
        'client',
        address(call.to) === token.address ? 'Client approves WETH' : 'Client locks WETH',
        'The wallet pays from its ETH balance.',
      )
    }
    expect(await evm.isLocked(lock)).toBe(true)
    await rpc('anvil_mine', ['0x5'])
    const tick = async () => {
      await receive.tick(row.id)
      const r = await receives.get(row.id)
      expect(r.failureReason).toBeNull()
      return r
    }
    const funded = await until(tick, (r) => r.fundArkTxid !== null, 'solver payout')
    expect(solverGas).toBe(0n)
    steps.push({
      title: 'Solver locks the net payout',
      detail: '92,480 sats less 925 sats in fees and 1,200 sats for gas.',
      txid: funded.fundArkTxid!,
    })
    await until(
      () => findLockups(client, row.pkScript),
      (xs) => xs.some((x) => x.txid === funded.fundArkTxid && x.value === received.to_amount),
      'quoted sats',
    )
    const claim = await clientClaimLockup(
      client,
      {
        ...row,
        payoutAddress: wallet,
        payoutPkScript: hex.encode(walletScript),
        payoutPubkey: pubkey,
        solverPubkey: row.providerPubkey,
        solverRefundPkScript: row.refundPkScript,
        nonInteractiveParameters: true,
      },
      secret,
    )
    await owned(claim, row.payoutSats)
    steps.push({
      title: 'Client receives sats',
      detail: 'The wallet reveals the secret when it claims the sats.',
      txid: claim,
    })
    await until(tick, (r) => r.state === 'claimed', 'WETH collection')
    expect((await balanceOf(rpc, WETH, solver)) - inventory).toBe(amount)
    expect(await balanceOf(rpc, WETH, customer)).toBe(0n)
    expect(await eth(customer)).toBe(ethLeft + unwrap - clientGas)
    await finish({
      id: 'receive',
      grossSats: row.amountSats,
      gasSats: row.solverGasSats!,
      principalSats: row.payoutSats,
      feeSats: 925,
      tokenWei: row.evmAmount,
      topupWei: '0',
      unwrapWei: String(unwrap),
    })
    await outbound('refund')
    await outbound('offline')
    if (process.env.EVM_DEMO_MINE_REFUND === '1') {
      expect(refunds).toHaveLength(2)
      const setTime = (time: number) =>
        execFileSync(process.execPath, ['regtest.mjs', 'rpc', 'setmocktime', String(time)], {
          cwd: regtestDir(),
          timeout: 30000,
        })
      try {
        setTime(Math.max(...refunds.map((r) => r.deadline)) + 30)
        await mineBlocks(7)
      } finally {
        setTime(0)
      }
      const failures: unknown[] = []
      for (const refund of refunds) {
        try {
          await refund.spend()
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length) throw new AggregateError(failures, 'Arkade refund verification failed')
    }
    console.log('EVM_GAS_RECEIPTS ' + JSON.stringify({ at: new Date().toISOString(), nativeSats, scenarios }))
  } finally {
    await sends.close()
    await receives.close()
    await client.close()
    await host.close()
  }
}, 300_000)

async function refundAfterMaturity(submit: () => Promise<string>): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await submit()
    } catch (error) {
      // Only a definitive timelock rejection is safe to resubmit. An RPC timeout may hide a successful spend.
      if (attempt >= 3 || !String(error).includes('FORFEIT_CLOSURE_LOCKED')) throw error
      await mineBlocks(1)
      await sleep(1000)
    }
  }
}
