import { SwapChangedSinceLoad, SwapNotFound, SwapStore } from '@arkade-os/solver-next/domain/shared/error.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import type { OnchainQuoteRecord } from '@arkade-os/solver-corridors/db/onchainSwaps.js'
import type { HoldState as TodaysHold } from '@arkade-os/solver-core/ports/lightning.js'
import { Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import type { ClientLockupOutput, LockupContract } from '@arkade-os/solver-next/ports/arkade.js'
import type { HoldState } from '@arkade-os/solver-next/ports/lightning.js'
import type { SwapRepository } from '@arkade-os/solver-next/ports/swap_repository.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'

/** A lockup output as production reads and spends it. */
export type TodaysOutput = Omit<ClientLockupOutput, 'txid' | 'expiresAt'> & {
  readonly txid: string
  readonly expiresAt?: number
}

export const withTxid = <T extends { readonly txid: string }>(told: T): Omit<T, 'txid'> & { readonly txid: Txid } => ({
  ...told,
  txid: Txid.of(told.txid),
})

export const fromToday = ({ expiresAt, ...output }: TodaysOutput): ClientLockupOutput =>
  expiresAt === undefined ? withTxid(output) : { ...withTxid(output), expiresAt: Timestamp.ofUnixSeconds(expiresAt) }

export const toToday = ({ expiresAt, ...output }: ClientLockupOutput): TodaysOutput =>
  expiresAt === undefined ? output : { ...output, expiresAt: expiresAt.toUnixSeconds() }

export const holdFromToday = ({ status, expiresAt }: TodaysHold): HoldState => ({
  status,
  expiresAt: Timestamp.ofUntrustedSeconds(expiresAt),
})

export const lockupContract = (paymentHash: string, payoutSats: number): LockupContract => ({
  id: SwapId.of('swap-1'),
  paymentHash: Hashlock.of(paymentHash),
  outputScript: OutputScript.of('5120aa'),
  lockupAddress: 'tark1lockup',
  payoutAddress: 'tark1payout',
  payoutSats,
  claimPacket: null,
  refundLocktime: 9_000,
  claimDelay: 512,
  refundDelay: 1_024,
  refundWithoutReceiverDelay: 1_536,
  receiverPubkey: '02',
  receiverScript: OutputScript.of('51'),
  operatorPubkey: '04',
  emulatorPubkey: '05',
  clientRefundPubkey: '03',
  refundScript: OutputScript.of('52'),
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
