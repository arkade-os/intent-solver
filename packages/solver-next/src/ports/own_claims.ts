/** Proof that a client's lockup was claimed by us, for a claim that landed before its transaction was saved. */
export interface OwnClaims {
  /** True only when a spend of the lockup shows our preimage and no output we adopted is left unclaimed by us. */
  isClaimedByUs(swapId: string): Promise<boolean>
}
