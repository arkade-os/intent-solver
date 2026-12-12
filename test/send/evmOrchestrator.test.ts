/**
 * The two CRASH orderings the shell owns.
 *
 * The planner decides what to do; this module decides in what order the row and
 * the world are changed. Both orderings below exist because a crash between the
 * two halves must not lose money, and neither is visible to the planner's tests.
 */

import { describe, it, expect, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EvmSendSwapService, type EvmSendServiceDeps } from '@arkade-os/solver-corridors-evm/send/evmOrchestrator.js'
import { AdmissionControl } from '@arkade-os/solver-core/core/admission.js'
import { EvmSendSwapStore, type EvmSendQuoteRecord } from '@arkade-os/solver-corridors-evm/db/evmSendSwaps.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { APPROVAL_REFUSAL } from '@arkade-os/solver-core/core/approvalGate.js'
import { EvmClaimVerificationError } from '@arkade-os/solver-core/ports/evm.js'
import { EvmPayoutFundingQuarantinedError } from '@arkade-os/solver-core/ports/evmPayoutFunding.js'
import { seedState } from '../evm/fixtures/seedState.js'

const NOW = 1_800_000_000
const TOKEN = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'

const quote = (): EvmSendQuoteRecord => ({
  id: 'swap-1',
  paymentHash: 'aa'.repeat(32),
  amountSats: 50_000,
  payoutSats: 49_500,
  evmAmount: '1000000',
  tokenAddress: TOKEN,
  evmContractAddress: '0x1111111111111111111111111111111111111111',
  evmChainId: 8453,
  evmTimeout: 21_000_000,
  validUntil: NOW + 60,
  minConfirmations: 1,
  minAgeSeconds: 0,
  evmClaimAddress: '0x2222222222222222222222222222222222222222',
  evmRefundAddress: '0x3333333333333333333333333333333333333333',
  refundLocktime: NOW + 86_400,
  providerPubkey: 'bb'.repeat(32),
  serverPubkey: 'cc'.repeat(32),
  claimDelay: 512,
  refundDelay: 1024,
  refundWithoutReceiverDelay: 1536,
  pkScript: '5120' + 'dd'.repeat(32),
  lockupAddress: 'tark1lockup',
  refundPkScript: '5120' + 'ee'.repeat(32),
  emulatorPubkey: 'ff'.repeat(32),
  clientRefundPubkey: '11'.repeat(32),
  receiverPkScript: '5120' + '22'.repeat(32),
  nonInteractiveParameters: true,
  rfqId: 'rfq-1',
})

/**
 * The two calls a lock costs, distinguishable by their calldata.
 *
 * The orchestrator broadcasts whatever list `lockCalls` hands back and records
 * the LAST txid as the lock's. That is only checkable if the fake's calls are
 * telling apart from each other, so these carry the real selectors and a fake
 * broadcaster below turns each into its own txid.
 */
const APPROVE_CALL = { to: new Uint8Array(20), data: Uint8Array.of(0x09, 0x5e, 0xa7, 0xb3) }
const LOCK_CALL = { to: new Uint8Array(20), data: Uint8Array.of(0xcd, 0x41, 0x30, 0x44) }

const LOCK_BLOCK = 19_000_000n
const TIMELOCK = 21_000_000n
const adopted = (value: number) => [{ txid: 'cc'.repeat(32), vout: 0, value }]
const claimProgress = () =>
  JSON.stringify({ collateral: adopted(quote().amountSats), collected: [], pending: null, unrolled: {} })
const claimInFull: EvmSendServiceDeps['submitArkadeClaim'] = async (row, _preimage, prepare) => {
  const txid = 'ark-txid'
  await prepare({ txid, inputs: [{ txid: 'cc'.repeat(32), vout: 0, value: row.amountSats }] })
  return txid
}
const payoutLockForQuote = () => {
  const saved = quote()
  return {
    preimageHash: Uint8Array.from(Buffer.from(saved.paymentHash, 'hex')),
    amount: BigInt(saved.evmAmount),
    tokenAddress: Uint8Array.from(Buffer.from(saved.tokenAddress.slice(2), 'hex')),
    claimAddress: Uint8Array.from(Buffer.from(saved.evmClaimAddress.slice(2), 'hex')),
    refundAddress: Uint8Array.from(Buffer.from(saved.evmRefundAddress.slice(2), 'hex')),
    timelock: BigInt(saved.evmTimeout),
  }
}

const build = async (over: Partial<EvmSendServiceDeps> = {}) => {
  const store = over.store ?? (await EvmSendSwapStore.open(betterSqliteDriver(':memory:'), () => NOW))
  if (!over.store) await store.insertQuote(quote())
  // An `evm` override MERGES onto this: a method missing from a replacement
  // throws a TypeError the orchestrator swallows.
  const evm = {
    isLocked: vi.fn().mockResolvedValue(false),
    findClaimPreimage: vi.fn().mockResolvedValue(null),

    isLockedAt: vi.fn().mockResolvedValue(true),
    blockTimestampAt: vi.fn().mockResolvedValue(0),
    transactionOutcome: vi.fn().mockResolvedValue('pending'),
    transactionBlock: vi.fn().mockResolvedValue(LOCK_BLOCK),
    allowance: vi.fn().mockResolvedValue(0n),
    lockCalls: vi.fn().mockReturnValue([APPROVE_CALL, LOCK_CALL]),
    refundCall: vi.fn().mockReturnValue({ to: new Uint8Array(20), data: new Uint8Array(4) }),
    claimCall: vi.fn(),
    ...(over.evm ?? {}),
  } as unknown as EvmSendServiceDeps['evm']
  const deps: EvmSendServiceDeps = {
    store,
    broadcast: vi.fn().mockResolvedValue('0xtx'),
    eligibleArkadeCollateral: async (row) => adopted(row.amountSats),
    submitArkadeClaim: vi.fn(claimInFull),
    lockFor: vi.fn().mockReturnValue({ timelock: TIMELOCK }) as unknown as EvmSendServiceDeps['lockFor'],
    blockHeight: vi.fn().mockResolvedValue(20_000_000),
    timelockHeight: vi.fn().mockResolvedValue(20_999_000),
    // Quote-time deps. Every test in this file drives `tick`, which reads none
    // of them — they are here so the fixture satisfies the type, and are
    // deliberately inert so a tick test that started depending on one would
    // fail loudly rather than quietly pick up a plausible default.
    arkade: {
      providerPubkey: 'aa'.repeat(32),
      serverPubkey: 'bb'.repeat(32),
      emulatorPubkey: 'ff'.repeat(32),
      receiverPkScript: '5120' + '22'.repeat(32),
      hrp: 'tark',
      delays: {
        unilateralClaimDelay: 24 * 3600,
        unilateralRefundDelay: 24 * 3600,
        unilateralRefundWithoutReceiverDelay: 24 * 3600,
      },
    } as unknown as EvmSendServiceDeps['arkade'],
    solverEvmAddress: new Uint8Array(20).fill(0x42),
    maxExposedSats: 100_000_000,
    admission: new AdmissionControl(),
    totalCommitted: vi.fn().mockResolvedValue(0),
    markets: new Map(),
    assertClaimTraceSupport: vi.fn().mockResolvedValue(undefined),
    fetchPrice: vi.fn().mockRejectedValue(new Error('no price in a tick test')),
    chain: {
      contractAddress: '0x' + 'de'.repeat(20),
      chainId: 8453,
      minConfirmations: 12,
      minAgeSeconds: 780,
      cadence: { fastestSecondsPerBlock: 12, slowestSecondsPerBlock: 15 },
      timelockCadence: { fastestSecondsPerBlock: 12, slowestSecondsPerBlock: 15 },
      quoteValiditySeconds: 60,
    },
    now: () => NOW,
    ...over,
    evm,
  }
  return { store, deps, service: new EvmSendSwapService(deps) }
}

// The gate sits before the transition into `locking_evm`, so a held swap never
// enters the exposed state; `broadcast` proves whether tokens were committed.
describe('the approval gate on arkade:BTC->ethereum', () => {
  it('does not broadcast or expose the row while the gate holds', async () => {
    const broadcast = vi.fn().mockResolvedValue('0xtx')
    const { store, service } = await build({
      broadcast,
      approvalGate: async () => ({ proceed: false, reason: APPROVAL_REFUSAL }),
    })
    await service.tick('swap-1')
    expect(broadcast).not.toHaveBeenCalled()
    expect((await store.get('swap-1')).state).toBe('quoted')
  })

  it('locks once the gate proceeds', async () => {
    const { store, service } = await build({ approvalGate: async () => ({ proceed: true }) })
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('locking_evm')
    expect((await store.get('swap-1')).evmLockTxid).toBe('0xtx')
  })

  it('asks about the Arkade-side amount and the row id', async () => {
    const asked: { swapId: string; assetId: string | null; amount: bigint }[] = []
    const { service } = await build({
      approvalGate: async (swap) => {
        asked.push(swap)
        return { proceed: false, reason: APPROVAL_REFUSAL }
      },
    })
    await service.tick('swap-1')
    expect(asked).toEqual([{ swapId: 'swap-1', assetId: null, amount: 50_000n }])
  })

  // `planEvmSend` returns `lock_evm` from TWO states. The tests above enter from
  // `quoted`; this enters from `funded`, the bypass a per-branch gate would leave.
  it('holds a row that reaches the lock from FUNDED, not just from quoted', async () => {
    const broadcast = vi.fn().mockResolvedValue('0xtx')
    const { store, service } = await build({
      broadcast,
      approvalGate: async () => ({ proceed: false, reason: APPROVAL_REFUSAL }),
    })
    await seedState(store, 'swap-1', 'funded')
    await service.tick('swap-1')
    expect(broadcast).not.toHaveBeenCalled()
    expect((await store.get('swap-1')).state).toBe('funded')
  })

  // A re-drive of an already-exposed row must not lock a SECOND time — the
  // planner has no `lock_evm` in `locking_evm`, so the gate is never reached.
  it('never re-locks a row already in locking_evm', async () => {
    const broadcast = vi.fn().mockResolvedValue('0xtx')
    const { store, service } = await build({ broadcast, approvalGate: async () => ({ proceed: true }) })
    await service.tick('swap-1')
    expect(broadcast).toHaveBeenCalledTimes(2)
    expect((await store.get('swap-1')).state).toBe('locking_evm')
    broadcast.mockClear()
    await service.tick('swap-1')
    expect(broadcast).not.toHaveBeenCalled()
  })

  // The other two legs prove this; this one relied on the planner's rule alone.
  it('a held swap REFUSES at its own quote deadline rather than waiting forever', async () => {
    let clock = NOW
    const { store, service } = await build({
      approvalGate: async () => ({ proceed: false, reason: APPROVAL_REFUSAL }),
      now: () => clock,
    })
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('quoted')
    clock = NOW + 61
    await service.tick('swap-1')
    const row = await store.get('swap-1')
    expect(row.state).toBe('refused')
    expect(row.failureReason).toMatch(/quote expired/)
  })
})

