/**
 * The Arkade operations a corridor orchestrator needs, shaped for injection.
 *
 * The interfaces live in the ARKADE package, not beside one corridor's
 * orchestrator: every corridor (BTC and EVM alike) drives the same wallet
 * through these shapes, and a corridor package must compile without importing
 * another corridor's orchestrator to name them. The production bridges stay
 * corridor-side (`send/arkadeOps.ts`, `receive/arkadeOps.ts`); what moved here
 * is the CONTRACT both bridge to.
 */

import type { UnilateralDelays } from '@arkade-os/solver-core/core/timelocks.js'
import type { ArkadeClaimAttempt, FundedOutput, LockupSpendEvidence } from './wallet.js'
import type { CovenantScriptRow } from './covenantRow.js'
import type { SaveUnrolledSpend, UnrolledSpendRecord, UnrolledSpendStep } from './unrolledSpend.js'
import type { SweptClaimEvidence, SweptClaimJournal } from './sweptClaimEvidence.js'
import type { SweptClaimCommitment, SweptClaimPrepared, SweptClaimRegistration } from './sweptClaim.js'

/** The Arkade operations the send-side orchestrators need, shaped for injection. */
export interface ArkadeOps {
  /** Provider x-only pubkey, hex. Receiver on this leg; claims with the preimage. */
  providerPubkey: string
  /** Arkade server x-only pubkey, hex. */
  serverPubkey: string
  /** Emulator pubkey (compressed hex) the refund covenant is built against. */
  emulatorPubkey: string
  /** A client-named co-signer key other than {@link emulatorPubkey}, or null to refuse. Absent: refuse every such key. */
  cosignerKeyFor?(requested: string): Promise<string | null>
  /**
   * The provider's own Arkade receiving address, decoded to its pkScript
   * (hex) — where `nonInteractiveClaim` must pay. The same general-purpose
   * destination `claim()` already sends interactive claims to.
   */
  receiverPkScript: string
  delays: UnilateralDelays
  boardingExitDelay?: number
  /** bech32 prefix for Arkade addresses. */
  hrp: string
  findLockups(pkScriptHex: string): Promise<FundedOutput[]>
  /**
   * Whether every output this script ever held is provably spent — the evidence
   * a refund sweep needs before recording a refund somebody else pushed.
   *
   * Answers false when the indexer knows nothing about the script: that is read
   * lag, not proof. Separate from {@link findLockups} because that read is
   * `spendableOnly`, so its empty answer cannot tell a spend apart from a view
   * that has not caught up.
   */
  lockupProvablySpent(pkScriptHex: string): Promise<boolean>
  /** The same read, separating the permanent "no output at all" from the lag {@link lockupProvablySpent} folds it in with. */
  lockupSpendEvidence(pkScriptHex: string): Promise<LockupSpendEvidence>
  /** Spend the claim leaf of the script the row describes, revealing the preimage. */
  claim(row: CovenantScriptRow, outputs: FundedOutput[], preimageHex: string): Promise<string>
  claimDetailed?(
    row: CovenantScriptRow,
    outputs: FundedOutput[],
    preimageHex: string,
  ): Promise<{ txid: string; inputsActuallySubmitted: FundedOutput[] }>
  claimJournaled?(
    row: CovenantScriptRow,
    outputs: FundedOutput[],
    preimageHex: string,
    beforeSubmit: (attempt: ArkadeClaimAttempt) => Promise<void>,
    retry?: ArkadeClaimAttempt,
  ): Promise<{ txid: string; inputsActuallySubmitted: FundedOutput[] }>
  /** Finalize our claim arkd accepted without finalizing; its Arkade txid, or null when the lockup's spend is not that. */
  finalizePendingClaim?(
    row: CovenantScriptRow,
    preimageHex: string,
    expected?: ArkadeClaimAttempt,
  ): Promise<string | null>
  hasCompetingClaim?(expected: ArkadeClaimAttempt): Promise<boolean>
  /** Push the covenant refund of the script the row describes. Needs no keys of ours. */
  refund(row: CovenantScriptRow, outputs: FundedOutput[]): Promise<string>
  findLockupOutpoints?(
    pkScriptHex: string,
  ): Promise<{ txid: string; vout: number; value?: number; spent: boolean; unrolled: boolean }[]>
  /** The preimage revealed by whatever spent `outpoints`, verified against the hash, or null — lets a claim that landed before a crash be recognised as ours. */
  findClaimPreimage?(
    outpoints: readonly { txid: string; vout: number }[],
    paymentHashHex: string,
  ): Promise<Uint8Array | null>
  /** One step of the co-signed L1 claim of one output the client unrolled. Absent: it waits for the operator. */
  claimUnrolled?(
    row: CovenantScriptRow,
    lockup: { txid: string; vout: number },
    record: UnrolledSpendRecord | null,
    save: SaveUnrolledSpend,
    preimageHex: string,
  ): Promise<UnrolledSpendStep>
  /** The SWEPT outputs `spendableOnly` excludes. OPTIONAL with {@link refundSwept}: a build on the earlier interface — a fork, a test's fake — must still work. */
  findSweptLockups?(pkScriptHex: string): Promise<FundedOutput[]>
  /** Through a BATCH, the one shape reaching a swept input; it costs a whole round, so only the operator refunds and the float pass call it. */
  refundSwept?(row: CovenantScriptRow, swept: readonly FundedOutput[]): Promise<string>
  claimSwept?(
    row: CovenantScriptRow,
    swept: readonly FundedOutput[],
    preimageHex: string,
    expectedSats: number,
    onRegistered: (registration: SweptClaimRegistration) => Promise<void>,
    onCommitmentValidated: (commitment: SweptClaimCommitment) => Promise<void>,
    onPrepared?: (prepared: SweptClaimPrepared) => Promise<void>,
  ): Promise<string>
  verifySweptClaim?(journal: SweptClaimJournal): Promise<SweptClaimEvidence>
  deleteSweptClaim?(deleteProof: string): Promise<void>
}

