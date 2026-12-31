import type { ValueOf } from '../domain/shared/brand.js'
import type { SwapId } from '../domain/shared/ids.js'
import type { OutputScript } from '../domain/shared/output_script.js'
import type { Duration, Timestamp } from '../domain/shared/time.js'
import type { Txid } from '../domain/shared/txid.js'
import type { Hashlock, Preimage } from '../domain/swap/hashlock.js'

/** The contract our fill is locked under within Arkade, as it was quoted. Nothing in it changes afterwards. */
export interface LockupContract {
  readonly id: SwapId
  readonly paymentHash: Hashlock
  readonly outputScript: OutputScript
  readonly lockupAddress: string
  readonly payoutSats: number
  readonly payoutAddress: string
  readonly claimPacket: string | null
  /** Seconds or a block height, in whichever unit the contract was built with. */
  readonly refundLocktime: number
  readonly claimDelay: number
  readonly refundDelay: number
  readonly refundWithoutReceiverDelay: number
  readonly receiverPubkey: string
  readonly receiverScript: OutputScript | null
  readonly operatorPubkey: string
  readonly emulatorPubkey: string | null
  readonly clientRefundPubkey: string | null
  readonly refundScript: OutputScript | null
  readonly nonInteractiveParameters: boolean | null
}

export interface Outpoint {
  readonly txid: Txid
  readonly vout: number
}

// An adapter may carry more on these; the leg hands them back to `refund` untouched.
export interface FundedOutput extends Outpoint {
  readonly value: number
}

/** An output the script ever held. `unrolled`: a unilateral exit took it onto Bitcoin. */
export interface LockupOutpoint extends FundedOutput {
  readonly spent: boolean
  readonly unrolled: boolean
}

/** A read the indexer cut short throws: part of a lockup is never answered as the whole. */
export interface ArkadeLockups {
  readonly canRefundUnrolled: boolean
  spendable(contract: LockupContract): Promise<FundedOutput[]>
  history(contract: LockupContract): Promise<LockupOutpoint[]>
  /**
   * The preimage a claim of one of these outpoints revealed, within Arkade or on Bitcoin. Null while none is
   * readable. Throws when an unrolled outpoint cannot be read on Bitcoin: null there would hide a claim.
   */
  claimPreimage(
    contract: LockupContract,
    outpoints: readonly (Outpoint & { unrolled?: boolean })[],
  ): Promise<Uint8Array | null>
  /** Null only when it is certain nothing left our wallet; any other failure throws. */
  fund(contract: LockupContract): Promise<Txid | null>
  /** The spend names the outputs it took: an adapter may leave out one that is about to expire. */
  refund(contract: LockupContract, outputs: readonly FundedOutput[]): Promise<LockupSpend>
  /** Our own refund that the operator accepted before its answer was lost, finished now. Null when there is none. */
  finalizePendingRefund(contract: LockupContract): Promise<Txid | null>
  isRefundOpen(contract: LockupContract): Promise<boolean>
  /** An estimate when the contract counts blocks. */
  refundOpensAt(contract: LockupContract): Promise<Timestamp>
  /** After funding, with no help from the operator or the client. */
  unilateralRefundDelay(contract: LockupContract): Duration
}

export interface LockupContracts {
  contract(swapId: SwapId): Promise<LockupContract>
}

/** An output at a client's lockup. `assets`: it carries more than sats, and a plain claim cannot spend it. */
export interface ClientLockupOutput extends FundedOutput {
  readonly assets?: readonly unknown[]
  /** When the batch it sits in expires. Absent when that is unknown or does not apply. */
  readonly expiresAt?: Timestamp
}

/** The contract a client's lockup is under, and what we took on when we adopted it. */
export interface ClientLockupContract {
  readonly id: SwapId
  readonly outputScript: OutputScript
  readonly amountSats: number
  /** Null until the lockup is adopted. */
  readonly lockedSats: number | null
  readonly adopted: readonly FundedOutput[] | null
  readonly quotedAt: Timestamp
  /** The refund deadline the quote was priced on. Null on swaps quoted before it was kept. */
  readonly quotedRefundOpensAt: Timestamp | null
  /** Seconds or a block height, in whichever unit the contract was built with. */
  readonly refundLocktime: number
  readonly refundWithoutReceiverDelay: number
}

export interface ClientLockups {
  /** Every output a claim could still reach. A read cut short throws. */
  available(contract: ClientLockupContract): Promise<ClientLockupOutput[]>
  isClaimKeyCurrent(contract: ClientLockupContract): boolean
  /** Whether a claim still works after the outputs' batch expired. Where it does not, the expiry is a deadline. */
  canClaimExpiredBatch(contract: ClientLockupContract): boolean
  /** An estimate when the contract counts blocks. */
  refundOpensAt(contract: ClientLockupContract): Promise<Timestamp>
  unilateralRefundDelay(contract: ClientLockupContract): Duration
}

