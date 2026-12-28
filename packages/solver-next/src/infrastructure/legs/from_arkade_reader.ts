import { RuleViolated } from '../../domain/shared/error.js'
import { Duration, Timestamp } from '../../domain/shared/time.js'
import type { ValueOf } from '../../domain/shared/brand.js'
import { LegState, Observation, Reference } from '../../domain/swap/leg.js'
import {
  LockupStepKind,
  canClientRefundUnilaterally,
  ArkadeLockup,
  type ClientLockupSeen,
} from '../../domain/contract/arkade_lockup.js'
import type { Swap } from '../../domain/swap/swap.js'
import type {
  ClientLockupContract,
  ClientLockupContracts,
  ClientLockupOutput,
  ClientLockups,
  Outpoint,
} from '../../ports/arkade.js'
import type { LegReader } from '../../ports/leg.js'
import { AdoptedOutputs } from '../../domain/contract/adopted_outputs.js'

export interface ClientLockup extends ClientLockupSeen {
  /** The outputs a claim can spend. These are what gets adopted. */
  readonly spendable: readonly ClientLockupOutput[]
  /** Everything at the address, an output a claim cannot spend too. */
  readonly all: readonly ClientLockupOutput[]
}

export const LockupUnusable = {
  KeyRotated: 'provider key rotated since quote; refusing to pay an unclaimable lockup',
  UnilateralRefundTooEarly: 'refused to proceed: client solo refund opens before the quoted refund',
  ExpiresTooSoon: 'lockup_expires_too_soon',
} as const

/** What still covers the payout once the lockup is adopted. */
export const Cover = {
  /** As Lightning send counts today: what was adopted, by everything at the address. */
  AllOutputs: 'all_at_the_address',
  /** Only sats a claim can spend, and no more than is still there. */
  PlainOutputs: 'plain_outputs_still_there',
} as const
export type Cover = ValueOf<typeof Cover>

/** Every route states each of these: none has a default. */
export interface ClientLockupSettings {
  readonly maxLockupOutputs: number
  readonly maxLockupWait: number
  /** True where the quote lives no longer than an invoice. */
  readonly isExpiryRequired: boolean
  readonly cover: Cover
  /** The last moment a claim could still need the lockup; null where adoption does not weigh the batch. */
  readonly neededUntil: ((swap: Swap) => Promise<Timestamp>) | null
}

const total = (outputs: readonly { value: number }[]): number => outputs.reduce((sum, output) => sum + output.value, 0)
const key = (output: Outpoint): string => `${output.txid}:${output.vout}`

// A refused lockup that holds something is written down, so that a later pass hands it back.
const referenceOf = ({ all }: ClientLockup): Reference | null =>
  all.length === 0 ? null : Reference.of(AdoptedOutputs.of(all).packed)

const isLockupUnchanged = (contract: ClientLockupContract, outputs: readonly ClientLockupOutput[]): boolean => {
  const { adopted, amountSats } = contract
  const held = total(outputs)
  const locked = contract.lockedSats ?? held
  if (locked !== amountSats) {
    return false
  }
  if (adopted === null) {
    return outputs.length > 0 && held >= locked
  }
  const current = new Map(outputs.map((output) => [key(output), output]))
  const areOutputsUnchanged = adopted.every((taken) => {
    const output = current.get(key(taken))
    return output?.value === taken.value && !output.assets?.length
  })
  return areOutputsUnchanged && total(adopted) === locked
}

/** The `from` leg of a send: the client locks the amount on Arkade, and we claim it with the preimage. */
// TODO(shadow): fold into `FromArkade`. The shadows need the read production makes, and the acting leg reads more.
export class FromArkadeReader implements LegReader {
  constructor(
    private readonly contracts: ClientLockupContracts,
    private readonly arkade: ClientLockups,
    private readonly settings: ClientLockupSettings,
  ) {}

  /** Once the payment is claimed this leg is not read here yet. */
  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    if (swap.to.state !== LegState.Pending && swap.to.state !== LegState.Locking) {
      return Observation.unknown()
    }
    const contract = await this.contracts.contract(swap.id)
    if (swap.from.state === LegState.Pending) {
      return this.observeFunding(swap, contract, now)
    }

