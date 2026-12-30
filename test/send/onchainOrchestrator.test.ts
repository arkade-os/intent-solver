import { describe, it, expect, beforeEach, vi } from 'vitest'
import { AdmissionControl } from '@arkade-os/solver-core/core/admission.js'
import { COLLATERAL_ALREADY_ASSIGNED, type ClaimCollateral } from '@arkade-os/solver-core/core/sendCollateral.js'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { base64, hex } from '@scure/base'
import { SigHash, Transaction } from '@scure/btc-signer'
import { Transaction as ArkadeTransaction } from '@arkade-os/sdk'
import { RFQ_UNIFIED_HTLC_V1 } from '@arkade-os/solver-core/core/rfqContract.js'
import {
  OnchainSendSwapService,
  covenantRowFor,
  HTLC_REFUND_MTP_MARGIN,
  UNKNOWN_LOCKUP_RECHECK_SECONDS,
} from '@arkade-os/solver-corridors/send/onchainOrchestrator.js'
import { FEE_BUMP_ALL_IN_SECONDS, FEE_BUMP_INTERVAL_SECONDS } from '@arkade-os/solver-rails/onchain/feeBump.js'
import { deriveUnilateralDelays } from '@arkade-os/solver-core/core/timelocks.js'
import { BIP68_ARM_MARGIN_SECONDS, onchainRefundConfirmDeadline } from '@arkade-os/solver-core/core/onchainSend.js'
import { onchainRegisteredRefund } from '@arkade-os/solver-core/core/onchainSendPlan.js'
import { buildUnifiedOnchainHtlc } from '@arkade-os/solver-corridors/send/unifiedOnchainHtlc.js'
import {
  ARKADE_CLAIM_WINDOW_SECONDS,
  CLIENT_LOCKUP_RELEASE_DELAY_SECONDS,
  arkadeClaimDeadline,
  lockupExpiryFloor,
  DEFAULT_ONCHAIN_LOCKUP_TIMEOUT,
  ONCHAIN_DUST_SATS,
  ONCHAIN_CLAIM_MARGIN_SECONDS,
  ONCHAIN_SECONDS_PER_BLOCK,
} from '@arkade-os/solver-core/core/onchainSend.js'
import type { Fee } from '@arkade-os/solver-core/core/corridorPolicy.js'
import { networkFeePricing } from '@arkade-os/solver-core/core/pricing.js'
import {
  FUND_LEASE_TTL_SECONDS,
  OnchainSendSwapStore,
  type OnchainSendSwapState,
  type OnchainSendSwapRow,
} from '@arkade-os/solver-corridors/db/onchainSwaps.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { FakeOnchainBackend } from '@arkade-os/solver-rails-fake/onchain/fake/backend.js'
import { CovenantSwapScript } from '@arkade-os/solver-arkade/arkade/covenant.js'
import { covenantScriptFromRow } from '@arkade-os/solver-arkade/arkade/covenantRow.js'
import { onchainRfqQuotePayload } from '@arkade-os/solver-corridors/wire/onchainPayloads.js'
import { MAX_LOCKUP_SPEND_INPUTS } from '@arkade-os/solver-arkade/arkade/wallet.js'
import type { ArkadeOps } from '@arkade-os/solver-arkade/arkade/arkadeOps.js'
import { ONCHAIN_NETWORKS } from '@arkade-os/solver-rails/onchain/htlc.js'
import { refundSpendVsize } from '@arkade-os/solver-rails/onchain/sizing.js'
import type { OnchainSigner } from '@arkade-os/solver-rails/onchain/refund.js'
import { APPROVAL_REFUSAL, type ApprovalCheck } from '@arkade-os/solver-core/core/approvalGate.js'

const keyBytes = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill))

const P = new Uint8Array(32).fill(9)
const paymentHash = hex.encode(sha256(P))
// A SECOND, distinct hash, so two quotes can be in flight at once without
// tripping the live-payment-hash uniqueness index — which would otherwise
// refuse the second for a reason that has nothing to do with the exposure cap.
const otherPaymentHash = hex.encode(sha256(keyBytes(11)))
// The onchain HTLC's claim key is never lift_x'd (it's pushed as raw bytes
// into a plain CHECKSIG script, validated only at spend time), so an
// arbitrary 32-byte value is fine here. The Arkade-side keys below ARE
// lift_x'd by the SDK's covenant-tweak math and must be real curve points —
// derived via keyBytes(), same as the existing send-leg test's REFUND_ADDRESS.
const payoutPubkey = hex.encode(new Uint8Array(32).fill(3))
const clientRefundPubkey = hex.encode(keyBytes(10))
// providerPubkey doubles as the onchain HTLC's refundPubkey
// (onchainOrchestrator.ts: `htlcPubkey = arkade.providerPubkey`), so it
// must be a REAL key the test's `signer` below can sign for — unlike the
// other Arkade-only keys, an arbitrary curve point is not enough here.
const solverRefundPriv = new Uint8Array(32).fill(7)
const providerPubkey = hex.encode(schnorr.getPublicKey(solverRefundPriv))
const serverPriv = new Uint8Array(32).fill(5)
const serverPubkey = hex.encode(schnorr.getPublicKey(serverPriv))
const emulatorPubkey = hex.encode(keyBytes(6))

/** Mirrors the SDK's own `SeedIdentity.signTxWithKey` — see test/onchain/refund.test.ts. */
const signer: OnchainSigner = {
  sign: async (tx, inputIndexes) => {
    const clone = tx.clone()
    for (const idx of inputIndexes ?? [0]) clone.signIdx(solverRefundPriv, idx, [SigHash.DEFAULT])
    return clone
  },
}
/** Any valid 34-byte P2TR script — the fake backend doesn't care where refunds go. */
const refundDestinationScript = Uint8Array.from([0x51, 0x20, ...keyBytes(8)])
const MAINNET_EXIT_DELAY = 605_184
const REFUND_VSIZE = refundSpendVsize({ network: ONCHAIN_NETWORKS.regtest, destinationScript: refundDestinationScript })

// A real, decodable Arkade address for the client's refund destination —
// same construction test/send/orchestrator.test.ts's REFUND_ADDRESS uses.
const REFUND_ADDRESS = new CovenantSwapScript({
  receiver: keyBytes(4),
  server: keyBytes(5),
  preimageHash: new Uint8Array(20).fill(9),
  refundLocktime: 1_800_000_000,
  claimDelay: 512,
  client: keyBytes(11),
  clientRefundDelay: 1024,
  refundWithoutServerDelay: 2048,
  nonInteractiveParameters: {
    emulatorPubkey: keyBytes(6),
    receiverPkScript: Uint8Array.from([0x51, 0x20, ...keyBytes(13)]),
    senderPkScript: Uint8Array.from([0x51, 0x20, ...keyBytes(4)]),
  },
})
  .address('tark', keyBytes(5))
  .encode()

// A realistic unix timestamp, not a tiny synthetic one: refundLocktime is a
// BIP65 absolute locktime, and assertAbsoluteLocktime (src/core/timelocks.ts)
// rejects anything below LOCKTIME_THRESHOLD (500_000_000) as ambiguous with a
// block height — same reason the existing Lightning-leg orchestrator test
// clocks itself off a real invoice timestamp rather than a small counter.
let now = 1_800_000_000
const clock = () => now

const buildDeps = async (fundingVout = 0) => {
  // The driver is held onto, not just handed to the store, so a test can write
  // a row state no store method is allowed to produce — see the "no longer
  // rebuilds the funded script" test.
  const driver = betterSqliteDriver(':memory:')
  const store = await OnchainSendSwapStore.open(driver, clock)
  const onchain = new FakeOnchainBackend(5, fundingVout)
  const outputs = new Map<
    string,
    { txid: string; vout: number; value: number; expiresAt?: number; assets?: { assetId: string; amount: bigint }[] }[]
  >()
  // Scripts whose outputs are PROVABLY spent. Deliberately separate from
  // `outputs` going empty: telling "the money was spent" apart from "the
  // spendable view has not caught up" is the whole point of the second read,
  // and a fake that derived one from the other could not express the gap.
  const spent = new Set<string>()
  // `outputs` goes empty both for a script that never held anything and for a lagging view; this separates them.
  const known = new Map<string, { txid: string; vout: number; value: number }[]>()
  const arkade: ArkadeOps = {
    providerPubkey,
    serverPubkey,
    emulatorPubkey,
    receiverPkScript: hex.encode(Uint8Array.from([0x51, 0x20, ...keyBytes(11)])),
    delays: { unilateralClaimDelay: 512, unilateralRefundDelay: 1024, unilateralRefundWithoutReceiverDelay: 1536 },
    boardingExitDelay: 8192,
    hrp: 'tark',
    findLockups: async (pkScriptHex: string) => outputs.get(pkScriptHex) ?? [],
    lockupProvablySpent: async (pkScriptHex: string) => spent.has(pkScriptHex),
    lockupSpendEvidence: async (pkScriptHex: string) => {
      if (spent.has(pkScriptHex)) return 'spent' as const
      if ((known.get(pkScriptHex) ?? outputs.get(pkScriptHex) ?? []).length > 0) return 'unspent' as const
      return 'unknown' as const
    },
    claim: async () => 'claim-ark-txid',
    refund: async () => 'refund-ark-txid',
  }
  return { store, driver, onchain, arkade, outputs, spent, known }
}

