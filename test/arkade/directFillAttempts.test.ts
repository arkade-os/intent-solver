import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { base64, hex } from '@scure/base'
import {
  buildOffchainTx,
  CSVMultisigTapscript,
  MultisigTapscript,
  SingleKey,
  Transaction,
  VtxoScript,
} from '@arkade-os/sdk'
import type { SQLExecutor } from '@arkade-os/sdk/repositories/sqlite'
import { sqliteExecutor } from '@arkade-os/solver-arkade/arkade/wallet.js'
import {
  DirectFillAttempts,
  directFillWalletIdentity,
  type DirectFillAttempt,
} from '@arkade-os/solver-arkade/arkade/directFillAttempts.js'
import { createReservationLedger } from '@arkade-os/solver-arkade/arkade/reservations.js'
import {
  createDirectFillRecovery,
  directFillRecoveryFor,
  type DirectFillParentStore,
  type DirectFillRecoveryDeps,
} from '@arkade-os/solver-app/ops/directFillRecovery.js'
import type { DirectFillRevert } from '@arkade-os/solver-corridors/db/offerFills.js'
import { AssetRfqSwapStore } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { TickErrorTracker } from '@arkade-os/solver-app/ops/tickErrors.js'
import {
  DirectFillUnfinalizableError,
  type DirectFillChain,
  type DirectFillGraphDeps,
} from '@arkade-os/solver-arkade/arkade/directFillGraph.js'

const solver = SingleKey.fromHex('11'.repeat(32))
const server = SingleKey.fromHex('22'.repeat(32))
const emulator = SingleKey.fromHex('44'.repeat(32))
const [solverKey, serverKey] = await Promise.all([solver.xOnlyPublicKey(), server.xOnlyPublicKey()])
const tree = new VtxoScript([MultisigTapscript.encode({ pubkeys: [solverKey, serverKey] }).script])
const directedTree = new VtxoScript([
  MultisigTapscript.encode({ pubkeys: [solverKey, serverKey, await emulator.xOnlyPublicKey()] }).script,
])
const unroll = CSVMultisigTapscript.encode({ pubkeys: [serverKey], timelock: { type: 'blocks', value: 10n } })
const script = hex.encode(tree.pkScript)
const deposit = { txid: '01'.repeat(32), vout: 0 }
const funding = [{ txid: '02'.repeat(32), vout: 0, value: 5_000, script, assets: [] }]
const fundingPin = new Set([`${funding[0]!.txid}:0`])
const fundingCoins = funding.map((coin) => ({
  ...coin,
  forfeitTapLeafScript: tree.leaves[0]!,
  tapTree: tree.encode(),
}))
const input = {
  parent: { kind: 'offer' as const, id: 'row' },
  deposit,
  funding,
  offerPkScript: script,
  proceedsScript: script,
}
const encode = (tx: Transaction) => base64.encode(tx.toPSBT())
const decode = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt))
const fixture = buildOffchainTx(
  [deposit, ...funding].map((point) => ({
    ...point,
    value: 5_000,
    tapLeafScript: tree.leaves[0]!,
    tapTree: tree.encode(),
  })),
  [{ script: tree.pkScript, amount: 10_000n }],
  unroll,
)
// Signed, as the fill path journals what the SDK hands the emulator.
const graph = {
  arkTx: encode(await solver.sign(fixture.arkTx, [0, 1])),
  checkpoints: await Promise.all(fixture.checkpoints.map(async (tx) => encode(await solver.sign(tx, [0])))),
}

const directories: string[] = []
const executors: ReturnType<typeof sqliteExecutor>[] = []
const sqlite = (path = ':memory:') => {
  const db = sqliteExecutor(path)
  executors.push(db)
  return db
}
const fileDatabase = () => {
  const dir = mkdtempSync(join(tmpdir(), 'direct-fill-journal-'))
  directories.push(dir)
  const path = join(dir, 'wallet.sqlite')
  return { db: sqlite(path), path }
}
afterEach(() => {
  for (const db of executors.splice(0)) db.close()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true })
})

const submitting = async (store: DirectFillAttempts): Promise<DirectFillAttempt> => {
  const prepared = await store.prepare(input)
  const sent: DirectFillAttempt = { ...prepared, phase: 'submitting', graph }
  expect(await store.change(prepared, sent)).toBe(true)
  store.finishInvocation(sent.key)
  return sent
}

/** An absent parent row, not a missing store, which recovery refuses to acknowledge over. */
const latchless: DirectFillRecoveryDeps['parent'] = () => ({
  recoverDirectFill: vi.fn(),
  cancelDirectFill: vi.fn(),
  revertDirectFill: async (): Promise<DirectFillRevert> => 'unneeded',
})

const parentStore = (
  revert: DirectFillRevert = 'reverted',
  overrides: Partial<DirectFillParentStore> = {},
): DirectFillParentStore => ({
  recoverDirectFill: vi.fn(async () => true),
  cancelDirectFill: vi.fn(async () => true),
  revertDirectFill: vi.fn(async () => revert),
  ...overrides,
})

const arkStub = (over: Partial<DirectFillGraphDeps['ark']> = {}): DirectFillGraphDeps['ark'] => ({
  getPendingTxs: vi.fn(async () => []),
  submitTx: vi.fn(),
  finalizeTx: vi.fn(),
  ...over,
})

type RecoveryOpts = {
  parent?: DirectFillRecoveryDeps['parent']
  chain?: DirectFillChain
  ark?: DirectFillGraphDeps['ark']
  graph?: Partial<DirectFillGraphDeps>
  coins?: DirectFillRecoveryDeps['coins']
  now?: () => number
  onError?: DirectFillRecoveryDeps['onError']
  arkTimeoutMs?: number
  conflictAfterSeconds?: number
  backoff?: DirectFillRecoveryDeps['backoff']
}

const recoveryFor = (attempts: DirectFillAttempts, opts: RecoveryOpts = {}) =>
  createDirectFillRecovery({
    attempts,
    parent: opts.parent ?? latchless,
    chain: (opts.chain as DirectFillRecoveryDeps['chain']) ?? { getVtxos: vi.fn(), getVirtualTxs: vi.fn() },
    coins: opts.coins ?? (async () => []),
    serverUnrollScript: unroll,
    now: opts.now,
    onError: opts.onError,
    arkTimeoutMs: opts.arkTimeoutMs,
    conflictAfterSeconds: opts.conflictAfterSeconds,
    backoff: opts.backoff,
    graph: {
      ark: opts.ark ?? arkStub(),
      signer: solver,
      serverKey,
      solverKeys: [hex.encode(solverKey)],
      ...opts.graph,
    },
  })

const serverAccepted = async (arkTx: string, checkpoints: readonly string[]) => {
  const finalArk = await server.sign(decode(arkTx), [0, 1])
  return {
    arkTxid: finalArk.id,
    finalArkTx: encode(finalArk),
    signedCheckpointTxs: await Promise.all(
      checkpoints.map(async (psbt) => encode(await server.sign(decode(psbt), [0]))),
    ),
  }
}

// Journals a directed fill and returns what arkd <= v0.9.21 keeps of it: its own signature on rebuilt checkpoints.
const pendingDirected = async (store: DirectFillAttempts) => {
  const built = buildOffchainTx(
    [
      { ...deposit, value: 5_000, tapLeafScript: directedTree.leaves[0]!, tapTree: directedTree.encode() },
      { ...funding[0]!, tapLeafScript: tree.leaves[0]!, tapTree: tree.encode() },
    ],
    [{ script: tree.pkScript, amount: 10_000n }],
    unroll,
  )
  const arkTx = await solver.sign(built.arkTx, [0, 1])
  const checkpoints = await Promise.all(built.checkpoints.map(async (tx) => encode(await solver.sign(tx, [0]))))
  const prepared = await store.prepare({ ...input, offerPkScript: hex.encode(directedTree.pkScript) })
  await store.change(prepared, { ...prepared, phase: 'submitting', graph: { arkTx: encode(arkTx), checkpoints } })
  store.finishInvocation(prepared.key)
  return serverAccepted(encode(await emulator.sign(arkTx, [0])), built.checkpoints.map(encode))
}

