import { afterEach, describe, expect, it, vi } from 'vitest'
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
  type DirectFillRecoveryDeps,
} from '@arkade-os/solver-app/ops/directFillRecovery.js'
import type { DirectFillRevert } from '@arkade-os/solver-corridors/db/offerFills.js'
import { TickErrorTracker } from '@arkade-os/solver-app/ops/tickErrors.js'
import { DirectFillUnfinalizableError, type DirectFillChain } from '@arkade-os/solver-arkade/arkade/directFillGraph.js'

const solver = SingleKey.fromHex('11'.repeat(32))
const server = SingleKey.fromHex('22'.repeat(32))
const solverKey = await solver.xOnlyPublicKey()
const serverKey = await server.xOnlyPublicKey()
const tree = new VtxoScript([MultisigTapscript.encode({ pubkeys: [solverKey, serverKey] }).script])
const unroll = CSVMultisigTapscript.encode({ pubkeys: [serverKey], timelock: { type: 'blocks', value: 10n } })
const script = hex.encode(tree.pkScript)
const deposit = { txid: '01'.repeat(32), vout: 0 }
const funding = [{ txid: '02'.repeat(32), vout: 0, value: 5_000, script, assets: [] }]
const fundingPin = new Set([`${funding[0]!.txid}:0`])
const input = {
  parent: { kind: 'offer' as const, id: 'row' },
  deposit,
  funding,
  offerPkScript: script,
  proceedsScript: script,
}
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
const encode = (tx: Transaction) => base64.encode(tx.toPSBT())
// Signed, as the fill path journals what the SDK hands the emulator.
const graph = {
  arkTx: encode(await solver.sign(fixture.arkTx, [0, 1])),
  checkpoints: await Promise.all(fixture.checkpoints.map(async (tx) => encode(await solver.sign(tx, [0])))),
}
const directories: string[] = []
const executors: ReturnType<typeof sqliteExecutor>[] = []
const database = () => {
  const dir = mkdtempSync(join(tmpdir(), 'direct-fill-journal-'))
  directories.push(dir)
  const path = join(dir, 'wallet.sqlite')
  const db = sqliteExecutor(path)
  executors.push(db)
  return { db, path }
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

const recoveryFor = (
  attempts: DirectFillAttempts,
  parent: DirectFillRecoveryDeps['parent'] = latchless,
  onError?: DirectFillRecoveryDeps['onError'],
) =>
  createDirectFillRecovery({
    attempts,
    parent,
    onError,
    chain: { getVtxos: vi.fn(), getVirtualTxs: vi.fn() },
    graph: {
      ark: { getPendingTxs: vi.fn(), submitTx: vi.fn(), finalizeTx: vi.fn() },
      signer: solver,
      serverKey,
      solverKeys: [hex.encode(solverKey)],
    },
    coins: async () => [],
    serverUnrollScript: unroll,
  })
const emulator = SingleKey.fromHex('44'.repeat(32))
const directedTree = new VtxoScript([
  MultisigTapscript.encode({ pubkeys: [solverKey, serverKey, await emulator.xOnlyPublicKey()] }).script,
])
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
  return {
    arkTxid: arkTx.id,
    finalArkTx: encode(await server.sign(await emulator.sign(arkTx, [0]), [0, 1])),
    signedCheckpointTxs: await Promise.all(built.checkpoints.map(async (tx) => encode(await server.sign(tx, [0])))),
  }
}
const arkHolding = (pending: Awaited<ReturnType<typeof pendingDirected>>) => ({
  getPendingTxs: vi.fn(async () => [pending]),
  submitTx: vi.fn(async (raw: string, checkpoints: string[]) => {
    const tx = await server.sign(Transaction.fromPSBT(base64.decode(raw)), [0])
    const signed = checkpoints.map(async (psbt) =>
      encode(await server.sign(Transaction.fromPSBT(base64.decode(psbt)), [0])),
    )
    return { arkTxid: tx.id, finalArkTx: encode(tx), signedCheckpointTxs: await Promise.all(signed) }
  }),
  finalizeTx: vi.fn(async () => {}),
})
const unspentRecovery = (
  attempts: DirectFillAttempts,
  ark: ReturnType<typeof arkHolding>,
  now: () => number,
  onError: (key: string, error: unknown) => void,
  arkTimeoutMs?: number,
) =>
  createDirectFillRecovery({
    attempts,
    parent: () => null,
    chain: {
      getVtxos: async ({ outpoints }) => ({
        vtxos: outpoints.map((point) => ({ ...point, expiresAt: new Date(2_100 * 1000) })),
      }),
      getVirtualTxs: async () => ({ txs: [] }),
    },
    graph: { ark, signer: solver, serverKey, solverKeys: [hex.encode(solverKey)] },
    coins: async () =>
      funding.map((coin) => ({ ...coin, forfeitTapLeafScript: tree.leaves[0]!, tapTree: tree.encode() })),
    serverUnrollScript: unroll,
    now,
    onError,
    arkTimeoutMs,
  })

