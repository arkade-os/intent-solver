import { readFileSync } from 'node:fs'
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  OnPurpose,
  createOnchainSendShadow,
  type OnchainSendShadowDeps,
} from '@arkade-os/solver-app/ops/onchainSendShadow.js'
import { planOnchainSend, type OnchainSendReads } from '@arkade-os/solver-core/core/onchainSendPlan.js'
import type { OnchainSendSwapRow } from '@arkade-os/solver-corridors/db/onchainSwaps.js'
import { recordingOnchainReads } from '@arkade-os/solver-corridors/send/onchainReadsSeen.js'

const PREIMAGE = '11'.repeat(32)
const HASH = hex.encode(sha256(hex.decode(PREIMAGE)))
const MINUTE = 60
const HOUR = 60 * MINUTE
const NOW = 1_800_000_000
const AMOUNT = 10_030
const LOCKUP = { txid: 'lock', vout: 0, value: AMOUNT }

const row = (override: Partial<OnchainSendSwapRow> = {}): OnchainSendSwapRow => ({
  id: 'swap-1',
  state: 'quoted',
  createdAt: NOW - 5 * MINUTE,
  updatedAt: NOW - MINUTE,
  paymentHash: HASH,
  amountSats: AMOUNT,
  payoutSats: 10_000,
  refundLocktime: NOW + 10 * HOUR,
  providerPubkey: '02',
  serverPubkey: '04',
  claimDelay: 512,
  refundDelay: 1024,
  refundWithoutReceiverDelay: 4_194_304 - 512,
  pkScript: '5120aa',
  lockupAddress: 'tark1lockup',
  refundPkScript: '52',
  emulatorPubkey: '05',
  clientRefundPubkey: '06',
  receiverPkScript: '5120bb',
  nonInteractiveParameters: true,
  payoutPubkey: '07',
  htlcPubkey: '02',
  htlcLocktime: NOW + 5 * HOUR,
  minConfirmations: 1,
  onchainAddress: 'bcrt1payout',
  onchainPkScript: '5120cc',
  onchainLockupTxid: null,
  onchainLockupVout: null,
  onchainLockupValue: null,
  fundingTxid: null,
  fundingVout: null,
  preimage: null,
  claimArkTxid: null,
  unrolledClaim: null,
  lockupOutpoints: null,
  onchainRefundTxid: null,
  onchainRefundFeeRate: null,
  onchainRefundBroadcastAt: null,
  fundingConfirmedAt: null,
  onchainRefundPriorTxids: [],
  refundArkTxid: null,
  refundOutcome: null,
  failureReason: null,
  rfqId: null,
  fundStartedAt: null,
  fundingTx: null,
  ...override,
})

const adopted = (override: Partial<OnchainSendSwapRow> = {}) =>
  row({
    state: 'funded',
    onchainLockupTxid: LOCKUP.txid,
    onchainLockupVout: LOCKUP.vout,
    onchainLockupValue: AMOUNT,
    lockupOutpoints: JSON.stringify([LOCKUP]),
    ...override,
  })
const funded = (override: Partial<OnchainSendSwapRow> = {}) =>
  adopted({ state: 'awaiting_claim', fundingTxid: 'fund', fundingVout: 0, fundStartedAt: NOW - MINUTE, ...override })

let lines: string[]
let outputs: { txid: string; vout: number; value: number }[]
let approved: boolean
let asked: string[]

const shadow = (override: Partial<OnchainSendShadowDeps> = {}) =>
  createOnchainSendShadow({
    providerPubkey: () => '02',
    network: 'bitcoin',
    maxLockupOutputs: 16,
    now: () => NOW,
    log: (line) => lines.push(line),
    ...override,
  })

/** Today's planner over the fixture, with what it read kept the way the orchestrator keeps it. */
const planned = async (swap: OnchainSendSwapRow, overrides: Partial<OnchainSendReads> = {}) => {
  const total = () => outputs.reduce((sum, output) => sum + output.value, 0)
  const lockup = <T>(answer: T): T => (asked.push('lockup'), answer)
  const reads: OnchainSendReads = {
    now: () => NOW,
    providerKeyCurrent: () => true,
    checksLockupExpiry: () => true,
    maxLockupOutputs: () => 16,
    lockups: async () => lockup({ held: total(), spendable: outputs }),
    approved: async () => approved,
    lockupHeld: async () => lockup(total()),
    payoutOutputs: async () => [],
    spend: async () => null,
    fundingOutcome: async () => 'mempool',
    refundOutcome: async () => ({ outcome: 'unknown', txid: null }),
    lockupExpiresAt: () => undefined,
    ...overrides,
  }
  const recording = recordingOnchainReads(reads)
  const old = await planOnchainSend(swap, recording.reads)
  return { old, seen: { ...recording.seen, ...(asked.includes('lockup') ? { available: outputs } : {}) } }
}

