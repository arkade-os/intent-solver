import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  btcSwapSize,
  createBalanceSampler,
  createSwapOutcomeReporter,
  type BalanceReading,
} from '@arkade-os/solver-app/ops/businessEvents.js'

const LN_SEND = {
  live: ['quoted', 'funded', 'paying', 'paid', 'claiming'],
  exposed: ['paying', 'paid', 'claiming'],
  delivered: ['claimed'],
}

const LN_RECEIVE = {
  live: ['quoted', 'armed', 'funded', 'claimed', 'refunding'],
  exposed: ['funded', 'claimed', 'refunding'],
  delivered: ['settled'],
}

const reading = (over: Partial<BalanceReading> = {}): BalanceReading => ({
  arkade: { value: 1_000_000, at: 1_000 },
  lightning: { value: { availableSats: 2_000_000, incomingSats: 3_000_000 }, at: 1_000 },
  ...over,
})

const sampler = (over: Partial<BalanceReading> = {}) => ({
  current: () => reading(over),
  refresh: async () => true,
})

const terms = (size = 'amount 10,000 sats') => size

const reporter = (over: Record<string, unknown> = {}) => {
  const posted: string[] = []
  const report = createSwapOutcomeReporter({
    corridor: 'arkade:BTC->lightning:BTC',
    states: LN_SEND,
    balances: sampler(),
    lightning: true,
    terms: async () => terms(),
    post: (text: string) => posted.push(text),
    now: () => 2_000,
    ...over,
  })
  return { report, posted }
}