describe('the row enters the exposed state BEFORE the lock is broadcast', () => {
  it('continues settlement ticks when fresh-quote trace admission is unavailable', async () => {
    const assertClaimTraceSupport = vi.fn().mockRejectedValue(new Error('trace unavailable'))
    const { store, service } = await build({ assertClaimTraceSupport })

    const row = await service.tick('swap-1')

    expect(row.state).toBe('locking_evm')
    expect(assertClaimTraceSupport).not.toHaveBeenCalled()
    await store.close()
  })

  it('is already locking_evm by the time broadcast is called', async () => {
    // A crash between the two must not leave a lock nobody knows about. Better
    // to re-observe a row claiming to be locking and find no lock, than to have
    // locked tokens against a row still reading `funded`.
    let stateAtBroadcast: string | null = null
    const { store, service } = await build({
      broadcast: vi.fn().mockImplementation(async () => {
        stateAtBroadcast = (await store.get('swap-1')).state
        return '0xtx'
      }),
    })
    await service.tick('swap-1')
    expect(stateAtBroadcast).toBe('locking_evm')
  })

  it('records the lock txid without writing a bogus state change', async () => {
    // `patch`, not `transition`: recording a txid is not a state change, and a
    // self-transition would make the history claim the row moved when it did not.
    const { store, service } = await build()
    await service.tick('swap-1')
    expect((await store.get('swap-1')).evmLockTxid).toBe('0xtx')
    expect((await store.history('swap-1')).map((e) => e.to)).toEqual(['quoted', 'locking_evm'])
  })
})

