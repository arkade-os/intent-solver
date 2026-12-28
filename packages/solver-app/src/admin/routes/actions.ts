/**
 * Operator actions, and the friction in front of the dangerous ones.
 *
 * THE FRICTION IS ENFORCED HERE, NOT IN THE BROWSER. A button is not a security
 * boundary and neither is client-side JavaScript: anyone who can reach this port can
 * `fetch()` it directly. So an armed action's `confirm` is checked in this module
 * BEFORE `run` is called, and the UI's dialog is a convenience asking for the same
 * string. The CLI got this friction for free — you have to type a swap id to refund
 * one — and a button collapses that to a click, so it is put back deliberately.
 *
 * `onchain-refund-now` gets the loudest treatment because refunding a `stuck` row "is
 * correct in some of its cases and A DOUBLE-PAYOUT in others", and it carries that
 * warning to the client so the UI renders the real reason.
 *
 * EVERYTHING IS AUDITED, INCLUDING FAILURES: a refund that threw is precisely the one
 * an operator needs a record of, and a log that only remembers successes lies by
 * omission.
 *
 * Every action calls `src/ops/`, the same functions the CLI calls. No second
 * implementation of a money path lives in this file.
 */

import type { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { refundNow, onchainRefundNow, reclaimL1Htlc, receiveRefundNow, satsLeftAtLockup } from '../../ops/refunds.js'
import { hex } from '@scure/base'
import { claimNow, onchainClaimNow } from '../../ops/claims.js'
import { planExitForSwap } from '../../ops/unilateralExit.js'
import { requireLn } from '../../ops/rails.js'
import {
  capabilityRefusal,
  fundSources,
  parseWholeSats,
  requireFundSource,
  summarise,
  type FundWithdrawal,
} from '../../ops/fundSources.js'
import { ARKADE_FUND_SOURCE_ID } from '../../ops/arkadeFunds.js'
import { balanceCheckpointScope } from '../../ops/balanceCheckpoints.js'
import { committedAcrossCorridors, mintPool, poolPlan } from '../../ops/pool.js'
import { runFloatLifecycle } from '../../ops/float.js'
import { paymentVerdict } from '../../ops/paymentVerdict.js'
import { requestRestart } from '../../ops/restart.js'
import type { Services } from '../../ops/services.js'
import type { AdminDeps } from '../server.js'
import { clampLimit } from '@arkade-os/solver-core/core/page.js'
import { ASSET_ID_HEX } from '@arkade-os/solver-core/core/marketKey.js'
import { json, log, messageOf } from '@arkade-os/solver-core/util/poll.js'
import { CORRIDORS, isCorridor, type Corridor } from '@arkade-os/solver-core/core/corridorPolicy.js'

const RESOLVABLE_CORRIDORS = new Set(['arkade:BTC->lightning:BTC', 'lightning:BTC->arkade:BTC'])

export type ActionTier = 'safe' | 'armed'

interface ActionBody {
  id?: unknown
  /** Which corridor's store owns {@link id} — see `requireCorridor`. */
  corridor?: unknown
  confirm?: unknown
  /** `claim-now` only: an operator's own preimage, where the backend has none. */
  preimage?: unknown
  /** `park-swap` only: why this row is being stopped. Required, and recorded. */
  reason?: unknown
  /** The `fund-*` actions: which source of the solver's own liquidity this is about. */
  source?: unknown
  /** `fund-withdraw` only: where the money goes. Also what the confirmation must echo. */
  address?: unknown
  /**
   * `fund-withdraw` only: how much leaves, as a decimal STRING in the source's
   * own base units.
   *
   * A string rather than a number for the reason `evm_amount` is TEXT in the EVM
   * corridor's own store: an ERC20 quantity is 256-bit and routinely past what a
   * JSON number holds exactly, so a numeric field here would work for every BTC
   * source and silently truncate the first token one.
   */
  amount?: unknown
  assetId?: unknown
  assetAmount?: unknown
  carrierSats?: unknown
}

class UncertainWithdrawalError extends Error {
  readonly withdrawalId: string
  readonly sendError: string

  constructor(withdrawalId: string, cause: unknown) {
    const sendError = messageOf(cause)
    super(
      `Withdrawal ${withdrawalId} may have gone out. Check the wallet and chain before retrying. Send error: ${sendError}`,
    )
    this.withdrawalId = withdrawalId
    this.sendError = sendError
  }
}

/**
 * What the UI must ask the operator to type.
 *
 * `swap-id` for anything scoped to one row; `literal:WORD` where there is no
 * per-swap identifier and a fixed word supplies the deliberation instead;
 * `destination-address` where the request itself carries the string that must be
 * proof-read — see `fund-withdraw`.
 */
export type ConfirmKind = 'swap-id' | 'destination-address' | `literal:${string}`

interface ActionShape {
  /** What this action acted on, for the audit row. */
  target?: (body: ActionBody) => string | null
  /** Rendered by the UI above the confirm box. Only where the danger is non-obvious. */
  warning?: string
  run: (services: Services, body: ActionBody) => Promise<unknown>
}

/**
 * An action, with the friction an ARMED one cannot be defined without.
 *
 * A union rather than one interface with optional fields, so the compiler refuses an
 * armed action with no prompt rather than letting the UI invent one. Deriving
 * `confirmKind` from the action's NAME instead would let a new armed action that is not
 * swap-scoped silently inherit `swap-id`, prompting for an identifier that does not
 * exist — unusable through the console while looking well-formed here.
 *
 * `expectedConfirm` is required for the same reason: it is what the server checks, and
 * an armed action without it would fall through to `?? null` and reject every request.
 */
export type ActionDefinition =
  | (ActionShape & { tier: 'safe' })
  | (ActionShape & {
      tier: 'armed'
      /** What the UI asks for. @see ConfirmKind */
      confirmKind: ConfirmKind
      /**
       * What `confirm` must equal, given the request body. Returning null means
       * the body was malformed enough that no confirmation could match — the
       * caller gets a 400 either way.
       */
      expectedConfirm: (body: ActionBody) => string | null
    })

const requireId = (body: ActionBody): string => {
  if (typeof body.id !== 'string' || body.id.length === 0) throw new Error('id is required')
  return body.id
}

/**
 * An operator's own `P`, where they have one from outside the backend.
 *
 * Not validated here beyond its type: `claimNow` refuses any preimage that does
 * not hash to the row's payment hash, and that check is the one that matters —
 * a weaker duplicate here would only be a second answer to disagree with.
 */
const optionalPreimage = (body: ActionBody): string | undefined =>
  typeof body.preimage === 'string' && body.preimage.length > 0 ? body.preimage : undefined

/** Why a row is being parked. Required: the row outlives the operator's memory. */
const requireReason = (body: ActionBody): string => {
  if (typeof body.reason !== 'string' || body.reason.trim().length === 0) {
    throw new Error('reason is required: a parked row with no explanation is a mystery later')
  }
  return body.reason
}

const bodyId = (body: ActionBody): string | null => (typeof body.id === 'string' ? body.id : null)

/**
 * Where a withdrawal is going. Trimmed, because a trailing space pasted out of a
 * chat window would otherwise be a decode failure the operator cannot see.
 *
 * NOT validated as an address here — the SOURCE decodes it against whatever it
 * needs to (the rail, against this deployment's network), and that check is the one that matters. A weaker
 * duplicate here would only be a second answer to disagree with, exactly as
 * `optionalPreimage` says of the preimage.
 */
const requireAddress = (body: ActionBody): string => {
  if (typeof body.address !== 'string' || body.address.trim().length === 0) {
    throw new Error('address is required: there is no default destination for a withdrawal')
  }
  return body.address.trim()
}

/**
 * The confirmation a withdrawal must carry: the destination address, echoed back.
 *
 * Trimmed on BOTH sides through {@link requireAddress}, so what is compared is
 * what will be paid. Null when the body carries no address at all — the route
 * then answers 400 without running anything, which is the correct outcome for a
 * request that names no destination.
 */
const addressConfirm = (body: ActionBody): string | null =>
  typeof body.address === 'string' && body.address.trim().length > 0 ? body.address.trim() : null

/**
 * How much leaves, as the seam's string.
 *
 * Checked here only for PRESENCE and type. What counts as a well-formed quantity
 * is the source's own question — sats are whole, an ERC20 has decimals, and a
 * source must refuse anything it cannot honour exactly — so a numeric check here
 * would be a second answer to disagree with.
 */
const requireAmount = (body: ActionBody): string => {
  if (typeof body.amount !== 'string' || body.amount.trim().length === 0) {
    throw new Error(`amount is required and must be a decimal string in the source's own units`)
  }
  return body.amount.trim()
}

// Older solvers interpret any `amount` as sats, even when extra fields name an asset.
const withdrawalAsset = (body: ActionBody, carrierSats?: number) => {
  if (body.assetId === undefined && body.assetAmount === undefined && body.carrierSats === undefined) return
  if (body.source !== ARKADE_FUND_SOURCE_ID || !carrierSats)
    throw new Error('only the Arkade float supports asset withdrawals')
  if (body.amount !== undefined) throw new Error('use assetAmount alone for an asset withdrawal, omit amount')
  if (typeof body.assetId !== 'string' || !ASSET_ID_HEX.test(body.assetId))
    throw new Error('assetId must be a 68-character lowercase Arkade asset ID')
  if (typeof body.assetAmount !== 'string' || !/^[1-9]\d*$/.test(body.assetAmount))
    throw new Error('assetAmount must be a positive whole number of base units as a decimal string')
  if (body.carrierSats !== undefined) {
    if (typeof body.carrierSats !== 'number' || !Number.isSafeInteger(body.carrierSats) || body.carrierSats <= 0)
      throw new Error('carrierSats must be a positive safe integer in sats, supplied as a JSON number')
    if (body.carrierSats !== carrierSats)
      throw new Error('the BTC sent with this asset changed. Refresh the wallet and review again.')
  }
  return { assetId: body.assetId, amount: body.assetAmount }
}

const journalPayment = async (store: Services['adminStore'], id: string, sending: boolean, result: FundWithdrawal) => {
  const { reference } = result
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await store.transitionOperatorWithdrawal(id, sending ? 'sending' : 'preparing', sending ? 'sent' : 'uncertain', {
        reference,
      })
      if (sending) return result
      break
    } catch (error) {
      // Only retry the conditional journal update, never the wallet payment.
      try {
        const saved = await store.getOperatorWithdrawal(id)
        if (saved?.state === 'sent' && saved.reference === reference) return result
        if (sending && attempt === 0 && saved?.state === 'sending') continue
      } catch (readError) {
        log(`operator withdrawal ${id}: journal read failed`, messageOf(readError))
      }
      log(`operator withdrawal ${id}: completion journal failed`, messageOf(error))
      break
    }
  }
  const message = 'Payment sent. Do not resend. The solver could not confirm the journal update. Check Reconciliation.'
  log(`operator withdrawal ${id}, transaction ${reference}: ${message}`)
  return { journalWarning: { withdrawalId: id, message }, ...result }
}

