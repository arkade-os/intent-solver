import { describe, it, expect, vi } from 'vitest'
import { evmSendArkadeDeps } from '@arkade-os/solver-corridors-evm/send/evmArkadeDeps.js'
import type { ArkadeOps } from '@arkade-os/solver-corridors/send/orchestrator.js'
import type { EvmSendSwapRow } from '@arkade-os/solver-corridors-evm/db/evmSendSwaps.js'

const NOW = 1_800_000_000
const CLAIM_BY = NOW + 1000
const row = {
  id: 'swap-1',
  pkScript: '5120' + 'ab'.repeat(32),
  amountSats: 100_000,
  refundLocktime: CLAIM_BY,
  claimProgress: null,
} as EvmSendSwapRow
const deposit = (value: number, vout = 0, expiresAt = CLAIM_BY + 3600) => ({
  txid: 'aa'.repeat(32),
  vout,
  value,
  expiresAt,
})

const opsWith = (over: Partial<ArkadeOps> = {}): ArkadeOps =>
  ({
    findLockups: vi.fn().mockResolvedValue([]),
    claimJournaled: vi
      .fn<NonNullable<ArkadeOps['claimJournaled']>>()
      .mockImplementation(async (_row, inputs, _p, save) => {
        const txid = 'ark-claim-txid'
        await save?.({ txid, inputs })
        return { txid, inputsActuallySubmitted: inputs }
      }),
    ...over,
  }) as unknown as ArkadeOps

describe('eligibleArkadeCollateral', () => {
  it('returns the actual eligible amount even before full funding', async () => {
    const ops = opsWith({ findLockups: vi.fn().mockResolvedValue([deposit(99_999)]) })
    expect(await evmSendArkadeDeps(ops).eligibleArkadeCollateral(row, CLAIM_BY)).toMatchObject([{ value: 99_999 }])
  })

  it('includes a single full-size output', async () => {
    const ops = opsWith({ findLockups: vi.fn().mockResolvedValue([deposit(100_000)]) })
    expect(await evmSendArkadeDeps(ops).eligibleArkadeCollateral(row, CLAIM_BY)).toHaveLength(1)
  })

  it('selects both eligible outputs', async () => {
    // A lockup can be funded by more than one payment. Reading outputs[0] would
    // leave a fully funded swap stuck at quoted forever.
    const ops = opsWith({ findLockups: vi.fn().mockResolvedValue([deposit(60_000), deposit(40_000, 1)]) })
    expect(await evmSendArkadeDeps(ops).eligibleArkadeCollateral(row, CLAIM_BY)).toHaveLength(2)
  })

  it('accepts an overpayment, since the quote already fixed what is owed', async () => {
    const ops = opsWith({ findLockups: vi.fn().mockResolvedValue([deposit(250_000)]) })
    expect(await evmSendArkadeDeps(ops).eligibleArkadeCollateral(row, CLAIM_BY)).toMatchObject([{ value: 250_000 }])
  })

  it('preserves the selected deposit value', async () => {
    // payoutSats is smaller (the fee came off). Measuring against it would call
    // an underfunded lockup funded and lock ERC20 against sats that never came.
    const underfunded = { ...row, payoutSats: 90_000 } as unknown as EvmSendSwapRow
    const ops = opsWith({ findLockups: vi.fn().mockResolvedValue([deposit(95_000)]) })
    expect(await evmSendArkadeDeps(ops).eligibleArkadeCollateral(underfunded, CLAIM_BY)).toMatchObject([
      { value: 95_000 },
    ])
  })

  it('rechecks the recorded collateral when more outputs are present', async () => {
    const { txid, vout, value } = deposit(100_000)
    const collateral = [{ txid, vout, value }]
    const recorded = {
      ...row,
      claimProgress: JSON.stringify({ collateral, collected: [], pending: null, unrolled: {} }),
    }
    const ops = opsWith({ findLockups: vi.fn().mockResolvedValue([deposit(100_000), deposit(200_000, 1)]) })
    expect(await evmSendArkadeDeps(ops).eligibleArkadeCollateral(recorded, CLAIM_BY)).toEqual(collateral)
  })
  it('only credits the selectable, asset-free outputs with enough time left', async () => {
    const usable = Array.from({ length: 16 }, (_, vout) => deposit(5000, vout))
    const soon = deposit(50_000, 16, CLAIM_BY + 60)
    const asset = { ...deposit(50_000, 17), assets: [{ assetId: 'aa', amount: 1n }] }
    const unknown = { ...deposit(50_000, 18), expiresAt: undefined }
    const ops = opsWith({
      findLockups: vi.fn().mockResolvedValue([...usable, soon, asset, unknown, deposit(4000, 19)]),
    })
    expect(await evmSendArkadeDeps(ops).eligibleArkadeCollateral(row, CLAIM_BY)).toMatchObject(
      usable.map(({ txid, vout, value }) => ({ txid, vout, value })),
    )
  })
})

