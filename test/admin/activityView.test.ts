import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync(new URL('../../packages/solver-app/src/admin/static/app.js', import.meta.url), 'utf8')
const loading = source.slice(source.indexOf('const ENDPOINTS'), source.indexOf('const go ='))
const activitySections = ['swaps', 'quotes', 'offers', 'refusals']
const harness = (hash = '#activity', failOffers = false, response?: (path: string) => Promise<unknown>) => {
  const state = {
    view: 'activity',
    overview: null as unknown,
    overviewError: null as string | null,
    data: {} as Record<string, unknown>,
    activityErrors: {},
    filters: { q: '', corridor: '', phase: '' },
    pnl: { window: '24h', bucket: '' },
  }
  const renders: unknown[] = []
  let headerUpdates = 0,
    balanceUpdates = 0,
    pricingPicks = 0
  const render = () => renders.push(structuredClone(state))
  const requests: string[] = []
  const api = async (path: string) => {
    requests.push(path)
    if (failOffers && path === '/api/offers') throw new Error('offer store unavailable')
    if (response) return response(path)
    return { path }
  }
  const ui = new Function(
    'state',
    'api',
    'render',
    'location',
    'BODIES',
    'ACTIVITY_SECTIONS',
    'MIN_SEARCH',
    'paintStatus',
    'paintOverviewBalances',
    'pickPricing',
    `
    ${loading}
    return { load, viewFromHash, tabFromHash, swapFromHash, hashFor, canonicalHash }
  `,
  )(
    state,
    api,
    render,
    { hash },
    { activity: () => {}, overview: () => {}, pricing: () => {} },
    activitySections,
    3,
    () => {
      headerUpdates++
      if (state.view === 'overview') render()
    },
    () => {
      balanceUpdates++
    },
    () => {
      pricingPicks++
    },
  ) as {
    load: (view: string) => Promise<void>
    viewFromHash: () => string
    tabFromHash: () => string | undefined
    swapFromHash: () => { id: string; corridor: string } | null
    hashFor: (
      view: string,
      tab?: string,
      edit?: string | null,
      swap?: { id: string; corridor: string } | null,
    ) => string
    canonicalHash: () => string
  }
  return {
    ...ui,
    state,
    requests,
    renders,
    headerUpdates: () => headerUpdates,
    balanceUpdates: () => balanceUpdates,
    pricingPicks: () => pricingPicks,
    recoverOffers: () => {
      failOffers = false
    },
  }
}

