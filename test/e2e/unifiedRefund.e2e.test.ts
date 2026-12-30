import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import { Address, OutScript, Transaction } from '@scure/btc-signer'
import { CLTVMultisigTapscript, CSVMultisigTapscript } from '@arkade-os/sdk'
import { cosignOnchainTx } from '@arkade-os/solver-arkade/arkade/unrolledSpend.js'
import { AdmissionControl } from '@arkade-os/solver-core/core/admission.js'
import { HTLC_REFUND_MTP_MARGIN, unifiedRefundArmsAt } from '@arkade-os/solver-core/core/onchainSend.js'
import { RFQ_UNIFIED_HTLC_V1 } from '@arkade-os/solver-core/core/rfqContract.js'
import { nowSeconds, poll } from '@arkade-os/solver-core/util/poll.js'
import { OnchainSendSwapStore, type OnchainSendSwapRow } from '@arkade-os/solver-corridors/db/onchainSwaps.js'
import { arkadeOpsFromContext } from '@arkade-os/solver-corridors/send/arkadeOps.js'
import { OnchainSendSwapService } from '@arkade-os/solver-corridors/send/onchainOrchestrator.js'
import { ONCHAIN_NETWORKS } from '@arkade-os/solver-rails/onchain/htlc.js'
import { mineBlocks, regtestDir } from './support/chain.js'
import { requireStack } from './support/preflight.js'
import {
  assertArkadeSpendable,
  openArkade,
  openOnchainBackend,
  SETUP_TIMEOUT_MS,
  SWAP_TIMEOUT_MS,
  tempStoreDir,
  type E2eArkade,
} from './support/stack.js'

const rpc = async (...args: string[]) => {
  const { stdout } = await promisify(execFile)(process.execPath, ['regtest.mjs', 'rpc', ...args], {
    cwd: regtestDir(),
    timeout: 30_000,
  })
  return stdout.trim()
}
const medianTime = async (): Promise<number> => JSON.parse(await rpc('getblockchaininfo')).mediantime

const amountSats = 20_000
let arkade: E2eArkade
let store: OnchainSendSwapStore
let onchain: Awaited<ReturnType<typeof openOnchainBackend>>
let refundDestinationScript: Uint8Array

const serviceAt = async (now: number, cosign?: (psbt: string) => Promise<string>) =>
  new OnchainSendSwapService({
    store,
    onchain,
    arkade: await arkadeOpsFromContext(arkade.ctx, arkade.emulator),
    limits: arkade.limits,
    network: arkade.network,
    maxExposedSats: arkade.maxExposedSats,
    totalCommitted: () => store.committedSats(),
    admission: new AdmissionControl(),
    signer: { sign: (tx, indexes) => arkade.ctx.identity.sign(tx, indexes) },
    refundDestinationScript,
    cosignOnchainTx: cosign,
    now: () => now,
  })

const fundedSwap = async (cosign: (psbt: string) => Promise<string>) => {
  await assertArkadeSpendable(arkade, amountSats)
  // Age CLTV without ageing the funding confirmation that starts the independent CSV clock.
  const service = await serviceAt(nowSeconds() - 12_000, cosign)
  const payoutPubkey = hex.encode(schnorr.getPublicKey(schnorr.utils.randomSecretKey()))
  const quote = await service.quote({
    amountSats,
    paymentHash: hex.encode(sha256(randomBytes(32))),
    payoutPubkey,
    clientRefundPubkey: hex.encode(schnorr.getPublicKey(schnorr.utils.randomSecretKey())),
    refundAddress: await arkade.ctx.wallet.getAddress(),
    contractVersion: RFQ_UNIFIED_HTLC_V1,
    unifiedHtlc: { payoutPkScript: `5120${payoutPubkey}`, maxNetworkFeeSats: 300 },
  })
  if (!quote.accepted) throw new Error(`unified quote refused: ${quote.reason}`)
  const { id, lockupAddress } = quote.swap
  const beforeFunding = await medianTime()
  await arkade.ctx.wallet.send({ address: lockupAddress, amount: amountSats })
  const funded = await poll(
    async () => {
      const row = await service.tick(id)
      return ['awaiting_claim', 'refused', 'stuck'].includes(row.state) ? row : null
    },
    { attempts: 60, intervalMs: 1_000, whenExhausted: `swap ${id} never funded` },
  )
  expect(funded.state, funded.failureReason ?? undefined).toBe('awaiting_claim')
  await mineBlocks(6)
  const confirmedAt = nowSeconds()
  const reader = await serviceAt(confirmedAt, cosign)
  const row = await poll(
    async () => {
      const current = await reader.tick(id)
      return current.fundingConfirmedAt === null ? null : current
    },
    { attempts: 30, intervalMs: 1_000, whenExhausted: `swap ${id} never confirmed` },
  )
  expect(row.fundingConfirmedAt).toBe(confirmedAt)
  expect(row.onchainRefundTxid).toBeNull()
  const assistedAt = row.htlcLocktime + HTLC_REFUND_MTP_MARGIN
  const soloAt = unifiedRefundArmsAt(confirmedAt, row.htlcRefundDelay!)
  const mtp = await medianTime()
  expect(mtp).toBeGreaterThan(row.htlcLocktime)
  expect(mtp).toBeLessThan(beforeFunding + row.htlcRefundDelay!)
  expect(assistedAt).toBeLessThan(soloAt)
  return { row, assistedAt, soloAt }
}