/**
 * The packet and covenant tree travel together so a claimer can reconstruct the spend.
 */
export interface ClaimPacketStamp {
  packet: Uint8Array
  /** `VtxoScript.encode()` form, for `PSBT_OUT_TAP_TREE`. */
  tapTree: Uint8Array
}

/** The Arkade operations the receive orchestrator needs, shaped for injection. */
export interface ReceiveArkadeOps {
  /**
   * The solver's own x-only key. Plays the covenant's `client` role on this
   * leg — the funder-refund fallback — NOT the `receiver` role: the solver
   * funds the lockup here, so it needs `client`'s "needs nobody" recourse,
   * not `receiver`'s claim path. See `src/arkade/covenant.ts`'s role-inversion
   * note.
   */
  solverPubkey: string
  serverPubkey: string
  emulatorPubkey: string
  /** @see ArkadeOps.cosignerKeyFor */
  cosignerKeyFor?(requested: string): Promise<string | null>
  /** Where the solver's own refund must land — the `refundWithoutReceiver` leaf's destination on this leg. */
  solverRefundPkScript: string
  delays: UnilateralDelays
  /** bech32 prefix for Arkade addresses. */
  hrp: string
  /** max(dust, vtxoMinAmount): the smallest lockup arkd funds. Left out, the receive quotes check no floor. */
  minOutputSats?: number
  findLockups(pkScriptHex: string): Promise<FundedOutput[]>
  /**
   * Every outpoint this script has EVER held, spent ones included, with the
   * value each carried.
   *
   * The spend-aware read `findLockups` cannot be: it is `spendableOnly`, so a
   * lockup that was funded and then claimed vanishes from it — and on THIS leg
   * that blind spot is a double-spend of the provider's own capital, because
   * the funding decision is made against it. See `whenArmed`. `unrolled`: spent on
   * BITCOIN, so a claim of it reveals `P` in an L1 witness only.
   */
  findLockupOutpoints(
    pkScriptHex: string,
  ): Promise<{ txid: string; vout: number; value: number; spent: boolean; unrolled: boolean }[]>
  /** Pay `amountSats` from the solver's own Arkade balance to `address` — funds the lockup. @returns the Arkade txid. */
  fund(address: string, amountSats: number, stamp?: ClaimPacketStamp): Promise<string>
  /** Push the covenant refund of the script the row describes, back to the solver's own address. Needs no client keys. */
  refund(row: CovenantScriptRow, outputs: readonly FundedOutput[]): Promise<string>
  /** Finalize our refund arkd accepted or already finalized; its Arkade txid, or null when the lockup's spend is not that. */
  finalizePendingRefund?(row: CovenantScriptRow): Promise<string | null>
  /** Read the preimage back out of whichever transaction claimed one of `outpoints`, verified against `paymentHashHex`. */
  findClaimPreimage(
    outpoints: readonly { txid: string; vout: number }[],
    paymentHashHex: string,
  ): Promise<Uint8Array | null>
  /** One step of the co-signed L1 refund of a lockup the client unrolled. Absent: it waits for the operator. */
  refundUnrolled?(
    row: CovenantScriptRow,
    lockup: { txid: string; vout: number },
    record: UnrolledSpendRecord | null,
    save: SaveUnrolledSpend,
  ): Promise<UnrolledSpendStep>
}
