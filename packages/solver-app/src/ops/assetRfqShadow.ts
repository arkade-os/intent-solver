import { ASSET_RFQ } from '@arkade-os/solver-next/domain/swap/routes.js'
import { RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { heldOf } from '@arkade-os/solver-arkade/arkade/offerFill.js'
import { json } from '@arkade-os/solver-core/util/poll.js'
import {
  AssetRfqMove,
  type AssetRfqDecided,
  type AssetRfqReadsSeen,
} from '@arkade-os/solver-corridors/asset/assetRfqReadsSeen.js'
import type { AssetRfqSwapRow } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'
import { Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { AssetRfqRowState, swapFromAssetRfqRow } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_row.js'
import { AssetRfqFailure } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_reasons.js'
import { assetRfqStep, type AssetRfqStep } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_step.js'
import { FromAssetSwapReader } from '@arkade-os/solver-next/infrastructure/legs/from_asset_swap_reader.js'
import { ToAssetSwapPayoutReader } from '@arkade-os/solver-next/infrastructure/legs/to_asset_swap_payout_reader.js'
import { FillPhase, type SwapContract, type Outpoint } from '@arkade-os/solver-next/ports/arkade.js'
import { withTxid } from './shadowReads.js'
import { shadowReport } from './shadowReport.js'

export interface AssetRfqShadowDeps {
  readonly nowWhereTheTickReadNoClock: () => number
  readonly log: (line: string) => void
  /** Differences and failures, once each: they reach a person. */
  readonly alert: (line: string) => void
}

class NotRead extends Error {}

const notRead = (what: string): never => {
  throw new NotRead(`today's tick did not read ${what}`)
}

class ApprovalNotAsked extends Error {}

/** The names are those of `packages/solver-next/DIFFERENCES.md`. */
export const OnPurpose = {
  ShortDepositRefusedAtOnce:
    'a short deposit is refused when it is first seen: today records it as funded and refuses it a pass later',
  NamedByInventory:
    'the inventory is short and something else stops the fill too: named by the inventory, recorded first',
  NamedFillParked: 'a fill not yet submitted on a row that names a fill transaction is parked, not walked back',
} as const

const NAME = 'asset_rfq_shadow'
const LEFT_ALONE = 'nothing written'
const FILL_UNLESS_HELD = 'filling, unless the approval holds it'
const SHORT_DEPOSIT = AssetRfqFailure.ShortDeposit
const SHORT_INVENTORY = AssetRfqFailure.ShortInventory
const SHORT_REMEMBERED = 10_000

const depositIsAtTheSwapsOwnScript = async (): Promise<boolean> => true

const recordedDeposit = (row: AssetRfqSwapRow): Outpoint | null =>
  row.depositTxid === null || row.depositVout === null
    ? null
    : { txid: Txid.of(row.depositTxid), vout: row.depositVout }

const offerOf = (row: AssetRfqSwapRow): SwapContract => ({
  id: SwapId.of(row.id),
  outputScript: OutputScript.of(row.offerPkScript),
  depositAssetId: row.fromAssetId,
  depositAmount: row.fromAmount,
  payoutAssetId: row.toAssetId,
  payoutAmount: row.toAmount,
  deposit: recordedDeposit(row),
  fillPhase: row.fillPhase,
})

const todayInTheWordsOfTheRow = (row: AssetRfqSwapRow, old: AssetRfqDecided, seen: AssetRfqReadsSeen): AssetRfqStep => {
  if (old.to === null) return { state: null }
  if (old.reason !== null) return { state: old.to, reason: old.reason }
  const recordsDeposit =
    old.to === AssetRfqMove.FillStarted || (old.to === AssetRfqMove.Funded && row.state === AssetRfqRowState.Quoted)
  if (!recordsDeposit) return { state: old.to }
  const deposit = seen.deposit ?? notRead('the deposit')
  return { state: old.to, deposit: `${deposit.txid}:${deposit.vout}` }
}

/** Answers the new model only from what today's tick read: it reads nothing and can neither fill nor write. */
export const createAssetRfqShadow = (deps: AssetRfqShadowDeps) => {
  const report = shadowReport(NAME, deps.log, deps.alert)
  // In memory only: a restart forgets them, so `filledAfterShort` is a floor.
  const shortWhenFirstSeen = new Set<string>()
  let filledAfterShort = 0

  const legsOver = (row: AssetRfqSwapRow, seen: AssetRfqReadsSeen) => {
    const offers = { of: async () => offerOf(row) }
    return {
      from: new FromAssetSwapReader(offers, {
        // Only what today's tick was handed: an output its own filter turned away cannot be offered here.
        at: async (_offer, accept) => {
          const read = seen.deposit === undefined ? notRead('the deposit') : seen.deposit
          const deposit = read && withTxid(read)
          return deposit !== null && accept(deposit) ? deposit : null
        },
      }),
      to: new ToAssetSwapPayoutReader(offers, { available: async () => seen.available ?? notRead('the inventory') }),
    }
  }

  const listedDifference = (
    row: AssetRfqSwapRow,
    old: AssetRfqDecided,
    seen: AssetRfqReadsSeen,
    ours: AssetRfqStep,
    now: number,
  ): string | null => {
    const { state } = row
    const refused = ours.state === AssetRfqRowState.Refused
    if (state === AssetRfqRowState.Quoted && old.to === AssetRfqMove.Funded && refused) {
      // The test asks today's next pass too. Over these same answers that pass can only say this:
      // the quote is live, and a short deposit is named before the inventory is weighed.
      const held = seen.deposit ? heldOf(seen.deposit, row.fromAssetId) : 0n
      if (ours.reason === SHORT_DEPOSIT && held > 0n && held < row.fromAmount) {
        return OnPurpose.ShortDepositRefusedAtOnce
      }
    }
    if (state === AssetRfqRowState.Funded && old.to === AssetRfqMove.Refused && refused) {
      const short = seen.available !== undefined && (seen.available.get(row.toAssetId) ?? 0n) < row.toAmount
      const somethingElse = now > row.validUntil || old.reason === SHORT_DEPOSIT
      if (short && ours.reason === SHORT_INVENTORY && somethingElse) return OnPurpose.NamedByInventory
    }
    if (state === AssetRfqRowState.Filling && row.fillPhase === FillPhase.Selecting && row.fillTxid !== null) {
      if (old.to === AssetRfqMove.Funded && ours.state === AssetRfqRowState.Stuck) return OnPurpose.NamedFillParked
    }
    return null
  }

  const noteAFillTheModelRefusedAsShort = (row: AssetRfqSwapRow, old: AssetRfqDecided): void => {
    if (old.to === null || old.to === AssetRfqMove.Funded || !shortWhenFirstSeen.delete(row.id)) return
    if (old.to !== AssetRfqMove.FillStarted) return
    filledAfterShort += 1
    deps.log(`${NAME}_filled_after_short ${json({ swapId: row.id })}`)
  }
  const rememberShort = (row: AssetRfqSwapRow): void => {
    if (shortWhenFirstSeen.size >= SHORT_REMEMBERED) shortWhenFirstSeen.clear()
    shortWhenFirstSeen.add(row.id)
  }

  return {
    counts: report.counts,
    onPurposeBy: report.onPurposeBy,
    filledAfterShort: (): number => filledAfterShort,

    /** Never throws: a shadow that fails is counted, and today's code goes on as if it were not there. */
    async compare(row: AssetRfqSwapRow, old: AssetRfqDecided, seen: AssetRfqReadsSeen): Promise<void> {
      const saidWords = { kind: old.to ?? LEFT_ALONE, reason: old.reason }
      try {
        noteAFillTheModelRefusedAsShort(row, old)
        const now = seen.now ?? deps.nowWhereTheTickReadNoClock()
        const before = swapFromAssetRfqRow(row)
        const said = todayInTheWordsOfTheRow(row, old, seen)
        const gates = {
          isApproved: async () => {
            if (seen.approved === undefined) throw new ApprovalNotAsked()
            return seen.approved
          },
          takeDeposit: depositIsAtTheSwapsOwnScript,
        }
        const decision = await new RouteLegs(ASSET_RFQ, legsOver(row, seen), gates).decide(
          before,
          Timestamp.ofUnixSeconds(now),
        )
        const ours = assetRfqStep(before, decision)
        const sameWords = said.state === ours.state && (said.reason ?? null) === (ours.reason ?? null)
        const same = sameWords && (said.deposit ?? null) === (ours.deposit ?? null)
        const listed = same ? null : listedDifference(row, old, seen, ours, now)
        if (listed === OnPurpose.ShortDepositRefusedAtOnce) rememberShort(row)
        if (listed !== null) return report.onPurpose(listed)
        const state = ours.state ?? LEFT_ALONE
        const next = sameWords && !same ? `${state} (other deposit)` : state
        report.compared(row, saidWords, { kind: next, reason: ours.reason })
      } catch (error) {
        if (error instanceof NotRead) return report.skipped()
        const todayRefused = old.to === AssetRfqMove.Refused || old.to === AssetRfqMove.Stuck
        const modelWouldFillOrHold = error instanceof ApprovalNotAsked
        if (modelWouldFillOrHold && todayRefused) {
          return report.compared(row, saidWords, { kind: FILL_UNLESS_HELD })
        }
        if (modelWouldFillOrHold) return report.skipped()
        report.failed(row, error)
      }
    },
  }
}