describe('submitArkadeClaim', () => {
  it('waits on an empty read', async () => {
    const ops = opsWith({ findLockups: vi.fn().mockResolvedValue([]) })
    await expect(evmSendArkadeDeps(ops, () => NOW).submitArkadeClaim(row, 'ff'.repeat(32), vi.fn())).resolves.toBeNull()
    expect(ops.findLockups).toHaveBeenCalledWith(row.pkScript)
    expect(ops.claimJournaled).not.toHaveBeenCalled()
  })

  it('keeps the journaled attempt without dispatching if the write crosses the deadline', async () => {
    let now = NOW
    const txid = 'ark-claim-txid'
    const dispatch = vi.fn()
    const saved = vi.fn(async () => {
      await Promise.resolve()
      now = row.refundLocktime
    })
    const ops = opsWith({
      findLockups: vi.fn().mockResolvedValue([deposit(100_000)]),
      claimJournaled: async (_row, inputs, _preimage, prepare) => {
        await prepare({ txid, inputs })
        dispatch()
        return { txid, inputsActuallySubmitted: inputs }
      },
    })

    await expect(evmSendArkadeDeps(ops, () => now).submitArkadeClaim(row, 'ff'.repeat(32), saved)).rejects.toThrow(
      'Arkade claim deadline passed before submission',
    )
    expect(saved).toHaveBeenCalledOnce()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('claims against the covenant row rebuilt from the swap row, with the solver as receiver', async () => {
    const outputs = [deposit(100_000)]
    const ops = opsWith({ findLockups: vi.fn().mockResolvedValue(outputs) })
    const preimage = 'ff'.repeat(32)
    const save = vi.fn()
    expect(await evmSendArkadeDeps(ops, () => NOW).submitArkadeClaim(row, preimage, save)).toBe('ark-claim-txid')
    expect(save).toHaveBeenCalledWith({ txid: 'ark-claim-txid', inputs: outputs })
    const [covenantRow, passedOutputs, passedPreimage] = vi.mocked(ops.claimJournaled!).mock.calls[0]!
    expect(covenantRow.id).toBe('swap-1')
    expect(passedOutputs).toEqual(outputs)
    expect(passedPreimage).toBe(preimage)
  })

  it('passes the saved attempt with its current inputs to the wallet for a retry', async () => {
    const output = deposit(100_000, 0, NOW + 60)
    const { txid, vout, value } = output
    const pending = { txid: 'ark-claim-txid', inputs: [{ txid, vout, value }] }
    const recorded = {
      ...row,
      claimProgress: JSON.stringify({ collateral: pending.inputs, collected: [], pending, unrolled: {} }),
    }
    const ops = opsWith({ findLockups: vi.fn().mockResolvedValue([output]) })
    const save = vi.fn()

    await expect(evmSendArkadeDeps(ops, () => NOW).submitArkadeClaim(recorded, 'ff'.repeat(32), save)).resolves.toBe(
      pending.txid,
    )
    expect(ops.claimJournaled).toHaveBeenCalledWith(
      expect.anything(),
      [output],
      'ff'.repeat(32),
      expect.any(Function),
      pending,
    )
    expect(save).not.toHaveBeenCalled()
  })
})
