import { NothingSent, RuleViolated, SettleBlocked } from '../../domain/shared/error.js'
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
import { Transfer, type FromLeg } from '../../ports/leg.js'
import { FromArkadeReader, type ClientLockupSettings } from './from_arkade_reader.js'

/** Rows halted with these words are put back on the claim path at boot, so they must stay as they are. */
const CLAIM_UNPROVEN = 'while claiming; no claim txid recorded'

const key = (output: Outpoint): string => `${output.txid}:${output.vout}`
const total = (outputs: readonly { value: number }[]): number => outputs.reduce((sum, output) => sum + output.value, 0)

/** `FromArkadeReader` as a leg that acts: it claims the lockup with the preimage, or hands it back to the client. */
export class FromArkade implements FromLeg {
  private readonly reader: FromArkadeReader

  constructor(
    private readonly contracts: ClientLockupContracts,
    private readonly arkade: ClientLockups,
    settings: ClientLockupSettings,
    private readonly spends: ClientLockupSpends,
  ) {
    this.reader = new FromArkadeReader(contracts, arkade, settings)
  }

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    const isPaid = swap.to.state !== LegState.Pending && swap.to.state !== LegState.Locking
    return isPaid ? this.observeClaim(swap) : this.reader.observe(swap, now)
  }

  // Reads only. A lockup that reads short is not a lockup claimed: a swept or lagging output reads the same as
  // a spent one, and a claim on record does not tell them apart either. `settle` finds out.
  private async observeClaim(swap: Swap): Promise<Observation> {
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
      throw new RuleViolated(`swap ${swap.id}: no preimage to claim the lockup with`)
    }
    const contract = await this.contracts.contract(swap.id)
    const all = await this.arkade.available(contract)
    const outputs = claimableOf(contract, all)
    const heldSats = total(outputs)
    if (heldSats < contract.amountSats) {
      return this.settleShort(contract, preimage, heldSats)
    }
    const { txid, spent } = await this.spends.claim(contract, outputs, preimage)
    await this.returnUnadopted(contract, all)
    return this.transferOf(contract, Reference.of(txid), outputs, spent)
  }

  // A payment that reached the address after adoption is the client's: it goes back with the claim, not at the
  // refund deadline. A refund that fails must not undo a claim that is out, so the deadline is left to return it.
  private async returnUnadopted(contract: ClientLockupContract, all: readonly ClientLockupOutput[]): Promise<void> {
    const adoptedKeys = new Set((contract.adopted ?? all).map(key))
    const later = all.filter((output) => !adoptedKeys.has(key(output)))
    if (later.length > 0) {
      await this.spends.refund(contract, later).catch(() => undefined)
    }
  }

  // Our own claim may be the reason the lockup reads short: the server took it and its answer was lost.
  private async settleShort(contract: ClientLockupContract, preimage: string, heldSats: number): Promise<Transfer> {
    const short = `lockup holds ${heldSats} < amount ${contract.amountSats}`
    const isSpent = await this.spends.isSpendProven(contract)
    if (!isSpent && !(await this.spends.isRefundOpen(contract))) {
      throw new RuleViolated(`swap ${contract.id}: ${short} while claiming but no spend is provable`)
    }
    const claim = isSpent ? await this.spends.finalizePendingClaim(contract, preimage) : null
    if (claim !== null) {
      return this.transferOf(contract, Reference.of(claim), [], [])
    }
    // A claim that landed before its transaction was saved: the swap is settled, and names no transaction.
    if (await this.spends.isClaimedByUs(contract)) {
      return Transfer.final()
    }
    throw new SettleBlocked(`${short} ${CLAIM_UNPROVEN}; needs review`)
  }

  // As today: what a claim left out once the client can take it back is a person's to look at, and the
  // transaction of the claim stays on record either way.
  private async transferOf(
    contract: ClientLockupContract,
    reference: Reference,
    outputs: readonly ClientLockupOutput[],
    spent: readonly Outpoint[],
  ): Promise<Transfer> {
    const left = await this.uncollected(contract, outputs, spent)
    if (left?.length === 0) {
      return Transfer.final(reference)
    }
    if (left !== null && (await this.spends.isRefundOpen(contract))) {
      throw new SettleBlocked(`lockup output(s) ${left.join(', ')} uncollected at the refund deadline`, reference)
    }
    return Transfer.partial(reference)
  }

  // The claim is out by now: a read that fails must not lose its transaction, so null only leaves it open.
  private async uncollected(
    contract: ClientLockupContract,
    outputs: readonly ClientLockupOutput[],
    spent: readonly Outpoint[],
  ): Promise<string[] | null> {
    const spentKeys = new Set(spent.map(key))
    const skipped = outputs.map(key).filter((output) => !spentKeys.has(output))
    try {
      return [...new Set([...skipped, ...(await this.spends.uncollected(contract, spent))])]
    } catch {
      return null
    }
  }

  async refund(swap: Swap): Promise<Transfer> {
    if (!swap.hasDepositToReturn) {
      throw new RuleViolated(`swap ${swap.id}: the lockup is handed back only once the swap is refused`)
    }
    const contract = await this.contracts.contract(swap.id)
    if (!(await this.spends.canRefundNow(contract))) {
      throw new NothingSent(`swap ${swap.id}: the lockup cannot be handed back yet`)
    }
    const outputs = await this.arkade.available(contract)
    if (outputs.length === 0) {
      if (await this.spends.isSpendProven(contract)) {
        return Transfer.final()
      }
      throw new NothingSent(`swap ${swap.id}: the lockup is empty and no spend of it is proven`)
    }
    const { txid, spent } = await this.spends.refund(contract, outputs)
    const reference = Reference.of(txid)
    return spent.length === outputs.length ? Transfer.final(reference) : Transfer.partial(reference)
  }
}

// Only what was adopted: a later payment to the public address is the client's. Outputs that carry assets are
// spent only when the plain ones fall short, as a lockup paid out against one still has to be claimed.
const claimableOf = (contract: ClientLockupContract, all: readonly ClientLockupOutput[]): ClientLockupOutput[] => {
  const adoptedKeys = contract.adopted === null ? null : new Set(contract.adopted.map(key))
  const adopted = adoptedKeys === null ? [...all] : all.filter((output) => adoptedKeys.has(key(output)))
  const plain = adopted.filter((output) => !output.assets?.length)
  return total(plain) >= contract.amountSats ? plain : adopted
}
