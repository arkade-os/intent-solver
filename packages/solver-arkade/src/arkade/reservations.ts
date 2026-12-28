/**
 * The ledger pins work in flight in one solver process. An unresolved
 * withdrawal can outlive that process, so read its claims from the journal
 * after the wallet read. Callers still check local pins and reserve their
 * selection together, without an intervening await.
 */

import { outpointKey } from './lockupFunding.js'
import type { ArkadeContext } from './wallet.js'

export const unclaimedSpendableVtxos = async (
  ctx: Pick<ArkadeContext, 'wallet' | 'pendingWithdrawalInputs'>,
  filter?: Parameters<ArkadeContext['wallet']['getSpendableVtxos']>[0],
) => {
  const coins = await ctx.wallet.getSpendableVtxos(filter)
  const pending = await ctx.pendingWithdrawalInputs?.()
  return pending?.size ? coins.filter(({ txid, vout }) => !pending.has(outpointKey(txid, vout))) : coins
}

/** Releases the pin. Idempotent, so a caller may release in a `finally` and again on a later path. */
export type ReleaseReservation = () => void

export interface ReservationLedger {
  /**
   * Pin `outpoints` until the returned release is called. Re-pinning an
   * already-pinned outpoint is allowed and counted: two operations holding the
   * same coin is a caller bug this cannot fix, but silently dropping one of the
   * two releases would leak the pin forever, so each reserve owns its own.
   */
  reserve(outpoints: readonly { txid: string; vout: number }[]): ReleaseReservation
  /** Every currently pinned outpoint, as `txid:vout`. */
  reserved(): ReadonlySet<string>
}

export const createReservationLedger = (): ReservationLedger => {
  // Counted rather than a plain Set: releases can interleave, and a Set would
  // let the first release free a coin the second holder is still spending.
  const counts = new Map<string, number>()

  return {
    reserve(outpoints) {
      const keys = outpoints.map((o) => outpointKey(o.txid, o.vout))
      for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
      let released = false
      return () => {
        if (released) return
        released = true
        for (const key of keys) {
          const next = (counts.get(key) ?? 1) - 1
          if (next <= 0) counts.delete(key)
          else counts.set(key, next)
        }
      }
    },
    reserved() {
      return new Set(counts.keys())
    },
  }
}