export interface ClientLockupContracts {
  contract(swapId: SwapId): Promise<ClientLockupContract>
}

/** A transaction that spent outputs of a lockup. An adapter leaves out an output that is about to expire. */
export interface LockupSpend {
  readonly txid: Txid
  readonly spent: readonly Outpoint[]
}

/** Adopted outputs a claim within Arkade can no longer reach, by where they went. */
export interface DisplacedOutputs {
  readonly unrolled: readonly string[]
  readonly swept: readonly string[]
}

/** What claiming a client's lockup, or handing it back, takes beyond reading it. */
export interface ClientLockupSpends {
  /** Whether the client can take the lockup back now, asked in the unit the contract counts in. */
  isRefundOpen(contract: ClientLockupContract): Promise<boolean>
  /** True only when it is certain the lockup was spent. A read that shows nothing there proves nothing. */
  isSpendProven(contract: ClientLockupContract): Promise<boolean>
  /** Tried again with the same outputs, it makes the same transaction. Every asset on an output is carried along. */
  claim(
    contract: ClientLockupContract,
    outputs: readonly ClientLockupOutput[],
    preimage: Preimage,
  ): Promise<LockupSpend>
  /** Adopted outputs nothing shows claimed by us, `spentNow` counted as claimed. None where no record tells. */
  uncollected(contract: ClientLockupContract, spentNow: readonly Outpoint[]): Promise<readonly string[]>
  /** Our own claim that the operator took before its answer was lost, finished now. Null when there is none. */
  finalizePendingClaim(contract: ClientLockupContract, preimage: Preimage): Promise<Txid | null>
  /** Never an output a claim of ours spent: only what left the lockup some other way. */
  displaced(contract: ClientLockupContract): Promise<DisplacedOutputs>
  /** True only when a spend of the lockup shows our preimage and no adopted output is left unclaimed by us. */
  isClaimedByUs(contract: ClientLockupContract): Promise<boolean>
  /** Whether a refund can be sent now: the contract lets one go before its locktime, or the locktime has passed. */
  canRefundNow(contract: ClientLockupContract): Promise<boolean>
  /** Pays the outputs to the client's refund address, the only place the contract lets them go. */
  refund(contract: ClientLockupContract, outputs: readonly ClientLockupOutput[]): Promise<LockupSpend>
}

export const FillPhase = {
  /** Nothing is sent yet. */
  Selecting: 'selecting',
  Submitting: 'submitting',
} as const

export type FillPhase = ValueOf<typeof FillPhase>

/** The contract a client deposits at, as it was quoted, and what is on record about its deposit and its fill. */
export interface SwapContract {
  readonly id: SwapId
  readonly outputScript: OutputScript
  /** Null where the client deposits sats. */
  readonly depositAssetId: string | null
  readonly depositAmount: bigint
  readonly payoutAssetId: string | null
  readonly payoutAmount: bigint
  /** Null until a deposit is on record. */
  readonly deposit: Outpoint | null
  readonly fillPhase: FillPhase | null
}

export interface SwapContracts {
  of(swapId: SwapId): Promise<SwapContract>
}

export interface SwapContractDeposit extends Outpoint {
  readonly sats: bigint
  readonly assets: readonly { readonly assetId: string; readonly amount: bigint }[]
}

export interface SwapContractDeposits {
  /** The largest live output at the contract's script that `accept` lets through. Null when there is none. */
  at(contract: SwapContract, accept: (deposit: SwapContractDeposit) => boolean): Promise<SwapContractDeposit | null>
}

export interface SwapContractFills {
  /**
   * Pays the client and takes their deposit in one transaction, and answers its id. `beforeSending` is asked
   * once the coins are chosen: on false nothing is sent. Throws `SwapContractFillNotSent` when nothing was sent and a later
   * try may be, `SwapContractDepositGone` when the deposit is gone. After any other throw nobody knows whether it left.
   */
  fill(contract: SwapContract, beforeSending: () => Promise<boolean>): Promise<Txid>
}

/** Once a fill is submitting, only the rail can say whether it was sent: a pass that finds it so must not send again. */
export interface FillPhases {
  /** False when another pass is submitting or the swap moved on: nothing may be sent. */
  startSubmitting(swapId: SwapId): Promise<boolean>
  backToSelecting(swapId: SwapId): Promise<void>
}

export interface Inventory {
  /** What can be spent right now, by asset id; sats are under null. */
  available(): Promise<ReadonlyMap<string | null, bigint>>
}