describe('one activity page', () => {
  it('shows an Overview status error with a working retry instead of perpetual loading', () => {
    const controls: { spec: string; args: unknown[] }[] = []
    const h = (spec: string, ...args: unknown[]) => {
      const node = { spec, args }
      controls.push(node)
      return node
    }
    const load = vi.fn()
    const overview = source.slice(source.indexOf('const overviewView'), source.indexOf('const swapsView'))
    new Function('state', 'h', 'load', `${overview}; overviewView()`)(
      { overview: null, overviewError: 'status offline' },
      h,
      load,
    )
    expect(controls.some((node) => node.spec === 'p.banner' && node.args.includes('status offline'))).toBe(true)
    const retry = controls.find((node) => node.spec === 'button.act')
    expect(retry).toBeDefined()
    const props = retry!.args[0] as { onclick: () => void }
    props.onclick()
    expect(load).toHaveBeenCalledWith('overview')
  })

  it('keeps changed P&L filters separate and ignores their older response', async () => {
    const pending: ((value: unknown) => void)[] = []
    const ui = harness('#activity', false, async (path) => {
      if (!path.startsWith('/api/pnl')) return { path }
      return new Promise((resolve) => pending.push(resolve))
    })
    ui.state.view = 'pnl'
    const older = ui.load('pnl')
    ui.state.pnl.window = '7d'
    const newer = ui.load('pnl')
    expect(pending).toHaveLength(2)
    pending[1]!({ revision: 'newer' })
    await newer
    pending[0]!({ revision: 'older' })
    await older
    expect(ui.state.data.pnl).toEqual({ revision: 'newer' })
    expect(ui.renders).toHaveLength(1)
  })

  it.each(['wallet', 'backends'])('completes a slow %s read despite repeated refreshes', async (view) => {
    let finish!: (value: unknown) => void
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const ui = harness('#activity', false, async (path) => (path === `/api/${view}` ? pending : { path }))
    ui.state.view = view
    const reads = [ui.load(view), ui.load(view), ui.load(view)]
    expect(ui.requests.filter((path) => path === `/api/${view}`)).toHaveLength(1)
    finish({ revision: 'completed' })
    await Promise.all(reads)
    expect(ui.state.data[view]).toEqual({ revision: 'completed' })
    expect(ui.renders).toHaveLength(1)
    await ui.load(view)
    expect(ui.requests.filter((path) => path === `/api/${view}`)).toHaveLength(2)
  })

  it.each(['activity', 'pricing'])(
    'renders %s before a slow overview and does not rebuild it when status arrives',
    async (view) => {
      let finish!: (value: unknown) => void
      const pending = new Promise((resolve) => {
        finish = resolve
      })
      const ui = harness('#activity', false, async (path) => (path.startsWith('/api/overview') ? pending : { path }))
      ui.state.view = view
      const loading = ui.load(view)
      await vi.waitFor(() => expect(ui.renders).toHaveLength(1), { timeout: 250 })
      expect(ui.requests).toContain('/api/overview?balances=false')
      const renders = ui.renders.length
      finish({ exposure: { exposedCount: 1 } })
      await loading
      expect(ui.renders).toHaveLength(renders)
      expect(ui.headerUpdates()).toBe(1)
    },
  )

  it('still displays Activity when the shared status request fails', async () => {
    const ui = harness('#activity', false, async (path) => {
      if (path.startsWith('/api/overview')) throw new Error('status offline')
      return { path }
    })
    await ui.load('activity')
    expect(Object.keys(ui.state.data).sort()).toEqual([...activitySections].sort())
    expect(ui.state.overviewError).toBe('status offline')
    expect(ui.state.activityErrors).toEqual({})
  })

  it('loads Overview risk data before balances and coalesces overlapping balance reads', async () => {
    let finish!: (value: unknown) => void
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const ui = harness('#activity', false, async (path) =>
      path === '/api/overview' ? pending : { exposure: { exposedCount: 1 } },
    )
    ui.state.view = 'overview'
    const first = ui.load('overview')
    const second = ui.load('overview')
    await vi.waitFor(() => expect(ui.state.overview).toEqual({ exposure: { exposedCount: 1 } }), { timeout: 250 })
    expect(ui.requests.filter((path) => path === '/api/overview')).toHaveLength(1)
    expect(ui.state.data.overviewBalances).toBeUndefined()
    finish({ balances: { lightningSats: 100 } })
    await Promise.all([first, second])
    expect(ui.state.data.overviewBalances).toEqual({ lightningSats: 100 })
    expect(ui.balanceUpdates()).toBe(1)
  })

  it.each([false, true])('ignores an older status response or error (error=%s)', async (failed) => {
    let finish!: (value: unknown) => void, reject!: (error: Error) => void
    const pending = new Promise((resolve, fail) => {
      finish = resolve
      reject = fail
    })
    let reads = 0
    const ui = harness('#activity', false, async (path) => {
      if (!path.startsWith('/api/overview')) return { path }
      return ++reads === 1 ? pending : { exposure: { exposedCount: 1 } }
    })
    const old = ui.load('activity')
    await ui.load('swaps')
    if (failed) reject(new Error('old failure'))
    else finish({ exposure: { exposedCount: 0 } })
    await old
    expect(ui.state.overview).toEqual({ exposure: { exposedCount: 1 } })
    expect(ui.state.overviewError).toBeNull()
  })

  it('leaves an editor intact when a balance read finishes after navigating away', async () => {
    let finish!: (value: unknown) => void
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const ui = harness('#activity', false, async (path) => (path === '/api/overview' ? pending : { path }))
    ui.state.view = 'overview'
    const old = ui.load('overview')
    await vi.waitFor(() => expect(ui.headerUpdates()).toBe(1), { timeout: 250 })
    ui.state.view = 'pricing'
    await ui.load('pricing')
    const renders = ui.renders.length
    finish({ balances: { lightningSats: 100 } })
    await old
    expect(ui.renders).toHaveLength(renders)
    expect(ui.balanceUpdates()).toBe(0)
  })
  it.each(activitySections.flatMap((key) => ['activity', key].map((olderView) => ({ key, olderView }))))(
    'ignores older $olderView results and errors for $key after a newer section load',
    async ({ key, olderView }) => {
      for (const staleError of [false, true]) {
        const pending: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] = []
        const ui = harness('#activity', false, async (path) => {
          const endpoint = key === 'swaps' ? '/api/swaps?' : key === 'refusals' ? '/api/rfq-refusals' : `/api/${key}`
          if (!path.startsWith(endpoint)) return { path }
          return new Promise((resolve, reject) => pending.push({ resolve, reject }))
        })
        const older = ui.load(olderView)
        await vi.waitFor(() => expect(pending).toHaveLength(1))
        ui.state.filters.phase = 'exposed'
        const newer = ui.load(key)
        await vi.waitFor(() => expect(pending).toHaveLength(2))
        pending[1]!.resolve({ revision: 'newer' })
        await newer
        if (staleError) pending[0]!.reject(new Error('old request failed'))
        else pending[0]!.resolve({ revision: 'older' })
        await older
        expect(ui.state.data[key]).toEqual({ revision: 'newer' })
        expect(ui.state.activityErrors).toEqual({})
      }
    },
  )
  it('loads swaps, awaiting quotes, offer fills and request refusals together', async () => {
    const ui = harness()
    await ui.load('activity')
    expect(ui.requests).toEqual(
      expect.arrayContaining(['/api/swaps?', '/api/quotes', '/api/offers', '/api/rfq-refusals']),
    )
    expect(Object.keys(ui.state.data).sort()).toEqual([...activitySections].sort())
  })

  it.each(activitySections)('keeps the old #%s link reachable on the activity page', (view) => {
    expect(harness(`#${view}`).viewFromHash()).toBe('activity')
  })

  it.each(['constructor', '__proto__', 'toString'])('opens the overview for the unknown link #%s', (view) => {
    expect(harness(`#${view}`).viewFromHash()).toBe('overview')
  })

  const swap = { id: '0b6f2c3e-4d1a-4e8b-9c7f-1a2b3c4d5e6f', corridor: 'arkade:BTC->onchain:BTC' }
  it.each([
    ['activity', 'quotes', null, swap],
    ['overview', undefined, null, swap],
    ['pricing', undefined, `arkade:${'ab'.repeat(34)}/arkade:btc`, null],
    ['pricing', undefined, 'arkade:BTC->lightning:BTC', null],
  ] as const)('reads back the %s link it writes for the open tab, row or swap', (view, tab, edit, open) => {
    const hash = harness().hashFor(view, tab, edit, open)
    const link = harness(hash)
    expect([link.viewFromHash(), link.tabFromHash(), link.swapFromHash(), link.canonicalHash()]).toEqual([
      view,
      tab,
      open,
      hash,
    ])
  })

  it('rewrites an old section link in the form it now writes, and opens no swap without its corridor', () => {
    expect(harness('#quotes').canonicalHash()).toBe('#activity/quotes')
    expect(harness('#settings?edit=x').canonicalHash()).toBe('#pricing?edit=x')
    expect(harness('#activity?swap=x').swapFromHash()).toBeNull()
    expect(harness('#pricing?edit=x&swap=y&corridor=z').canonicalHash()).toBe('#pricing?swap=y&corridor=z')
  })

  it('opens the Swap Settings row the hash names once the rows land', async () => {
    const ui = harness('#pricing')
    ui.state.view = 'pricing'
    await ui.load('pricing')
    expect(ui.pricingPicks()).toBe(1)
  })

  it('keeps successful sections visible and marks a failed section instead of showing stale rows', async () => {
    const ui = harness('#activity', true)
    ui.state.data.offers = { stale: true }
    await ui.load('activity')
    expect(ui.state.data.swaps).toEqual({ path: '/api/swaps?' })
    expect(ui.state.data.quotes).toEqual({ path: '/api/quotes' })
    expect(ui.state.data.offers).toBeUndefined()
    expect(ui.state.activityErrors).toEqual({ offers: 'offer store unavailable' })
    ui.recoverOffers()
    await ui.load('offers')
    expect(ui.state.data.offers).toEqual({ path: '/api/offers' })
    expect(ui.state.activityErrors).toEqual({})
  })

  it('refreshes only the filtered swap list without replacing the other sections', async () => {
    const ui = harness()
    await ui.load('activity')
    const offers = ui.state.data.offers
    ui.requests.length = 0
    ui.state.filters.phase = 'exposed'
    await ui.load('swaps')
    expect(ui.requests).toEqual(['/api/overview?balances=false', '/api/swaps?phase=exposed'])
    expect(ui.state.data.offers).toBe(offers)
  })

  it('keeps swap filters usable after an invalid corridor request', () => {
    const state = {
      data: {},
      activityErrors: { swaps: 'unknown_corridor' },
      filters: { q: '', corridor: 'bogus:BTC->arkade:BTC', phase: '' },
    }
    const controls: { spec: string; args: unknown[] }[] = []
    const h = (spec: string, ...args: unknown[]) => {
      const node = { spec, args }
      controls.push(node)
      return node
    }
    const swaps = source.slice(source.indexOf('const swapsView'), source.indexOf('const quotesView'))
    new Function('state', 'h', 'load', 'corridorLabel', 'MIN_SEARCH', 'activityError', `${swaps}; swapsView()`)(
      state,
      h,
      () => {},
      (s: string) => s,
      3,
      () => h('p.banner', 'unknown_corridor'),
    )
    const corridor = controls.find((node) => node.spec === 'select')
    expect(corridor).toBeDefined()
    const props = corridor!.args[0] as { onchange: (event: unknown) => void }
    props.onchange({ target: { value: '' } })
    expect(state.filters.corridor).toBe('')
    expect(controls.some((node) => node.spec === 'table')).toBe(false)
  })

  it('offers a single navigation entry for all four sections', () => {
    const nav = source.slice(source.indexOf('const VIEWS'), source.indexOf('const fail'))
    expect(nav).toContain("['activity', 'activity']")
    for (const view of activitySections) expect(nav).not.toContain(`['${view}',`)
  })
})

