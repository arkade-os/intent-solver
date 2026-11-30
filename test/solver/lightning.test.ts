import { EventEmitter } from 'node:events'
import type { AuthenticatedLnd } from 'lightning'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Leg } from '@arkade-os/solver/domain/solution/leg.js'
import { hashlock } from '@arkade-os/solver/domain/solution/link.js'
import { Solution } from '@arkade-os/solver/domain/solution/solution.js'
import { value } from '@arkade-os/solver/domain/value.js'
import { LightningRail } from '@arkade-os/solver/infrastructure/rails/lightning.js'
import { HASH, HOUR, START } from './world.js'

const lnd = vi.hoisted(() => ({
  createHodlInvoice: vi.fn(async (_: { cltv_delta?: number }) => ({ request: 'lnbc-hold' })),
  getHeight: vi.fn(async () => ({ current_block_height: 1_000 })),
  subscribeToPayViaRequest: vi.fn((_: { max_timeout_height?: number }) => {
    const sub = new EventEmitter()
    setImmediate(() => sub.emit('paying'))
    return sub
  }),
}))
vi.mock('lightning', async (original) => ({ ...(await original<object>()), ...lnd }))

const rail = new LightningRail(
  { id: 'lightning', maxFee: 10, blockSeconds: { fastest: 30, slowest: 120 } },
  {} as AuthenticatedLnd,
)
const terms = (direction: 'in' | 'out') => ({
  id: direction,
  direction,
  value: value('lightning', 'BTC', 2_000n),
  serves: 'i',
  deadline: START + HOUR,
  payee: { invoice: 'lnbc-payee' },
})

describe('Lightning heights, read against us both ways', () => {
  afterEach(() => vi.useRealTimers())

  it('asks a hold invoice for an hour of the fastest blocks, and caps a payout at an hour of the slowest', async () => {
    vi.useFakeTimers({ now: START * 1000, toFake: ['Date'] })
    await rail.contract(terms('in'), hashlock(HASH))
    expect(lnd.createHodlInvoice.mock.calls[0]![0].cltv_delta).toBe(HOUR / 30)

    const out = {
      ...Leg.fromTerms({ ...terms('out'), direction: 'out' }, START),
      contract: { definition: 'bolt11', arguments: { invoice: 'lnbc-payee' } },
    }
    await rail.open(out, { link: hashlock(HASH) } as Solution)
    expect(lnd.subscribeToPayViaRequest.mock.calls[0]![0].max_timeout_height).toBe(1_000 + HOUR / 120)
  })
})
