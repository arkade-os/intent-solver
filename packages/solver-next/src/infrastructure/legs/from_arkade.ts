import { RuleViolated } from '../../domain/shared/error.js'
import { Duration, Timestamp } from '../../domain/shared/time.js'
import type { ValueOf } from '../../domain/shared/brand.js'
import { LegState, ObservedState, type Observation } from '../../domain/swap/leg.js'
import {
  LockupStepKind,
  clientMayRefundAloneEarly,
  whatToDoWithTheLockup,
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

export interface ClientLockup extends ClientLockupSeen {
  /** The outputs a claim can spend. These are what gets adopted. */
  readonly spendable: readonly ClientLockupOutput[]
}

export const SEND_KEY_ROTATED = 'provider key rotated since quote; refusing to pay an unclaimable lockup'
export const SEND_REFUND_ALONE_TOO_EARLY = 'refused to proceed: client solo refund opens before the quoted refund'
export const SEND_LOCKUP_INSUFFICIENT = 'refused to pay: lockup_insufficient'
export const LOCKUP_EXPIRES_TOO_SOON = 'lockup_expires_too_soon'

/** What still covers the payout once the lockup is adopted. */
export const Cover = {
  /** As Lightning send counts today: what was adopted, by everything at the address. */
  AllAtTheAddress: 'all_at_the_address',
  /** Only sats a claim can spend, and no more than is still there. */
  PlainOutputsStillThere: 'plain_outputs_still_there',
} as const
export type Cover = ValueOf<typeof Cover>

/** Every route states each of these: none has a default. */
export interface ClientLockupSettings {
  readonly maxLockupOutputs: number
  readonly longestWaitForTheLockup: number
  /** True where the quote lives no longer than an invoice. */
  readonly quoteMustExpire: boolean
  readonly cover: Cover
  /** The last moment a claim could still need the lockup; null where adoption does not weigh the batch. */
  readonly neededUntil: ((swap: Swap) => Promise<Timestamp>) | null
}

const total = (outputs: readonly { value: number }[]): number => outputs.reduce((sum, output) => sum + output.value, 0)
const key = (output: Outpoint): string => `${output.txid}:${output.vout}`

const stillWhatWeAdopted = (contract: ClientLockupContract, outputs: readonly ClientLockupOutput[]): boolean => {
  const { adopted, amountSats } = contract
  const held = total(outputs)
  const locked = contract.lockedSats ?? held
  if (locked !== amountSats) return false
  if (adopted === null) return outputs.length > 0 && held >= locked
  const thereNow = new Map(outputs.map((output) => [key(output), output]))
  const everyOutputHasItsValueAndOnlySats = adopted.every((taken) => {
    const output = thereNow.get(key(taken))
    return output?.value === taken.value && !output.assets?.length
  })
  return everyOutputHasItsValueAndOnlySats && total(adopted) === locked
}

/** The `from` leg of a send: the client locks the amount on Arkade, and we claim it with the preimage. */
export class FromArkade implements LegReader {
  constructor(
    private readonly contracts: ClientLockupContracts,
    private readonly arkade: ClientLockups,
    private readonly settings: ClientLockupSettings,
  ) {}

  /** Once the payment is claimed this leg is not read here yet. */
  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    if (swap.to.state !== LegState.Pending && swap.to.state !== LegState.Locking)
      return { state: ObservedState.Unknown }
    const contract = await this.contracts.contract(swap.id)
    if (swap.from.state === LegState.Pending) return this.funding(swap, contract, now)

    const unusable = (reason: string): Observation => ({ state: ObservedState.Unusable, reason })
    if (!this.arkade.claimKeyStillOurs(contract)) return unusable(SEND_KEY_ROTATED)
    const refundOpensAt = Timestamp.ofUnixSeconds(await this.arkade.refundOpensAt(contract))
    // The port's numbers become times as they are.
    const quotedRefund = Timestamp.unchecked(contract.quotedRefundOpensAt ?? refundOpensAt.toUnixSeconds())
    const aloneAfter = Duration.unchecked(this.arkade.secondsToRefundAlone(contract))
    if (clientMayRefundAloneEarly(aloneAfter, quotedRefund, Timestamp.unchecked(contract.quotedAt))) {
      return unusable(SEND_REFUND_ALONE_TOO_EARLY)
    }
    const locked = contract.lockedSats ?? 0
    if (!(locked >= contract.amountSats)) return unusable(SEND_LOCKUP_INSUFFICIENT)
    const outputs = await this.cover(contract)
    const covered = this.settings.cover === Cover.PlainOutputsStillThere ? Math.min(locked, total(outputs)) : locked
    const oursUntil = this.deadlineOver(contract, outputs, refundOpensAt, now)
    return { state: ObservedState.Locked, units: BigInt(covered), refundOpensAt: oursUntil }
  }

  private async funding(swap: Swap, contract: ClientLockupContract, now: Timestamp): Promise<Observation> {
    const { validUntil } = swap.quote
    if (validUntil === null && this.settings.quoteMustExpire) {
      throw new RuleViolated(`swap ${swap.id}: a quote paid from a lockup must expire`)
    }
    const lockup = await this.read(swap)
    const step = whatToDoWithTheLockup(
      lockup,
      {
        amountSats: contract.amountSats,
        maxOutputs: this.settings.maxLockupOutputs,
        quotedAt: Timestamp.ofUnixSeconds(contract.quotedAt),
        invoiceExpiresAt: validUntil,
        longestWait: Duration.unchecked(this.settings.longestWaitForTheLockup),
      },
      now,
    )
    if (step.kind === LockupStepKind.Adopt) {
      const tooSoon = await this.expiresTooSoon(swap, contract, lockup)
      return tooSoon ?? { state: ObservedState.Locked, units: BigInt(contract.amountSats) }
    }
    if (step.kind === LockupStepKind.Wait) return { state: ObservedState.Pending }
    const units = step.heldSats === null ? undefined : BigInt(step.heldSats)
    return { state: ObservedState.Unusable, reason: step.reason, units }
  }

  private async expiresTooSoon(
    swap: Swap,
    contract: ClientLockupContract,
    lockup: ClientLockup,
  ): Promise<Observation | null> {
    const { neededUntil } = this.settings
    if (neededUntil === null || this.arkade.claimsOutlastTheBatch(contract)) return null
    const until = (await neededUntil(swap)).toUnixSeconds()
    const early = lockup.spendable.flatMap(({ expiresAt }) =>
      expiresAt !== undefined && expiresAt < until ? [expiresAt] : [],
    )
    if (early.length === 0) return null
    return {
      state: ObservedState.Unusable,
      reason: LOCKUP_EXPIRES_TOO_SOON,
      figures: { expiresAt: Math.min(...early), neededUntil: until },
      units: BigInt(lockup.heldSats),
    }
  }

  async read(swap: Swap): Promise<ClientLockup> {
    const all = await this.arkade.available(await this.contracts.contract(swap.id))
    const spendable = all.filter((output) => !output.assets?.length)
    return { heldSats: total(all), spendableSats: spendable.map((output) => output.value), spendable }
  }

  /** The moment a payment against this lockup must be over by. */
  async payDeadline(swap: Swap, refundOpensAt: Timestamp, now: Timestamp): Promise<Timestamp> {
    const contract = await this.contracts.contract(swap.id)
    return this.deadlineOver(contract, await this.cover(contract), refundOpensAt, now)
  }

  private deadlineOver(
    contract: ClientLockupContract,
    outputs: readonly ClientLockupOutput[],
    refundOpensAt: Timestamp,
    now: Timestamp,
  ): Timestamp {
    const alreadyOverSoNothingIsPaid = now
    if (!stillWhatWeAdopted(contract, outputs)) return alreadyOverSoNothingIsPaid
    if (this.arkade.claimsOutlastTheBatch(contract)) return refundOpensAt

    const locked = contract.lockedSats ?? total(outputs)
    const longestLivedFirst = [...outputs].sort((a, b) => (b.expiresAt ?? Infinity) - (a.expiresAt ?? Infinity))
    let firstExpiryAmongThoseNeeded = refundOpensAt.toUnixSeconds()
    let covered = 0
    for (const output of longestLivedFirst) {
      if (covered >= locked) break
      covered += output.value
      if (output.expiresAt !== undefined) {
        firstExpiryAmongThoseNeeded = Math.min(firstExpiryAmongThoseNeeded, output.expiresAt)
      }
    }
    return Timestamp.ofUnixSeconds(firstExpiryAmongThoseNeeded)
  }

  private async cover(contract: ClientLockupContract): Promise<ClientLockupOutput[]> {
    const outputs = await this.arkade.available(contract)
    if (this.settings.cover === Cover.AllAtTheAddress) return outputs
    return outputs.filter((output) => !output.assets?.length)
  }
}
