import { hex } from '@scure/base'
import { VtxoScript } from '@arkade-os/sdk'
import { messageOf } from '@arkade-os/solver-core/util/poll.js'
import type { ArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'
import type { DirectFillAttempt, DirectFillAttempts } from '@arkade-os/solver-arkade/arkade/directFillAttempts.js'
import {
  buildDirectFillConflict,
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
  revertDirectFill(proof: DirectFillParentProof): Promise<boolean>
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
  /** The recheck deadline AND the reason, which outlives the sweep that reported it: @see diagnostics */
  const unfinalizable = new Map<string, { recheckAt: number; reason: string }>()
  const errors = new Map<string, string>()
  let running: Promise<void> | undefined

  const timeoutMs = deps.arkTimeoutMs ?? DIRECT_FILL_ARK_TIMEOUT_MS
  const deadlined = <T>(call: string, work: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`arkd ${call} did not answer within ${timeoutMs}ms`)), timeoutMs)
      timer.unref()
    })
    // The SDK exposes no cancellation handle, so the abandoned request still settles on its own.
    void work.catch(() => {})
    return Promise.race([work, deadline]).finally(() => clearTimeout(timer))
  }
  const graphDeps: DirectFillGraphDeps = {
    ...deps.graph,
    ark: {
      getPendingTxs: (intent) => deadlined('getPendingTxs', deps.graph.ark.getPendingTxs(intent)),
      submitTx: (arkTx, checkpoints) => deadlined('submitTx', deps.graph.ark.submitTx(arkTx, checkpoints)),
      finalizeTx: (arkTxid, final) => deadlined('finalizeTx', deps.graph.ark.finalizeTx(arkTxid, final)),
    },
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
        reason: messageOf(error),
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
  const revertLatchedParent = async (attempt: DirectFillAttempt): Promise<void> => {
    if (attempt.parent.kind === 'standalone' || deps.attempts.invocationActive(attempt.key)) return
    const stored = await deps.attempts.read(attempt.key)
    if (stored?.acknowledged !== false || JSON.stringify(stored) !== JSON.stringify(attempt)) return
    await deps.parent(attempt.parent.kind)?.revertDirectFill(proofOf(attempt))
  }

  const acknowledge = async (attempt: DirectFillAttempt): Promise<void> => {
    unfinalizable.delete(attempt.key)
    // Neither sent anything a parent must hear about, beyond the latch it may still hold.
    if (attempt.phase === 'abandoned' || attempt.phase === 'rejected') {
      await revertLatchedParent(attempt)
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
    if (['settled', 'cancelled', 'abandoned', 'rejected'].includes(attempt.phase)) return acknowledge(attempt)
    if (deps.attempts.invocationActive(attempt.key)) return
    if (attempt.phase === 'prepared') {
      const abandoned: DirectFillAttempt = { ...attempt, phase: 'abandoned' }
      if (await deps.attempts.change(attempt, abandoned)) await acknowledge(abandoned)
      return
    }
    const graph = attempt.graph!
    const expected = [attempt.deposit, ...attempt.funding]
    const originalFinalized = await directFillFinalized(deps.chain, graph, expected)
    const conflictFinalized =
      attempt.conflict !== undefined && (await directFillFinalized(deps.chain, attempt.conflict, attempt.funding))
    if (originalFinalized && conflictFinalized) throw new Error(`direct fill ${attempt.key} has contradictory finality`)
    if (originalFinalized) return record(attempt, 'settled', validateDirectFillGraph(graph, expected).txid)
    if (conflictFinalized)
      return record(attempt, 'cancelled', validateDirectFillGraph(attempt.conflict!, attempt.funding).txid)
    if (attempt.phase === 'cancelling') {
      unfinalizable.delete(attempt.key)
      await submitDirectFillConflict(graphDeps, attempt.conflict!, attempt.funding)
      return
    }
    if (await finalizePending(attempt, expected)) return
    if (now() - attempt.createdAt < (deps.conflictAfterSeconds ?? DIRECT_FILL_CONFLICT_AFTER_SECONDS)) return

    const { vtxos } = await deps.chain.getVtxos({ outpoints: attempt.funding })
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
    if (await deps.attempts.change(attempt, next)) {
      unfinalizable.delete(attempt.key)
      await submitDirectFillConflict(graphDeps, conflict, attempt.funding)
    }
  }

  return {
    sweep(): Promise<void> {
      if (running) return running
      running = (async () => {
        for (const attempt of await deps.attempts.list()) {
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
      return {
        unresolved: attempts.length,
        attempts: attempts.map((attempt) => ({
          id: attempt.key,
          phase: attempt.phase,
          ageSeconds: Math.max(0, now() - attempt.createdAt),
          heldInputs: attempt.funding.length,
          error: errors.get(attempt.key) ?? unfinalizable.get(attempt.key)?.reason ?? null,
        })),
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