describe('direct claim funding', () => {
  const stipend = 130_000_000_000_000n
  const pricedQuote = { ...quote(), claimGasWei: String(stipend), solverGasSats: 5320 }
  const signedBy = payoutLockForQuote().refundAddress
  const lockCalls = vi.fn(() => [APPROVE_CALL, { ...LOCK_CALL, value: stipend }])

  it('does not send a second allowance when the lock transaction response is lost across restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'evm-stipend-'))
    const file = join(dir, 'swaps.db')
    let store = await EvmSendSwapStore.open(file, () => NOW)
    const broadcast = vi.fn(async (call: Parameters<EvmSendServiceDeps['broadcast']>[0]) => {
      if (call.value) throw new Error('RPC disconnected after submission')
      return '0xapproval'
    })
    const options = { lockFor: payoutLockForQuote, solverEvmAddress: signedBy, broadcast, evm: { lockCalls } as never }
    try {
      await store.insertQuote(pricedQuote, 5320)
      const { service } = await build({ ...options, store })
      await expect(service.tick('swap-1')).rejects.toThrow('RPC disconnected')
      await store.close()
      store = await EvmSendSwapStore.open(file, () => NOW)
      const restarted = await build({ ...options, store })
      expect(await restarted.service.tick('swap-1')).toMatchObject({
        state: 'locking_evm',
        claimGasWei: String(stipend),
        evmLockTxid: null,
      })
      vi.mocked(restarted.deps.evm.isLocked).mockResolvedValue(true)
      expect(await restarted.service.tick('swap-1')).toMatchObject({ state: 'awaiting_claim', evmLockTxid: null })
      expect(broadcast.mock.calls.map(([call]) => call.value ?? 0n)).toEqual([0n, stipend])
      expect(lockCalls).toHaveBeenCalledWith(payoutLockForQuote(), 0n, stipend)
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each(['invalid', '0x10', '0', String(1n << 256n)])(
    'refuses invalid persisted claim gas %s',
    async (claimGasWei) => {
      const store = await EvmSendSwapStore.open(':memory:', () => NOW)
      try {
        await store.insertQuote({ ...pricedQuote, claimGasWei }, 5320)
        const { service, deps } = await build({ store, lockFor: payoutLockForQuote, solverEvmAddress: signedBy })
        expect((await service.tick('swap-1')).state).toBe('refused')
        expect(deps.evm.allowance).not.toHaveBeenCalled()
        expect(deps.broadcast).not.toHaveBeenCalled()
      } finally {
        await store.close()
      }
    },
  )

  it.each(['missing collateral', 'wrong refund key', 'missing stipend', 'value on approval'] as const)(
    'sends nothing on %s',
    async (why) => {
      const store = await EvmSendSwapStore.open(':memory:', () => NOW)
      await store.insertQuote(pricedQuote, 5320)
      const { service, deps } = await build({
        store,
        lockFor: payoutLockForQuote,
        solverEvmAddress: why === 'wrong refund key' ? new Uint8Array(20).fill(1) : signedBy,
        eligibleArkadeCollateral: async (row) => (why === 'missing collateral' ? [] : adopted(row.amountSats)),
        evm: {
          lockCalls: () => [
            { ...APPROVE_CALL, value: why === 'value on approval' ? stipend : 0n },
            { ...LOCK_CALL, value: why === 'missing stipend' ? 0n : stipend },
          ],
        } as never,
      })
      const row = await service.tick('swap-1')
      expect(row.state).toBe(why === 'missing collateral' ? 'quoted' : 'refused')
      expect(deps.broadcast).not.toHaveBeenCalled()
      await store.close()
    },
  )
})

describe('the lock is approved before it is broadcast', () => {
  // `ERC20Swap.lock` moves the tokens with `transferFrom`, so without a standing
  // allowance it REVERTS — and `planEvmSend` cannot tell a revert from a lock
  // that has not landed, so it waits out `evmTimeout` and then refunds a lock
  // that never existed. No money lost, no swap ever completed, nothing logged.
  const txidOf = (call: { data: Uint8Array }) => `0x${call.data[0]!.toString(16)}`
  const broadcastPerCall = () => vi.fn().mockImplementation(async (call: { data: Uint8Array }) => txidOf(call))

  it('broadcasts every call lockCalls asks for, approval first', async () => {
    const broadcast = broadcastPerCall()
    const { service } = await build({ broadcast })
    await service.tick('swap-1')
    expect(broadcast.mock.calls.map(([call]) => call)).toEqual([APPROVE_CALL, LOCK_CALL])
  })

  it('records the LOCK txid, not the approval’s', async () => {
    // The row's `evm_lock_txid` is what an operator follows to see their own
    // money. An approval txid there points at a transaction that moved nothing,
    // and it is the FIRST one broadcast — so a loop that recorded eagerly rather
    // than last would look entirely plausible.
    const { store, service } = await build({ broadcast: broadcastPerCall() })
    await service.tick('swap-1')
    expect((await store.get('swap-1')).evmLockTxid).toBe(txidOf(LOCK_CALL))
  })

  it('reads the allowance for the token being locked, held by the SOLVER', async () => {
    // Both arguments are 20-byte values with no type to tell them apart, and
    // getting either wrong reads a reliable zero — which looks like "no
    // allowance", triggers an approval that succeeds, and costs only an extra
    // transaction. It would survive every happy path.
    const allowance = vi.fn().mockResolvedValue(0n)
    const token = Uint8Array.from({ length: 20 }, (_, i) => i)
    const { service } = await build({
      evm: {
        isLocked: vi.fn().mockResolvedValue(false),
        findClaimPreimage: vi.fn().mockResolvedValue(null),

        isLockedAt: vi.fn().mockResolvedValue(true),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        transactionOutcome: vi.fn().mockResolvedValue('pending'),
        allowance,
        lockCalls: vi.fn().mockReturnValue([LOCK_CALL]),
      } as unknown as EvmSendServiceDeps['evm'],
      lockFor: vi.fn().mockReturnValue({ tokenAddress: token, amount: 1_000_000n }) as never,
      solverEvmAddress: new Uint8Array(20).fill(0x42),
    })
    await service.tick('swap-1')
    expect(allowance).toHaveBeenCalledWith(token, new Uint8Array(20).fill(0x42))
  })

  it('hands lockCalls the allowance it actually read', async () => {
    // A stale approval left by a reverted lock is the case the zero-first
    // sequence exists for. Passing a hardcoded zero instead of the real reading
    // would skip it, and the retry would revert on exactly the tokens (USDT)
    // most worth serving.
    const lockCalls = vi.fn().mockReturnValue([LOCK_CALL])
    const lock = { tokenAddress: new Uint8Array(20), amount: 1_000_000n }
    const { service } = await build({
      evm: {
        isLocked: vi.fn().mockResolvedValue(false),
        findClaimPreimage: vi.fn().mockResolvedValue(null),

        isLockedAt: vi.fn().mockResolvedValue(true),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        transactionOutcome: vi.fn().mockResolvedValue('pending'),
        allowance: vi.fn().mockResolvedValue(999n),
        lockCalls,
      } as unknown as EvmSendServiceDeps['evm'],
      lockFor: vi.fn().mockReturnValue(lock) as never,
    })
    await service.tick('swap-1')
    expect(lockCalls).toHaveBeenCalledWith(lock, 999n)
  })

  it('is already locking_evm before the FIRST call goes out', async () => {
    // The existing ordering guarantee, restated against the approval: the row
    // must be exposed before anything at all is broadcast, and the approval now
    // goes first.
    let stateAtFirst: string | null = null
    const { store, service } = await build({
      broadcast: vi.fn().mockImplementation(async () => {
        stateAtFirst ??= (await store.get('swap-1')).state
        return '0xtx'
      }),
    })
    await service.tick('swap-1')
    expect(stateAtFirst).toBe('locking_evm')
  })
})

describe('the preimage is found AFTER the lock is gone', () => {
  it('scans for the Claim even though isLocked is false', async () => {
    // THE WINDOW IS THE POINT. `ERC20Swap` deletes its `swaps` flag on claim, so
    // `isLocked` is false from the instant a Claim event exists. While the lock
    // IS present there is no Claim to find; once there is one, the lock is gone.
    // Gating the scan on presence therefore closes the only window in which the
    // preimage can ever be read.
    //
    // The cost is the whole swap: the client takes the tokens, the solver never
    // learns the secret, and the Arkade lockup it could have claimed sits until
    // the client's own refund opens. The client ends up with both sides.
    const findClaimPreimage = vi.fn().mockResolvedValue(Uint8Array.from(Buffer.from('cd'.repeat(32), 'hex')))
    const { store, service } = await build({
      evm: {
        // Claimed and deleted — exactly the state a successful client claim leaves.
        isLocked: vi.fn().mockResolvedValue(false),
        findClaimPreimage,
        allowance: vi.fn().mockResolvedValue(0n),
        lockCalls: vi.fn().mockReturnValue([LOCK_CALL]),
        refundCall: vi.fn().mockReturnValue({ to: new Uint8Array(20), data: new Uint8Array(4) }),
      } as unknown as EvmSendServiceDeps['evm'],
    })
    await store.transition('swap-1', 'quoted', 'locking_evm')
    await store.patch('swap-1', { evm_lock_txid: '0xtx' })
    await store.transition('swap-1', 'locking_evm', 'awaiting_claim')

    await service.tick('swap-1')
    expect(findClaimPreimage, 'never scanned: the lock was already gone').toHaveBeenCalled()
    expect((await store.get('swap-1')).preimage).toBe('cd'.repeat(32))
  })

  it('does not scan before anything has been locked', async () => {
    // What the old guard was reaching for, and the part worth keeping: a Claim
    // cannot precede the lock it spends, so scanning before `evm_lock_txid`
    // exists is a guaranteed-empty request on every tick.
    const findClaimPreimage = vi.fn().mockResolvedValue(null)
    const { service } = await build({
      evm: {
        isLocked: vi.fn().mockResolvedValue(false),
        findClaimPreimage,
        allowance: vi.fn().mockResolvedValue(0n),
        lockCalls: vi.fn().mockReturnValue([LOCK_CALL]),
      } as unknown as EvmSendServiceDeps['evm'],
      eligibleArkadeCollateral: vi.fn().mockResolvedValue([]),
    })
    await service.tick('swap-1')
    expect(findClaimPreimage).not.toHaveBeenCalled()
  })

  it('still scans when a crash lost the txid patch', async () => {
    const findClaimPreimage = vi.fn().mockResolvedValue(Uint8Array.from(Buffer.from('cd'.repeat(32), 'hex')))
    const { store, service } = await build({
      evm: {
        isLocked: vi.fn().mockResolvedValue(false),
        findClaimPreimage,
        allowance: vi.fn().mockResolvedValue(0n),
        lockCalls: vi.fn().mockReturnValue([LOCK_CALL]),
        refundCall: vi.fn().mockReturnValue({ to: new Uint8Array(20), data: new Uint8Array(4) }),
      } as unknown as EvmSendServiceDeps['evm'],
    })
    await store.transition('swap-1', 'quoted', 'locking_evm')

    await service.tick('swap-1')
    expect(findClaimPreimage, 'blinded by the lost patch').toHaveBeenCalled()
    expect((await store.get('swap-1')).preimage).toBe('cd'.repeat(32))
  })
})

describe('a preimage scan the node refuses must not strand the solver’s tokens', () => {
  it('still reaches the EVM refund once the timeout has matured', async () => {
    // A range-capped provider makes `findClaimPreimage` throw every tick.
    // Unhandled, that leaves `observe` before the planner runs, so the row
    // reaches neither `claim_arkade` nor — the expensive one — `refund_evm`.
    const errors: unknown[] = []
    const findClaimPreimage = vi.fn().mockRejectedValue(new Error('query returned more than 10000 results'))
    const { store, service } = await build({
      evm: {
        isLocked: vi.fn().mockResolvedValue(true),
        findClaimPreimage,
        isLockedAt: vi.fn().mockResolvedValue(true),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        refundCall: vi.fn().mockReturnValue({ to: new Uint8Array(20), data: new Uint8Array(4) }),
      } as unknown as EvmSendServiceDeps['evm'],
      // At the quote's `evmTimeout`, so RULE 3 is live and refund is what a
      // reached planner decides.
      blockHeight: vi.fn().mockResolvedValue(21_000_000),
      timelockHeight: vi.fn().mockResolvedValue(21_000_000),
      broadcast: vi.fn().mockResolvedValue('0xrefund'),
      onTickError: (_id, error) => void errors.push(error),
    })
    await store.transition('swap-1', 'quoted', 'locking_evm', { evm_lock_txid: '0xtx' })
    await store.transition('swap-1', 'locking_evm', 'awaiting_claim')

    await service.tick('swap-1')

    const row = await store.get('swap-1')
    expect(row.state, 'the failed scan aborted the tick and stranded the lock').toBe('refunding_evm')
    expect(row.evmRefundTxid).toBe('0xrefund')
    // Silent degradation would make a provider misconfiguration look like a slow
    // swap; a stall needs a cause an operator can read.
    expect(errors, 'the scan failure never reached the operator log').toHaveLength(1)
  })

  it.each(['native', 'provider'] as const)(
    'keeps a timed-out live lock open in %s mode when claim verification is bounded, then claims after proof recovers',
    async (mode) => {
      const proofError = new EvmClaimVerificationError('claim trace exceeded its verification bound')
      const preimage = new Uint8Array(32).fill(0x7b)
      const findClaimPreimage = vi.fn().mockRejectedValueOnce(proofError).mockResolvedValueOnce(preimage)
      const broadcast = vi.fn().mockResolvedValue('0xrefund')
      const ensure = vi.fn().mockResolvedValue({})
      const onTickError = vi.fn()
      const payoutFunding = mode === 'provider' ? { identity: 'test-provider', ensure } : undefined
      const { store, service, deps } = await build({
        evm: { isLocked: vi.fn().mockResolvedValue(true), findClaimPreimage } as never,
        blockHeight: vi.fn().mockResolvedValue(21_000_000),
        timelockHeight: vi.fn().mockResolvedValue(21_000_000),
        broadcast,
        ...(payoutFunding ? { payoutFunding: payoutFunding as never } : {}),
        onTickError,
      })
      await store.transition('swap-1', 'quoted', 'locking_evm', { evm_lock_txid: '0xtx' })
      await store.transition('swap-1', 'locking_evm', 'awaiting_claim')

      await service.tickAll()

      let row = await store.get('swap-1')
      expect(row.state).toBe('awaiting_claim')
      expect(row.preimage).toBeNull()
      expect(broadcast).not.toHaveBeenCalled()
      expect(deps.submitArkadeClaim).not.toHaveBeenCalled()
      expect(deps.payoutFunding).toBe(payoutFunding)
      expect(ensure).not.toHaveBeenCalled()
      expect(onTickError).toHaveBeenCalledTimes(1)
      expect(onTickError).toHaveBeenCalledWith('swap-1', proofError)

      await service.tickAll()

      row = await store.get('swap-1')
      expect(deps.submitArkadeClaim).toHaveBeenCalledWith(
        expect.anything(),
        '7b'.repeat(32),
        expect.any(Function),
        undefined,
      )
      expect(row.state).toBe('claimed')
      expect(broadcast).not.toHaveBeenCalled()
      await store.close()
    },
  )
})

describe('a failing claim scan beside the depth probe', () => {
  it('reaches the tick rather than going unhandled', async () => {
    const unhandled: unknown[] = []
    const record = (error: unknown): void => void unhandled.push(error)
    process.on('unhandledRejection', record)
    try {
      const proofError = new EvmClaimVerificationError('claim trace exceeded its verification bound')
      const onTickError = vi.fn()
      const { store, service } = await build({
        evm: {
          isLocked: vi.fn().mockResolvedValue(true),
          // Not `vi.fn().mockRejectedValue`: that tracks settled results, observing
          // the rejection this asserts is unobserved.
          findClaimPreimage: async () => {
            throw proofError
          },
          isLockedAt: async () => {
            await new Promise((resolve) => setTimeout(resolve, 10))
            return true
          },
        } as never,
        blockHeight: vi.fn().mockResolvedValue(21_000_000),
        timelockHeight: vi.fn().mockResolvedValue(21_000_000),
        onTickError,
      })
      await store.transition('swap-1', 'quoted', 'locking_evm', { evm_lock_txid: '0xtx' })
      await store.transition('swap-1', 'locking_evm', 'awaiting_claim')

      await service.tickAll()
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(unhandled).toEqual([])
      expect(onTickError).toHaveBeenCalledWith('swap-1', proofError)
      await store.close()
    } finally {
      process.off('unhandledRejection', record)
    }
  })
})

describe('a quarantined receiver invariant closes only the public live row', () => {
  it.each(['start', 'reconcile'] as const)(
    'alerts once, releases live capacity, and preserves late-lock monitoring from %s',
    async (mode) => {
      const invariant = new EvmPayoutFundingQuarantinedError('receiver invariant was quarantined')
      const ensure = vi.fn().mockRejectedValue(invariant)
      const onTickError = vi.fn()
      const { store, service } = await build({
        evm: {
          isLocked: vi.fn().mockResolvedValue(false),
          isLockedAt: vi.fn().mockResolvedValue(false),
          transactionOutcome: vi.fn().mockResolvedValue('pending'),
          findClaimPreimage: vi.fn().mockResolvedValue(null),
        } as never,
        blockHeight: vi.fn().mockResolvedValue(20_000_000),
        timelockHeight: vi.fn().mockResolvedValue(20_999_000),
        lockFor: vi.fn().mockReturnValue(payoutLockForQuote()) as never,
        payoutFunding: { identity: 'test-provider', ensure } as never,
        onTickError,
      })
      if (mode === 'start') {
        await seedState(store, 'swap-1', 'funded')
      } else {
        await store.transition('swap-1', 'quoted', 'locking_evm', {
          evm_lock_txid: '0xtx',
          claim_progress: claimProgress(),
        })
      }
      const lateLockQuery = vi.spyOn(store, 'findClosedOverLock')

      await service.tickAll()

      const row = await store.get('swap-1')
      expect(ensure).toHaveBeenCalledWith(expect.anything(), mode)
      expect(onTickError).toHaveBeenCalledTimes(1)
      expect(onTickError).toHaveBeenCalledWith('swap-1', invariant)
      expect(row.state).toBe('stuck')
      expect(row.preimage).toBeNull()
      expect(await store.findLive()).toEqual([])
      expect(await store.findClosedOverLock(NOW)).toEqual([row])
      expect(lateLockQuery).toHaveBeenCalled()
      await store.close()
    },
  )

  it('keeps retrying generic reconciliation failures without closing the live row', async () => {
    const failure = new Error('receiver RPC unavailable')
    const ensure = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue({})
    const onTickError = vi.fn()
    const { store, service } = await build({
      evm: {
        isLocked: vi.fn().mockResolvedValue(false),
        isLockedAt: vi.fn().mockResolvedValue(false),
        transactionOutcome: vi.fn().mockResolvedValue('pending'),
      } as never,
      blockHeight: vi.fn().mockResolvedValue(20_000_000),
      timelockHeight: vi.fn().mockResolvedValue(20_999_000),
      lockFor: vi.fn().mockReturnValue(payoutLockForQuote()) as never,
      payoutFunding: { identity: 'test-provider', ensure } as never,
      onTickError,
    })
    await store.transition('swap-1', 'quoted', 'locking_evm', {
      evm_lock_txid: '0xtx',
      claim_progress: claimProgress(),
    })

    await service.tickAll()
    expect((await store.get('swap-1')).state).toBe('locking_evm')
    expect(await store.findLive()).toHaveLength(1)
    expect(onTickError).toHaveBeenCalledOnce()

    await service.tickAll()
    expect(ensure).toHaveBeenCalledTimes(2)
    expect((await store.get('swap-1')).state).toBe('locking_evm')
    expect(await store.findLive()).toHaveLength(1)
    expect(onTickError).toHaveBeenCalledOnce()
    await store.close()
  })
})

/**
 * Both scans used to start at block 0, which hosted providers reject. Too LATE
 * returns "no claim" for a claim that happened, losing the solver its own leg.
 */
describe('the scan floor comes from the lock, never from the chain tip', () => {
  const exposed = async (over: Partial<EvmSendServiceDeps> = {}) => {
    const built = await build(over)
    await built.store.transition('swap-1', 'quoted', 'locking_evm', { evm_lock_txid: '0xlock' })
    await built.store.transition('swap-1', 'locking_evm', 'awaiting_claim')
    return built
  }

  it('scans for the claim from the lock`s own block, backed off by the row`s reorg depth', async () => {
    const findClaimPreimage = vi.fn().mockResolvedValue(null)
    const transactionBlock = vi.fn().mockResolvedValue(LOCK_BLOCK)
    const { service } = await exposed({
      evm: { isLocked: vi.fn().mockResolvedValue(true), findClaimPreimage, transactionBlock } as never,
    })
    await service.tick('swap-1')
    expect(transactionBlock).toHaveBeenCalledWith('0xlock')
    expect(findClaimPreimage).toHaveBeenCalledWith(expect.anything(), LOCK_BLOCK - BigInt(quote().minConfirmations), {
      minConfirmations: 1,
      minAgeSeconds: 0,
      nowSeconds: NOW,
    })
  })

  it('does not move the floor when the chain advances', async () => {
    // The assertion that stops a lookback window being reintroduced.
    const floors: bigint[] = []
    const findClaimPreimage = vi.fn().mockImplementation(async (_lock: unknown, from: bigint) => {
      floors.push(from)
      return null
    })
    for (const height of [20_000_000, 20_900_000]) {
      const { service } = await exposed({
        evm: {
          isLocked: vi.fn().mockResolvedValue(true),
          findClaimPreimage,
          transactionBlock: vi.fn().mockResolvedValue(LOCK_BLOCK),
        } as never,
        blockHeight: vi.fn().mockResolvedValue(height),
        timelockHeight: vi.fn().mockResolvedValue(height),
      })
      await service.tick('swap-1')
    }
    expect(floors).toEqual([LOCK_BLOCK - 1n, LOCK_BLOCK - 1n])
  })

  it('scans for the refund from the lock`s timelock, which no refund can precede', async () => {
    const findRefund = vi.fn().mockResolvedValue(false)
    const { store, service } = await exposed({
      evm: { isLocked: vi.fn().mockResolvedValue(true), findRefund } as never,
    })
    await store.transition('swap-1', 'awaiting_claim', 'refunding_evm')
    await service.tick('swap-1')
    expect(findRefund).toHaveBeenCalledWith(expect.anything(), TIMELOCK)
  })

  it('falls back to the row`s own creation height rather than skipping a row whose txid patch was lost', async () => {
    const findClaimPreimage = vi.fn().mockResolvedValue(null)
    const { store, service } = await build({
      evm: { isLocked: vi.fn().mockResolvedValue(true), findClaimPreimage } as never,
    })
    await store.transition('swap-1', 'quoted', 'locking_evm')
    await service.tick('swap-1')
    expect(findClaimPreimage).toHaveBeenCalledWith(expect.anything(), 20_000_000n - BigInt(quote().minConfirmations), {
      minConfirmations: 1,
      minAgeSeconds: 0,
      nowSeconds: NOW,
    })
  })

  it('falls back to the row`s own creation height when the lock txid resolves to no receipt', async () => {
    const findClaimPreimage = vi.fn().mockResolvedValue(null)
    const { service } = await exposed({
      evm: {
        isLocked: vi.fn().mockResolvedValue(true),
        findClaimPreimage,
        transactionBlock: vi.fn().mockResolvedValue(null),
      } as never,
    })
    await service.tick('swap-1')
    expect(findClaimPreimage).toHaveBeenCalledWith(expect.anything(), 20_000_000n - BigInt(quote().minConfirmations), {
      minConfirmations: 1,
      minAgeSeconds: 0,
      nowSeconds: NOW,
    })
  })

  it('still finds a Claim mined in the row`s own creation block', async () => {
    // At exactly `fastestSecondsPerBlock`: the worst case for this bound.
    const CREATED_AT_HEIGHT = 20_000_000n
    const ELAPSED = 43_200
    const preimage = Uint8Array.from(Buffer.from('cd'.repeat(32), 'hex'))
    let scannedFrom: bigint | undefined
    const findClaimPreimage = vi.fn().mockImplementation(async (_lock: unknown, from: bigint) => {
      scannedFrom = from
      return from <= CREATED_AT_HEIGHT ? preimage : null
    })
    const { store, service } = await exposed({
      evm: {
        isLocked: vi.fn().mockResolvedValue(true),
        findClaimPreimage,
        transactionBlock: vi.fn().mockResolvedValue(null),
      } as never,
      blockHeight: vi.fn().mockResolvedValue(Number(CREATED_AT_HEIGHT) + ELAPSED / 12),
      timelockHeight: vi.fn().mockResolvedValue(Number(CREATED_AT_HEIGHT) + ELAPSED / 12),
      now: () => NOW + ELAPSED,
    })
    await service.tick('swap-1')
    expect(scannedFrom, 'a genesis walk, not a bound').toBeGreaterThan(0n)
    expect(scannedFrom).toBeLessThanOrEqual(CREATED_AT_HEIGHT)
    expect((await store.get('swap-1')).preimage).toBe('cd'.repeat(32))
  })

  it('falls back to genesis, never to the tip, when the clock is behind the row', async () => {
    const findClaimPreimage = vi.fn().mockResolvedValue(null)
    const { service } = await exposed({
      evm: {
        isLocked: vi.fn().mockResolvedValue(true),
        findClaimPreimage,
        transactionBlock: vi.fn().mockResolvedValue(null),
      } as never,
      now: () => NOW - 600,
    })
    await service.tick('swap-1')
    expect(findClaimPreimage).toHaveBeenCalledWith(expect.anything(), 0n, {
      minConfirmations: 1,
      minAgeSeconds: 0,
      nowSeconds: NOW - 600,
    })
  })

  it('clamps at genesis on a chain shallower than the margin', async () => {
    const findClaimPreimage = vi.fn().mockResolvedValue(null)
    const { service } = await exposed({
      evm: {
        isLocked: vi.fn().mockResolvedValue(true),
        findClaimPreimage,
        transactionBlock: vi.fn().mockResolvedValue(1n),
      } as never,
    })
    await service.tick('swap-1')
    expect(findClaimPreimage).toHaveBeenCalledWith(expect.anything(), 0n, {
      minConfirmations: 1,
      minAgeSeconds: 0,
      nowSeconds: NOW,
    })
  })
})

describe('the preimage is persisted BEFORE the Arkade claim is attempted', () => {
  it('has the preimage on disk by the time submitArkadeClaim runs', async () => {
    // It is the money. A crash after claiming but before recording it loses the
    // one secret that makes the lockup spendable, and no chain read recovers it
    // once the Claim event has aged out of the scan window.
    let preimageAtClaim: string | null = null
    const { store, service } = await build({
      evm: {
        isLocked: vi.fn().mockResolvedValue(true),
        findClaimPreimage: vi.fn().mockResolvedValue(Uint8Array.from(Buffer.from('ab'.repeat(32), 'hex'))),

        isLockedAt: vi.fn().mockResolvedValue(true),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        refundCall: vi.fn(),
        claimCall: vi.fn(),
      } as unknown as EvmSendServiceDeps['evm'],
      submitArkadeClaim: vi
        .fn<EvmSendServiceDeps['submitArkadeClaim']>()
        .mockImplementation(async (row, preimage, prepare) => {
          preimageAtClaim = (await store.get('swap-1')).preimage
          return claimInFull(row, preimage, prepare)
        }),
    })
    await store.transition('swap-1', 'quoted', 'locking_evm', { evm_lock_txid: '0xtx' })
    await store.transition('swap-1', 'locking_evm', 'awaiting_claim')
    await service.tick('swap-1')
    expect(preimageAtClaim).toBe('ab'.repeat(32))
    expect((await store.get('swap-1')).state).toBe('claimed')
  })

  it('retries the Arkade claim from the stored preimage while an EVM read is unavailable', async () => {
    const submitArkadeClaim = vi.fn(claimInFull)
    const { store, service } = await build({
      submitArkadeClaim,
      evm: { isLocked: vi.fn().mockRejectedValue(new Error('rpc unavailable')) } as never,
    })
    await store.transition('swap-1', 'quoted', 'claiming', { preimage: 'ab'.repeat(32) })
    await expect(service.tick('swap-1')).resolves.toMatchObject({ state: 'claimed' })
    expect(submitArkadeClaim).toHaveBeenCalledOnce()
  })

  it.each([
    ['JSON', '{"fixture-content":'],
    ['structure', '{"collateral":null,"collected":[{"value":"fixture-content"}],"pending":null,"unrolled":{}}'],
  ])('reports invalid claim progress %s without attempting settlement', async (kind, saved) => {
    const submitArkadeClaim = vi.fn(claimInFull)
    const onTickError = vi.fn()
    const { store, service } = await build({ submitArkadeClaim, onTickError })
    try {
      await store.transition('swap-1', 'quoted', 'claiming', {
        preimage: 'ab'.repeat(32),
        claim_progress: saved,
      })
      await expect(service.tickAll()).resolves.toMatchObject([{ state: 'claiming', claimProgress: saved }])
      expect(submitArkadeClaim).not.toHaveBeenCalled()
      expect(onTickError).toHaveBeenCalledWith('swap-1', new Error(`swap swap-1: invalid claim_progress ${kind}`))
    } finally {
      await store.close()
    }
  })

  it('keeps waiting for a recorded Arkade claim receipt after the refund deadline', async () => {
    const inputs = adopted(quote().amountSats)
    const pending = { txid: 'ark-txid', inputs }
    const onTickError = vi.fn()
    const submitArkadeClaim = vi
      .fn<EvmSendServiceDeps['submitArkadeClaim']>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(pending.txid)
    const { store, service } = await build({ now: () => quote().refundLocktime, submitArkadeClaim, onTickError })
    try {
      await store.transition('swap-1', 'quoted', 'claiming', {
        preimage: 'ab'.repeat(32),
        claim_progress: JSON.stringify({ collateral: inputs, collected: [], pending, unrolled: {} }),
      })
      await expect(service.tick('swap-1')).resolves.toMatchObject({ state: 'claiming', claimArkTxid: null })
      await expect(service.tick('swap-1')).resolves.toMatchObject({ state: 'claiming', claimArkTxid: null })
      expect(onTickError).toHaveBeenCalledOnce()
      await expect(service.tick('swap-1')).resolves.toMatchObject({ state: 'claimed', claimArkTxid: pending.txid })
      expect(submitArkadeClaim.mock.calls.map(([, , , recoverOnly]) => recoverOnly)).toEqual([true, true, true])
    } finally {
      await store.close()
    }
  })

  it('finishes expired recovery when a recorded claim input has a proven competing spend', async () => {
    const inputs = adopted(quote().amountSats)
    const pending = { txid: 'ark-txid', inputs }
    const { store, deps, service } = await build({
      now: () => quote().refundLocktime,
      submitArkadeClaim: async () => null,
    })
    deps.arkade.hasCompetingClaim = vi.fn().mockResolvedValue(true)
    try {
      await store.transition('swap-1', 'quoted', 'claiming', {
        preimage: 'ab'.repeat(32),
        claim_progress: JSON.stringify({ collateral: inputs, collected: [], pending, unrolled: {} }),
      })
      await expect(service.tick('swap-1')).resolves.toMatchObject({ state: 'stuck', claimArkTxid: null })
      expect(deps.arkade.hasCompetingClaim).toHaveBeenCalledWith(pending)
    } finally {
      await store.close()
    }
  })

  it('retains a pending attempt when its receipt lookup fails after the deadline', async () => {
    const inputs = adopted(quote().amountSats)
    const pending = { txid: 'ark-txid', inputs }
    const error = new Error('Arkade receipt lookup unavailable')
    const onTickError = vi.fn()
    const { store, deps, service } = await build({
      now: () => quote().refundLocktime,
      submitArkadeClaim: vi.fn().mockRejectedValue(error),
      onTickError,
    })
    deps.arkade.hasCompetingClaim = vi.fn()
    try {
      const saved = JSON.stringify({ collateral: inputs, collected: [], pending, unrolled: {} })
      await store.transition('swap-1', 'quoted', 'claiming', { preimage: 'ab'.repeat(32), claim_progress: saved })
      await expect(service.tick('swap-1')).resolves.toMatchObject({ state: 'claiming', claimProgress: saved })
      expect(onTickError).toHaveBeenCalledWith('swap-1', error)
      expect(deps.arkade.hasCompetingClaim).not.toHaveBeenCalled()
    } finally {
      await store.close()
    }
  })

  it.each([
    ['is not visible', null],
    ['lookup fails', new Error('Arkade checkpoint unavailable')],
  ])('reconciles a confirmed Bitcoin recovery when the Arkade receipt %s', async (_label, error) => {
    const input = adopted(quote().amountSats)[0]!
    const record = { txid: 'l1-txid', tx: null, feeRate: 1, broadcastAt: NOW, cpfpTxid: null }
    const claimUnrolled = vi.fn().mockResolvedValue({ kind: 'confirmed', record })
    const onTickError = vi.fn()
    const { store, deps, service } = await build({
      now: () => quote().refundLocktime,
      submitArkadeClaim: error === null ? async () => null : vi.fn().mockRejectedValue(error),
      onTickError,
    })
    deps.arkade.findLockupOutpoints = vi.fn()
    deps.arkade.claimUnrolled = claimUnrolled
    try {
      await store.transition('swap-1', 'quoted', 'claiming', {
        preimage: 'ab'.repeat(32),
        claim_progress: JSON.stringify({
          collateral: [input],
          collected: [],
          pending: { txid: 'ark-txid', inputs: [input] },
          unrolled: { [`${input.txid}:${input.vout}`]: { input, record } },
        }),
      })
      const row = await service.tick('swap-1')
      expect(row.state).toBe('claimed')
      expect(JSON.parse(row.claimProgress!)).toMatchObject({ collected: [input], pending: null })
      expect(deps.arkade.findLockupOutpoints).not.toHaveBeenCalled()
      if (error !== null) expect(onTickError).toHaveBeenCalledWith('swap-1', error)
    } finally {
      await store.close()
    }
  })

  it('resumes recorded collection after reopening SQLite and completes when the remainder arrives', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'evm-send-'))
    const path = join(dir, 'swaps.db')
    let store = await EvmSendSwapStore.open(path, () => NOW)
    const first = { txid: 'first-claim', inputs: [{ txid: 'aa'.repeat(32), vout: 0, value: 20_000 }] }
    const second = { txid: 'second-claim', inputs: [{ txid: 'aa'.repeat(32), vout: 1, value: 30_000 }] }
    try {
      await store.insertQuote(quote())
      await store.transition('swap-1', 'quoted', 'claiming', { preimage: 'ab'.repeat(32) })
      const { deps, service } = await build({
        store,
        submitArkadeClaim: vi
          .fn<EvmSendServiceDeps['submitArkadeClaim']>()
          .mockImplementationOnce(async (_row, _p, prepare) => {
            await prepare(first)
            throw new Error('claim acknowledgement unavailable')
          }),
      })
      await expect(service.tick('swap-1')).rejects.toThrow('acknowledgement unavailable')
      await store.close()
      store = await EvmSendSwapStore.open(path, () => NOW)
      const submitArkadeClaim = vi
        .fn<EvmSendServiceDeps['submitArkadeClaim']>()
        .mockImplementationOnce(async (row) => {
          expect(JSON.parse(row.claimProgress!)).toMatchObject({ collected: [], pending: first })
          return first.txid
        })
        .mockResolvedValueOnce(null)
        .mockImplementationOnce(async (_row, _p, prepare) => {
          await prepare(second)
          return second.txid
        })
      const resumed = new EvmSendSwapService({ ...deps, store, submitArkadeClaim })
      await expect(resumed.tick('swap-1')).resolves.toMatchObject({ state: 'claiming', claimArkTxid: first.txid })
      await expect(resumed.tick('swap-1')).resolves.toMatchObject({ state: 'claimed', claimArkTxid: second.txid })
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('counts an adopted output once its Bitcoin claim confirms', async () => {
    const input = { txid: 'cc'.repeat(32), vout: 0, value: quote().amountSats }
    const record = { txid: 'l1-txid', tx: null, feeRate: 1, broadcastAt: NOW, cpfpTxid: null }
    const claimUnrolled = vi.fn().mockResolvedValueOnce({ kind: 'pending', record })
    const fixture = await build({ submitArkadeClaim: async () => null })
    const { store, deps } = fixture
    deps.arkade.findLockupOutpoints = async () => [{ ...input, spent: false, unrolled: true }]
    deps.arkade.claimUnrolled = claimUnrolled
    try {
      await store.transition('swap-1', 'quoted', 'locking_evm', {
        claim_progress: JSON.stringify({ collateral: [input], collected: [], pending: null, unrolled: {} }),
      })
      await store.transition('swap-1', 'locking_evm', 'claiming', { preimage: 'ab'.repeat(32) })
      await expect(fixture.service.tick('swap-1')).resolves.toMatchObject({ state: 'claiming' })
      claimUnrolled.mockResolvedValueOnce({ kind: 'confirmed', record })
      await expect(fixture.service.tick('swap-1')).resolves.toMatchObject({ state: 'claimed' })
      expect(claimUnrolled.mock.calls[1]?.[2]).toEqual(record)
    } finally {
      await store.close()
    }
  })
})

describe('tickAll', () => {
  it('coalesces overlapping sweeps until the active rows finish', async () => {
    let release!: () => void
    let entered!: () => void
    const blocked = new Promise<void>((resolve) => (release = resolve))
    const started = new Promise<void>((resolve) => (entered = resolve))
    const { store, service } = await build({
      eligibleArkadeCollateral: async () => {
        entered()
        await blocked
        return []
      },
    })
    const findLive = vi.spyOn(store, 'findLive')
    const first = service.tickAll()
    try {
      await started
      const second = service.tickAll()
      expect(second).toBe(first)
      expect(findLive).toHaveBeenCalledOnce()
    } finally {
      release()
      await first
      await store.close()
    }
  })

  it('allows a new sweep after a store read rejects', async () => {
    const { store, service } = await build({ eligibleArkadeCollateral: async () => [] })
    vi.spyOn(store, 'findLive').mockRejectedValueOnce(new Error('store unavailable'))
    try {
      await expect(service.tickAll()).rejects.toThrow('store unavailable')
      await expect(service.tickAll()).resolves.toHaveLength(1)
    } finally {
      await store.close()
    }
  })

  it('does not let one failing row stop the others', async () => {
    // Shared loop with every other corridor: one stuck swap taking the sweep
    // down would stall all of them.
    const { store, deps } = await build()
    await store.insertQuote({ ...quote(), id: 'swap-2', paymentHash: 'bb'.repeat(32), rfqId: 'rfq-2' })
    let calls = 0
    const service = new EvmSendSwapService({
      ...deps,
      broadcast: vi.fn().mockImplementation(async () => {
        calls += 1
        if (calls === 1) throw new Error('rpc down')
        return '0xtx'
      }),
      onTickError: () => {},
    })
    const rows = await service.tickAll()
    expect(rows).toHaveLength(2)
    // The outcome, not the call count: the healthy row got its lock recorded
    // and the failing one did not. A raw total would encode how many
    // transactions a lock costs, which is `lockCalls`' business, not this
    // test's — it went from 2 to 3 the day the approval was added.
    expect((await store.get('swap-1')).evmLockTxid).toBe(null)
    expect((await store.get('swap-2')).evmLockTxid).toBe('0xtx')
    expect(calls).toBeGreaterThan(1)
  })
})

describe('concurrent EVM lock submissions', () => {
  const concurrent = async (over: Partial<EvmSendServiceDeps> = {}, failFirst = false) => {
    let release!: () => void
    let entered!: () => void
    const blocked = new Promise<void>((resolve) => (release = resolve))
    const started = new Promise<void>((resolve) => (entered = resolve))
    const sequence: string[] = []
    let allowance = 0n
    const { store, service } = await build({
      lockFor: (row) => ({ amount: BigInt(row.id.slice(-1)), timelock: TIMELOCK }) as never,
      evm: {
        allowance: async () => {
          sequence.push(`allowance:${allowance}`)
          return allowance
        },
        lockCalls: (lock: { amount: bigint }) => [
          { to: new Uint8Array(20), data: Uint8Array.of(Number(lock.amount), 0) },
          { to: new Uint8Array(20), data: Uint8Array.of(Number(lock.amount), 1) },
        ],
      } as unknown as EvmSendServiceDeps['evm'],
      broadcast: async (call) => {
        const [id, action] = call.data
        sequence.push(`${action === 0 ? 'approve' : 'lock'}:${id}`)
        if (id === 1 && action === 0) {
          entered()
          await blocked
          if (failFirst) throw new Error('rpc unavailable')
        }
        if (action === 1) allowance = 9n
        return `tx-${id}-${action}`
      },
      ...over,
    })
    await store.insertQuote({ ...quote(), id: 'swap-2', paymentHash: 'ab'.repeat(32), rfqId: 'rfq-2' })
    return { store, service, sequence, release, started }
  }

  it('keeps a watcher tick from interleaving another row between approval and lock', async () => {
    const h = await concurrent()
    const first = h.service.tickAll()
    let second: Promise<unknown> | undefined
    try {
      await h.started
      second = h.service.tick('swap-2')
      await new Promise((resolve) => setImmediate(resolve))
      expect([...h.sequence]).toEqual(['allowance:0', 'approve:1'])
      h.release()
      await Promise.all([first, second])
      expect(h.sequence).toEqual(['allowance:0', 'approve:1', 'lock:1', 'allowance:9', 'approve:2', 'lock:2'])
    } finally {
      h.release()
      await Promise.allSettled([first, second])
      await h.store.close()
    }
  })

  it('rechecks a queued row before committing an approval', async () => {
    const h = await concurrent()
    const first = h.service.tick('swap-1')
    let second: Promise<unknown> | undefined
    try {
      await h.started
      second = h.service.tick('swap-2')
      await new Promise((resolve) => setImmediate(resolve))
      await h.store.transition('swap-2', 'quoted', 'refused', { failure_reason: 'operator stopped the swap' })
      h.release()
      await Promise.all([first, second])
      expect(h.sequence).toEqual(['allowance:0', 'approve:1', 'lock:1'])
      expect((await h.store.get('swap-2')).evmLockTxid).toBeNull()
    } finally {
      h.release()
      await Promise.allSettled([first, second])
      await h.store.close()
    }
  })

  it('refuses a quote that expires while waiting to submit its lock', async () => {
    let now = NOW
    const h = await concurrent({ now: () => now })
    const first = h.service.tick('swap-1')
    let second: Promise<unknown> | undefined
    try {
      await h.started
      second = h.service.tick('swap-2')
      await new Promise((resolve) => setImmediate(resolve))
      now += 61
      h.release()
      await Promise.all([first, second])
      expect(h.sequence).toEqual(['allowance:0', 'approve:1'])
      expect(await h.store.get('swap-1')).toMatchObject({ state: 'refused', evmLockTxid: null })
      expect((await h.store.get('swap-2')).state).toBe('refused')
    } finally {
      h.release()
      await Promise.allSettled([first, second])
      await h.store.close()
    }
  })

  it('releases the submission queue when an earlier approval fails', async () => {
    const h = await concurrent({}, true)
    const first = h.service.tick('swap-1').catch((error: unknown) => error)
    let second: Promise<unknown> | undefined
    try {
      await h.started
      second = h.service.tick('swap-2')
      await new Promise((resolve) => setImmediate(resolve))
      h.release()
      expect(await first).toMatchObject({ message: 'rpc unavailable' })
      await second
      expect(h.sequence).toEqual(['allowance:0', 'approve:1', 'allowance:0', 'approve:2', 'lock:2'])
      expect((await h.store.get('swap-2')).evmLockTxid).toBe('tx-2-1')
    } finally {
      h.release()
      await Promise.allSettled([first, second])
      await h.store.close()
    }
  })
})

/**
 * The send leg's depth gate had the same defect as the receive leg's:
 * `observe()` handed the planner the row's OWN `minConfirmations` back as the
 * observation, so `>= minConfirmations` was true the instant any block carried
 * the lock, whatever the operator configured.
 *
 * Less costly here than on the receive side — the lock is the solver's own, so
 * a reorg loses a swap rather than the sats — but the setting still read as
 * enforced while enforcing nothing, and a client watching the state advance
 * would see `awaiting_claim` on a lock that had not settled.
 */
describe('the solver`s own lock must be BURIED before the swap advances', () => {
  const deepRow = { ...quote(), id: 'deep', paymentHash: 'dd'.repeat(32), minConfirmations: 12, rfqId: 'rfq-deep' }

  it('does not advance while the lock is not deep enough', async () => {
    const { store, service } = await build({
      evm: {
        isLocked: vi.fn().mockResolvedValue(true),
        // Not there 12 blocks ago.
        isLockedAt: vi.fn().mockResolvedValue(false),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        findClaimPreimage: vi.fn().mockResolvedValue(null),
        allowance: vi.fn().mockResolvedValue(0n),
        lockCalls: vi.fn().mockReturnValue([]),
      } as never,
    })
    await store.insertQuote(deepRow)
    await store.transition('deep', 'quoted', 'locking_evm')
    await service.tick('deep')
    expect((await store.get('deep')).state).toBe('locking_evm')
  })

  it('advances once the lock is proven that deep', async () => {
    const { store, service } = await build({
      evm: {
        isLocked: vi.fn().mockResolvedValue(true),
        isLockedAt: vi.fn().mockResolvedValue(true),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        findClaimPreimage: vi.fn().mockResolvedValue(null),
        allowance: vi.fn().mockResolvedValue(0n),
        lockCalls: vi.fn().mockReturnValue([]),
      } as never,
    })
    await store.insertQuote(deepRow)
    await store.transition('deep', 'quoted', 'locking_evm')
    await service.tick('deep')
    expect((await store.get('deep')).state).toBe('awaiting_claim')
  })
})

/** A revert leaves no lock, so only the receipt separates it from pending. */
describe('a lock transaction that reverted is not a lock that has not landed', () => {
  const revertedRow = async (over: Partial<EvmSendServiceDeps> = {}) => {
    const built = await build({
      evm: {
        isLocked: vi.fn().mockResolvedValue(false),
        isLockedAt: vi.fn().mockResolvedValue(false),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        findClaimPreimage: vi.fn().mockResolvedValue(null),
        transactionOutcome: vi.fn().mockResolvedValue('reverted'),
        refundCall: vi.fn().mockReturnValue({ to: new Uint8Array(20), data: new Uint8Array(4) }),
      } as never,
      ...over,
    })
    await built.store.transition('swap-1', 'quoted', 'locking_evm', { evm_lock_txid: '0xlock' })
    return built
  }

  it('stops on the revert instead of waiting out evmTimeout', async () => {
    const { store, service } = await revertedRow()
    await service.tick('swap-1')
    const row = await store.get('swap-1')
    expect(row.state).toBe('stuck')
    expect(row.failureReason).toMatch(/revert/i)
  })

  it('reads the receipt for the txid the row recorded', async () => {
    const transactionOutcome = vi.fn().mockResolvedValue('reverted')
    const { service } = await revertedRow({
      evm: {
        isLocked: vi.fn().mockResolvedValue(false),
        isLockedAt: vi.fn().mockResolvedValue(false),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        findClaimPreimage: vi.fn().mockResolvedValue(null),
        transactionOutcome,
      } as never,
    })
    await service.tick('swap-1')
    expect(transactionOutcome).toHaveBeenCalledWith('0xlock')
  })

  it('never broadcasts a refund for a lock that was never created', async () => {
    const broadcast = vi.fn().mockResolvedValue('0xrefund')
    const { store, service } = await revertedRow({
      broadcast,
      blockHeight: vi.fn().mockResolvedValue(21_000_000),
      timelockHeight: vi.fn().mockResolvedValue(21_000_000),
    })
    await service.tick('swap-1')
    expect(broadcast).not.toHaveBeenCalled()
    expect((await store.get('swap-1')).evmRefundTxid).toBeNull()
  })

  it('keeps waiting while the node cannot say yet', async () => {
    const { store, service } = await revertedRow({
      evm: {
        isLocked: vi.fn().mockResolvedValue(false),
        isLockedAt: vi.fn().mockResolvedValue(false),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        findClaimPreimage: vi.fn().mockResolvedValue(null),
        transactionOutcome: vi.fn().mockResolvedValue('pending'),
      } as never,
    })
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('locking_evm')
  })

  it('does not read a receipt it has no txid for', async () => {
    const transactionOutcome = vi.fn().mockResolvedValue('reverted')
    const { store, service } = await build({
      evm: {
        isLocked: vi.fn().mockResolvedValue(false),
        isLockedAt: vi.fn().mockResolvedValue(false),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        findClaimPreimage: vi.fn().mockResolvedValue(null),
        transactionOutcome,
      } as never,
    })
    await store.transition('swap-1', 'quoted', 'locking_evm')
    await service.tick('swap-1')
    expect(transactionOutcome).not.toHaveBeenCalled()
    expect((await store.get('swap-1')).state).toBe('locking_evm')
  })

  it('treats a receipt the node refuses to serve as no answer, not as a revert', async () => {
    const errors: unknown[] = []
    const { store, service } = await revertedRow({
      evm: {
        isLocked: vi.fn().mockResolvedValue(false),
        isLockedAt: vi.fn().mockResolvedValue(false),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        findClaimPreimage: vi.fn().mockResolvedValue(null),
        transactionOutcome: vi.fn().mockRejectedValue(new Error('rpc down')),
      } as never,
      onTickError: (_id, error) => void errors.push(error),
    })
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('locking_evm')
    expect(errors, 'the failed receipt read never reached the operator log').toHaveLength(1)
  })
})

describe('provider recovery without an EVM lock', () => {
  it('hands recovery to the adapter, then quarantines without triggering a client refund', async () => {
    const q = quote()
    const ensure = vi.fn().mockResolvedValue({})
    const { store, service } = await build({
      payoutFunding: { identity: 'test-provider', ensure } as never,
      lockFor: vi.fn().mockReturnValue({
        amount: BigInt(q.evmAmount),
        tokenAddress: Uint8Array.from(Buffer.from(q.tokenAddress.slice(2), 'hex')),
        preimageHash: Uint8Array.from(Buffer.from(q.paymentHash, 'hex')),
        claimAddress: Uint8Array.from(Buffer.from(q.evmClaimAddress.slice(2), 'hex')),
        refundAddress: Uint8Array.from(Buffer.from(q.evmRefundAddress.slice(2), 'hex')),
        timelock: BigInt(q.evmTimeout),
      }),
      blockHeight: vi.fn().mockResolvedValue(q.evmTimeout),
      timelockHeight: vi.fn().mockResolvedValue(q.evmTimeout),
    })
    await store.transition('swap-1', 'quoted', 'locking_evm')

    await service.tick('swap-1')

    expect(ensure).toHaveBeenCalledWith(expect.anything(), 'recover')
    expect((await store.get('swap-1')).state).toBe('stuck')
    expect(await store.committedSats()).toBe(0)
    expect(await store.findRefundable()).toEqual([])
    expect((await store.findClosedOverLock(1_800_000_000)).map((row) => row.id)).toEqual(['swap-1'])
  })
})

/** `refunded` is the word over the money; only a mined refund earns it. */
describe('a refund that was broadcast is not a refund that landed', () => {
  const REFUND_TXID = '0xrefund'

  /** A row at `awaiting_claim` with the timeout matured — one tick from `refund_evm`. */
  const dueForRefund = async (evm: Record<string, unknown>, over: Partial<EvmSendServiceDeps> = {}) => {
    const built = await build({
      evm: {
        isLockedAt: vi.fn().mockResolvedValue(true),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        findClaimPreimage: vi.fn().mockResolvedValue(null),
        findRefund: vi.fn().mockResolvedValue(false),
        refundCall: vi.fn().mockReturnValue({ to: new Uint8Array(20), data: new Uint8Array(4) }),
        ...evm,
      } as never,
      blockHeight: vi.fn().mockResolvedValue(21_000_000),
      timelockHeight: vi.fn().mockResolvedValue(21_000_000),
      broadcast: vi.fn().mockResolvedValue(REFUND_TXID),
      ...over,
    })
    await built.store.transition('swap-1', 'quoted', 'locking_evm', { evm_lock_txid: '0xlock' })
    await built.store.transition('swap-1', 'locking_evm', 'awaiting_claim')
    return built
  }

  it('records the txid without closing the books', async () => {
    // THE FINDING: terminal is what makes it unrecoverable, because the sweep
    // stops returning the row and a later revert is never noticed.
    const { store, service } = await dueForRefund({
      isLocked: vi.fn().mockResolvedValue(true),
      transactionOutcome: vi.fn().mockResolvedValue('pending'),
    })
    await service.tick('swap-1')
    const row = await store.get('swap-1')
    expect(row.state).toBe('refunding_evm')
    expect(row.evmRefundTxid).toBe(REFUND_TXID)
  })

  it('stays live and exposed while the receipt is pending', async () => {
    const { store, service } = await dueForRefund({
      isLocked: vi.fn().mockResolvedValue(true),
      transactionOutcome: vi.fn().mockResolvedValue('pending'),
    })
    await service.tick('swap-1')
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('refunding_evm')
    expect((await store.findLive()).map((r) => r.id)).toContain('swap-1')
  })

  it('reaches `refunded` once the receipt says the refund mined', async () => {
    const transactionOutcome = vi.fn().mockResolvedValue('pending')
    const { store, service } = await dueForRefund({
      isLocked: vi.fn().mockResolvedValue(true),
      transactionOutcome,
    })
    await service.tick('swap-1')
    transactionOutcome.mockResolvedValue('success')
    await service.tick('swap-1')
    expect(transactionOutcome).toHaveBeenCalledWith(REFUND_TXID)
    expect((await store.get('swap-1')).state).toBe('refunded')
  })

  it('never says `refunded` when the client claimed the tokens instead', async () => {
    const transactionOutcome = vi.fn().mockResolvedValue('pending')
    const findClaimPreimage = vi.fn().mockResolvedValue(null)
    const { store, service } = await dueForRefund({
      isLocked: vi.fn().mockResolvedValue(true),
      findClaimPreimage,
      transactionOutcome,
    })
    await service.tick('swap-1')
    transactionOutcome.mockResolvedValue('reverted')
    findClaimPreimage.mockResolvedValue(Uint8Array.from(Buffer.from('cd'.repeat(32), 'hex')))
    await service.tick('swap-1')
    const row = await store.get('swap-1')
    expect(row.state, 'the reverted refund was recorded as money returned').toBe('claimed')
    expect(row.preimage).toBe('cd'.repeat(32))
  })

  it('does not page when the revert was a claim its scan has not caught up with', async () => {
    const transactionOutcome = vi.fn().mockResolvedValue('pending')
    const { store, service } = await dueForRefund({
      isLocked: vi.fn().mockResolvedValue(false),
      transactionOutcome,
    })
    await service.tick('swap-1')
    transactionOutcome.mockResolvedValue('reverted')
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('refunding_evm')
  })

  it('sticks when the revert left the lock still funded', async () => {
    const transactionOutcome = vi.fn().mockResolvedValue('pending')
    const { store, service } = await dueForRefund({
      isLocked: vi.fn().mockResolvedValue(true),
      transactionOutcome,
    })
    await service.tick('swap-1')
    transactionOutcome.mockResolvedValue('reverted')
    await service.tick('swap-1')
    const row = await store.get('swap-1')
    expect(row.state).toBe('stuck')
    expect(row.failureReason).toMatch(/revert/i)
  })

  it('treats a receipt the node refuses to serve as no answer', async () => {
    const errors: unknown[] = []
    const transactionOutcome = vi.fn().mockResolvedValue('pending')
    const { store, service } = await dueForRefund(
      { isLocked: vi.fn().mockResolvedValue(true), transactionOutcome },
      { onTickError: (_id, error) => void errors.push(error) },
    )
    await service.tick('swap-1')
    transactionOutcome.mockRejectedValue(new Error('rpc down'))
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('refunding_evm')
    expect(errors, 'the failed receipt read never reached the operator log').toHaveLength(1)
  })

  it('does not read a receipt it has no txid for', async () => {
    // The crash window between the broadcast and the patch.
    const transactionOutcome = vi.fn().mockResolvedValue('success')
    const { store, service } = await dueForRefund({
      isLocked: vi.fn().mockResolvedValue(true),
      transactionOutcome,
    })
    await store.transition('swap-1', 'awaiting_claim', 'refunding_evm')
    await service.tick('swap-1')
    expect(transactionOutcome).not.toHaveBeenCalled()
    expect((await store.get('swap-1')).state).toBe('refunding_evm')
  })

  it('re-sends a refund the row never recorded, so a late lock is still taken back', async () => {
    const transactionOutcome = vi.fn().mockResolvedValue('pending')
    const { store, service, deps } = await dueForRefund({
      isLocked: vi.fn().mockResolvedValue(true),
      transactionOutcome,
    })
    await store.transition('swap-1', 'awaiting_claim', 'refunding_evm')
    await service.tick('swap-1')
    const row = await store.get('swap-1')
    expect(row.state).toBe('refunding_evm')
    expect(row.evmRefundTxid, 'the stranded refund was never re-sent').toBe(REFUND_TXID)
    expect(deps.broadcast).toHaveBeenCalledTimes(1)
    expect(
      (await store.history('swap-1')).filter((e) => e.from === 'refunding_evm'),
      'the resend logged a move the row never made',
    ).toHaveLength(0)
  })

  it('re-sends once and then waits on the receipt it now has', async () => {
    const transactionOutcome = vi.fn().mockResolvedValue('pending')
    const { store, service, deps } = await dueForRefund({
      isLocked: vi.fn().mockResolvedValue(true),
      transactionOutcome,
    })
    await store.transition('swap-1', 'awaiting_claim', 'refunding_evm')
    await service.tick('swap-1')
    await service.tick('swap-1')
    expect(deps.broadcast, 'the resend fired again over a refund already on record').toHaveBeenCalledTimes(1)
    expect((await store.get('swap-1')).state).toBe('refunding_evm')
  })

  it('sends nothing when the lock is gone, so a claimed swap is not chased', async () => {
    const { store, service, deps } = await dueForRefund({
      isLocked: vi.fn().mockResolvedValue(false),
      transactionOutcome: vi.fn().mockResolvedValue('pending'),
    })
    await store.transition('swap-1', 'awaiting_claim', 'refunding_evm')
    await service.tick('swap-1')
    expect(deps.broadcast).not.toHaveBeenCalled()
    expect((await store.get('swap-1')).evmRefundTxid).toBeNull()
  })

  it('reports a resend that lost the claim, so a double send leaves a trace', async () => {
    const errors: unknown[] = []
    const built = await dueForRefund(
      { isLocked: vi.fn().mockResolvedValue(true), transactionOutcome: vi.fn().mockResolvedValue('pending') },
      { onTickError: (_id, error) => void errors.push(error) },
    )
    const { store, service } = built
    await store.transition('swap-1', 'awaiting_claim', 'refunding_evm')
    // A second instance records its own txid while our broadcast is in flight.
    built.deps.broadcast = vi.fn(async () => {
      await store.claimRefundTxid('swap-1', 'other-instance')
      return REFUND_TXID
    })
    await service.tick('swap-1')
    expect((await store.get('swap-1')).evmRefundTxid, 'the loser overwrote the recorded txid').toBe('other-instance')
    expect(errors, 'the lost claim left no trace of the second broadcast').toHaveLength(1)
  })

  it('stops asking once the row has left refunding_evm', async () => {
    // The rescue path leaves a refund txid on a row no branch will read it for.
    const transactionOutcome = vi.fn().mockResolvedValue('reverted')
    const { store, service } = await dueForRefund({
      isLocked: vi.fn().mockResolvedValue(false),
      transactionOutcome,
    })
    await store.transition('swap-1', 'awaiting_claim', 'refunding_evm', { evm_refund_txid: REFUND_TXID })
    await store.transition('swap-1', 'refunding_evm', 'claiming', { preimage: 'cd'.repeat(32) })
    await service.tick('swap-1')
    expect(transactionOutcome).not.toHaveBeenCalled()
    expect((await store.get('swap-1')).state).toBe('claimed')
  })
})

/** #36: which refund the row WROTE DOWN is not which one mined. */
describe('a row holding the losing refund txid still reaches `refunded`', () => {
  const REFUND_TXID = '0xrefund'

  const recordedTheLoser = async (evm: Record<string, unknown>, over: Partial<EvmSendServiceDeps> = {}) => {
    const built = await build({
      evm: {
        isLockedAt: vi.fn().mockResolvedValue(true),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        findClaimPreimage: vi.fn().mockResolvedValue(null),
        findRefund: vi.fn().mockResolvedValue(false),
        // The sibling refund won and emptied the lock; the recorded one did not.
        isLocked: vi.fn().mockResolvedValue(false),
        refundCall: vi.fn().mockReturnValue({ to: new Uint8Array(20), data: new Uint8Array(4) }),
        ...evm,
      } as never,
      blockHeight: vi.fn().mockResolvedValue(21_000_000),
      timelockHeight: vi.fn().mockResolvedValue(21_000_000),
      ...over,
    })
    await built.store.transition('swap-1', 'quoted', 'locking_evm', { evm_lock_txid: '0xlock' })
    await built.store.transition('swap-1', 'locking_evm', 'awaiting_claim')
    await built.store.transition('swap-1', 'awaiting_claim', 'refunding_evm', { evm_refund_txid: REFUND_TXID })
    return built
  }

  for (const outcome of ['reverted', 'pending'] as const) {
    it(`closes the books over a recorded refund that is ${outcome}`, async () => {
      const { store, service } = await recordedTheLoser({
        transactionOutcome: vi.fn().mockResolvedValue(outcome),
        findRefund: vi.fn().mockResolvedValue(true),
      })
      await service.tick('swap-1')
      expect((await store.get('swap-1')).state).toBe('refunded')
    })

    it(`waits, as it does today, while no refund is proven and the recorded one is ${outcome}`, async () => {
      const { store, service } = await recordedTheLoser({
        transactionOutcome: vi.fn().mockResolvedValue(outcome),
      })
      await service.tick('swap-1')
      expect((await store.get('swap-1')).state).toBe('refunding_evm')
    })
  }

  it('waits rather than closing the books when the scan cannot run', async () => {
    // THE trap this fix had to avoid: a provider that caps `eth_getLogs`
    // throws every tick, and "refunded" there buries a lock the CLIENT claimed.
    const errors: unknown[] = []
    const { store, service } = await recordedTheLoser(
      {
        transactionOutcome: vi.fn().mockResolvedValue('reverted'),
        findRefund: vi.fn().mockRejectedValue(new Error('query returned more than 10000 results')),
      },
      { onTickError: (_id, error) => void errors.push(error) },
    )
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('refunding_evm')
    expect(errors, 'the failed scan never reached the operator log').toHaveLength(1)
  })

  it('yields to a preimage rather than recording a refund that cannot also be true', async () => {
    const { store, service } = await recordedTheLoser({
      transactionOutcome: vi.fn().mockResolvedValue('reverted'),
      findRefund: vi.fn().mockResolvedValue(true),
      findClaimPreimage: vi.fn().mockResolvedValue(Uint8Array.from(Buffer.from('cd'.repeat(32), 'hex'))),
    })
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('claimed')
  })

  it('does not scan for a refund from any other state', async () => {
    const findRefund = vi.fn().mockResolvedValue(true)
    const { store, service } = await recordedTheLoser({ findRefund })
    await store.transition('swap-1', 'refunding_evm', 'claiming', { preimage: 'cd'.repeat(32) })
    await service.tick('swap-1')
    expect(findRefund).not.toHaveBeenCalled()
    expect((await store.get('swap-1')).state).toBe('claimed')
  })
})

describe('the lock call is never optional', () => {
  it('refuses to record an empty lock id when lockCalls returns nothing', async () => {
    // Cannot happen while `lockCalls` always ends with the lock — but the
    // failure if it ever did is silent and expensive: the loop leaves `txid`
    // empty, the row records an EMPTY `evm_lock_txid`, and that reads
    // downstream as "we locked, and here is where" pointing at nothing. The
    // row is already `locking_evm` by then, so it would sit in the exposed
    // state naming a transaction that does not exist.
    const broadcast = vi.fn()
    const { store, service } = await build({
      evm: {
        isLocked: vi.fn().mockResolvedValue(false),
        isLockedAt: vi.fn().mockResolvedValue(true),
        blockTimestampAt: vi.fn().mockResolvedValue(0),
        findClaimPreimage: vi.fn().mockResolvedValue(null),
        allowance: vi.fn().mockResolvedValue(0n),
        lockCalls: vi.fn().mockReturnValue([]),
      } as never,
      broadcast,
      onTickError: () => {},
    })
    await seedState(store, 'swap-1', 'funded')
    // Loudly: the tick fails rather than recording a lock that is not there.
    await expect(service.tick('swap-1')).rejects.toThrow(/the lock call is never optional/)
    expect(broadcast).not.toHaveBeenCalled()
    expect((await store.get('swap-1')).evmLockTxid).toBeNull()
  })
})

describe('refundSweep', () => {
  const sweepableArkade = (over: Record<string, unknown> = {}) =>
    ({
      findLockups: vi.fn().mockResolvedValue([{ txid: 'aa'.repeat(32), vout: 0, value: 50_000 }]),
      lockupProvablySpent: vi.fn().mockResolvedValue(false),
      refund: vi.fn().mockResolvedValue('ark-refund-txid'),
      ...over,
    }) as unknown as EvmSendServiceDeps['arkade']

  it('pushes the non-interactive refund for a refused row with funds at the script', async () => {
    const { store, service } = await build({ arkade: sweepableArkade() })
    await store.transition('swap-1', 'quoted', 'refused')

    const pushed = await service.refundSweep()
    expect(pushed).toEqual(['swap-1'])
    const row = await store.get('swap-1')
    expect(row.refundOutcome).toBe('pushed')
    expect(row.refundArkTxid).toBe('ark-refund-txid')
  })

  it('keeps a row refundable when one spend could not take every output', async () => {
    const many = Array.from({ length: 17 }, (_, i) => ({ txid: String(i).padStart(64, '0'), vout: 0, value: 100 }))
    const { store, service } = await build({
      arkade: sweepableArkade({ findLockups: vi.fn().mockResolvedValue(many) }),
    })
    await store.transition('swap-1', 'quoted', 'refused')

    expect(await service.refundSweep()).toEqual(['swap-1'])
    const row = await store.get('swap-1')
    expect(row.refundOutcome).toBeNull()
    expect(row.refundArkTxid).toBe('ark-refund-txid')
    expect((await store.findRefundable()).map((r) => r.id)).toEqual(['swap-1'])
  })

  it('keeps looking when the script reads empty and nothing proves a spend', async () => {
    // One empty read is NOT evidence of a spend — recording "external" on it
    // would report a refunded swap whose sats still sit at the script.
    const { store, service } = await build({
      arkade: sweepableArkade({ findLockups: vi.fn().mockResolvedValue([]) }),
    })
    await store.transition('swap-1', 'quoted', 'refused')

    expect(await service.refundSweep()).toEqual([])
    const row = await store.get('swap-1')
    expect(row.refundOutcome).toBeNull()
    expect(row.refundArkTxid).toBeNull()
  })

  it('records an external spend only on proof', async () => {
    const { store, service } = await build({
      arkade: sweepableArkade({
        findLockups: vi.fn().mockResolvedValue([]),
        lockupProvablySpent: vi.fn().mockResolvedValue(true),
      }),
    })
    await store.transition('swap-1', 'quoted', 'refused')

    expect(await service.refundSweep()).toEqual([])
    const row = await store.get('swap-1')
    expect(row.refundOutcome).toBe('external')
    expect(row.refundArkTxid).toBeNull()
  })

  it('does not touch rows that are not refused', async () => {
    const { service } = await build({ arkade: sweepableArkade() })
    // swap-1 is still `quoted` — the sweep must leave it alone.
    expect(await service.refundSweep()).toEqual([])
  })
})

describe('a lock that lands after the books closed', () => {
  const PREIMAGE = new Uint8Array(32).fill(0x7b)

  const closedOverLock = async (over: Partial<EvmSendServiceDeps> = {}) => {
    const onTickError = vi.fn()
    const evm = {
      isLocked: vi.fn().mockResolvedValue(false),
      findClaimPreimage: vi.fn().mockResolvedValue(null),
      findRefund: vi.fn().mockResolvedValue(false),
      transactionOutcome: vi.fn().mockResolvedValue('pending'),
      ...((over.evm ?? {}) as object),
    }
    const built = await build({
      blockHeight: vi.fn().mockResolvedValue(21_000_000),
      timelockHeight: vi.fn().mockResolvedValue(21_000_000),
      onTickError,
      ...over,
      evm: evm as unknown as EvmSendServiceDeps['evm'],
    })
    await built.store.transition('swap-1', 'quoted', 'locking_evm')
    await built.service.tickAll()
    expect((await built.store.get('swap-1')).state).toBe('refunding_evm')

    evm.transactionOutcome.mockResolvedValue('reverted')
    evm.isLocked.mockResolvedValue(true)
    await built.service.tickAll()
    expect((await built.store.get('swap-1')).state).toBe('stuck')

    return { ...built, evm, onTickError }
  }

  it('persists the preimage the client revealed and says so', async () => {
    const { store, service, evm, onTickError } = await closedOverLock()
    evm.isLocked.mockResolvedValue(false)
    evm.findClaimPreimage.mockResolvedValue(PREIMAGE)

    await service.tickAll()

    expect((await store.get('swap-1')).preimage).toBe('7b'.repeat(32))
    expect(onTickError.mock.calls.at(-1)?.[1].message).toContain('claimed the ERC20 after this row was closed')
    await store.close()
  })

  it('reports a still-funded late lock once, not once per sweep', async () => {
    const { store, service, onTickError } = await closedOverLock()

    await service.tickAll()
    await service.tickAll()

    expect(onTickError).toHaveBeenCalledTimes(1)
    expect(onTickError.mock.calls[0]?.[1].message).toContain('the ERC20 lock is funded on a closed row')
    await store.close()
  })

  it('alerts but never invents a preimage when late-lock proof hits a verification bound', async () => {
    const { store, service, evm, onTickError } = await closedOverLock()
    const proofError = new EvmClaimVerificationError('ambiguous claim trace')
    evm.findClaimPreimage.mockRejectedValue(proofError)
    onTickError.mockClear()

    await service.tickAll()

    const row = await store.get('swap-1')
    expect(row.state).toBe('stuck')
    expect(row.preimage).toBeNull()
    expect(onTickError).toHaveBeenCalledWith('swap-1', proofError)
    await store.close()
  })

  it('stops watching once the client can take its sats back', async () => {
    const { store, service, evm, onTickError } = await closedOverLock({
      now: () => NOW + 86_400,
    })
    evm.isLocked.mockClear()

    await service.tickAll()

    expect(evm.isLocked).not.toHaveBeenCalled()
    expect(onTickError).not.toHaveBeenCalled()
    await store.close()
  })

  it('scans a still-pending lock from the row`s creation height, not from genesis', async () => {
    const { store, service, evm } = await closedOverLock({
      evm: { transactionBlock: vi.fn().mockResolvedValue(null) } as never,
    })
    await store.patch('swap-1', { evm_lock_txid: '0xlock' })
    evm.findClaimPreimage.mockClear()

    await service.tickAll()

    expect(evm.findClaimPreimage).toHaveBeenCalledWith(expect.anything(), 20_999_999n, {
      minConfirmations: 1,
      minAgeSeconds: 0,
      nowSeconds: NOW,
    })
    await store.close()
  })

  it('leaves a row that never reached a lock call alone', async () => {
    const isLocked = vi.fn().mockResolvedValue(true)
    const { store, service } = await build({ evm: { isLocked } as unknown as EvmSendServiceDeps['evm'] })
    await store.transition('swap-1', 'quoted', 'stuck')

    await service.tickAll()

    expect(isLocked).not.toHaveBeenCalled()
    await store.close()
  })

  const refundedOverLock = async () => {
    const onTickError = vi.fn()
    const evm = {
      isLocked: vi.fn().mockResolvedValue(false),
      findClaimPreimage: vi.fn().mockResolvedValue(null),
      findRefund: vi.fn().mockResolvedValue(false),
      transactionOutcome: vi.fn().mockResolvedValue('pending'),
    }
    const built = await build({
      blockHeight: vi.fn().mockResolvedValue(21_000_000),
      timelockHeight: vi.fn().mockResolvedValue(21_000_000),
      onTickError,
      evm: evm as unknown as EvmSendServiceDeps['evm'],
    })
    await built.store.transition('swap-1', 'quoted', 'locking_evm')
    await built.service.tickAll()
    expect((await built.store.get('swap-1')).state).toBe('refunding_evm')

    evm.transactionOutcome.mockResolvedValue('success')
    await built.service.tickAll()
    expect((await built.store.get('swap-1')).state).toBe('refunded')
    onTickError.mockClear()

    return { ...built, evm, onTickError }
  }

  it('reports a live lock under a refunded row, which the receipt alone cannot rule out', async () => {
    const { store, service, evm, onTickError } = await refundedOverLock()
    evm.isLocked.mockResolvedValue(true)

    await service.tickAll()

    expect(onTickError).toHaveBeenCalledTimes(1)
    expect(onTickError.mock.calls[0]?.[1].message).toContain('the ERC20 lock is funded on a closed row')
    await store.close()
  })

  it('leaves a refunded row whose lock is gone alone', async () => {
    const { store, service, onTickError } = await refundedOverLock()

    await service.tickAll()

    expect(onTickError).not.toHaveBeenCalled()
    await store.close()
  })
})

/** `findLockups` is `spendableOnly`, so `refundSweep` skips a swept lockup silently while it wedges float recovery — and reaching it costs a batch round. */
describe('refundSweptLockup on the EVM send corridor', () => {
  const SWEPT = [{ txid: 'ee'.repeat(32), vout: 0, value: 50_000 }]

  const refused = async () => {
    const refundSwept = vi.fn(async () => 'batch-txid')
    const { store, service, deps } = await build({})
    Object.assign(deps.arkade, {
      findLockups: async () => [],
      lockupProvablySpent: async () => false,
      findSweptLockups: async () => SWEPT,
      refundSwept,
    })
    await store.transition('swap-1', 'quoted', 'refused', { failure_reason: 'lockup timeout' })
    return { store, service, refundSwept }
  }

  it('refunds a refused row and records the outcome', async () => {
    const { store, service, refundSwept } = await refused()

    expect(await service.refundSweptLockup(quote().pkScript)).toEqual({
      swapId: 'swap-1',
      txid: 'batch-txid',
      recorded: true,
    })
    expect(refundSwept).toHaveBeenCalledOnce()
    const row = await store.get('swap-1')
    expect(row.refundOutcome).toBe('pushed')
    expect(row.refundArkTxid).toBe('batch-txid')
  })

  it('is not reachable from the unattended refund sweep', async () => {
    const { service, refundSwept } = await refused()
    expect(await service.refundSweep()).toEqual([])
    expect(refundSwept).not.toHaveBeenCalled()
  })

  it('answers null for a script no row of ours holds', async () => {
    const { service } = await refused()
    expect(await service.refundSweptLockup('5120' + '99'.repeat(32))).toBeNull()
  })
})