const arkHolding = (pending: Awaited<ReturnType<typeof pendingDirected>>) => ({
  getPendingTxs: vi.fn(async () => [pending]),
  submitTx: vi.fn(async (raw: string, checkpoints: string[]) => {
    const tx = await server.sign(decode(raw), [0])
    return {
      arkTxid: tx.id,
      finalArkTx: encode(tx),
      signedCheckpointTxs: await Promise.all(
        checkpoints.map(async (psbt) => encode(await server.sign(decode(psbt), [0]))),
      ),
    }
  }),
  finalizeTx: vi.fn(async () => {}),
})

const provenChain = (): DirectFillChain => ({
  getVtxos: vi.fn(async ({ outpoints }: { outpoints: Array<{ txid: string; vout: number }> }) => ({
    vtxos: outpoints.map((point) => {
      const index = [deposit, ...funding].findIndex((coin) => coin.txid === point.txid && coin.vout === point.vout)
      return index >= 0
        ? { ...point, spentBy: fixture.checkpoints[index]!.id, arkTxId: fixture.arkTx.id }
        : { ...point, script, value: 10000 }
    }),
  })),
  getVirtualTxs: vi.fn(async () => ({ txs: [graph.arkTx, ...graph.checkpoints] })),
})

const unspentRecovery = (
  attempts: DirectFillAttempts,
  ark: ReturnType<typeof arkHolding>,
  now: () => number,
  onError: (key: string, error: unknown) => void,
  arkTimeoutMs?: number,
) =>
  recoveryFor(attempts, {
    ark: ark as never,
    chain: {
      getVtxos: async ({ outpoints }) => ({
        vtxos: outpoints.map((point) => ({ ...point, expiresAt: new Date(2_100 * 1000) })),
      }),
      getVirtualTxs: async () => ({ txs: [] }),
    },
    coins: async () => fundingCoins,
    now,
    onError,
    arkTimeoutMs,
  })

const loseReplyAfterGet = (db: SQLExecutor, match: (sql: string) => boolean, error: Error): SQLExecutor => {
  let armed = true
  return {
    ...db,
    get: async <T>(sql: string, params?: unknown[]): Promise<T | undefined> => {
      const result = await db.get<T>(sql, params)
      if (armed && match(sql)) {
        armed = false
        throw error
      }
      return result
    },
  }
}

const loseReplyAfterRun = (db: SQLExecutor, match: (sql: string) => boolean, error: Error): SQLExecutor => ({
  ...db,
  run: async (sql, params) => {
    await db.run(sql, params)
    if (match(sql)) throw error
  },
})

const suspendedRead = (db: SQLExecutor) => {
  let reached!: () => void
  let resume!: () => void
  const atRow = new Promise<void>((resolve) => (reached = resolve))
  const held = new Promise<void>((resolve) => (resume = resolve))
  let holdNext = false
  const faulty: SQLExecutor = {
    ...db,
    get: async <T>(sql: string, params?: unknown[]): Promise<T | undefined> => {
      const result = await db.get<T>(sql, params)
      if (holdNext && sql.startsWith('SELECT')) {
        holdNext = false
        reached()
        await held
      }
      return result
    },
  }
  return { faulty, hold: () => (holdNext = true), atRow, resume }
}