beforeEach(() => {
  lines = []
  outputs = [LOCKUP]
  approved = true
  asked = []
})

describe('the onchain send shadow', () => {
  it('agrees with the planner from the lockup to the claim it waits for', async () => {
    const it = shadow()
    const said: string[] = []
    for (const swap of [row(), adopted(), adopted({ state: 'funding_onchain', fundingTxid: 'fund' }), funded()]) {
      asked = []
      const { old, seen } = await planned(swap)
      said.push(old.do)
      await it.compare(swap, old, { ...seen, ...(old.do === 'enter_funding' ? { ownsLockup: true } : {}) })
    }
    expect(said).toEqual(['adopt_lockup', 'enter_funding', 'record_funded', 'wait'])
    expect(lines).toEqual([])
    expect(it.counts()).toEqual({ compared: 4, same: 4, different: 0, skipped: 0, failed: 0, onPurpose: 0 })
  })

  it('distinguishes an unavailable refund cosigner from a capability the planner never checked', async () => {
    const swap = funded({ htlcRefundDelay: 17_408, fundingConfirmedAt: NOW - 2 * HOUR })
    for (const canCosignRefund of [false, true]) {
      expect((await planned(swap, { canCosignRefund })).seen.canCosignRefund).toBe(canCosignRefund)
    }
    expect((await planned(funded(), { canCosignRefund: true })).seen).not.toHaveProperty('canCosignRefund')
  })

  it('agrees on early assistance only for an unspent fill and waits to replace until CSV', async () => {
    const model = shadow()
    const awaiting = funded({
      htlcLocktime: NOW - 90 * MINUTE,
      htlcRefundDelay: 17_408,
      fundingConfirmedAt: NOW - 2 * HOUR,
    })
    const refunding = { ...awaiting, state: 'refunding_onchain' as const }
    const check = async (swap: OnchainSendSwapRow, reads: Partial<OnchainSendReads> = {}) => {
      const { old, seen } = await planned(swap, { canCosignRefund: true, ...reads })
      await model.compare(swap, old, seen)
      return old
    }
    expect(await check(awaiting)).toEqual({ do: 'start_refund' })
    expect(await check(refunding)).toEqual({ do: 'push_refund', assisted: true })
    expect(await check(refunding, { canCosignRefund: false })).toEqual({ do: 'wait' })
    expect(
      await check(refunding, {
        spend: async () => ({ preimage: null, covenantRefund: { txid: 'other', confirmed: false } }),
      }),
    ).toEqual({ do: 'wait' })
    expect(
      await check(
        { ...refunding, onchainRefundTxid: 'ours' },
        {
          refundOutcome: async () => ({ outcome: 'mempool', txid: null }),
        },
      ),
    ).toEqual({ do: 'wait' })
    expect(model.counts()).toEqual({ compared: 5, same: 5, different: 0, skipped: 0, failed: 0, onPurpose: 0 })
  })

  it('agrees on a refusal, with what the client has to take back', async () => {
    outputs = [{ ...LOCKUP, value: AMOUNT + 1 }]
    const it = shadow()
    const { old, seen } = await planned(row())
    expect(old).toMatchObject({ do: 'fail', lockupValue: AMOUNT + 1 })
    await it.compare(row(), old, seen)
    expect(it.counts()).toMatchObject({ compared: 1, same: 1 })
  })

  it('refuses a lockup another swap took in the words the orchestrator uses', async () => {
    const it = shadow()
    const { seen } = await planned(adopted())
    const taken = { do: 'fail', reason: 'lockup already assigned to another swap' } as const
    await it.compare(adopted(), taken, { ...seen, ownsLockup: false })
    expect(it.counts()).toMatchObject({ compared: 1, same: 1 })
  })

  it('logs one line where the model differs, with no payment hash in it', async () => {
    outputs = [
      { ...LOCKUP, value: AMOUNT - 30 },
      { txid: 'lock-b', vout: 0, value: 30 },
    ]
    const it = shadow({ maxLockupOutputs: 1 })
    const { old, seen } = await planned(row())
    await it.compare(row(), old, seen)
    await it.compare(row(), old, seen)
    expect(lines).toEqual([
      'onchain_send_shadow_diff {"swapId":"swap-1","state":"quoted","old":"adopt_lockup","next":"fail",' +
        '"nextReason":"lockup funded in 2 outputs, over 1"}',
    ])
    expect(lines[0]).not.toContain(HASH)
    expect(it.counts()).toMatchObject({ compared: 2, different: 2, same: 0 })
  })

  it('counts a difference in what a step carries, not only in its name', async () => {
    outputs = [{ ...LOCKUP, value: AMOUNT + 1 }]
    const it = shadow()
    const { old, seen } = await planned(row())
    await it.compare(row(), { ...old, lockupValue: 1 } as typeof old, seen)
    await it.compare(funded(), { do: 'wait', alert: 'not what the model warns of' }, { now: NOW, spend: null })
    expect(lines.map((line) => JSON.parse(line.slice(line.indexOf('{'))).next)).toEqual([
      'fail (other lockupValue)',
      'wait (other alert)',
    ])
    expect(it.counts()).toMatchObject({ compared: 2, different: 2 })
  })

  it('skips a decision the planner made without a read the model needs, and reads nothing itself', async () => {
    approved = false
    const it = shadow()
    const { old, seen } = await planned(adopted())
    expect([old, asked, Object.keys(seen).sort()]).toEqual([
      { do: 'wait' },
      [],
      ['approved', 'now', 'providerKeyCurrent'],
    ])
    await it.compare(adopted(), old, seen)
    await it.compare(funded(), { do: 'wait' }, { now: NOW })
    expect(asked).toEqual([])
    expect(lines).toEqual([])
    expect(it.counts()).toEqual({ compared: 0, same: 0, different: 0, skipped: 2, failed: 0, onPurpose: 0 })
  })

  it('counts a model that throws as failed, without throwing', async () => {
    const it = shadow()
    const broken = adopted({ lockupOutpoints: 'not json' })
    const { old, seen } = await planned(broken)
    await expect(it.compare(broken, old, { ...seen, ownsLockup: true })).resolves.toBeUndefined()
    expect(it.counts()).toEqual({ compared: 0, same: 0, different: 0, skipped: 0, failed: 1, onPurpose: 0 })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^onchain_send_shadow_failed \{"swapId":"swap-1","state":"funded","error":".*JSON/)
  })

  it('counts a listed difference as on purpose, under its name, and logs nothing', async () => {
    const it = shadow()
    const early = funded({ state: 'refunding_onchain' })
    const { old, seen } = await planned(early)
    expect(old).toEqual({ do: 'push_refund' })
    await it.compare(early, old, seen)

    const changed = adopted()
    const then = await planned(changed)
    expect(then.old).toEqual({ do: 'enter_funding' })
    const moved = [{ ...LOCKUP, txid: 'other' }]
    await it.compare(changed, then.old, { ...then.seen, ownsLockup: true, available: moved })

    expect(lines).toEqual([])
    expect(it.counts()).toEqual({ compared: 0, same: 0, different: 0, skipped: 0, failed: 0, onPurpose: 2 })
    expect(it.onPurposeBy()).toEqual({ [OnPurpose.RefundNotOpen]: 1, [OnPurpose.LockupChanged]: 1 })
  })

  it('leaves a difference it cannot name as different', async () => {
    const it = shadow()
    const late = funded({ state: 'refunding_onchain', htlcLocktime: NOW - 2 * HOUR })
    await it.compare(late, { do: 'wait' }, { now: NOW, spend: null })
    expect(it.counts()).toMatchObject({ compared: 1, different: 1, onPurpose: 0 })
  })

  it('names only differences the register lists for onchain send', () => {
    const register = readFileSync(new URL('../../packages/solver-next/DIFFERENCES.md', import.meta.url), 'utf8')
    const onchain = register.slice(register.indexOf('## Onchain send'))
    for (const name of Object.values(OnPurpose)) expect(onchain).toContain(`| ${name} `)
  })
})