const pane = () => {
  const code =
    source.slice(source.indexOf('let detailWanted'), source.indexOf('/** Shorten an id')) +
    source.slice(source.indexOf('const followSwap'), source.indexOf('/** Navigation animates'))
  const state = {
    detail: null as { swap: { id: string } } | null,
    dialog: null,
    running: null as unknown,
    result: null,
  }
  const reads: { id: string; resolve: (detail: unknown) => void; reject: (error: Error) => void }[] = []
  const routes: boolean[] = []
  const failures: string[] = []
  let link: { id: string; corridor: string } | null = null
  const ui = new Function(
    'state',
    'api',
    'route',
    'render',
    'fail',
    'document',
    'swapFromHash',
    `${code}; return { followSwap, openDetail }`,
  )(
    state,
    (path: string) => new Promise((resolve, reject) => reads.push({ id: path.split('/').pop()!, resolve, reject })),
    (push = true) => routes.push(push),
    () => {},
    (error: Error) => failures.push(error.message),
    { activeElement: null, querySelector: () => null },
    () => link,
  ) as { followSwap: () => void; openDetail: (row: { id: string; corridor: string }) => Promise<void> }
  const visit = (id: string | null) => {
    link = id ? { id, corridor: 'c' } : null
    ui.followSwap()
  }
  const click = (id: string) => void ui.openDetail({ id, corridor: 'c' })
  const answer = async (id: string, found = true, nth = -1) => {
    const read = reads.filter((each) => each.id === id).at(nth)!
    if (found) read.resolve({ swap: { id, corridor: 'c' } })
    else read.reject(new Error('not_found'))
    await new Promise((resolve) => setTimeout(resolve))
  }
  return { state, routes, failures, visit, click, answer }
}

