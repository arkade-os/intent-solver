import { RuleViolated } from '../../domain/shared/error.js'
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

  // A lockup that reads short is not a lockup claimed: a swept or lagging output reads the same as a spent one.
  private async observeClaim(swap: Swap): Promise<Observation> {
    const { preimage } = swap
    if (preimage === null) {
      return Observation.unknown()
    }
    const contract = await this.contracts.contract(swap.id)
    const heldSats = total(await this.claimable(contract))
    if (heldSats >= contract.amountSats) {
      const held = { units: BigInt(heldSats) }
      return (await this.spends.isRefundOpen(contract)) ? Observation.refundable(held) : Observation.locked(held)
    }
    const isSpent = await this.spends.isSpendProven(contract)
    if (!isSpent && !(await this.spends.isRefundOpen(contract))) {
      return Observation.unknown()
    }
    const claim = isSpent ? await this.spends.finalizePendingClaim(contract, preimage) : null
    if (claim === null) {
      return Observation.unusable(
        `lockup holds ${heldSats} < amount ${contract.amountSats} ${CLAIM_UNPROVEN}; needs review`,
      )
    }
    return this.observeFinalized(contract, Reference.of(claim))
  }

  private async observeFinalized(contract: ClientLockupContract, reference: Reference): Promise<Observation> {
    const left = await this.spends.uncollected(contract, [])
    if (left.length === 0) {
      return Observation.claimed({ reference })
    }
    if (!(await this.spends.isRefundOpen(contract))) {
      return Observation.unknown()
    }
    return Observation.unusable(`lockup output(s) ${left.join(', ')} uncollected at the refund deadline`)
  }

  async settle(swap: Swap): Promise<Transfer> {
    const { preimage } = swap
    if (preimage === null) {
      throw new RuleViolated(`swap ${swap.id}: no preimage to claim the lockup with`)
    }
    const contract = await this.contracts.contract(swap.id)
    const outputs = await this.claimable(contract)
    const heldSats = total(outputs)
    if (heldSats < contract.amountSats) {
      throw new RuleViolated(`swap ${swap.id}: lockup holds ${heldSats} < ${contract.amountSats} while claiming`)
    }
    const { txid, spent } = await this.spends.claim(contract, outputs, preimage)
    const reference = Reference.of(txid)
    const isAllClaimed = await this.isAllClaimed(contract, outputs, spent)
    return isAllClaimed ? Transfer.final(reference) : Transfer.partial(reference)
  }

  // The claim is out by now: a read that fails must not lose its transaction, so it only leaves the claim open.
  private async isAllClaimed(
    contract: ClientLockupContract,
    outputs: readonly ClientLockupOutput[],
    spent: readonly Outpoint[],
  ): Promise<boolean> {
    const spentKeys = new Set(spent.map(key))
    if (outputs.some((output) => !spentKeys.has(key(output)))) {
      return false
    }
    try {
      return (await this.spends.uncollected(contract, spent)).length === 0
    } catch {
      return false
    }
  }

  async refund(swap: Swap): Promise<Transfer> {
    if (!swap.hasDepositToReturn) {
      throw new RuleViolated(`swap ${swap.id}: the lockup is handed back only once the swap is refused`)
    }
    const contract = await this.contracts.contract(swap.id)
    if (!(await this.spends.canRefundNow(contract))) {
      return Transfer.none()
    }
    const outputs = await this.arkade.available(contract)
    if (outputs.length === 0) {
      return (await this.spends.isSpendProven(contract)) ? Transfer.final() : Transfer.none()
    }
    const { txid, spent } = await this.spends.refund(contract, outputs)
    const reference = Reference.of(txid)
    return spent.length === outputs.length ? Transfer.final(reference) : Transfer.partial(reference)
  }

  // Only what was adopted: a later payment to the public address is the client's. Outputs that carry assets are
  // spent only when the plain ones fall short, as a lockup paid out against one still has to be claimed.
  private async claimable(contract: ClientLockupContract): Promise<ClientLockupOutput[]> {
    const all = await this.arkade.available(contract)
    const adoptedKeys = contract.adopted === null ? null : new Set(contract.adopted.map(key))
    const adopted = adoptedKeys === null ? all : all.filter((output) => adoptedKeys.has(key(output)))
    const plain = adopted.filter((output) => !output.assets?.length)
    return total(plain) >= contract.amountSats ? plain : adopted
  }
}