const confirmRefund = async (row: OnchainSendSwapRow, now: number, cosign: (psbt: string) => Promise<string>) => {
  expect(row.state).toBe('refunding_onchain')
  expect(row.onchainRefundTxid).toBeTruthy()
  await mineBlocks(1)
  const restarted = await serviceAt(now, cosign)
  const final = await poll(
    async () => {
      const current = await restarted.tick(row.id)
      return current.state === 'refunding_onchain' ? null : current
    },
    { attempts: 30, intervalMs: 1_000, whenExhausted: `swap ${row.id} never reconciled` },
  )
  expect(final.state).toBe('refunded')
  expect(final.onchainRefundTxid).toBe(row.onchainRefundTxid)
  const raw = await rpc('getrawtransaction', final.onchainRefundTxid!)
  const tx = Transaction.fromRaw(hex.decode(raw))
  expect(tx.inputsLength).toBe(1)
  expect(tx.getInput(0)).toMatchObject({ txid: hex.decode(row.fundingTxid!), index: row.fundingVout })
  expect(tx.outputsLength).toBe(1)
  const fee = Math.ceil(tx.vsize * row.onchainRefundFeeRate!)
  expect(fee).toBeGreaterThan(0)
  expect(tx.getOutput(0)).toEqual({ script: refundDestinationScript, amount: BigInt(row.payoutSats - fee) })
  return tx
}

describe.sequential('funded unified Bitcoin refunds', () => {
  beforeAll(async () => {
    await requireStack('unified refunds', ['arkd', 'emulator', 'lnd', 'esplora'])
    arkade = await openArkade()
    expect(arkade.network).toBe('regtest')
    onchain = await openOnchainBackend()
    store = await OnchainSendSwapStore.open(`${tempStoreDir()}/unified-refunds.sqlite`)
    const address = await onchain.newReceiveAddress({ taproot: true })
    refundDestinationScript = OutScript.encode(Address(ONCHAIN_NETWORKS[arkade.network]).decode(address))
  }, SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await store?.close()
    await onchain?.close?.()
    await arkade?.close()
  })

  it(
    'uses refundWithoutReceiver with arkd at CLTV before the solo CSV matures',
    async () => {
      const cosign = vi.fn((psbt: string) => cosignOnchainTx(arkade.ctx.operatorUrl, psbt))
      const { row, assistedAt } = await fundedSwap(cosign)
      const service = await serviceAt(assistedAt, cosign)
      const tx = await confirmRefund(await service.tick(row.id), assistedAt, cosign)
      expect(cosign).toHaveBeenCalledTimes(1)
      expect(tx.lockTime).toBe(row.htlcLocktime)
      expect(tx.getInput(0).sequence).toBe(0xfffffffd)
      const witness = tx.getInput(0).finalScriptWitness!
      expect(witness).toHaveLength(4)
      expect(witness[0]).toHaveLength(64)
      expect(witness[1]).toHaveLength(64)
      expect(CLTVMultisigTapscript.decode(witness[2]!).params).toMatchObject({
        absoluteTimelock: BigInt(row.htlcLocktime),
        pubkeys: [hex.decode(row.htlcPubkey), hex.decode(row.serverPubkey).subarray(-32)],
      })
    },
    SWAP_TIMEOUT_MS,
  )

  it(
    'leaves the fill unspent when arkd is unavailable, then refunds alone after CSV',
    async () => {
      if (process.env.E2E_FILES !== 'unifiedRefund.e2e.test.ts') {
        throw new Error('Time travel requires a dedicated regtest stack. Run with E2E_FILES=unifiedRefund.e2e.test.ts')
      }
      const unavailable = vi.fn(async () => {
        throw new Error('cosigner offline')
      })
      const { row, assistedAt, soloAt } = await fundedSwap(unavailable)
      const assisted = await serviceAt(assistedAt, unavailable)
      await expect(assisted.tick(row.id)).rejects.toThrow('cosigner offline')
      expect(unavailable).toHaveBeenCalledTimes(1)
      const pending = await store.get(row.id)
      expect(pending.state).toBe('refunding_onchain')
      expect(pending.onchainRefundTxid).toBeTruthy()
      expect(await onchain.transactionOutcome(pending.onchainRefundTxid!)).toBe('unknown')
      const withoutCosigner = await serviceAt(soloAt - 1)
      expect((await withoutCosigner.tick(row.id)).onchainRefundTxid).toBe(pending.onchainRefundTxid)
      const utxo = JSON.parse(await rpc('gettxout', row.fundingTxid!, String(row.fundingVout)))
      expect(utxo.scriptPubKey.hex).toBe(row.onchainPkScript)
      expect(Math.round(utxo.value * 1e8)).toBe(row.payoutSats)

      try {
        await rpc('setmocktime', String(soloAt))
        await mineBlocks(6)
        expect(await medianTime()).toBeGreaterThanOrEqual(soloAt)
        const solo = await serviceAt(soloAt, unavailable)
        const broadcast = await solo.tick(row.id)
        expect(broadcast.onchainRefundTxid).not.toBe(pending.onchainRefundTxid)
        const tx = await confirmRefund(broadcast, soloAt, unavailable)
        expect(unavailable).toHaveBeenCalledTimes(1)
        expect(tx.lockTime).toBe(0)
        expect(tx.getInput(0).sequence).toBe((1 << 22) | (row.htlcRefundDelay! / 512))
        const witness = tx.getInput(0).finalScriptWitness!
        expect(witness).toHaveLength(3)
        expect(witness[0]).toHaveLength(64)
        expect(CSVMultisigTapscript.decode(witness[1]!).params).toMatchObject({
          timelock: { type: 'seconds', value: BigInt(row.htlcRefundDelay!) },
          pubkeys: [hex.decode(row.htlcPubkey)],
        })
      } finally {
        await rpc('setmocktime', '0')
      }
    },
    SWAP_TIMEOUT_MS,
  )
})