describe('the swap a link names', () => {
  it('drops a read the link has moved past: it neither opens nor rewrites the link', async () => {
    const ui = pane()
    ui.visit('a')
    ui.visit(null)
    await ui.answer('a')
    expect(ui.state.detail).toBeNull()
    ui.visit('b')
    ui.visit('c')
    await ui.answer('b', false)
    await ui.answer('c')
    expect([ui.state.detail?.swap.id, ui.routes, ui.failures]).toEqual(['c', [true], []])
  })

  it.each([
    ['the newer read succeeds first', [1, 0]],
    ['the older read fails first', [0, 1]],
  ])('lets only the latest of two reads of one swap decide when %s', async (_, order) => {
    const ui = pane()
    ui.click('a')
    ui.click('a')
    for (const nth of order) await ui.answer('a', nth === 1, nth)
    expect([ui.state.detail?.swap.id, ui.routes, ui.failures]).toEqual(['a', [true], []])
  })

  it('falls back to the page from a dead link, closing the pane it replaced', async () => {
    const ui = pane()
    ui.visit('a')
    await ui.answer('a')
    ui.visit('gone')
    await ui.answer('gone', false)
    expect([ui.state.detail, ui.routes, ui.failures]).toEqual([null, [true, false], ['not_found']])
  })

  it('keeps the pane and its link while an action runs', async () => {
    const ui = pane()
    ui.visit('a')
    await ui.answer('a')
    ui.state.running = { name: 'park-swap', forSwap: 'a' }
    ui.visit(null)
    expect([ui.state.detail?.swap.id, ui.routes]).toEqual(['a', [true, true]])
  })
})