/**
 * The corridor whose store owns this id.
 *
 * Required rather than inferred, and that is not pedantry: a swap id is unique
 * within its OWN corridor's store, so trying each store in turn would tick
 * whichever corridor answered first — the wrong swap, on a collision, driven a
 * step down a money path. The console always knows the corridor because every
 * row it renders carries one.
 */
const requireCorridor = (body: ActionBody): Corridor => {
  const corridor = body.corridor
  if (typeof corridor !== 'string' || !isCorridor(corridor)) {
    throw new Error(`corridor is required and must be one of ${CORRIDORS.join(', ')}`)
  }
  return corridor
}

/**
 * The corridor NAME, with membership left to the registry that will serve it.
 *
 * Deliberately weaker than {@link requireCorridor}: it checks that a name was
 * given, not that it is one of the four this build was compiled with. The list
 * of corridors an operator can SEE is the registry (`admin/routes/swaps.ts`
 * pages the reader set), so validating an action against the closed union
 * refused a row the console had just rendered — and refused it by naming four
 * pairs, which reads as a malformed request rather than as "not here".
 *
 * "Which corridor" still has to be answered by the caller and never guessed: a
 * swap id is unique only within its own store, so trying each in turn would tick
 * whichever answered first — the wrong swap, driven a step down a money path.
 */