    if (!this.arkade.isClaimKeyCurrent(contract)) {
      return Observation.unusable(LockupUnusable.KeyRotated)
    }
    const refundOpensAt = Timestamp.ofUnixSeconds(await this.arkade.refundOpensAt(contract))
    const quotedRefund = Timestamp.ofUnixSeconds(contract.quotedRefundOpensAt ?? refundOpensAt.toUnixSeconds())
    const aloneAfter = Duration.seconds(this.arkade.unilateralRefundDelay(contract))
    if (canClientRefundUnilaterally(aloneAfter, quotedRefund, Timestamp.ofUnixSeconds(contract.quotedAt))) {
      return Observation.unusable(LockupUnusable.UnilateralRefundTooEarly)
    }
    const locked = contract.lockedSats ?? 0
    if (!(locked >= contract.amountSats)) {
      return Observation.unusable('refused to pay: lockup_insufficient')
    }
    const outputs = await this.coverOutputs(contract)
    const covered = this.settings.cover === Cover.PlainOutputs ? Math.min(locked, total(outputs)) : locked
    const oursUntil = this.coverDeadline(contract, outputs, refundOpensAt, now)
    return Observation.locked({ units: BigInt(covered), refundOpensAt: oursUntil })
  }

  private async observeFunding(swap: Swap, contract: ClientLockupContract, now: Timestamp): Promise<Observation> {
    const { validUntil } = swap.quote
    if (validUntil === null && this.settings.isExpiryRequired) {
      throw new RuleViolated(`swap ${swap.id}: a quote paid from a lockup must expire`)
    }
    const lockup = await this.read(swap)
    const quoted = ArkadeLockup.of({
      amountSats: contract.amountSats,
      maxOutputs: this.settings.maxLockupOutputs,
      quotedAt: Timestamp.ofUnixSeconds(contract.quotedAt),
      invoiceExpiresAt: validUntil,
      maxWait: Duration.seconds(this.settings.maxLockupWait),
    })
    const step = quoted.step(lockup, now)
    if (step.kind === LockupStepKind.Adopt) {
      const refusal = await this.batchExpiryRefusal(swap, contract, lockup)
      const reference = Reference.of(AdoptedOutputs.of(lockup.spendable).packed)
      return refusal ?? Observation.locked({ units: BigInt(contract.amountSats), reference })
    }
    if (step.kind === LockupStepKind.Wait) {
      return Observation.pending()
    }
    if (step.heldSats === null) {
      return Observation.unusable(step.reason)
    }
    return Observation.unusableHolding(step.reason, {
      units: BigInt(step.heldSats),
      reference: referenceOf(lockup),
      figures: null,
    })
  }

  private async batchExpiryRefusal(
    swap: Swap,
    contract: ClientLockupContract,
    lockup: ClientLockup,
  ): Promise<Observation | null> {
    const { neededUntil } = this.settings
    if (neededUntil === null || this.arkade.canClaimExpiredBatch(contract)) {
      return null
    }
    const until = (await neededUntil(swap)).toUnixSeconds()
    const early = lockup.spendable.flatMap(({ expiresAt }) =>
      expiresAt !== undefined && expiresAt < until ? [expiresAt] : [],
    )
    if (early.length === 0) {
      return null
    }
    return Observation.unusableHolding(LockupUnusable.ExpiresTooSoon, {
      units: BigInt(lockup.heldSats),
      reference: referenceOf(lockup),
      figures: { expiresAt: Math.min(...early), neededUntil: until },
    })
  }

  async read(swap: Swap): Promise<ClientLockup> {
    const all = await this.arkade.available(await this.contracts.contract(swap.id))
    const spendable = all.filter((output) => !output.assets?.length)
    return { heldSats: total(all), spendableSats: spendable.map((output) => output.value), spendable, all }
  }

  /** The moment a payment against this lockup must be over by. */
  async payDeadline(swap: Swap, refundOpensAt: Timestamp, now: Timestamp): Promise<Timestamp> {
    const contract = await this.contracts.contract(swap.id)
    return this.coverDeadline(contract, await this.coverOutputs(contract), refundOpensAt, now)
  }

  private coverDeadline(
    contract: ClientLockupContract,
    outputs: readonly ClientLockupOutput[],
    refundOpensAt: Timestamp,
    now: Timestamp,
  ): Timestamp {
    // A deadline of now is already over, so nothing is paid against a lockup that changed.
    if (!isLockupUnchanged(contract, outputs)) {
      return now
    }
    if (this.arkade.canClaimExpiredBatch(contract)) {
      return refundOpensAt
    }

    const locked = contract.lockedSats ?? total(outputs)
    const byExpiryDesc = [...outputs].sort((a, b) => (b.expiresAt ?? Infinity) - (a.expiresAt ?? Infinity))
    let earliestExpiry = refundOpensAt.toUnixSeconds()
    let covered = 0
    for (const output of byExpiryDesc) {
      if (covered >= locked) {
        break
      }
      covered += output.value
      if (output.expiresAt !== undefined) {
        earliestExpiry = Math.min(earliestExpiry, output.expiresAt)
      }
    }
    return Timestamp.ofUnixSeconds(earliestExpiry)
  }

  private async coverOutputs(contract: ClientLockupContract): Promise<ClientLockupOutput[]> {
    const outputs = await this.arkade.available(contract)
    if (this.settings.cover === Cover.AllOutputs) {
      return outputs
    }
    return outputs.filter((output) => !output.assets?.length)
  }
}
