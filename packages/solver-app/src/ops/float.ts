/**
 * The solver's own float: keeping it alive, and keeping it spendable.
 *
 * Two separate jobs, and they fail in opposite directions.
 *
 * **Lifecycle** — renew what is near expiry, recover what has already been
 * swept. Without it the float ages out of its batch into `recoverable`, which is
 * a bucket coin selection will not touch: the wallet reads healthy on `total`
 * and can fund nothing. Every corridor then refuses for a reason that names the
 * corridor rather than the float.
 *
 * **Shape** — split one fat coin into several, or merge a cluttered float into
 * pieces. Funding PINS the coins it spends, so a float of one coin funds one swap
 * and refuses the next however large it is. `poolPlan` answers "how many swaps can this fund at once", which is not
 * the same question as how many sats it holds.
 *
 * Here rather than inline in the watch loop so the console and the CLI drive the SAME
 * code, and so an operator can trigger a pass now rather than waiting on a cadence. An
 * operator-triggered recovery that shortcut the guard below would be a second
 * implementation of a money path, and the more dangerous of the two — a manual trigger
 * is used precisely when something is already wrong.
 *
 * THE GUARD is why this is not a one-liner. `recoverVtxos` puts every recoverable
 * output into ONE settlement, and a registered lockup's annotation leaf carries the
 * swap's `refundLocktime` as an absolute CLTV, so one immature lockup fails the whole
 * batch — taking the operating-balance coins that were the reason for recovering.
 * {@link runVtxoLifecycle} holds recovery back when that would happen.
 */