describe('durable direct-fill attempts', () => {
  it('releases only its pin after a committed acknowledgement becomes readable again', async () => {
    const db = sqlite()
    let failAck = false
    let readsToFail = 0
    const faulty: SQLExecutor = {
      ...db,
      get: async <T>(sql: string, params?: unknown[]): Promise<T | undefined> => {
        if (readsToFail > 0) {
          readsToFail--
          throw new Error('read unavailable')
        }
        const result = await db.get<T>(sql, params)
        if (failAck && sql.startsWith('UPDATE')) {
          failAck = false
          readsToFail = 1
          throw new Error('ack reply lost')
        }
        return result
      },
    }
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(faulty, pins, 'wallet', script)
    const sent = await submitting(store)
    const settled: DirectFillAttempt = { ...sent, phase: 'settled', outcomeTxid: fixture.arkTx.id }
    await store.change(sent, settled)
    failAck = true
    await expect(store.acknowledge(settled)).rejects.toThrow(
      'ack reply lost; its read-back also failed: read unavailable',
    )
    expect(pins.reserved().size).toBe(1)
    expect(await store.list()).toEqual([])
    expect(pins.reserved().size).toBe(0)
  })

  it('keeps a pin whose row claims acknowledgement in its column but not in its body', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const sent = await submitting(store)
    await db.run('UPDATE direct_fill_attempt SET acknowledged = 1 WHERE id = ?', [sent.key])
    expect(await store.list()).toEqual([])
    expect(pins.reserved()).toEqual(new Set([`${funding[0]!.txid}:0`]))
    expect(store.invalid().get(sent.key)).toMatch(/invalid direct fill journal row/)
  })

  it('restores exact selected holds from a reopened SQLite file and leaves unrelated inputs usable', async () => {
    const { db, path } = fileDatabase()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await submitting(store)
    const pins = createReservationLedger()
    await DirectFillAttempts.open(sqlite(path), pins, 'wallet', script)
    expect(pins.reserved()).toEqual(new Set([`${funding[0]!.txid}:0`]))
    expect(pins.reserved().has('unrelated:0')).toBe(false)
  })

  it('finds its rows again when the operator respells the same arkd endpoint', async () => {
    const { db, path } = fileDatabase()
    const identity = (url: string) => directFillWalletIdentity(url, solverKey)
    const store = await DirectFillAttempts.open(db, createReservationLedger(), identity('http://ARKD.test:80/'), script)
    await submitting(store)
    const pins = createReservationLedger()
    await DirectFillAttempts.open(sqlite(path), pins, identity('http://arkd.test'), script)
    expect(pins.reserved()).toEqual(new Set([`${funding[0]!.txid}:0`]))
    const other = await DirectFillAttempts.open(
      db,
      createReservationLedger(),
      identity('http://arkd.test/other'),
      script,
    )
    expect([...other.invalid().values()]).toEqual(['invalid direct fill journal row offer:row'])
    expect(identity('http://arkd.test')).toBe(identity('http://arkd.test'))
    expect(identity('http://arkd.test')).not.toContain(hex.encode(serverKey))
  })

  it('excludes an alternate parent and the same parent from reusing an unresolved deposit', async () => {
    const db = sqlite()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await submitting(store)
    await expect(store.prepare({ ...input, parent: { kind: 'rfq', id: 'other' } })).rejects.toThrow('UNIQUE')
    await expect(store.prepare(input)).rejects.toThrow('still holds an attempt')
    expect(await store.list()).toHaveLength(1)
  })

  it('lets a parent retry once its attempt provably sent nothing, pinning only the new funding', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const prepared = await store.prepare(input)
    store.finishInvocation(prepared.key)
    const abandoned: DirectFillAttempt = { ...prepared, phase: 'abandoned' }
    expect(await store.change(prepared, abandoned)).toBe(true)
    expect(await store.acknowledge(abandoned)).toBe(true)
    const other = [{ ...funding[0]!, txid: '03'.repeat(32) }]
    const retried = await store.prepare({ ...input, funding: other })
    expect(retried.phase).toBe('prepared')
    expect(pins.reserved()).toEqual(new Set([`${other[0]!.txid}:0`]))
    expect((await store.list()).map((attempt) => attempt.funding)).toEqual([other])
  })

  it('keeps the replacement pin a retry installed while a listing was reading the row it replaced', async () => {
    const db = sqlite()
    const { faulty, hold, atRow, resume } = suspendedRead(db)
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(faulty, pins, 'wallet', script)
    const prepared = await store.prepare(input)
    store.finishInvocation(prepared.key)
    const abandoned: DirectFillAttempt = { ...prepared, phase: 'abandoned' }
    const closer = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    expect(await closer.change(prepared, abandoned)).toBe(true)
    expect(await closer.acknowledge(abandoned)).toBe(true)
    hold()
    const listing = store.list()
    await atRow
    const other = [{ ...funding[0]!, txid: '03'.repeat(32) }]
    const retried = await store.prepare({ ...input, funding: other })
    resume()
    expect(await listing).toEqual([retried])
    expect(pins.reserved()).toEqual(new Set([`${other[0]!.txid}:0`]))
    const closed: DirectFillAttempt = { ...retried, phase: 'abandoned' }
    expect(await store.change(retried, closed)).toBe(true)
    expect(await store.acknowledge(closed)).toBe(true)
    expect(pins.reserved()).toEqual(new Set())
  })

  it('keeps the replacement pin a retry installed while an acknowledgement was reading the row it replaced', async () => {
    const db = sqlite()
    const { faulty, hold, atRow, resume } = suspendedRead(db)
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(faulty, pins, 'wallet', script)
    const prepared = await store.prepare(input)
    store.finishInvocation(prepared.key)
    const abandoned: DirectFillAttempt = { ...prepared, phase: 'abandoned' }
    expect(await store.change(prepared, abandoned)).toBe(true)
    hold()
    const acknowledged = store.acknowledge(abandoned)
    await atRow
    const other = [{ ...funding[0]!, txid: '03'.repeat(32) }]
    const retried = await store.prepare({ ...input, funding: other })
    resume()
    expect(await acknowledged).toBe(true)
    expect(retried.phase).toBe('prepared')
    expect(pins.reserved()).toEqual(new Set([`${other[0]!.txid}:0`]))
  })

  it('records a submission arkd refused as rejected, keeping its graph, and frees the parent to retry', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const sent = await submitting(store)
    const rejected: DirectFillAttempt = { ...sent, phase: 'rejected' }
    expect(await store.change(sent, rejected)).toBe(true)
    await expect(
      store.change(rejected, { ...rejected, phase: 'settled', outcomeTxid: fixture.arkTx.id }),
    ).rejects.toThrow('illegal direct fill transition rejected -> settled')
    expect(await store.acknowledge(rejected)).toBe(true)
    expect(pins.reserved().size).toBe(0)
    const reopened = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    expect((await reopened.read(sent.key))?.graph).toEqual(graph)
    expect((await store.prepare(input)).phase).toBe('prepared')
  })

  it('never reuses a parent whose attempt settled', async () => {
    const db = sqlite()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    const sent = await submitting(store)
    const settled: DirectFillAttempt = { ...sent, phase: 'settled', outcomeTxid: fixture.arkTx.id }
    await store.change(sent, settled)
    await store.acknowledge(settled)
    await expect(store.prepare(input)).rejects.toThrow('still holds an attempt')
    expect((await store.read(sent.key))?.phase).toBe('settled')
  })

  it('retains a critical CAS that committed before its acknowledgement was lost', async () => {
    const db = sqlite()
    const faulty = loseReplyAfterGet(db, (sql) => sql.startsWith('UPDATE'), new Error('database reply lost'))
    const store = await DirectFillAttempts.open(faulty, createReservationLedger(), 'wallet', script)
    const prepared = await store.prepare(input)
    await expect(store.change(prepared, { ...prepared, phase: 'submitting', graph })).rejects.toThrow('reply lost')
    const pins = createReservationLedger()
    const restarted = await DirectFillAttempts.open(db, pins, 'wallet', script)
    expect((await restarted.list())[0]?.phase).toBe('submitting')
    expect(pins.reserved().size).toBe(1)
  })

  it('leaves a prepared attempt to recovery, which keeps a counted sibling hold when it abandons it', async () => {
    const db = sqlite()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await store.prepare(input)
    const pins = createReservationLedger()
    const sibling = pins.reserve(funding)
    // Opening is what a one-shot CLI does beside the daemon that may be mid-fill.
    const restarted = await DirectFillAttempts.open(db, pins, 'wallet', script)
    expect((await restarted.list())[0]?.phase).toBe('prepared')
    await recoveryFor(restarted).sweep()
    expect(pins.reserved()).toEqual(fundingPin)
    sibling()
    expect(pins.reserved().size).toBe(0)
    expect(await restarted.list()).toEqual([])
    expect((await restarted.read(input.parent.kind + ':' + input.parent.id))?.phase).toBe('abandoned')
  })

  it('hands the parent back the attempt it left prepared, before closing the row', async () => {
    const db = sqlite()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await store.prepare(input)
    const pins = createReservationLedger()
    const restarted = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const parent = parentStore()
    await recoveryFor(restarted, { parent: () => parent }).sweep()
    expect(parent.revertDirectFill).toHaveBeenCalledWith({
      id: input.parent.id,
      depositTxid: deposit.txid,
      depositVout: deposit.vout,
      offerPkScript: script,
    })
    expect(await restarted.list()).toEqual([])
    expect(pins.reserved().size).toBe(0)
  })

  it('keeps the proof, the pins and the error when the parent has not taken its latch back', async () => {
    const db = sqlite()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await store.prepare(input)
    const pins = createReservationLedger()
    const restarted = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const parent = parentStore('blocked')
    const onError = vi.fn()
    const recovery = recoveryFor(restarted, { parent: () => parent, onError })
    await recovery.sweep()
    expect(pins.reserved()).toEqual(new Set([`${funding[0]!.txid}:0`]))
    const key = `${input.parent.kind}:${input.parent.id}`
    expect((await restarted.read(key))?.phase).toBe('abandoned')
    expect((await restarted.read(key))?.acknowledged).toBe(false)
    expect(onError).toHaveBeenCalledWith(key, new Error(`direct fill ${key} parent has not taken its latch back`))
    expect((await recovery.diagnostics()).attempts[0]?.error).toBe(
      `direct fill ${key} parent has not taken its latch back`,
    )
  })

  it('never hands back a latch a newer attempt holds, nor one its own invocation still owns', async () => {
    const db = sqlite()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    const sent = await submitting(store)
    const closed: DirectFillAttempt = { ...sent, phase: 'rejected' }
    expect(await store.change(sent, closed)).toBe(true)
    const parent = parentStore()
    const recovery = recoveryFor(store, { parent: () => parent })
    // The sweep acts on a list read taken before its awaits, so its row may already be replaced.
    await store.acknowledge(closed)
    const retried = await store.prepare(input)
    store.finishInvocation(retried.key)
    vi.spyOn(store, 'list').mockResolvedValue([closed])
    await recovery.sweep()
    expect(parent.revertDirectFill).not.toHaveBeenCalled()

    const abandoned: DirectFillAttempt = { ...retried, phase: 'abandoned' }
    expect(await store.change(retried, abandoned)).toBe(true)
    await store.acknowledge(abandoned)
    const live = await store.prepare(input)
    const liveSent: DirectFillAttempt = { ...live, phase: 'submitting', graph }
    expect(await store.change(live, liveSent)).toBe(true)
    const liveClosed: DirectFillAttempt = { ...liveSent, phase: 'rejected' }
    expect(await store.change(liveSent, liveClosed)).toBe(true)
    vi.mocked(store.list).mockResolvedValue([liveClosed])
    await recovery.sweep()
    expect(parent.revertDirectFill).not.toHaveBeenCalled()
    expect((await store.read(liveClosed.key))?.acknowledged).toBe(false)
    vi.mocked(store.list).mockRestore()
  })

  it.each(['wallet identity', 'graph', 'outcome', 'deposit script', 'proceeds script'])(
    'fails closed on corrupted %s before admitting work',
    async (field) => {
      const db = sqlite()
      const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
      const sent = await submitting(store)
      const corrupt: Record<string, unknown> = {
        graph: { ...sent, graph: { ...graph, checkpoints: [] } },
        'proceeds script': { ...sent, proceedsScript: '5120' + 'ff'.repeat(32) },
        'deposit script': { ...sent, offerPkScript: '5120' + 'ff'.repeat(32) },
        outcome: { ...sent, phase: 'settled', outcomeTxid: 'ff'.repeat(32) },
      }
      if (corrupt[field]) await db.run('UPDATE direct_fill_attempt SET body = ?', [JSON.stringify(corrupt[field])])
      const pins = createReservationLedger()
      const reopened = await DirectFillAttempts.open(
        db,
        pins,
        field === 'wallet identity' ? 'different' : 'wallet',
        script,
      )
      expect(await reopened.list()).toEqual([])
      expect([...reopened.invalid().keys()]).toEqual(['offer:row'])
      expect(pins.reserved().size).toBe(1)
      await expect(reopened.read('offer:row')).rejects.toThrow()
    },
  )

  it('admits a proceeds script the wallet took while open, across a reopen, and no script it never held', async () => {
    const db = sqlite()
    const rotated = '5120' + 'ee'.repeat(32)
    const held = [script]
    const walletScripts = vi.fn(async () => held)
    const store = await DirectFillAttempts.open(
      db,
      createReservationLedger(),
      'wallet',
      script,
      undefined,
      walletScripts,
    )
    await expect(store.prepare({ ...input, proceedsScript: rotated })).rejects.toThrow(
      'invalid direct fill journal row',
    )
    held.push(rotated)
    const prepared = await store.prepare({ ...input, proceedsScript: rotated })
    store.finishInvocation(prepared.key)
    const reopened = await DirectFillAttempts.open(
      db,
      createReservationLedger(),
      'wallet',
      '5120' + 'dd'.repeat(32),
      undefined,
      walletScripts,
    )
    expect(await reopened.list()).toEqual([prepared])
    expect(reopened.invalid().size).toBe(0)
  })

  it('names an unreadable wallet in the refusal it causes, and admits the row once a read succeeds', async () => {
    const db = sqlite()
    const rotated = '5120' + 'ee'.repeat(32)
    const store = await DirectFillAttempts.open(
      db,
      createReservationLedger(),
      'wallet',
      script,
      undefined,
      async () => [rotated],
    )
    const prepared = await store.prepare({ ...input, proceedsScript: rotated })
    store.finishInvocation(prepared.key)
    const walletScripts = vi
      .fn<() => Promise<readonly string[]>>()
      .mockRejectedValueOnce(new Error('wallet offline'))
      .mockResolvedValue([rotated])
    const reopened = await DirectFillAttempts.open(
      db,
      createReservationLedger(),
      'wallet',
      script,
      undefined,
      walletScripts,
    )
    expect(reopened.invalid().get(prepared.key)).toBe(
      `invalid direct fill journal row ${prepared.key}: wallet scripts unreadable: wallet offline`,
    )
    expect(await reopened.list()).toEqual([prepared])
    expect(reopened.invalid().size).toBe(0)
  })

  it('drops a refusal once its row is read, closed and acknowledged before the next listing', async () => {
    const db = sqlite()
    const rotated = '5120' + 'ee'.repeat(32)
    const store = await DirectFillAttempts.open(
      db,
      createReservationLedger(),
      'wallet',
      script,
      undefined,
      async () => [rotated],
    )
    const prepared = await store.prepare({ ...input, proceedsScript: rotated })
    store.finishInvocation(prepared.key)
    const pins = createReservationLedger()
    const walletScripts = vi
      .fn<() => Promise<readonly string[]>>()
      .mockRejectedValueOnce(new Error('wallet offline'))
      .mockResolvedValue([rotated])
    const reopened = await DirectFillAttempts.open(db, pins, 'wallet', script, undefined, walletScripts)
    expect(reopened.invalid().size).toBe(1)
    const abandoned: DirectFillAttempt = { ...(await reopened.read(prepared.key))!, phase: 'abandoned' }
    expect(await reopened.change(prepared, abandoned)).toBe(true)
    expect(await reopened.acknowledge(abandoned)).toBe(true)
    expect(pins.reserved().size).toBe(0)
    expect(reopened.invalid().size).toBe(0)
    expect(await reopened.list()).toEqual([])
    expect(reopened.invalid().size).toBe(0)
  })

  it('refuses to open over a row that cannot even name the inputs it holds', async () => {
    const db = sqlite()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await submitting(store)
    await db.run('UPDATE direct_fill_attempt SET body = ?', ['{"funding":[]}'])
    await expect(DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)).rejects.toThrow(
      'damaged beyond naming the inputs it holds',
    )
  })

  it.each([
    ['reports it', () => {}],
    [
      'keeps sweeping when reporting it throws',
      () => {
        throw new Error('reporter down')
      },
    ],
  ])('sweeps the healthy attempts beside a row the validation refuses, and %s', async (_, report) => {
    const db = sqlite()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await store.prepare(input)
    await db.run('UPDATE direct_fill_attempt SET wallet_identity = ?', ['stale'])
    const second = { ...input, parent: { kind: 'rfq' as const, id: 'healthy' } }
    const pins = createReservationLedger()
    const reopened = await DirectFillAttempts.open(db, pins, 'wallet', script)
    await reopened.prepare({ ...second, deposit: { ...deposit, vout: 7 } })
    reopened.finishInvocation('rfq:healthy')
    const onError = vi.fn(report)
    await recoveryFor(reopened, { onError }).sweep()
    expect((await reopened.read('rfq:healthy'))?.phase).toBe('abandoned')
    expect(onError).toHaveBeenCalledWith('offer:row', new Error(`invalid direct fill journal row offer:row`))
    expect((await recoveryFor(reopened, { onError }).diagnostics()).invalid).toEqual([
      { id: 'offer:row', error: 'invalid direct fill journal row offer:row' },
    ])
    expect(pins.reserved().size).toBe(1)
  })

  it('does not acknowledge or release an unresolved attempt', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const sent = await submitting(store)
    await expect(store.acknowledge(sent)).rejects.toThrow('before resolution')
    expect(pins.reserved().size).toBe(1)
  })

  it.each(['before', 'pending', 'conflict', 'finalize'] as const)(
    'checks an RFQ park at each recovery write (%s)',
    async (when) => {
      const parent = await AssetRfqSwapStore.open(':memory:')
      onTestFinished(() => parent.close())
      await parent.insertQuote({
        id: 'row',
        rfqId: 'row',
        pair: 'arkade:BTC->arkade:BTC',
        fromAssetId: null,
        fromAmount: 5_000n,
        toAssetId: null,
        toAmount: 5_000n,
        makerPkScript: script,
        makerPublicKey: hex.encode(serverKey),
        offerPkScript: script,
        offerAddress: 'ark1offer',
        solverPubkey: hex.encode(solverKey),
        validUntil: 1_500,
      })
      await parent.transition('row', 'quoted', 'funded', { deposit_txid: deposit.txid, deposit_vout: deposit.vout })
      await parent.transition('row', 'funded', 'filling', { fill_phase: 'submitting' })
      const sign = vi.fn(solver.sign.bind(solver))
      const park = async () => {
        expect(await parent.failByOperator('row', 'filling', 'halt market')).toBe(true)
        sign.mockClear()
      }
      const db = sqlite()
      const pins = createReservationLedger()
      const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
      const prepared = await store.prepare({ ...input, parent: { kind: 'rfq', id: 'row' } })
      await store.change(prepared, { ...prepared, phase: 'submitting', graph })
      store.finishInvocation(prepared.key)
      const pending = await serverAccepted(graph.arkTx, graph.checkpoints)
      const ark = arkHolding(pending)
      ark.getPendingTxs.mockImplementation(async () => {
        if (when === 'pending') await park()
        return when === 'pending' || when === 'before' ? [pending] : []
      })
      if (when === 'before') await park()
      if (when === 'finalize') {
        const submit = ark.submitTx.getMockImplementation()!
        ark.submitTx.mockImplementation(async (raw, checkpoints) => {
          await park()
          return submit(raw, checkpoints)
        })
      }
      const onError = vi.fn()
      const opts = {
        graph: { signer: { sign } },
        parent: () => parent,
        ark,
        onError,
        now: () => 2_000,
        chain: { getVtxos: async ({ outpoints }) => ({ vtxos: outpoints }), getVirtualTxs: async () => ({ txs: [] }) },
        coins: async () => {
          if (when === 'conflict') await park()
          return fundingCoins
        },
      } satisfies RecoveryOpts
      await recoveryFor(store, opts).sweep()
      expect(sign).not.toHaveBeenCalled()
      expect((await store.read(prepared.key))?.phase).toBe(when === 'finalize' ? 'cancelling' : 'submitting')
      const restored = createReservationLedger()
      const restarted = await DirectFillAttempts.open(db, restored, 'wallet', script)
      await recoveryFor(restarted, opts).sweep()
      expect(sign).not.toHaveBeenCalled()
      expect(ark.submitTx).toHaveBeenCalledTimes(when === 'finalize' ? 1 : 0)
      expect(ark.finalizeTx).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      expect(restored.reserved()).toEqual(fundingPin)
      expect(await parent.get('row')).toMatchObject({ state: 'stuck', fillTxid: null })
      await recoveryFor(restarted, { ...opts, chain: provenChain() }).sweep()
      expect(await parent.get('row')).toMatchObject({ state: 'filled', fillTxid: fixture.arkTx.id })
      expect(restored.reserved().size).toBe(0)
      expect(await restarted.list()).toEqual([])
      expect(sign).not.toHaveBeenCalled()
    },
  )

  it('leaves an active submitting invocation alone, then recovers its exact finalized graph after it finishes', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const prepared = await store.prepare(input)
    const sent: DirectFillAttempt = { ...prepared, phase: 'submitting', graph }
    await store.change(prepared, sent)
    const chain = provenChain()
    const ark = arkStub()
    const parent = parentStore()
    const coins = vi.fn(async () => [])
    const recovery = recoveryFor(store, { chain, ark, parent: () => parent, coins, conflictAfterSeconds: 0 })
    await recovery.sweep()
    expect(pins.reserved()).toEqual(fundingPin)
    for (const call of [...Object.values(chain), ...Object.values(ark), ...Object.values(parent), coins]) {
      expect(call).not.toHaveBeenCalled()
    }
    expect((await store.read(sent.key))?.phase).toBe('submitting')
    store.finishInvocation(sent.key)
    await recovery.sweep()
    expect(chain.getVirtualTxs).toHaveBeenCalledOnce()
    expect(parent.recoverDirectFill).toHaveBeenCalledWith(
      { id: 'row', depositTxid: deposit.txid, depositVout: 0, offerPkScript: script },
      fixture.arkTx.id,
    )
    expect(await store.list()).toEqual([])
    expect(pins.reserved().size).toBe(0)
    for (const call of Object.values(ark)) expect(call).not.toHaveBeenCalled()
  })

  it('keeps rejected-fill inputs pinned across restart until its exact conflict is positively finalized', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1000)
    await submitting(store)
    let finalized = false
    let conflictId = ''
    let finalArk = ''
    let finalCheckpoints: string[] = []
    const ark = arkStub({
      getPendingTxs: vi.fn(async () => []),
      submitTx: vi.fn(async (raw: string, checkpoints: string[]) => {
        const tx = await server.sign(decode(raw), [0])
        conflictId = tx.id
        finalArk = encode(tx)
        return {
          arkTxid: tx.id,
          finalArkTx: finalArk,
          signedCheckpointTxs: await Promise.all(
            checkpoints.map(async (psbt) => encode(await server.sign(decode(psbt), [0]))),
          ),
        }
      }),
      finalizeTx: vi.fn(async (_txid: string, checkpoints: string[]) => {
        finalCheckpoints = checkpoints
      }),
    })
    const chain: DirectFillChain = {
      getVtxos: async ({ outpoints }) => ({
        vtxos: outpoints.flatMap((point) => {
          if (!finalized) return [point]
          if (point.txid === deposit.txid) return [point]
          if (point.txid === funding[0]!.txid)
            return [{ ...point, spentBy: decode(finalCheckpoints[0]!).id, arkTxId: conflictId }]
          if (point.txid === conflictId && point.vout === 0) return [{ ...point, script, value: 5000 }]
          return []
        }),
      }),
      getVirtualTxs: async () => ({ txs: finalized ? [finalArk, ...finalCheckpoints] : [] }),
    }
    const parent = parentStore()
    const opts = { chain, parent: () => parent, ark, coins: async () => fundingCoins, now: () => 2000 }
    await recoveryFor(store, opts).sweep()
    expect(ark.submitTx).toHaveBeenCalledOnce()
    expect(ark.finalizeTx).toHaveBeenCalledOnce()
    expect(parent.cancelDirectFill).not.toHaveBeenCalled()
    expect((await store.list())[0]?.phase).toBe('cancelling')
    expect(conflictId).not.toBe(fixture.arkTx.id)
    const restartedPins = createReservationLedger()
    const restarted = await DirectFillAttempts.open(db, restartedPins, 'wallet', script)
    expect(restartedPins.reserved().size).toBe(1)
    finalized = true
    await recoveryFor(restarted, opts).sweep()
    expect(parent.cancelDirectFill).toHaveBeenCalledWith(
      { id: 'row', depositTxid: deposit.txid, depositVout: 0, offerPkScript: script },
      conflictId,
    )
    expect(parent.recoverDirectFill).not.toHaveBeenCalled()
    expect(restartedPins.reserved().size).toBe(0)
    expect(ark.submitTx).toHaveBeenCalledOnce()
  })

  it('recovers an INSERT committed before its reply was lost without waiting for restart', async () => {
    const db = sqlite()
    const faulty = loseReplyAfterRun(
      db,
      (sql) => sql.startsWith('INSERT INTO direct_fill_attempt'),
      new Error('insert reply lost'),
    )
    const pins = createReservationLedger()
    const sibling = pins.reserve(funding)
    const store = await DirectFillAttempts.open(faulty, pins, 'wallet', script)
    await expect(store.prepare(input)).rejects.toThrow('insert reply lost')
    sibling()
    expect(pins.reserved().size).toBe(1)
    await recoveryFor(store).sweep()
    expect(await store.list()).toEqual([])
    expect(pins.reserved().size).toBe(0)
    expect((await store.read('offer:row'))?.phase).toBe('abandoned')
  })

  it('backs a failing attempt off between sweeps instead of asking arkd on every pass', async () => {
    const db = sqlite()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await submitting(store)
    let clock = 0
    const tracker = new TickErrorTracker(() => clock)
    const missing = new Error('Missing signatures from: 44444444...')
    const ark = arkStub({ getPendingTxs: vi.fn().mockRejectedValue(missing) })
    const recovery = recoveryFor(store, {
      ark,
      chain: { getVtxos: async ({ outpoints }) => ({ vtxos: outpoints }), getVirtualTxs: vi.fn() },
      onError: (key, error) => tracker.record(key, error),
      backoff: tracker,
    })
    await recovery.sweep()
    await recovery.sweep()
    expect(ark.getPendingTxs).toHaveBeenCalledOnce()
    clock += 60_000
    await recovery.sweep()
    expect(ark.getPendingTxs).toHaveBeenCalledTimes(2)
    expect((await store.list())[0]?.phase).toBe('submitting')
  })

  it('runs a full sweep asked for during a local-only pass rather than handing back that pass', async () => {
    const db = sqlite()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await submitting(store)
    let fail!: (error: Error) => void
    const ark = arkStub({
      getPendingTxs: vi.fn(() => new Promise<never>((_, reject) => (fail = reject))),
    })
    const recovery = recoveryFor(store, {
      ark,
      chain: { getVtxos: async ({ outpoints }) => ({ vtxos: outpoints }), getVirtualTxs: vi.fn() },
      onError: () => {},
    })
    const local = recovery.sweep({ localOnly: true })
    const settled: number[] = []
    const full = [recovery.sweep(), recovery.sweep()].map((sweep, caller) => sweep.then(() => settled.push(caller)))
    await local
    await vi.waitFor(() => expect(ark.getPendingTxs).toHaveBeenCalledOnce())
    expect(settled).toEqual([])
    fail(new Error('arkd down'))
    await Promise.all(full)
    expect(settled.sort()).toEqual([0, 1])
    expect(ark.getPendingTxs).toHaveBeenCalledOnce()
  })

  it('pins a committed row it could not read back as soon as the journal reads it again', async () => {
    const db = sqlite()
    let failReads = 0
    const faulty: SQLExecutor = {
      ...db,
      run: async (sql, params) => {
        await db.run(sql, params)
        if (!sql.startsWith('INSERT INTO direct_fill_attempt')) return
        failReads = 1
        throw new Error('insert reply lost')
      },
      get: async <T>(sql: string, params?: unknown[]): Promise<T | undefined> => {
        if (failReads > 0) {
          failReads--
          throw new Error('read unavailable')
        }
        return db.get<T>(sql, params)
      },
    }
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(faulty, pins, 'wallet', script)
    await expect(store.prepare(input)).rejects.toThrow('insert reply lost; its read-back also failed: read unavailable')
    expect(pins.reserved().size).toBe(0)
    expect((await store.list()).map((attempt) => attempt.phase)).toEqual(['prepared'])
    expect(pins.reserved()).toEqual(new Set([`${funding[0]!.txid}:0`]))
  })

  it('builds no conflict for an accepted fill whose inputs the indexer already shows spent', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    const sent = (await store.list())[0]!
    // What arkd's accepted projection writes before finalization: input markers, no indexed outputs.
    const marked = [sent.deposit, ...sent.funding].map((point, index) => ({
      ...point,
      spentBy: decode(sent.graph!.checkpoints[index]!).id,
      arkTxId: decode(sent.graph!.arkTx).id,
    }))
    const onError = vi.fn()
    const recovery = recoveryFor(store, {
      ark,
      chain: {
        getVtxos: async ({ outpoints }) => ({
          vtxos: outpoints.flatMap((point) =>
            marked.filter((coin) => coin.txid === point.txid && coin.vout === point.vout),
          ),
        }),
        getVirtualTxs: async () => ({ txs: [] }),
      },
      coins: async () => fundingCoins,
      now: () => 2_000,
      onError,
    })
    await recovery.sweep()
    expect(pins.reserved()).toEqual(fundingPin)
    expect(ark.submitTx).not.toHaveBeenCalled()
    expect((await store.list())[0]?.phase).toBe('submitting')
  })

  const unspendable: { isSpent?: boolean; isSwept?: boolean; expiresAt?: Date }[] = [
    { isSpent: true },
    { isSwept: true },
    { expiresAt: new Date(1_900 * 1000) },
  ]
  for (const fact of unspendable) {
    it(`builds no conflict for funding the indexer reports ${Object.keys(fact)[0]}, then proves the original`, async () => {
      const db = sqlite()
      const pins = createReservationLedger()
      const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
      await submitting(store)
      let finalized = false
      const chain: DirectFillChain = {
        getVtxos: async ({ outpoints }) => ({
          vtxos: outpoints.map((point) => {
            const index = [deposit, ...funding].findIndex(
              (coin) => coin.txid === point.txid && coin.vout === point.vout,
            )
            if (index < 0) return { ...point, script, value: 10_000 }
            if (finalized) return { ...point, spentBy: fixture.checkpoints[index]!.id, arkTxId: fixture.arkTx.id }
            return index === 0 ? point : { ...point, ...fact }
          }),
        }),
        getVirtualTxs: async () => ({ txs: finalized ? [graph.arkTx, ...graph.checkpoints] : [] }),
      }
      const ark = arkStub()
      const parent = parentStore()
      const recovery = recoveryFor(store, {
        chain,
        ark,
        parent: () => parent,
        coins: async () => fundingCoins,
        now: () => 2_000,
      })
      await recovery.sweep()
      expect(pins.reserved()).toEqual(fundingPin)
      expect(ark.submitTx).not.toHaveBeenCalled()
      expect((await store.list())[0]?.phase).toBe('submitting')
      finalized = true
      await recovery.sweep()
      expect(parent.recoverDirectFill).toHaveBeenCalledWith(
        { id: 'row', depositTxid: deposit.txid, depositVout: 0, offerPkScript: script },
        fixture.arkTx.id,
      )
      expect(await store.list()).toEqual([])
      expect(pins.reserved().size).toBe(0)
    })
  }

  it('starts no second finalization while the first POST is still outstanding', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const sent = await submitting(store)
    const ark = arkStub({
      getPendingTxs: vi.fn(async () => [await serverAccepted(graph.arkTx, graph.checkpoints)]),
      finalizeTx: vi.fn(() => new Promise<void>(() => {})),
    })
    const onError = vi.fn()
    const recovery = unspentRecovery(store, ark as never, () => 1_100, onError, 20)
    await recovery.sweep()
    expect(ark.finalizeTx).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenLastCalledWith('offer:row', new Error('arkd finalizeTx did not answer within 20ms'))
    await recovery.sweep()
    expect(pins.reserved()).toEqual(fundingPin)
    expect(ark.finalizeTx).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenLastCalledWith('offer:row', new Error('arkd finalizeTx is still outstanding'))
    expect((await store.list())[0]).toEqual(sent)
  })

  it('falls back to its conflict when a pending fill the emulator alone can finalize outlives the bound, its inputs still unspent', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    const onError = vi.fn()
    let clock = 1_100
    const recovery = unspentRecovery(store, ark, () => clock, onError)
    await recovery.sweep()
    await recovery.sweep()
    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0]![1]).toBeInstanceOf(DirectFillUnfinalizableError)
    expect(ark.getPendingTxs).toHaveBeenCalledOnce()
    expect(ark.submitTx).not.toHaveBeenCalled()
    expect((await recovery.diagnostics()).attempts[0]?.error).toMatch(/Missing signatures/)
    clock = 2_000
    await recovery.sweep()
    expect(pins.reserved()).toEqual(fundingPin)
    expect(ark.submitTx).toHaveBeenCalledOnce()
    expect((await store.list())[0]?.phase).toBe('cancelling')
    expect(onError).toHaveBeenCalledOnce()
    // A `cancelling` pass still probes the original, which is still pending.
    expect((await recovery.diagnostics()).attempts[0]?.error).toMatch(/Missing signatures/)
  })

  it('gives each indexer page its own deadline and never settles a partial proof', async () => {
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(sqlite(), pins, 'wallet', script)
    await submitting(store)
    const parent = parentStore()
    const onError = vi.fn()
    let stall = true
    const indexerProvider = {
      async getVtxos({ outpoints, pageIndex }: { outpoints: (typeof deposit)[]; pageIndex: number }) {
        if (outpoints.length === 1) return { vtxos: [{ ...outpoints[0], script, value: 10_000 }] }
        const last = pageIndex === 2
        await new Promise((resolve) => setTimeout(resolve, last && stall ? 31_000 : 16_000))
        return {
          vtxos: [{ ...outpoints[last ? 1 : 0], arkTxId: fixture.arkTx.id }],
          page: { current: last ? 2 : 1, total: 2, next: 2 },
        }
      },
      async getVirtualTxs(_ids: string[], { pageIndex }: { pageIndex: number }) {
        await new Promise((resolve) => setTimeout(resolve, 16_000))
        const last = pageIndex === 2
        return { txs: last ? graph.checkpoints : [graph.arkTx], page: { current: last ? 2 : 1, total: 2, next: 2 } }
      },
    }
    const wallet = { arkProvider: arkStub(), indexerProvider, arkServerPublicKey: serverKey }
    const recovery = await directFillRecoveryFor(
      { directFills: store, identity: solver, wallet } as never,
      () => parent,
      onError,
    )
    vi.useFakeTimers()
    try {
      const first = recovery.sweep()
      await vi.advanceTimersByTimeAsync(48_000)
      await first
      expect(onError).toHaveBeenCalledWith('offer:row', new Error('the indexer getVtxos did not answer within 30000ms'))
      expect(parent.recoverDirectFill).not.toHaveBeenCalled()
      expect(pins.reserved()).toEqual(fundingPin)
      stall = false
      const retry = recovery.sweep()
      await vi.advanceTimersByTimeAsync(64_000)
      await retry
      expect(onError).toHaveBeenCalledOnce()
      expect(parent.recoverDirectFill).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'row' }),
        fixture.arkTx.id,
      )
      expect(pins.reserved().size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  const unspentIndexer = {
    getVtxos: async ({ outpoints }: { outpoints: { txid: string; vout: number }[] }) => ({
      vtxos: outpoints.map((point) => ({ ...point, expiresAt: new Date(Date.now() + 3_600_000) })),
    }),
    getVirtualTxs: async () => ({ txs: [] }),
  }

  it('keeps the pin without building a cancellation from an unresolved withdrawal', async () => {
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(sqlite(), pins, 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    const wallet = {
      arkProvider: ark,
      indexerProvider: unspentIndexer,
      getSpendableVtxos: async () => fundingCoins,
      arkServerPublicKey: serverKey,
      serverUnrollScript: unroll,
    }
    const onError = vi.fn()
    const recovery = await directFillRecoveryFor(
      { directFills: store, identity: solver, wallet, pendingWithdrawalInputs: async () => fundingPin } as never,
      () => null,
      onError,
    )
    await recovery.sweep()
    expect(ark.submitTx).not.toHaveBeenCalled()
    expect(pins.reserved()).toEqual(fundingPin)
    expect(onError).toHaveBeenCalledWith(
      'offer:row',
      expect.objectContaining({ message: expect.stringMatching(/pinned input unavailable/) }),
    )
  })

  it('checks and cancels a fill under the signer arkd rotated to after recovery was built', async () => {
    const db = sqlite()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    const retired = await SingleKey.fromHex('33'.repeat(32)).xOnlyPublicKey()
    const retiredUnroll = CSVMultisigTapscript.encode({ pubkeys: [retired], timelock: { type: 'blocks', value: 10n } })
    let operator = { key: retired, unroll: retiredUnroll }
    const wallet = {
      arkProvider: ark,
      indexerProvider: unspentIndexer,
      getSpendableVtxos: async () => fundingCoins,
      get arkServerPublicKey() {
        return operator.key
      },
      get serverUnrollScript() {
        return operator.unroll
      },
    }
    const onError = vi.fn()
    const recovery = await directFillRecoveryFor(
      { directFills: store, identity: solver, wallet } as never,
      () => null,
      onError,
    )
    operator = { key: serverKey, unroll }
    await recovery.sweep()
    expect(onError).not.toHaveBeenCalledWith('offer:row', new Error('direct fill leaf does not name its server'))
    expect(ark.submitTx).toHaveBeenCalledOnce()
    const [cancelling] = await store.list()
    expect(cancelling?.phase).toBe('cancelling')
    const live = buildOffchainTx(
      fundingCoins.map((coin) => ({ ...coin, tapLeafScript: coin.forfeitTapLeafScript })),
      [{ script: tree.pkScript, amount: 5_000n }],
      unroll,
    )
    expect(cancelling?.conflict?.checkpoints).toEqual(live.checkpoints.map(encode))
  })

  it('starts no second conflict submission while the first POST is still outstanding', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    const answer = ark.submitTx.getMockImplementation()!
    let reply!: () => void
    ark.submitTx.mockImplementation(
      (raw, checkpoints) =>
        new Promise((resolve, reject) => {
          reply = () => void answer(raw, checkpoints).then(resolve, reject)
        }),
    )
    const onError = vi.fn()
    const recovery = unspentRecovery(store, ark, () => 2_000, onError, 20)
    await recovery.sweep()
    expect(ark.submitTx).toHaveBeenCalledOnce()
    const sent = (await store.list())[0]!
    expect(sent.phase).toBe('cancelling')
    await recovery.sweep()
    expect(pins.reserved()).toEqual(fundingPin)
    expect(ark.submitTx).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenLastCalledWith('offer:row', new Error('arkd submitTx is still outstanding'))
    expect((await store.list())[0]).toEqual(sent)
    reply()
    await new Promise((settled) => setTimeout(settled, 0))
    await recovery.sweep()
    expect(ark.submitTx).toHaveBeenCalledTimes(2)
  })

  it('finalizes an original that reached arkd after its conflict was recorded, instead of resubmitting the conflict', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
    await submitting(store)
    let pending: Awaited<ReturnType<typeof pendingDirected>>[] = []
    const ark = arkStub({
      getPendingTxs: vi.fn(async () => pending),
      submitTx: vi.fn(async () => {
        throw new Error('VTXO_ALREADY_SPENT')
      }),
    })
    const onError = vi.fn()
    const recovery = unspentRecovery(store, ark as never, () => 2_000, onError)
    await recovery.sweep()
    expect(ark.submitTx).toHaveBeenCalledOnce()
    expect((await store.list())[0]?.phase).toBe('cancelling')
    pending = [await serverAccepted(graph.arkTx, graph.checkpoints)]
    await recovery.sweep()
    expect(ark.finalizeTx).toHaveBeenCalledOnce()
    expect(ark.finalizeTx).toHaveBeenCalledWith(fixture.arkTx.id, expect.any(Array))
    expect(ark.submitTx).toHaveBeenCalledOnce()
    expect(pins.reserved()).toEqual(fundingPin)
  })

  it('drops a cached signing error once its attempt is no longer unresolved', async () => {
    const db = sqlite()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    const recovery = unspentRecovery(store, ark, () => 1_100, vi.fn())
    await recovery.sweep()
    expect((await recovery.diagnostics()).attempts[0]?.error).toMatch(/Missing signatures/)
    const sent = (await store.list())[0]!
    const rejected = { ...sent, phase: 'rejected' as const }
    expect(await store.change(sent, rejected)).toBe(true)
    expect(await store.acknowledge(rejected)).toBe(true)
    await recovery.sweep()
    const retried = await store.prepare(input)
    store.finishInvocation(retried.key)
    expect((await recovery.diagnostics()).attempts[0]).toMatchObject({ id: 'offer:row', error: null })
  })

  it('keeps a failed pending lookup fatal, even past the conflict bound', async () => {
    const db = sqlite()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    ark.getPendingTxs.mockRejectedValue(new Error('arkd unavailable'))
    const onError = vi.fn()
    await unspentRecovery(store, ark, () => 2_000, onError).sweep()
    expect(onError).toHaveBeenCalledWith('offer:row', new Error('arkd unavailable'))
    expect(ark.submitTx).not.toHaveBeenCalled()
    expect((await store.list())[0]?.phase).toBe('submitting')
  })

  it('gives up a pending lookup arkd never answers, so the next sweep still runs', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    ark.getPendingTxs.mockImplementation(() => new Promise<never>(() => {}))
    const onError = vi.fn()
    const recovery = recoveryFor(store, {
      ark,
      chain: { getVtxos: async ({ outpoints }) => ({ vtxos: outpoints }), getVirtualTxs: async () => ({ txs: [] }) },
      now: () => 1_100,
      onError,
      arkTimeoutMs: 20,
    })
    await recovery.sweep()
    expect(pins.reserved()).toEqual(fundingPin)
    expect(onError).toHaveBeenCalledWith('offer:row', new Error('arkd getPendingTxs did not answer within 20ms'))
    expect((await store.list())[0]?.phase).toBe('submitting')
    await recovery.sweep()
    expect(ark.getPendingTxs).toHaveBeenCalledTimes(2)
  })

  it('gives up an indexer read that never answers, so the sweep reaches the next row', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    await submitting(store)
    store.finishInvocation('offer:row')
    // Sorts after `offer:row`, so only a sweep that carries on past the timeout reaches it.
    const later = await store.prepare({
      ...input,
      parent: { kind: 'rfq' as const, id: 'later' },
      deposit: { ...deposit, vout: 7 },
      funding: [{ ...funding[0]!, txid: '03'.repeat(32) }],
    })
    store.finishInvocation(later.key)
    expect(pins.reserved().size).toBe(2)
    const onError = vi.fn()
    const recovery = recoveryFor(store, {
      chain: { getVtxos: () => new Promise<never>(() => {}), getVirtualTxs: async () => ({ txs: [] }) },
      onError,
      arkTimeoutMs: 20,
    })
    await recovery.sweep()
    expect(pins.reserved()).toEqual(fundingPin)
    expect(onError).toHaveBeenCalledWith('offer:row', new Error('the indexer getVtxos did not answer within 20ms'))
    expect(await store.read(later.key)).toMatchObject({ phase: 'abandoned', acknowledged: true })
    expect((await store.list()).map((attempt) => attempt.key)).toEqual(['offer:row'])
    expect((await store.list())[0]?.phase).toBe('submitting')
  })

  it('gives up a wallet coin read that never answers, leaving the attempt pinned', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    const onError = vi.fn()
    const recovery = recoveryFor(store, {
      ark,
      chain: { getVtxos: async ({ outpoints }) => ({ vtxos: outpoints }), getVirtualTxs: async () => ({ txs: [] }) },
      coins: () => new Promise<never>(() => {}),
      now: () => 2_000,
      onError,
      arkTimeoutMs: 20,
    })
    await recovery.sweep()
    expect(pins.reserved()).toEqual(fundingPin)
    expect(onError).toHaveBeenCalledWith('offer:row', new Error('the wallet coin read did not answer within 20ms'))
    expect(ark.submitTx).not.toHaveBeenCalled()
    expect((await store.list())[0]?.phase).toBe('submitting')
  })

  it('repairs what needs no network at boot, leaving a submitting row for the cadence', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    await submitting(store)
    const stale = await store.prepare({
      ...input,
      parent: { kind: 'rfq' as const, id: 'latched' },
      deposit: { ...deposit, vout: 3 },
      funding: [{ ...funding[0]!, txid: '03'.repeat(32) }],
    })
    store.finishInvocation(stale.key)
    const chain: DirectFillChain = {
      getVtxos: vi.fn(() => Promise.reject(new Error('no network at boot'))),
      getVirtualTxs: vi.fn(async () => ({ txs: [] })),
    }
    const onError = vi.fn()
    await recoveryFor(store, { chain, onError }).sweep({ localOnly: true })
    expect(pins.reserved()).toEqual(fundingPin)
    expect(chain.getVtxos).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect((await store.read('rfq:latched'))?.acknowledged).toBe(true)
    expect((await store.list()).map((attempt) => attempt.phase)).toEqual(['submitting'])
  })

  it('starts no further attempt once shutdown is signalled, and keeps the rest pinned', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const first = await store.prepare({ ...input, funding: [{ ...funding[0]!, txid: '03'.repeat(32) }] })
    store.finishInvocation(first.key)
    const second = await store.prepare({
      ...input,
      parent: { kind: 'rfq' as const, id: 'second' },
      deposit: { ...deposit, vout: 5 },
    })
    store.finishInvocation(second.key)
    const stopping = new AbortController()
    const parent = parentStore('reverted', {
      revertDirectFill: vi.fn(async () => {
        stopping.abort()
        return 'reverted' as const
      }),
    })
    await recoveryFor(store, { parent: () => parent }).sweep({ signal: stopping.signal })
    expect(pins.reserved()).toEqual(fundingPin)
    expect(parent.revertDirectFill).toHaveBeenCalledOnce()
    expect((await store.list()).map((attempt) => attempt.key)).toEqual(['rfq:second'])
  })

  it('does not clean up a prepared attempt while its builder is active', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    await store.prepare(input)
    await recoveryFor(store).sweep()
    expect(pins.reserved()).toEqual(fundingPin)
    expect((await store.list())[0]?.phase).toBe('prepared')
  })

  it('replays the durable outcome after a parent write failure, then acknowledges before releasing', async () => {
    const db = sqlite()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const sent = await submitting(store)
    const proof: DirectFillAttempt = { ...sent, phase: 'settled', outcomeTxid: fixture.arkTx.id }
    await store.change(sent, proof)
    const parent = parentStore('reverted', {
      recoverDirectFill: vi.fn().mockRejectedValueOnce(new Error('parent write lost')).mockResolvedValue(true),
    })
    const onError = vi.fn()
    const recovery = recoveryFor(store, { parent: () => parent, onError })
    await recovery.sweep()
    expect(pins.reserved().size).toBe(1)
    expect(onError).toHaveBeenCalledWith('offer:row', new Error('parent write lost'))
    expect(await recovery.diagnostics()).toEqual({
      unresolved: 1,
      attempts: [
        {
          id: 'offer:row',
          phase: 'settled',
          ageSeconds: expect.any(Number),
          heldInputs: sent.funding.length,
          error: 'parent write lost',
        },
      ],
      invalid: [],
    })
    await recovery.sweep()
    expect(parent.recoverDirectFill).toHaveBeenCalledTimes(2)
    expect(parent.recoverDirectFill).toHaveBeenLastCalledWith(
      { id: 'row', depositTxid: deposit.txid, depositVout: 0, offerPkScript: script },
      fixture.arkTx.id,
    )
    expect(pins.reserved().size).toBe(0)
    expect(await store.list()).toEqual([])
    expect(await recovery.diagnostics()).toEqual({ unresolved: 0, attempts: [], invalid: [] })
  })
})
