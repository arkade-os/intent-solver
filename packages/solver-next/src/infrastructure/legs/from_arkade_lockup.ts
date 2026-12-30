import { ClaimWithoutPreimage, RefundBeforeRefusal, ShortLockupUnproven } from '../../domain/shared/error.js'
import { Reason } from '../../domain/shared/reason.js'
import type { Timestamp } from '../../domain/shared/time.js'
import { LegState, Observation, Reference } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import type {
  ClientLockupContract,
  ClientLockupContracts,
  ClientLockupOutput,
  ClientLockups,
  ClientLockupSpends,
  Outpoint,
} from '../../ports/arkade.js'
import {
  DepositReturnKind,
  SettlementKind,
  Transfer,
  type DepositReturn,
  type FromLeg,
  type Settlement,
} from '../../ports/leg.js'
import { FromArkadeLockupReader, key, total, type ClientLockupSettings } from './from_arkade_lockup_reader.js'

/** `FromArkadeLockupReader` as a leg that acts: it claims the lockup with the preimage, or hands it back to the client. */
export class FromArkadeLockup implements FromLeg {
  readonly settlement: Settlement = { kind: SettlementKind.ByClaim, settle: (swap) => this.settle(swap) }
  readonly depositReturn: DepositReturn = { kind: DepositReturnKind.ByUs, refund: (swap) => this.refund(swap) }
  private readonly reader: FromArkadeLockupReader

  constructor(
    private readonly contracts: ClientLockupContracts,
    private readonly arkade: ClientLockups,
    settings: ClientLockupSettings,
    private readonly spends: ClientLockupSpends,
  ) {
    this.reader = new FromArkadeLockupReader(contracts, arkade, settings)
  }

  // A lockup that reads short is not a lockup claimed: a swept or lagging output reads the same. `settle` finds out.
  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    const isPaid = swap.hasFillStarted && !swap.isFilling
    if (!isPaid) {
      return this.reader.observe(swap, now)
    }
    if (swap.preimage === null) {
      return Observation.unknown()
    }

    const contract = await this.contracts.contract(swap.id)
    const heldSats = total(claimableOf(contract, await this.arkade.available(contract)))
    if (heldSats < contract.amountSats) {
      return Observation.unknown()
    }
    const held = { units: BigInt(heldSats) }
    return (await this.spends.isRefundOpen(contract)) ? Observation.refundable(held) : Observation.locked(held)
  }

  async settle(swap: Swap): Promise<Transfer> {
    const { preimage } = swap
    if (preimage === null) {
      throw new ClaimWithoutPreimage(swap.id)
    }
    const contract = await this.contracts.contract(swap.id)
    const all = await this.arkade.available(contract)
    const outputs = claimableOf(contract, all)
    const heldSats = total(outputs)

    // Our own claim may be the reason the lockup reads short: the operator took it and its answer was lost.
    if (heldSats < contract.amountSats) {
      // Taking these is a spend on Bitcoin or a claim from the operator, which this leg does not make.
      const { unrolled, swept } = await this.spends.displaced(contract)
      if (unrolled.length > 0) {
        return Transfer.blocked(Reason.lockupUnrolled(unrolled))
      }
      if (swept.length > 0) {
        return Transfer.blocked(Reason.lockupSwept(swept))
      }
      const isSpent = await this.spends.isSpendProven(contract)
      if (!isSpent && !(await this.spends.isRefundOpen(contract))) {
        throw new ShortLockupUnproven(contract.id, heldSats, contract.amountSats)
      }
      const claim = isSpent ? await this.spends.finalizePendingClaim(contract, preimage) : null
      if (claim !== null) {
        return this.transferOf(contract, Reference.of(claim), [], [])
      }
      // A claim that landed before its transaction was saved: the swap is settled, and names no transaction.
      if (await this.spends.isClaimedByUs(contract)) {
        return Transfer.nothingLeft()
      }
      return Transfer.blocked(Reason.claimUnproven({ heldSats, amountSats: contract.amountSats }))
    }

    const { txid, spent } = await this.spends.claim(contract, outputs, preimage)

    // What arrived after adoption is the client's. A refund that fails must not undo a claim that is already out.
    const adoptedKeys = new Set((contract.adopted ?? all).map(key))
    const later = all.filter((output) => !adoptedKeys.has(key(output)))
    if (later.length > 0) {
      await this.spends.refund(contract, later).catch(() => undefined)
    }
    return this.transferOf(contract, Reference.of(txid), outputs, spent)
  }

  // What a claim left out once the client can take it back is a person's to look at.
  private async transferOf(
    contract: ClientLockupContract,
    reference: Reference,
    outputs: readonly ClientLockupOutput[],
    spent: readonly Outpoint[],
  ): Promise<Transfer> {
    const spentKeys = new Set(spent.map(key))
    const skipped = outputs.map(key).filter((output) => !spentKeys.has(output))
    // The claim is out by now: a read that fails must not lose its transaction, so it only leaves the claim open.
    let left: string[] | null
    try {
      left = [...new Set([...skipped, ...(await this.spends.uncollected(contract, spent))])]
    } catch {
      left = null
    }

    if (left?.length === 0) {
      return Transfer.final(reference)
    }
    if (left !== null && (await this.spends.isRefundOpen(contract))) {
      return Transfer.blockedAfterPartial(Reason.outputsUncollected(left), reference)
    }
    return Transfer.partial(reference)
  }

  async refund(swap: Swap): Promise<Transfer> {
    if (!swap.hasDepositToReturn && !swap.hasDepositLeftAfterRefund) {
      throw new RefundBeforeRefusal(swap.id)
    }
    const contract = await this.contracts.contract(swap.id)
    if (!(await this.spends.canRefundNow(contract))) {
      return Transfer.notSent(`swap ${swap.id}: the lockup cannot be handed back yet`)
    }
    const outputs = await this.arkade.available(contract)
    if (outputs.length === 0) {
      if (await this.spends.isSpendProven(contract)) {
        return Transfer.nothingLeft()
      }
      // Only a claim from the operator reaches a swept output, which this leg does not make: a person does.
      const { swept } = await this.spends.displaced(contract)
      if (swept.length > 0) {
        return Transfer.blocked(Reason.lockupSwept(swept))
      }
      return Transfer.notSent(`swap ${swap.id}: the lockup is empty and no spend of it is proven`)
    }
    const { txid, spent } = await this.spends.refund(contract, outputs)
    const reference = Reference.of(txid)
    return spent.length === outputs.length ? Transfer.final(reference) : Transfer.partial(reference)
  }

  // The address is the client's to pay or not: there is nothing to close.
  async closeDeposit(): Promise<void> {}
}

// Only what was adopted: a later payment to the public address is the client's. Outputs that carry assets are
// spent only when the plain ones fall short, as a lockup paid out against one still has to be claimed.
const claimableOf = (contract: ClientLockupContract, all: readonly ClientLockupOutput[]): ClientLockupOutput[] => {
  const adoptedKeys = contract.adopted === null ? null : new Set(contract.adopted.map(key))
  const adopted = adoptedKeys === null ? [...all] : all.filter((output) => adoptedKeys.has(key(output)))
  const plain = adopted.filter((output) => !output.assets?.length)
  return total(plain) >= contract.amountSats ? plain : adopted
}