import { hex } from '@scure/base'
import {
  canRecoverOnchain,
  canSpendOffchain,
  classifyAgainstSignerSet,
  isSubdust,
  signerSetFromInfo,
  type SettleParams,
  type TimeHeight,
} from '@arkade-os/sdk'
import { log, nowSeconds } from '@arkade-os/solver-core/util/poll.js'
import { COLLATERAL_ALREADY_ASSIGNED } from '@arkade-os/solver-core/core/sendCollateral.js'
import {
  liveLockupRows,
  recoverableVtxosFrom,
  registeredLockupDeadlines,
  renewExpiringVtxos,
  runVtxoLifecycle,
  LOCKUP_CONTRACT_TYPES,
  RENEWAL_THRESHOLD_MS,
  type BlockedLockupOutput,
  type LockupDeadline,
  type VtxoLifecycleReport,
} from '@arkade-os/solver-arkade/arkade/vtxoLifecycle.js'
import type { SweptLockupRefund, SweptRefundDecision } from '@arkade-os/solver-arkade/arkade/sweptLockupRefund.js'
import type { SendSwapRow } from '@arkade-os/solver-corridors/db/swaps.js'
import { paymentVerdict } from './paymentVerdict.js'
import type { ReleaseReservation } from '@arkade-os/solver-arkade/arkade/reservations.js'
import { poolTarget } from '@arkade-os/solver-arkade/arkade/vtxoPool.js'
import { pinInputs, poolPlan, resplitFloat } from './pool.js'
import { summariseSignerMigration } from '@arkade-os/solver-arkade/arkade/signerMigration.js'
import { planBoardingSettle } from '@arkade-os/solver-arkade/arkade/boardingSettle.js'
import type { ArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'
import type { Services } from './services.js'

export const settleReservedRenewal = async (arkade: ArkadeContext, params: SettleParams): Promise<string> => {
  const repository = arkade.wallet.intentRepository
  if (!repository) throw new Error('renewal requires a durable batch registration repository')
  const locked = new Set((await repository.getLockedVtxoOutpoints()).map((coin) => `${coin.txid}:${coin.vout}`))
  const release = params.inputs.some((coin) => locked.has(`${coin.txid}:${coin.vout}`))
    ? null
    : await pinInputs(arkade, params.inputs)
  if (!release) throw new Error('renewal input is reserved by another operation')
  try {
    return await arkade.wallet.settle(params)
  } finally {
    release()
  }
}

/**
 * Every registered lockup's refund deadline, for the recovery guard.
 *
 * TWO SOURCES. Live rows are derived from `liveLockupRows` exactly as the
 * daemon's contract registration derives them, rather than being handed over as
 * that registration's by-product: registration and this guard want the same rows
 * for different reasons, and coupling them would mean a manual recovery could
 * only be as safe as whatever the last registration pass happened to leave
 * behind. They are not enough on their own — @see registeredLockupDeadlines
 *
 * The ROLE travels with the deadline, because the deadline alone answers the
 * wrong question on a send leg — see {@link LockupDeadline.refundable}. The
 * discriminator is the lockup's `client` key: `covenant.ts` passes it as
 * `VHTLC.ScriptV2`'s `sender`, and `refundWithoutReceiver` — the one leaf
 * `deriveTapscripts` stamps onto these VTXOs — needs exactly that key. The
 * receive legs store the solver's own there (`clientRefundPubkey:
 * row.solverPubkey`); the send legs store the trader's.
 */
export const lockupDeadlinesOf = async (services: Services): Promise<readonly LockupDeadline[]> => {
  // The READER set, deliberately — never `services.corridors`. That one holds
  // only corridors with a live SERVICE, and a corridor an operator switched off
  // still has funded lockups whose deadlines this guard exists to respect.
  const [rows, solverKey, manager] = await Promise.all([
    liveLockupRows(services.readers),
    services.arkade.identity.xOnlyPublicKey(),
    services.arkade.wallet.getContractManager(),
  ])
  // Both sides of this comparison are written by the same `hex.encode`, so it
  // is an exact match rather than a normalised one. A send leg's value comes
  // from the trader over the wire and could arrive in any case, but a
  // mismatch there yields `false` — which is already the right answer for a
  // send leg — so case can only ever confirm the correct outcome, never
  // invert it.
  const solverPubkey = hex.encode(solverKey)
  // `getContracts`, never `getContractsWithVtxos`: that one re-syncs against
  // the indexer (every call, with `vtxoSyncMaxAgeMs` unset) and rethrows a
  // non-retryable answer. Only the stored params are read here, already local.
  const registered = await manager.getContracts({ type: LOCKUP_CONTRACT_TYPES })
  return [
    ...rows.map((row) => ({
      script: row.pkScript,
      refundLocktime: row.refundLocktime,
      // NULL IS "NO OPINION", not "not ours". A row carrying no client refund
      // key at all predates that leaf, and `covenantScriptFromRow` refuses to
      // rebuild it — so it is never registered, never in the contract snapshot,
      // and never in the sweep set to block anything. Answering `false` for it
      // would be inventing a refusal about a lockup this guard cannot see.
      refundable: row.clientRefundPubkey === null ? undefined : row.clientRefundPubkey === solverPubkey,
    })),
    ...registeredLockupDeadlines(registered, solverPubkey, log),
  ]
}

/**
 * The migration throttle this pass owes the server.
 *
 * The SDK's own poll backed off: `MIGRATION_COOLDOWN_MS` (30s) doubling to a
 * 5-minute ceiling, so a server-side refusal — arkd not yet accepting old-key
 * inputs, or a closed cutoff window — was not re-submitted as an identical
 * intent on every poll. The manual API bypasses that cooldown BY DESIGN (the
 * SDK's comment on the fields says so), which means owning the call means
 * owning the throttle too: an unthrottled caller re-submits the same intent
 * on every pass and reports a failure line each time, which is how a log
 * stops being read. The constants mirror the SDK's; module scope so the watch
 * loop and the admin action share one clock, `migrateCore` taking no mutex.
 */
const MIGRATION_RETRY_MS = 30_000
const MIGRATION_RETRY_MAX_MS = 300_000
const migrationThrottle = { lastAttempt: 0, lastFailure: 0, consecutiveFailures: 0 }

/** Overridable in tests, so the throttle is asserted rather than waited on. */
export const migrationClock = { nowMs: () => Date.now() }

/** Test seam: the throttle is module state, and one suite's failures must not gate the next suite's passes. */
export const resetMigrationThrottle = (): void => {
  migrationThrottle.lastAttempt = 0
  migrationThrottle.lastFailure = 0
  migrationThrottle.consecutiveFailures = 0
}

/** True when a migration attempt should be made now; records the attempt. */
const migrationDue = (failed: boolean): boolean => {
  const now = migrationClock.nowMs()
  if (now - migrationThrottle.lastAttempt < MIGRATION_RETRY_MS) return false
  if (failed) {
    const backoff = Math.min(MIGRATION_RETRY_MS * 2 ** migrationThrottle.consecutiveFailures, MIGRATION_RETRY_MAX_MS)
    if (now - migrationThrottle.lastFailure < backoff) return false
  }
  migrationThrottle.lastAttempt = now
  return true
}

/**
 * A swept refund is a BATCH ROUND, minutes of a queued pass that also renews
 * and recovers, so one script failing every pass delays both. Shares
 * {@link migrationClock}, this module's one seam for both throttles.
 */
const SWEPT_REFUND_RETRY_MS = 5 * 60_000
const SWEPT_REFUND_RETRY_MAX_MS = 2 * 60 * 60_000
const sweptRefundThrottle = new Map<string, { lastFailure: number; consecutiveFailures: number }>()

export const resetSweptRefundThrottle = (): void => sweptRefundThrottle.clear()

const sweptRefundDue = (script: string): boolean => {
  const held = sweptRefundThrottle.get(script)
  if (!held) return true
  const backoff = Math.min(SWEPT_REFUND_RETRY_MS * 2 ** (held.consecutiveFailures - 1), SWEPT_REFUND_RETRY_MAX_MS)
  return migrationClock.nowMs() - held.lastFailure >= backoff
}

const sweptRefundFailed = (script: string): void => {
  const held = sweptRefundThrottle.get(script)
  sweptRefundThrottle.set(script, {
    lastFailure: migrationClock.nowMs(),
    consecutiveFailures: (held?.consecutiveFailures ?? 0) + 1,
  })
}

const sweptRefundDecision =
  (services: Services) =>
  async (row: SendSwapRow): Promise<SweptRefundDecision> => {
    const verdict = await paymentVerdict(services, row)
    const evidence = JSON.stringify(verdict)
    if (verdict.verdict === 'not-paid-refund-is-safe') {
      return { refund: true, reason: `swept lockup refunded: the Lightning payment never landed — ${evidence}` }
    }
    return { refund: false, why: evidence }
  }

/**
 * THIS IS WHAT UN-WEDGES THE GUARD: a not-ours lockup never matures out of the
 * recoverable set, so only spending it clears one. Asks each send corridor in
 * turn; one that does not own the script answers null.
 */
const refundBlockingSweptLockups = async (
  services: Services,
  blocked: readonly BlockedLockupOutput[],
  note: (line: string) => void,
): Promise<void> => {
  // NOT-OURS only: an immature lockup is ours and its clock does clear it, so
  // refunding one would rob a swap still able to settle.
  const scripts = [...new Set(blocked.filter((output) => output.notOurs).map((output) => output.script))]
  const decide = sweptRefundDecision(services)
  for (const script of scripts) {
    if (!sweptRefundDue(script)) continue
    const attempts: (() => Promise<SweptLockupRefund>)[] = [
      ...(services.service ? [() => services.service!.refundSweptLockup(script, decide)] : []),
      ...(services.onchainService ? [() => services.onchainService!.refundSweptLockup(script)] : []),
      ...(services.evmSendService ? [() => services.evmSendService!.refundSweptLockup(script)] : []),
    ]
    try {
      let outcome: SweptLockupRefund = null
      let assignedElsewhere: SweptLockupRefund = null
      for (const attempt of attempts) {
        outcome = await attempt()
        if (outcome && 'heldInState' in outcome && outcome.why === COLLATERAL_ALREADY_ASSIGNED) {
          assignedElsewhere ??= outcome
          outcome = null
          continue
        }
        if (outcome) break
      }
      outcome ??= assignedElsewhere
      if (!outcome) {
        note(`swept lockup at ${script} blocks recovery and no send swap of ours owns it`)
        continue
      }
      if ('txid' in outcome) {
        sweptRefundThrottle.delete(script)
        log(
          `refunded swept lockup at ${script} for swap ${outcome.swapId} in ${outcome.txid}`,
          outcome.closedFrom === undefined ? '' : `(closed from ${outcome.closedFrom})`,
        )
        continue
      }
      note(
        `swept lockup at ${script} blocks recovery and is held by send swap ${outcome.swapId} ` +
          `(${outcome.heldInState})${outcome.why === undefined ? '' : `: ${outcome.why}`}`,
      )
    } catch (error) {
      sweptRefundFailed(script)
      note(`swept refund of ${script} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/**
 * One lifecycle pass — renew, then recover — against the live wallet.
 *
 * Nothing here throws: {@link runVtxoLifecycle} collects failures into its
 * report because it runs on a loop whose other entries are unguarded money-path
 * work. A caller wanting to surface a failure reads `report.failures`.
 *
 * Renewal deliberately reads the GATED coin set minus anything a funding has
 * pinned. `settle` and `sendBitcoin` are two independent spenders of one float,
 * and arkd resolves a collision by failing one of them — when that one is the
 * funding, a swap dies for no reason.
 *
 * QUEUED: the daemon's cadence and the `float-lifecycle` admin action both run
 * it, and two passes would settle the same boarding UTXOs.
 */
export const runFloatLifecycle = (services: Services): Promise<VtxoLifecycleReport> => {
  const pass = lifecycleQueue.then(() => floatLifecycle(services))
  lifecycleQueue = pass.catch(() => undefined)
  return pass
}

let lifecycleQueue: Promise<unknown> = Promise.resolve()

const floatLifecycle = async (services: Services): Promise<VtxoLifecycleReport> => {
  const wallet = services.arkade.wallet
  const vtxoManager = await wallet.getVtxoManager()

  // OURS BECAUSE IT IS NO LONGER THEIRS. The SDK ran this inside the boarding
  // poll that `settlementConfig: false` turns off, so it moves here rather than
  // disappearing — @see arkade/signerMigration.ts for what that does and does
  // not cost. First in the pass: a coin still committed to a deprecated signer
  // should reach the active one before renewal decides what to re-settle.
  //
  // Never throws into the rest of the pass, same contract as every other step
  // here: this runs on a watch loop whose other entries are unguarded money-path
  // work, and the next pass retries whatever this one missed.
  const migration = { migrated: 0, failures: [] as string[] }
  const hadFailures = migrationThrottle.consecutiveFailures > 0
  if (migrationDue(hadFailures)) {
    // The SDK takes no exclusion hook (checked against 0.4.66), so the ledger is respected
    // from THIS side: pin what it can migrate — spendable coins under any signer but the
    // active one, the split its own classifier makes — and defer if a funding holds one.
    // Pinning the active signer's coins too would hold every funding off for the call.
    let release: ReleaseReservation | null = null
    try {
      const manager = await wallet.getContractManager()
      await manager.reconcilePendingBatchRegistrations?.()
      const [contracts, info] = await Promise.all([
        manager.getContractsWithVtxos({ type: ['default', 'delegate'] }),
        wallet.arkProvider.getInfo(),
      ])
      const signers = signerSetFromInfo(info)
      const candidates = contracts
        .filter(({ contract }) => {
          const signer = contract.params?.serverPubKey
          return signer !== undefined && classifyAgainstSignerSet(signer, signers, nowSeconds()).status !== 'CURRENT'
        })
        .flatMap(({ vtxos }) =>
          vtxos.filter((vtxo) => !vtxo.isSwept && !(vtxo.isSpent || vtxo.spentBy || vtxo.settledBy)),
        )
      release = await pinInputs(services.arkade, candidates)
      if (release === null) throw new Error('a funding holds one of its coins')
      const outcome = summariseSignerMigration(await vtxoManager.migrateDeprecatedSignerVtxos())
      migration.migrated = outcome.migrated
      migration.failures.push(...outcome.failures)
      if (outcome.failures.length === 0) migrationThrottle.consecutiveFailures = 0
      else {
        migrationThrottle.consecutiveFailures += 1
        migrationThrottle.lastFailure = migrationClock.nowMs()
      }
    } catch (error) {
      migrationThrottle.consecutiveFailures += 1
      migrationThrottle.lastFailure = migrationClock.nowMs()
      migration.failures.push(
        `deprecated-signer migration failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      release?.()
    }
  }

  // Ours for the migration's reason, and first so a deposit arriving mid-cadence
  // is float by the end of the same pass. @see arkade/boardingSettle.ts
  const boarding = { txid: null as string | null, failures: [] as string[] }
  try {
    boarding.txid = await settleBoardedSats(services, (message) => boarding.failures.push(`boarding: ${message}`))
  } catch (error) {
    boarding.failures.push(`boarding settle failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const renewalWarnings: string[] = []

  const report = await runVtxoLifecycle({
    // Not `vtxoManager.renewVtxos()`, and no longer for the fee: 0.4.70 prices
    // that correctly. It selects its own inputs and takes no exclusion, so it
    // cannot honour the reservation ledger read below. @see renewExpiringVtxos
    renewVtxos: () =>
      renewExpiringVtxos({
        warn: (message) => renewalWarnings.push(`renew: ${message}`),
        serverInfo: async () => {
          const info = await wallet.arkProvider.getInfo()
          return { intentFee: info.fees.intentFee, vtxoMaxAmount: info.vtxoMaxAmount, dust: info.dust }
        },
        expiringVtxos: async () => {
          const expiring = await vtxoManager.getExpiringVtxos(RENEWAL_THRESHOLD_MS)
          const pending = await services.arkade.pendingWithdrawalInputs?.()
          const reserved = services.arkade.reservations.reserved()
          return expiring.filter(({ txid, vout }) => {
            const key = `${txid}:${vout}`
            return !pending?.has(key) && !reserved.has(key)
          })
        },
        destination: () => wallet.getAddress(),
        // PINNED for the whole settle, and the CHECK is the point: the filter above
        // reads the ledger two network calls before selection is final, and a funding
        // can pin a coin in between. The renewal yields: a failed funding is a dead
        // swap, a deferred renewal one coin closer to expiry.
        settle: (inputs, outputs) =>
          settleReservedRenewal(services.arkade, { inputs: [...inputs], outputs: [...outputs] }),
        // The shape a renewal should carve its proceeds into, so the float
        // comes back able to fund several swaps at once rather than one.
        // Same target `pool`/`mintPool` work from, so the two cannot drift.
        poolTarget: poolTarget(services.config.limits.maxSats, services.config.maxExposedSats),
        nowMs: () => Date.now(),
      }),
    // A SAFETY NET rather than the mechanism: the renewal settles straight into the
    // pool's shape above, so the float does not come back as one coin. This covers what
    // that cannot reach — too little to carve, or a float reshaped by something other
    // than a renewal.
    resplitFloat: async () => {
      const result = await resplitFloat(services)
      if (result !== null && 'skipped' in result) log('float re-split after renewal skipped:', result.skipped)
      return result !== null && 'txid' in result ? result.txid : null
    },
    // Pinned like renewal: besides swept coins the SDK sweeps PRECONFIRMED SUBDUST, and coins
    // past a HEIGHT expiry — both pass the funding filter's timestamp-only check. Same clock
    // as the SDK's sweep, falling back to time alone as it does.
    recoverVtxos: async () => {
      const tip = await wallet.onchainProvider?.getChainTip().catch(() => undefined)
      const now: TimeHeight = { timestamp: new Date(), height: tip?.height }
      const sweeps = (await wallet.getVtxos({ withRecoverable: true, withUnrolled: false })).filter(
        (vtxo) =>
          canRecoverOnchain(vtxo, now) ||
          (canSpendOffchain(vtxo, now) && vtxo.isPreconfirmed && isSubdust(vtxo, services.arkade.dustSats)),
      )
      const release = await pinInputs(services.arkade, sweeps)
      if (release === null) throw new Error('a funding holds a coin recovery would sweep')
      try {
        return await vtxoManager.recoverVtxos()
      } finally {
        release()
      }
    },
    recoverableVtxos: () => recoverableVtxosFrom(wallet),
    // Lazy, so a throw from either source costs only recovery — which then
    // fails closed — instead of migration, boarding and renewal before it.
    lockupDeadlines: () => lockupDeadlinesOf(services),
    nowSeconds,
  })

  // Whatever this clears is recovered on the NEXT pass: the batch has not
  // confirmed yet, and re-reading the set here would double the pass's cost.
  const reconciled: string[] = []
  if (report.recoveryBlockedBy && report.recoveryBlockedBy.length > 0) {
    try {
      await refundBlockingSweptLockups(services, report.recoveryBlockedBy, (line) => reconciled.push(line))
    } catch (error) {
      reconciled.push(`swept refund pass failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Folded in rather than returned separately: `failures` is already the one
  // place a caller looks, and a migration problem is a float problem. The
  // migrated count rides the same report so the watch loop logs it and the
  // admin action's response carries it — a successful migration that produced
  // no output anywhere is the difference between "the cooperative path ran"
  // and "every input quietly took sweep-then-recover", which nobody could
  // tell apart before.
  return {
    ...report,
    boarded: boarding.txid,
    migrated: migration.migrated,
    failures: [...migration.failures, ...boarding.failures, ...report.failures, ...renewalWarnings, ...reconciled],
  }
}

/**
 * Settle confirmed, unexpired boarding inputs into the float. The expired set
 * comes from the SDK rather than being re-derived: that judgement needs the exit
 * timelock and, in block mode, a chain tip.
 */
const settleBoardedSats = async (services: Services, warn: (message: string) => void): Promise<string | null> => {
  const wallet = services.arkade.wallet
  const utxos = await wallet.getBoardingUtxos()
  if (utxos.length === 0) return null

  const vtxoManager = await wallet.getVtxoManager()
  const [expired, info, address] = await Promise.all([
    vtxoManager.getExpiredBoardingUtxos(),
    wallet.arkProvider.getInfo(),
    wallet.getAddress(),
  ])

  const plan = planBoardingSettle({
    boarding: utxos,
    expired: new Set(expired.map((utxo) => `${utxo.txid}:${utxo.vout}`)),
    intentFee: info.fees.intentFee,
    vtxoMaxAmount: info.vtxoMaxAmount,
    dust: info.dust,
    address,
    target: poolTarget(services.config.limits.maxSats, services.config.maxExposedSats),
  })
  if (!plan.settle) {
    // Said not thrown, like a renewal's: every other reason clears itself later.
    if (plan.reason === 'over-capacity') {
      warn(
        `a deposit exceeds what one settlement can carry at the operator's ${info.vtxoMaxAmount} sat per-output ` +
          'ceiling and was left at the boarding address; split it on L1 and board the pieces',
      )
    }
    return null
  }

  return wallet.settle({
    inputs: plan.inputs,
    outputs: plan.outputs.map((amount) => ({ address, amount })),
  })
}

/** Why an automatic mint did not spend, when it declined to. */
export type AutoMintSkip = string

export type AutoMintOutcome =
  { minted: false; skipped: AutoMintSkip } | { minted: false; refused: string } | { minted: true; result: unknown }

/**
 * Reshape the float only when its SHAPE needs it — the automatic half of minting.
 *
 * **Opt-in, off by default.** Renewal preserves what the solver already has; this
 * SPENDS on a timer with no human present, which is not a decision to make silently.
 *
 * **Gated on the plan, not a clock.** Minting while the shape is already fine would
 * spend a fee to rearrange nothing, every cadence, forever — so an empty plan is the
 * normal answer, not a failure.
 *
 * `mintPool`'s concurrent-provider guard still applies underneath, and this
 * deliberately does not pass `force`: an automatic caller is exactly the one that must
 * not override it.
 */
export const maybeMintPool = async (
  services: Services,
  deps: { readonly enabled: boolean; readonly mint: (services: Services) => Promise<unknown> },
): Promise<AutoMintOutcome> => {
  if (!deps.enabled) return { minted: false, skipped: 'disabled' }
  const { plan } = await poolPlan(services)
  // `outputs` empty means the float is already shaped to fund concurrent
  // swaps; `reason` says why when it is. Either way there is nothing to spend
  // a fee on, and this is the ordinary answer rather than a failure.
  if (plan.outputs.length === 0) return { minted: false, skipped: 'shape_is_fine' }
  const result = await deps.mint(services)
  if (result && typeof result === 'object') {
    if ('refused' in result && typeof result.refused === 'string') return { minted: false, refused: result.refused }
    if ('skipped' in result && typeof result.skipped === 'string') return { minted: false, skipped: result.skipped }
  }
  return { minted: true, result }
}