// The reporter defers through `queueMicrotask`, so an EMPTY assertion must drain
// first: `vi.waitFor` on an already-true assertion returns at t=0 and proves nothing.
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe('createSwapOutcomeReporter', () => {
  it('says NOTHING about a transition that is still in flight', async () => {
    const { report, posted } = reporter()
    report({ id: 'swap-1', from: 'quoted', to: 'funded' })
    report({ id: 'swap-1', from: 'funded', to: 'paying' })
    await settle()
    expect(posted).toEqual([])
  })

  // Proves the drain above is real: the same shape WITH a terminal state posts.
  it('and the same assertion catches a post that should not have happened', async () => {
    const { report, posted } = reporter()
    report({ id: 'swap-1', from: 'claiming', to: 'claimed' })
    await settle()
    expect(posted).toHaveLength(1)
  })

  it('announces a fulfilled swap with the corridor and the id', async () => {
    const { report, posted } = reporter()
    report({ id: 'swap-1', from: 'claiming', to: 'claimed' })
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toContain('✅ *Swap fulfilled*')
    expect(posted[0]).toContain('arkade:BTC → lightning:BTC')
    expect(posted[0]).toContain('`swap-1`')
  })

  it('refreshes the cached balances after the swap has committed', async () => {
    let current = reading({
      arkade: { value: 1_000_000, at: 1_000 },
      lightning: { value: { availableSats: 2_000_000, incomingSats: 0 }, at: 1_000 },
    })
    const refresh = vi.fn(async () => {
      current = reading({
        arkade: { value: 1_002_012, at: 2_000 },
        lightning: { value: { availableSats: 1_997_989, incomingSats: 0 }, at: 2_000 },
      })
      return true
    })
    const { report, posted } = reporter({ balances: { current: () => current, refresh } })
    report({ id: 'swap-1', from: 'claiming', to: 'claimed' })
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(refresh).toHaveBeenCalledOnce()
    expect(posted[0]!.split('\n')[1]).toBe('`swap-1` · Lightning 1,997,989 · Arkade 1,002,012')
  })

  it('does not page a refusal — never funded, nothing moved', async () => {
    const readTerms = vi.fn()
    const { report, posted } = reporter({ terms: readTerms })
    report({ id: 'swap-2', from: 'quoted', to: 'refused' })
    await settle()
    expect(posted).toEqual([])
    expect(readTerms).not.toHaveBeenCalled()
  })

  it('does not page a refund or an offer somebody else took', async () => {
    const refunded = reporter({ corridor: 'lightning:BTC->arkade:BTC', states: LN_RECEIVE })
    refunded.report({ id: 'swap-3', from: 'refunding', to: 'refunded' })
    const lost = reporter({
      corridor: 'arkade offer fill',
      states: { live: ['fillable', 'filling'], exposed: [], delivered: ['filled'] },
    })
    lost.report({ id: 'fill-1', from: 'fillable', to: 'lost' })
    await settle()
    expect(refunded.posted).toEqual([])
    expect(lost.posted).toEqual([])
  })

  it('pages a stuck swap with the amount, the payout, and both floats', async () => {
    const { report, posted } = reporter({
      corridor: 'lightning:BTC->arkade:BTC',
      balances: sampler({
        arkade: { value: 5_074_074, at: 1_960 },
        lightning: { value: { availableSats: 1_200_000, incomingSats: 800_000 }, at: 1_960 },
      }),
      terms: async () => terms(btcSwapSize(80_362, 80_000)),
    })
    report({ id: '29975e63-b613-44fe-a392-43d5025b1f11', from: 'funded', to: 'stuck' })
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toBe(
      [
        '🚨 *Swap STUCK* · lightning:BTC → arkade:BTC · 80,362 sats → payout 80,000 sats',
        '`29975e63-b613-44fe-a392-43d5025b1f11` · Lightning 1,200,000 (+800,000 incoming) · Arkade 5,074,074',
      ].join('\n'),
    )
  })

  it('does not page a stuck row whose outcome is proven resolved', async () => {
    const resolved = vi.fn(async () => true)
    const { report, posted } = reporter({ resolved })
    report({ id: 'swap-1', from: 'paying', to: 'stuck' })
    // Drained past the proof BEFORE the empty assertion, which would otherwise pass on a short drain.
    await vi.waitFor(() => expect(resolved).toHaveBeenCalledWith('swap-1'))
    await settle()
    expect(posted).toEqual([])
  })

  it.each([
    ['the proof says the outcome is still unknown', async () => false],
    [
      'the proof cannot be read',
      async () => {
        throw new Error('swap file locked')
      },
    ],
  ])('still pages a stuck row when %s', async (_label, resolved) => {
    const { report, posted } = reporter({ resolved })
    report({ id: 'swap-1', from: 'paying', to: 'stuck' })
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toContain('Swap STUCK')
  })

  it.each([
    [
      'throws',
      () => {
        throw new Error('reporter down')
      },
    ],
    ['rejects', () => Promise.reject(new Error('reporter down'))],
  ])('still pages a stuck row when the error reporter %s', async (_label, onError) => {
    const unreadable = async () => {
      throw new Error('swap file locked')
    }
    const { report, posted } = reporter({ resolved: unreadable, terms: unreadable, onError })
    report({ id: 'swap-1', from: 'paying', to: 'stuck' })
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toContain('Swap STUCK')
  })

  it('asks for no proof on a fulfilled transition', async () => {
    const resolved = vi.fn(async () => true)
    const { report, posted } = reporter({ resolved })
    report({ id: 'swap-1', from: 'claiming', to: 'claimed' })
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(resolved).not.toHaveBeenCalled()
  })

  it('names the Lightning rail, and the send leg omits a payout it does not record', async () => {
    const { report, posted } = reporter({ terms: async () => terms(btcSwapSize(71_945, null)) })
    report({ id: 'swap-1', from: 'claiming', to: 'claimed' })
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toContain('· 71,945 sats\n')
    expect(posted[0]).not.toContain('payout')
    expect(posted[0]).toContain('Lightning 2,000,000 (+3,000,000 incoming) · Arkade 1,000,000')
  })

  it('leaves out an incoming figure of zero and the age of a fresh sample', async () => {
    const { report, posted } = reporter({
      balances: sampler({
        arkade: { value: 1_000_000, at: 1_900 },
        lightning: { value: { availableSats: 2, incomingSats: 0 }, at: 1_900 },
      }),
    })
    report({ id: 'swap-1', from: 'claiming', to: 'claimed' })
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]!.split('\n')[1]).toBe('`swap-1` · Lightning 2 · Arkade 1,000,000')
  })

  it('says how stale each float reading is', async () => {
    const { report, posted } = reporter({
      balances: sampler({
        arkade: { value: 1_000, at: 1_400 },
        lightning: { value: { availableSats: 2, incomingSats: 3 }, at: 1_400 },
      }),
    })
    report({ id: 'swap-1', from: 'claiming', to: 'claimed' })
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toContain('balances 600s old')
  })

  it('still posts when a balance refresh hangs, and marks the reading as not refreshed', async () => {
    vi.useFakeTimers()
    try {
      const errors: unknown[] = []
      const { report, posted } = reporter({
        balances: { current: () => reading(), refresh: () => new Promise<boolean>(() => {}) },
        onError: (error: unknown) => errors.push(error),
      })
      report({ id: 'swap-1', from: 'claiming', to: 'claimed' })
      await vi.advanceTimersByTimeAsync(10_000)
      await settle()
      expect(posted).toHaveLength(1)
      expect(posted[0]).toContain('balances not refreshed')
      expect(errors).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks the reading as not refreshed when a configured balance read fails', async () => {
    const { report, posted } = reporter({
      balances: { current: () => reading(), refresh: async () => false },
    })
    report({ id: 'swap-1', from: 'claiming', to: 'claimed' })
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toContain('balances not refreshed')
  })

  it('still announces when no balance has been sampled yet', async () => {
    const { report, posted } = reporter({ balances: { current: () => null, refresh: async () => true } })
    report({ id: 'swap-1', from: 'claiming', to: 'claimed' })
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toContain('unread')
  })

  it('names a float that failed to sample without dropping the other', async () => {
    const { report, posted } = reporter({
      balances: sampler({ lightning: null }),
    })
    report({ id: 'swap-1', from: 'claiming', to: 'claimed' })
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toContain('Lightning unread · Arkade 1,000,000')
  })

  it('still announces when the swap row cannot be read', async () => {
    const errors: unknown[] = []
    const { report, posted } = reporter({
      terms: async () => {
        throw new Error('database is locked')
      },
      onError: (error: unknown) => errors.push(error),
    })
    report({ id: 'swap-1', from: 'paying', to: 'stuck' })
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toContain('Swap STUCK')
    expect(posted[0]).toContain('amount unread')
    expect(errors).toHaveLength(1)
  })

  // The money path calls this synchronously; nothing it does may surface there.
  it('never throws at the caller, even when the swap row is unreadable', () => {
    const { report } = reporter({
      terms: async () => {
        throw new Error('database is locked')
      },
    })
    expect(() => report({ id: 'swap-1', from: 'claiming', to: 'claimed' })).not.toThrow()
  })

  it('returns synchronously without reading the swap row', () => {
    let termsTouched = false
    let balancesTouched = false
    const { report } = reporter({
      balances: {
        current: () => reading(),
        refresh: async () => {
          balancesTouched = true
          return true
        },
      },
      terms: async () => {
        termsTouched = true
        return terms()
      },
    })
    report({ id: 'swap-1', from: 'claiming', to: 'claimed' })
    expect(termsTouched).toBe(false)
    expect(balancesTouched).toBe(false)
  })
})

