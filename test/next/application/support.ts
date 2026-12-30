import { SwapChangedSinceLoad, SwapNotFound, SwapStore } from '@arkade-os/solver-next/domain/shared/error.js'
import type { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import type { OnchainQuoteRecord } from '@arkade-os/solver-corridors/db/onchainSwaps.js'
import type { LockupContract } from '@arkade-os/solver-next/ports/arkade.js'
import type { SwapRepository } from '@arkade-os/solver-next/ports/swap_repository.js'

export const lockupContract = (paymentHash: string, payoutSats: number): LockupContract => ({
  id: 'swap-1',
  paymentHash,
  pkScript: '5120aa',
  lockupAddress: 'tark1lockup',
  payoutAddress: 'tark1payout',
  payoutSats,
  claimPacket: null,
  refundLocktime: 9_000,
  claimDelay: 512,
  refundDelay: 1_024,
  refundWithoutReceiverDelay: 1_536,
  receiverPubkey: '02',
  receiverPkScript: '51',
  operatorPubkey: '04',
  emulatorPubkey: '05',
  clientRefundPubkey: '03',
  refundPkScript: '52',
  nonInteractiveParameters: true,
})

/** An onchain send as production quotes it: the HTLC's locktime, then four hours to the lockup's. */
export const onchainSendQuote = (id: string, paymentHash: string, quotedAt: number): OnchainQuoteRecord => ({
  id,
  paymentHash,
  amountSats: 10_030,
  payoutSats: 10_000,
  refundLocktime: quotedAt + 25_800,
  providerPubkey: '22'.repeat(32),
  serverPubkey: '44'.repeat(32),
  claimDelay: 512,
  refundDelay: 1_024,
  refundWithoutReceiverDelay: 1_536,
  pkScript: '66'.repeat(34),
  lockupAddress: 'tark1lockup',
  refundPkScript: '77'.repeat(34),
  emulatorPubkey: '55'.repeat(32),
  clientRefundPubkey: '88'.repeat(32),
  receiverPkScript: '99'.repeat(34),
  nonInteractiveParameters: true,
  payoutPubkey: '33'.repeat(32),
  htlcPubkey: '22'.repeat(32),
  htlcLocktime: quotedAt + 11_400,
  minConfirmations: 1,
  onchainAddress: 'bcrt1phtlc',
  onchainPkScript: 'aa'.repeat(34),
})

const STORE = SwapStore.LightningSend

/** Swaps kept in memory under a version counter, with every save on record. */
export class MemorySwaps implements SwapRepository {
  private readonly held = new Map<string, Swap>()
  readonly saved: Swap[] = []
  /** Runs once before the next save, as another writer would. */
  beforeSave: (() => Promise<void>) | null = null

  constructor(...swaps: Swap[]) {
    for (const swap of swaps) {
      this.held.set(swap.id, swap)
    }
  }

  async load(id: SwapId): Promise<Swap> {
    const swap = this.held.get(id)
    if (swap === undefined) {
      throw new SwapNotFound(STORE, id)
    }
    return swap
  }

  async save(swap: Swap): Promise<Swap> {
    const interfere = this.beforeSave
    this.beforeSave = null
    await interfere?.()
    if (this.held.get(swap.id)?.version !== swap.version) {
      throw new SwapChangedSinceLoad(STORE, swap.id)
    }
    const next = Swap.restore(swap.snapshot, swap.version + 1)
    this.held.set(swap.id, next)
    this.saved.push(next)
    return next
  }
}