const requireCorridorName = (body: ActionBody): string => {
  const corridor = body.corridor
  if (typeof corridor !== 'string' || corridor.trim() === '') {
    throw new Error('corridor is required: a swap id is unique only within its own corridor’s store')
  }
  return corridor
}

/**
 * What a restart would interrupt, across every corridor the READER SET holds.
 * Best-effort: a sick store is a reason to restart, not a reason to stop.
 *
 * NOT named `liveCount`: `/api/overview` has one over the four base stores, the
 * two differ wherever a token is served, and an audit number that silently
 * disagrees with the panel read is worse than none.
 */
const inFlightNow = async (services: Services): Promise<Record<string, unknown>> => {
  try {
    const [committedSats, live] = await Promise.all([
      committedAcrossCorridors(services.readers),
      Promise.all([...services.readers].map((corridor) => corridor.findRecoverable())),
    ])
    return {
      scope: 'every registered corridor',
      committedSats,
      recoverableCount: live.reduce((total, rows) => total + rows.length, 0),
    }
  } catch (error) {
    return { unreadable: messageOf(error) }
  }
}

export const ACTIONS: Record<string, ActionDefinition> = {
  /**
   * Drive one swap a single step. Safe because it is exactly what the sweep
   * does on its own cadence — the orchestrators are re-entrant by contract and
   * re-read the row first, so an extra tick costs one redundant pass.
   *
   * Dispatched through the corridor REGISTRY rather than a switch over the four
   * BTC pairs. The console renders `recheck` on every row it lists, and it lists
   * every registered corridor — so on an EVM token corridor, or on one a
   * consumer injected, the button was unreachable while the row was visible.
   * `Corridor` already carries `tick`, so the registry answers for all of them
   * and there is no per-corridor case to keep in step with what ships.
   *
   * The SERVING set, not the reader set: a corridor with a store but no service
   * is one an operator disabled, and "not enabled" is the honest answer there —
   * its rows stay listed and inspectable, which is what the reader set is for.
   */
  tick: {
    tier: 'safe',
    target: bodyId,
    run: async (services, body) => {
      const id = requireId(body)
      const corridor = requireCorridorName(body)
      const served = services.corridors.get(corridor)
      if (!served) throw new Error(`the ${corridor} corridor is not enabled on this deployment`)
      await served.tick(id)
      // Re-read rather than return what `tick` gave: `Corridor.tick` answers
      // void, and the row AFTER the step is the whole point of the button.
      return { row: (await served.detail(id))?.raw ?? null }
    },
  },

  /**
   * Ask the Lightning backend what became of this swap's payment.
   *
   * The one question a `stuck` row cannot answer about itself: it means the payment was
   * ALREADY EXPOSED when it failed, and it is terminal, so `tick` re-polls nothing.
   *
   * Safe, and specifically safer than a hand-written script: it reuses the running
   * solver's OWN backend connection. Initialising a second wallet on the same mnemonic
   * starts the SDK's background leaf optimisation, and tearing it down mid-flight
   * interrupts a claim — observed in production.
   *
   * NEVER returns the preimage. Knowing one EXISTS is what decides refund-versus-claim;
   * the value itself would then live in a browser, a screenshot and a support thread.
   */
  'read-payment': {
    tier: 'safe',
    target: bodyId,
    run: async (services, body) => {
      const id = requireId(body)
      const corridor = requireCorridor(body)
      if (corridor !== 'arkade:BTC->lightning:BTC') {
        throw new Error(`read-payment is for the Lightning send corridor; ${corridor} pays over a different rail`)
      }
      // Only for the console's standard no-rail refusal; the verdict reads the rail itself.
      requireLn(services.ln)
      // Shared with the float pass's reconciler, which makes the same money
      // decision; the response shape is unchanged. @see ops/paymentVerdict.ts
      return paymentVerdict(services, await services.store.get(id))
    },
  },

  /**
   * THE ONLY WAY AN APPROVAL ARRIVES — deliberately not an inbound webhook, which
   * would be a public listener on a port that is `127.0.0.1`-only and off by
   * default. Confirmed by the SWAP ID for the reason `fund-withdraw` gives, and
   * refuses an id the gate never held. No `deny-swap`: `park-swap` already lands
   * an unexposed row in `refused`, which routes the lockup to the refund sweep.
   */
  'approve-swap': {
    tier: 'armed',
    confirmKind: 'swap-id',
    expectedConfirm: bodyId,
    target: bodyId,
    warning:
      'AUTHORISES THE SOLVER TO PAY OUT on a swap held for being at or above the approval threshold. The next tick ' +
      'will fund or pay it. Read the row first — the amount, the corridor, and how long it has been waiting. To ' +
      'refuse instead use park-swap, which stops it being driven and routes the client’s lockup to the refund sweep.',
    run: async (services, body) => {
      const id = requireId(body)
      if (!(await services.adminStore.approveSwap(id))) {
        throw new Error(
          `no swap is being held for approval under id ${id} — approval is only possible for one the gate has ` +
            'already held, so check the id against the pending list on the overview',
        )
      }
      return { approved: id }
    },
  },

  /** Read the float's shape. Spends nothing; the dry run of `pool-mint`. */
  'pool-plan': {
    tier: 'safe',
    run: async (services) => {
      const { spendable, target, plan } = await poolPlan(services)
      return { pieces: [...spendable].sort((a, b) => b - a), target, plan }
    },
  },

  'refund-now': {
    tier: 'armed',
    confirmKind: 'swap-id',
    expectedConfirm: bodyId,
    target: bodyId,
    warning:
      'Pushes the covenant refund for this swap immediately, bypassing the deadline gate that deliberately ' +
      'excludes swaps which were ever exposed. Only do this after looking at the row and deciding a refund is warranted.',
    run: (services, body) => refundNow(services, requireId(body)),
  },

  /**
   * The other answer to a stuck send, and the opposite of `refund-now`.
   *
   * Reach for it when `read-payment` comes back `paid-do-not-refund` — the row
   * whose sats were committed against the payment hash before any id named
   * them. Pushes nothing itself: it records the preimage and returns the row to
   * `claiming` so the sweep moves the money through the same path every other
   * claim takes. Armed because that is a state change on an exposed row, and
   * because the swap it fits is one where the WRONG button is the expensive one.
   */
  'claim-now': {
    tier: 'armed',
    confirmKind: 'swap-id',
    expectedConfirm: bodyId,
    target: bodyId,
    warning:
      'For this swap the solver ALREADY PAID. Records the preimage and returns the row to claiming so the sweep ' +
      'pushes the claim. Run read-payment first: if it says paid-do-not-refund then refunding this row instead ' +
      'is the DOUBLE-PAYOUT, and this is the action that avoids it. Refuses any preimage that does not hash to ' +
      'the row’s payment hash.',
    run: (services, body) => claimNow(services, requireId(body), optionalPreimage(body)),
  },

  /**
   * Stop driving a swap that cannot make progress, and say why on the row.
   *
   * The console had no way to do this at all. A row whose every tick throws was
   * re-driven by the sweep indefinitely — `tick` drives it again, `refund-now`
   * does not change state — so stopping one meant a hand-written script against
   * the live database inside the container. Swap d69041e8 retried on mainnet
   * for six days before anyone could park it.
   *
   * Armed because it forecloses the automatic path: whatever the row might
   * still have resolved into on its own, it will not now.
   */
  'park-swap': {
    tier: 'armed',
    confirmKind: 'swap-id',
    expectedConfirm: bodyId,
    target: bodyId,
    warning:
      'STOPS this swap being driven. The sweep will not touch it again and it cannot resolve itself afterwards; an ' +
      'exposed row lands in `stuck` for a human, an unexposed one in `refused`. Use it when a swap is failing in a ' +
      'way that retrying cannot fix. It does NOT refund or claim — decide that separately, with read-payment.',
    // Through the registry, like `tick`. This reached the Lightning-send store
    // directly, so the button the console renders on EVERY row threw on
    // onchain-send, both receive legs and every EVM pair — the one lever that
    // stops the sweep re-driving a row, absent exactly where a row was stuck.
    run: async (services, body) => {
      // Validate the REQUEST before routing it: an operator who forgot the
      // reason should be told that, not told about a corridor they did supply.
      const id = requireId(body)
      const reason = requireReason(body)
      const corridor = requireCorridorName(body)
      const served = services.corridors.get(corridor)
      if (!served) throw new Error(`the ${corridor} corridor is not enabled on this deployment`)
      return served.park(id, reason)
    },
  },

  'resolve-stuck': {
    tier: 'armed',
    confirmKind: 'swap-id',
    expectedConfirm: bodyId,
    target: bodyId,
    warning:
      'Records your note and takes this swap off the stuck count. It moves no money and the row stays stuck. ' +
      'Refused while anything is still at the lockup: claim or refund that first.',
    run: async (services, body) => {
      const id = requireId(body)
      const note = requireReason(body)
      const corridor = requireCorridorName(body)
      // An onchain send can still hold the solver's own L1 HTLC, which an empty Arkade lockup does not show.
      if (!RESOLVABLE_CORRIDORS.has(corridor))
        throw new Error(`resolve-stuck is for the Lightning corridors, not ${corridor}`)
      const detail = await services.readers.get(corridor)?.detail(id)
      if (!detail) throw new Error(`no ${corridor} swap ${id}`)
      if (detail.swap.state !== 'stuck')
        throw new Error(`swap ${id} is ${detail.swap.state}; only a stuck row is resolved`)
      // An unrolled lockup lives on L1, where the Arkade reads below cannot see a pending claim or refund.
      const raw = detail.raw as { unrolledClaim?: string | null; unrolledRefund?: string | null }
      if (raw.unrolledClaim || raw.unrolledRefund)
        throw new Error(`swap ${id} has an unrolled spend on L1: settle it there before resolving`)
      const left = await satsLeftAtLockup(services, corridor, id)
      if (left > 0) throw new Error(`swap ${id} still has ${left} sats at its lockup: claim or refund before resolving`)
      await services.adminStore.resolveStuck(corridor, id, note)
      return { resolved: id, corridor }
    },
  },

  /**
   * What a server-independent exit of this row's lockup would do: which leaf the
   * solver can spend alone, how long its CSV runs, and what it would cost.
   *
   * READ-ONLY, and deliberately the only half of the exit the console offers.
   * The other half — `UnilateralExit.prepare` — signs every transaction of the
   * exit and BROADCASTS a funding splitter as a side effect, spending the
   * solver's own onchain sats and forfeiting the collaborative path a transient
   * outage would have restored. That belongs behind `cli unilateral-exit <id>
   * --go`, where the deliberation is a shell flag rather than a browser button
   * that could be reached by a mis-click on the wrong row.
   *
   * Dispatched through the corridor REGISTRY, and not by corridor NAME either:
   * `planExitForSwap` iterates the reader set, so this reaches an EVM pair or an
   * injected corridor without a case to keep in step. The reader set rather than
   * the serving one for the same reason every refund command takes it — an
   * operator who switched a corridor off did not un-fund its lockups.
   *
   * NEVER returns the preimage, for the same reason `read-payment` does not: the
   * plan says which leaf and when, and that is the whole decision. The secret
   * itself would then live in a browser, a screenshot and a support thread.
   */
  'unilateral-exit-plan': {
    tier: 'safe',
    target: bodyId,
    run: async (services, body) => {
      const id = requireId(body)
      const solverPubkey = hex.encode(await services.arkade.identity.xOnlyPublicKey())
      const { pair, plan } = await planExitForSwap(services.corridors, id, { solverPubkey })
      return {
        corridor: pair,
        pkScript: plan.pkScript,
        role: plan.role,
        leaf: plan.leaf,
        delay: plan.delay,
        delaySeconds: plan.delaySeconds,
        // The CSV starts when the lockup CONFIRMS onchain, not now, so an
        // operator reading a duration here must not read it as "ready in".
        note: 'the CSV runs from the moment the lockup confirms onchain, not from now',
      }
    },
  },

  'onchain-refund-now': {
    tier: 'armed',
    confirmKind: 'swap-id',
    expectedConfirm: bodyId,
    target: bodyId,
    warning:
      'REFUNDS THE CLIENT THEIR ARKADE LOCKUP. For a `stuck` row this is correct in some cases and A DOUBLE-PAYOUT ' +
      'in others — the solver may already have paid out on the onchain leg. Read the row and the onchain HTLC first. ' +
      'This does not touch the solver’s own L1 HTLC; that is reclaim-l1-htlc.',
    run: (services, body) => onchainRefundNow(services, requireId(body)),
  },

  'onchain-claim-now': {
    tier: 'armed',
    confirmKind: 'swap-id',
    expectedConfirm: bodyId,
    target: bodyId,
    warning:
      'For a `stuck` arkade:BTC->onchain:BTC row the solver ALREADY PAID the client on L1 and still holds the ' +
      'preimage. Returns the row to claiming so the sweep claims the Arkade lockup the solver is owed. The opposite ' +
      'of onchain-refund-now, which on such a row is the DOUBLE-PAYOUT. Refuses a row carrying no preimage.',
    run: (services, body) => onchainClaimNow(services, requireId(body)),
  },

  /**
   * The two RECEIVE legs, and the reason they read less alarming than the send
   * ones above: this money is the solver's own. The receive corridors fund the
   * Arkade lockup out of the float, so refunding recovers our sats rather than
   * handing the client theirs — there is no double payout to walk into.
   *
   * Still armed, for the hazard that IS here: refunding while the client can
   * still claim spends the output out from under them and fails their held
   * payment back to the payer. Nobody is out of pocket, but a live swap dies.
   */
  'receive-refund-now': {
    tier: 'armed',
    confirmKind: 'swap-id',
    expectedConfirm: bodyId,
    target: bodyId,
    warning:
      "RECOVERS THE SOLVER'S OWN Arkade lockup on the lightning:BTC->arkade:BTC leg — this money is ours, not the " +
      'client’s. The risk here is different from the send legs: if the client can still claim, this spends the ' +
      'output out from under them and their held payment fails back to the payer, killing a live swap. Read the ' +
      'row first; on a `stuck` row this is the only way out.',
    run: (services, body) => receiveRefundNow(services, requireId(body)),
  },

  'reclaim-l1-htlc': {
    tier: 'armed',
    confirmKind: 'swap-id',
    expectedConfirm: bodyId,
    target: bodyId,
    warning:
      "Re-broadcasts the solver's own Bitcoin L1 HTLC refund, to the solver. Safe to repeat — both legs spend the " +
      'same output, so a redundant refund is a double-spend the network rejects rather than a second payout.',
    run: (services, body) => reclaimL1Htlc(services, requireId(body)),
  },

  /**
   * Renew and recover the solver's OWN float, now rather than on the loop's
   * five-minute cadence.
   *
   * Armed because it settles. It is also the action most likely to be reached
   * for while something is already wrong — a float that has aged into
   * `recoverable` reads healthy on `total` and funds nothing, so every corridor
   * refuses with a reason that names the corridor rather than the float.
   *
   * Runs the SAME pass the daemon runs, deliberately: recovery puts every
   * recoverable output into one settlement, and a lockup still short of its
   * CLTV fails that whole batch. `runFloatLifecycle` holds recovery back when
   * that would happen and reports `recoverySkipped`. A manual path that skipped
   * that guard would be the dangerous half of a duplicated money path.
   */
  'float-lifecycle': {
    tier: 'armed',
    confirmKind: 'literal:FLOAT',
    warning:
      'Settles: boards any confirmed sats at the boarding address, renews VTXOs near expiry, and recovers any the ' +
      'server has swept, in one pass. Recovery is held back when a live lockup is still short of its refund ' +
      'deadline, because that would fail the whole settlement and take unrelated coins with it — the response says ' +
      'so as `recoverySkipped`.',
    expectedConfirm: () => 'FLOAT',
    // `runFloatLifecycle` never throws - the report was built for a watch loop
    // that must not die - so this route would answer HTTP 200 `{ok: true}` even
    // when renewal AND recovery both failed. The failures are in the body, but a
    // 200 read on its own says the opposite of what happened, and this module's
    // own rule is that a log which only remembers successes lies by omission.
    //
    // So the result carries its own verdict, at the top level where a renderer
    // and the audit row's `detail` both see it without having to know what a
    // `VtxoLifecycleReport` is. `settled` is the honest word: recovery held back
    // by the CLTV guard is neither a failure nor a settlement.
    run: async (services) => {
      const report = await runFloatLifecycle(services)
      return {
        ...report,
        ok: report.failures.length === 0,
        settled: report.boarded !== null || report.renewed !== null || report.recovered !== null,
      }
    },
  },
  'pool-mint': {
    tier: 'armed',
    // A literal rather than an id: there is no per-swap identifier to type, and
    // a fixed word still forces a deliberate second action.
    confirmKind: 'literal:MINT',
    expectedConfirm: () => 'MINT',
    warning:
      'Spends: reshapes the float in one Arkade transaction to the solver’s own address — splitting it into pool ' +
      'pieces, or merging small coins into them once it holds too many. Uses this provider’s coin reservations; ' +
      'other providers must not share its wallet.',
    run: (services) => mintPool(services, { inProviderProcess: true }),
  },

  // Armed though it moves no money: it stops the process driving the ones that
  // do. Listed even when disabled, so "why has my override not taken effect"
  // meets an answer rather than a missing button.
  'restart-solver': {
    tier: 'armed',
    confirmKind: 'literal:RESTART',
    expectedConfirm: () => 'RESTART',
    warning:
      'Stops this process so a supervisor starts a new one, which is how a stored override or market edit takes ' +
      'effect. In-flight swaps are picked up again by recovery on boot. Requires admin.restartEnabled = true AND a ' +
      'supervisor that restarts the solver — without one this stops it and nothing brings it back.',
    // Before the shutdown is armed, so the audit row carries the real exposure.
    run: async (services) => {
      const inFlight = await inFlightNow(services)
      return { ...requestRestart({ enabled: services.config.adminRestartEnabled }), inFlight }
    },
  },

  /**
   * The solver's own liquidity, across every source it holds it in.
   *
   * SOURCE-PARAMETERISED, not one set of buttons per backend. A solver keeps
   * money in the Arkade float, in the BTC rail's channel and onchain balances,
   * and — with a chain configured — in token liquidity for the EVM corridors,
   * and each of those splits its balance differently and can perform a different
   * subset of the three operations. Four actions plus a `source` field is the
   * whole surface; the seam that makes it work is `ops/fundSources.ts`.
   *
   * Nothing here needed a new port method. @see ops/railFunds.ts for why: a rail
   * is a PAIR, so `newReceiveAddress`/`settleReceiveAddress`/`fund` and the two
   * `getBalance()`s already said everything.
   */

  /**
   * What this deployment can fund, and what each source can do.
   *
   * Read FIRST by the console, because a source's capabilities decide which
   * buttons exist at all — and they are derived from which optional methods the
   * source implements, so a button is never drawn for a call that cannot work.
   */
  'fund-sources': {
    tier: 'safe',
    run: async (services) => ({ sources: fundSources(services).map(summarise) }),
  },

  /**
   * One source's holdings, split its own way. Reads only; safe.
   *
   * The one to reach for BEFORE the three below, since it is what says whether
   * there is anything to withdraw or anything still waiting to be settled.
   */
  'fund-balance': {
    tier: 'safe',
    run: async (services, body) => requireFundSource(fundSources(services), body.source).readBalance(),
  },

  /**
   * Where to send money so a source can use it.
   *
   * Safe: it mints or reads an address and moves nothing. A fresh one per call is
   * normal — that is what a backend's own `newReceiveAddress` does — so pressing
   * it twice costs a keychain index, not money.
   */
  'fund-deposit-address': {
    tier: 'safe',
    run: async (services, body) => {
      const source = requireFundSource(fundSources(services), body.source)
      if (!source.depositOptions) {
        throw capabilityRefusal(source, 'hand out a deposit address', 'it has no inbound route of its own')
      }
      const options = await source.depositOptions()
      // An EMPTY list is not the same as an absent method, and the difference is
      // worth a distinct refusal: the source CAN take deposits and has none to
      // offer right now — a rail whose node is unreachable, say. Returning
      // `{ options: [] }` would render as an empty panel with no reason in it.
      if (options.length === 0) {
        throw capabilityRefusal(source, 'hand out a deposit address', 'it has no deposit route available right now')
      }
      return { options }
    },
  },

  /**
   * Credit what has arrived but is not yet spendable.
   *
   * Safe for exactly the reason `tick` is: on the rail it is the same sweep the
   * daemon already runs (`settleRefundDeposits`, worker.ts), and the seam defines
   * it as re-listing whatever is still unsettled — so an extra pass costs one
   * redundant listing. Reaching it from here matters on a deployment with the
   * `arkade:BTC->onchain:BTC` corridor switched off, where that sweep is never
   * constructed and a deposit would otherwise strand.
   *
   * A source that has no settle step refuses BY NAME, rather than reporting the
   * empty list that "nothing was waiting" also produces — and the console does
   * not draw the button at all, because the capability is read off the method.
   */
  'fund-settle-deposits': {
    tier: 'safe',
    run: async (services, body) => {
      const source = requireFundSource(fundSources(services), body.source)
      if (!source.settleDeposits) {
        throw capabilityRefusal(
          source,
          'settle deposits',
          'it credits arrivals without help, or the step belongs to another action — check the deposit note',
        )
      }
      return source.settleDeposits()
    },
  },

  /**
   * Send a source's money to an address the operator names.
   *
   * THE ONLY ACTION IN THIS FILE WHOSE DESTINATION IS NOT FIXED BY THE PROTOCOL.
   * Every other spend here goes where a swap already decided — a covenant refund
   * to the client, a claim to our own script, a float settlement to ourselves —
   * so the worst a wrong click does is unwind the wrong swap. This one pays an
   * arbitrary string, irreversibly, and this port has no authentication
   * (`ADMIN_HOST` is the whole of its access control), so the gating is the
   * feature rather than dressing on it:
   *
   *  - the confirmation is THE DESTINATION ADDRESS, not a fixed word. A literal
   *    like `MINT` is the same five keystrokes every time and becomes muscle
   *    memory; a confirmation that differs per request cannot, and it puts the
   *    exact string the money is going to in front of the operator at the moment
   *    they commit.
   *  - the console's confirmation names the source, amount and full destination
   *    and echoes this value — a convenience; this comparison is the boundary,
   *    checked before `run` for a bare `fetch` too.
   *  - the SOURCE then applies its own checks before it touches a backend. The
   *    rail decodes the address against this deployment's network and bounds the
   *    amount by the confirmed balance, because a wrong-chain address is
   *    precisely the mistake retyping cannot catch: the operator confirms the
   *    same wrong string twice.
   *  - and a source offers it only where the spend can honour the reservation
   *    ledger. The Arkade float selects the coins itself, filtered against the
   *    ledger and pinned for the spend. @see ops/arkadeFunds.ts
   */
  'fund-withdraw': {
    tier: 'armed',
    confirmKind: 'destination-address',
    expectedConfirm: addressConfirm,
    // The address, so the audit log's own column says at a glance that this row
    // moved money OUT rather than around. `detail` carries the reference and
    // amount on success; on a failure that is not about the address, this column
    // is the only rendered place the destination appears. The source is in
    // `params`, which is recorded beside it.
    target: addressConfirm,
    warning:
      'SENDS THIS SOURCE’S MONEY OUT OF THE SOLVER, to an address you type. Irreversible, and it is the only ' +
      'action here whose destination is not fixed by a swap. On the lightning rail it moves the ONCHAIN wallet and ' +
      'NOT channel liquidity — that is the wallet the onchain corridors fund from, so withdrawing leaves less to ' +
      'fund them with. On the arkade float an Arkade address is paid offchain at once, while a bitcoin address ' +
      'is paid by collaborative exit at the server’s next batch — so the request can take a minute. Assets go ' +
      'only to an Arkade address and include BTC for the receiving output. Either way ' +
      'the float withdrawal reserves only the inputs needed for the amount and fees until it settles, ' +
      'and it leaves less float to fund swaps afterwards. NOT SAFE TO REPEAT: each attempt is a separate payment, so a ' +
      'withdrawal that times out must be checked against the chain before you try again.',
    run: async (services, body) => {
      const source = requireFundSource(fundSources(services), body.source)
      if (!source.withdraw) {
        throw capabilityRefusal(source, 'withdraw', 'it has no way to pay an arbitrary destination')
      }
      const address = requireAddress(body)
      const asset = withdrawalAsset(body, source.assetWithdrawal?.carrierSats)
      const amount = asset?.amount ?? requireAmount(body)
      if (source.id !== ARKADE_FUND_SOURCE_ID) return source.withdraw({ address, amount })

      const id = randomUUID()
      await services.adminStore.createOperatorWithdrawal({
        id,
        scope: balanceCheckpointScope(services),
        source: source.id,
        address,
        amountSats: asset ? source.assetWithdrawal!.carrierSats : parseWholeSats(amount),
        ...(asset && { asset }),
      })
      let sending = false
      let result: FundWithdrawal
      try {
        const onSending = async (feeSats: number, [input, ...additionalInputs]: readonly string[] = []) => {
          if (!input) throw new Error('Arkade withdrawal requires at least one selected input')
          await services.adminStore.transitionOperatorWithdrawal(id, 'preparing', 'sending', {
            feeSats,
            ...(asset ? { assetInput: input } : { btcInput: input }),
            ...(additionalInputs.length > 0 && { additionalInputs }),
          })
          sending = true
        }
        result = asset
          ? await source.assetWithdrawal!.withdraw({ address, ...asset, onSending })
          : await source.withdraw({ address, amount, onSending })
      } catch (error) {
        try {
          await services.adminStore.transitionOperatorWithdrawal(
            id,
            sending ? 'sending' : 'preparing',
            sending ? 'uncertain' : 'failed',
          )
        } catch (journalError) {
          log(`operator withdrawal ${id}: failure journal failed`, messageOf(journalError))
        }
        if (sending) throw new UncertainWithdrawalError(id, error)
        throw error
      }
      return journalPayment(services.adminStore, id, sending, result)
    },
  },
}

