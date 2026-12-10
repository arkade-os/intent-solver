import { hex } from '@scure/base'
import { VtxoScript } from '@arkade-os/sdk'
import { messageOf } from '@arkade-os/solver-core/util/poll.js'
import type { ArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'
import {
  directFillKeyOf,
  type DirectFillAttempt,
  type DirectFillAttempts,
} from '@arkade-os/solver-arkade/arkade/directFillAttempts.js'
import type { DirectFillRevert } from '@arkade-os/solver-corridors/db/offerFills.js'
import {
  buildDirectFillConflict,
  deadlined,
  directFillFinalized,
  DirectFillUnfinalizableError,
  recoverDirectFillGraph,
  submitDirectFillConflict,
  validateDirectFillGraph,
  type DirectFillChain,
  type DirectFillCoin,
  type DirectFillGraphDeps,
  type DirectFillOutpoint,
} from '@arkade-os/solver-arkade/arkade/directFillGraph.js'

export interface DirectFillParentProof {
  id: string
  depositTxid: string
  depositVout: number
  offerPkScript: string
}

export interface DirectFillParentStore {
  recoverDirectFill(proof: DirectFillParentProof, fillTxid: string): Promise<boolean>
  cancelDirectFill(proof: DirectFillParentProof, conflictTxid: string): Promise<boolean>
  revertDirectFill(proof: DirectFillParentProof): Promise<DirectFillRevert>
}

/**
 * Whether an exact unacknowledged journal row proves this parent's own attempt reached neither
 * arkd nor the emulator. A parent that reads `submitting` is then owed its latch back, so parking
 * it would make that walk-back impossible. Throws rather than guessing if the journal is unreadable.
 */
export const unsentDirectFillProof =
  (attempts: Pick<DirectFillAttempts, 'read'>, kind: 'offer' | 'rfq') =>
  async (proof: DirectFillParentProof): Promise<boolean> => {
    const attempt = await attempts.read(directFillKeyOf({ kind, id: proof.id }))
    return (
      attempt !== undefined &&
      !attempt.acknowledged &&
      ['prepared', 'abandoned', 'rejected'].includes(attempt.phase) &&
      attempt.deposit.txid === proof.depositTxid &&
      attempt.deposit.vout === proof.depositVout &&
      attempt.offerPkScript === proof.offerPkScript
    )
  }

export interface DirectFillRecoveryDeps {
  attempts: DirectFillAttempts
  chain: DirectFillChain
  graph: DirectFillGraphDeps
  coins: () => Promise<readonly DirectFillCoin[]>
  serverUnrollScript: ArkadeContext['wallet']['serverUnrollScript']
  parent: (kind: 'offer' | 'rfq') => DirectFillParentStore | null
  now?: () => number
  conflictAfterSeconds?: number
  /** @see DIRECT_FILL_ARK_TIMEOUT_MS */
  arkTimeoutMs?: number
  onError?: (key: string, error: unknown) => void
  /** Per-attempt backoff for an attempt whose recovery keeps failing, such as an unreachable arkd. */
  backoff?: { shouldSkip(key: string): boolean; clear(key: string): void }
}

/** The two phases whose outcome only the chain can settle; every other one resolves from the
 * journal and the parent store alone. */
const REMOTE_PHASES: readonly DirectFillAttempt['phase'][] = ['submitting', 'cancelling']

export const DIRECT_FILL_CONFLICT_AFTER_SECONDS = 900
export const DIRECT_FILL_UNFINALIZABLE_RECHECK_SECONDS = 60
/**
 * A deadline for the arkd calls a SWEEP makes, matching the SDK read timeout it applies to GET and
 * HEAD only: a stalled response body on any of these POSTs holds `running` forever, so no later
 * sweep starts and shutdown never drains. Safe on the writes too, unlike the live fill path, since
 * each follows a durable phase and is re-derived from the chain next pass.
 */
export const DIRECT_FILL_ARK_TIMEOUT_MS = 30_000

export const createDirectFillRecovery = (deps: DirectFillRecoveryDeps) => {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000))
  // The message beside the recheck time: the sweep returns NORMALLY on an unfinalizable graph
  // below the conflict age, which clears `errors`, and the attempt would then read unresolved
  // with no reason at all. Separate from the backoff, which this must not drive. @see diagnostics
  const unfinalizable = new Map<string, { recheckAt: number; error: string }>()
  const errors = new Map<string, string>()
  let running: Promise<void> | undefined

  const timeoutMs = deps.arkTimeoutMs ?? DIRECT_FILL_ARK_TIMEOUT_MS
  const bounded = <T>(call: string, work: Promise<T>): Promise<T> => deadlined(timeoutMs, call, work)
  const graphDeps: DirectFillGraphDeps = {
    ...deps.graph,
    ark: {
      getPendingTxs: (intent) => bounded('arkd getPendingTxs', deps.graph.ark.getPendingTxs(intent)),
      submitTx: (arkTx, checkpoints) => bounded('arkd submitTx', deps.graph.ark.submitTx(arkTx, checkpoints)),
      finalizeTx: (arkTxid, final) => bounded('arkd finalizeTx', deps.graph.ark.finalizeTx(arkTxid, final)),
    },
  }
  // The indexer reads come FIRST in a pass, before any arkd call: unbounded, a stalled response
  // body here held `running` forever, so no later sweep started and shutdown never drained.
  const chain: DirectFillChain = {
    getVtxos: (opts) => bounded('the indexer getVtxos', deps.chain.getVtxos(opts)),
    getVirtualTxs: (txids) => bounded('the indexer getVirtualTxs', deps.chain.getVirtualTxs(txids)),
  }

  // A pending graph only another signer can finish is reported once, re-asked once a minute,
  // and must not keep the attempt from its conflict; a failed lookup still rejects.
  const finalizePending = async (
    attempt: DirectFillAttempt,
    expected: readonly DirectFillOutpoint[],
  ): Promise<boolean> => {
    const pending = unfinalizable.get(attempt.key)
    if (pending !== undefined && now() < pending.recheckAt) return false
    try {
      const finalized = await recoverDirectFillGraph(graphDeps, attempt.graph!, expected, attempt.funding)
      unfinalizable.delete(attempt.key)
      return finalized
    } catch (error) {
      if (!(error instanceof DirectFillUnfinalizableError)) throw error
      if (pending === undefined) deps.onError?.(attempt.key, error)
      unfinalizable.set(attempt.key, {
        recheckAt: now() + DIRECT_FILL_UNFINALIZABLE_RECHECK_SECONDS,
        error: messageOf(error),
      })
      return false
    }
  }

  const proofOf = (attempt: DirectFillAttempt): DirectFillParentProof => ({
    id: attempt.parent.id,
    depositTxid: attempt.deposit.txid,
    depositVout: attempt.deposit.vout,
    offerPkScript: attempt.offerPkScript,
  })

  /**
   * Hand a latched parent back an attempt that provably sent nothing, since the invocation that
   * would have answered it is gone. BOUND TO THIS ATTEMPT, because the sweep acts on a list read
   * before its awaits: while this exact row is unacknowledged no later attempt can hold the
   * parent's latch, as `prepare` must replace this row to reach `markSubmitting`. A live
   * invocation is still closing its own row and answers its own parent.
   */
  const handBackLatch = async (attempt: DirectFillAttempt): Promise<'done' | 'stale' | 'blocked'> => {
    if (attempt.parent.kind === 'standalone') return 'done'
    if (deps.attempts.invocationActive(attempt.key)) return 'stale'
    const stored = await deps.attempts.read(attempt.key)
    if (stored?.acknowledged !== false || JSON.stringify(stored) !== JSON.stringify(attempt)) return 'stale'
    const parent = deps.parent(attempt.parent.kind)
    if (!parent) throw new Error(`direct fill ${attempt.key} parent store unavailable`)
    return (await parent.revertDirectFill(proofOf(attempt))) === 'blocked' ? 'blocked' : 'done'
  }

  const acknowledge = async (attempt: DirectFillAttempt): Promise<void> => {
    // Neither sent anything a parent must hear about, beyond the latch it may still hold.
    if (attempt.phase === 'abandoned' || attempt.phase === 'rejected') {
      // This row is the only proof that latch may go back, so a walk-back that did not land keeps it.
      const handback = await handBackLatch(attempt)
      if (handback === 'stale') return
      if (handback === 'blocked') throw new Error(`direct fill ${attempt.key} parent has not taken its latch back`)
      await deps.attempts.acknowledge(attempt)
      return
    }
    if (!attempt.outcomeTxid) throw new Error(`direct fill ${attempt.key} has no outcome to acknowledge`)
    if (attempt.parent.kind !== 'standalone') {
      const parent = deps.parent(attempt.parent.kind)
      if (!parent) throw new Error(`direct fill ${attempt.key} parent store unavailable`)
      const proof = proofOf(attempt)
      const accepted =
        attempt.phase === 'settled'
          ? await parent.recoverDirectFill(proof, attempt.outcomeTxid)
          : await parent.cancelDirectFill(proof, attempt.outcomeTxid)
      if (!accepted) throw new Error(`direct fill ${attempt.key} parent does not match its proven outcome`)
    }
    await deps.attempts.acknowledge(attempt)
  }

  const record = async (
    attempt: DirectFillAttempt,
    phase: 'settled' | 'cancelled',
    outcomeTxid: string,
  ): Promise<void> => {
    const next: DirectFillAttempt = { ...attempt, phase, outcomeTxid }
    if (await deps.attempts.change(attempt, next)) await acknowledge(next)
  }

  const recover = async (attempt: DirectFillAttempt): Promise<void> => {
    // FIRST, for a terminal phase as well: a live invocation owns its row and answers its own
    // parent, so acknowledging its proof here would close the row before the parent has the latch.
    if (deps.attempts.invocationActive(attempt.key)) return
    if (['settled', 'cancelled', 'abandoned', 'rejected'].includes(attempt.phase)) return acknowledge(attempt)
    if (attempt.phase === 'prepared') {
      const abandoned: DirectFillAttempt = { ...attempt, phase: 'abandoned' }
      if (await deps.attempts.change(attempt, abandoned)) await acknowledge(abandoned)
      return
    }
    const graph = attempt.graph!
    const expected = [attempt.deposit, ...attempt.funding]
    const originalFinalized = await directFillFinalized(chain, graph, expected)
    const conflictFinalized =
      attempt.conflict !== undefined && (await directFillFinalized(chain, attempt.conflict, attempt.funding))
    if (originalFinalized && conflictFinalized) throw new Error(`direct fill ${attempt.key} has contradictory finality`)
    if (originalFinalized) return record(attempt, 'settled', validateDirectFillGraph(graph, expected).txid)
    if (conflictFinalized)
      return record(attempt, 'cancelled', validateDirectFillGraph(attempt.conflict!, attempt.funding).txid)
    if (attempt.phase === 'cancelling') {
      await submitDirectFillConflict(graphDeps, attempt.conflict!, attempt.funding)
      return
    }
    if (await finalizePending(attempt, expected)) return
    if (now() - attempt.createdAt < (deps.conflictAfterSeconds ?? DIRECT_FILL_CONFLICT_AFTER_SECONDS)) return

    const { vtxos } = await chain.getVtxos({ outpoints: attempt.funding })
    const unspent = attempt.funding.every((point) => {
      const found = vtxos.filter((coin) => coin.txid === point.txid && coin.vout === point.vout)
      return found.length === 1 && !found[0]!.spentBy && !found[0]!.arkTxId && !found[0]!.settledBy
    })
    if (!unspent) return
    const live = await deps.coins()
    const coins = attempt.funding.map((point) => {
      const matching = live.filter((coin) => coin.txid === point.txid && coin.vout === point.vout)
      if (matching.length !== 1) throw new Error(`direct fill ${attempt.key} pinned input unavailable for cancellation`)
      const coin = matching[0]!
      const assets = (entries: readonly { assetId: string; amount: bigint | string }[]) =>
        entries
          .map(({ assetId, amount }) => `${assetId}:${amount}`)
          .sort()
          .join(',')
      if (
        coin.value !== point.value ||
        coin.script !== point.script ||
        assets(coin.assets ?? []) !== assets(point.assets)
      ) {
        throw new Error(`direct fill ${attempt.key} pinned input metadata changed`)
      }
      return coin
    })
    const conflict = await buildDirectFillConflict(
      { ...graphDeps, serverUnrollScript: deps.serverUnrollScript },
      coins,
      attempt.proceedsScript,
    )
    const next: DirectFillAttempt = { ...attempt, phase: 'cancelling', conflict }
    if (await deps.attempts.change(attempt, next)) await submitDirectFillConflict(graphDeps, conflict, attempt.funding)
  }

  return {
    /**
     * `localOnly` resolves every attempt that needs no network — the latch hand-backs and the
     * outcomes already recorded — and leaves the rest pinned for a later pass. That subset is
     * what corridor recovery and ingress depend on, and it is bounded by SQLite rather than by
     * the attempt count times the arkd deadline. @see cli.ts
     *
     * `signal` stops the pass starting further attempts, so shutdown waits for the one in flight
     * — itself bounded by {@link DIRECT_FILL_ARK_TIMEOUT_MS} — and not for the whole backlog.
     * Whatever it leaves stays pinned for the next boot.
     */
    sweep(opts?: { localOnly?: boolean; signal?: AbortSignal }): Promise<void> {
      if (running) return running
      running = (async () => {
        const attempts = await deps.attempts.list()
        // Reported every pass, not swept: a row the journal cannot read is one only a human can
        // resolve, and its inputs stay reserved meanwhile.
        for (const [id, reason] of deps.attempts.invalid()) {
          errors.set(id, reason)
          deps.onError?.(id, new Error(reason))
        }
        for (const attempt of attempts) {
          if (opts?.signal?.aborted) return
          if (opts?.localOnly && REMOTE_PHASES.includes(attempt.phase)) continue
          if (deps.backoff?.shouldSkip(attempt.key)) continue
          try {
            await recover(attempt)
            errors.delete(attempt.key)
            deps.backoff?.clear(attempt.key)
          } catch (error) {
            errors.set(attempt.key, messageOf(error))
            deps.onError?.(attempt.key, error)
          }
        }
      })().finally(() => {
        running = undefined
      })
      return running
    },
    async diagnostics() {
      const attempts = await deps.attempts.list()
      const invalid = [...deps.attempts.invalid()].map(([id, error]) => ({ id, error }))
      return {
        // Counted in: a row nothing can read is the least resolved of all.
        unresolved: attempts.length + invalid.length,
        attempts: attempts.map((attempt) => ({
          id: attempt.key,
          phase: attempt.phase,
          ageSeconds: Math.max(0, now() - attempt.createdAt),
          heldInputs: attempt.funding.length,
          error: errors.get(attempt.key) ?? unfinalizable.get(attempt.key)?.error ?? null,
        })),
        invalid,
      }
    },
  }
}

export const directFillRecoveryFor = async (
  ctx: ArkadeContext,
  parent: DirectFillRecoveryDeps['parent'],
  onError?: DirectFillRecoveryDeps['onError'],
  backoff?: DirectFillRecoveryDeps['backoff'],
) =>
  createDirectFillRecovery({
    attempts: ctx.directFills,
    chain: ctx.wallet.indexerProvider,
    graph: {
      ark: ctx.wallet.arkProvider,
      signer: ctx.identity,
      serverKey: ctx.wallet.arkServerPublicKey,
      solverKeys: [hex.encode(await ctx.identity.xOnlyPublicKey())],
    },
    coins: async () => {
      const coins = await ctx.wallet.getSpendableVtxos({ withRecoverable: false, genericallySpendableOnly: true })
      return coins.map((coin) => ({ ...coin, script: hex.encode(VtxoScript.decode(coin.tapTree).pkScript) }))
    },
    serverUnrollScript: ctx.wallet.serverUnrollScript,
    parent,
    onError,
    backoff,
  })
