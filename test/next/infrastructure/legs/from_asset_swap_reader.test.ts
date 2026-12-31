import { describe, expect, it } from 'vitest'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { FromAssetSwapReader } from '@arkade-os/solver-next/infrastructure/legs/from_asset_swap_reader.js'
import { swapFromAssetRfqRow } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_row.js'
import type { SwapContract, SwapContractDeposit } from '@arkade-os/solver-next/ports/arkade.js'
import { t } from '../../domain/support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

const NOW = 1_800_000_000
const ASSET = `${'aa'.repeat(32)}0100`
const OTHER = `${'ab'.repeat(32)}0100`
const AMOUNT = 10_000n

const OFFER: SwapContract = {
  id: SwapId.of('swap-1'),
  outputScript: OutputScript.of('5120dd'),
  depositAssetId: null,
  depositAmount: AMOUNT,
  payoutAssetId: ASSET,
  payoutAmount: 25_000n,
  deposit: null,
  fillPhase: null,
}
const FOR_SATS: SwapContract = { ...OFFER, depositAssetId: ASSET, payoutAssetId: null }
const BETWEEN_ASSETS: SwapContract = { ...OFFER, depositAssetId: ASSET, payoutAssetId: OTHER }

const sats = (amount: bigint, more: Partial<SwapContractDeposit> = {}): SwapContractDeposit => ({
  txid: Txid.of('dep'),
  vout: 1,
  sats: amount,
  assets: [],
  ...more,
})
const asset = (amount: bigint, assetId = ASSET, more: Partial<SwapContractDeposit> = {}): SwapContractDeposit =>
  sats(330n, { assets: [{ assetId, amount }], ...more })

const swapIn = (state: 'quoted' | 'funded' | 'filling' | 'filled', offer: SwapContract) =>
  swapFromAssetRfqRow({
    id: offer.id,
    state,
    fillPhase: null,
    updatedAt: NOW - 10,
    rfqId: 'rfq-1',
    fromAssetId: offer.depositAssetId,
    fromAmount: offer.depositAmount,
    fromFlatFee: null,
    toAssetId: offer.payoutAssetId,
    toAmount: offer.payoutAmount,
    validUntil: NOW + 30,
    depositTxid: offer.deposit?.txid ?? null,
    depositVout: offer.deposit?.vout ?? null,
    fillTxid: null,
    failureReason: null,
    contractVersion: null,
  })

/** A script holding what it is told to. The adapter's part of the contract is kept: it hands over only what is accepted. */
const see = async (
  state: Parameters<typeof swapIn>[0],
  offer: SwapContract,
  deposit: SwapContractDeposit | null,
  now = NOW,
) => {
  let asked = 0
  const leg = new FromAssetSwapReader(
    { of: async () => offer },
    {
      at: async (_offer, accept) => {
        asked += 1
        return deposit !== null && accept(deposit) ? deposit : null
      },
    },
  )
  return { seen: await leg.observe(swapIn(state, offer), t(now)), asked }
}

const locked = (units: bigint, at = NOW) => ({ state: 'locked', units, refundOpensAt: t(at), reference: 'dep:1' })

const PENDING = { state: 'pending', sent: 'maybe', resend: 'unsafe' }