export const registerActionRoutes = (app: Hono, deps: AdminDeps): void => {
  /** So the UI can render buttons, tiers and warnings without hardcoding them. */
  app.get('/api/actions', (c) =>
    c.json({
      actions: Object.entries(ACTIONS).map(([name, definition]) => ({
        name,
        tier: definition.tier,
        warning: definition.warning ?? null,
        // Read off the definition, never re-derived here. @see ActionDefinition
        confirmKind: definition.tier === 'armed' ? definition.confirmKind : null,
      })),
    }),
  )

  app.post('/api/actions/:name', async (c) => {
    const name = c.req.param('name')
    const definition = ACTIONS[name]
    if (!definition) return c.json({ error: 'unknown_action', action: name }, 404)

    let body: ActionBody = {}
    try {
      const parsed: unknown = await c.req.json()
      body = (parsed ?? {}) as ActionBody
    } catch {
      // An armed action with no body cannot possibly carry a confirmation, and
      // a safe one may legitimately have none.
      body = {}
    }

    if (definition.tier === 'armed') {
      const expected = definition.expectedConfirm?.(body) ?? null
      if (expected === null || body.confirm !== expected) {
        // Checked BEFORE run, and nothing is audited: no action was attempted,
        // so an audit row would record something that never happened.
        return c.json(
          {
            error: 'confirm_required',
            message: `this action requires a matching \`confirm\` field${expected ? '' : ' and a valid target'}`,
            warning: definition.warning ?? null,
          },
          400,
        )
      }
    }

    const target = definition.target?.(body) ?? null
    // The body is echoed into the audit row, minus `confirm` — it carries no
    // secret, but recording the ceremony alongside the action is noise.
    const params = JSON.stringify({ ...body, confirm: undefined })

    // Best-effort: the action may have moved money, so a failed audit write must not
    // decide the HTTP result — a 500 reads as failure and invites a retry (a second pay).
    const record = async (outcome: 'ok' | 'error', detail: string): Promise<void> => {
      try {
        await deps.services.adminStore.recordAction({ action: name, target, params, outcome, detail })
      } catch (error) {
        log(`admin action ${name}: audit record failed`, messageOf(error))
      }
    }

    let result: unknown
    try {
      result = await definition.run(deps.services, body)
    } catch (error) {
      await record('error', messageOf(error))
      if (error instanceof UncertainWithdrawalError) {
        return c.json(
          {
            ok: false,
            error: 'withdrawal_uncertain',
            withdrawalId: error.withdrawalId,
            message: error.message,
            cause: error.sendError,
          },
          409,
        )
      }
      // 500 with a readable body rather than a thrown fault: the operator needs
      // the reason, and the action WAS attempted, unlike a confirm failure.
      return c.json({ ok: false, error: 'action_failed', message: messageOf(error) }, 500)
    }
    // bigint-safe: plain stringify throws on one, a 500 AFTER the action moved money.
    // A cyclic or `undefined` result would do the same, so it is reported, not thrown.
    let rendered: string
    try {
      rendered = json(result) ?? 'null'
    } catch (error) {
      rendered = json({ unserializable: messageOf(error) })
    }
    const safeResult = JSON.parse(rendered) as unknown
    if (
      name === 'pool-mint' &&
      result &&
      typeof result === 'object' &&
      'refused' in result &&
      typeof result.refused === 'string'
    ) {
      await record('error', rendered.slice(0, 500))
      return c.json({ ok: false, error: 'pool_mint_refused', message: result.refused, result: safeResult }, 409)
    }
    if (name === 'fund-withdraw' && safeResult && typeof safeResult === 'object' && 'journalWarning' in safeResult) {
      // The destination is already the audit target. Preserve payment evidence within the detail limit.
      rendered = JSON.stringify(safeResult, [
        'journalWarning',
        'withdrawalId',
        'reference',
        'assetId',
        'amount',
        'detail',
        'route',
        'carrierSats',
        'feeSats',
      ])
    }
    await record('ok', rendered.slice(0, 500))
    return c.json({ ok: true, result: safeResult })
  })

  app.get('/api/audit', async (c) => {
    // Validated and capped, the same way `pageQuery` treats its own limit.
    // Unbounded, `?limit=999999` hands SQLite a million-row request; unchecked,
    // `Number('abc')` is NaN and better-sqlite3 coerces `LIMIT NaN` to zero —
    // so a typo would silently return an EMPTY audit log, and an operator
    // seeing no entries would conclude no actions had been taken.
    const raw = c.req.query('limit')
    let limit: number | undefined
    try {
      limit = raw === undefined ? undefined : clampLimit(Number(raw))
    } catch (error) {
      return c.json({ error: 'bad_request', message: error instanceof Error ? error.message : String(error) }, 400)
    }
    return c.json({ actions: await deps.services.adminStore.listActions(limit) })
  })
}