describe('createBalanceSampler', () => {
  it('has no reading before the first sample', () => {
    const s = createBalanceSampler({
      readArkadeAvailableSats: async () => 5,
      now: () => 10,
    })
    expect(s.current()).toBeNull()
  })

  it('caches the reading so the event path never touches the wallet', async () => {
    const readArkadeAvailableSats = vi.fn().mockResolvedValue(900)
    const readLightning = vi.fn().mockResolvedValue({ availableSats: 10, incomingSats: 20 })
    const s = createBalanceSampler({
      readArkadeAvailableSats,
      readLightning,
      now: () => 10,
    })
    await s.sample()
    expect(s.current()).toEqual({
      arkade: { value: 900, at: 10 },
      lightning: { value: { availableSats: 10, incomingSats: 20 }, at: 10 },
    })
    s.current()
    s.current()
    expect(readArkadeAvailableSats).toHaveBeenCalledTimes(1)
    expect(readLightning).toHaveBeenCalledTimes(1)
  })

  // A sampler that threw would kill whatever timer drives it. One side failing
  // must not blank the side that answered.
  it('keeps the previous reading when a sample fails, and does not throw', async () => {
    let failLightning = false
    const s = createBalanceSampler({
      readArkadeAvailableSats: async () => 900,
      readLightning: async () => {
        if (failLightning) throw new Error('node down')
        return { availableSats: 10, incomingSats: 20 }
      },
      now: () => 10,
    })
    await s.sample()
    failLightning = true
    await expect(s.sample()).resolves.toBeUndefined()
    expect(s.current()).toMatchObject({
      arkade: { value: 900 },
      lightning: { value: { availableSats: 10, incomingSats: 20 } },
    })
  })

  it('shares one wallet read between overlapping samples', async () => {
    let release!: (sats: number) => void
    const readArkadeAvailableSats = vi.fn(() => new Promise<number>((resolve) => (release = resolve)))
    const s = createBalanceSampler({ readArkadeAvailableSats, now: () => 10 })
    const first = s.sample()
    const second = s.sample()
    expect(readArkadeAvailableSats).toHaveBeenCalledTimes(1)
    release(7)
    await Promise.all([first, second])
    expect(s.current()).toMatchObject({ arkade: { value: 7 } })
    const third = s.sample()
    expect(readArkadeAvailableSats).toHaveBeenCalledTimes(2)
    release(8)
    await third
  })

  it('refreshes after a sample already in flight instead of joining the pre-transition read', async () => {
    let releaseFirst!: (sats: number) => void
    let releaseSecond!: (sats: number) => void
    const readArkadeAvailableSats = vi
      .fn()
      .mockImplementationOnce(() => new Promise<number>((resolve) => (releaseFirst = resolve)))
      .mockImplementationOnce(() => new Promise<number>((resolve) => (releaseSecond = resolve)))
    const s = createBalanceSampler({ readArkadeAvailableSats, now: () => 10 })

    const timerSample = s.sample()
    const refreshed = s.refresh()
    expect(readArkadeAvailableSats).toHaveBeenCalledTimes(1)

    releaseFirst(100)
    await timerSample
    await vi.waitFor(() => expect(readArkadeAvailableSats).toHaveBeenCalledTimes(2))
    releaseSecond(200)
    await refreshed
    expect(s.current()?.arkade?.value).toBe(200)
  })

  it('reports a failed configured read while keeping the previous value', async () => {
    let fail = false
    const errors: unknown[] = []
    const s = createBalanceSampler({
      readArkadeAvailableSats: async () => {
        if (fail) throw new Error('node down')
        return 900
      },
      now: () => 10,
      onError: (error) => errors.push(error),
    })

    await s.sample()
    fail = true
    await expect(s.refresh()).resolves.toBe(false)
    expect(s.current()?.arkade?.value).toBe(900)
    expect(errors).toHaveLength(1)
  })

  it('coalesces refreshes waiting on one unresolved sample, then refreshes again', async () => {
    let releaseFirst!: (sats: number) => void
    let releaseSecond!: (sats: number) => void
    let releaseThird!: (sats: number) => void
    const readArkadeAvailableSats = vi
      .fn()
      .mockImplementationOnce(() => new Promise<number>((resolve) => (releaseFirst = resolve)))
      .mockImplementationOnce(() => new Promise<number>((resolve) => (releaseSecond = resolve)))
      .mockImplementationOnce(() => new Promise<number>((resolve) => (releaseThird = resolve)))
    const s = createBalanceSampler({ readArkadeAvailableSats, now: () => 10 })

    const timerSample = s.sample()
    const first = s.refresh()
    const second = s.refresh()
    expect(second).toBe(first)

    releaseFirst(100)
    await timerSample
    await vi.waitFor(() => expect(readArkadeAvailableSats).toHaveBeenCalledTimes(2))

    const third = s.refresh()
    expect(readArkadeAvailableSats).toHaveBeenCalledTimes(2)
    releaseSecond(200)
    await first
    await second
    await vi.waitFor(() => expect(readArkadeAvailableSats).toHaveBeenCalledTimes(3))
    releaseThird(300)
    await third
    expect(s.current()?.arkade?.value).toBe(300)
  })

  it('coalesces requests made after a read is already running, then starts one fresh read', async () => {
    let releaseFirst!: (sats: number) => void
    let releaseSecond!: (sats: number) => void
    const readArkadeAvailableSats = vi
      .fn()
      .mockImplementationOnce(() => new Promise<number>((resolve) => (releaseFirst = resolve)))
      .mockImplementationOnce(() => new Promise<number>((resolve) => (releaseSecond = resolve)))
    const s = createBalanceSampler({ readArkadeAvailableSats, now: () => 10 })

    const first = s.refresh()
    await vi.waitFor(() => expect(readArkadeAvailableSats).toHaveBeenCalledTimes(1))
    const second = s.refresh()
    const third = s.refresh()
    expect(third).toBe(second)
    releaseFirst(100)
    await first
    await vi.waitFor(() => expect(readArkadeAvailableSats).toHaveBeenCalledTimes(2))
    releaseSecond(200)
    await second
    await third
    expect(readArkadeAvailableSats).toHaveBeenCalledTimes(2)
    expect(s.current()?.arkade?.value).toBe(200)
  })
})