describe('OnchainSendSwapService', () => {
  let deps: Awaited<ReturnType<typeof buildDeps>>
  let service: OnchainSendSwapService

  const buildService = (cosignOnchainTx?: (psbt: string) => Promise<string>) =>
    new OnchainSendSwapService({
      store: deps.store,
      onchain: deps.onchain,
      arkade: deps.arkade,
      limits: { minSats: 1_000, maxSats: 1_000_000 },
      maxExposedSats: 1_000_000,
      totalCommitted: () => deps.store.committedSats(),
      admission: new AdmissionControl(),
      network: 'regtest',
      signer,
      cosignOnchainTx,
      refundDestinationScript,
      now: clock,
    })

  beforeEach(async () => {
    now = 1_800_000_000
    deps = await buildDeps()
    service = buildService()
  })

  it('meters new requester quotes while preserving duplicate and other-client outcomes', async () => {
    const request = (n: number, requesterKey = 'client') => ({
      paymentHash: n.toString(16).padStart(64, '0'),
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
      requesterKey,
    })
    for (let i = 1; i <= 5; i++) expect((await service.quote(request(i))).accepted).toBe(true)
    expect(await service.quote(request(6))).toEqual({ accepted: false, reason: 'rate_limited' })
    expect(await service.quote(request(1))).toEqual({ accepted: false, reason: 'duplicate_swap' })
    expect((await service.quote(request(6, 'other-client'))).accepted).toBe(true)
  })

  it('refuses a refund address that commits to a different Arkade server', async () => {
    // Only a refund to THIS server is recoverable; the Lightning leg refuses a foreign one at quote time.
    const foreignServer = new CovenantSwapScript({
      receiver: keyBytes(4),
      server: keyBytes(99),
      preimageHash: new Uint8Array(20).fill(9),
      refundLocktime: 1_800_000_000,
      claimDelay: 512,
      client: keyBytes(11),
      clientRefundDelay: 1024,
      refundWithoutServerDelay: 2048,
      nonInteractiveParameters: {
        emulatorPubkey: keyBytes(6),
        receiverPkScript: Uint8Array.from([0x51, 0x20, ...keyBytes(13)]),
        senderPkScript: Uint8Array.from([0x51, 0x20, ...keyBytes(4)]),
      },
    })
      .address('tark', keyBytes(99))
      .encode()
    expect(
      await service.quote({
        paymentHash,
        amountSats: 50_000,
        payoutPubkey,
        refundAddress: foreignServer,
        clientRefundPubkey,
      }),
    ).toEqual({ accepted: false, reason: 'invalid_refund_address' })
  })

  const quoteSwap = async () => {
    const quoted = await service.quote({
      paymentHash: 'ab'.repeat(32),
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!quoted.accepted) throw new Error('expected acceptance')
    return quoted.swap
  }

  it('refuses direct onchain UnifiedHTLC quotes', async () => {
    const request = { paymentHash, amountSats: 50_000, payoutPubkey, refundAddress: REFUND_ADDRESS, clientRefundPubkey }
    expect(await service.quote({ ...request, contractVersion: RFQ_UNIFIED_HTLC_V1 })).toEqual({
      accepted: false,
      reason: 'contract_version_unsupported',
    })
    expect(await deps.store.committedSats()).toBe(0)
  })

  it('quotes both unified legs with the operator boarding floor and refuses an expiring lockup before funding', async () => {
    deps.arkade.boardingExitDelay = 7_776_256
    deps.arkade.delays = deriveUnilateralDelays(605_184)
    const solver = gated()
    const request = { paymentHash, amountSats: 20_898, payoutPubkey, refundAddress: REFUND_ADDRESS, clientRefundPubkey }
    const unifiedHtlc = { payoutPkScript: `5120${payoutPubkey}`, maxNetworkFeeSats: 300 }
    expect(await service.quote({ ...request, contractVersion: RFQ_UNIFIED_HTLC_V1 })).toEqual({
      accepted: false,
      reason: 'contract_version_unsupported',
    })
    const segwitWallet = new OnchainSendSwapService({
      store: deps.store,
      onchain: deps.onchain,
      arkade: deps.arkade,
      limits: { minSats: 1_000, maxSats: 1_000_000 },
      maxExposedSats: 1_000_000,
      totalCommitted: () => deps.store.committedSats(),
      admission: new AdmissionControl(),
      network: 'regtest',
      signer,
      refundDestinationScript: Uint8Array.from([0x00, 0x14, ...new Uint8Array(20).fill(1)]),
      now: clock,
    })
    expect(await segwitWallet.quote({ ...request, contractVersion: RFQ_UNIFIED_HTLC_V1, unifiedHtlc })).toEqual({
      accepted: false,
      reason: 'contract_version_unsupported',
    })
    const greedy = { ...unifiedHtlc, maxNetworkFeeSats: 50_000 }
    expect(await service.quote({ ...request, contractVersion: RFQ_UNIFIED_HTLC_V1, unifiedHtlc: greedy })).toEqual({
      accepted: false,
      reason: 'payout_below_dust',
    })

    const outcome = await solver.quote({ ...request, contractVersion: RFQ_UNIFIED_HTLC_V1, unifiedHtlc })
    if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)
    const row = await deps.store.get(outcome.swap.id)
    expect(row).toMatchObject({ contractVersion: RFQ_UNIFIED_HTLC_V1, emulatorPubkey: null, unifiedHtlc })
    expect(hex.encode(covenantScriptFromRow(covenantRowFor(row)).pkScript)).toBe(row.pkScript)
    expect(row.unifiedHtlc).toMatchObject({ refundDelay: 7_776_256, claimDelay: 7_783_936 })
    expect(row.htlcRefundDelay).toBe(7_776_256)
    expect(row.htlcLocktime).toBe(now + 11_400)
    expect(row.refundLocktime).toBe(now + 7_802_056)
    expect(row.refundWithoutReceiverDelay).toBe(7_802_368)
    expect(onchainRfqQuotePayload(row, outcome.lockupDeadline, 'rfq-1').profile).toMatchObject({
      amount: '20898',
      max_network_fee: '300',
      htlc_refund_delay: 7_776_256,
      htlc_claim_delay: 7_783_936,
      htlc_refund_pk_script: hex.encode(refundDestinationScript),
    })

    deps.outputs.set(row.pkScript, [{ txid: 'lockup', vout: 0, value: request.amountSats, expiresAt: now + 7_805_655 }])
    const refused = await solver.tick(row.id)
    expect(refused).toMatchObject({ state: 'refused', fundingTxid: null })
    expect(refused.failureReason).toContain(`before ${now + 7_805_656}`)
    expect(await solver.refundSweep()).toEqual([row.id])
    const baseline = await solver.quote(request)
    if (!baseline.accepted) throw new Error(`baseline refused: ${baseline.reason}`)
    expect(baseline.swap.onchainAddress).not.toBe(row.onchainAddress)
  })

  it("keeps the client's solo refund shut until the last Arkade claim, however short the base ladder", async () => {
    const swap = await quoteSwap()
    expect(swap.refundWithoutReceiverDelay).toBeGreaterThanOrEqual(arkadeClaimDeadline(swap.htlcLocktime) - now)
    expect([swap.claimDelay, swap.refundDelay]).toEqual([512, 1024])
    expect(hex.encode(covenantScriptFromRow(covenantRowFor(swap)).pkScript)).toBe(swap.pkScript)
    expect(onchainRfqQuotePayload(swap, now + 60, 'rfq-1').profile).toMatchObject({
      refund_without_receiver_delay: swap.refundWithoutReceiverDelay,
    })
  })

  it('leaves a ladder already past the last Arkade claim as the deployment derived it', async () => {
    deps.arkade.delays = deriveUnilateralDelays(MAINNET_EXIT_DELAY)
    const swap = await quoteSwap()
    expect(swap.refundWithoutReceiverDelay).toBe(deps.arkade.delays.unilateralRefundWithoutReceiverDelay)
  })

  // `quote()` reads the committed total, compares it against the
  // cap, and only then inserts. Both reads land before either insert, so both
  // quotes see the same headroom and both take it.
  //
  // The cap here admits exactly ONE 50_000 swap. Sequentially that is what
  // happens; concurrently the solver ends up committed for 100_000 against a
  // 50_000 cap — real money past a bound an operator set deliberately.
  it('admits only one of two concurrent quotes that cannot both fit under the cap', async () => {
    const capped = new OnchainSendSwapService({
      store: deps.store,
      onchain: deps.onchain,
      arkade: deps.arkade,
      limits: { minSats: 1_000, maxSats: 1_000_000 },
      // Room for one 50_000 lockup and not a sat more.
      maxExposedSats: 50_000,
      totalCommitted: () => deps.store.committedSats(),
      admission: new AdmissionControl(),
      network: 'regtest',
      signer,
      refundDestinationScript,
      now: clock,
    })
    const quote = (hash: string) =>
      capped.quote({
        paymentHash: hash,
        amountSats: 50_000,
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      })

    const outcomes = await Promise.all([quote(paymentHash), quote(otherPaymentHash)])

    const accepted = outcomes.filter((outcome) => outcome.accepted)
    expect(accepted).toHaveLength(1)
    expect(outcomes.find((outcome) => !outcome.accepted)?.reason).toBe('provider_at_capacity')
    // The bound that actually matters: what the solver is on the hook for.
    expect(await deps.store.committedSats()).toBeLessThanOrEqual(50_000)
  })

  // The cap is GLOBAL, so the reservation has to be too. This mirrors how
  // `createServices` wires production: separate per-corridor stores, one
  // `totalCommitted` that sums across them, and — the part under test — a
  // single shared AdmissionControl. Give each corridor its own control instead
  // and both admit, because neither can see the other's in-flight quote.
  it('bounds two corridors against ONE cap when they share an admission control', async () => {
    const peer = await buildDeps()
    const shared = new AdmissionControl()
    const totalCommitted = async () => (await deps.store.committedSats()) + (await peer.store.committedSats())

    const corridor = (own: typeof deps, admission: AdmissionControl) =>
      new OnchainSendSwapService({
        store: own.store,
        onchain: own.onchain,
        arkade: own.arkade,
        limits: { minSats: 1_000, maxSats: 1_000_000 },
        maxExposedSats: 50_000,
        totalCommitted,
        admission,
        network: 'regtest',
        signer,
        refundDestinationScript,
        now: clock,
      })

    const quote = (svc: OnchainSendSwapService, hash: string) =>
      svc.quote({
        paymentHash: hash,
        amountSats: 50_000,
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      })

    const shared_outcomes = await Promise.all([
      quote(corridor(deps, shared), paymentHash),
      quote(corridor(peer, shared), otherPaymentHash),
    ])
    expect(shared_outcomes.filter((outcome) => outcome.accepted)).toHaveLength(1)
    expect(await totalCommitted()).toBeLessThanOrEqual(50_000)
  })

  it('quote() persists a row with a derived Arkade lockup and onchain HTLC address', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    expect(outcome.accepted).toBe(true)
    if (outcome.accepted) {
      expect(outcome.swap.state).toBe('quoted')
      expect(outcome.swap.onchainAddress).toMatch(/^tb|^bcrt|^bc/)
    }
  })

  it("derives, persists and rebuilds the lockup on the client's co-signer key", async () => {
    const operator = `02${hex.encode(keyBytes(12))}`
    deps.arkade.cosignerKeyFor = async (requested) => (requested === operator.slice(2) ? operator : null)
    const request = (key: string) => ({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
      emulatorPubkey: key,
    })

    expect(await service.quote(request('cd'.repeat(32)))).toEqual({
      accepted: false,
      reason: 'unsupported_emulator_pubkey',
    })
    const outcome = await service.quote(request(operator.slice(2)))
    expect(outcome.accepted).toBe(true)
    if (!outcome.accepted) return
    const row = covenantRowFor(await deps.store.get(outcome.swap.id))
    expect(row.emulatorPubkey).toBe(operator)
    expect(hex.encode(covenantScriptFromRow(row).pkScript)).toBe(outcome.swap.pkScript)
    expect(hex.encode(covenantScriptFromRow({ ...row, emulatorPubkey }).pkScript)).not.toBe(outcome.swap.pkScript)
  })

  describe('the corridor fee', () => {
    // 100bps plus 50 flat against a 50_000 sat lockup: the client locks
    // 50_000, the solver funds the onchain HTLC with 50_000 - 500 - 50 = 49_450.
    const FEE = { bps: 100, flatSats: 50 }

    const withFee = (
      over: {
        limits?: { minSats: number; maxSats: number }
        fee?: typeof FEE
        feeRate?: () => number | null
      } = {},
    ) =>
      new OnchainSendSwapService({
        store: deps.store,
        onchain: deps.onchain,
        arkade: deps.arkade,
        limits: over.limits ?? { minSats: 1_000, maxSats: 1_000_000 },
        maxExposedSats: 1_000_000,
        totalCommitted: () => deps.store.committedSats(),
        admission: new AdmissionControl(),
        network: 'regtest',
        signer,
        refundDestinationScript,
        now: clock,
        fee: over.fee ?? FEE,
        feeRate: over.feeRate,
      })

    const quoteWithFee = async (amountSats = 50_000, svc = withFee()) =>
      svc.quote({ paymentHash, amountSats, payoutPubkey, refundAddress: REFUND_ADDRESS, clientRefundPubkey })

    it('persists the payout MINUS the fee at quote time', async () => {
      const outcome = await quoteWithFee()
      if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
      expect(outcome.swap.amountSats).toBe(50_000)
      expect(outcome.swap.payoutSats).toBe(49_450)
    })

    it('still gates the CLIENT lockup on the full amount, then funds the HTLC with the payout', async () => {
      const svc = withFee()
      const outcome = await quoteWithFee(50_000, svc)
      if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
      deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
      const row = await svc.tick(outcome.swap.id)
      expect(row.state).toBe('awaiting_claim')
      const funded = await deps.onchain.findOutputs({ address: row.onchainAddress })
      expect(funded).toHaveLength(1)
      expect(funded[0]?.valueSats).toBe(49_450)
    })

    it('refuses fee_consumes_swap when the fee eats the whole amount', async () => {
      // A 2_000-sat flat fee against a 1_000-sat swap leaves a negative
      // payout. Distinct from amount_out_of_range: 1_000 is inside the
      // corridor's range — it just cannot be priced.
      const outcome = await quoteWithFee(1_000, withFee({ fee: { bps: 0, flatSats: 2_000 } }))
      expect(outcome).toEqual({ accepted: false, reason: 'fee_consumes_swap' })
    })

    it('refuses payout_below_dust when the payout cannot buy a spendable HTLC', async () => {
      // 1_000 - 800 = 200 sats of payout: priced, but below the 330-sat
      // taproot dust floor the claim/refund spends already refuse at.
      const outcome = await quoteWithFee(1_000, withFee({ fee: { bps: 0, flatSats: 800 } }))
      expect(outcome).toEqual({ accepted: false, reason: 'payout_below_dust' })
      // The floor applies at zero fee too — a deployment that narrows its
      // minimum under the dust line gets the same refusal, not a dust HTLC.
      const zeroFee = await quoteWithFee(
        200,
        withFee({ limits: { minSats: 100, maxSats: 1_000_000 }, fee: { bps: 0, flatSats: 0 } }),
      )
      expect(zeroFee).toEqual({ accepted: false, reason: 'payout_below_dust' })
    })

    it('refuses a payout that clears dust but could not pay for its own refund', async () => {
      const svc = withFee({
        limits: { minSats: 100, maxSats: 1_000_000 },
        fee: { bps: 0, flatSats: 0 },
        feeRate: () => 5,
      })
      const ask = (amountSats: number, hash: string) =>
        svc.quote({ paymentHash: hash, amountSats, payoutPubkey, refundAddress: REFUND_ADDRESS, clientRefundPubkey })
      const floor = ONCHAIN_DUST_SATS + REFUND_VSIZE * 5

      expect(await ask(floor - 1, paymentHash)).toEqual({ accepted: false, reason: 'payout_below_dust' })
      expect((await ask(floor, otherPaymentHash)).accepted).toBe(true)
    })

    it('reserves the relay minimum when no rate has been sampled', async () => {
      const floor = ONCHAIN_DUST_SATS + REFUND_VSIZE
      for (const feeRate of [undefined, () => null]) {
        const svc = withFee({ limits: { minSats: 100, maxSats: 1_000_000 }, fee: { bps: 0, flatSats: 0 }, feeRate })
        expect(await quoteWithFee(floor - 1, svc)).toEqual({ accepted: false, reason: 'payout_below_dust' })
      }
    })

    it('charges nothing when the fee is free, exactly as before it existed', async () => {
      const outcome = await service.quote({
        paymentHash,
        amountSats: 50_000,
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      })
      if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
      expect(outcome.swap.payoutSats).toBe(outcome.swap.amountSats)
    })

    it('exact-out: the client locks the solved give, the HTLC carries exactly the requested payout', async () => {
      const svc = withFee()
      const outcome = await svc.quote({
        paymentHash,
        amountSats: 49_450,
        amountSide: 'to',
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      })
      if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
      expect(outcome.swap.amountSats).toBe(50_000)
      expect(outcome.swap.payoutSats).toBe(49_450)
      // And the funding path delivers exactly that: the client locks 50_000…
      deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
      const row = await svc.tick(outcome.swap.id)
      expect(row.state).toBe('awaiting_claim')
      const funded = await deps.onchain.findOutputs({ address: row.onchainAddress })
      expect(funded[0]?.valueSats).toBe(49_450)
    })

    it('exact-out: a sub-dust payout is refused on this side too', async () => {
      const outcome = await withFee({
        limits: { minSats: 100, maxSats: 1_000_000 },
        fee: { bps: 0, flatSats: 0 },
      }).quote({
        paymentHash,
        amountSats: 200,
        amountSide: 'to',
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      })
      expect(outcome).toEqual({ accepted: false, reason: 'payout_below_dust' })
    })
  })

  it('refuses a hash that is live in ANOTHER corridor’s store', async () => {
    // Each corridor's own duplicate check sees only its own table; a hash
    // live anywhere else is spoken for just the same.
    const crossChecked = new OnchainSendSwapService({
      store: deps.store,
      onchain: deps.onchain,
      arkade: deps.arkade,
      limits: { minSats: 1_000, maxSats: 1_000_000 },
      maxExposedSats: 1_000_000,
      totalCommitted: () => deps.store.committedSats(),
      admission: new AdmissionControl(),
      network: 'regtest',
      signer,
      refundDestinationScript,
      now: clock,
      peerStores: [{ findLiveByPaymentHash: async () => ({ id: 'other-corridor-row' }) }],
    })
    const outcome = await crossChecked.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    expect(outcome).toEqual({ accepted: false, reason: 'duplicate_swap' })
  })

  it('lets a non-constraint failure whose message says UNIQUE surface', async () => {
    deps.store.insertQuote = async () => {
      throw new TypeError('UNIQUE quote construction failed')
    }
    await expect(
      service.quote({
        paymentHash,
        amountSats: 50_000,
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      }),
    ).rejects.toThrow(TypeError)
  })

  it('observes the Arkade lockup and records its txid/vout/value on the funded transition', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    // tick() chains through every step that can proceed without waiting (the
    // fake onchain backend resolves fund() instantly) — same documented
    // behavior as the Lightning leg's orchestrator ("a fully-ready swap goes
    // quoted -> claimed in a single call"). It does NOT stop at 'funded'.
    const row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')
    expect(row.onchainLockupTxid).toBe('lockup-tx')
    expect(row.onchainLockupVout).toBe(0)
    expect(row.onchainLockupValue).toBe(50_000)
  })

  it('refuses a lockup funded in more pieces than one claim can spend, before funding L1', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    const pieces = MAX_LOCKUP_SPEND_INPUTS + 1
    deps.outputs.set(
      outcome.swap.pkScript,
      Array.from({ length: pieces }, (_, vout) => ({ txid: 'lockup-tx', vout, value: 50_000 / 50 })).concat([
        { txid: 'lockup-tx', vout: pieces, value: 50_000 - (pieces * 50_000) / 50 },
      ]),
    )

    const row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('refused')
    expect(row.fundingTxid).toBeNull()
  })

  it('keeps refunding an over-limit lockup until every piece is back', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    const pieces = MAX_LOCKUP_SPEND_INPUTS + 1
    const lockups = Array.from({ length: pieces }, (_, vout) => ({ txid: 'lockup-tx', vout, value: 1_000 }))
    lockups.push({ txid: 'lockup-tx', vout: pieces, value: 50_000 - pieces * 1_000 })
    deps.outputs.set(outcome.swap.pkScript, lockups)
    expect((await service.tick(outcome.swap.id)).state).toBe('refused')

    expect(await service.refundSweep()).toEqual([outcome.swap.id])
    expect((await deps.store.get(outcome.swap.id)).refundOutcome).toBeNull()
    deps.outputs.set(outcome.swap.pkScript, lockups.slice(MAX_LOCKUP_SPEND_INPUTS))
    expect(await service.refundSweep()).toEqual([outcome.swap.id])
    expect((await deps.store.get(outcome.swap.id)).refundOutcome).toBe('pushed')
  })

  it('keeps refunding a lockup whose refund had to leave a near-expiry output behind', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [
      { txid: 'lockup-tx', vout: 0, value: 50_000 },
      { txid: 'lockup-tx', vout: 1, value: 10_000, expiresAt: now + 60 },
    ])
    expect((await service.tick(outcome.swap.id)).state).toBe('refused')

    expect(await service.refundSweep()).toEqual([outcome.swap.id])
    expect((await deps.store.get(outcome.swap.id)).refundOutcome).toBeNull()
  })

  // Regtest is exempt from the lockup-expiry gate, so these go through a network that is not.
  const gated = () =>
    new OnchainSendSwapService({
      store: deps.store,
      onchain: deps.onchain,
      arkade: deps.arkade,
      limits: { minSats: 1_000, maxSats: 1_000_000 },
      maxExposedSats: 1_000_000,
      totalCommitted: () => deps.store.committedSats(),
      admission: new AdmissionControl(),
      network: 'mutinynet',
      signer,
      refundDestinationScript,
      now: clock,
    })

  const quoteThenFund = async (svc: OnchainSendSwapService, expiry: (deadline: number) => number | undefined) => {
    const outcome = await svc.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    const expiresAt = expiry(lockupExpiryFloor(outcome.swap.htlcLocktime))
    deps.outputs.set(outcome.swap.pkScript, [
      { txid: 'lockup-tx', vout: 0, value: 50_000, ...(expiresAt === undefined ? {} : { expiresAt }) },
    ])
    return svc.tick(outcome.swap.id)
  }

  it('refuses a lockup whose batch expires before the solver could still need to claim it', async () => {
    const funds: string[] = []
    const fund = deps.onchain.fund.bind(deps.onchain)
    deps.onchain.fund = async (params) => {
      funds.push(params.address)
      return fund(params)
    }

    const row = await quoteThenFund(gated(), (deadline) => deadline - 1)

    expect(row.state).toBe('refused')
    expect(row.failureReason).toMatch(/lockup expires at \d+, before \d+/)
    expect(funds).toEqual([])
    expect(row.fundingTxid).toBeNull()
  })

  it.each([
    ['expires exactly at the floor', (deadline: number) => deadline],
    ['outlives the deadline', (deadline: number) => deadline + 86_400],
    ['carries no expiry at all', () => undefined],
  ])('still adopts a lockup that %s', async (_case, expiry) => {
    expect((await quoteThenFund(gated(), expiry)).state).toBe('awaiting_claim')
  })

  it('leaves the gate off on regtest, where the stack expires batches sooner than any claim deadline', async () => {
    expect((await quoteThenFund(service, (deadline) => deadline - 1)).state).toBe('awaiting_claim')
  })

  it('drives funded -> funding_onchain -> awaiting_claim once the onchain HTLC is funded', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    const row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')
    expect(row.fundingTxid).toBeTruthy()
  })

  it('funds the onchain HTLC at the corridor-sampled fee rate, not the wallet default', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    const row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')
    // Not the wallet's own default: the funding goes out at the rate the corridor sampled.
    expect(deps.onchain.signFundingFeeRate).toBe(await deps.onchain.estimateFeeRate())
  })

  it('alerts the operator when the funding broadcast stays unconfirmed with no one able to claim', async () => {
    const errors: { id: string; error: unknown }[] = []
    const alerting = new OnchainSendSwapService({
      store: deps.store,
      onchain: deps.onchain,
      arkade: deps.arkade,
      limits: { minSats: 1_000, maxSats: 1_000_000 },
      maxExposedSats: 1_000_000,
      totalCommitted: () => deps.store.committedSats(),
      admission: new AdmissionControl(),
      network: 'regtest',
      signer,
      refundDestinationScript,
      now: clock,
    })
    alerting.onTickError = (id, error) => errors.push({ id, error })
    const outcome = await alerting.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    const funded = await alerting.tick(outcome.swap.id)
    expect(funded.state).toBe('awaiting_claim')

    // Funding stuck in the mempool, no claim, past the alert threshold but far from htlc_locktime.
    now = funded.fundStartedAt! + 20 * 60 + 1
    const row = await alerting.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')
    expect(errors).toHaveLength(1)
    const message = String((errors[0]?.error as Error).message)
    expect(message).toContain('unconfirmed')
    // The double-loss boundary is refund_locktime, not htlc_locktime — the operator must act before it.
    expect(message).toContain(`refund_locktime ${row.refundLocktime}`)
  })

  const fundedPastStuckThreshold = async () => {
    const errors: { id: string; error: unknown }[] = []
    const alerting = new OnchainSendSwapService({
      store: deps.store,
      onchain: deps.onchain,
      arkade: deps.arkade,
      limits: { minSats: 1_000, maxSats: 1_000_000 },
      maxExposedSats: 1_000_000,
      totalCommitted: () => deps.store.committedSats(),
      admission: new AdmissionControl(),
      network: 'regtest',
      signer,
      refundDestinationScript,
      now: clock,
    })
    alerting.onTickError = (id, error) => errors.push({ id, error })
    const outcome = await alerting.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    const funded = await alerting.tick(outcome.swap.id)
    now = funded.fundStartedAt! + 20 * 60 + 1
    return { alerting, errors, id: outcome.swap.id }
  }

  it('does not alert once the funding has confirmed and the client simply has not claimed yet', async () => {
    const { alerting, errors, id } = await fundedPastStuckThreshold()
    deps.onchain.mineBlocks(1)
    await alerting.tick(id)
    expect(errors).toHaveLength(0)
  })

  it('re-alerts on every tick while the funding stays stuck', async () => {
    const { alerting, errors, id } = await fundedPastStuckThreshold()
    await alerting.tick(id)
    await alerting.tick(id)
    expect(errors).toHaveLength(2)
  })

  it('does not fund the onchain HTLC twice when the process dies between the broadcast and the persist', async () => {
    // The crash-safety hole this guards: the funding broadcast is a real,
    // irreversible transaction and THEN the process dies (or the store write
    // fails) before funding_txid reaches disk. findRecoverable() hands the row
    // straight back in funding_onchain with a null txid — which, from the row
    // alone, is indistinguishable from "the broadcast never went out" — and a
    // blind resubmit pays the same HTLC a SECOND time out of the solver's own
    // pocket, unrecoverably. The Lightning leg closes this with LND's own
    // idempotency key (orchestrator.ts's whenPaying); an onchain send has no
    // equivalent on any rail, so the only guard left is asking the chain what
    // already happened.
    //
    // fundingVout 2, not 0: the recovered vout must be read off the discovered
    // output, and a fake that always funds at 0 cannot tell that apart from a
    // vout quietly defaulted to 0.
    const localDeps = await buildDeps(2)
    const localService = new OnchainSendSwapService({
      store: localDeps.store,
      onchain: localDeps.onchain,
      arkade: localDeps.arkade,
      limits: { minSats: 1_000, maxSats: 1_000_000 },
      maxExposedSats: 1_000_000,
      totalCommitted: () => deps.store.committedSats(),
      admission: new AdmissionControl(),
      network: 'regtest',
      signer,
      refundDestinationScript,
      now: clock,
    })

    const outcome = await localService.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    localDeps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])

    const funded: { txid: string; vout: number }[] = []
    const originalSign = localDeps.onchain.signFunding.bind(localDeps.onchain)
    localDeps.onchain.signFunding = async (params) => {
      const result = await originalSign(params)
      funded.push(result)
      return result
    }

    // Kill the persist, not the broadcast: the funding goes out for real and its output
    // lands on the fake chain, then the transition that would have recorded it
    // throws. That is precisely the window the money is exposed in.
    const originalTransition = localDeps.store.transition.bind(localDeps.store)
    localDeps.store.transition = async (
      id: string,
      from: OnchainSendSwapState,
      to: OnchainSendSwapState,
      fields: Partial<Record<string, unknown>> = {},
    ) => {
      if (from === 'funding_onchain' && to === 'awaiting_claim') throw new Error('simulated crash after broadcast')
      return originalTransition(id, from, to, fields)
    }
    await expect(localService.tick(outcome.swap.id)).rejects.toThrow('simulated crash after broadcast')

    let row = await localDeps.store.get(outcome.swap.id)
    expect(row.state).toBe('funding_onchain')
    expect(row.fundingTxid).toBeNull() // the sats moved; the disk has no idea
    expect(funded).toHaveLength(1)

    // Restart. The sweep picks the row back up exactly the way tickAll() does.
    localDeps.store.transition = originalTransition
    expect((await localDeps.store.findRecoverable()).map((r) => r.id)).toContain(outcome.swap.id)

    row = await localService.tick(outcome.swap.id)
    expect(funded).toHaveLength(1) // 2 is the bug: a second, unrecoverable broadcast
    expect(await localDeps.onchain.findOutputs({ address: row.onchainAddress })).toHaveLength(1)
    expect(row.state).toBe('awaiting_claim')
    expect(row.fundingTxid).toBe(funded[0]?.txid) // the first broadcast, adopted
    expect(row.fundingVout).toBe(2)
  })

  /**
   * TWO WORKERS, one row, one broadcast — send side.
   *
   * Two SERVICE INSTANCES on one store, because that is the only way to reach
   * it: `tick()`'s `inFlight` set makes a second tick on the SAME instance
   * return before `submitFunding`, so racing one instance against itself
   * exercises that set and nothing else. `inFlight` is per-process and is
   * exactly what a second worker, a restart, or the Go rewrite removes.
   *
   * Without the lease both instances reach `onchain.signFunding` and both broadcast an
   * L1 payment to the client's HTLC address, from different UTXOs, because coin
   * selection is per-process. The compare-and-swap on `state` afterwards gates
   * RECORDING, not spending.
   */
  it('two workers on one store broadcast the funding ONCE, not twice', async () => {
    const second = new OnchainSendSwapService({
      store: deps.store,
      onchain: deps.onchain,
      arkade: deps.arkade,
      limits: { minSats: 1_000, maxSats: 1_000_000 },
      maxExposedSats: 1_000_000,
      totalCommitted: () => deps.store.committedSats(),
      admission: new AdmissionControl(),
      network: 'regtest',
      signer,
      refundDestinationScript,
      now: clock,
    })

    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])

    // Hand-placed AT the funding step, and this is load-bearing. Racing from
    // `quoted` proves nothing: the state compare-and-swap on the FIRST
    // transition already serialises the two, so the loser leaves its step loop
    // long before `submitFunding`. Only workers that both arrive at the fund
    // itself can reproduce the double broadcast — the mutation confirms it,
    // since an earlier version of this test passed with the lease removed.
    await deps.store.transition(outcome.swap.id, 'quoted', 'funded', {})
    await deps.store.transition(outcome.swap.id, 'funded', 'funding_onchain', {})

    const funded: string[] = []
    const originalSign = deps.onchain.signFunding.bind(deps.onchain)
    deps.onchain.signFunding = async (params) => {
      funded.push(params.address)
      return originalSign(params)
    }

    // Started together, deliberately not awaited in turn: awaiting the first
    // would let it reach `awaiting_claim`, and the second would then find
    // nothing to do — the path that already worked and proves nothing.
    await Promise.all([service.tick(outcome.swap.id), second.tick(outcome.swap.id)])

    expect(funded).toHaveLength(1)
    expect((await deps.store.get(outcome.swap.id)).state).toBe('awaiting_claim')
  })

  it('does not broadcast a fresh funding once the claim window closes while it is being signed', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    const signForReal = deps.onchain.signFunding.bind(deps.onchain)
    deps.onchain.signFunding = async (params) => {
      now =
        outcome.swap.htlcLocktime -
        (outcome.swap.minConfirmations * ONCHAIN_SECONDS_PER_BLOCK + ONCHAIN_CLAIM_MARGIN_SECONDS)
      return signForReal(params)
    }

    const row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('refused')
    expect(await deps.onchain.findOutputs({ address: row.onchainAddress })).toHaveLength(0)
  })

  describe('refusing before anything is broadcast', () => {
    const lockedQuote = async (svc: OnchainSendSwapService = service) => {
      const outcome = await svc.quote({
        paymentHash,
        amountSats: 50_000,
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      })
      if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
      deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
      const fund = vi.spyOn(deps.onchain, 'signFunding')
      return { swap: outcome.swap, fund }
    }

    const expectRefusedUnfunded = async (id: string, reason: string, fund: { mock: { calls: unknown[] } }) => {
      const row = await deps.store.get(id)
      expect(row.state).toBe('refused')
      expect(row.failureReason).toContain(reason)
      expect(fund.mock.calls).toHaveLength(0)
      expect((await deps.store.findRefundable(now)).map((r) => r.id)).toContain(id)
    }

    it('refuses a swap whose provider key rotated since the quote', async () => {
      const { swap, fund } = await lockedQuote()
      deps.arkade.providerPubkey = hex.encode(keyBytes(42))
      await service.tick(swap.id)
      await expectRefusedUnfunded(swap.id, 'provider key rotated', fund)
    })

    it('refuses when the lockup is gone by the read taken after the lease', async () => {
      const { swap, fund } = await lockedQuote()
      const full = deps.outputs.get(swap.pkScript)!
      vi.spyOn(deps.arkade, 'findLockups')
        .mockResolvedValueOnce(full)
        .mockResolvedValueOnce(full)
        .mockResolvedValueOnce([])
      await service.tick(swap.id)
      await expectRefusedUnfunded(swap.id, 'lockup holds 0 of 50000 sats', fund)
      expect((await deps.store.get(swap.id)).fundStartedAt).toBeNull()
    })

    it('keeps a recovery pass out between the funding entry and the lease', async () => {
      const { swap, fund } = await lockedQuote()
      const second = new OnchainSendSwapService({
        store: deps.store,
        onchain: deps.onchain,
        arkade: deps.arkade,
        limits: { minSats: 1_000, maxSats: 1_000_000 },
        maxExposedSats: 1_000_000,
        totalCommitted: () => deps.store.committedSats(),
        admission: new AdmissionControl(),
        network: 'regtest',
        signer,
        refundDestinationScript,
        now: clock,
      })
      const get = deps.store.get.bind(deps.store)
      let fundedBySecond: number | null = null
      vi.spyOn(deps.store, 'get').mockImplementation(async (id) => {
        const row = await get(id)
        if (row.state === 'funding_onchain' && fundedBySecond === null) {
          fundedBySecond = -1
          await second.tick(id)
          fundedBySecond = fund.mock.calls.length
        }
        return row
      })
      await service.tick(swap.id)
      expect(fundedBySecond).toBe(0)
      expect(fund.mock.calls).toHaveLength(1)
    })

    it('refuses when the funding window closes between the decision and the lease', async () => {
      const gated = new OnchainSendSwapService({
        store: deps.store,
        onchain: deps.onchain,
        arkade: deps.arkade,
        limits: { minSats: 1_000, maxSats: 1_000_000 },
        maxExposedSats: 1_000_000,
        totalCommitted: () => deps.store.committedSats(),
        admission: new AdmissionControl(),
        network: 'regtest',
        signer,
        refundDestinationScript,
        approvalGate: async () => {
          now = (await deps.store.get(swap.id)).htlcLocktime
          return { proceed: true }
        },
        now: clock,
      })
      const { swap, fund } = await lockedQuote(gated)
      await gated.tick(swap.id)
      expect((await deps.store.get(swap.id)).state).toBe('refused')
      expect(fund.mock.calls).toHaveLength(0)
    })
  })

  /** Mutinynet: 82 minutes in `funding_onchain`, `funding_txid` null, every tick's fund failing. */
  describe('a fund that keeps failing', () => {
    const claimWindow = (row: OnchainSendSwapRow) =>
      row.minConfirmations * ONCHAIN_SECONDS_PER_BLOCK + ONCHAIN_CLAIM_MARGIN_SECONDS

    const stalled = async () => {
      const outcome = await service.quote({
        paymentHash,
        amountSats: 50_000,
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      })
      if (!outcome.accepted) throw new Error('expected acceptance')
      deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
      await deps.store.transition(outcome.swap.id, 'quoted', 'funded', {})
      await deps.store.transition(outcome.swap.id, 'funded', 'funding_onchain', {})
      const fundForReal = deps.onchain.fund.bind(deps.onchain)
      const signForReal = deps.onchain.signFunding.bind(deps.onchain)
      const attempts: string[] = []
      deps.onchain.signFunding = async (params) => {
        attempts.push(params.address)
        throw new Error('insufficient funds: 0 sat available')
      }
      return { row: await deps.store.get(outcome.swap.id), attempts, fundForReal, signForReal }
    }

    it('retries while the client could still claim what would be funded', async () => {
      const { row, attempts } = await stalled()
      now = row.htlcLocktime - claimWindow(row) - 1
      await expect(service.tick(row.id)).rejects.toThrow('insufficient funds')
      expect(attempts).toHaveLength(1)
      expect((await deps.store.get(row.id)).state).toBe('funding_onchain')
    })

    it('re-reads the lockup before a retry, and parks the row once it has gone', async () => {
      const { row, attempts, signForReal } = await stalled()
      await expect(service.tick(row.id)).rejects.toThrow('insufficient funds')
      deps.outputs.delete(row.pkScript)
      deps.onchain.signFunding = signForReal
      const parked = await service.tick(row.id)
      expect(attempts).toHaveLength(1)
      expect(parked.state).toBe('stuck')
      expect(parked.failureReason).toContain('lockup holds 0 of 50000 sats')
      expect(await deps.onchain.findOutputs({ address: row.onchainAddress })).toHaveLength(0)
    })

    it('hands the lease back when that lockup read fails, so the next tick still funds', async () => {
      const { row, signForReal } = await stalled()
      deps.onchain.signFunding = signForReal
      vi.spyOn(deps.arkade, 'findLockups').mockRejectedValueOnce(new Error('indexer 429'))
      await expect(service.tick(row.id)).rejects.toThrow('indexer 429')
      expect((await service.tick(row.id)).state).toBe('awaiting_claim')
    })

    it('stops attempting once the L1 claim window is gone, and parks the row', async () => {
      const { row, attempts } = await stalled()
      now = row.htlcLocktime - claimWindow(row)
      const parked = await service.tick(row.id)
      expect(attempts).toHaveLength(0)
      expect(parked.state).toBe('stuck')
      expect(parked.failureReason).toContain(String(row.htlcLocktime))
      expect(now).toBeLessThan(row.htlcLocktime)
    })

    it('leaves the arkade lockup untouched and records no outcome against it', async () => {
      const { row } = await stalled()
      now = row.htlcLocktime - claimWindow(row)
      const parked = await service.tick(row.id)
      expect(parked.refundOutcome).toBeNull()
      expect(parked.refundArkTxid).toBeNull()
      expect(parked.claimArkTxid).toBeNull()
      expect(parked.fundingTxid).toBeNull()
      expect(parked.failureReason).toContain(String(row.refundLocktime))
      expect(deps.outputs.get(row.pkScript)).toHaveLength(1)
    })

    it('stays parked instead of being re-driven by the next sweep', async () => {
      const { row, attempts } = await stalled()
      now = row.htlcLocktime - claimWindow(row)
      await service.tick(row.id)
      expect((await deps.store.findRecoverable()).map((r) => r.id)).not.toContain(row.id)
      expect(await service.tickAll()).toEqual([])
      expect(attempts).toHaveLength(0)
    })

    const secondWorker = (claimCollateral?: ClaimCollateral) =>
      new OnchainSendSwapService({
        store: deps.store,
        onchain: deps.onchain,
        arkade: deps.arkade,
        claimCollateral,
        limits: { minSats: 1_000, maxSats: 1_000_000 },
        maxExposedSats: 1_000_000,
        totalCommitted: () => deps.store.committedSats(),
        admission: new AdmissionControl(),
        network: 'regtest',
        signer,
        refundDestinationScript,
        now: clock,
      })

    /** A first worker holding the lease inside `signFunding` until `release()`. */
    const signingHeld = async ({ row, signForReal }: Awaited<ReturnType<typeof stalled>>) => {
      let entered!: () => void
      let release!: () => void
      const inSign = new Promise<void>((resolve) => (entered = resolve))
      const held = new Promise<void>((resolve) => (release = resolve))
      deps.onchain.signFunding = async (params) => {
        entered()
        await held
        return signForReal(params)
      }
      const first = service.tick(row.id)
      await inSign
      deps.onchain.signFunding = signForReal
      return { row, first, release }
    }

    /** Two instances because `tick()`'s `inFlight` set hides this within one. */
    it('does not park a row another worker holds a live lease on, deadline or not', async () => {
      const stall = await stalled()
      const { row } = stall
      now = row.htlcLocktime - claimWindow(row) - 60
      const { first, release } = await signingHeld(stall)
      now += 60

      await secondWorker().tick(row.id)
      expect((await deps.store.get(row.id)).state).toBe('funding_onchain')

      release()
      await first
      const settled = await deps.store.get(row.id)
      expect(settled.state).toBe('awaiting_claim')
      expect(settled.fundingTxid).toBeTruthy()
    })

    it('takes over a lease its holder left behind once the lease is older than its TTL', async () => {
      const { row, signForReal } = await stalled()
      deps.onchain.signFunding = signForReal
      await deps.driver.run('UPDATE send_onchain_swap SET fund_started_at = ? WHERE id = ?', [now, row.id])

      now += FUND_LEASE_TTL_SECONDS - 1
      expect((await service.tick(row.id)).state).toBe('funding_onchain')
      now += 1
      const funded = await service.tick(row.id)
      expect(funded.state).toBe('awaiting_claim')
      expect(await deps.onchain.findOutputs({ address: row.onchainAddress })).toHaveLength(1)
    })

    it('never broadcasts a funding it signed after another worker recorded its own', async () => {
      const { row, first, release } = await signingHeld(await stalled())
      now += FUND_LEASE_TTL_SECONDS
      // The second worker's funding goes out and it dies before the move out of funding_onchain.
      vi.spyOn(deps.store, 'transition').mockRejectedValueOnce(new Error('simulated crash after broadcast'))
      await expect(secondWorker().tick(row.id)).rejects.toThrow('simulated crash after broadcast')
      const [paid] = await deps.onchain.findOutputs({ address: row.onchainAddress })

      release()
      await first
      expect(await deps.onchain.findOutputs({ address: row.onchainAddress })).toHaveLength(1)
      expect((await service.tick(row.id)).fundingTxid).toBe(paid!.txid)
    })

    it('does not refuse over a funding another worker recorded after its lease expired', async () => {
      const outcome = await service.quote({
        paymentHash,
        amountSats: 50_000,
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      })
      if (!outcome.accepted) throw new Error('expected acceptance')
      const full = [{ txid: 'lockup-tx', vout: 0, value: 50_000 }]
      deps.outputs.set(outcome.swap.pkScript, full)
      await deps.store.transition(outcome.swap.id, 'quoted', 'funded', {})

      // The fresh worker's re-read after the lease stalls, and comes back to a lockup that has gone.
      let reread!: () => void
      let goneNow!: (outputs: typeof full) => void
      const stalledRead = new Promise<void>((resolve) => (reread = resolve))
      const gone = new Promise<typeof full>((resolve) => (goneNow = resolve))
      vi.spyOn(deps.arkade, 'findLockups')
        .mockResolvedValueOnce(full)
        .mockImplementationOnce(async () => (reread(), gone))
      const first = service.tick(outcome.swap.id)
      await stalledRead

      // Past the TTL a second worker takes the lease and records its funding, then broadcasts it once the refusal lands.
      now += FUND_LEASE_TTL_SECONDS
      let refused!: () => void
      const afterRefusal = new Promise<void>((resolve) => (refused = resolve))
      const broadcast = deps.onchain.broadcastRaw.bind(deps.onchain)
      vi.spyOn(deps.onchain, 'broadcastRaw').mockImplementationOnce(async (tx) => (await afterRefusal, broadcast(tx)))
      const second = secondWorker().tick(outcome.swap.id)
      await vi.waitFor(async () => expect((await deps.store.get(outcome.swap.id)).fundingTx).toBeTruthy())

      goneNow([])
      await first
      refused()
      await second
      const row = await deps.store.get(outcome.swap.id)
      expect(await deps.onchain.findOutputs({ address: row.onchainAddress })).toHaveLength(1)
      expect(row.state).toBe('awaiting_claim')
    })

    it('resends the funding it recorded when the broadcast never went out, signing nothing new', async () => {
      const { row, signForReal } = await stalled()
      deps.onchain.signFunding = signForReal
      vi.spyOn(deps.onchain, 'broadcastRaw').mockRejectedValueOnce(new Error('ECONNRESET'))
      await expect(service.tick(row.id)).rejects.toThrow('ECONNRESET')
      const recorded = await deps.store.get(row.id)
      expect(recorded.fundingTx).toBeTruthy()

      const signs = vi.spyOn(deps.onchain, 'signFunding')
      const funded = await service.tick(row.id)
      expect(signs.mock.calls).toHaveLength(0)
      expect(funded.state).toBe('awaiting_claim')
      expect(await deps.onchain.findOutputs({ address: row.onchainAddress })).toHaveLength(1)
    })

    it('parks an unrecorded payout when the lockup is assigned elsewhere', async () => {
      const { row, attempts } = await stalled()
      const denied = secondWorker(async () => false)
      const parked = await denied.tick(row.id)
      expect(parked.state).toBe('stuck')
      expect(parked.failureReason).toBe(COLLATERAL_ALREADY_ASSIGNED)
      expect(parked.fundingTxid).toBeNull()
      expect(attempts).toHaveLength(0)
      expect(await denied.tickAll()).toEqual([])
      expect(await denied.refundSweep()).toEqual([])
    })

    it('keeps the signed transaction for recovery when its payout is held', async () => {
      const { row, signForReal } = await stalled()
      deps.onchain.signFunding = signForReal
      const broadcast = vi.spyOn(deps.onchain, 'broadcastRaw').mockRejectedValueOnce(new Error('ECONNRESET'))
      await expect(service.tick(row.id)).rejects.toThrow('ECONNRESET')
      const journaled = await deps.store.get(row.id)

      const parked = await secondWorker(async () => false).tick(row.id)
      const tx = Transaction.fromRaw(hex.decode(journaled.fundingTx!), {
        allowUnknownInputs: true,
        allowUnknownOutputs: true,
      })
      expect(parked.state).toBe('stuck')
      expect(parked.failureReason).toContain(COLLATERAL_ALREADY_ASSIGNED)
      expect(parked.fundingTx).toBe(journaled.fundingTx)
      expect(parked.fundingTxid).toBe(tx.id)
      expect(parked.fundingVout).toBe(0)
      expect(broadcast).toHaveBeenCalledTimes(1)
    })

    it.each([
      { ownsCollateral: false, reason: 'ownership denial' },
      { ownsCollateral: true, reason: 'lockup shortfall' },
    ])('preserves a concurrent funding record after $reason', async ({ ownsCollateral }) => {
      const { row, signForReal } = await stalled()
      const signed = await signForReal({
        address: row.onchainAddress,
        amountSats: row.payoutSats,
        feeRateSatPerVbyte: 1,
      })
      vi.spyOn(deps.arkade, 'findLockups').mockResolvedValue([])
      const recovering = secondWorker(
        vi
          .fn<ClaimCollateral>()
          .mockImplementationOnce(async () => {
            expect(await deps.store.recordFundingTx(row.id, signed.tx)).toBe(true)
            return ownsCollateral
          })
          .mockResolvedValue(ownsCollateral),
      )

      expect((await recovering.tick(row.id)).state).toBe('funding_onchain')
      const parked = await recovering.tick(row.id)
      expect(parked.state).toBe('stuck')
      expect(parked.fundingTx).toBe(signed.tx)
      expect(parked.fundingTxid).toBe(signed.txid)
      const failure = ownsCollateral ? 'lockup holds 0 of' : COLLATERAL_ALREADY_ASSIGNED
      expect(parked.failureReason).toContain(failure)
    })

    it('recovers the outpoint of a known payout after an interrupted journal update', async () => {
      const { row, signForReal } = await stalled()
      deps.onchain.signFunding = signForReal
      const broadcast = vi.spyOn(deps.onchain, 'broadcastRaw')
      vi.spyOn(deps.store, 'transition').mockRejectedValueOnce(new Error('journal unavailable'))
      await expect(service.tick(row.id)).rejects.toThrow('journal unavailable')
      const [paid] = await deps.onchain.findOutputs({ address: row.onchainAddress })

      const denied = secondWorker(async () => false)
      const recovered = await denied.tick(row.id)
      expect(recovered.state).toBe('awaiting_claim')
      expect(recovered.fundingTxid).toBe(paid!.txid)
      expect(recovered.fundingVout).toBe(paid!.vout)
      expect(broadcast).toHaveBeenCalledTimes(1)
      await expect(denied.refundNow(row.id)).rejects.toThrow(COLLATERAL_ALREADY_ASSIGNED)
    })

    it('parks a recorded funding no chain has seen once the gates have closed, broadcasting nothing', async () => {
      const { row, signForReal } = await stalled()
      deps.onchain.signFunding = signForReal
      vi.spyOn(deps.onchain, 'broadcastRaw').mockRejectedValueOnce(new Error('ECONNRESET'))
      await expect(service.tick(row.id)).rejects.toThrow('ECONNRESET')

      now = row.htlcLocktime - claimWindow(row)
      const parked = await service.tick(row.id)
      expect(parked.state).toBe('stuck')
      expect(parked.failureReason).toContain('was never seen on chain')
      expect(await deps.onchain.findOutputs({ address: row.onchainAddress })).toHaveLength(0)
    })

    it('keeps the funding outpoint on a recorded funding it parks, so that leg can still be reclaimed', async () => {
      const { row, signForReal } = await stalled()
      deps.onchain.signFunding = signForReal
      vi.spyOn(deps.onchain, 'broadcastRaw').mockRejectedValueOnce(new Error('ECONNRESET'))
      await expect(service.tick(row.id)).rejects.toThrow('ECONNRESET')

      now = row.htlcLocktime - claimWindow(row)
      const parked = await service.tick(row.id)
      expect(parked.state).toBe('stuck')
      const recorded = Transaction.fromRaw(hex.decode(parked.fundingTx!), {
        allowUnknownInputs: true,
        allowUnknownOutputs: true,
      })
      expect(parked.fundingTxid).toBe(recorded.id)
      expect(parked.fundingVout).toBe(0)
    })

    /**
     * The deadline runs AFTER the recovery read. Parking a funding that really
     * went out would lose the outpoint `reclaimOnchainHtlc` needs.
     */
    it('adopts a funding that DID go out rather than parking it, deadline or not', async () => {
      const { row, attempts, fundForReal } = await stalled()
      const paid = await fundForReal({
        address: row.onchainAddress,
        amountSats: row.payoutSats,
        idempotencyKey: `onchain-swap-${row.id}`,
      })
      now = row.htlcLocktime - claimWindow(row)
      const adopted = await service.tick(row.id)
      expect(adopted.state).toBe('awaiting_claim')
      expect(adopted.fundingTxid).toBe(paid.txid)
      expect(attempts).toHaveLength(0)
    })

    it('leaves a row that already recorded its funding alone past the deadline', async () => {
      const { row } = await stalled()
      await deps.driver.run('UPDATE send_onchain_swap SET funding_txid = ?, funding_vout = 0 WHERE id = ?', [
        'already-funded',
        row.id,
      ])
      now = row.htlcLocktime - claimWindow(row)
      expect((await service.tick(row.id)).state).toBe('awaiting_claim')
    })
  })

  it('does not mistake a third party payment to the HTLC address for its own funding', async () => {
    // onchainAddress is public the moment the client holds a quote, and the
    // refund leaf pays the SOLVER, so paying it is a gift nobody can take
    // back — but a dust payment is a cheap grief. If recovery adopted whatever
    // output it found there, one sat would stop the solver funding at all, and
    // a client who then claimed that sat would reveal P and lose the whole
    // Arkade lockup for it. Only an output for exactly amountSats can be our
    // own funding: both backends pay the address exactly that.
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])

    // Strand the row in funding_onchain with NOTHING broadcast — the other
    // half of the ambiguity recovery has to resolve.
    const originalFund = deps.onchain.fund.bind(deps.onchain)
    const originalSign = deps.onchain.signFunding.bind(deps.onchain)
    deps.onchain.signFunding = async () => {
      throw new Error('simulated broadcast failure')
    }
    await expect(service.tick(outcome.swap.id)).rejects.toThrow('simulated broadcast failure')
    let row = await deps.store.get(outcome.swap.id)
    expect(row.state).toBe('funding_onchain')
    expect(row.fundingTxid).toBeNull()

    // A third party's dust payment to the (public) HTLC address — a different
    // key from the solver's own funding, since it is not the solver's payment.
    const dust = await originalFund({ address: row.onchainAddress, amountSats: 1, idempotencyKey: 'stranger-dust' })

    deps.onchain.signFunding = originalSign
    row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')
    expect(row.fundingTxid).not.toBe(dust.txid)
    const outputs = await deps.onchain.findOutputs({ address: row.onchainAddress })
    expect(outputs).toHaveLength(2) // the dust, plus the funding recovery still had to send
    expect(outputs.find((o) => o.txid === row.fundingTxid)?.valueSats).toBe(50_000)
  })

  it('drives awaiting_claim -> claiming -> claimed once the client reveals the preimage onchain', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    let row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')

    // simulate the client's onchain claim: witness = [signature, P, claimScript, controlBlock]
    deps.onchain.spendClaim(row.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('claimed')
    expect(row.claimArkTxid).toBe('claim-ark-txid')
  })

  it('refuses at once a lockup whose sats arrive on an asset-carrying vtxo', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [
      { txid: 'lockup-tx', vout: 0, value: 50_000, assets: [{ assetId: 'ab'.repeat(34), amount: 1n }] },
    ])
    expect((await service.tick(outcome.swap.id)).state).toBe('refused')
  })

  it('claims only the sats outputs when an asset vtxo lands on the lockup before the claim', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    const funding = { txid: 'lockup-tx', vout: 0, value: 50_000 }
    deps.outputs.set(outcome.swap.pkScript, [funding])
    let row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')

    deps.outputs.set(outcome.swap.pkScript, [
      funding,
      { txid: 'dust-tx', vout: 0, value: 330, assets: [{ assetId: 'ab'.repeat(34), amount: 1n }] },
    ])
    const claimed: unknown[] = []
    deps.arkade.claim = ((_row: unknown, outputs: unknown) => {
      claimed.push(outputs)
      return Promise.resolve('claim-ark-txid')
    }) as typeof deps.arkade.claim
    deps.onchain.spendClaim(row.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('claimed')
    expect(claimed).toEqual([[funding]])
  })

  it('claims only the adopted funding when the client pays the lockup again before the claim', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    const funding = { txid: 'lockup-tx', vout: 0, value: 50_000 }
    deps.outputs.set(outcome.swap.pkScript, [funding])
    let row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')

    deps.outputs.set(outcome.swap.pkScript, [funding, { txid: 'second-payment', vout: 0, value: 50_000 }])
    const claimed: unknown[] = []
    deps.arkade.claim = ((_row: unknown, outputs: unknown) => {
      claimed.push(outputs)
      return Promise.resolve('claim-ark-txid')
    }) as typeof deps.arkade.claim
    deps.onchain.spendClaim(row.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('claimed')
    expect(claimed).toEqual([[funding]])
  })

  describe('a second payment to the lockup, found at claim time', () => {
    const SECOND_PAYMENT = { txid: 'second-payment', vout: 0, value: 50_000 }
    const claimWithSecondPayment = async (refund: typeof deps.arkade.refund) => {
      const outcome = await service.quote({
        paymentHash,
        amountSats: 50_000,
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      })
      if (!outcome.accepted) throw new Error('expected acceptance')
      const funding = { txid: 'lockup-tx', vout: 0, value: 50_000 }
      deps.outputs.set(outcome.swap.pkScript, [funding])
      const row = await service.tick(outcome.swap.id)
      expect(row.state).toBe('awaiting_claim')

      deps.outputs.set(outcome.swap.pkScript, [funding, SECOND_PAYMENT])
      deps.arkade.refund = refund
      deps.onchain.spendClaim(row.fundingTxid!, 0, [
        new Uint8Array([0xaa]),
        P,
        new Uint8Array([0xbb]),
        new Uint8Array([0xcc]),
      ])
      return service.tick(outcome.swap.id)
    }

    it('goes back to the client at once', async () => {
      const refunded: unknown[] = []
      const row = await claimWithSecondPayment(async (_row, outputs) => {
        refunded.push(outputs)
        return 'refund-ark-txid'
      })
      expect(row.state).toBe('claimed')
      expect(refunded).toEqual([[SECOND_PAYMENT]])
    })

    it('does not hold the claim back when that refund fails', async () => {
      const row = await claimWithSecondPayment(async () => {
        throw new Error('emulator down')
      })
      expect(row.state).toBe('claimed')
    })
  })

  it('claims the asset vtxo too when the asset-free outputs cannot cover what was paid', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    let row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')

    const carrying = { txid: 'lockup-tx', vout: 0, value: 50_000, assets: [{ assetId: 'ab'.repeat(34), amount: 1n }] }
    deps.outputs.set(outcome.swap.pkScript, [carrying])
    const claimed: unknown[] = []
    deps.arkade.claim = ((_row: unknown, outputs: unknown) => {
      claimed.push(outputs)
      return Promise.resolve('claim-ark-txid')
    }) as typeof deps.arkade.claim
    deps.onchain.spendClaim(row.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('claimed')
    expect(claimed).toEqual([[carrying]])
  })

  it('names the server-independent recourse on a claim it parks past the refund deadline', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    const funded = await service.tick(outcome.swap.id)
    deps.arkade.claim = async () => {
      throw new Error('arkade server censoring the claim')
    }
    deps.onchain.spendClaim(funded.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    await expect(service.tick(funded.id)).rejects.toThrow('censoring')
    expect((await deps.store.get(funded.id)).state).toBe('claiming')

    now = funded.refundLocktime
    const row = await service.tick(funded.id)
    expect(row.state).toBe('stuck')
    expect(row.failureReason).toContain('arkade server censoring the claim')
    // The solver is the covenant receiver here, so its solo path is the claim leaf.
    expect(row.failureReason).toContain('unilateralClaim')
    expect(row.failureReason).not.toContain('unilateralRefundWithoutReceiver')
    expect(row.failureReason).toContain(String(row.claimDelay))
  })

  /** A row parked in `claiming`: the client revealed `P` onchain and the arkade claim then threw. */
  const claiming = async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    const funded = await service.tick(outcome.swap.id)
    deps.onchain.spendClaim(funded.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    deps.arkade.claim = async () => {
      throw new Error('arkade server briefly unreachable')
    }
    await expect(service.tick(funded.id)).rejects.toThrow('briefly unreachable')
    deps.arkade.claim = async () => 'claim-ark-txid'
    return deps.store.get(funded.id)
  }

  it('keeps an UNPROVEN empty lockup in claiming, and claims it when the view catches up', async () => {
    // Same refusal `pushRefund` above makes; parking ends collection after payout.
    const row = await claiming()
    deps.outputs.delete(row.pkScript)
    deps.known.set(row.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    const errors: string[] = []
    service.onTickError = (id) => errors.push(id)

    await service.tickAll()
    expect((await deps.store.get(row.id)).state).toBe('claiming')
    expect(errors).toEqual([row.id])

    deps.outputs.set(row.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    const done = await service.tick(row.id)
    expect(done.state).toBe('claimed')
    expect(done.claimArkTxid).toBe('claim-ark-txid')
  })

  it('parks an empty lockup whose spend IS provable', async () => {
    const row = await claiming()
    deps.outputs.delete(row.pkScript)
    deps.spent.add(row.pkScript)

    const done = await service.tick(row.id)
    expect(done.state).toBe('stuck')
    expect(done.claimArkTxid).toBeNull()
    expect(done.failureReason).toContain('no claim txid')
  })

  it('finishes instead of parking when the provable spend was OUR OWN claim', async () => {
    const row = await claiming()
    deps.outputs.delete(row.pkScript)
    deps.spent.add(row.pkScript)
    deps.arkade.findLockupOutpoints = async () => [{ txid: 'lockup-tx', vout: 0, spent: true, unrolled: false }]
    deps.arkade.findClaimPreimage = async () => P

    const done = await service.tick(row.id)
    expect(done.state).toBe('claimed')
    expect(done.claimArkTxid).toBeNull()
  })

  it('parks a legacy row with no recorded outpoints instead of claiming off one provable spend', async () => {
    const row = await claiming()
    // A row written before `lockup_outpoints` existed has no adopted set, so the
    // leftover check cannot prove the whole multi-output lockup was collected.
    await deps.driver.run('UPDATE send_onchain_swap SET lockup_outpoints = NULL WHERE id = ?', [row.id])
    deps.outputs.delete(row.pkScript)
    deps.spent.add(row.pkScript)
    deps.arkade.findLockupOutpoints = async () => [{ txid: 'lockup-tx', vout: 0, spent: true, unrolled: false }]
    deps.arkade.findClaimPreimage = async () => P

    const done = await service.tick(row.id)
    expect(done.state).toBe('stuck')
    expect(done.claimArkTxid).toBeNull()
    expect(done.failureReason).toContain('no claim txid')
  })

  it('still parks when our claim landed but another adopted output is uncollected', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    const pk = outcome.swap.pkScript
    deps.outputs.set(pk, [
      { txid: 'lockup-a', vout: 0, value: 25_000 },
      { txid: 'lockup-b', vout: 0, value: 25_000 },
    ])
    const funded = await service.tick(outcome.swap.id)
    deps.onchain.spendClaim(funded.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    deps.arkade.claim = async () => {
      throw new Error('arkade server briefly unreachable')
    }
    await expect(service.tick(funded.id)).rejects.toThrow('briefly unreachable')
    deps.outputs.delete(pk)
    deps.spent.add(pk)
    deps.arkade.findLockupOutpoints = async () => [
      { txid: 'lockup-a', vout: 0, spent: true, unrolled: false },
      { txid: 'lockup-b', vout: 0, spent: false, unrolled: false },
    ]
    deps.arkade.findClaimPreimage = async () => P

    expect((await service.tick(funded.id)).state).toBe('stuck')
  })

  it('parks a lockup that holds only a dust asset vtxo after the clean funding was swept', async () => {
    const row = await claiming()
    deps.outputs.set(row.pkScript, [
      { txid: 'dust', vout: 0, value: 330, assets: [{ assetId: 'ab'.repeat(34), amount: 1n }] },
    ])
    deps.spent.add(row.pkScript)
    const claimed: unknown[] = []
    deps.arkade.claim = ((_r: unknown, o: unknown) => {
      claimed.push(o)
      return Promise.resolve('claim-ark-txid')
    }) as typeof deps.arkade.claim

    const done = await service.tick(row.id)
    expect(done.state).toBe('stuck')
    expect(done.claimArkTxid).toBeNull()
    expect(done.failureReason).toContain('no claim txid')
    expect(claimed).toHaveLength(0)
  })

  it('parks an unproven empty lockup once the refund deadline has passed', async () => {
    const row = await claiming()
    deps.outputs.delete(row.pkScript)
    deps.known.set(row.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    now = row.refundLocktime

    expect((await service.tick(row.id)).state).toBe('stuck')
  })

  /** Two adopted outputs; the client unrolls one, whose L1 claim confirms while the other reads empty. */
  const mixedLockupClaiming = async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    const pk = outcome.swap.pkScript
    const arkadeOutput = { txid: 'lockup-a', vout: 0, value: 25_000 }
    deps.outputs.set(pk, [arkadeOutput, { txid: 'lockup-b', vout: 0, value: 25_000 }])
    const funded = await service.tick(outcome.swap.id)
    expect(funded.state).toBe('awaiting_claim')

    deps.outputs.set(pk, [arkadeOutput])
    deps.arkade.findLockupOutpoints = async () => [
      { txid: 'lockup-a', vout: 0, spent: !deps.outputs.has(pk), unrolled: false },
      { txid: 'lockup-b', vout: 0, spent: false, unrolled: true },
    ]
    deps.arkade.claimUnrolled = async () => ({
      kind: 'confirmed',
      record: { txid: 'l1-claim', tx: null, feeRate: 10, broadcastAt: now, cpfpTxid: null },
    })
    const claimed: string[] = []
    deps.arkade.claim = async (_row, outputs) => {
      claimed.push(...outputs.map((o) => o.txid))
      deps.outputs.delete(pk)
      return 'claim-ark-txid'
    }
    const lagging = vi.spyOn(deps.arkade, 'findLockups').mockResolvedValue([])
    deps.onchain.spendClaim(funded.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    return { row: funded, lagging, claimed }
  }

  it('stays claiming while an adopted output is hidden by a lagging read, then claims it', async () => {
    const { row, lagging, claimed } = await mixedLockupClaiming()
    await expect(service.tick(row.id)).rejects.toThrow('lockup output(s) lockup-a:0 not yet collected')
    expect((await deps.store.get(row.id)).state).toBe('claiming')

    lagging.mockRestore()
    expect((await service.tick(row.id)).state).toBe('claimed')
    expect(claimed).toEqual(['lockup-a'])
  })

  it('keeps claiming an adopted output the claim had to leave out as too close to expiry', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    const pk = outcome.swap.pkScript
    const healthy = { txid: 'lockup-a', vout: 0, value: 25_000 }
    deps.outputs.set(pk, [healthy, { txid: 'lockup-b', vout: 0, value: 25_000 }])
    const funded = await service.tick(outcome.swap.id)
    expect(funded.state).toBe('awaiting_claim')

    const expiring = { txid: 'lockup-b', vout: 0, value: 25_000, expiresAt: now + 60 }
    deps.outputs.set(pk, [healthy, expiring])
    const spent = new Set<string>()
    deps.arkade.findLockupOutpoints = async () =>
      [healthy, expiring].map((o) => ({ txid: o.txid, vout: 0, spent: spent.has(o.txid), unrolled: false }))
    deps.arkade.claim = async (_row, outputs) => {
      for (const o of outputs.filter((o) => o !== expiring)) spent.add(o.txid)
      deps.outputs.set(pk, [expiring])
      return 'claim-ark-txid'
    }
    deps.onchain.spendClaim(funded.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])

    await expect(service.tick(funded.id)).rejects.toThrow('lockup output(s) lockup-b:0 not yet collected')
    expect((await deps.store.get(funded.id)).state).toBe('claiming')
  })

  it('parks the row once the refund deadline passes with an adopted output still out', async () => {
    const { row } = await mixedLockupClaiming()
    now = row.refundLocktime
    const parked = await service.tick(row.id)
    expect(parked.state).toBe('stuck')
    expect(parked.failureReason).toContain('lockup-a:0 uncollected at the refund deadline')
  })

  it('claims a lockup output the client unrolled on L1, recording claimed once that claim confirms', async () => {
    const row = await claiming()
    deps.outputs.set(row.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 25_000 }])
    deps.arkade.findLockupOutpoints = async () => [
      { txid: 'lockup-tx', vout: 0, spent: !deps.outputs.has(row.pkScript), unrolled: false },
      { txid: 'lockup-tx-2', vout: 0, spent: false, unrolled: true },
    ]
    const confirmed = { now: false }
    const preimages: string[] = []
    deps.arkade.claimUnrolled = async (_row, lockup, record, save, preimage) => {
      preimages.push(preimage)
      const claim = record ?? {
        txid: `l1-claim-${lockup.txid}`,
        tx: null,
        feeRate: 10,
        broadcastAt: now,
        cpfpTxid: null,
      }
      if (!record) await save(claim)
      return { kind: confirmed.now ? 'confirmed' : 'pending', record: claim }
    }

    const first = await service.tick(row.id)
    expect(first.state).toBe('claiming')
    expect(first.claimArkTxid).toBe('claim-ark-txid')
    expect(preimages).toEqual([hex.encode(P)])

    deps.outputs.delete(row.pkScript)
    confirmed.now = true
    const done = await service.tick(row.id)
    expect(done.state).toBe('claimed')
    expect(JSON.parse(done.unrolledClaim!)).toMatchObject({ 'lockup-tx-2:0': { kind: 'confirmed' } })
  })

  /**
   * TLA+ finding F7, the half a locktime cannot fix.
   *
   * `onchainRefundLocktimeFor` reserves the budget at quote time, so the
   * geometry always leaves room. Elapsed time can still eat it: a solver down
   * for hours comes back to a claim already on the chain and a deadline nearly
   * spent. It must still claim — that is the only recourse, and a claim landing
   * a second early collects in full — but silence is what turned this into a
   * loss nobody could account for afterwards.
   */
  it('reports the squeeze when the client claims with the refund deadline nearly spent', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    let row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')

    const reported: string[] = []
    service.onTickError = (_id, error) => reported.push(error instanceof Error ? error.message : String(error))

    // The claim arrives with less than the budget left before refund_locktime.
    now = row.refundLocktime - ARKADE_CLAIM_WINDOW_SECONDS + 60
    deps.onchain.spendClaim(row.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    row = await service.tick(outcome.swap.id)

    // Claimed anyway — the warning must not cost the swap its recourse.
    expect(row.state).toBe('claimed')
    expect(reported.join(' ')).toContain('claim race')
  })

  it('says nothing when the claim arrives with the whole budget intact', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    let row = await service.tick(outcome.swap.id)

    const reported: string[] = []
    service.onTickError = (_id, error) => reported.push(error instanceof Error ? error.message : String(error))
    deps.onchain.spendClaim(row.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    row = await service.tick(outcome.swap.id)

    expect(row.state).toBe('claimed')
    expect(reported).toEqual([])
  })

  it('never confuses fundingVout (onchain HTLC) with onchainLockupVout (Arkade lockup) — they are different outputs', async () => {
    // Every other test in this file uses 0 for both, which cannot tell a
    // caller reading the wrong field apart from one reading the right one:
    // both fields would hold the same value either way. Deliberately
    // distinct here so a future swap of the two fields fails this test.
    const localDeps = await buildDeps(3)
    const localService = new OnchainSendSwapService({
      store: localDeps.store,
      onchain: localDeps.onchain,
      arkade: localDeps.arkade,
      limits: { minSats: 1_000, maxSats: 1_000_000 },
      maxExposedSats: 1_000_000,
      totalCommitted: () => deps.store.committedSats(),
      admission: new AdmissionControl(),
      network: 'regtest',
      signer,
      refundDestinationScript,
      now: clock,
    })

    const outcome = await localService.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    localDeps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    let row = await localService.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')
    expect(row.fundingVout).toBe(3)
    expect(row.onchainLockupVout).toBe(0)

    // The claim lives at fundingVout (3). If findSpendWitness were ever
    // called with onchainLockupVout (0) instead, this witness would never
    // be found and the row would stay in awaiting_claim forever.
    localDeps.onchain.spendClaim(row.fundingTxid!, 3, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    row = await localService.tick(outcome.swap.id)
    expect(row.state).toBe('claimed')
  })

  it('refunds the onchain HTLC once htlcLocktime passes with no client claim', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    let row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')

    now = row.htlcLocktime + HTLC_REFUND_MTP_MARGIN + 1 // client never claimed, and the timeout (plus MTP margin) has matured
    row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('refunding_onchain')
    expect(row.onchainRefundTxid).toBeTruthy()

    deps.onchain.mineBlocks(1)
    expect((await service.tick(outcome.swap.id)).state).toBe('refunded')
  })

  const unifiedQuote = async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
      contractVersion: RFQ_UNIFIED_HTLC_V1,
      unifiedHtlc: { payoutPkScript: `5120${payoutPubkey}`, maxNetworkFeeSats: 300 },
    })
    if (!outcome.accepted) throw new Error(`quote refused: ${outcome.reason}`)
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    return outcome.swap
  }

  it('returns the client lockup before signing a stale fill below the current boarding floor', async () => {
    const swap = await unifiedQuote()
    const sign = vi.spyOn(deps.onchain, 'signFunding')
    deps.arkade.boardingExitDelay = 7_776_256
    const refused = await service.tick(swap.id)
    expect(refused).toMatchObject({ state: 'refused', fundingTxid: null })
    expect(refused.failureReason).toMatch(/boarding/)
    expect(sign).not.toHaveBeenCalled()
    expect(await service.refundSweep()).toEqual([swap.id])
  })

  const unifiedAwaitingClaim = async () => {
    const swap = await unifiedQuote()
    const row = await service.tick(swap.id)
    expect(row.state).toBe('awaiting_claim')
    return row
  }

  it('records the assisted refund before cosigning and retries the same txid after restart and repricing', async () => {
    const row = await unifiedAwaitingClaim()
    const submitted: string[] = []
    const cosign = async (psbt: string) => {
      const { id } = ArkadeTransaction.fromPSBT(base64.decode(psbt))
      expect((await deps.store.get(row.id)).onchainRefundTxid).toBe(id)
      submitted.push(id)
      return submitted.length === 1 ? 'ab'.repeat(32) : id
    }
    service = buildService(cosign)
    deps.onchain.mineBlocks(1)
    now = row.htlcLocktime + HTLC_REFUND_MTP_MARGIN - 1
    expect((await service.tick(row.id)).state).toBe('awaiting_claim')
    expect(submitted).toHaveLength(0)
    now++
    await expect(service.tick(row.id)).rejects.toThrow(/txid/i)
    const pending = await deps.store.get(row.id)
    expect(pending.state).toBe('refunding_onchain')
    expect(submitted).toEqual([pending.onchainRefundTxid])
    service = buildService(cosign)
    deps.onchain.setFeeRate(30)
    now += FEE_BUMP_INTERVAL_SECONDS - 1
    await service.tick(row.id)
    expect(submitted).toHaveLength(1)
    now++
    expect((await service.tick(row.id)).onchainRefundPriorTxids).toEqual([])
    expect(submitted).toEqual([pending.onchainRefundTxid, pending.onchainRefundTxid])
  })

  const broadcastCosigned = async (psbt: string) => {
    const tx = ArkadeTransaction.fromPSBT(base64.decode(psbt))
    tx.signIdx(serverPriv, 0)
    tx.finalize()
    const { txid } = await deps.onchain.broadcastRaw(hex.encode(tx.extract()))
    const output = tx.getOutput(0)
    vi.spyOn(deps.onchain, 'findSpend').mockResolvedValue({
      txid,
      witness: tx.getInput(0).finalScriptWitness!,
      outputs: [{ pkScript: output.script!, valueSats: Number(output.amount) }],
    })
    return txid
  }

  it('follows a cosigned refund after a lost response without bumping it through an immature solo leaf', async () => {
    const row = await unifiedAwaitingClaim()
    const cosign = vi.fn(async (psbt: string) => {
      await broadcastCosigned(psbt)
      throw new Error('lost cosign response')
    })
    service = buildService(cosign)
    now = row.htlcLocktime + HTLC_REFUND_MTP_MARGIN
    expect((await service.tick(row.id)).fundingConfirmedAt).toBeNull()
    expect(cosign).not.toHaveBeenCalled()
    deps.onchain.mineBlocks(1)
    await expect(service.tick(row.id)).rejects.toThrow('lost cosign response')
    const pending = await deps.store.get(row.id)
    expect(await deps.onchain.transactionOutcome(pending.onchainRefundTxid!)).toBe('mempool')
    const solo = vi.spyOn(deps.onchain, 'broadcastRaw')
    deps.onchain.setFeeRate(30)
    now += FEE_BUMP_INTERVAL_SECONDS
    expect((await service.tick(row.id)).state).toBe('refunding_onchain')
    expect(solo).not.toHaveBeenCalled()
    expect(cosign).toHaveBeenCalledOnce()
    deps.onchain.mineBlocks(1)
    expect(await service.tick(row.id)).toMatchObject({
      state: 'refunded',
      onchainRefundTxid: pending.onchainRefundTxid,
    })
  })

  it('waits when the outspend shows the exact assisted refund before its status is available', async () => {
    const row = await unifiedAwaitingClaim()
    const cosign = vi.fn(broadcastCosigned)
    service = buildService(cosign)
    deps.onchain.mineBlocks(1)
    now = row.htlcLocktime + HTLC_REFUND_MTP_MARGIN
    expect((await service.tick(row.id)).state).toBe('refunding_onchain')
    const status = vi.spyOn(deps.onchain, 'transactionOutcome').mockResolvedValue('unknown')
    now += FEE_BUMP_INTERVAL_SECONDS
    expect((await service.tick(row.id)).state).toBe('refunding_onchain')
    expect(cosign).toHaveBeenCalledOnce()
    status.mockRestore()
    deps.onchain.mineBlocks(1)
    expect((await service.tick(row.id)).state).toBe('refunded')
  })

  it('takes a late preimage instead of retrying an unavailable cosigner', async () => {
    const row = await unifiedAwaitingClaim()
    const cosign = vi.fn().mockRejectedValue(new Error('offline'))
    service = buildService(cosign)
    deps.onchain.mineBlocks(1)
    now = row.htlcLocktime + HTLC_REFUND_MTP_MARGIN
    await expect(service.tick(row.id)).rejects.toThrow('offline')
    deps.onchain.spendClaim(row.fundingTxid!, row.fundingVout!, [new Uint8Array(64), P, new Uint8Array(65)])
    now += FEE_BUMP_INTERVAL_SECONDS
    expect(await service.tick(row.id)).toMatchObject({ state: 'claimed', preimage: hex.encode(P) })
    expect(cosign).toHaveBeenCalledOnce()
  })

  it('refunds a unified HTLC through its solo CSV leaf, signed by the solver alone', async () => {
    deps.arkade.boardingExitDelay = 7_776_256
    let row = await unifiedAwaitingClaim()
    deps.arkade.boardingExitDelay = 8192
    const broadcast = vi.spyOn(deps.onchain, 'broadcastRaw')
    const refundDelay = row.htlcRefundDelay!

    now = row.htlcLocktime + 4 * 3600
    expect((await service.tick(row.id)).fundingConfirmedAt).toBeNull()
    deps.onchain.mineBlocks(1)
    const confirmedAt = now
    expect((await service.tick(row.id)).fundingConfirmedAt).toBe(confirmedAt)

    now = confirmedAt + refundDelay + BIP68_ARM_MARGIN_SECONDS - 1
    expect((await service.tick(row.id)).state).toBe('awaiting_claim')
    expect(broadcast).not.toHaveBeenCalled()
    now += 1
    row = await service.tick(row.id)
    expect(row.state).toBe('refunding_onchain')

    const refund = Transaction.fromRaw(hex.decode(broadcast.mock.calls[0]![0]), { allowUnknownOutputs: true })
    expect(refund.id).toBe(row.onchainRefundTxid)
    expect(refund.lockTime).toBe(0)
    expect(refund.getInput(0).sequence).toBe((1 << 22) | (refundDelay / 512))
    expect(refund.getInput(0).finalScriptWitness?.[0]).toHaveLength(64)
    expect(refund.getInput(0).finalScriptWitness).toHaveLength(3)
    expect(refund.getOutput(0).script).toEqual(refundDestinationScript)

    deps.onchain.mineBlocks(1)
    expect((await service.tick(row.id)).state).toBe('refunded')
  })

  it('records a covenant refund someone else broadcast as a refund once it confirms', async () => {
    let row = await unifiedAwaitingClaim()
    const covenantWitness = [new Uint8Array(64), new Uint8Array(40), new Uint8Array(65)]
    deps.onchain.spendClaim(row.fundingTxid!, row.fundingVout!, covenantWitness, [
      { pkScript: refundDestinationScript, valueSats: row.payoutSats },
    ])

    row = await service.tick(row.id)
    expect(row.state).toBe('refunding_onchain')
    expect(row.onchainRefundTxid).toBeNull()
    deps.onchain.mineBlocks(1)
    row = await service.tick(row.id)
    expect(row.state).toBe('refunded')
    expect(row.onchainRefundTxid).toBeTruthy()
  })

  it('replaces a covenant refund left unconfirmed once our own refund is due, and records either', async () => {
    let row = await unifiedAwaitingClaim()
    deps.onchain.mineBlocks(1)
    row = await service.tick(row.id)
    const confirmedAt = row.fundingConfirmedAt!
    deps.onchain.spendClaim(
      row.fundingTxid!,
      row.fundingVout!,
      [new Uint8Array(64)],
      [{ pkScript: refundDestinationScript, valueSats: row.payoutSats }],
    )
    const broadcast = vi.spyOn(deps.onchain, 'broadcastRaw')
    const alerts: string[] = []
    service.onTickError = (_id, error) => alerts.push(String(error))

    row = await service.tick(row.id)
    expect(row.state).toBe('refunding_onchain')
    expect(broadcast).not.toHaveBeenCalled()
    const covenantTxid = (await deps.onchain.findSpend({
      txid: row.fundingTxid!,
      vout: row.fundingVout!,
      outputScript: hex.decode(row.onchainPkScript),
    }))!.txid

    now = confirmedAt + row.htlcRefundDelay! + BIP68_ARM_MARGIN_SECONDS
    row = await service.tick(row.id)
    expect(broadcast).toHaveBeenCalledOnce()
    expect(alerts).toEqual([expect.stringContaining(`covenant refund ${covenantTxid} still unconfirmed`)])
    expect(row.onchainRefundTxid).toBeTruthy()
    expect(row.onchainRefundPriorTxids).toEqual([covenantTxid])

    deps.onchain.mineBlocks(1)
    row = await service.tick(row.id)
    expect(row.state).toBe('refunded')
  })

  it('names a covenant refund paid through a batch registration rather than calling it foreign', async () => {
    let row = await unifiedAwaitingClaim()
    const terms = row.unifiedHtlc!
    const htlc = buildUnifiedOnchainHtlc({
      network: ONCHAIN_NETWORKS.regtest,
      paymentHash: row.paymentHash,
      claimPubkey: hex.decode(row.payoutPubkey),
      refundPubkey: hex.decode(row.htlcPubkey),
      operatorPubkey: hex.decode(row.serverPubkey).subarray(-32),
      refundLocktime: row.htlcLocktime,
      refundDelay: terms.refundDelay,
      claimDelay: terms.claimDelay,
      payoutPkScript: hex.decode(terms.payoutPkScript),
      refundPkScript: hex.decode(terms.refundPkScript),
      amountSats: row.payoutSats,
      maxNetworkFeeSats: terms.maxNetworkFeeSats,
    })
    const witness = [new Uint8Array(64), new Uint8Array(64), htlc.covenantRefundScripts[0]!, new Uint8Array(65)]
    deps.onchain.spendClaim(row.fundingTxid!, row.fundingVout!, witness, [
      { pkScript: new Uint8Array(34).fill(7), valueSats: 1_000_000 },
    ])
    row = await service.tick(row.id)
    expect(row.state).toBe('stuck')
    expect(row.failureReason).toBe(onchainRegisteredRefund(terms.refundPkScript))
  })

  it('still needs a human for a preimage-less spend that short-pays the solver', async () => {
    let row = await unifiedAwaitingClaim()
    deps.onchain.spendClaim(
      row.fundingTxid!,
      row.fundingVout!,
      [new Uint8Array(64)],
      [{ pkScript: refundDestinationScript, valueSats: row.payoutSats - 1 }],
    )
    row = await service.tick(row.id)
    expect(row.state).toBe('stuck')
    expect(row.failureReason).toMatch(/something other than a matching claim/)
  })

  it('does not arm the refund at the bare htlcLocktime deadline — needs the MTP margin too', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    let row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')

    // Past the bare deadline, but still short of the MTP margin: a refund
    // broadcast here would be rejected as non-final for up to ~an hour.
    now = row.htlcLocktime + 1
    row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')
  })

  it('recovers a late-but-valid claim instead of racing it with a refund broadcast', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    let row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')

    now = row.htlcLocktime + HTLC_REFUND_MTP_MARGIN + 1

    // Stop the row at refunding_onchain rather than letting tick() chain
    // straight through to refunded in one call (same technique the broadcast
    // retry test below uses) — otherwise there's no gap to land a late claim in.
    const originalBroadcast = deps.onchain.broadcastRaw.bind(deps.onchain)
    deps.onchain.broadcastRaw = async () => {
      throw new Error('simulated broadcast failure')
    }
    await expect(service.tick(outcome.swap.id)).rejects.toThrow('simulated broadcast failure')
    row = await deps.store.get(outcome.swap.id)
    expect(row.state).toBe('refunding_onchain')
    deps.onchain.broadcastRaw = originalBroadcast

    // The client's claim actually confirmed just before the solver's own
    // refund broadcast — without the re-check, the next tick would try (and
    // fail) to double-spend the same output forever, and never recover the
    // preimage needed to claim the Arkade lockup.
    deps.onchain.spendClaim(row.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    // tick() chains straight through claiming -> claimed in one call, same as
    // the ordinary "client reveals the preimage onchain" path above — the
    // point here is what it did NOT do: race a refund broadcast first.
    row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('claimed')
    expect(row.claimArkTxid).toBe('claim-ark-txid')
    expect(row.onchainRefundTxid).toBeTruthy()
    expect(await deps.onchain.transactionOutcome(row.onchainRefundTxid!)).toBe('unknown')
  })

  /** A funded 1_000 sat HTLC: at the fake's 5 sat/vB the honest fee eats past dust, so the refund is capped. */
  const driveToCappedRefund = async (): Promise<OnchainSendSwapRow> => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 1_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 1_000 }])
    const row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')
    return row
  }

  /**
   * A funded swap whose HTLC cannot pay for its own refund at ANY rate — the
   * one shape the fee cap cannot rescue, and written through the driver
   * because `refundablePayoutFloor` refuses to quote it.
   */
  const driveToUnrefundableHtlc = async (): Promise<OnchainSendSwapRow> => {
    const row = await driveToCappedRefund()
    await deps.driver.run('UPDATE send_onchain_swap SET payout_sats = ? WHERE id = ?', [
      ONCHAIN_DUST_SATS + REFUND_VSIZE - 1,
      row.id,
    ])
    return deps.store.get(row.id)
  }

  it('refunds at the fee the HTLC can carry rather than parking the exposed row', async () => {
    const funded = await driveToCappedRefund()
    now = funded.htlcLocktime + HTLC_REFUND_MTP_MARGIN + 1
    const broadcasts = captureBroadcasts()

    const row = await service.tick(funded.id)

    expect(row.state).toBe('refunding_onchain')
    expect(row.onchainRefundTxid).toBeTruthy()
    const refundTx = Transaction.fromRaw(hex.decode(broadcasts[0]!), {
      allowUnknownOutputs: true,
      allowUnknownInputs: true,
    })
    expect(refundTx.getOutput(0).amount).toBe(BigInt(ONCHAIN_DUST_SATS))
    deps.onchain.mineBlocks(1)
    expect((await service.tick(funded.id)).state).toBe('refunded')
  })

  it('does not replace a refund when the cap leaves less than the relay increment to add', async () => {
    const funded = await driveToCappedRefund()
    // A payout whose cap sits one sat above what 1 sat/vB already pays: the
    // replacement can only add that sat, which BIP125 rule 4 rejects.
    await deps.driver.run('UPDATE send_onchain_swap SET payout_sats = ? WHERE id = ?', [
      ONCHAIN_DUST_SATS + REFUND_VSIZE + 1,
      funded.id,
    ])
    now = funded.htlcLocktime + HTLC_REFUND_MTP_MARGIN + 1
    deps.onchain.setFeeRate(1)
    const first = await service.tick(funded.id)
    expect(first.onchainRefundTxid).toBeTruthy()
    const broadcasts = captureBroadcasts()

    now += FEE_BUMP_INTERVAL_SECONDS
    deps.onchain.setFeeRate(5_000)
    const after = await service.tick(funded.id)

    expect(broadcasts).toEqual([])
    expect(after.onchainRefundTxid).toBe(first.onchainRefundTxid)
  })

  it('does not replace a refund already paying everything above dust', async () => {
    const funded = await driveToCappedRefund()
    now = funded.htlcLocktime + HTLC_REFUND_MTP_MARGIN + 1
    const first = await service.tick(funded.id)
    const broadcasts = captureBroadcasts()

    now += FEE_BUMP_INTERVAL_SECONDS
    deps.onchain.setFeeRate(5_000)
    const after = await service.tick(funded.id)

    expect(broadcasts).toEqual([])
    expect(after.onchainRefundTxid).toBe(first.onchainRefundTxid)
    expect(after.onchainRefundPriorTxids).toEqual([])
  })

  /** `stuck` through the orchestrator's own logic: an unrefundable HTLC past `refundLocktime`, the only clock that parks it. */
  const driveToStuck = async (): Promise<OnchainSendSwapRow> => {
    const funded = await driveToUnrefundableHtlc()
    now = funded.refundLocktime + 1
    const row = await service.tick(funded.id)
    expect(row.state).toBe('stuck')
    expect(row.failureReason).toMatch(/dust/)
    expect(row.onchainRefundTxid).toBeNull() // never broadcast
    return row
  }

  it('parks an unrefundable HTLC once the client could pull their lockup back, where a human weighs both legs', async () => {
    expect((await driveToStuck()).failureReason).toMatch(/cannot pay for its own/)
  })

  it('never auto-refunds a stuck swap, however far past its refund deadline', async () => {
    const row = await driveToStuck()

    // Past refundLocktime — the only gate besides state that the automatic
    // sweep applies. A `refused` row here would be swept (see the sweep test
    // below); an exposed one must not be, because `stuck` cannot tell "the
    // client never got paid" apart from "the client already claimed onchain
    // and we merely failed to collect", and refunding the latter pays twice.
    now = row.refundLocktime + 1
    expect(await deps.store.findRefundable(now)).toEqual([])
    expect(await service.refundSweep()).toEqual([])

    const after = await deps.store.get(row.id)
    expect(after.refundArkTxid).toBeNull()
    expect(after.refundOutcome).toBeNull()
    // The client's lockup is still sitting at the script, untouched.
    expect(await deps.arkade.findLockups(row.pkScript)).toHaveLength(1)
  })

  it('refundNow() pushes the covenant refund for a stuck swap — the operator override the sweep leaves to a human', async () => {
    const row = await driveToStuckOnUnreadableSpend()
    // No clock move: the leaf this spends (nonInteractiveRefund — server +
    // receiver + emulator) carries no timelock, so the override works BEFORE
    // refundLocktime. That is the whole point of it.
    expect(now).toBeLessThan(row.refundLocktime)

    expect(await service.refundNow(row.id)).toBe('refund-ark-txid')

    const after = await deps.store.get(row.id)
    expect(after.refundArkTxid).toBe('refund-ark-txid')
    expect(after.refundOutcome).toBe('pushed')
    // The refund is recorded on the row; the terminal verdict is not rewritten.
    expect(after.state).toBe('stuck')
  })

  it('refundNow() refuses once the client has claimed the onchain HTLC, rather than refunding over a payout', async () => {
    const row = await driveToStuck()
    // Claim leaf has no locktime, so the client can claim the L1 HTLC after stuck, revealing P.
    deps.onchain.spendClaim(row.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])

    await expect(service.refundNow(row.id)).rejects.toThrow(hex.encode(P))
    expect(await deps.arkade.findLockups(row.pkScript)).toHaveLength(1)
    const after = await deps.store.get(row.id)
    expect(after.refundArkTxid).toBeNull()
    expect(after.refundOutcome).toBeNull()
  })

  it('refundNow() refuses while the preimage is on the row, even when the spend read comes back empty', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    const funded = await service.tick(outcome.swap.id)
    deps.onchain.spendClaim(funded.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    vi.spyOn(deps.arkade, 'claim').mockRejectedValue(new Error('arkd unreachable'))
    await expect(service.tick(funded.id)).rejects.toThrow('arkd unreachable')
    expect((await deps.store.get(funded.id)).preimage).toBe(hex.encode(P))

    // The spend read falls behind the claim the row already recorded.
    vi.spyOn(deps.onchain, 'findSpendWitness').mockResolvedValue(null)
    await expect(service.refundNow(funded.id)).rejects.toThrow(hex.encode(P))
    const after = await deps.store.get(funded.id)
    expect(after.refundArkTxid).toBeNull()
    expect(after.refundOutcome).toBeNull()
  })

  it('refundNow() records an already-emptied lockup as external rather than inventing a txid', async () => {
    const row = await driveToStuck()
    // The client took it themselves, via the covenant's client-only
    // refundUnilateral leaf — the recourse that needs nobody but them. The
    // spend is readable, which is what separates this from a stale read.
    deps.outputs.set(row.pkScript, [])
    deps.spent.add(row.pkScript)

    expect(await service.refundNow(row.id)).toBeNull()
    const after = await deps.store.get(row.id)
    expect(after.refundOutcome).toBe('external')
    expect(after.refundArkTxid).toBeNull()
  })

  it('refundNow() refuses to call a stale read an external refund, and tells the operator why', async () => {
    const row = await driveToStuck()
    // The `spendableOnly` view is behind: empty answer, no provable spend, and
    // the client's sats still at the script.
    deps.outputs.set(row.pkScript, [])

    // Throws rather than returning null, because a null here reads as "already
    // refunded" — the exact false verdict this guard exists to prevent, and one
    // an operator would act on.
    await expect(service.refundNow(row.id)).rejects.toThrow(/no spend is provable/)

    const after = await deps.store.get(row.id)
    expect(after.refundOutcome).toBeNull()
    expect(after.refundArkTxid).toBeNull()
  })

  /** `exitDelay` 605184 is mainnet's: `refund_locktime`, and with it the refund's deadline, a week out. */
  const driveToBroadcastRefund = async (exitDelay?: number): Promise<OnchainSendSwapRow> => {
    if (exitDelay !== undefined) deps.arkade.delays = deriveUnilateralDelays(exitDelay)
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    let row = await service.tick(outcome.swap.id)
    now = row.htlcLocktime + HTLC_REFUND_MTP_MARGIN + 1
    row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('refunding_onchain')
    expect(row.onchainRefundTxid).toBeTruthy()
    return row
  }

  /** What our OWN refund leaves: no preimage, so shape alone cannot place it. */
  const plantRefundLeafWitness = (row: OnchainSendSwapRow): void =>
    deps.onchain.spendClaim(row.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])

  /** `spent: false` leaves the funding output unspent — a refund the chain reorged away. */
  const driveToRefunded = async (spent = true): Promise<OnchainSendSwapRow> => {
    const row = await driveToBroadcastRefund()
    if (spent) plantRefundLeafWitness(row)
    deps.onchain.mineBlocks(1)
    const refunded = await service.tick(row.id)
    expect(refunded.state).toBe('refunded')
    return refunded
  }

  it('recognises its own confirmed refund by txid rather than failing the row to stuck', async () => {
    const row = await driveToBroadcastRefund()
    plantRefundLeafWitness(row)
    deps.onchain.mineBlocks(1)
    const after = await service.tick(row.id)
    expect(after.state).toBe('refunded')
    expect(after.failureReason).toBeNull()
  })

  it('waits rather than settling or sticking while its own refund is still in the mempool', async () => {
    const row = await driveToBroadcastRefund()
    plantRefundLeafWitness(row)
    const after = await service.tick(row.id)
    expect(after.state).toBe('refunding_onchain')
    expect(after.failureReason).toBeNull()
  })

  it('rebuilds and rebroadcasts a refund the mempool dropped instead of calling it refunded', async () => {
    const row = await driveToBroadcastRefund()
    deps.onchain.dropFromMempool(row.onchainRefundTxid!)
    const broadcasts = captureBroadcasts()

    const after = await service.tick(row.id)
    expect(broadcasts).toHaveLength(1)
    expect(after.state).toBe('refunding_onchain')
    deps.onchain.mineBlocks(1)
    expect((await service.tick(row.id)).state).toBe('refunded')
  })

  /**
   * Fee-bumping the L1 refund. The claim leaf has no timelock, so until the
   * refund CONFIRMS the client can still claim — and an unconfirmed one
   * stretches that window towards `refund_locktime`.
   */
  it('leaves a refund alone until the bump interval is up', async () => {
    const row = await driveToBroadcastRefund(MAINNET_EXIT_DELAY)
    expect(row.onchainRefundFeeRate).toBe(5)
    expect(row.onchainRefundBroadcastAt).toBe(now)
    const broadcasts = captureBroadcasts()

    now += FEE_BUMP_INTERVAL_SECONDS - 1
    const after = await service.tick(row.id)

    expect(broadcasts).toEqual([])
    expect(after.onchainRefundTxid).toBe(row.onchainRefundTxid)
    expect(after.onchainRefundPriorTxids).toEqual([])
  })

  it('asks for no fee estimate before a refund bump is due', async () => {
    const row = await driveToBroadcastRefund()
    deps.onchain.estimateFeeRate = async () => {
      throw new Error('estimator down')
    }

    now += FEE_BUMP_INTERVAL_SECONDS - 1
    await expect(service.tick(row.id)).resolves.toMatchObject({ state: 'refunding_onchain' })
  })

  it('replaces a refund the estimate has overtaken, keeping the old version tracked', async () => {
    const first = await driveToBroadcastRefund(MAINNET_EXIT_DELAY)

    now += FEE_BUMP_INTERVAL_SECONDS
    deps.onchain.setFeeRate(8)
    const bumped = await service.tick(first.id)

    expect(bumped.state).toBe('refunding_onchain')
    expect(bumped.onchainRefundTxid).not.toBe(first.onchainRefundTxid)
    expect(bumped.onchainRefundFeeRate).toBe(8)
    expect(bumped.onchainRefundPriorTxids).toEqual([first.onchainRefundTxid])
    expect(bumped.onchainRefundBroadcastAt).toBe(now)
  })

  it('resends a replacement whose broadcast never reached the backend', async () => {
    const first = await driveToBroadcastRefund(MAINNET_EXIT_DELAY)
    now += FEE_BUMP_INTERVAL_SECONDS
    deps.onchain.setFeeRate(8)
    vi.spyOn(deps.onchain, 'broadcastRaw').mockRejectedValueOnce(new Error('ECONNRESET'))
    await expect(service.tick(first.id)).rejects.toThrow('ECONNRESET')
    const candidate = await deps.store.get(first.id)
    expect(candidate.onchainRefundFeeRate).toBe(8)
    expect(await deps.onchain.transactionOutcome(candidate.onchainRefundTxid!)).toBe('unknown')

    const broadcasts = captureBroadcasts()
    now += FEE_BUMP_INTERVAL_SECONDS
    await service.tick(first.id)
    expect(broadcasts).toHaveLength(1)
  })

  it('refunds on an OLDER version when that is the one a miner took', async () => {
    const first = await driveToBroadcastRefund()
    now += FEE_BUMP_INTERVAL_SECONDS
    const bumped = await service.tick(first.id)

    deps.onchain.dropFromMempool(bumped.onchainRefundTxid!)
    deps.onchain.mineBlocks(1)

    const refunded = await service.tick(first.id)
    expect(refunded.state).toBe('refunded')
    expect(refunded.onchainRefundTxid).toBe(first.onchainRefundTxid)
  })

  it('reclaimOnchainHtlc() hands back the version that confirmed, not the latest broadcast', async () => {
    const first = await driveToBroadcastRefund()
    now += FEE_BUMP_INTERVAL_SECONDS
    const bumped = await service.tick(first.id)
    deps.onchain.dropFromMempool(bumped.onchainRefundTxid!)
    deps.onchain.mineBlocks(1)

    expect(await service.reclaimOnchainHtlc(first.id)).toBe(first.onchainRefundTxid)
  })

  it('bumps a refund broadcast before these columns existed, off updated_at', async () => {
    const first = await driveToBroadcastRefund()
    await deps.driver.run(
      `UPDATE send_onchain_swap SET onchain_refund_fee_rate = NULL, onchain_refund_broadcast_at = NULL, updated_at = ? WHERE id = ?`,
      [now, first.id],
    )

    now += FEE_BUMP_INTERVAL_SECONDS
    const bumped = await service.tick(first.id)

    expect(bumped.onchainRefundTxid).not.toBe(first.onchainRefundTxid)
    expect(bumped.onchainRefundPriorTxids).toEqual([first.onchainRefundTxid])
    // On the ramp, so above both the estimate and the rate the first version went out at.
    expect(bumped.onchainRefundFeeRate).toBeGreaterThan(first.onchainRefundFeeRate!)
  })

  it('does not escalate a refund merely waiting, a week from its deadline', async () => {
    const first = await driveToBroadcastRefund(MAINNET_EXIT_DELAY)
    const broadcasts = captureBroadcasts()

    for (let bump = 0; bump < 18; bump++) {
      now += FEE_BUMP_INTERVAL_SECONDS
      await service.tick(first.id)
    }

    expect(broadcasts).toEqual([])
    expect((await deps.store.get(first.id)).onchainRefundTxid).toBe(first.onchainRefundTxid)
  })

  it('pays everything above dust before a deadline only an hour away', async () => {
    const first = await driveToBroadcastRefund()
    const deadline = onchainRefundConfirmDeadline(first.refundLocktime)
    expect(deadline - now).toBeLessThan(3600)
    expect(first.onchainRefundFeeRate).toBeGreaterThan(5)
    const broadcasts = captureBroadcasts()

    while (now < deadline - FEE_BUMP_ALL_IN_SECONDS) {
      now += FEE_BUMP_INTERVAL_SECONDS
      await service.tick(first.id)
    }

    const last = Transaction.fromRaw(hex.decode(broadcasts.at(-1)!), {
      allowUnknownOutputs: true,
      allowUnknownInputs: true,
    })
    expect(last.getOutput(0).amount).toBe(BigInt(ONCHAIN_DUST_SATS))
    expect(now).toBeLessThan(deadline)
  })

  it('pays everything above dust before the lockup batch expires, however far its refund deadline', async () => {
    deps.arkade.delays = deriveUnilateralDelays(MAINNET_EXIT_DELAY)
    const svc = gated()
    const outcome = await svc.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    const expiresAt = outcome.swap.htlcLocktime + 5 * 3600 + 60
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000, expiresAt }])
    let row = await svc.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')
    now = row.htlcLocktime + HTLC_REFUND_MTP_MARGIN + 1
    row = await svc.tick(row.id)
    expect(row.state).toBe('refunding_onchain')
    const broadcasts = captureBroadcasts()

    const deadline = expiresAt - ARKADE_CLAIM_WINDOW_SECONDS
    while (now < deadline - FEE_BUMP_ALL_IN_SECONDS) {
      now += FEE_BUMP_INTERVAL_SECONDS
      await svc.tick(row.id)
    }

    expect(broadcasts.length).toBeGreaterThan(0)
    const last = Transaction.fromRaw(hex.decode(broadcasts.at(-1)!), {
      allowUnknownOutputs: true,
      allowUnknownInputs: true,
    })
    expect(last.getOutput(0).amount).toBe(BigInt(ONCHAIN_DUST_SATS))
    expect(now).toBeLessThan(deadline)
  })

  it('reclaimOnchainHtlc() replaces a refund still in the mempool rather than repeating it', async () => {
    const first = await driveToBroadcastRefund()
    now += FEE_BUMP_INTERVAL_SECONDS

    const txid = await service.reclaimOnchainHtlc(first.id)

    expect(txid).not.toBe(first.onchainRefundTxid)
    const after = await deps.store.get(first.id)
    expect(after.onchainRefundTxid).toBe(txid)
    expect(after.onchainRefundPriorTxids).toEqual([first.onchainRefundTxid])
  })

  /**
   * Drive a swap to `stuck` the OTHER way `whenRefundingOnchain` reaches it:
   * the funding output turns out to be spent by something this code cannot
   * read as a matching claim. Through the orchestrator's own logic, not by
   * hand-setting the state — and the witness planted here is the shape that
   * makes this the likeliest real cause rather than an exotic one: the
   * SOLVER'S OWN refund spend (`[signature, refundScript, controlBlock]`, no
   * preimage at witness[1]) that went out before the process died, leaving
   * the transition recording it unwritten.
   */
  const driveToStuckOnUnreadableSpend = async (): Promise<OnchainSendSwapRow> => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    let row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')

    // Park the row at refunding_onchain so the spend can appear between the
    // decision to refund and a recorded broadcast — the same technique the
    // late-claim and broadcast-retry tests above use.
    now = row.htlcLocktime + HTLC_REFUND_MTP_MARGIN + 1
    const originalBroadcast = deps.onchain.broadcastRaw.bind(deps.onchain)
    deps.onchain.broadcastRaw = async () => {
      throw new Error('simulated broadcast failure')
    }
    await expect(service.tick(outcome.swap.id)).rejects.toThrow('simulated broadcast failure')
    row = await deps.store.get(outcome.swap.id)
    expect(row.state).toBe('refunding_onchain')
    deps.onchain.broadcastRaw = originalBroadcast

    deps.onchain.spendClaim(row.fundingTxid!, 0, [
      new Uint8Array([0xaa]), // signature
      new Uint8Array([0xbb]), // refundScript — where a claim would carry the preimage
      new Uint8Array([0xcc]), // control block
    ])
    row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('stuck')
    expect(row.failureReason).toMatch(/something other than a matching claim/)
    expect(row.onchainRefundTxid).toBeTruthy()
    expect(await deps.onchain.transactionOutcome(row.onchainRefundTxid!)).toBe('unknown')
    return row
  }

  /** Records every raw transaction handed to the backend, and still broadcasts it. */
  const captureBroadcasts = (): string[] => {
    const broadcasts: string[] = []
    const original = deps.onchain.broadcastRaw.bind(deps.onchain)
    deps.onchain.broadcastRaw = async (txHex) => {
      broadcasts.push(txHex)
      return original(txHex)
    }
    return broadcasts
  }

  it('never retries the L1 refund of a stuck row on its own, however far past its deadline', async () => {
    const row = await driveToStuckOnUnreadableSpend()
    const broadcasts = captureBroadcasts()

    // `stuck` is not a key of LEGAL_EDGES and has no case in step(), and
    // findRecoverable() only selects NON_TERMINAL states — so neither the
    // per-row tick nor the sweep touches it. That is the gap reclaimOnchainHtlc
    // fills, and it must stay a gap: an automatic retry here would re-broadcast
    // a doomed double-spend every cycle for any row that got stuck because the
    // client had in fact already claimed.
    now = row.refundLocktime + 1
    expect(await deps.store.findRecoverable()).toEqual([])
    expect(await service.tickAll()).toEqual([])
    expect((await service.tick(row.id)).state).toBe('stuck')
    expect(broadcasts).toEqual([])
    expect((await deps.store.get(row.id)).onchainRefundTxid).toBe(row.onchainRefundTxid)
  })

  it('reclaimOnchainHtlc() re-broadcasts the solver’s own L1 refund for a row stuck on an unreadable spend', async () => {
    const row = await driveToStuckOnUnreadableSpend()
    const broadcasts = captureBroadcasts()

    // Re-broadcasting against an output that may already be spent is a
    // double-spend, and here that is safe rather than merely tolerable: both
    // legs of this HTLC spend the SAME output, so the worst case is a
    // transaction the network refuses to confirm — never a second payout. The
    // Arkade lockup has no such backstop, which is why refundNow() stays a
    // judgement call and this does not.
    const txid = await service.reclaimOnchainHtlc(row.id)
    expect(txid).toBeTruthy()
    expect(broadcasts).toHaveLength(1) // really went out — not a no-op reporting success

    const after = await deps.store.get(row.id)
    expect(after.onchainRefundTxid).toBe(txid)
    // Recorded on the row; the terminal verdict a human parked it at is not
    // rewritten — same treatment refundNow() gives refund_ark_txid.
    expect(after.state).toBe('stuck')
  })

  it('reclaimOnchainHtlc() refuses once the client has claimed, and hands back the preimage instead', async () => {
    const row = await driveToStuck()
    // The claim leaf carries no locktime (src/onchain/htlc.ts), so a client can
    // still claim long after htlcLocktime and long after the row went stuck.
    deps.onchain.spendClaim(row.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    const broadcasts = captureBroadcasts()
    // Cheap fees, so the sub-dust refusal below cannot be what stops this row:
    // the claim check has to be the thing that does, and dropping it has to
    // produce a real broadcast rather than a differently-worded refusal.
    deps.onchain.estimateFeeRate = async () => 1

    // A refund here could never confirm, and the preimage on that witness is
    // what actually recovers the swap — so it goes in the message rather than
    // being spent on a broadcast.
    await expect(service.reclaimOnchainHtlc(row.id)).rejects.toThrow(hex.encode(P))
    expect(broadcasts).toEqual([])
    expect((await deps.store.get(row.id)).onchainRefundTxid).toBeNull()
  })

  it('reclaimOnchainHtlc() refuses an unrefundable HTLC rather than pretending the retry helped', async () => {
    const row = await driveToStuck()
    const broadcasts = captureBroadcasts()

    await expect(service.reclaimOnchainHtlc(row.id)).rejects.toThrow(/cannot pay for its own/)
    await expect(service.reclaimOnchainHtlc(row.id)).rejects.toThrow(/330 sat dust limit/)
    expect(broadcasts).toEqual([])
    expect((await deps.store.get(row.id)).onchainRefundTxid).toBeNull()
  })

  it('reclaimOnchainHtlc() still refuses it at the relay minimum — the fee rate is no longer the lever', async () => {
    const row = await driveToStuck()
    // It was, while a sub-dust output was the refusal. With the fee capped at
    // what leaves dust, what reaches here is too small to buy relay at all.
    deps.onchain.setFeeRate(1)

    await expect(service.reclaimOnchainHtlc(row.id)).rejects.toThrow(/cannot pay for its own/)
    expect((await deps.store.get(row.id)).onchainRefundTxid).toBeNull()
  })

  it('reclaimOnchainHtlc() refuses a row that never funded an onchain HTLC rather than inventing an outpoint', async () => {
    // Overfunded: fails out of `quoted`, which was never exposed, so it lands
    // in `refused` with no funding txid. The override has no state gate on
    // purpose, so this is exactly the fat-finger it has to survive.
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 60_000 }])
    const row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('refused')
    expect(row.fundingTxid).toBeNull()
    // Record what was actually at the script, like the asset-vtxo refusal does — the refund
    // sweep and the P&L both need to know the overfunded amount, not guess it from the quote.
    expect(row.onchainLockupValue).toBe(60_000)

    const broadcasts = captureBroadcasts()
    await expect(service.reclaimOnchainHtlc(row.id)).rejects.toThrow(/nothing was ever broadcast/)
    expect(broadcasts).toEqual([])
  })

  it('reclaimOnchainHtlc() refuses to sign when the row no longer rebuilds the funded script', async () => {
    const row = await driveToStuck()
    // No store method can produce this: the columns the HTLC is rebuilt from
    // are fixed at quote time, and neither transition() nor patch() may touch
    // them. Written straight through the driver because that IS the case —
    // the branch is unreachable by construction, and what it must never do is
    // sign a spend against a script that is not what was funded. A second
    // attempt would rebuild identically, so refusing is the whole remedy.
    await deps.driver.run('UPDATE send_onchain_swap SET htlc_locktime = ? WHERE id = ?', [
      row.htlcLocktime + 600,
      row.id,
    ])
    const broadcasts = captureBroadcasts()

    await expect(service.reclaimOnchainHtlc(row.id)).rejects.toThrow(/does not match the funded pkScript/)
    expect(broadcasts).toEqual([])
    expect((await deps.store.get(row.id)).onchainRefundTxid).toBeNull()
  })

  /** Automatic refund and operator override on one row, the second entering mid-attempt. */
  const raceRefundAttempts = async (first: 'tick' | 'reclaim'): Promise<OnchainSendSwapRow> => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    const id = outcome.swap.id
    now = (await service.tick(id)).htlcLocktime + HTLC_REFUND_MTP_MARGIN + 1

    let broadcasts = 0
    const broadcastRaw = deps.onchain.broadcastRaw.bind(deps.onchain)
    deps.onchain.broadcastRaw = async (txHex) => {
      if (broadcasts++ > 0) throw new Error('txn-mempool-conflict')
      return broadcastRaw(txHex)
    }
    // Hold the leader mid-attempt; the follower's rate is what makes the txids differ.
    let entered: () => void = () => {}
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const arrived = new Promise<void>((resolve) => (entered = resolve))
    const estimateFeeRate = deps.onchain.estimateFeeRate.bind(deps.onchain)
    deps.onchain.estimateFeeRate = async () => {
      deps.onchain.estimateFeeRate = estimateFeeRate
      entered()
      await held
      return 4
    }

    const run = (which: 'tick' | 'reclaim') =>
      (which === 'tick' ? service.tick(id) : service.reclaimOnchainHtlc(id)).catch(() => null)
    const leading = run(first)
    await arrived
    await run(first === 'tick' ? 'reclaim' : 'tick')
    release()
    await leading
    return deps.store.get(id)
  }

  it.each(['tick', 'reclaim'] as const)(
    'never leaves a refund txid nobody broadcast when %s gets there first',
    async (first) => {
      const after = await raceRefundAttempts(first)
      expect(after.onchainRefundTxid).toBeTruthy()
      expect(await deps.onchain.transactionOutcome(after.onchainRefundTxid!)).not.toBe('unknown')
    },
  )

  it('refundSweep() refunds a refused row at once rather than at its deadline, and records the push', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    // Overfunded: fails out of `quoted`, which was never exposed, so it lands
    // in `refused` — the state the automatic sweep exists for.
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 60_000 }])
    let row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('refused')

    expect(now).toBeLessThan(row.refundLocktime)
    expect(await service.refundSweep()).toEqual([row.id])

    row = await deps.store.get(row.id)
    expect(row.refundArkTxid).toBe('refund-ark-txid')
    expect(row.refundOutcome).toBe('pushed')
  })

  it('refundSweep() leaves a refused row actionable when the lockup reads empty with no provable spend', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 60_000 }])
    const row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('refused')

    // ONE STALE READ: the `spendableOnly` view answers empty while the sats are
    // still at the script, so `deps.spent` stays empty and no spend is provable.
    deps.outputs.set(row.pkScript, [])
    deps.known.set(row.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 60_000 }])
    now = row.refundLocktime + 1

    const errors: string[] = []
    service.onTickError = (id) => errors.push(id)
    expect(await service.refundSweep()).toEqual([])
    expect(errors).toEqual([row.id])

    // Left untouched, so `findRefundable` — which filters `refund_outcome IS
    // NULL` (src/db/onchainSwaps.ts) — still returns it. Without that the sweep
    // gets exactly one look at a row whose money never moved.
    expect((await deps.store.get(row.id)).refundOutcome).toBeNull()
    expect(await deps.store.findRefundable(now)).toHaveLength(1)

    // And the next sweep, once the view catches up, does the real thing.
    deps.outputs.set(row.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 60_000 }])
    expect(await service.refundSweep()).toEqual([row.id])
    expect((await deps.store.get(row.id)).refundOutcome).toBe('pushed')
  })

  // The production shape: a quote nobody funded, swept for the process's life.
  it('refundSweep() does not blame indexer lag for a script the indexer has no output for', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    now += DEFAULT_ONCHAIN_LOCKUP_TIMEOUT
    const row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('refused')
    expect(row.failureReason).toBe('lockup timeout')

    now = row.refundLocktime + 1
    const errors: unknown[] = []
    service.onTickError = (_id, error) => errors.push(error)
    expect(await service.refundSweep()).toEqual([])

    expect((await deps.store.get(row.id)).refundOutcome).toBeNull()
    expect(await deps.store.findRefundable(now)).toHaveLength(1)

    expect(String(errors[0])).not.toMatch(/indexer lag/)
    expect(String(errors[0])).toMatch(/unfiltered view reports no output at this lockup script/)
  })

  it('refundSweep() re-reads an unknown lockup only once per recheck window, still reporting it every sweep', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    now += DEFAULT_ONCHAIN_LOCKUP_TIMEOUT
    const row = await service.tick(outcome.swap.id)
    now = row.refundLocktime + 1
    const reads = vi.spyOn(deps.arkade, 'findLockups')
    const errors: unknown[] = []
    service.onTickError = (_id, error) => errors.push(error)

    expect(await service.refundSweep()).toEqual([])
    now += UNKNOWN_LOCKUP_RECHECK_SECONDS - 1
    expect(await service.refundSweep()).toEqual([])
    expect(reads).toHaveBeenCalledTimes(1)
    expect(errors.map(String)).toEqual([String(errors[0]), String(errors[0])])

    // A late funding is still refunded, one window later.
    deps.outputs.set(row.pkScript, [{ txid: 'late-lockup-tx', vout: 0, value: 50_000 }])
    now += 1
    expect(await service.refundSweep()).toEqual([row.id])
    expect(reads).toHaveBeenCalledTimes(2)
  })

  it('refundSweep() forgets a parked verdict once its row is no longer refundable', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    now += DEFAULT_ONCHAIN_LOCKUP_TIMEOUT
    const row = await service.tick(outcome.swap.id)
    now = row.refundLocktime + 1
    const parked = (service as unknown as { unknownLockups: Map<string, unknown> }).unknownLockups

    await service.refundSweep()
    expect(parked.size).toBe(1)
    await deps.store.patch(row.id, { refund_outcome: 'external' })
    await service.refundSweep()
    expect(parked.size).toBe(0)
  })

  it('refundSweep() stops calling a stale read temporary once it outlasts the lockup timeout', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 60_000 }])
    const row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('refused')

    // Genuine lag: spendable reads empty, the indexer still reports an output.
    deps.outputs.set(row.pkScript, [])
    deps.known.set(row.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 60_000 }])

    const errors: unknown[] = []
    service.onTickError = (_id, error) => errors.push(error)

    now = row.refundLocktime + 1
    expect(await service.refundSweep()).toEqual([])
    expect(String(errors[0])).toMatch(/behind/)

    now = row.refundLocktime + DEFAULT_ONCHAIN_LOCKUP_TIMEOUT + 1
    expect(await service.refundSweep()).toEqual([])
    expect(String(errors[1])).toMatch(/needs a human/)

    for (const error of errors) {
      expect(String(error)).toMatch(/spendable view is empty/)
      expect(String(error)).toMatch(/unfiltered view still reports an unspent output/)
    }

    // The escalation is in the words, not in a verdict about where money went.
    expect((await deps.store.get(row.id)).refundOutcome).toBeNull()
    expect(await deps.store.findRefundable(now)).toHaveLength(1)
  })

  it('refundSweep() releases the client lockup of a refunded row, but only once the refund is reorg-deep', async () => {
    const row = await driveToRefunded()

    expect(await service.refundSweep()).toEqual([])
    now += CLIENT_LOCKUP_RELEASE_DELAY_SECONDS
    expect(now).toBeLessThan(row.refundLocktime)
    expect(await service.refundSweep()).toEqual([row.id])

    const after = await deps.store.get(row.id)
    expect(after.refundArkTxid).toBe('refund-ark-txid')
    expect(after.refundOutcome).toBe('pushed')
    expect(after.state).toBe('refunded')
  })

  it('refundSweep() hands the operator the preimage instead of releasing, when a reorg swapped our refund for their claim', async () => {
    const row = await driveToRefunded()
    deps.onchain.spendClaim(row.fundingTxid!, 0, [
      new Uint8Array([0xaa]),
      P,
      new Uint8Array([0xbb]),
      new Uint8Array([0xcc]),
    ])
    now += CLIENT_LOCKUP_RELEASE_DELAY_SECONDS

    const errors: unknown[] = []
    service.onTickError = (_id, error) => errors.push(error)
    expect(await service.refundSweep()).toEqual([])
    expect(String(errors[0])).toContain(hex.encode(P))

    expect((await deps.store.get(row.id)).refundOutcome).toBeNull()
    expect(await deps.arkade.findLockups(row.pkScript)).toHaveLength(1)
  })

  it('refundSweep() never releases the lockup while the funding output reads unspent', async () => {
    const row = await driveToRefunded(false)
    now += CLIENT_LOCKUP_RELEASE_DELAY_SECONDS

    expect(await service.refundSweep()).toEqual([])
    expect((await deps.store.get(row.id)).refundOutcome).toBeNull()
    expect(await deps.arkade.findLockups(row.pkScript)).toHaveLength(1)
  })

  it('refundSweep() records a refunded row whose lockup is already empty as external', async () => {
    const row = await driveToRefunded()
    deps.outputs.set(row.pkScript, [])
    deps.spent.add(row.pkScript)
    now += CLIENT_LOCKUP_RELEASE_DELAY_SECONDS

    expect(await service.refundSweep()).toEqual([])
    const after = await deps.store.get(row.id)
    expect(after.refundOutcome).toBe('external')
    expect(after.refundArkTxid).toBeNull()
  })

  it('does not time out the onchain HTLC before htlcLocktime', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    let row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim')

    now = row.htlcLocktime - 1
    row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('awaiting_claim') // still waiting — not yet timed out
  })

  it('retries a failed refund broadcast rather than failing the row — same convention as submitFunding', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!outcome.accepted) throw new Error('expected acceptance')
    deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    let row = await service.tick(outcome.swap.id)
    now = row.htlcLocktime + HTLC_REFUND_MTP_MARGIN + 1

    const originalBroadcast = deps.onchain.broadcastRaw.bind(deps.onchain)
    deps.onchain.broadcastRaw = async () => {
      throw new Error('simulated broadcast failure')
    }
    await expect(service.tick(outcome.swap.id)).rejects.toThrow('simulated broadcast failure')
    row = await deps.store.get(outcome.swap.id)
    expect(row.state).toBe('refunding_onchain') // not stuck — a transient failure, next sweep retries

    deps.onchain.broadcastRaw = originalBroadcast
    row = await service.tick(outcome.swap.id)
    expect(row.state).toBe('refunding_onchain')
    deps.onchain.mineBlocks(1)
    expect((await service.tick(outcome.swap.id)).state).toBe('refunded')
  })

  it('refuses an out-of-range amount', async () => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 5,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    expect(outcome).toEqual({ accepted: false, reason: 'amount_out_of_range' })
  })

  it('refuses a duplicate live preimage hash', async () => {
    await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    const second = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    expect(second).toEqual({ accepted: false, reason: 'duplicate_swap' })
  })

  describe('admission against the onchain float', () => {
    const withFloat = (sats: number | null, fundingFeeSats = 200) =>
      new OnchainSendSwapService({
        store: deps.store,
        onchain: deps.onchain,
        arkade: deps.arkade,
        limits: { minSats: 1_000, maxSats: 1_000_000 },
        maxExposedSats: 1_000_000,
        totalCommitted: () => deps.store.committedSats(),
        admission: new AdmissionControl(),
        network: 'regtest',
        signer,
        refundDestinationScript,
        float: { read: () => (sats === null ? null : { sats, ageMs: 0 }), fundingFeeSats: () => fundingFeeSats },
        now: clock,
      })

    const ask = (service: OnchainSendSwapService) =>
      service.quote({
        paymentHash,
        amountSats: 50_000,
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      })

    it('quotes when the wallet covers the payout and the broadcast', async () => {
      expect(await ask(withFloat(50_200))).toMatchObject({ accepted: true })
    })

    it('refuses a wallet holding exactly the payout and nothing for the fee', async () => {
      expect(await ask(withFloat(50_000))).toEqual({ accepted: false, reason: 'insufficient_float' })
    })

    it('refuses one sat short of the requirement', async () => {
      expect(await ask(withFloat(50_199))).toEqual({ accepted: false, reason: 'insufficient_float' })
    })

    it('names the float rather than the cap', async () => {
      const outcome = await ask(withFloat(0))
      expect(outcome).toMatchObject({ accepted: false, reason: 'insufficient_float' })
    })

    it('counts payouts already owed by rows that have not funded yet', async () => {
      const service = withFloat(100_000)
      expect(await ask(service)).toMatchObject({ accepted: true })
      const second = await service.quote({
        paymentHash: otherPaymentHash,
        amountSats: 50_000,
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      })
      expect(second).toEqual({ accepted: false, reason: 'insufficient_float' })
    })

    it('refuses while the reading is unavailable, including after invalidation', async () => {
      expect(await ask(withFloat(null))).toEqual({ accepted: false, reason: 'insufficient_float' })
    })

    it('leaves a deployment that wires no float exactly as it was', async () => {
      expect(await ask(service)).toMatchObject({ accepted: true })
    })

    it('still refuses on the exposure cap when THAT is what bound', async () => {
      const capped = new OnchainSendSwapService({
        store: deps.store,
        onchain: deps.onchain,
        arkade: deps.arkade,
        limits: { minSats: 1_000, maxSats: 1_000_000 },
        maxExposedSats: 1_000,
        totalCommitted: () => deps.store.committedSats(),
        admission: new AdmissionControl(),
        network: 'regtest',
        signer,
        refundDestinationScript,
        float: { read: () => ({ sats: 10_000_000, ageMs: 0 }), fundingFeeSats: () => 200 },
        now: clock,
      })
      expect(await ask(capped)).toEqual({ accepted: false, reason: 'provider_at_capacity' })
    })
  })

  describe('minimumPayoutSats()', () => {
    const serviceCharging = (fee: Fee, minSats: number, feeRate?: () => number | null) =>
      new OnchainSendSwapService({
        store: deps.store,
        onchain: deps.onchain,
        arkade: deps.arkade,
        limits: { minSats, maxSats: 1_000_000 },
        maxExposedSats: 1_000_000,
        totalCommitted: () => deps.store.committedSats(),
        admission: new AdmissionControl(),
        network: 'regtest',
        signer,
        refundDestinationScript,
        fee,
        feeRate,
        now: clock,
      })

    it('is what the smallest admissible give pays out after this corridor’s fee', () => {
      expect(serviceCharging({ bps: 100, flatSats: 50 }, 10_000).minimumPayoutSats()).toBe(9_850)
    })

    it('previews current prices without opening or reserving a swap', async () => {
      const priced = serviceCharging({ bps: 100, flatSats: 50 }, 1_000)
      const before = await deps.store.committedSats()
      expect(priced.previewAmounts(10_000, 'from')).toEqual({ fromAmount: 10_000, toAmount: 9_850 })
      expect(priced.previewAmounts(9_850, 'to')).toEqual({ fromAmount: 10_000, toAmount: 9_850 })
      expect(priced.previewAmounts(999, 'from')).toBeUndefined()
      expect(serviceCharging({ bps: 0, flatSats: 900 }, 1_000).previewAmounts(1000, 'from')).toBeUndefined()
      expect(await deps.store.committedSats()).toBe(before)
    })

    it('previews at the network-fee cap, so a quote after the sample rises still meets the bid', async () => {
      let sample = 100
      const priced = new OnchainSendSwapService({
        store: deps.store,
        onchain: deps.onchain,
        arkade: deps.arkade,
        limits: { minSats: 1_000, maxSats: 1_000_000 },
        maxExposedSats: 1_000_000,
        totalCommitted: () => deps.store.committedSats(),
        admission: new AdmissionControl(),
        network: 'regtest',
        signer,
        refundDestinationScript,
        pricing: networkFeePricing({ base: { bps: 100, flatSats: 50 }, costSats: () => sample, capSats: 400 }),
        now: clock,
      })
      const bid = priced.previewAmounts(10_000, 'from')
      sample = 400
      const close = await priced.quote({
        paymentHash,
        amountSats: 10_000,
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      })
      if (!close.accepted || !bid) throw new Error('expected a bid and an accepted close')
      expect(close.swap.payoutSats).toBeGreaterThanOrEqual(bid.toAmount)
    })

    it('bids no exact-out amount whose close, at the live fee, falls under the minimum', () => {
      const priced = new OnchainSendSwapService({
        store: deps.store,
        onchain: deps.onchain,
        arkade: deps.arkade,
        limits: { minSats: 10_000, maxSats: 1_000_000 },
        maxExposedSats: 1_000_000,
        totalCommitted: () => deps.store.committedSats(),
        admission: new AdmissionControl(),
        network: 'regtest',
        signer,
        refundDestinationScript,
        pricing: networkFeePricing({ base: { bps: 0, flatSats: 0 }, costSats: () => 100, capSats: 400 }),
        now: clock,
      })
      // At the cap 9,600 needs 10,000 in; the live close asks 9,700, under the minimum.
      expect(priced.previewAmounts(9_600, 'to')).toBeUndefined()
      expect(priced.previewAmounts(9_900, 'to')).toEqual({ fromAmount: 10_300, toAmount: 9_900 })
    })

    it('tracks the configured minimum, not a constant', () => {
      const free = { bps: 0, flatSats: 0 }
      expect(serviceCharging(free, 20_000).minimumPayoutSats()).toBe(20_000)
      expect(serviceCharging(free, 5_000).minimumPayoutSats()).toBe(5_000)
    })

    it('never reports a floor below the dust a payout must clear, plus its own refund', () => {
      const tiny = { bps: 0, flatSats: 900 }
      expect(serviceCharging(tiny, 1_000).minimumPayoutSats()).toBe(ONCHAIN_DUST_SATS + REFUND_VSIZE)
      expect(serviceCharging(tiny, 1_000, () => 5).minimumPayoutSats()).toBe(ONCHAIN_DUST_SATS + REFUND_VSIZE * 5)
    })
  })

  it('settleRefundDeposits() is empty on a backend whose receive address needs no settling', async () => {
    // FakeOnchainBackend, like the LND adapter, hands out an ordinary address
    // that is spendable once paid, and so implements no settle step at all.
    // The optional call must degrade to "nothing to do", not to a crash.
    await expect(service.settleRefundDeposits()).resolves.toEqual([])
  })

  it('settleRefundDeposits() hands back exactly what the backend settled, failures included', async () => {
    const settlements = [
      { settled: true as const, txid: 'txa', vout: 0, reference: 'transfer-a' },
      { settled: false as const, txid: 'txb', vout: 1, reason: 'backend unavailable' },
    ]
    const settling = new OnchainSendSwapService({
      store: deps.store,
      onchain: Object.assign(new FakeOnchainBackend(), { settleReceiveAddress: async () => settlements }),
      arkade: deps.arkade,
      limits: { minSats: 1_000, maxSats: 1_000_000 },
      maxExposedSats: 1_000_000,
      totalCommitted: () => deps.store.committedSats(),
      admission: new AdmissionControl(),
      network: 'regtest',
      signer,
      refundDestinationScript,
      now: clock,
    })

    // Unsettled deposits come back alongside settled ones rather than being
    // filtered or thrown: the refund they belong to already succeeded, and the
    // operator's log is what turns a stuck one into something a human sees.
    await expect(settling.settleRefundDeposits()).resolves.toEqual(settlements)
  })

  // `findOutputs` on the HTLC address is what proves whether sats left.
  describe('the approval gate', () => {
    const gated = (approvalGate: ApprovalCheck) =>
      new OnchainSendSwapService({
        store: deps.store,
        onchain: deps.onchain,
        arkade: deps.arkade,
        limits: { minSats: 1_000, maxSats: 1_000_000 },
        maxExposedSats: 1_000_000,
        totalCommitted: () => deps.store.committedSats(),
        admission: new AdmissionControl(),
        network: 'regtest',
        signer,
        refundDestinationScript,
        approvalGate,
        now: clock,
      })

    const fundedRow = async (svc: OnchainSendSwapService) => {
      const outcome = await svc.quote({
        paymentHash,
        amountSats: 50_000,
        payoutPubkey,
        refundAddress: REFUND_ADDRESS,
        clientRefundPubkey,
      })
      if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`)
      deps.outputs.set(outcome.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
      return outcome.swap
    }

    it('DOES NOT broadcast the HTLC while the gate holds', async () => {
      const svc = gated(async () => ({ proceed: false, reason: APPROVAL_REFUSAL }))
      const swap = await fundedRow(svc)
      const row = await svc.tick(swap.id)
      expect(row.state).toBe('funded')
      expect(await deps.onchain.findOutputs({ address: row.onchainAddress })).toHaveLength(0)
    })

    it('refuses to fund a lockup the client unrolled while the gate held it', async () => {
      let proceed = false
      const svc = gated(async () => (proceed ? { proceed: true } : { proceed: false, reason: APPROVAL_REFUSAL }))
      const swap = await fundedRow(svc)
      expect((await svc.tick(swap.id)).state).toBe('funded')

      deps.outputs.delete(swap.pkScript)
      proceed = true
      const row = await svc.tick(swap.id)
      expect(row.state).toBe('refused')
      expect(await deps.onchain.findOutputs({ address: row.onchainAddress })).toHaveLength(0)
    })

    it('refuses when what is left at the lockup is an asset vtxo a claim cannot spend', async () => {
      let proceed = false
      const svc = gated(async () => (proceed ? { proceed: true } : { proceed: false, reason: APPROVAL_REFUSAL }))
      const swap = await fundedRow(svc)
      expect((await svc.tick(swap.id)).state).toBe('funded')

      deps.outputs.set(swap.pkScript, [
        { txid: 'lockup-tx', vout: 1, value: 20_000 },
        { txid: 'asset-tx', vout: 0, value: 30_000, assets: [{ assetId: 'a'.repeat(64), amount: 1n }] },
      ])
      proceed = true
      const row = await svc.tick(swap.id)
      expect(row.state).toBe('refused')
      expect(row.failureReason).toContain('lockup holds 20000 of 50000 sats')
      expect(await deps.onchain.findOutputs({ address: row.onchainAddress })).toHaveLength(0)
    })

    it('broadcasts once the gate proceeds', async () => {
      const svc = gated(async () => ({ proceed: true }))
      const swap = await fundedRow(svc)
      const row = await svc.tick(swap.id)
      expect(row.state).toBe('awaiting_claim')
      expect(await deps.onchain.findOutputs({ address: row.onchainAddress })).toHaveLength(1)
    })

    it('asks about the client lockup amount and the row id', async () => {
      const asked: { swapId: string; assetId: string | null; amount: bigint }[] = []
      const svc = gated(async (swap) => {
        asked.push(swap)
        return { proceed: false, reason: APPROVAL_REFUSAL }
      })
      const swap = await fundedRow(svc)
      await svc.tick(swap.id)
      expect(asked).toEqual([{ swapId: swap.id, assetId: null, amount: 50_000n }])
    })

    // `recoverFunding` drives a row whose broadcast may have gone out, so gating
    // it would strand a crashed funding behind a human.
    it('does NOT gate the recovery path for a row already in funding_onchain', async () => {
      const asked: { swapId: string; assetId: string | null; amount: bigint }[] = []
      const svc = gated(async (swap) => {
        asked.push(swap)
        return { proceed: false, reason: APPROVAL_REFUSAL }
      })
      const swap = await fundedRow(svc)
      await deps.store.transition(swap.id, 'quoted', 'funded', {})
      await deps.store.transition(swap.id, 'funded', 'funding_onchain', {})
      asked.length = 0
      await svc.tick(swap.id)
      expect(asked).toEqual([])
      const row = await deps.store.get(swap.id)
      expect(await deps.onchain.findOutputs({ address: row.onchainAddress })).toHaveLength(1)
    })
  })
})

/**
 * `findLockups` is `spendableOnly`, so once the batch is swept `pushRefund`
 * throws every pass and the output wedges float recovery. Reaching it costs a
 * batch round, so the unattended sweep must not.
 */
describe('the swept Arkade lockup', () => {
  const SWEPT = [{ txid: 'e'.repeat(64), vout: 0, value: 50_000 }]
  let deps: Awaited<ReturnType<typeof buildDeps>>
  let service: OnchainSendSwapService

  beforeEach(async () => {
    now = 1_800_000_000
    deps = await buildDeps()
    service = new OnchainSendSwapService({
      store: deps.store,
      onchain: deps.onchain,
      arkade: deps.arkade,
      limits: { minSats: 1_000, maxSats: 1_000_000 },
      maxExposedSats: 1_000_000,
      totalCommitted: () => deps.store.committedSats(),
      admission: new AdmissionControl(),
      network: 'regtest',
      signer,
      refundDestinationScript,
      now: clock,
    })
  })

  const quoteRefused = async (paymentHash: string) => {
    const outcome = await service.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
      requesterKey: 'client',
    })
    if (!outcome.accepted) throw new Error(`fixture quote refused: ${outcome.reason}`)
    await deps.store.fail(outcome.swap.id, 'quoted', 'lockup timeout')
    return deps.store.get(outcome.swap.id)
  }

  const withSweptOps = () => {
    const refundSwept = vi.fn(async () => 'batch-txid')
    Object.assign(deps.arkade, { findSweptLockups: async () => SWEPT, refundSwept })
    return refundSwept
  }

  it('refundSweptLockup refunds a refused row and records the outcome', async () => {
    const refundSwept = withSweptOps()
    const row = await quoteRefused('11'.repeat(32))

    expect(await service.refundSweptLockup(row.pkScript)).toEqual({
      swapId: row.id,
      txid: 'batch-txid',
      recorded: true,
    })
    expect(refundSwept).toHaveBeenCalledOnce()
    const after = await deps.store.get(row.id)
    expect(after.refundOutcome).toBe('pushed')
    expect(after.refundArkTxid).toBe('batch-txid')
  })

  it('refundNow reaches the batch refund; the unattended sweep does not', async () => {
    const refundSwept = withSweptOps()
    const row = await quoteRefused('22'.repeat(32))

    // The sweep reads an empty spendable set and refuses to record anything —
    // the existing discipline, unchanged.
    expect(await service.refundSweep()).toEqual([])
    expect(refundSwept).not.toHaveBeenCalled()

    expect(await service.refundNow(row.id)).toBe('batch-txid')
    expect(refundSwept).toHaveBeenCalledOnce()
  })

  it('refundNow still refuses an empty script rather than recording a refund', async () => {
    // No swept outputs either: `nothing-at-script` is unprovable, so the
    // existing refusal stands.
    Object.assign(deps.arkade, { findSweptLockups: async () => [], refundSwept: vi.fn() })
    const row = await quoteRefused('33'.repeat(32))
    await expect(service.refundNow(row.id)).rejects.toThrow(/no spend is provable/)
  })
})

describe('OnchainSendSwapService.tick — onPlanned', () => {
  type Deps = ConstructorParameters<typeof OnchainSendSwapService>[0]
  type OnPlanned = NonNullable<Deps['onPlanned']>
  let deps: Awaited<ReturnType<typeof buildDeps>>

  beforeEach(async () => {
    now = 1_800_000_000
    deps = await buildDeps()
  })

  const watched = (onPlanned?: OnPlanned, over: Partial<Deps> = {}) =>
    new OnchainSendSwapService({
      store: deps.store,
      onchain: deps.onchain,
      arkade: deps.arkade,
      limits: { minSats: 1_000, maxSats: 1_000_000 },
      maxExposedSats: 1_000_000,
      totalCommitted: () => deps.store.committedSats(),
      admission: new AdmissionControl(),
      network: 'regtest',
      signer,
      refundDestinationScript,
      now: clock,
      onPlanned,
      ...over,
    })
  const funded = async (svc: OnchainSendSwapService) => {
    const quoted = await svc.quote({
      paymentHash,
      amountSats: 50_000,
      payoutPubkey,
      refundAddress: REFUND_ADDRESS,
      clientRefundPubkey,
    })
    if (!quoted.accepted) throw new Error(`fixture quote refused: ${quoted.reason}`)
    deps.outputs.set(quoted.swap.pkScript, [{ txid: 'lockup-tx', vout: 0, value: 50_000 }])
    return quoted.swap.id
  }
  const withoutIds = ({ id: _id, createdAt: _at, ...row }: OnchainSendSwapRow) => row

  it('is told each step once with the reads behind it, before the step is carried out', async () => {
    const told: unknown[] = []
    const svc = watched(async (row, next, seen) => {
      const fundings = (await deps.onchain.findOutputs({ address: row.onchainAddress })).length
      told.push([row.state, next.do, Object.keys(seen).sort().join(), fundings])
    })
    expect((await svc.tick(await funded(svc))).state).toBe('awaiting_claim')
    expect(told).toEqual([
      ['quoted', 'adopt_lockup', 'available,lockups,now', 0],
      ['funded', 'enter_funding', 'approved,available,lockupHeld,now,ownsLockup,providerKeyCurrent', 0],
      ['awaiting_claim', 'wait', 'now,spend', 1],
    ])
  })

  it('hands over what each read answered, and leaves a read the planner did not make absent', async () => {
    const seenAt: Record<string, Parameters<OnPlanned>[2]> = {}
    const svc = watched(async (row, _next, seen) => void (seenAt[row.state] = seen))
    await svc.tick(await funded(svc))
    expect(seenAt.quoted).toMatchObject({
      lockups: { held: 50_000, spendable: [{ value: 50_000 }] },
      available: [{ txid: 'lockup-tx', vout: 0, value: 50_000 }],
    })
    expect(seenAt.funded).toMatchObject({ approved: true, lockupHeld: 50_000, ownsLockup: true, now })
    expect(seenAt.awaiting_claim).toMatchObject({ spend: null })
    expect(seenAt.awaiting_claim).not.toHaveProperty('fundingOutcome')
    expect(seenAt.awaiting_claim).not.toHaveProperty('available')
  })

  it('makes the same reads in the same order with a listener as without one', async () => {
    const drive = async (onPlanned?: OnPlanned) => {
      deps = await buildDeps()
      const made: string[] = []
      const findLockups = deps.arkade.findLockups
      deps.arkade.findLockups = async (pkScript) => (made.push('findLockups'), findLockups(pkScript))
      const findSpend = deps.onchain.findSpend.bind(deps.onchain)
      deps.onchain.findSpend = async (outpoint) => (made.push('findSpend'), findSpend(outpoint))
      const svc = watched(onPlanned)
      const id = await funded(svc)
      await svc.tick(id)
      now += 30 * 3_600
      return { made, row: await svc.tick(id) }
    }
    const alone = await drive()
    now = 1_800_000_000
    const listened = await drive(async () => undefined)
    expect(alone.made).toEqual(['findLockups', 'findLockups', 'findLockups', 'findSpend', 'findSpend', 'findSpend'])
    expect(listened.made).toEqual(alone.made)
    expect([listened.row.state, listened.row.failureReason]).toEqual([alone.row.state, alone.row.failureReason])
  })

  it.each([
    ['rejects', async () => Promise.reject(new Error('listener broke'))],
    [
      'throws before it returns',
      () => {
        throw new Error('listener broke')
      },
    ],
  ])('goes on as planned when the listener %s', async (_how, onPlanned) => {
    const svc = watched(onPlanned as OnPlanned)
    expect((await svc.tick(await funded(svc))).state).toBe('awaiting_claim')
  })

  it('stops waiting for a listener that never answers', async () => {
    const silent = watched(() => new Promise<void>(() => {}))
    const id = await funded(silent)
    vi.useFakeTimers()
    try {
      const ticked = silent.tick(id)
      await vi.advanceTimersByTimeAsync(10_000)
      expect((await ticked).state).toBe('awaiting_claim')
    } finally {
      vi.useRealTimers()
    }
  })

  it('tells of a lockup another swap took, and refuses as it does with no listener', async () => {
    const told: unknown[] = []
    const taken = { claimCollateral: async () => false }
    const svc = watched(async (row, next, seen) => void told.push([row.state, next, seen.ownsLockup]), taken)
    const row = await svc.tick(await funded(svc))
    expect(told.at(-1)).toEqual(['funded', { do: 'fail', reason: COLLATERAL_ALREADY_ASSIGNED }, false])

    deps = await buildDeps()
    const alone = watched(undefined, taken)
    expect(withoutIds(await alone.tick(await funded(alone)))).toEqual(withoutIds(row))
    expect(row).toMatchObject({ state: 'refused', failureReason: COLLATERAL_ALREADY_ASSIGNED, fundingTxid: null })
  })
})
