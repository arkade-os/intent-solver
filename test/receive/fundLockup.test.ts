import { describe, it, expect, vi } from 'vitest'
import { fundLockup, FundNotSubmittedError } from '@arkade-os/solver-corridors/receive/fundLockup.js'
import { createReservationLedger } from '@arkade-os/solver-arkade/arkade/reservations.js'
import { ArkError } from '@arkade-os/sdk'
import type { ArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'

const ADDRESS = 'tark1lockup'

const coin = (value: number) => ({
  txid: 'a'.repeat(64),
  vout: 0,
  value,
  virtualStatus: { state: 'settled' },
  expiresAt: new Date(Date.now() + 400 * 24 * 3600 * 1000),
})

interface Harness {
  ctx: ArkadeContext
  sendCalls: number
  selectedInputs: number
  reservations: ReturnType<typeof createReservationLedger>
}

const harness = (over: { spendable?: unknown; send?: () => Promise<string> } = {}): Harness => {
  const reservations = createReservationLedger()
  const state = { sendCalls: 0, selectedInputs: 0 }
  const ctx = {
    reservations,
    dustSats: 330n,
    vtxoMinSats: 330n,
    wallet: {
      arkProvider: {
        getInfo: async () => {
          throw new Error('funding must not refetch server info: dust is read at boot')
        },
      },
      getSpendableVtxos: vi.fn(async () => {
        if (typeof over.spendable === 'function') return (over.spendable as () => unknown[])()
        return over.spendable ?? [coin(50_000)]
      }),
      send: async (request: { selectedVtxos?: unknown[] }) => {
        state.sendCalls += 1
        state.selectedInputs = request.selectedVtxos?.length ?? 0
        return over.send ? over.send() : 'ark-txid'
      },
    },
  } as unknown as ArkadeContext
  return {
    ctx,
    reservations,
    get sendCalls() {
      return state.sendCalls
    },
    get selectedInputs() {
      return state.selectedInputs
    },
  } as Harness
}

/**
 * The contract the two receive orchestrators' funding leases are decided by:
 * `send()` is the submission boundary, and only failures strictly before it may
 * hand a lease back.
 */
describe('fundLockup — what it proves about submission', () => {
  it('refuses an unfundable selection as provably-unsubmitted, without calling send()', async () => {
    const h = harness({ spendable: [coin(100)] })

    const error = await fundLockup(h.ctx, ADDRESS, 50_000).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(FundNotSubmittedError)
    expect((error as Error).message).toMatch(/refusing to fund lockup of 50000 sats/)
    expect(h.sendCalls).toBe(0)
  })

  it('refuses sub-minimum change before submission', async () => {
    const h = harness({ spendable: [coin(50_111)] })

    const error = await fundLockup(h.ctx, ADDRESS, 50_000).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(FundNotSubmittedError)
    expect((error as Error).message).toContain('minimum_change_unavailable')
    expect(h.sendCalls).toBe(0)
  })

  it('submits an additional input when change needs topping up', async () => {
    const h = harness({ spendable: [coin(50_111), { ...coin(500), vout: 1 }] })

    await expect(fundLockup(h.ctx, ADDRESS, 50_000)).resolves.toBe('ark-txid')

    expect(h.sendCalls).toBe(1)
    expect(h.selectedInputs).toBe(2)
  })

  it('reports a failed pre-submission READ the same way, carrying the cause', async () => {
    const boom = new Error('indexer unreachable')
    const h = harness({
      spendable: () => {
        throw boom
      },
    })

    const error = await fundLockup(h.ctx, ADDRESS, 50_000).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(FundNotSubmittedError)
    expect((error as Error).cause).toBe(boom)
    expect(h.sendCalls).toBe(0)
  })

  it('lets a send() failure through UNWRAPPED — it is ambiguous, and the caller must keep its lease', async () => {
    const h = harness({
      send: () => {
        throw new Error('ark server response lost')
      },
    })

    const error = await fundLockup(h.ctx, ADDRESS, 50_000).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(FundNotSubmittedError)
    expect((error as Error).message).toBe('ark server response lost')
    expect(h.sendCalls).toBe(1)
    // The pin is still released on the ambiguous path.
    expect(h.reservations.reserved().size).toBe(0)
  })

  it('treats arkd AMOUNT_TOO_LOW as a rejected transaction', async () => {
    const rejected = new ArkError(15, 'output #1 amount is lower than min vtxo amount: 330', 'AMOUNT_TOO_LOW')
    const h = harness({
      send: async () => {
        throw rejected
      },
    })

    const error = await fundLockup(h.ctx, ADDRESS, 50_000).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(FundNotSubmittedError)
    expect((error as Error).cause).toBe(rejected)
    expect(h.sendCalls).toBe(1)
    expect(h.reservations.reserved().size).toBe(0)
  })

  it('releases the pin on the happy path too', async () => {
    const h = harness()

    await expect(fundLockup(h.ctx, ADDRESS, 50_000)).resolves.toBe('ark-txid')
    expect(h.reservations.reserved().size).toBe(0)
  })

  it('requests only generically spendable, nonrecoverable funding inputs', async () => {
    const h = harness()

    await fundLockup(h.ctx, ADDRESS, 50_000)
    expect(h.ctx.wallet.getSpendableVtxos).toHaveBeenCalledWith({
      withRecoverable: false,
      genericallySpendableOnly: true,
    })
  })

  it('keeps unresolved withdrawal coins out of funding until the journal releases them', async () => {
    const asset = { ...coin(60_000), assets: [{ assetId: 'ab'.repeat(34), amount: 51n }] }
    const alternative = { ...coin(50_000), vout: 1, expiresAt: asset.expiresAt }
    const h = harness({ spendable: [asset, alternative] })
    const send = vi.spyOn(h.ctx.wallet, 'send')
    const pending = new Set([`${asset.txid}:0`])
    h.ctx.pendingWithdrawalInputs = async () => pending
    const release = h.reservations.reserve([alternative])
    await expect(fundLockup(h.ctx, ADDRESS, 50_000)).rejects.toBeInstanceOf(FundNotSubmittedError)
    expect(send).not.toHaveBeenCalled()
    release()
    await fundLockup(h.ctx, ADDRESS, 50_000)
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ selectedVtxos: [alternative] }))
    pending.clear()
    await fundLockup(h.ctx, ADDRESS, 55_000)
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ selectedVtxos: [asset] }))
  })

  it('does not submit when the withdrawal journal cannot be read', async () => {
    const h = harness()
    const cause = new Error('journal unavailable')
    h.ctx.pendingWithdrawalInputs = vi.fn().mockRejectedValue(cause)
    const error = await fundLockup(h.ctx, ADDRESS, 50_000).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(FundNotSubmittedError)
    expect(error).toMatchObject({ cause })
    expect(h.sendCalls).toBe(0)
  })

  it('never lets two parallel fundings select the same coin', async () => {
    const reservations = createReservationLedger()
    let entered = 0
    let open: () => void = () => {}
    // Both fundings reach the selection together, so the second can only miss the
    // first's coin if the pin lands in the same turn as the selection that chose it.
    const barrier = new Promise<void>((resolve) => (open = resolve))
    let sendCalls = 0
    const ctx = {
      reservations,
      dustSats: 330n,
      vtxoMinSats: 330n,
      wallet: {
        getSpendableVtxos: async () => {
          entered += 1
          if (entered === 2) open()
          await barrier
          return [coin(50_000)]
        },
        send: async () => {
          sendCalls += 1
          return 'ark-txid'
        },
      },
    } as unknown as ArkadeContext

    const results = await Promise.allSettled([fundLockup(ctx, ADDRESS, 50_000), fundLockup(ctx, ADDRESS, 50_000)])

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const refused = results.filter((r) => r.status === 'rejected')
    expect(refused).toHaveLength(1)
    expect((refused[0] as PromiseRejectedResult).reason).toBeInstanceOf(FundNotSubmittedError)
    expect(sendCalls).toBe(1)
    expect(reservations.reserved().size).toBe(0)
  })

  it('gives separate funding attempts to the same address distinct timing references', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await fundLockup(harness().ctx, ADDRESS, 50_000)
      await fundLockup(harness().ctx, ADDRESS, 50_000)
      const timings = output.mock.calls
        .filter((call) => call[1] === 'receive_fund_timing')
        .map((call) => JSON.parse(call[2] as string) as { addressRef: string; fundRef: string })

      expect(timings.map((sample) => sample.addressRef)).toEqual([ADDRESS, ADDRESS])
      expect(timings[0]?.fundRef).toBeDefined()
      expect(timings[0]?.fundRef).not.toBe(timings[1]?.fundRef)
    } finally {
      output.mockRestore()
    }
  })
})