// A sampler nobody drives reports `unread` forever, and that is invisible at run
// time. It shipped that way in review here, as did the asset stores' wiring.
describe('the balance sampler is DRIVEN on the shipped daemon', () => {
  const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
  const servicesSource = read('../../packages/solver-app/src/ops/services.ts')
  const cliSource = read('../../packages/solver-app/src/cli.ts')

  it('services exposes sampleBalances only when a sink is configured', () => {
    expect(servicesSource).toMatch(
      /sampleBalances: notifySinks\.length > 0 \? \(\) => balances\.sample\(\) : undefined/,
    )
  })

  it('only the offer store claims a proven cancellation as resolved', () => {
    expect(servicesSource.match(/CANCELLED_BY_CONFLICT/g)).toHaveLength(2)
    const announce = servicesSource.slice(servicesSource.indexOf('announceOutcomes(\n      offerStore,'))
    expect(announce.slice(0, announce.indexOf('\n  }'))).toMatch(
      /row\.fillTxid === null && \(row\.failureReason\?\.startsWith\(CANCELLED_BY_CONFLICT\)/,
    )
    expect(servicesSource).toContain('...(resolved ? { resolved } : {})')
  })

  it('the watch loop calls it on its own cadence', () => {
    expect(cliSource).toMatch(/services\.sampleBalances && Date\.now\(\) - lastBalanceSample > BALANCE_SAMPLE_MS/)
    expect(cliSource).toMatch(/void services\.sampleBalances\(\)\.catch\(/)
    expect(cliSource).not.toMatch(/await services\.sampleBalances\(\)/)
  })

  it('the balance report is gated on a sink AND an interval, and driven unawaited from boot', () => {
    expect(servicesSource).toMatch(
      /reportBalances:\s+notifySinks\.length > 0 && config\.balanceReportIntervalMinutes !== null/,
    )
    expect(cliSource).toMatch(/let lastBalanceReport = 0\n/)
    expect(cliSource).toMatch(/services\.reportBalances && Date\.now\(\) - lastBalanceReport > reportEveryMs/)
    expect(cliSource).toMatch(/void services\.reportBalances\(\)\.catch\(/)
  })

  it('an unreadable source is followed until it answers, and a new report or close drops the follow-up', () => {
    expect(servicesSource).toMatch(
      /followUnreadable\(sources\.filter\(\(_, i\) => report\.sources\[i\]!\.balance\.error !== null\)\)/,
    )
    expect(servicesSource).toMatch(/notifier\.post\(formatSourceRecovered\(config\.network, label, balance\.value\)\)/)
    expect(servicesSource).toMatch(/if \(balanceReportsClosed \|\| sources\.length === 0\) return/)
    expect(servicesSource).toMatch(/followUnreadable\(\[\]\)\n\s+balanceReportInFlight = \(async/)
    expect(servicesSource).toMatch(/balanceReportsClosed = true\n\s+followUnreadable\(\[\]\)/)
  })

  it('the balance report carries the swap summary over every corridor reader', () => {
    expect(servicesSource).toMatch(/const readSwapSummary = createSwapSummaryReader\(\{/)
    expect(servicesSource).toMatch(/readSwaps: \(\) => readSwapSummary\(services\.readers\)/)
  })
})
