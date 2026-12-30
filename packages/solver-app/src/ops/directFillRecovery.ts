import { hex } from '@scure/base'
import { canSpendOffchain, VtxoScript, type VirtualCoin } from '@arkade-os/sdk'
import { messageOf } from '@arkade-os/solver-core/util/poll.js'
import type { ArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { boundedFillIndexer } from '@arkade-os/solver-arkade/arkade/indexerPaging.js'
import { unclaimedSpendableVtxos } from '@arkade-os/solver-arkade/arkade/reservations.js'
import {
  directFillKeyOf,
  type DirectFillAttempt,
  type DirectFillAttempts,
} from '@arkade-os/solver-arkade/arkade/directFillAttempts.js'
import type { DirectFillRevert } from '@arkade-os/solver-corridors/db/offerFills.js'
import type { AssetRfqSwapService } from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import type { AssetRfqSwapStore } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import {
  buildDirectFillConflict,
  deadlined,
  directFillFinalized,
  DirectFillUnfinalizableError,
  recoverDirectFillGraph,
  submitDirectFillConflict,
  validateDirectFillGraph,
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

type DirectFillGuard = <T>(start: () => Promise<T>) => Promise<{ reply: Promise<T> } | null>

export interface DirectFillParentStore {
  directFillGuard?(proof: DirectFillParentProof): Promise<DirectFillGuard | null>
  recoverDirectFill(proof: DirectFillParentProof, fillTxid: string): Promise<boolean>
  cancelDirectFill(proof: DirectFillParentProof, conflictTxid: string): Promise<boolean>
  revertDirectFill(proof: DirectFillParentProof): Promise<DirectFillRevert>
}

export const rfqDirectFillParent = (
  service: AssetRfqSwapService,
  store: AssetRfqSwapStore,
): Required<DirectFillParentStore> => ({
  // The service queues the receipt behind the live fill and records the price.
  recoverDirectFill: (proof, txid) => service.recoverDirectFill(proof, txid),
  directFillGuard: (proof) => store.directFillGuard(proof),
  cancelDirectFill: (proof, txid) => store.cancelDirectFill(proof, txid),
  revertDirectFill: (proof) => store.revertDirectFill(proof),
})

/** Whether an exact unacknowledged row proves nothing remote was reached, so the latch is still
 * owed back. Throws rather than guess if the journal is unreadable. */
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
  chain: Parameters<typeof boundedFillIndexer>[0]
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

/** The only phases whose outcome needs the chain. */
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
  // The message too: below the conflict age the sweep returns NORMALLY and clears `errors`.
  const unfinalizable = new Map<string, { recheckAt: number; error: string }>()
  const errors = new Map<string, string>()
  let running: Promise<void> | undefined
  let runningLocalOnly = false
  const report = (key: string, error: unknown): void => {
    try {
      deps.onError?.(key, error)
    } catch {}
  }

  const timeoutMs = deps.arkTimeoutMs ?? DIRECT_FILL_ARK_TIMEOUT_MS
  const bounded = <T>(call: string, work: Promise<T>): Promise<T> => deadlined(timeoutMs, call, work)
  /** ONE outstanding POST per write: SDK 0.5.21 cannot cancel one, so a retry would send it twice. */
  const outstanding = new Set<string>()
  const write = <T>(call: string, operation: string, send: () => Promise<T>): Promise<T> => {
    if (outstanding.has(operation)) return Promise.reject(new Error(`${call} is still outstanding`))
    outstanding.add(operation)
    const work = Promise.resolve().then(send)
    const forget = (): void => void outstanding.delete(operation)
    work.then(forget, forget)
    return bounded(call, work)
  }
  const parked = new Error('RFQ recovery stopped')
  const graphFor = async (attempt: DirectFillAttempt): Promise<DirectFillGraphDeps> => {
    let guard: DirectFillGuard | null = null
    if (attempt.parent.kind === 'rfq') {
      const parent = deps.parent('rfq')
      if (!parent?.directFillGuard) throw new Error(`direct fill ${attempt.key} RFQ write guard unavailable`)
      guard = await parent.directFillGuard(proofOf(attempt))
      if (!guard) throw parked
    }
    const start = async <T>(send: () => Promise<T>): Promise<T> => {
      if (!guard) return send()
      const sent = await guard(send)
      if (!sent) throw parked
      return sent.reply
    }
    return {
      ...deps.graph,
      signer: { sign: (...args) => start(() => deps.graph.signer.sign(...args)) },
      // NOT the spread's copy: `directFillRecoveryFor` hands over a live key.
      get serverKey() {
        return deps.graph.serverKey
      },
      ark: {
        getPendingTxs: (intent) => bounded('arkd getPendingTxs', deps.graph.ark.getPendingTxs(intent)),
        submitTx: (arkTx, checkpoints) =>
          write('arkd submitTx', `submitTx:${arkTx}`, () => start(() => deps.graph.ark.submitTx(arkTx, checkpoints))),
        finalizeTx: (arkTxid, final) =>
          write('arkd finalizeTx', `finalizeTx:${arkTxid}`, () =>
            start(() => deps.graph.ark.finalizeTx(arkTxid, final)),
          ),
      },
    }
  }
  const chain = boundedFillIndexer(deps.chain)(bounded)

  // A pending graph only another signer can finish is reported once, re-asked once a minute,
  // and must not keep the attempt from its conflict; a failed lookup still rejects.
  const finalizePending = async (
    attempt: DirectFillAttempt,
    expected: readonly DirectFillOutpoint[],
    graphDeps: DirectFillGraphDeps,
  ): Promise<boolean> => {
    const pending = unfinalizable.get(attempt.key)
    if (pending !== undefined && now() < pending.recheckAt) return false
    try {
      const finalized = await recoverDirectFillGraph(graphDeps, attempt.graph!, expected, attempt.funding)
      unfinalizable.delete(attempt.key)
      return finalized
    } catch (error) {
      if (!(error instanceof DirectFillUnfinalizableError)) throw error
      if (pending === undefined) report(attempt.key, error)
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
    if (!(await deps.attempts.change(attempt, next))) return
    unfinalizable.delete(attempt.key)
    await acknowledge(next)
  }

  const recover = async (attempt: DirectFillAttempt): Promise<void> => {
    // Before the terminal phases too: a live invocation answers its own parent first.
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
    // In `cancelling` too: an original that reaches arkd after the conflict was recorded holds its inputs.
    const graphDeps = await graphFor(attempt)
    if (await finalizePending(attempt, expected, graphDeps)) return
    if (attempt.phase === 'cancelling') {
      await submitDirectFillConflict(graphDeps, attempt.conflict!, attempt.funding)
      return
    }
    if (now() - attempt.createdAt < (deps.conflictAfterSeconds ?? DIRECT_FILL_CONFLICT_AFTER_SECONDS)) return

    const { vtxos } = await chain.getVtxos({ outpoints: attempt.funding })
    const spendableAt = { timestamp: new Date(now() * 1000) }
    const unspent = attempt.funding.every((point) => {
      const found = vtxos.filter((coin) => coin.txid === point.txid && coin.vout === point.vout)
      return found.length === 1 && canSpendOffchain(found[0]! as VirtualCoin, spendableAt) && !found[0]!.arkTxId
    })
    if (!unspent) return
    const live = await bounded('the wallet coin read', deps.coins())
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
    if (!(await deps.attempts.change(attempt, next))) return
    await submitDirectFillConflict(graphDeps, conflict, attempt.funding)
  }

  const recovery = {
    /** `localOnly` is the subset ingress depends on, bounded by SQLite rather than by the attempt
     * count times the arkd deadline; `signal` stops further attempts starting. @see cli.ts */
    sweep(opts?: { localOnly?: boolean; signal?: AbortSignal }): Promise<void> {
      // A local-only pass skips the remote phases, so it cannot answer a full request.
      if (running && runningLocalOnly && !opts?.localOnly) {
        const full = (): Promise<void> => recovery.sweep(opts)
        return running.then(full, full)
      }
      if (running) return running
      runningLocalOnly = opts?.localOnly === true
      running = (async () => {
        const attempts = await deps.attempts.list()
        // Reported every pass, never swept: only a human resolves these, and the pins hold meanwhile.
        for (const [id, reason] of deps.attempts.invalid()) {
          errors.set(id, reason)
          report(id, new Error(reason))
        }
        // A resolved row frees its key for a retry, so an entry left behind would be read as the successor's.
        const unresolved = new Set([...attempts.map((attempt) => attempt.key), ...deps.attempts.invalid().keys()])
        for (const key of [...errors.keys(), ...unfinalizable.keys()]) {
          if (unresolved.has(key)) continue
          errors.delete(key)
          unfinalizable.delete(key)
        }
        for (const attempt of attempts) {
          if (opts?.signal?.aborted) return
          if (opts?.localOnly && REMOTE_PHASES.includes(attempt.phase)) continue
          if (deps.backoff?.shouldSkip(attempt.key)) continue
          try {
            await recover(attempt)
          } catch (error) {
            if (error !== parked) {
              errors.set(attempt.key, messageOf(error))
              report(attempt.key, error)
              continue
            }
            unfinalizable.delete(attempt.key)
          }
          errors.delete(attempt.key)
          deps.backoff?.clear(attempt.key)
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
  return recovery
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
    // Getters, as the fill path reads both live: SDK 0.5.21 moves them on an in-process signer rotation.
    graph: {
      ark: ctx.wallet.arkProvider,
      signer: ctx.identity,
      get serverKey() {
        return ctx.wallet.arkServerPublicKey
      },
      solverKeys: [hex.encode(await ctx.identity.xOnlyPublicKey())],
    },
    coins: async () => {
      const coins = await unclaimedSpendableVtxos(ctx, { withRecoverable: false, genericallySpendableOnly: true })
      return coins.map((coin) => ({ ...coin, script: hex.encode(VtxoScript.decode(coin.tapTree).pkScript) }))
    },
    get serverUnrollScript() {
      return ctx.wallet.serverUnrollScript
    },
    parent,
    onError,
    backoff,
  })
