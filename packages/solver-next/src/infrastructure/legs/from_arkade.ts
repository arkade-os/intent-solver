import { RuleViolated } from '../../domain/shared/error.js'
import { UnixSeconds } from '../../domain/shared/time.js'
import type { ValueOf } from '../../domain/shared/brand.js'
import { LegState, Shown, type Observation } from '../../domain/swap/leg.js'
import {
  LockupDo,
  clientMayRefundAloneEarly,
  whatToDoWithTheLockup,
  type ClientLockupSeen,
} from '../../domain/contract/client_lockup_rules.js'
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
/** A code: it comes with `expiresAt` and `neededUntil`, and each route words it. */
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
  readonly neededUntil: ((swap: Swap) => Promise<UnixSeconds>) | null
}

const total = (outputs: readonly { value: number }[]): number => outputs.reduce((sum, output) => sum + output.value, 0)
const key = (output: Outpoint): string => `${output.txid}:${output.vout}`

// Each adopted output must still be there, with the value it had and nothing but sats in it.
const stillThere = (contract: ClientLockupContract, outputs: readonly ClientLockupOutput[]): boolean => {
  const { adopted, amountSats } = contract
  const held = total(outputs)
  const locked = contract.lockedSats ?? held
  if (locked !== amountSats) return false
  if (adopted === null) return outputs.length > 0 && held >= locked
  const now = new Map(outputs.map((output) => [key(output), output]))
  const unchanged = adopted.every((taken) => {
    const output = now.get(key(taken))
    return output?.value === taken.value && !output.assets?.length
  })
  return unchanged && total(adopted) === locked
}

/** The `from` leg of a send: the client locks the amount on Arkade, and we claim it with the preimage. */
export class FromArkade implements LegReader {
  constructor(
    private readonly contracts: ClientLockupContracts,
    private readonly arkade: ClientLockups,
    private readonly settings: ClientLockupSettings,
  ) {}

  /** Once the payment is claimed this leg is not read here yet. */
  async observe(swap: Swap, now: UnixSeconds): Promise<Observation> {
    if (swap.to.state !== LegState.Pending && swap.to.state !== LegState.Locking) return { state: Shown.Unknown }
    const contract = await this.contracts.contract(swap.id)
    if (swap.from.state === LegState.Pending) return this.funding(swap, contract, now)

    const unusable = (reason: string): Observation => ({ state: Shown.Unusable, reason })
    if (!this.arkade.claimKeyStillOurs(contract)) return unusable(SEND_KEY_ROTATED)
    const refundOpensAt = UnixSeconds.of(await this.arkade.refundOpensAt(contract))
    const quotedRefund = contract.quotedRefundOpensAt ?? refundOpensAt
    if (clientMayRefundAloneEarly(this.arkade.secondsToRefundAlone(contract), quotedRefund, contract.quotedAt)) {
      return unusable(SEND_REFUND_ALONE_TOO_EARLY)
    }
    const locked = contract.lockedSats ?? 0
    if (!(locked >= contract.amountSats)) return unusable(SEND_LOCKUP_INSUFFICIENT)
    const outputs = await this.cover(contract)
    const stillThere = this.settings.cover === Cover.PlainOutputsStillThere ? Math.min(locked, total(outputs)) : locked
    const expiresAt = this.deadlineOver(contract, outputs, refundOpensAt, now)
    return { state: Shown.Locked, units: BigInt(stillThere), expiresAt }
  }

  private async funding(swap: Swap, contract: ClientLockupContract, now: UnixSeconds): Promise<Observation> {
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
        quotedAt: UnixSeconds.of(contract.quotedAt),
        invoiceExpiresAt: validUntil,
        longestWait: this.settings.longestWaitForTheLockup,
      },
      now,
    )
    if (step.do === LockupDo.Adopt) {
      const tooSoon = await this.expiresTooSoon(swap, contract, lockup)
      return tooSoon ?? { state: Shown.Locked, units: BigInt(contract.amountSats) }
    }
    if (step.do === LockupDo.Wait) return { state: Shown.Pending }
    const units = step.heldSats === null ? undefined : BigInt(step.heldSats)
    return { state: Shown.Unusable, reason: step.reason, units }
  }

  private async expiresTooSoon(
    swap: Swap,
    contract: ClientLockupContract,
    lockup: ClientLockup,
  ): Promise<Observation | null> {
    const { neededUntil } = this.settings
    if (neededUntil === null || this.arkade.claimsOutlastTheBatch(contract)) return null
    const until = await neededUntil(swap)
    const early = lockup.spendable.flatMap(({ expiresAt }) =>
      expiresAt !== undefined && expiresAt < until ? [expiresAt] : [],
    )
    if (early.length === 0) return null
    return {
      state: Shown.Unusable,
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

  /**
   * The moment a payment against this lockup must be over by: the client's refund, or sooner where the
   * outputs expire with their batch first. It is now when the lockup is no longer what we adopted, so that
   * nothing is paid against it.
   */
  async payDeadline(swap: Swap, refundOpensAt: UnixSeconds, now: UnixSeconds): Promise<UnixSeconds> {
    const contract = await this.contracts.contract(swap.id)
    return this.deadlineOver(contract, await this.cover(contract), refundOpensAt, now)
  }

  private deadlineOver(
    contract: ClientLockupContract,
    outputs: readonly ClientLockupOutput[],
    refundOpensAt: UnixSeconds,
    now: UnixSeconds,
  ): UnixSeconds {
    if (!stillThere(contract, outputs)) return now
    if (this.arkade.claimsOutlastTheBatch(contract)) return refundOpensAt

    // Only the outputs needed to cover the amount count, the longest-lived first.
    const locked = contract.lockedSats ?? total(outputs)
    const longestLivedFirst = [...outputs].sort((a, b) => (b.expiresAt ?? Infinity) - (a.expiresAt ?? Infinity))
    let deadline: number = refundOpensAt
    let covered = 0
    for (const output of longestLivedFirst) {
      if (covered >= locked) break
      covered += output.value
      if (output.expiresAt !== undefined) deadline = Math.min(deadline, output.expiresAt)
    }
    return UnixSeconds.of(deadline)
  }

  private async cover(contract: ClientLockupContract): Promise<ClientLockupOutput[]> {
    const outputs = await this.arkade.available(contract)
    if (this.settings.cover === Cover.AllAtTheAddress) return outputs
    return outputs.filter((output) => !output.assets?.length)
  }
}