describe('a deposit awaited at an offer', () => {
  it('is pending while nothing of the asset is there', async () => {
    expect((await see('quoted', OFFER, null)).seen).toEqual(PENDING)
    expect((await see('quoted', FOR_SATS, asset(AMOUNT, OTHER))).seen).toEqual(PENDING)
  })

  it('is locked once the amount is there, or more: the client can take it back at any moment', async () => {
    expect((await see('quoted', OFFER, sats(AMOUNT))).seen).toEqual(locked(AMOUNT))
    expect((await see('quoted', OFFER, sats(AMOUNT + 1n))).seen).toEqual(locked(AMOUNT + 1n))
    expect((await see('quoted', FOR_SATS, asset(AMOUNT))).seen).toEqual(locked(AMOUNT))
  })

  it('counts an asset over every entry that carries it', async () => {
    const halves = sats(330n, {
      assets: [
        { assetId: ASSET, amount: AMOUNT / 2n },
        { assetId: ASSET, amount: AMOUNT / 2n },
      ],
    })
    expect((await see('quoted', FOR_SATS, halves)).seen).toEqual(locked(AMOUNT))
  })

  it('is unusable when short, with what the client has there to take back and where it sits', async () => {
    const short = {
      state: 'unusable',
      reason: Reason.of(ReasonCode.DepositShort),
      units: AMOUNT - 1n,
      reference: 'dep:1',
      sent: 'maybe',
    }
    expect((await see('quoted', OFFER, sats(AMOUNT - 1n))).seen).toEqual(short)
    expect((await see('quoted', FOR_SATS, asset(AMOUNT - 1n))).seen).toEqual(short)
  })

  it('is not looked for once the quote has lapsed', async () => {
    expect(await see('quoted', OFFER, sats(AMOUNT), NOW + 30)).toEqual({ seen: locked(AMOUNT, NOW + 30), asked: 1 })
    expect(await see('quoted', OFFER, sats(AMOUNT), NOW + 31)).toEqual({ seen: PENDING, asked: 0 })
  })

  it('counts, between two assets, only the exact amount with no other asset beside it', async () => {
    expect((await see('quoted', BETWEEN_ASSETS, asset(AMOUNT))).seen).toEqual(locked(AMOUNT))
    expect((await see('quoted', BETWEEN_ASSETS, asset(AMOUNT + 1n))).seen).toEqual(PENDING)
    expect((await see('quoted', BETWEEN_ASSETS, asset(AMOUNT - 1n))).seen).toEqual(PENDING)
    const mixed = sats(330n, {
      assets: [
        { assetId: ASSET, amount: AMOUNT },
        { assetId: OTHER, amount: 1n },
      ],
    })
    expect((await see('quoted', BETWEEN_ASSETS, mixed)).seen).toEqual(PENDING)
  })
})

describe('a deposit already on record', () => {
  const RECORDED = { txid: Txid.of('dep'), vout: 1 }

  it('is locked with what is there now, short or not: whether that is enough is for the decision', async () => {
    const offer = { ...OFFER, deposit: RECORDED }
    expect((await see('funded', offer, sats(AMOUNT))).seen).toEqual(locked(AMOUNT))
    expect((await see('funded', offer, sats(AMOUNT - 1n))).seen).toEqual(locked(AMOUNT - 1n))
    expect((await see('funded', offer, null)).seen).toEqual(PENDING)
  })

  it('is read after the quote has lapsed too: the decision refuses, not the leg', async () => {
    const offer = { ...OFFER, deposit: RECORDED }
    expect((await see('funded', offer, sats(AMOUNT), NOW + 31)).seen).toEqual(locked(AMOUNT, NOW + 31))
  })

  it('follows a deposit of one asset to another output', async () => {
    const offer = { ...OFFER, deposit: RECORDED }
    const moved = sats(AMOUNT, { txid: Txid.of('other'), vout: 0 })
    expect((await see('funded', offer, moved)).seen).toEqual({ ...locked(AMOUNT), reference: 'other:0' })
  })

  it('counts, between two assets, only the output on record', async () => {
    const offer = { ...BETWEEN_ASSETS, deposit: RECORDED }
    expect((await see('funded', offer, asset(AMOUNT))).seen).toEqual(locked(AMOUNT))
    expect((await see('funded', offer, asset(AMOUNT, ASSET, { vout: 2 }))).seen).toEqual(PENDING)
    expect((await see('funded', { ...offer, deposit: null }, asset(AMOUNT))).seen).toEqual(PENDING)
  })

  it('is not read once it is collected', async () => {
    expect(await see('filled', { ...OFFER, deposit: RECORDED }, sats(AMOUNT))).toEqual({
      seen: { state: 'unknown' },
      asked: 0,
    })
  })
})