describe('durable direct-fill attempts', () => {
  it('releases only its pin after a committed acknowledgement becomes readable again', async () => {
    const { db } = database()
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
    const { db } = database()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const sent = await submitting(store)
    await db.run('UPDATE direct_fill_attempt SET acknowledged = 1 WHERE id = ?', [sent.key])
    expect(await store.list()).toEqual([])
    expect(pins.reserved()).toEqual(new Set([`${funding[0]!.txid}:0`]))
    expect(store.invalid().get(sent.key)).toMatch(/invalid direct fill journal row/)
  })
  it('restores exact selected holds from a reopened SQLite file and leaves unrelated inputs usable', async () => {
    const { db, path } = database()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await submitting(store)
    const reopened = sqliteExecutor(path)
    executors.push(reopened)
    const pins = createReservationLedger()
    await DirectFillAttempts.open(reopened, pins, 'wallet', script)
    expect(pins.reserved()).toEqual(new Set([`${funding[0]!.txid}:0`]))
    expect(pins.reserved().has('unrelated:0')).toBe(false)
  })

  it('finds its rows again when the operator respells the same arkd endpoint', async () => {
    const { db, path } = database()
    const identity = (url: string) => directFillWalletIdentity(url, solverKey)
    const store = await DirectFillAttempts.open(db, createReservationLedger(), identity('http://ARKD.test:80/'), script)
    await submitting(store)
    const reopened = sqliteExecutor(path)
    executors.push(reopened)
    const pins = createReservationLedger()
    await DirectFillAttempts.open(reopened, pins, identity('http://arkd.test'), script)
    expect(pins.reserved()).toEqual(new Set([`${funding[0]!.txid}:0`]))
    const other = await DirectFillAttempts.open(
      reopened,
      createReservationLedger(),
      identity('http://arkd.test/other'),
      script,
    )
    expect([...other.invalid().values()]).toEqual(['invalid direct fill journal row offer:row'])
    expect(identity('http://arkd.test')).toBe(identity('http://arkd.test'))
    expect(identity('http://arkd.test')).not.toContain(hex.encode(serverKey))
  })

  it('excludes an alternate parent and the same parent from reusing an unresolved deposit', async () => {
    const { db } = database()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await submitting(store)
    await expect(store.prepare({ ...input, parent: { kind: 'rfq', id: 'other' } })).rejects.toThrow('UNIQUE')
    await expect(store.prepare(input)).rejects.toThrow('still holds an attempt')
    expect(await store.list()).toHaveLength(1)
  })

  it('lets a parent retry once its attempt provably sent nothing, pinning only the new funding', async () => {
    const { db } = database()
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
    const { db } = database()
    let reached: (() => void) | undefined
    let resume: (() => void) | undefined
    const atRow = new Promise<void>((signal) => {
      reached = signal
    })
    const held = new Promise<void>((signal) => {
      resume = signal
    })
    let holdNext = false
    // Reads the row FIRST, then waits: a listing suspended before its read would see the replacement.
    const faulty: SQLExecutor = {
      ...db,
      get: async <T>(sql: string, params?: unknown[]): Promise<T | undefined> => {
        const result = await db.get<T>(sql, params)
        if (holdNext && sql.startsWith('SELECT')) {
          holdNext = false
          reached!()
          await held
        }
        return result
      },
    }
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(faulty, pins, 'wallet', script)
    const prepared = await store.prepare(input)
    store.finishInvocation(prepared.key)
    const abandoned: DirectFillAttempt = { ...prepared, phase: 'abandoned' }
    const closer = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    expect(await closer.change(prepared, abandoned)).toBe(true)
    expect(await closer.acknowledge(abandoned)).toBe(true)
    holdNext = true
    const listing = store.list()
    await atRow
    const other = [{ ...funding[0]!, txid: '03'.repeat(32) }]
    const retried = await store.prepare({ ...input, funding: other })
    resume!()
    expect(await listing).toEqual([retried])
    expect(pins.reserved()).toEqual(new Set([`${other[0]!.txid}:0`]))
    const closed: DirectFillAttempt = { ...retried, phase: 'abandoned' }
    expect(await store.change(retried, closed)).toBe(true)
    expect(await store.acknowledge(closed)).toBe(true)
    expect(pins.reserved()).toEqual(new Set())
  })

  it('keeps the replacement pin a retry installed while an acknowledgement was reading the row it replaced', async () => {
    const { db } = database()
    let reached: (() => void) | undefined
    let resume: (() => void) | undefined
    const atRow = new Promise<void>((signal) => {
      reached = signal
    })
    const held = new Promise<void>((signal) => {
      resume = signal
    })
    let holdNext = false
    // Reads the row FIRST, then waits: the acknowledgement's own CAS read-back must still see its write.
    const faulty: SQLExecutor = {
      ...db,
      get: async <T>(sql: string, params?: unknown[]): Promise<T | undefined> => {
        const result = await db.get<T>(sql, params)
        if (holdNext && sql.startsWith('SELECT')) {
          holdNext = false
          reached!()
          await held
        }
        return result
      },
    }
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(faulty, pins, 'wallet', script)
    const prepared = await store.prepare(input)
    store.finishInvocation(prepared.key)
    const abandoned: DirectFillAttempt = { ...prepared, phase: 'abandoned' }
    expect(await store.change(prepared, abandoned)).toBe(true)
    holdNext = true
    const acknowledged = store.acknowledge(abandoned)
    await atRow
    const other = [{ ...funding[0]!, txid: '03'.repeat(32) }]
    const retried = await store.prepare({ ...input, funding: other })
    resume!()
    expect(await acknowledged).toBe(true)
    expect(retried.phase).toBe('prepared')
    expect(pins.reserved()).toEqual(new Set([`${other[0]!.txid}:0`]))
  })

  it('records a submission arkd refused as rejected, keeping its graph, and frees the parent to retry', async () => {
    const { db } = database()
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
    const { db } = database()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    const sent = await submitting(store)
    const settled: DirectFillAttempt = { ...sent, phase: 'settled', outcomeTxid: fixture.arkTx.id }
    await store.change(sent, settled)
    await store.acknowledge(settled)
    await expect(store.prepare(input)).rejects.toThrow('still holds an attempt')
    expect((await store.read(sent.key))?.phase).toBe('settled')
  })

  it('retains a critical CAS that committed before its acknowledgement was lost', async () => {
    const { db } = database()
    let loseReply = true
    const faulty: SQLExecutor = {
      ...db,
      get: async <T>(sql: string, params?: unknown[]): Promise<T | undefined> => {
        const result = await db.get<T>(sql, params)
        if (loseReply && sql.startsWith('UPDATE')) {
          loseReply = false
          throw new Error('database reply lost')
        }
        return result
      },
    }
    const store = await DirectFillAttempts.open(faulty, createReservationLedger(), 'wallet', script)
    const prepared = await store.prepare(input)
    await expect(store.change(prepared, { ...prepared, phase: 'submitting', graph })).rejects.toThrow('reply lost')
    const pins = createReservationLedger()
    const restarted = await DirectFillAttempts.open(db, pins, 'wallet', script)
    expect((await restarted.list())[0]?.phase).toBe('submitting')
    expect(pins.reserved().size).toBe(1)
  })

  it('leaves a prepared attempt to recovery, which keeps a counted sibling hold when it abandons it', async () => {
    const { db } = database()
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
    const { db } = database()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await store.prepare(input)
    const pins = createReservationLedger()
    const restarted = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const parent = {
      recoverDirectFill: vi.fn(),
      cancelDirectFill: vi.fn(),
      revertDirectFill: vi.fn(async (): Promise<DirectFillRevert> => 'reverted'),
    }
    await recoveryFor(restarted, () => parent).sweep()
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
    const { db } = database()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await store.prepare(input)
    const pins = createReservationLedger()
    const restarted = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const parent = {
      recoverDirectFill: vi.fn(),
      cancelDirectFill: vi.fn(),
      revertDirectFill: vi.fn(async (): Promise<DirectFillRevert> => 'blocked'),
    }
    const onError = vi.fn()
    const recovery = recoveryFor(restarted, () => parent, onError)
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
    const { db } = database()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    const sent = await submitting(store)
    const closed: DirectFillAttempt = { ...sent, phase: 'rejected' }
    expect(await store.change(sent, closed)).toBe(true)
    const parent = {
      recoverDirectFill: vi.fn(),
      cancelDirectFill: vi.fn(),
      revertDirectFill: vi.fn(async (): Promise<DirectFillRevert> => 'reverted'),
    }
    const recovery = recoveryFor(store, () => parent)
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
      const { db } = database()
      const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
      const sent = await submitting(store)
      if (field === 'graph') {
        await db.run('UPDATE direct_fill_attempt SET body = ?', [
          JSON.stringify({ ...sent, graph: { ...graph, checkpoints: [] } }),
        ])
      } else if (field === 'proceeds script') {
        await db.run('UPDATE direct_fill_attempt SET body = ?', [
          JSON.stringify({ ...sent, proceedsScript: '5120' + 'ff'.repeat(32) }),
        ])
      } else if (field === 'deposit script') {
        await db.run('UPDATE direct_fill_attempt SET body = ?', [
          JSON.stringify({ ...sent, offerPkScript: '5120' + 'ff'.repeat(32) }),
        ])
      } else if (field === 'outcome') {
        await db.run('UPDATE direct_fill_attempt SET body = ?', [
          JSON.stringify({ ...sent, phase: 'settled', outcomeTxid: 'ff'.repeat(32) }),
        ])
      }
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
    const { db } = database()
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
    const { db } = database()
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
    const { db } = database()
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
    const { db } = database()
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
    const { db } = database()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await store.prepare(input)
    await db.run('UPDATE direct_fill_attempt SET wallet_identity = ?', ['stale'])
    const second = { ...input, parent: { kind: 'rfq' as const, id: 'healthy' } }
    const pins = createReservationLedger()
    const reopened = await DirectFillAttempts.open(db, pins, 'wallet', script)
    await reopened.prepare({ ...second, deposit: { ...deposit, vout: 7 } })
    reopened.finishInvocation('rfq:healthy')
    const onError = vi.fn(report)
    await recoveryFor(reopened, undefined, onError).sweep()
    expect((await reopened.read('rfq:healthy'))?.phase).toBe('abandoned')
    expect(onError).toHaveBeenCalledWith('offer:row', new Error(`invalid direct fill journal row offer:row`))
    expect((await recoveryFor(reopened, undefined, onError).diagnostics()).invalid).toEqual([
      { id: 'offer:row', error: 'invalid direct fill journal row offer:row' },
    ])
    expect(pins.reserved().size).toBe(1)
  })

  it('does not acknowledge or release an unresolved attempt', async () => {
    const { db } = database()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const sent = await submitting(store)
    await expect(store.acknowledge(sent)).rejects.toThrow('before resolution')
    expect(pins.reserved().size).toBe(1)
  })

  it('leaves an active submitting invocation alone, then recovers its exact finalized graph after it finishes', async () => {
    const { db } = database()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const prepared = await store.prepare(input)
    const sent: DirectFillAttempt = { ...prepared, phase: 'submitting', graph }
    await store.change(prepared, sent)
    const chain = {
      getVtxos: vi.fn(async ({ outpoints }: { outpoints: Array<{ txid: string; vout: number }> }) => ({
        vtxos: outpoints.map((point) => {
          const index = [deposit, ...funding].findIndex((coin) => coin.txid === point.txid && coin.vout === point.vout)
          return index >= 0
            ? { ...point, spentBy: fixture.checkpoints[index]!.id, arkTxId: fixture.arkTx.id }
            : { ...point, script, value: 10000 }
        }),
      })),
      getVirtualTxs: vi.fn(async () => ({ txs: [graph.arkTx, ...graph.checkpoints] })),
    }
    const ark = { getPendingTxs: vi.fn(), submitTx: vi.fn(), finalizeTx: vi.fn() }
    const parent = { recoverDirectFill: vi.fn(async () => true), cancelDirectFill: vi.fn(), revertDirectFill: vi.fn() }
    const coins = vi.fn(async () => [])
    const recovery = createDirectFillRecovery({
      attempts: store,
      chain,
      graph: { ark, signer: solver, serverKey, solverKeys: [hex.encode(solverKey)] },
      parent: () => parent,
      coins,
      serverUnrollScript: unroll,
      conflictAfterSeconds: 0,
    })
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
    const { db } = database()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1000)
    await submitting(store)
    let finalized = false
    let conflictId = ''
    let finalArk = ''
    let finalCheckpoints: string[] = []
    const ark = {
      getPendingTxs: vi.fn(async () => []),
      submitTx: vi.fn(async (raw: string, checkpoints: string[]) => {
        const tx = await server.sign(Transaction.fromPSBT(base64.decode(raw)), [0])
        conflictId = tx.id
        finalArk = base64.encode(tx.toPSBT())
        return {
          arkTxid: tx.id,
          finalArkTx: finalArk,
          signedCheckpointTxs: await Promise.all(
            checkpoints.map(async (psbt) =>
              base64.encode((await server.sign(Transaction.fromPSBT(base64.decode(psbt)), [0])).toPSBT()),
            ),
          ),
        }
      }),
      finalizeTx: vi.fn(async (_txid: string, checkpoints: string[]) => {
        finalCheckpoints = checkpoints
      }),
    }
    const chain: DirectFillChain = {
      getVtxos: async ({ outpoints }) => ({
        vtxos: outpoints.flatMap(
          (
            point,
          ): Array<{
            txid: string
            vout: number
            spentBy?: string
            arkTxId?: string
            script?: string
            value?: number
          }> => {
            if (!finalized) return [point]
            if (point.txid === deposit.txid) return [point]
            if (point.txid === funding[0]!.txid)
              return [
                {
                  ...point,
                  spentBy: Transaction.fromPSBT(base64.decode(finalCheckpoints[0]!)).id,
                  arkTxId: conflictId,
                },
              ]
            if (point.txid === conflictId && point.vout === 0) return [{ ...point, script, value: 5000 }]
            return []
          },
        ),
      }),
      getVirtualTxs: async () => ({ txs: finalized ? [finalArk, ...finalCheckpoints] : [] }),
    }
    const parent = {
      recoverDirectFill: vi.fn(async () => true),
      cancelDirectFill: vi.fn(async () => true),
      revertDirectFill: vi.fn(async (): Promise<DirectFillRevert> => 'reverted'),
    }
    const deps = {
      chain,
      parent: () => parent,
      graph: { ark, signer: solver, serverKey, solverKeys: [hex.encode(solverKey)] },
      coins: async () =>
        funding.map((coin) => ({ ...coin, forfeitTapLeafScript: tree.leaves[0]!, tapTree: tree.encode() })),
      serverUnrollScript: unroll,
      now: () => 2000,
    }
    await createDirectFillRecovery({ ...deps, attempts: store }).sweep()
    expect(ark.submitTx).toHaveBeenCalledOnce()
    expect(ark.finalizeTx).toHaveBeenCalledOnce()
    expect(parent.cancelDirectFill).not.toHaveBeenCalled()
    expect((await store.list())[0]?.phase).toBe('cancelling')
    expect(conflictId).not.toBe(fixture.arkTx.id)
    const restartedPins = createReservationLedger()
    const restarted = await DirectFillAttempts.open(db, restartedPins, 'wallet', script)
    expect(restartedPins.reserved().size).toBe(1)
    finalized = true
    await createDirectFillRecovery({ ...deps, attempts: restarted }).sweep()
    expect(parent.cancelDirectFill).toHaveBeenCalledWith(
      { id: 'row', depositTxid: deposit.txid, depositVout: 0, offerPkScript: script },
      conflictId,
    )
    expect(parent.recoverDirectFill).not.toHaveBeenCalled()
    expect(restartedPins.reserved().size).toBe(0)
    expect(ark.submitTx).toHaveBeenCalledOnce()
  })
  it('recovers an INSERT committed before its reply was lost without waiting for restart', async () => {
    const { db } = database()
    const faulty: SQLExecutor = {
      ...db,
      run: async (sql, params) => {
        await db.run(sql, params)
        if (sql.startsWith('INSERT INTO direct_fill_attempt')) throw new Error('insert reply lost')
      },
    }
    const pins = createReservationLedger()
    const sibling = pins.reserve(funding)
    const store = await DirectFillAttempts.open(faulty, pins, 'wallet', script)
    await expect(store.prepare(input)).rejects.toThrow('insert reply lost')
    sibling()
    expect(pins.reserved().size).toBe(1)
    const recovery = recoveryFor(store)
    await recovery.sweep()
    expect(await store.list()).toEqual([])
    expect(pins.reserved().size).toBe(0)
    expect((await store.read('offer:row'))?.phase).toBe('abandoned')
  })

  it('backs a failing attempt off between sweeps instead of asking arkd on every pass', async () => {
    const { db } = database()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await submitting(store)
    let clock = 0
    const tracker = new TickErrorTracker(() => clock)
    const missing = new Error('Missing signatures from: 44444444...')
    const ark = { getPendingTxs: vi.fn().mockRejectedValue(missing), submitTx: vi.fn(), finalizeTx: vi.fn() }
    const recovery = createDirectFillRecovery({
      attempts: store,
      parent: () => null,
      chain: { getVtxos: async ({ outpoints }) => ({ vtxos: outpoints }), getVirtualTxs: vi.fn() },
      graph: { ark, signer: solver, serverKey, solverKeys: [hex.encode(solverKey)] },
      coins: async () => [],
      serverUnrollScript: unroll,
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
    const { db } = database()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script)
    await submitting(store)
    let fail!: (error: Error) => void
    const ark = {
      getPendingTxs: vi.fn(() => new Promise<never>((_, reject) => (fail = reject))),
      submitTx: vi.fn(),
      finalizeTx: vi.fn(),
    }
    const recovery = createDirectFillRecovery({
      attempts: store,
      parent: () => null,
      chain: { getVtxos: async ({ outpoints }) => ({ vtxos: outpoints }), getVirtualTxs: vi.fn() },
      graph: { ark, signer: solver, serverKey, solverKeys: [hex.encode(solverKey)] },
      coins: async () => [],
      serverUnrollScript: unroll,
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
    const { db } = database()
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
    const { db } = database()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    const sent = (await store.list())[0]!
    const id = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt)).id
    // What arkd's accepted projection writes before finalization: input markers, no indexed outputs.
    const marked = [sent.deposit, ...sent.funding].map((point, index) => ({
      ...point,
      spentBy: id(sent.graph!.checkpoints[index]!),
      arkTxId: id(sent.graph!.arkTx),
    }))
    const onError = vi.fn()
    const recovery = createDirectFillRecovery({
      attempts: store,
      parent: () => null,
      chain: {
        getVtxos: async ({ outpoints }) => ({
          vtxos: outpoints.flatMap((point) =>
            marked.filter((coin) => coin.txid === point.txid && coin.vout === point.vout),
          ),
        }),
        getVirtualTxs: async () => ({ txs: [] }),
      },
      graph: { ark, signer: solver, serverKey, solverKeys: [hex.encode(solverKey)] },
      coins: async () =>
        funding.map((coin) => ({ ...coin, forfeitTapLeafScript: tree.leaves[0]!, tapTree: tree.encode() })),
      serverUnrollScript: unroll,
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
      const { db } = database()
      const pins = createReservationLedger()
      const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
      await submitting(store)
      let finalized = false
      const chain = {
        getVtxos: async ({ outpoints }: { outpoints: Array<{ txid: string; vout: number }> }) => ({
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
      const ark = { getPendingTxs: vi.fn(async () => []), submitTx: vi.fn(), finalizeTx: vi.fn() }
      const parent = {
        recoverDirectFill: vi.fn(async () => true),
        cancelDirectFill: vi.fn(),
        revertDirectFill: vi.fn(),
      }
      const recovery = createDirectFillRecovery({
        attempts: store,
        chain,
        graph: { ark, signer: solver, serverKey, solverKeys: [hex.encode(solverKey)] },
        parent: () => parent,
        coins: async () =>
          funding.map((coin) => ({ ...coin, forfeitTapLeafScript: tree.leaves[0]!, tapTree: tree.encode() })),
        serverUnrollScript: unroll,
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
    const { db } = database()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const sent = await submitting(store)
    const ark = {
      getPendingTxs: vi.fn(async () => [
        {
          arkTxid: fixture.arkTx.id,
          // Signed over the row's OWN graph: a fresh solver signature conflicts on merge.
          finalArkTx: encode(await server.sign(Transaction.fromPSBT(base64.decode(graph.arkTx)), [0, 1])),
          signedCheckpointTxs: await Promise.all(
            graph.checkpoints.map(async (psbt) =>
              encode(await server.sign(Transaction.fromPSBT(base64.decode(psbt)), [0])),
            ),
          ),
        },
      ]),
      submitTx: vi.fn(),
      finalizeTx: vi.fn(() => new Promise<void>(() => {})),
    }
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
    const { db } = database()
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

  it('checks and cancels a fill under the signer arkd rotated to after recovery was built', async () => {
    const { db } = database()
    const store = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    const retired = await SingleKey.fromHex('33'.repeat(32)).xOnlyPublicKey()
    const retiredUnroll = CSVMultisigTapscript.encode({ pubkeys: [retired], timelock: { type: 'blocks', value: 10n } })
    let operator = { key: retired, unroll: retiredUnroll }
    const coins = funding.map((coin) => ({ ...coin, forfeitTapLeafScript: tree.leaves[0]!, tapTree: tree.encode() }))
    const wallet = {
      arkProvider: ark,
      indexerProvider: {
        getVtxos: async ({ outpoints }: { outpoints: { txid: string; vout: number }[] }) => ({
          vtxos: outpoints.map((point) => ({ ...point, expiresAt: new Date(Date.now() + 3_600_000) })),
        }),
        getVirtualTxs: async () => ({ txs: [] }),
      },
      getSpendableVtxos: async () => coins,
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
      coins.map((coin) => ({ ...coin, tapLeafScript: coin.forfeitTapLeafScript })),
      [{ script: tree.pkScript, amount: 5_000n }],
      unroll,
    )
    expect(cancelling?.conflict?.checkpoints).toEqual(live.checkpoints.map(encode))
  })

  it('starts no second conflict submission while the first POST is still outstanding', async () => {
    const { db } = database()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    const answer = ark.submitTx.getMockImplementation()!
    let reply: (() => void) | undefined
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

    reply!()
    await new Promise((settled) => setTimeout(settled, 0))
    await recovery.sweep()
    expect(ark.submitTx).toHaveBeenCalledTimes(2)
  })

  it('finalizes an original that reached arkd after its conflict was recorded, instead of resubmitting the conflict', async () => {
    const { db } = database()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
    await submitting(store)
    let pending: Awaited<ReturnType<typeof pendingDirected>>[] = []
    const ark = {
      getPendingTxs: vi.fn(async () => pending),
      submitTx: vi.fn(async () => {
        throw new Error('VTXO_ALREADY_SPENT')
      }),
      finalizeTx: vi.fn(async () => {}),
    }
    const onError = vi.fn()
    const recovery = unspentRecovery(store, ark as never, () => 2_000, onError)
    await recovery.sweep()
    expect(ark.submitTx).toHaveBeenCalledOnce()
    expect((await store.list())[0]?.phase).toBe('cancelling')

    pending = [
      {
        arkTxid: fixture.arkTx.id,
        finalArkTx: encode(await server.sign(Transaction.fromPSBT(base64.decode(graph.arkTx)), [0, 1])),
        signedCheckpointTxs: await Promise.all(
          graph.checkpoints.map(async (psbt) =>
            encode(await server.sign(Transaction.fromPSBT(base64.decode(psbt)), [0])),
          ),
        ),
      },
    ]
    await recovery.sweep()
    expect(ark.finalizeTx).toHaveBeenCalledOnce()
    expect(ark.finalizeTx).toHaveBeenCalledWith(fixture.arkTx.id, expect.any(Array))
    expect(ark.submitTx).toHaveBeenCalledOnce()
    expect(pins.reserved()).toEqual(fundingPin)
  })

  it('drops a cached signing error once its attempt is no longer unresolved', async () => {
    const { db } = database()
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
    const { db } = database()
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
    const { db } = database()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    ark.getPendingTxs.mockImplementation(() => new Promise<never>(() => {}))
    const onError = vi.fn()
    const recovery = createDirectFillRecovery({
      attempts: store,
      parent: () => null,
      chain: { getVtxos: async ({ outpoints }) => ({ vtxos: outpoints }), getVirtualTxs: async () => ({ txs: [] }) },
      graph: { ark, signer: solver, serverKey, solverKeys: [hex.encode(solverKey)] },
      coins: async () => [],
      serverUnrollScript: unroll,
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
    const { db } = database()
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
    const recovery = createDirectFillRecovery({
      attempts: store,
      parent: latchless,
      chain: { getVtxos: () => new Promise<never>(() => {}), getVirtualTxs: async () => ({ txs: [] }) },
      graph: {
        ark: { getPendingTxs: vi.fn(), submitTx: vi.fn(), finalizeTx: vi.fn() },
        signer: solver,
        serverKey,
        solverKeys: [hex.encode(solverKey)],
      },
      coins: async () => [],
      serverUnrollScript: unroll,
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
    const { db } = database()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script, () => 1_000)
    const ark = arkHolding(await pendingDirected(store))
    const onError = vi.fn()
    const recovery = createDirectFillRecovery({
      attempts: store,
      parent: () => null,
      chain: { getVtxos: async ({ outpoints }) => ({ vtxos: outpoints }), getVirtualTxs: async () => ({ txs: [] }) },
      graph: { ark, signer: solver, serverKey, solverKeys: [hex.encode(solverKey)] },
      coins: () => new Promise<never>(() => {}),
      serverUnrollScript: unroll,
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
    const { db } = database()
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
    const chain = {
      getVtxos: vi.fn(() => Promise.reject(new Error('no network at boot'))),
      getVirtualTxs: vi.fn(),
    }
    const onError = vi.fn()
    const recovery = createDirectFillRecovery({
      attempts: store,
      parent: latchless,
      chain,
      graph: {
        ark: { getPendingTxs: vi.fn(), submitTx: vi.fn(), finalizeTx: vi.fn() },
        signer: solver,
        serverKey,
        solverKeys: [hex.encode(solverKey)],
      },
      coins: async () => [],
      serverUnrollScript: unroll,
      onError,
    })
    await recovery.sweep({ localOnly: true })
    expect(pins.reserved()).toEqual(fundingPin)
    expect(chain.getVtxos).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect((await store.read('rfq:latched'))?.acknowledged).toBe(true)
    expect((await store.list()).map((attempt) => attempt.phase)).toEqual(['submitting'])
  })

  it('starts no further attempt once shutdown is signalled, and keeps the rest pinned', async () => {
    const { db } = database()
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
    const parent = {
      recoverDirectFill: vi.fn(),
      cancelDirectFill: vi.fn(),
      revertDirectFill: vi.fn(async (): Promise<DirectFillRevert> => {
        stopping.abort()
        return 'reverted'
      }),
    }
    await recoveryFor(store, () => parent).sweep({ signal: stopping.signal })
    expect(pins.reserved()).toEqual(fundingPin)
    expect(parent.revertDirectFill).toHaveBeenCalledOnce()
    expect((await store.list()).map((attempt) => attempt.key)).toEqual(['rfq:second'])
  })

  it('does not clean up a prepared attempt while its builder is active', async () => {
    const { db } = database()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    await store.prepare(input)
    await recoveryFor(store).sweep()
    expect(pins.reserved()).toEqual(fundingPin)
    expect((await store.list())[0]?.phase).toBe('prepared')
  })

  it('replays the durable outcome after a parent write failure, then acknowledges before releasing', async () => {
    const { db } = database()
    const pins = createReservationLedger()
    const store = await DirectFillAttempts.open(db, pins, 'wallet', script)
    const sent = await submitting(store)
    const proof: DirectFillAttempt = { ...sent, phase: 'settled', outcomeTxid: fixture.arkTx.id }
    await store.change(sent, proof)
    const parent = {
      recoverDirectFill: vi.fn().mockRejectedValueOnce(new Error('parent write lost')).mockResolvedValue(true),
      cancelDirectFill: vi.fn(),
      revertDirectFill: vi.fn(),
    }
    const onError = vi.fn()
    const recovery = createDirectFillRecovery({
      attempts: store,
      parent: () => parent,
      chain: { getVtxos: vi.fn(), getVirtualTxs: vi.fn() },
      graph: {
        ark: { getPendingTxs: vi.fn(), submitTx: vi.fn(), finalizeTx: vi.fn() },
        signer: solver,
        serverKey,
        solverKeys: [hex.encode(solverKey)],
      },
      coins: async () => [],
      serverUnrollScript: unroll,
      onError,
    })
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
