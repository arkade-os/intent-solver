/**
 * Solver console client.
 *
 * No framework and no build step. `h()` below is ~20 lines and the whole page
 * re-renders on every change, which is the right trade for a dashboard whose
 * data arrives on a two-second SSE tick: there is no state to reconcile and
 * nothing to vendor. `morph` hands each render to the live page without
 * replacing what is unchanged. A framework here would be more bytes than the
 * application.
 *
 * The one rule the styling encodes, restated because it drives the markup:
 * COLOUR IS RESERVED FOR RISK. `phase` is rendered as the primary chip and the
 * corridor's own `state` word sits beside it in muted text — never the other
 * way round. `claimed` is terminal success on the two send corridors and
 * money-still-out on the two receive corridors, so the word alone would show a
 * finished-looking row for a swap that is still at risk.
 */

import { barsChart, categoryChart, cumulativeChart, decayChart } from './charts.js'
import { applyPricing } from './pricingSave.js'
import { PricingDraft } from './pricingDraft.js'
import { RebalancePanel } from './rebalance.js'
import {
  assetLeg,
  carrierCharged,
  carrierModeFor,
  configSymbol,
  decimalsOf,
  derivedPricePath,
  directionFeed,
  directions,
  isBtcLeg,
  issuerDecimals,
  limitDefaults,
  pairKey,
  sharedFeed,
  tickerSymbol,
  toAtomic,
  toHuman,
  unboundedOpenDirections,
} from './simpleMarket.js'

/* ---- tiny element helper ------------------------------------------------ */

/** Through a per-node table, so `morph` can hand a kept node the handlers of its replacement. */
const attach = (node, type, handler) => {
  if (!node.handlers) node.handlers = {}
  if (!(type in node.handlers)) node.addEventListener(type, (event) => node.handlers[type]?.(event))
  node.handlers[type] = handler
}

/** h('td.num', 'text') | h('div', {onclick}, child, child) */
const h = (spec, ...rest) => {
  const [tag, ...classes] = String(spec).split('.')
  const node = document.createElement(tag || 'div')
  if (classes.length) node.className = classes.join(' ')
  let children = rest
  const first = rest[0]
  if (first && typeof first === 'object' && !(first instanceof Node) && !Array.isArray(first)) {
    for (const [key, value] of Object.entries(first)) {
      if (value === undefined || value === null || value === false) continue
      if (key.startsWith('on') && typeof value === 'function') attach(node, key.slice(2), value)
      else if (key === 'class') node.className = [node.className, value].filter(Boolean).join(' ')
      else node.setAttribute(key, value === true ? '' : String(value))
    }
    children = rest.slice(1)
  }
  const append = (child) => {
    if (child === null || child === undefined || child === false) return
    if (Array.isArray(child)) return child.forEach(append)
    // Text is appended as a text node, never as innerHTML: every value here is
    // operator-supplied or backend-supplied and none of it is trusted markup.
    node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  children.forEach(append)
  if (tag === 'table') labelCells(node)
  return node
}

/** A phone shows each row as a card labelled from its header; built into the new tree, as `morph` drops the rest. */
const labelCells = (table) => {
  if (!table) return
  const rows = (node) => [...(node?.childNodes ?? [])].filter((child) => child.nodeName === 'TR')
  const head = rows([...table.childNodes].find((child) => child.nodeName === 'THEAD'))[0]
  if (!head) return
  const text = (node) => (node.nodeType === 3 ? node.nodeValue : [...node.childNodes].map(text).join(''))
  const span = (cell) => Number(cell.getAttribute('colspan')) || 1
  const cells = (row) => [...row.childNodes].filter((node) => node.nodeType === 1)
  const columns = cells(head).flatMap((cell) => Array(span(cell)).fill(text(cell).trim()))
  for (const body of table.childNodes) {
    if (body.nodeName !== 'TBODY') continue
    for (const row of rows(body)) {
      let column = 0
      for (const cell of cells(row)) {
        // A cell across columns is a message for the row, not one column's value.
        if (span(cell) === 1 && columns[column]) cell.setAttribute('data-label', columns[column])
        column += span(cell)
      }
    }
  }
}

/** A cleared node is repainted later through a held reference, so `morph` must adopt it, not patch a twin. */
const clear = (node) => {
  node.painted = true
  while (node.firstChild) node.removeChild(node.firstChild)
}

const refill = (node, ...children) => {
  clear(node)
  node.appendChild(h('span', ...children))
}

const FORM_FIELD = new Set(['INPUT', 'SELECT', 'TEXTAREA'])

/**
 * Patch `live` until it matches `next`, keeping every node that already does.
 *
 * Swapping a new tree in on every stream tick reset what the browser holds per
 * node: pane scroll, text selection, an open dropdown, the caret. A `<details>`
 * keeps what the operator last toggled; a focused field keeps what is being typed.
 */
const morph = (live, next) => {
  if (next.painted || live.nodeName !== next.nodeName) return void live.replaceWith(next)
  if (live.nodeType !== 1) {
    if (live.nodeValue !== next.nodeValue) live.nodeValue = next.nodeValue
    return
  }
  const owned = (name) => name === 'open' && live.nodeName === 'DETAILS'
  // A `style` the tree never set came from the browser, such as a resized textarea.
  for (const { name } of [...live.attributes])
    if (!next.hasAttribute(name) && !owned(name) && name !== 'style') live.removeAttribute(name)
  for (const { name, value } of [...next.attributes])
    if (live.getAttribute(name) !== value && !owned(name)) live.setAttribute(name, value)
  for (const type of Object.keys(live.handlers ?? {})) live.handlers[type] = next.handlers?.[type]
  for (const [type, handler] of Object.entries(next.handlers ?? {})) attach(live, type, handler)
  morphChildren(live, next)
  if (FORM_FIELD.has(live.nodeName) && live !== document.activeElement) {
    if (live.value !== next.value) live.value = next.value
    if (live.checked !== next.checked) live.checked = next.checked
  }
}

const morphChildren = (live, next) => {
  const wanted = [...next.childNodes]
  wanted.forEach((child, i) => (live.childNodes[i] ? morph(live.childNodes[i], child) : live.appendChild(child)))
  while (live.childNodes.length > wanted.length) live.lastChild.remove()
}

/* ---- api ---------------------------------------------------------------- */

/**
 * Every request funnels through here so a failure becomes a visible banner
 * rather than a console message nobody is looking at. An operator who cannot
 * see that a request failed will assume it succeeded.
 */
const api = async (path, options) => {
  const response = await fetch(path, {
    ...options,
    headers: options?.body ? { 'content-type': 'application/json' } : undefined,
  })
  let body = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (!response.ok) {
    const error = new Error(body?.message || body?.error || `${response.status} ${response.statusText}`)
    error.body = body
    error.status = response.status
    throw error
  }
  return body
}

/* ---- formatting --------------------------------------------------------- */

const sats = (value) => (value === null || value === undefined ? '—' : `${Number(value).toLocaleString('en-US')}`)

const shortId = (value) => (typeof value === 'string' && value.length > 14 ? `${value.slice(0, 10)}…` : (value ?? '—'))

const ago = (unixSeconds) => {
  if (!unixSeconds) return '—'
  const delta = Math.max(0, Math.floor(Date.now() / 1000) - unixSeconds)
  if (delta < 60) return `${delta}s`
  if (delta < 3600) return `${Math.floor(delta / 60)}m`
  if (delta < 86400) return `${Math.floor(delta / 3600)}h`
  return `${Math.floor(delta / 86400)}d`
}

const duration = (seconds) => {
  if (!seconds && seconds !== 0) return '—'
  const d = Math.floor(seconds / 86400)
  const hrs = Math.floor((seconds % 86400) / 3600)
  const min = Math.floor((seconds % 3600) / 60)
  return d > 0 ? `${d}d ${hrs}h` : hrs > 0 ? `${hrs}h ${min}m` : `${min}m`
}

/**
 * The Arkade wallet's balance is an object whose keys vary by SDK version, so
 * it is rendered generically rather than destructured — but as labelled sat
 * figures, not `JSON.stringify`. The raw dump wrapped mid-token in the panel
 * and made a number an operator reads at a glance unreadable.
 */
const balanceRows = (balance) => {
  if (balance === null || typeof balance !== 'object') return h('span.muted', '—')
  const entries = Object.entries(balance).filter(([, v]) => typeof v === 'number')
  if (entries.length === 0) return h('span.muted', '—')
  return h(
    'span',
    entries.map(([key, value], index) =>
      h('span', index > 0 ? h('span.faint', ' · ') : null, h('span.muted', `${key} `), sats(value)),
    ),
  )
}

/* ---- assets (block owned by the asset work) ----------------------------- */

/**
 * An asset's identity: the id, with a ticker in front of it when one is known.
 *
 * THE ID IS THE IDENTITY. A ticker is metadata the issuer chose — optional, and
 * not unique — so two different assets may both call themselves the same thing.
 * Shown as the identity it would let an operator confirm they hold something
 * they do not. The full id is on the title so it can be read and copied without
 * spending a line of the panel on 64 characters of hex.
 */
const assetLabel = (asset) =>
  h(
    'span',
    asset.ticker ? h('span', asset.ticker, ' ') : null,
    h('span.faint', { title: asset.name ? `${asset.name} — ${asset.assetId}` : asset.assetId }, asset.shortId),
  )

/**
 * What the solver holds in Arkade assets, and what it could pay out of RIGHT NOW.
 *
 * TWO NUMBERS, NOT ONE, whenever they differ. An offer fill is decided against
 * `availableAssets`; `assets` also counts holdings that are gated, intent-locked
 * or awaiting recovery. Showing only the total is how an operator concludes they
 * can cover a fill that would fail at submission after the maker was told yes.
 *
 * Amounts are BASE UNITS, matching what an offer names, and are strings because
 * an asset supply overflows a double. `decimals` rides alongside as a label
 * rather than being applied, so nothing here is a number an operator could
 * compare against a taker's request and be wrong by a power of ten.
 */
const assetAmount = (available, held, decimals) =>
  h(
    'span',
    h('span', available),
    held === null ? h('span.muted', ' none held') : available === held ? null : h('span.muted', ` of ${held} held`),
    typeof decimals === 'number' && decimals > 0 ? h('span.faint', ` (${decimals}dp)`) : null,
  )

/** Every asset an enabled market trades, held or not, then every other asset held; each with those markets. */
const assetHoldings = (balance, markets) => {
  const held = new Map((Array.isArray(balance?.assets) ? balance.assets : []).map((a) => [a.assetId, a]))
  const available = new Map(
    (Array.isArray(balance?.availableAssets) ? balance.availableAssets : []).map((a) => [a.assetId, a.amount]),
  )
  const tradedBy = new Map()
  for (const market of markets ?? []) {
    if (!market.enabled) continue
    for (const leg of [market.base, market.quote]) {
      if (leg !== null && leg !== 'BTC') tradedBy.set(leg, [...(tradedBy.get(leg) ?? []), market])
    }
  }
  return [...tradedBy.keys(), ...[...held.keys()].filter((id) => !tradedBy.has(id))].map((assetId) => ({
    assetId,
    asset: held.get(assetId) ?? null,
    available: available.get(assetId) ?? '0',
    markets: tradedBy.get(assetId) ?? [],
  }))
}

/** A market card's `spendable` row: what the solver could pay out of each asset leg now. */
const marketSpendable = (market) => {
  const legs = [market.base, market.quote].filter((leg) => leg !== null && leg !== 'BTC')
  if (legs.length === 0) return []
  const b = state.data.overviewBalances ?? state.overview?.balances
  const find = (list, leg) => (Array.isArray(list) ? list : []).find((a) => a.assetId === leg)
  return [
    h('dt', 'spendable'),
    h(
      'dd',
      state.data.overviewBalanceError || b?.arkadeError || (b && !b.arkade)
        ? h('span.muted', 'unavailable')
        : !b
          ? '…'
          : legs.map((leg, index) => {
              const held = find(b.arkade.assets, leg)
              const available = find(b.arkade.availableAssets, leg)?.amount ?? '0'
              return h(
                'span',
                index > 0 ? ' · ' : null,
                legName(leg),
                ' ',
                assetAmount(available, held?.amount ?? null, held?.decimals),
              )
            }),
    ),
  ]
}

/**
 * The wallet's assets, open on the page. A traded asset the solver holds none of
 * still gets its row: that market is one it cannot pay out of. No panel at all
 * for a sats-only solver with no asset market.
 */
const walletAssetsPanel = (balance, markets) => {
  const rows = assetHoldings(balance, markets)
  if (rows.length === 0) return null
  const source = state.data?.funds?.sources.find((s) => s.id === 'arkade' && s.can.withdraw && s.assetCarrierSats)
  return h(
    'section.panel.wallet-assets',
    h('h2', 'Assets'),
    h(
      'table',
      h(
        'thead',
        h('tr', h('th', 'asset'), h('th', 'spendable'), h('th', 'markets'), source ? h('th.right', 'transfer') : null),
      ),
      h(
        'tbody',
        rows.map(({ assetId, asset, available, markets: traded }) =>
          h(
            'tr',
            h('td', asset ? assetLabel(asset) : legNode(assetId)),
            h(
              'td',
              asset && decimalsOf(asset.decimals) !== null
                ? h(
                    'div',
                    h('b', toHuman(available, asset.decimals)),
                    ' ',
                    asset.ticker || asset.shortId,
                    available !== asset.amount
                      ? h('div.muted', `of ${toHuman(asset.amount, asset.decimals)} held`)
                      : null,
                    asset.decimals > 0
                      ? h(
                          'div.faint',
                          available === asset.amount
                            ? `${available} base units`
                            : ['Base units ', assetAmount(available, asset.amount, asset.decimals)],
                        )
                      : null,
                  )
                : assetAmount(available, asset?.amount ?? null, asset?.decimals),
            ),
            h(
              'td',
              traded.length === 0
                ? h('span.muted', 'none')
                : traded.map((market, index) =>
                    h('span', index > 0 ? ', ' : null, legName(market.base), '/', legName(market.quote)),
                  ),
            ),
            source
              ? h(
                  'td.right',
                  asset && BigInt(available) > 0n
                    ? h(
                        'button.act',
                        {
                          disabled: Boolean(state.running),
                          'data-withdraw-asset': assetId,
                          'aria-label': `Withdraw ${asset.ticker ?? 'asset'} ${asset.shortId}`,
                          onclick: () => openWithdrawal(source, asset),
                        },
                        'Withdraw',
                      )
                    : h('span.faint', 'Unavailable'),
                )
              : null,
          ),
        ),
      ),
    ),
  )
}

/** Always a node, so `paintStatus` can fill it in place when the markets land after the wallet. */
const walletAssets = (wallet) =>
  (wallet.arkade.balanceError ? null : walletAssetsPanel(wallet.arkade.balance, state.overview?.markets)) ??
  h('div.wallet-assets-slot')

/* ---- end assets block --------------------------------------------------- */

/** Corridor label short enough for a table cell. An Arkade asset pair, or a P&L leg (`btc-><id>`), reads by unit. */
const corridorLabel = (corridor) => {
  const pair = /^(?:arkade:)?(\w+)->(?:arkade:)?(\w+)$/.exec(corridor)
  return (
    {
      'arkade:BTC->lightning:BTC': 'arkade→ln',
      'lightning:BTC->arkade:BTC': 'ln→arkade',
      'arkade:BTC->onchain:BTC': 'arkade→L1',
    }[corridor] ?? (pair ? `${unitName(pair[1])}→${unitName(pair[2])}` : corridor)
  )
}

/** Ended with nothing out — no delivery, but no harm — so the `failed` chip drops its colour. */
const NO_HARM = new Set(['refused', 'refunded'])

/** The chip. Phase first, always. */
const phaseChip = (phase, state) => h(`span.phase.phase-${phase}${NO_HARM.has(state) ? '.quiet' : ''}`, phase)

/**
 * How a state READS to a human, next to the name the row actually carries.
 *
 * `paid` is the one that had to change. It means "payment id known, preimage
 * maybe not" — the backend accepted the payment and gave us something to poll —
 * and it says nothing about the payee having been paid. An operator reading
 * `paid -> stuck` sees a contradiction that is not there, and the reading that
 * follows ("we paid, so do not refund") is the opposite of what that row needs.
 *
 * The raw name stays visible: it is what the logs, the API and the database all
 * say, and an operator comparing against those must see the same token.
 */
const STATE_READS = {
  funded: 'lockup seen, nothing paid yet',
  paying: 'payment may be in flight — nothing known',
  paid: 'backend accepted it — outcome NOT known',
  // The first state that PROVES anything. The only way in is
  // `claimWithPreimage`, which refuses unless sha256(P) matches the payment
  // hash — and a valid P exists only if the payee revealed it. So this, not
  // `paid`, is where the payment settled.
  claiming: 'SETTLED — preimage proves it; collecting the lockup',
  claimed: 'done — settled and collected',
  stuck: 'needs a human',
  refused: 'never funded, nothing moved',
}

/**
 * The reading for a state, given what the ROW says happened.
 *
 * `stuck` is the one that has to look at the row: a swap whose refund was
 * pushed has nothing outstanding, and telling an operator it "needs a human"
 * sends them looking for work that is already done. New rows now close as
 * `refused` instead — but rows that reached `stuck` before that keep the state
 * they were written with, and those are exactly the ones being read today.
 */
const stateRead = (state, raw) =>
  state === 'stuck' && raw?.refundOutcome ? 'client refunded — parked, nothing outstanding' : STATE_READS[state]

const stateWord = (state, raw) => {
  const gloss = stateRead(state, raw)
  return h(`span.state${state === 'stuck' ? ' state-stuck' : ''}`, state, gloss ? h('span.faint', ` (${gloss})`) : null)
}

const sweepFailure = (row) => {
  const what = row.state === 'claiming' ? 'preimage held; claim tx failing' : 'tick failing'
  return h('div.at-risk', `${what} ×${row.failing.count}: ${row.failing.message}`)
}

/** In a table the gloss stays only where the word alone misleads; a finished row keeps it on hover. */
const stateCell = (row) => {
  const word =
    row.phase === 'open' || row.phase === 'exposed' || row.state === 'stuck'
      ? stateWord(row.state)
      : h('span.state', { title: stateRead(row.state) }, row.state)
  return row.failing ? h('span', word, sweepFailure(row)) : word
}

/**
 * What the last `read-payment` on THIS swap concluded, and what it licenses.
 *
 * The console has the answer already — `read-payment` returns a verdict naming
 * refund-versus-claim outright — and until now it printed it and left the
 * operator to match it against five equal-looking buttons. This turns the
 * verdict into which button is SUPPORTED, so the wrong one has to be overridden
 * rather than merely regretted.
 *
 * Null when no read has been made for this swap, which is treated the same as
 * an undecided one: nothing is supported, so both money actions ask.
 */
const readVerdict = (swapId) => {
  const r = state.result
  if (!r || r.name !== 'read-payment' || r.forSwap !== swapId) return null
  const v = r.result?.verdict
  if (typeof v !== 'string') return null
  // `never-submitted` only licenses a refund when the backend CONFIRMED it
  // holds nothing. With the probe unavailable it is a weaker claim than it
  // sounds, and the row may be one whose hash is registered with no commitment.
  const refundOk = v === 'not-paid-refund-is-safe' || (v === 'never-submitted' && r.result?.commitment === 'none')
  return { verdict: v, supports: { 'refund-now': refundOk, 'claim-now': v === 'paid-do-not-refund' } }
}

/* ---- application state -------------------------------------------------- */

const state = {
  view: 'overview',
  overview: null,
  overviewError: null,
  banner: null,
  data: {},
  activityErrors: {},
  filters: { corridor: '', phase: '', q: '' },
  /** The P&L view's own controls. Bucket empty means "let the server choose from the window". */
  pnl: { window: '7d', bucket: '' },
  reconciliation: { window: '24h' },
  detail: null,
  dialog: null,
  /** The action currently in flight, or null. See `runAction`. */
  running: null,
  /** The last action's outcome, shown inline until dismissed or the view changes. */
  result: null,
}

const VIEWS = [
  ['overview', 'overview'],
  ['activity', 'activity'],
  ['pnl', 'p&l'],
  ['reconciliation', 'reconciliation'],
  ['wallet', 'wallet'],
  ['pricing', 'pricing'],
  ['health', 'health'],
  ['audit', 'audit'],
]

/** Each page's heading, and its name in the sidebar. */
const PAGES = {
  overview: 'Overview',
  activity: 'Activity',
  pnl: 'Profit & loss',
  reconciliation: 'Reconciliation',
  wallet: 'Wallet',
  pricing: 'Swap Settings',
  health: 'Health',
  audit: 'Audit',
}

const fail = (error) => {
  state.banner = error instanceof Error ? error.message : String(error)
  render()
}

/* ---- status bar --------------------------------------------------------- */

const statusBar = () => {
  if (state.overviewError)
    return h(
      'div.status',
      h('div.brand', 'solver'),
      h('span.phase.phase-failed', 'status unavailable'),
      h('p.faint', state.overviewError),
    )
  const o = state.overview
  if (!o) return h('div.status', h('div.brand', 'solver'), h('p.muted', 'connecting…'))
  const exposed = o.exposure.exposedCount
  const pct = o.exposure.capSats ? Math.min(100, (o.exposure.committedSats / o.exposure.capSats) * 100) : 0
  return h(
    'div.status',
    h('div.brand', 'solver', h('span.faint', ` ${o.mode} · ${o.network}`)),
    h('div.bar' + (exposed > 0 ? '.at-risk' : ''), h('span', { style: `width:${pct}%` })),
    h(
      'p',
      h('span.mono', sats(o.exposure.committedSats)),
      h('span.faint', ` / ${sats(o.exposure.capSats)} committed (${pct.toFixed(0)}%)`),
    ),
    // The number an operator is actually looking for, and the only coloured
    // thing in the bar.
    exposed > 0
      ? h(
          'button.flag',
          {
            title: 'Show the exposed swaps',
            onclick: () => ((state.filters.phase = 'exposed'), (state.activityTab = 'swaps'), go('activity')),
          },
          `${exposed} exposed`,
        )
      : h('p.muted', `${o.exposure.liveCount} live, none exposed`),
    // Rows waiting on a HUMAN, in the one place an operator always looks.
    //
    // `stuck` is terminal and excluded from every sweep, so nothing else will
    // ever raise its hand: not the exposed count (a stuck row is no longer
    // live), not a log line (it was printed once, days ago). One sat unnoticed
    // for four days holding 50,151 sats, and it was found by someone happening
    // to open the row.
    //
    // Rendered only when non-zero. A permanent "0 stuck" trains the eye to skip
    // the position, which is exactly where the number needs to be seen.
    o.attention?.stuckCount
      ? h(
          'button.flag',
          { title: 'Show the swaps waiting on you', onclick: () => go('overview') },
          `${o.attention.stuckCount} stuck — needs you`,
        )
      : null,
    h('p.faint', `up ${duration(o.uptimeSeconds)}`),
  )
}

/* ---- theme -------------------------------------------------------------- */

/**
 * Follow the OS unless the operator said otherwise.
 *
 * A console gets opened on whichever machine is nearest, so the OS preference is
 * the right default. The override is for when that machine is wrong — a dark
 * laptop carried into a bright room — and it persists, because being asked twice
 * is the same as not being asked.
 */
const THEME_KEY = 'solver-console-theme'

const savedTheme = () => {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    return saved === 'light' || saved === 'dark' ? saved : null
  } catch {
    // Locked-down profiles and some private modes throw on localStorage. Falling
    // back to the OS is a fine answer; failing to render the console is not.
    return null
  }
}

const preferredTheme = () => savedTheme() ?? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')

/**
 * Apply WITHOUT recording. Dark is `:root`, so the attribute is removed rather
 * than set to a value no rule matches.
 */
const setTheme = (theme) => {
  if (theme === 'light') document.documentElement.dataset.theme = 'light'
  else delete document.documentElement.dataset.theme
}

/**
 * Apply AND record — only from an explicit toggle.
 *
 * Split from `setTheme` on purpose: writing the OS-derived value on first load
 * would freeze it, so a machine that later switched to light would stay dark
 * forever having never been asked.
 */
const chooseTheme = (theme) => {
  setTheme(theme)
  try {
    localStorage.setItem(THEME_KEY, theme)
  } catch {
    // See savedTheme: the console still works, the choice just will not survive.
  }
}

const currentTheme = () => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark')

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
let viewTransition = null

/** Names exist only while `html[data-vt]` is set: a permanent one is a stacking context that traps the scrim. */
const withViewTransition = (kind, update) => {
  if (!document.startViewTransition || reducedMotion.matches) return void update()
  const root = document.documentElement
  root.dataset.vt = kind
  const transition = (viewTransition = document.startViewTransition(() =>
    Promise.race([update(), new Promise((resolve) => setTimeout(resolve, 300))]),
  ))
  const done = () => {
    if (viewTransition === transition) delete root.dataset.vt
  }
  transition.finished.then(done, done)
  transition.ready.catch(() => {})
  return transition
}

const revealTheme = (button, theme) => {
  const box = button.getBoundingClientRect()
  const [x, y] = [box.left + box.width / 2, box.top + box.height / 2]
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))
  withViewTransition('theme', () => (chooseTheme(theme), render()))
    ?.ready.then(() =>
      document.documentElement.animate(
        { clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 550, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)', pseudoElement: '::view-transition-new(root)' },
      ),
    )
    .catch(() => {})
}

// Before the first paint, so the console never flashes the wrong ground.
setTheme(preferredTheme())

/** A phone's dock holds these; the rest wait behind More, so the dock never scrolls out of sight. */
const DOCK = ['overview', 'activity', 'wallet', 'pricing']

const themeToggle = (spec, before = () => {}) =>
  h(
    spec,
    {
      title: `Switch to ${currentTheme() === 'light' ? 'dark' : 'light'} mode. Follows your system until you pick one.`,
      onclick: (e) => (revealTheme(e.currentTarget, currentTheme() === 'light' ? 'dark' : 'light'), before(e)),
    },
    currentTheme() === 'light' ? 'Dark mode' : 'Light mode',
  )

const nav = () => {
  const lens = (on) => (on ? h('i.slens', { 'aria-hidden': 'true' }) : null)
  const close = (e) => e.currentTarget.closest('[popover]')?.hidePopover?.()
  const away = !DOCK.includes(state.view)
  return h(
    'nav',
    VIEWS.map(([id]) =>
      h(
        DOCK.includes(id) ? 'button' : 'button.secondary',
        { 'aria-current': String(state.view === id), onclick: () => go(id) },
        lens(state.view === id),
        id === 'pricing' ? [h('span.nav-full', PAGES[id]), h('span.nav-compact', 'Settings')] : PAGES[id],
      ),
    ),
    h('span.spacer'),
    themeToggle('button.theme'),
    h('button.more', { popovertarget: 'nav-more', 'aria-current': String(away) }, lens(away), 'More'),
    h(
      'div.nav-more',
      { id: 'nav-more', popover: '' },
      VIEWS.filter(([id]) => !DOCK.includes(id)).map(([id]) =>
        h('button', { 'aria-current': String(state.view === id), onclick: (e) => (close(e), go(id)) }, PAGES[id]),
      ),
      themeToggle('button.theme', close),
    ),
  )
}

/* ---- views -------------------------------------------------------------- */

/**
 * The rows waiting on a human, at the top of the page they land on.
 *
 * Clickable through to the row, because "3 stuck" without a way to reach them
 * is a nag rather than a tool — and the thing an operator needs next is
 * `read payment`, which lives on the detail dialog.
 *
 * Absent entirely when there are none. A permanently-rendered empty panel is
 * how a page teaches you to stop reading that part of it.
 */
const attentionPanel = (o) => {
  const stuck = o.attention?.stuck ?? []
  if (stuck.length === 0) return null
  // A plain panel, deliberately. `.at-risk` is `--exposed` on `--ground`, and
  // a panel is `--raised` — a pair the contrast test has not declared, and
  // `test/admin/contrast.test.ts` is explicit that adding one is a statement
  // that the combination now renders. The coloured alarm already lives in the
  // status bar, on a pair that IS proven; this panel only has to say WHICH.
  return h(
    'section.panel',
    h(
      'h2',
      { title: 'Terminal and excluded from every sweep: these wait until someone acts.' },
      `${stuck.length} swap${stuck.length === 1 ? '' : 's'} need you`,
    ),
    h(
      'table',
      h(
        'tbody',
        ...stuck.map((row) =>
          h(
            'tr.clickable',
            // `openDetail` takes the row and reads `corridor`/`id` off it —
            // both of which the attention projection already carries.
            { tabindex: '0', onclick: () => openDetail(row), onkeydown: (e) => e.key === 'Enter' && openDetail(row) },
            h('td.muted', ago(row.updatedAt)),
            h('td', corridorLabel(row.corridor)),
            h('td', sats(row.amountSats)),
            h('td.faint', row.failureReason ?? ''),
          ),
        ),
      ),
    ),
  )
}

// A market as a corridor-style card. `served by` sits where a corridor has
// `serving` and is NOT the same question: a market can read `trading` while
// nothing fills it, which is why the card exists. Bounds print as BASE UNITS
// with `decimals` a label, never scaled, as the balances card does.
const marketBounds = (bounds, decimals) =>
  bounds === null
    ? h('span.muted', 'unset')
    : h(
        'span',
        `${bounds.min} – ${bounds.max}`,
        typeof decimals === 'number' && decimals > 0 ? h('span.faint', ` (${decimals}dp)`) : null,
      )

const marketState = (market) =>
  !market.enabled
    ? h('span.muted', 'disabled')
    : market.active
      ? h('span.muted', 'trading')
      : h('span.phase.phase-exposed', 'not quoting')

const marketCard = (market) =>
  h(
    'section.panel',
    h('h2', 'market ', legNode(market.base), ' / ', legNode(market.quote)),
    h(
      'dl.kv',
      h('dt', 'served by'),
      h(
        'dd',
        market.serving.length === 0
          ? h(
              'span.phase.phase-failed',
              {
                title:
                  'No path fills this market. RFQ follows an enabled row with serves_rfq, a symbol and a bound; ' +
                  'the offer path needs serves_offer and a restart.',
              },
              'nothing',
            )
          : h('span.muted', market.serving.join(' + ')),
        ...(market.gaps ?? []).map((gap) => h('span.phase.phase-failed', { title: gap.detail }, gap.kind)),
      ),
      h('dt', 'state'),
      h('dd', marketState(market)),
      ...marketSpendable(market),
      h('dt', 'sell base'),
      h('dd', marketBounds(market.sellBase, market.baseDecimals)),
      h('dt', 'buy base'),
      h('dd', marketBounds(market.buyBase, market.baseDecimals)),
      h('dt', 'fee'),
      h(
        'dd',
        {
          title: `flat ${market.sellBaseFeeFlat} selling base, ${market.buyBaseFeeFlat} buying base (atomic units)`,
        },
        `${market.feeBps} bps · ${market.toleranceBps} bps band`,
      ),
    ),
  )

// Its own grid: the one above is a fixed six and markets are 0..N, so appending
// them would push the exposure figure below the fold.
const marketsPanel = (o) => {
  const markets = o.markets ?? []
  return markets.length === 0 ? null : h('div.panels', { id: 'overview-markets' }, ...markets.map(marketCard))
}

/** The two balances a swap pays out of; the breakdown lives on the wallet page. */
const overviewBalancesPanel = () => {
  const b = state.data.overviewBalances ?? state.overview?.balances
  const error = state.data.overviewBalanceError
  return h(
    'div.figure',
    { id: 'overview-balances', title: error ?? undefined },
    h('b', !b ? (error ? 'unavailable' : '…') : b.arkadeError ? 'unavailable' : sats(b.arkade?.available)),
    h('span', 'arkade available'),
    b && state.overview?.btcRail !== false
      ? h('span.faint', ` · lightning ${b.lightningError ? 'unavailable' : sats(b.lightningSats)}`)
      : null,
    b?.arkade?.assets?.length
      ? h(
          'span.faint',
          ' ',
          h('span.asset-count', `· ${b.arkade.assets.length} asset${b.arkade.assets.length === 1 ? '' : 's'}`),
        )
      : null,
  )
}

const paintOverviewBalances = () => {
  const live = document.getElementById('overview-balances')
  if (live) morph(live, overviewBalancesPanel())
  // The market cards carry each asset leg's balance from the same read.
  const cards = document.getElementById('overview-markets')
  const next = state.overview && marketsPanel(state.overview)
  if (cards && next) morph(cards, next)
}

const overviewView = () => {
  const o = state.overview
  if (!o)
    return state.overviewError
      ? h('p.banner', state.overviewError, ' ', h('button.act', { onclick: () => load('overview') }, 'Retry'))
      : h('p.muted', 'loading…')
  const { committedSats, capSats, exposedCount, liveCount } = o.exposure
  const share = capSats ? Math.min(100, (committedSats / capSats) * 100) : 0
  const stuck = o.attention?.stuckCount ?? 0
  return h(
    'div.overview',
    h(
      'div.figures',
      h(
        'div.figure',
        h('b', exposedCount > 0 ? { class: 'c-risk' } : null, sats(committedSats)),
        h('span', `committed of ${sats(capSats)}`),
        h('div.bar' + (exposedCount > 0 ? '.at-risk' : ''), h('span', { style: `width:${share}%` })),
      ),
      figure('exposed', String(exposedCount), `of ${liveCount} live`, exposedCount > 0 ? 'c-risk' : null),
      figure('stuck', String(stuck), 'need you', stuck > 0 ? 'c-risk' : null),
      overviewBalancesPanel(),
    ),
    attentionPanel(o),
    (o.servingDivergence ?? []).map((line) => h('p.basis', line)),
    o.btcRail === false
      ? null
      : h(
          'section.panel',
          h('h2', 'corridors'),
          h(
            'table',
            h(
              'thead',
              h(
                'tr',
                h('th', 'corridor'),
                h('th', 'status'),
                h('th.right', 'fee'),
                h('th.right', 'range, sat'),
                h('th.right', 'live'),
                h('th.right', 'exposed'),
              ),
            ),
            h(
              'tbody',
              o.corridors.map((c) =>
                h(
                  'tr',
                  h('td', corridorLabel(c.corridor)),
                  h('td.state', c.enabled ? 'serving' : h('span.faint', 'off')),
                  h('td.num', `${c.fee.bps} bps + ${sats(c.fee.flatSats)}`),
                  h('td.num', `${sats(c.limits.minSats)} – ${sats(c.limits.maxSats)}`),
                  h('td.num', String(c.liveCount)),
                  h('td.num', c.exposedCount > 0 ? h('span.at-risk', String(c.exposedCount)) : '0'),
                ),
              ),
            ),
          ),
        ),
    (o.markets ?? []).length > 0 ? h('h2.section-title', 'markets') : null,
    marketsPanel(o),
  )
}

const swapsView = () => {
  const rows = state.data.swaps?.swaps ?? []
  return h(
    'div',
    h(
      'div.toolbar',
      h(
        'span.seg',
        { role: 'group', 'aria-label': 'swap phase' },
        ['', 'exposed', 'open', 'failed', 'done'].map((p) =>
          h(
            'button',
            {
              'aria-pressed': String(state.filters.phase === p),
              onclick: () => {
                state.filters.phase = p
                load('swaps')
              },
            },
            p || 'all',
          ),
        ),
      ),
      h(
        'select',
        {
          'aria-label': 'swap corridor',
          // Hidden, not omitted: the search box beside it keeps its slot, so `morph` keeps its focus.
          hidden: state.data.swaps?.btcRail === false,
          onchange: (e) => {
            state.filters.corridor = e.target.value
            load('swaps')
          },
        },
        h('option', { value: '', selected: state.filters.corridor === '' }, 'all corridors'),
        ...['arkade:BTC->lightning:BTC', 'lightning:BTC->arkade:BTC', 'arkade:BTC->onchain:BTC'].map((c) =>
          h('option', { value: c, selected: state.filters.corridor === c }, corridorLabel(c)),
        ),
      ),
      h('input.search', {
        type: 'search',
        'aria-label': 'find swaps',
        value: state.filters.q,
        placeholder: 'Search id, hash, invoice, address, txid',
        title: `Substring match across every identifier the row carries. At least ${MIN_SEARCH} characters.`,
        // `input`, not `change`: an operator pasting a txid expects the table to
        // answer, not to have to press enter. Debounced because every keystroke
        // is a query across four stores.
        oninput: (e) => {
          state.filters.q = e.target.value
          clearTimeout(searchTimer)
          searchTimer = setTimeout(() => load('swaps'), SEARCH_DEBOUNCE_MS)
        },
      }),
      state.filters.q.trim().length > 0 && state.filters.q.trim().length < MIN_SEARCH
        ? h('span.faint', `${MIN_SEARCH - state.filters.q.trim().length} more character(s) to search`)
        : null,
      h('span.spacer'),
      h('span.faint', `${rows.length} rows`),
    ),
    state.activityErrors.swaps
      ? activityError('swaps')
      : !state.data.swaps
        ? h('p.muted', 'loading…')
        : rows.length === 0
          ? h('p.muted', 'no swaps match')
          : h(
              'table',
              h(
                'thead',
                h(
                  'tr',
                  h('th', 'phase'),
                  h('th', 'state'),
                  h('th', 'corridor'),
                  h('th.right', 'amount, sat'),
                  h('th', 'id'),
                  h('th', 'age'),
                  h('th', 'updated'),
                ),
              ),
              h(
                'tbody',
                rows.map((row) =>
                  h(
                    'tr.clickable',
                    {
                      tabindex: '0',
                      onclick: () => openDetail(row),
                      onkeydown: (e) => e.key === 'Enter' && openDetail(row),
                    },
                    // Phase first and state second, deliberately: see the module header.
                    h('td', phaseChip(row.phase, row.state)),
                    h('td', stateCell(row)),
                    h('td.muted', corridorLabel(row.corridor)),
                    h('td.num', sats(row.amountSats)),
                    h('td.faint', shortId(row.id)),
                    h('td.muted', ago(row.createdAt)),
                    h('td.muted', ago(row.updatedAt)),
                  ),
                ),
              ),
            ),
  )
}

const quotesView = () => {
  const d = state.data.quotes
  if (!d) return h('p.muted', 'loading…')
  return h(
    'div',
    h('h2.sans', 'open quotes'),
    // Said plainly, for the same reason the bid notice below is: an empty list
    // here means "nothing is WAITING", not "nothing has been quoted". A quote
    // is a swap in `quoted` state — `insertQuote` writes the row, there is no
    // separate quote store — so a funded one leaves this list within seconds
    // and lives under swaps, and an expired or refused one goes terminal and
    // drops off entirely. Reading "no quotes" as "no demand" is exactly the
    // wrong conclusion, and it is the one an operator actually drew.
    h('p.notice', 'Awaiting funding. Funded ones move to swaps.'),
    d.quoted.length === 0
      ? h('p.muted', 'Nothing awaiting funding.')
      : h(
          'table',
          h('thead', h('tr', h('th', 'corridor'), h('th', 'id'), h('th.right', 'amount'), h('th', 'age'))),
          h(
            'tbody',
            d.quoted.map((row) =>
              h(
                'tr.clickable',
                {
                  tabindex: '0',
                  onclick: () => openDetail(row),
                  onkeydown: (e) => e.key === 'Enter' && openDetail(row),
                },
                h('td.muted', corridorLabel(row.corridor)),
                h('td.faint', shortId(row.id)),
                h('td.num', sats(row.amountSats)),
                h('td.muted', ago(row.createdAt)),
              ),
            ),
          ),
        ),
    h('h2.sans', 'recent open-RFQ bids'),
    // Said plainly, because an empty list here means "nothing since boot", not
    // "this solver has made no bids" — and reading the second from the first
    // would be exactly the wrong conclusion about a quiet market.
    h('p.notice', `Memory only, cleared on restart. Last ${d.bids.capacity}.`),
    d.bids.entries.length === 0
      ? h('p.muted', 'No bids since this process started.')
      : h(
          'table',
          h(
            'thead',
            h('tr', h('th', 'pair'), h('th.right', 'from (atomic)'), h('th.right', 'to (atomic)'), h('th', 'age')),
          ),
          h(
            'tbody',
            d.bids.entries.map((bid) =>
              h(
                'tr',
                h('td.muted', bid.pair),
                h('td.num', bid.fromAmount),
                h('td.num', bid.toAmount),
                h('td.muted', ago(bid.at)),
              ),
            ),
          ),
        ),
  )
}

/** An offer's leg, in the spelling the packet and the store use: null is BTC. */
const offerLeg = (assetId, amount) =>
  h(
    'span',
    amount,
    ' ',
    assetId === null ? h('span.muted', 'BTC') : h('span.faint', { title: assetId }, shortId(assetId)),
  )

/** Fills and refusals. Not under swaps; the reason is in `admin/routes/offers.ts`. */
const offersView = () => {
  const d = state.data.offers
  if (!d) return h('p.muted', 'loading…')
  return h(
    'div',
    h('h2.sans', 'offer fills'),
    d.serving ? null : h('p.notice', 'No offer market served: offers.markets is empty in the config.'),
    d.offers.length === 0
      ? h('p.muted', d.serving ? 'No offers yet.' : 'Nothing to show.')
      : h(
          'table',
          h(
            'thead',
            h(
              'tr',
              h('th', 'state'),
              h('th', 'contract'),
              h('th', 'outpoint'),
              h('th', 'holds'),
              h('th', 'pays'),
              h('th', 'fill txid'),
              h('th', 'age'),
            ),
          ),
          h(
            'tbody',
            d.offers.map((offer) =>
              h(
                'tr',
                h('td', offer.state),
                h('td.muted', offer.contractVersion === null ? 'unknown' : offer.contractVersion),
                h('td.faint', { title: offer.outpoint }, shortId(offer.outpoint)),
                h('td', offerLeg(offer.offerAssetId, offer.offerAmount)),
                h('td', offerLeg(offer.wantAssetId, offer.wantAmount)),
                h('td.faint', { title: offer.fillTxid ?? '' }, shortId(offer.fillTxid)),
                h('td.muted', ago(offer.createdAt)),
              ),
            ),
          ),
        ),
    h('h2.sans', 'recent offer refusals'),
    h('p.notice', `Memory only, cleared on restart. Last ${d.refusals.capacity}.`),
    d.refusals.entries.length === 0
      ? h('p.muted', 'None since this process started.')
      : h(
          'table',
          h('thead', h('tr', h('th', 'reason'), h('th', 'outpoint'), h('th', 'detail'), h('th', 'age'))),
          h(
            'tbody',
            d.refusals.entries.map((refusal) =>
              h(
                'tr',
                h('td', refusal.reason),
                h('td.faint', { title: refusal.outpoint }, shortId(refusal.outpoint)),
                h('td.muted', refusal.detail),
                h('td.muted', ago(refusal.at)),
              ),
            ),
          ),
        ),
  )
}

const refusalsView = () => {
  const d = state.data.refusals
  if (!d) return h('p.muted', 'loading…')
  return h(
    'div',
    h('p.notice', `Last ${d.capacity}, cleared on restart.`),
    d.entries.length === 0
      ? h('p.muted', 'None since this process started.')
      : h(
          'table.rfq-refusals',
          h('thead', h('tr', h('th', 'time'), h('th', 'request'), h('th', 'reason and detail'))),
          h(
            'tbody',
            d.entries.map((refusal) =>
              h(
                'tr',
                h('td.muted', new Date(refusal.at * 1000).toISOString()),
                h(
                  'td',
                  h('div', `${refusal.transport} / ${refusal.requestType}`),
                  h('details', h('summary', shortId(refusal.rfqId)), h('code', refusal.rfqId ?? 'no valid request ID')),
                ),
                h('td', h('div', refusal.reason), h('p.muted', refusal.detail)),
              ),
            ),
          ),
        ),
  )
}

const ACTIVITY_SECTIONS = ['swaps', 'quotes', 'offers', 'refusals']
const activityError = (key) =>
  h('p.banner', state.activityErrors[key], ' ', h('button.act', { onclick: () => load(key) }, 'Retry'))

const activityView = () => {
  const bodies = { swaps: swapsView, quotes: quotesView, offers: offersView, refusals: refusalsView }
  const labels = { swaps: 'Swaps', quotes: 'Open quotes', offers: 'Offers', refusals: 'Refusals' }
  const counts = {
    swaps: state.data.swaps?.swaps?.length,
    quotes: state.data.quotes?.quoted?.length,
    offers: state.data.offers?.offers?.length,
    refusals: state.data.refusals?.entries?.length,
  }
  const tab = state.activityTab ?? 'swaps'
  return h(
    'div.activity',
    h(
      'div.tabs',
      { role: 'tablist', style: `--n: ${ACTIVITY_SECTIONS.length}` },
      ACTIVITY_SECTIONS.map((key) =>
        h(
          'button',
          {
            role: 'tab',
            'aria-selected': String(tab === key),
            onclick: () => ((state.activityTab = key), route(), render()),
          },
          labels[key],
          counts[key] === undefined ? null : h('span.count', String(counts[key])),
        ),
      ),
      // Kept across renders, so a new `--i` slides it by CSS transition and a poll never moves it.
      h('i.lens', { 'aria-hidden': 'true', style: `--i: ${ACTIVITY_SECTIONS.indexOf(tab)}` }),
    ),
    h(
      'section.activity-section',
      { id: `activity-${tab}`, 'aria-label': labels[tab] },
      state.activityErrors[tab] ? activityError(tab) : h('div.activity-content', bodies[tab]()),
    ),
  )
}

/* ---- fund sources: BEGIN ------------------------------------------------- */
/* Self-contained: this block plus one `fundsPanel()` call inside `walletView`. */

/**
 * A quantity in a source's own base units, grouped only when that is safe.
 *
 * The seam carries amounts as STRINGS because an ERC20 quantity is 256-bit and
 * routinely past what a JS number holds exactly. Grouping goes through `Number`,
 * so it is applied only where the value round-trips: a grouped-but-wrong figure
 * is worse than an ungrouped right one on a screen someone funds a wallet from.
 */
const fundAmount = (raw) => {
  if (raw === null || raw === undefined) return '—'
  const n = Number(raw)
  return Number.isSafeInteger(n) && String(n) === String(raw) ? n.toLocaleString('en-US') : String(raw)
}

/**
 * Run one of the fund actions and keep its answer next to the source it is about.
 *
 * Its OWN slice rather than the shared `state.result`, because two of these
 * answers are strings an operator copies — a deposit address above all — and the
 * result banner truncates at 160 characters. A silently shortened address is a
 * send to nowhere, which is the one failure this panel exists to avoid.
 *
 * `state.data.funds*` survives every reload: `load()` only writes keys named
 * after a view, and there is no `funds` view.
 *
 * A refusal is kept IN the panel rather than raised as a page banner. Most of
 * them are policy answers, not faults — "this source has no way to pay an
 * arbitrary destination", "no BTC rail on this deployment" — and the red banner
 * would read as a broken console.
 */
const fundAction = async (name, source) => {
  if (state.running) return
  state.running = { name, forSwap: null }
  render()
  try {
    const response = await api(`/api/actions/${name}`, { method: 'POST', body: JSON.stringify({ source }) })
    state.banner = null
    state.data.fundRead = { source, name, result: response.result, error: null }
  } catch (error) {
    state.data.fundRead = { source, name, result: null, error: error instanceof Error ? error.message : String(error) }
  } finally {
    state.running = null
    render()
  }
}

/**
 * Which sources this deployment has, and what each holds.
 *
 * Two round trips because they answer different questions and fail
 * independently: the catalogue decides which panels and buttons exist at all,
 * while a balance is a backend read that can be down without taking the panel
 * with it.
 */
const loadFunds = async () => {
  try {
    const catalogue = await api('/api/actions/fund-sources', { method: 'POST', body: JSON.stringify({}) })
    const sources = catalogue.result?.sources ?? []
    const balances = {}
    for (const source of sources) {
      try {
        const read = await api('/api/actions/fund-balance', {
          method: 'POST',
          body: JSON.stringify({ source: source.id }),
        })
        balances[source.id] = { balance: read.result, error: null }
      } catch (error) {
        // Per source, so one unreachable backend leaves the others readable —
        // and so "this one is down" reads as itself rather than as the whole
        // page failing.
        balances[source.id] = { balance: null, error: error instanceof Error ? error.message : String(error) }
      }
    }
    state.data.funds = { sources, balances, error: null }
  } catch (error) {
    state.data.funds = { sources: [], balances: {}, error: error instanceof Error ? error.message : String(error) }
  }
  render()
}

/** The withdrawal being typed, per source. Under `state.data`, which `load()` never overwrites for this key. */
const withdrawDraft = (id) => ((state.data.withdrawDrafts ??= {})[id] ??= { address: '', amount: '' })

const withdrawalAssets = (source) => {
  const wallet = state.data.wallet?.arkade
  if (!source.assetCarrierSats || wallet?.balanceError) return []
  return assetHoldings(wallet?.balance, []).filter(({ asset, available }) => asset && BigInt(available) > 0n)
}

const openWithdrawal = (source, asset = null) => {
  const draft = withdrawDraft(source.id)
  // Freeze the scale even if a background metadata lookup finishes during entry.
  Object.assign(draft, { asset, address: '', amount: '' })
  state.withdrawing = source.id
  if (state.data.fundRead?.source === source.id || state.data.fundRead?.name === 'fund-withdraw')
    delete state.data.fundRead
  render()
  document.querySelector(`[data-source=${JSON.stringify(source.id)}] .withdraw input`)?.focus()
}

const withdrawalUnit = (asset) => (decimalsOf(asset.decimals) === null ? 'base units' : asset.ticker || asset.shortId)

const withdrawalFields = (source, draft) => {
  const { asset } = draft
  const choices = withdrawalAssets(source)
  const selected = choices.find((row) => row.assetId === asset?.assetId)
  const maximum = selected ? toHuman(selected.available, asset.decimals) : null
  const unit = asset ? withdrawalUnit(asset) : source.unit
  return h(
    'div.withdraw-fields',
    choices.length || asset
      ? h(
          'label.wallet-field',
          'Withdraw',
          h(
            'select',
            {
              onchange: (e) => {
                const id = e.target.value
                const next = choices.find((row) => row.assetId === id)
                if (id && !next) return
                // Not openWithdrawal: it clears the address and moves focus out of this list.
                Object.assign(draft, { asset: next?.asset ?? null, amount: '' })
                if (state.data.fundRead?.source === source.id || state.data.fundRead?.name === 'fund-withdraw')
                  delete state.data.fundRead
                render()
              },
            },
            h('option', { value: '', selected: !asset }, 'BTC (sats)'),
            asset && !selected
              ? h('option', { value: asset.assetId, selected: true }, `${asset.shortId} · unavailable`)
              : null,
            choices.map((row) =>
              h(
                'option',
                { value: row.assetId, selected: asset?.assetId === row.assetId },
                [row.asset.ticker, row.asset.shortId].filter(Boolean).join(' · '),
              ),
            ),
          ),
        )
      : null,
    asset
      ? h(
          'div.asset-withdraw-details',
          h('span.mono', asset.assetId),
          maximum === null
            ? h('span.banner', 'No spendable balance for this asset. Refresh the wallet or choose another asset.')
            : h(
                'div.asset-available',
                h('span', 'Spendable ', h('b', maximum, ' ', unit)),
                h(
                  'button.link',
                  {
                    onclick: () => {
                      draft.amount = maximum
                      render()
                    },
                  },
                  'Use max',
                ),
              ),
          h('span', `The recipient also gets ${source.assetCarrierSats} sats with this asset.`),
        )
      : null,
    h(
      'div.wallet-form-grid',
      h(
        'label.wallet-field',
        asset ? 'To Arkade address' : 'To address',
        h('input.mono', {
          value: draft.address,
          oninput: (e) => (draft.address = e.target.value),
          autocomplete: 'off',
          spellcheck: 'false',
        }),
      ),
      h(
        'label.wallet-field',
        `Amount (${unit})`,
        h('input.mono', {
          value: draft.amount,
          inputmode: asset?.decimals ? 'decimal' : 'numeric',
          oninput: (e) => (draft.amount = e.target.value),
        }),
      ),
    ),
  )
}

/**
 * Hand the typed destination and amount to the ordinary armed dialog.
 *
 * The `override` argument spells the source, amount and full destination out in
 * the confirmation, so the operator reads what is about to leave before the one
 * click that sends it. The server checks the address independently.
 */
const fundWithdraw = (source) => {
  const draft = withdrawDraft(source.id)
  const address = draft.address.trim()
  const amount = draft.amount.trim()
  const refuse = (error) => {
    state.data.fundRead = {
      source: source.id,
      name: 'fund-withdraw',
      result: null,
      error,
    }
    return render()
  }
  if (!address || !amount) return refuse('Type an address and an amount first.')
  if (state.data.fundRead?.name === 'fund-withdraw') delete state.data.fundRead
  if (draft.asset) {
    const { assetId, decimals } = draft.asset
    const available = withdrawalAssets(source).find((row) => row.assetId === assetId)?.available
    if (!available) return refuse('No spendable balance for this asset.')
    if (!/^(?:t?ark1[0-9a-z]+|T?ARK1[0-9A-Z]+)$/.test(address))
      return refuse('Enter an Arkade address in all lowercase or all uppercase.')
    const scale = decimalsOf(decimals) ?? 0
    const assetAmount = toAtomic(amount, scale)
    if (!assetAmount || assetAmount === '0')
      return refuse(
        scale
          ? `Enter a positive amount with at most ${scale} decimal places.`
          : 'Enter a positive whole number of base units.',
      )
    if (BigInt(assetAmount) > BigInt(available)) return refuse('Amount exceeds the spendable asset balance.')
    return armDialog(
      'fund-withdraw',
      { source: source.id, address, assetId, assetAmount, carrierSats: source.assetCarrierSats },
      `Send ${toHuman(assetAmount, scale)} ${withdrawalUnit(draft.asset)} from ${source.label}.`,
      'Irreversible.',
    )
  }
  return armDialog(
    'fund-withdraw',
    { source: source.id, address, amount },
    `About to send ${fundAmount(amount)} ${source.unit} from ${source.label} to ${address}.`,
    'Irreversible.',
  )
}

/**
 * The figure rows, FLAT — a `dt` and a `dd` per figure, never a wrapper.
 *
 * `.kv` is a two-column grid and its grid items are its direct children, so
 * pairing each label with its value inside one element collapses the whole list
 * into a single stacked column. `h()` flattens nested arrays when appending,
 * which is what makes the flat pairs work without a fragment.
 *
 * A figure that could not be read carries the reason INSTEAD of a number, never
 * a zero beside it: unreachable and empty must not look the same on the screen
 * where someone decides whether to send more money.
 */
const fundFigureRows = (balance) =>
  balance.figures.flatMap((f) => [
    h('dt', f.label),
    h(
      'dd',
      f.amount === null ? h('span.sans', f.note ?? '—') : `${fundAmount(f.amount)} ${balance.unit}`,
      f.amount !== null && f.note ? h('span.faint.note', ` ${f.note}`) : null,
    ),
  ])

/**
 * ONE way into a source, rendered so the choice between them is legible.
 *
 * The options are not interchangeable and the differences are the whole reason
 * more than one is offered: an Arkade address is float on arrival while its
 * boarding address needs a settlement first, and a Lightning invoice is instant
 * but stops working. An operator picking between them needs the speed, the
 * chore and the deadline in front of them, which a `JSON.stringify` dump — what
 * this used to be — technically contains and nobody reads.
 *
 * EXPIRY IS A BANNER, not a faint note, once it has passed. A paid-too-late
 * invoice fails at the payer's node with an error that names none of this, so
 * the console has to be the thing that says the string is dead.
 *
 * It recomputes on every render, which is necessary and NOT sufficient: the
 * stream's `swaps` event is the only other thing that renders, and that is an
 * activity signal rather than a clock. `armExpiryTick` is what makes the banner
 * actually arrive on an idle deployment — see its comment for why a page that
 * rebuilds itself on a timer needs three guards to be safe.
 */
const fundDepositOption = (option) => {
  const left = option.expiresAt === undefined ? null : option.expiresAt - Math.floor(Date.now() / 1000)
  return h(
    'div',
    h(
      'p.sans',
      h('strong', option.addressKind),
      // Absent means "any amount". Rendered only when the option is BOUND to
      // one, because a payer node refuses a different amount and the number has
      // to travel with the string rather than be assumed.
      option.amountSats === undefined ? null : h('span.faint', ` · ${sats(option.amountSats)} sats`),
      left === null || left <= 0 ? null : h('span.faint', ` · expires in ${left < 60 ? '<1m' : duration(left)}`),
    ),
    left !== null && left <= 0
      ? h('p.banner', 'Expired — this will be refused. Press the button again for a fresh one.')
      : null,
    // Untruncated and selectable: an address is copied by hand as often as by
    // button, and a shortened one is a send to nowhere.
    h('pre.faint', option.address),
    h(
      'p.muted.sans',
      option.settleRequired
        ? 'Not spendable until it is settled. '
        : 'Spendable on arrival — nothing to run afterwards. ',
      option.note ?? '',
    ),
  )
}

/**
 * The answer to `fund-deposit-address`, or whatever else a fund action returned.
 *
 * Shape-checked rather than switched on the action name, because only one of
 * these answers has a render and the rest are small enough to read as JSON. An
 * empty list is a case the server distinguishes and so does this: a source that
 * declared the capability and produced nothing is a fault, and rendering it as
 * blank space would leave an operator clicking a button that appears to do
 * nothing.
 */
const fundResult = (read) => {
  if (read.error) return h('pre.faint', read.error)
  const options = read.result?.options
  if (!Array.isArray(options)) return h('pre.faint', JSON.stringify(read.result, null, 2))
  if (options.length === 0)
    return h('p.banner', 'This source offered no way to deposit. That is a fault, not a policy.')
  return h('div', options.map(fundDepositOption))
}

/**
 * One source: what it holds, and only the buttons it can honour.
 *
 * The buttons come from `can`, which the server derives from which optional
 * methods the source implements. Drawing one the source cannot perform would put
 * a click in front of an operator that is guaranteed to fail — and on this
 * screen "cannot" and "is broken" must not look the same.
 */
const fundSourcePanel = (source, slot) => {
  const read = state.data.fundRead?.source === source.id ? state.data.fundRead : null
  const draft = withdrawDraft(source.id)
  const withdrawing = source.can.withdraw && state.withdrawing === source.id
  const toggle = () => {
    if (!withdrawing) return openWithdrawal(source)
    state.withdrawing = null
    delete state.data.withdrawDrafts[source.id]
    if (read?.name === 'fund-withdraw') delete state.data.fundRead
    render()
  }
  // Each optional part keeps a slot, so one appearing never shifts the buttons under the operator's focus.
  return h(
    'section.panel',
    { 'data-source': source.id },
    h('h2', source.label),
    h(
      'div.fund-figures',
      slot?.error ? h('p.banner', slot.error) : slot?.balance ? h('dl.kv', fundFigureRows(slot.balance)) : null,
    ),
    h('div.fund-result', read ? fundResult(read) : null),
    h('div.withdraw', withdrawing ? withdrawalFields(source, draft) : null),
    h(
      'div.toolbar',
      withdrawing
        ? [
            actButton(
              'button.act.armed.primary',
              {
                'data-action': 'fund-withdraw',
                onclick: () => fundWithdraw(source),
                disabled: Boolean(
                  draft.asset && !withdrawalAssets(source).some((row) => row.assetId === draft.asset.assetId),
                ),
              },
              'Review…',
            ),
            h('button.act', { onclick: toggle }, 'Cancel'),
          ]
        : [
            source.can.deposit
              ? actButton(
                  'button.act',
                  {
                    'data-action': 'fund-deposit-address',
                    onclick: () => fundAction('fund-deposit-address', source.id),
                  },
                  // PLURAL, because every source that has one has more than one and
                  // the singular label read as "here is the address" — which sent an
                  // operator holding VTXOs out to L1 to wait for a settlement.
                  'Deposit options',
                )
              : null,
            source.can.withdraw ? h('button.act', { onclick: toggle }, 'Withdraw') : null,
            source.can.settle
              ? actButton(
                  'button.link',
                  {
                    'data-action': 'fund-settle-deposits',
                    onclick: () => fundAction('fund-settle-deposits', source.id),
                  },
                  'settle deposits',
                )
              : null,
          ],
    ),
  )
}

/**
 * Every place this solver holds its own money, and how to move it.
 *
 * Lazily loaded rather than folded into the wallet view's own fetch: this is two
 * round trips per source and the wallet page reloads on every stream tick, so
 * hanging it off that cadence would re-read every backend every two seconds.
 */
const fundsPanel = () => {
  const f = state.data.funds
  if (f === undefined) {
    // Marked before the fetch so the re-render this triggers does not fire a
    // second one.
    state.data.funds = { sources: [], balances: {}, error: null, loading: true }
    void loadFunds()
    return h('section.panel', h('h2', 'funding'), h('p.muted', 'loading…'))
  }
  return h(
    'section.wallet-section',
    h(
      'div.wallet-section-heading',
      h('h2', 'Sources'),
      actButton(
        'button.link',
        {
          'data-action': 'fund-balance',
          onclick: () => Promise.all([loadFunds(), load('wallet')]),
        },
        'refresh',
      ),
    ),
    // The reason no button here is called "fund lightning": neither port has a
    // channel primitive, so a deposit becomes channel liquidity only at the node.
    h('p.notice', 'Deposits move a wallet, not channel capacity.'),
    f.error ? h('p.banner', f.error) : null,
    h(
      'div.panels',
      f.sources.map((source) => fundSourcePanel(source, f.balances[source.id])),
    ),
  )
}

/* ---- fund sources: END --------------------------------------------------- */

const rebalancePanel = new RebalancePanel(
  api,
  () => {
    if (state.view === 'wallet') render()
  },
  () => state.overview?.explorers,
)

const walletView = () => {
  const w = state.data.wallet
  if (!w) return h('p.muted', 'loading…')
  const pool = w.arkade.pool
  const btcRail = w.btcRail !== false
  return h(
    'div.wallet-page',
    h(
      'div.panels.wallet-balances',
      h(
        'section.panel',
        h('h2', 'Arkade'),
        h(
          'p.wallet-number',
          w.arkade.balanceError ? 'Unavailable' : sats(w.arkade.balance?.available),
          w.arkade.balanceError ? null : h('span', ' sat available'),
        ),
        h(
          'details.wallet-balance-more',
          {
            open: state.walletDetailsOpen,
            ontoggle: (e) => {
              state.walletDetailsOpen = e.target.open
            },
          },
          h('summary', 'Details'),
          h(
            'dl.kv',
            h('dt', 'Address'),
            h('dd.faint', w.arkade.addressError ? h('span.muted', w.arkade.addressError) : (w.arkade.address ?? '—')),
            h('dt', 'Balance details'),
            h(
              'dd.balance-list',
              w.arkade.balanceError ? h('span.muted', w.arkade.balanceError) : balanceRows(w.arkade.balance),
            ),
          ),
        ),
      ),
      btcRail
        ? h(
            'section.panel',
            h('h2', 'Lightning'),
            h(
              'p.wallet-number',
              w.lightning.error ? 'Unavailable' : sats(w.lightning.balance?.availableSats),
              w.lightning.error ? null : h('span', ' sat available'),
            ),
            w.lightning.error ? h('p.banner', w.lightning.error) : null,
            h(
              'dl.kv',
              h('dt', 'Incoming (sat)'),
              h('dd', w.lightning.error ? h('span.muted', '—') : sats(w.lightning.balance?.incomingSats)),
            ),
          )
        : null,
      btcRail
        ? h(
            'section.panel',
            h('h2', 'Onchain'),
            h(
              'p.wallet-number',
              w.onchain.error ? 'Unavailable' : w.onchain.feeRate,
              w.onchain.error ? null : h('span', ' sat/vB'),
            ),
            h('p.muted', w.onchain.error ?? 'Estimated network fee'),
          )
        : null,
      /* assets: begin */
      walletAssets(w),
      /* assets: end */
    ),
    /* fund sources: the one call into the block above. */
    fundsPanel(),
    btcRail ? rebalancePanel.render(h) : null,
    h(
      'section.wallet-section',
      // The number that actually constrains throughput: funding pins the coins it
      // spends, so one fat coin funds one swap and refuses the next however large.
      h(
        'div.wallet-section-heading',
        h('h2', { title: 'Each coin can fund one concurrent swap.' }, 'VTXO pool'),
        pool
          ? h(
              'div.toolbar',
              actButton(
                'button.link',
                { 'data-action': 'pool-plan', onclick: () => runAction('pool-plan', {}) },
                're-plan',
              ),
              actButton(
                'button.act.armed',
                { 'data-action': 'pool-mint', onclick: () => armDialog('pool-mint', {}) },
                'Reshape…',
              ),
            )
          : null,
      ),
      w.arkade.poolError
        ? h('p.banner', w.arkade.poolError)
        : pool
          ? h(
              'div',
              h(
                'p',
                h('b', `${pool.pieces.length} coins `),
                h('span.faint.mono', pool.pieces.slice(0, 12).map(sats).join('  ')),
              ),
              h(
                'p.muted',
                pool.plan.outputs.length
                  ? `Plan preview: ${pool.plan.reason}. Select Reshape… above to attempt a fresh plan.`
                  : `No pool transaction planned: ${pool.plan.reason}`,
              ),
              /* assets: begin — why the pieces above add up to less than the balance */
              pool.assetEncumberedSats
                ? h(
                    'p.muted',
                    `${sats(pool.assetEncumberedSats)} sat in ${pool.assetBearingPieces} coin(s) carry an asset and cannot fund a swap.`,
                  )
                : null,
              /* assets: end */
            )
          : h('p.muted', '—'),
    ),
  )
}

/** Every probe with the host it reached, on the health page. */
const backendsView = (backends) => {
  return h(
    'section.panel',
    h('h2', 'probes'),
    h(
      'table',
      h('thead', h('tr', h('th', ''), h('th', 'backend'), h('th', 'detail'), h('th', 'target'), h('th', 'checked'))),
      h(
        'tbody',
        backends.map((backend) => {
          const said = backend.ok ? backend.detail : backend.error
          return h(
            'tr',
            h('td', h(`span.dot${backend.ok ? '' : '.down'}`)),
            h('td', backend.name),
            h('td', h(`span.clip${backend.ok ? '.muted' : '.sans'}`, { title: said }, said)),
            h('td.faint', h('span.clip', { title: backend.target ?? '' }, backend.target ?? '—')),
            // The timestamp is the point: without it a frozen probe and a fresh
            // one look identical.
            h('td.faint', ago(backend.lastCheckedAt)),
          )
        }),
      ),
    ),
  )
}

const settingsView = () => {
  const s = state.data.settings
  if (!s) return h('p.muted', 'loading…')
  return h(
    'div',
    // The honest headline. Nothing here applies to a running solver, and the
    // API says so on every response rather than letting the UI imply otherwise.
    h('p.notice', s.restartNotice),
    h(
      'table',
      h('thead', h('tr', h('th', 'knob'), h('th', 'value'), h('th', 'source'), h('th', ''))),
      h(
        'tbody',
        s.knobs.map((knob) =>
          h(
            'tr',
            h('td', { title: knob.key }, knob.path ?? knob.key),
            h('td', String(knob.value)),
            h(
              'td',
              knob.source === 'override' ? h('span.muted', 'override') : h('span.faint', 'config'),
              knob.pending ? [' ', h('span.phase.phase-exposed', { title: s.restartNotice }, 'pending restart')] : null,
            ),
            h(
              'td',
              knob.editable
                ? h(
                    'span',
                    h('button.act', { onclick: () => editKnob(knob) }, 'edit'),
                    ' ',
                    knob.source === 'override'
                      ? h('button.act', { onclick: () => patchSetting(knob.key, null) }, 'clear')
                      : null,
                  )
                : h('span.faint', 'read-only'),
            ),
          ),
        ),
      ),
    ),
  )
}

/* ==== asset markets — BEGIN =============================================== *
 *
 * CRUD for the asset pairs this solver trades: which asset against which, off
 * which feed, at what spread and inside what bounds.
 *
 * Its own screen rather than rows on `settings`, for the reason
 * `admin/routes/markets.ts` gives: that page edits a compiled-in list of
 * scalars, and a market is a record an operator ADDS and DROPS.
 *
 * The draft lives here rather than on `state` so that typing into the form does
 * not re-render the console on every keystroke: a render resets the draft
 * preview beside it.
 * ========================================================================== */

/** The market being edited, or null when the form is closed. */
let marketDraft = null

// Assigned by the preview panel; a second declaration there is a load-time SyntaxError.
let schedulePreview = () => {}

const ASSET_ID = /^[0-9a-f]{68}$/

/** Labels per asset id, for the page's lifetime: the id is content-addressed and its metadata immutable. */
const assetLabels = new Map()

const assetEntry = (assetId) => {
  let entry = assetLabels.get(assetId)
  if (!entry) {
    entry = { label: null }
    // A failed lookup is forgotten so the next paint asks again; the id renders meanwhile.
    entry.ready = api(`/api/assets/${assetId}`).then(
      (label) => (entry.label = label),
      () => assetLabels.delete(assetId),
    )
    assetLabels.set(assetId, entry)
  }
  return entry
}

const labelWalletAssets = (wallet) => {
  const assets = wallet?.arkade?.balance?.assets ?? []
  assets.forEach((asset, index) => {
    if (asset.decimals !== undefined || asset.ticker || !ASSET_ID.test(asset.assetId)) return
    const entry = assetEntry(asset.assetId)
    entry.ready.then(() => {
      const label = entry.label
      if (
        state.data.wallet !== wallet ||
        label?.assetId !== asset.assetId ||
        (!label.ticker && label.decimals === undefined)
      )
        return
      // Replace the row so any open withdrawal keeps the scale it started with.
      assets[index] = { ...asset, ...label }
      if (state.view === 'wallet' && !state.dialog) render()
    })
  })
}

/**
 * A market leg, painted now from what is known and again in place when the lookup
 * lands — never via `render()`, which would take the caret out of a half-typed form.
 */
const liveLeg = (leg, paint) => {
  if (leg === null || leg === 'BTC') return h('span', 'BTC')
  if (!ASSET_ID.test(leg)) return h('span', { title: leg }, shortId(leg))
  const entry = assetEntry(leg)
  const node = h('span')
  const fill = () => refill(node, paint(entry.label ?? { assetId: leg, shortId: shortId(leg) }))
  fill()
  if (!entry.label) entry.ready.then(fill)
  return node
}

/** Ticker and short id: where the pair is the identity being read. */
const legNode = (leg) => liveLeg(leg, assetLabel)

/** Ticker alone, id on hover: where the leg only names a unit. */
const legName = (leg) => liveLeg(leg, (asset) => h('span', { title: asset.assetId }, asset.ticker ?? asset.shortId))

/** A unit in plain text (an SVG label, a title): text has no node to refill, so the first landed label repaints. */
const unitName = (unit) => {
  if (/^btc$/i.test(unit)) return 'BTC'
  if (!ASSET_ID.test(unit)) return unit
  const entry = assetEntry(unit)
  // Success only: a failed lookup drops its entry, and repainting on that would re-ask in a loop. Never where the
  // `swaps` listener holds off either; the next render there picks the label up from the cache.
  if (!entry.label) {
    entry.repaint ??= entry.ready.then(
      () => entry.label && !state.dialog && !['pricing', 'settings', 'markets'].includes(state.view) && render(),
    )
  }
  const label = entry.label
  if (!label?.ticker) return label?.shortId ?? shortId(unit)
  // A ticker is the issuer's choice, not an identity.
  const shared = [...assetLabels.values()].some((e) => e.label?.ticker === label.ticker && e.label.assetId !== unit)
  return shared ? `${label.ticker} ${label.shortId}` : label.ticker
}

const carrierRfqPriced = () => state.data.markets?.carrier?.rfqPriced === true

/** BESIDE the draft, never on it: `draftFrom` mirrors market COLUMNS, and a non-column there is one a PUT deletes. */
let carrierDefaultDraft = false

/** Sent only when the form moved it: an unchanged key stores an override row for a value the config supplies. */
const carrierDefaultOverride = () =>
  carrierDefaultDraft === carrierRfqPriced() ? {} : { ASSET_CARRIER_PRICING: String(carrierDefaultDraft) }

const openMarketForm = (draft) => {
  marketDraft = draft
  carrierDefaultDraft =
    state.view === 'pricing' ? pricingOverrides().ASSET_CARRIER_PRICING === 'true' : carrierRfqPriced()
  render()
}

const blankMarket = () => ({
  base: 'BTC',
  quote: '',
  baseDecimals: '8',
  // Left blank for the issuer lookup or the operator: a default the preview cannot catch would misprice silently.
  quoteDecimals: '',
  feedUrl: '',
  pricePath: '',
  sellBaseFeedUrl: '',
  sellBasePricePath: '',
  buyBaseFeedUrl: '',
  buyBasePricePath: '',
  toleranceBps: '10',
  feeBps: '0',
  sellBaseFeeFlat: '0',
  buyBaseFeeFlat: '0',
  sellBaseFeeBps: '',
  buyBaseFeeBps: '',
  sellBaseMin: '',
  sellBaseMax: '',
  buyBaseMin: '',
  buyBaseMax: '',
  enabled: true,
  symbol: '',
  servesOffer: false,
  servesRfq: true,
  rfqSellBase: true,
  rfqBuyBase: true,
  carrierMode: 'priced',
  marketKey: null,
})

/** Unset is blank here and `null` on the wire — never `0`, which is a spread an operator sets deliberately. */
const bpsFrom = (value) => (value === null || value === undefined ? '' : String(value))

/**
 * Every console-editable column, including ones hidden in the form. Amounts
 * are held in whole units of their leg. The store handles omitted declarations.
 */
const draftFrom = (market) => ({
  base: market.base ?? 'BTC',
  quote: market.quote ?? 'BTC',
  baseDecimals: String(market.baseDecimals),
  quoteDecimals: String(market.quoteDecimals),
  feedUrl: market.feedUrl,
  pricePath: market.pricePath,
  sellBaseFeedUrl: market.sellBaseFeedUrl ?? '',
  sellBasePricePath: market.sellBasePricePath ?? '',
  buyBaseFeedUrl: market.buyBaseFeedUrl ?? '',
  buyBasePricePath: market.buyBasePricePath ?? '',
  toleranceBps: String(market.toleranceBps),
  feeBps: String(market.feeBps),
  sellBaseFeeFlat: toHuman(String(market.sellBaseFeeFlat), market.baseDecimals),
  buyBaseFeeFlat: toHuman(String(market.buyBaseFeeFlat), market.quoteDecimals),
  sellBaseFeeBps: bpsFrom(market.sellBaseFeeBps),
  buyBaseFeeBps: bpsFrom(market.buyBaseFeeBps),
  sellBaseMin: market.sellBase ? toHuman(market.sellBase.min, market.quoteDecimals) : '',
  sellBaseMax: market.sellBase ? toHuman(market.sellBase.max, market.quoteDecimals) : '',
  buyBaseMin: market.buyBase ? toHuman(market.buyBase.min, market.baseDecimals) : '',
  buyBaseMax: market.buyBase ? toHuman(market.buyBase.max, market.baseDecimals) : '',
  enabled: market.enabled,
  symbol: market.symbol ?? '',
  servesOffer: market.servesOffer,
  servesRfq: market.servesRfq,
  rfqSellBase: market.rfqSellBase,
  rfqBuyBase: market.rfqBuyBase,
  carrierMode: market.carrierMode,
  marketKey: market.marketKey,
})

/**
 * A bound is sent only when BOTH halves are filled, because the server rejects
 * a half-stated one — one alone reads as a bound and is not one. Empty on both
 * CLOSES the direction for RFQ; only the maker-offer path reads it as the
 * deployment-wide pair.
 */
const draftBounds = (min, max) => (min.trim() === '' && max.trim() === '' ? null : { min: min.trim(), max: max.trim() })

/** Blank is null: "same as fee" for a per-direction spread, refused for a required integer — never a silent 0. */
const draftInt = (value) => {
  const trimmed = String(value ?? '').trim()
  if (trimmed === '') return null
  // Sent as raw text when invalid, so int() rejects it loudly — NaN would collapse to null, read as "inherit".
  return /^\d+$/.test(trimmed) ? Number(trimmed) : trimmed
}

/** Blank fields travel as empty strings so this console can clear an override; older consoles omit them. */
const directionalFeedBody = (d) =>
  Object.fromEntries(
    ['sellBaseFeedUrl', 'sellBasePricePath', 'buyBaseFeedUrl', 'buyBasePricePath'].map((key) => [
      key,
      String(d[key] ?? '').trim(),
    ]),
  )

/**
 * Decimals and bps go as JSON NUMBERS because they are small and the server
 * demands integers; the amount bounds go as STRINGS because they are atomic
 * units and a bigint does not survive JSON.parse.
 *
 * Amounts convert here, with the decimals in force NOW: converted as typed,
 * a later decimals fix would leave the wire 10^n off what the form shows.
 */
const marketBody = (d) => {
  // Raw text when it does not convert: the server refuses it, where a guess would misprice.
  const atomic = (key, leg) => toAtomic(d[key], d[`${leg}Decimals`]) ?? String(d[key] ?? '').trim()
  return {
    base: d.base,
    quote: d.quote,
    baseDecimals: draftInt(d.baseDecimals),
    quoteDecimals: draftInt(d.quoteDecimals),
    feedUrl: d.feedUrl,
    pricePath: d.pricePath,
    ...directionalFeedBody(d),
    toleranceBps: draftInt(d.toleranceBps),
    feeBps: draftInt(d.feeBps),
    sellBaseFeeFlat: atomic('sellBaseFeeFlat', 'base') || '0',
    buyBaseFeeFlat: atomic('buyBaseFeeFlat', 'quote') || '0',
    sellBaseFeeBps: draftInt(d.sellBaseFeeBps),
    buyBaseFeeBps: draftInt(d.buyBaseFeeBps),
    sellBase: draftBounds(atomic('sellBaseMin', 'quote'), atomic('sellBaseMax', 'quote')),
    buyBase: draftBounds(atomic('buyBaseMin', 'base'), atomic('buyBaseMax', 'base')),
    enabled: d.enabled,
    symbol: String(d.symbol ?? '').trim(),
    servesOffer: d.servesOffer,
    servesRfq: d.servesRfq,
    rfqSellBase: d.rfqSellBase,
    rfqBuyBase: d.rfqBuyBase,
    carrierMode: d.carrierMode,
  }
}

/**
 * "Add market" naming a pair already stored, or already pending in the draft, opens that market: staging
 * the blank form under its key would overwrite it. The form's own staged entry is not another market.
 */
const adoptSavedPair = () => {
  if (!marketDraft || marketDraft.marketKey) return false
  const key = pairKey(marketDraft.base, marketDraft.quote)
  const row = (state.data.markets?.markets ?? []).find((market) => market.marketKey === key)
  const pending = state.view === 'pricing' && pricingDraft.markets.has(key) && pricingSelection?.draftKey !== key
  if (!row && !pending) return false
  if (state.view !== 'pricing') {
    openMarketForm({ ...draftFrom(row), adopted: 'saved' })
    return true
  }
  // A fresh form's staged entry is its own scratch; a reopened pending market is not, and stays.
  const staged = pricingSelection?.adopted === 'pending' ? null : pricingSelection?.draftKey
  if (staged && staged !== key) {
    pricingDraft.markets.delete(staged)
    pricingMarketForms.delete(staged)
  }
  marketDraft = null
  selectPricing({ kind: 'market', key, adopted: row ? 'saved' : 'pending' }, row ? draftFrom(row) : null)
  return true
}

/** The preview's question: an amount the client sends, in atomic units, or no `amount` key at all for the ladder. */
const quoteAsk = () => {
  const gives = directions(marketDraft).find((side) => side.wire === previewDirection).gives
  const amount = toAtomic(previewAmounts[previewDirection], marketDraft[`${gives}Decimals`])
  return { direction: previewDirection, side: 'from', ...(amount ? { amount } : {}) }
}

const tip = (text) => h('span.tip', { tabindex: '0', role: 'note' }, '?', h('span.bubble', text))

const group = (title) => h('span.group', title)

/** An input bound to one draft column: it writes and reprices, and never renders, so the caret stays put. */
const field = (key, attrs, read = (text) => text) =>
  h('input', {
    value: String(marketDraft[key] ?? ''),
    ...attrs,
    oninput: (e) => (typed(key, read(e.target.value)), schedulePreview()),
  })

/** One grid row. `hidden` rather than absent, so `morph` matches the rows after it to the same nodes. */
const row = (label, explain, controls, hidden = false) => [
  h('span.label', { hidden }, label, explain ? tip(explain) : null),
  h('span.span2', { hidden }, controls),
]

const draftAssetLeg = () => (marketDraft.marketKey ? assetLeg(marketDraft) : 'quote')
const twoAssetDraft = () => !isBtcLeg(marketDraft[draftAssetLeg() === 'quote' ? 'base' : 'quote'])

const nameOf = (leg) => {
  const id = String(marketDraft[leg] ?? '').trim()
  if (leg !== draftAssetLeg() && isBtcLeg(id)) return 'BTC'
  const ticker = tickerSymbol(assetLabels.get(id)?.label)
  if (twoAssetDraft()) return ticker ?? (id ? shortId(id) : 'asset')
  return (
    String(marketDraft.symbol ?? '')
      .trim()
      .toUpperCase() ||
    ticker ||
    'asset'
  )
}

const arrow = (side) => `${nameOf(side.gives)} → ${nameOf(side.receives)}`

const pairName = () =>
  (draftAssetLeg() === 'base' ? [nameOf('quote'), nameOf('base')] : [nameOf('base'), nameOf('quote')]).join(' ⇄ ')

/** Retried only after a reload: a failure that repainted into a fresh lookup would ask forever. */
const lookupFailed = new Set()

/** The issuer's labels: undefined while the lookup is out, null when there is no id to ask about or it failed. */
const issuerLabel = (id) => {
  if (!ASSET_ID.test(id) || lookupFailed.has(id)) return null
  const entry = assetEntry(id)
  if (!entry.label && !entry.hooked) {
    entry.hooked = true
    entry.ready.then(() => {
      if (!entry.label) lookupFailed.add(id)
      if (!marketDraft || marketDraft[draftAssetLeg()] !== id) return
      fillFromLookup()
      schedulePreview()
    })
  }
  return entry.label ?? undefined
}

/** What the operator types is theirs, a cleared box included: no later fill takes it back. */
const typed = (key, value) => {
  marketDraft.typed ??= new Set()
  marketDraft.typed.add(key)
  marketDraft[key] = value
}

/** Writes only over blank or over its own last guess, so a value the operator typed is never replaced. */
const fill = (key, value) => {
  const filled = (marketDraft.filled ??= {})
  if (marketDraft.typed?.has(key) || (marketDraft[key] !== '' && marketDraft[key] !== filled[key])) return false
  filled[key] = value
  if (marketDraft[key] === value) return false
  marketDraft[key] = value
  return true
}

const symbolsTaken = () =>
  new Set(
    (state.data.markets?.markets ?? [])
      .filter((row) => row.marketKey !== marketDraft.marketKey)
      .map((row) => row.symbol),
  )

const offeredSymbol = (id, label) =>
  ASSET_ID.test(id) ? (configSymbol(state.data.settings?.knobs, id) ?? tickerSymbol(label)) : null

/** A new market only: a saved row's symbol and decimals are the operator's, whatever the issuer says now. */
const fillFromLookup = () => {
  if (marketDraft.marketKey) return false
  const leg = draftAssetLeg()
  const id = String(marketDraft[leg] ?? '').trim()
  const label = issuerLabel(id)
  const offered = twoAssetDraft() ? null : offeredSymbol(id, label)
  const symbol = fill('symbol', offered && !symbolsTaken().has(offered) ? offered : '')
  return fill(`${leg}Decimals`, String(issuerDecimals(label) ?? '')) || symbol
}

const fillLimits = (feed) => {
  if (!marketDraft || marketDraft.marketKey || twoAssetDraft() || feed?.state !== 'resolved') {
    return false
  }
  const limits = limitDefaults(feed, marketDraft.quoteDecimals)
  if (!limits) return false
  const [btcIn, assetIn] = directions(marketDraft)
  const [asset, btc] = [(atomic) => toHuman(atomic, marketDraft.quoteDecimals), (sats) => toHuman(sats, 8)]
  return [
    fill(btcIn.min, asset(limits.asset.min)),
    fill(btcIn.max, asset(limits.asset.max)),
    fill(assetIn.min, btc(limits.btc.min)),
    fill(assetIn.max, btc(limits.btc.max)),
  ].some(Boolean)
}

const readFeed = (wire = previewDirection) => {
  previewDirection = wire
  previewFeedFor = feedKey(wire)
  schedulePreview()
}

const feedReadout = () => {
  const shared = sharedFeed(marketDraft)
  if (shared.feedUrl === '') return ''
  const reading = shared.pricePath
    ? `reading ${shared.pricePath}${shared.derived ? ' (from the URL)' : ''}`
    : 'needs a JSON path'
  const current = directionFeed(marketDraft, previewDirection)
  const usesShared = current.feedUrl === shared.feedUrl && current.pricePath === shared.pricePath
  const key = `${shared.feedUrl}\0${shared.pricePath}`
  const feed = usesShared && lastFeed?.key === key ? lastFeed.feed : null
  const setPath = !shared.derived
    ? null
    : [
        ' · ',
        h('button.link', { onclick: () => ((marketDraft.pathShown = true), schedulePreview()) }, 'set a JSON path'),
      ]
  if (feed?.state === 'resolved') {
    return [
      h('b', `1 ${nameOf('base')} = ${priceText(feed.mantissa, feed.scale)} ${nameOf('quote')}`),
      ` · read ${ago(Math.floor(feed.readAt / 1000))} ago · ${reading}`,
      setPath,
    ]
  }
  return [
    feed ? `${feed.reason} · ` : '',
    h('span.faint', reading),
    usesShared && !readDraftFeed()
      ? [' ', h('button.link', { onclick: () => readFeed(previewDirection) }, 'read price')]
      : null,
    setPath,
  ]
}

/** A direction override's own price readout, including the draft the operator asked the server to fetch. */
const directionReadout = (side) => {
  const feed = directionFeed(marketDraft, side.wire)
  if (feed.feedUrl === '') return ''
  const reading = feed.pricePath
    ? `reading ${feed.pricePath}${feed.derived ? ' (from the URL)' : ''}`
    : 'needs a JSON path'
  const state = previewDirection === side.wire && lastFeed?.key === feedKey(side.wire) ? lastFeed.feed : null
  if (state?.state === 'resolved') {
    return [
      h('b', `1 ${nameOf('base')} = ${priceText(state.mantissa, state.scale)} ${nameOf('quote')}`),
      ` · read ${ago(Math.floor(state.readAt / 1000))} ago · ${reading}`,
    ]
  }
  return [
    state ? `${state.reason} · ` : '',
    h('span.faint', reading),
    readDraftFeed(side.wire) ? null : [' ', h('button.link', { onclick: () => readFeed(side.wire) }, 'read price')],
  ]
}

const marketPricingFields = (sides) => {
  const ownUrl = (side) => String(marketDraft[side.feed] ?? '').trim() !== ''
  const hasOverride = (side) => ownUrl(side) || String(marketDraft[side.path] ?? '').trim() !== ''
  const sharedSides = sides.filter((side) => {
    const max = toAtomic(marketDraft[side.max], marketDraft[`${side.receives}Decimals`])
    const quotes = marketDraft.servesRfq && marketDraft[side.open] && Boolean(max)
    return !ownUrl(side) && max !== '0' && (marketDraft.servesOffer || quotes)
  })
  const needsShared = sharedSides.length > 0 || !sides.some(ownUrl)
  const { feedUrl } = sharedFeed(marketDraft)
  const sharedRefused =
    feedUrl !== '' && previewData?.invalid?.some(({ key }) => key === 'feedUrl' || key === 'pricePath')
  const showShared = needsShared || sharedRefused
  const readShared = () => {
    if (!needsShared) return
    readFeed(
      sharedSides.find((side) => side.wire === previewDirection)?.wire ?? sharedSides[0]?.wire ?? previewDirection,
    )
  }
  if (marketDraft.pricePath !== '' || marketDraft.typed?.has('pricePath')) marketDraft.pathShown = true
  const showPath = marketDraft.pathShown === true || (feedUrl !== '' && !derivedPricePath(feedUrl))
  const showDirectionalFeeds = marketDraft.showDirectionalFeeds ?? sides.some(hasOverride)

  return h(
    'section.market-feeds',
    { 'aria-label': 'Price feeds and payout limits' },
    h(
      'div',
      { hidden: !showShared },
      h(
        'div.form-grid',
        row(
          'Shared feed',
          `Price of one ${nameOf('base')} in ${nameOf('quote')} for directions without their own feed.`,
          [
            field(
              'feedUrl',
              {
                'aria-label': 'price feed url',
                placeholder: 'https://…',
                onchange: readShared,
                onpaste: () => setTimeout(readShared),
              },
              (text) => text.trim(),
            ),
            h('span.note', feedReadout()),
          ],
        ),
        row(
          'JSON path',
          "Where the price sits in the shared feed's reply, for example /data/amount.",
          field('pricePath', { 'aria-label': 'json path', placeholder: '/data/amount', onchange: readShared }, (text) =>
            text.trim(),
          ),
          !showPath,
        ),
      ),
    ),
    h(
      'button.link',
      {
        'aria-expanded': String(showDirectionalFeeds),
        onclick: () => ((marketDraft.showDirectionalFeeds = !showDirectionalFeeds), paintMarketForm()),
      },
      showDirectionalFeeds ? 'Hide directional feeds' : 'Show directional feeds',
    ),
    sides.map((side) =>
      h(
        'section.form-grid.market-direction',
        { 'aria-label': arrow(side) },
        h(
          'div.group.direction-heading',
          h('span', arrow(side)),
          h(
            'label.check',
            h('input', {
              type: 'checkbox',
              'aria-label': `${arrow(side)} open`,
              checked: marketDraft[side.open],
              oninput: (e) => ((marketDraft[side.open] = e.target.checked), schedulePreview()),
            }),
            ' RFQ quotes',
          ),
        ),
        row(
          'Feed URL',
          `Price of one ${nameOf('base')} in ${nameOf('quote')}. Leave blank to use the shared feed.`,
          [
            field(
              side.feed,
              {
                'aria-label': `${arrow(side)} price feed url`,
                placeholder: showShared ? 'Use shared URL' : 'https://…',
                onchange: () => readFeed(side.wire),
                onpaste: () => setTimeout(() => readFeed(side.wire)),
              },
              (text) => text.trim(),
            ),
            hasOverride(side) ? h('span.note', directionReadout(side)) : null,
          ],
          !showDirectionalFeeds,
        ),
        row(
          'JSON path',
          'Leave blank to use the default path for this feed.',
          field(
            side.path,
            {
              'aria-label': `${arrow(side)} json path`,
              placeholder: '/data/amount',
              onchange: () => readFeed(side.wire),
            },
            (text) => text.trim(),
          ),
          !showDirectionalFeeds,
        ),
        limitRow(side),
      ),
    ),
    h('p.note', `Live RFQ · ${rfqDirectionLine()}`),
  )
}

const assetNote = (id, label, issuer, said) => {
  if (id === '') return 'paste an Arkade asset id'
  if (!ASSET_ID.test(id)) return 'an asset id is 68 lowercase hex characters'
  if (label === undefined) return 'looking up the asset…'
  if (label === null) return 'the asset lookup failed — enter its decimals'
  const named = [label.name, label.ticker].filter(Boolean).join(' · ')
  if (issuer === null) return `${named || 'the issuer published no metadata'} — enter its decimals`
  return [
    `${named ? `${named} · ` : ''}${issuer} decimals`,
    said !== null && said !== issuer
      ? h('span.phase.phase-failed', `issuer says ${issuer}, this form says ${said}`)
      : '',
  ]
}

const limitWarning = (side, digits) => {
  const [min, max] = [marketDraft[side.min], marketDraft[side.max]].map((value) => String(value ?? '').trim())
  if (min === '' && max === '') {
    return marketDraft.servesRfq && marketDraft[side.open] ? 'Set both limits to answer RFQs.' : ''
  }
  if (min === '' || max === '') return 'needs both limits'
  if (digits === null) return `set the ${nameOf(side.receives)} decimals to price these`
  return toAtomic(min, digits) !== null && toAtomic(max, digits) !== null ? '' : `not an amount with ${digits} decimals`
}

const limitRow = (side) => {
  const digits = decimalsOf(marketDraft[`${side.receives}Decimals`])
  const unit = nameOf(side.receives)
  const bound = (key, label) =>
    h(
      'label',
      h('span.note', `${label} ${unit}`),
      field(side[key], { 'aria-label': `${arrow(side)} ${key}`, inputmode: 'decimal' }),
    )
  return row('Payout limits', 'Bounds on what the client receives per swap.', [
    h('div.limit', bound('min', 'Minimum'), bound('max', 'Maximum')),
    h('span.note', limitWarning(side, digits)),
  ])
}

/** Blank goes out as "0": the server refuses an empty flat fee rather than reading it as none. */
const flatFee = (side) =>
  h(
    'span.pair',
    `${arrow(side)} `,
    field(side.flat, { 'aria-label': `${arrow(side)} flat fee`, class: 'amount', inputmode: 'decimal' }),
    ` ${nameOf(side.gives)}`,
  )

const checkbox = (label, key, hint) =>
  h(
    'label.check.toolbar',
    { title: hint },
    h('input', {
      type: 'checkbox',
      ...(marketDraft[key] ? { checked: true } : {}),
      oninput: (e) => ((marketDraft[key] = e.target.checked), schedulePreview()),
    }),
    label,
  )

/** The default this market's `inherit` points at. Edited HERE as well as on settings because the pair is
 *  the one save that spans both stores, and the ordered save has nothing to sequence until one exists. */
const carrierDefaultField = () =>
  h(
    'label.check.toolbar',
    { title: 'offers.carrierPricing, deployment-wide — saved with this market, in one ordered save' },
    h('input', {
      type: 'checkbox',
      ...(carrierDefaultDraft ? { checked: true } : {}),
      oninput: (e) => ((carrierDefaultDraft = e.target.checked), schedulePreview()),
    }),
    'price the carrier by default',
  )

/** The carrier default rides the same request rather than a second one: the ordering this
 *  route promises is a property of ONE save, so a form split across two has none of it. */
const saveMarket = async () => {
  try {
    await applyPricing(api, { markets: [marketBody(marketDraft)], overrides: carrierDefaultOverride() })
    marketDraft = null
    state.banner = null
    await load('markets')
  } catch (error) {
    // Re-read first: an ordered save can land one half.
    await load('markets')
    // Left OPEN on failure, deliberately. Every refusal here names one field,
    // and closing the form would make the operator retype ten others to fix it.
    fail(error)
  }
}

const deleteMarket = async (key) => {
  try {
    await api(`/api/markets/${encodeURIComponent(key)}`, { method: 'DELETE' })
    state.banner = null
    await load('markets')
  } catch (error) {
    fail(error)
  }
}

/* ---- the preview -------------------------------------------------------- */

const PREVIEW_DEBOUNCE_MS = 300

/** The panel's own node: a refresh replaces its contents, never the whole console. */
let previewNode = null
let previewData = null
let previewError = null
let previewTimer = null
let previewDirection = 'sell_base'
let previewSide = 'from'
/** Whole units, as typed, per direction: each names a different leg. */
let previewAmounts = { sell_base: '', buy_base: '' }
let quoteNode = null
let previewRequest = 0
let previewInFlight = false
/** The draft feed the operator asked to read. Never sent unasked: the form would otherwise fetch every typed prefix. */
let previewFeedFor = null
const feedKey = (wire = previewDirection) => {
  const feed = directionFeed(marketDraft, wire)
  return `${feed.feedUrl}\0${feed.pricePath}`
}
const readDraftFeed = (wire = previewDirection) => previewFeedFor === feedKey(wire)
/** Kept across the null `previewData` every keystroke leaves, so the form's price readout does not blink. */
let lastFeed = null

// Feed fetches stay bounded by the server's 15s cache; this only decides how soon a fresh read shows.
const PREVIEW_REFRESH_MS = 5_000
setInterval(() => {
  if (marketDraft && previewNode?.isConnected && !previewTimer && !previewInFlight) void refreshPreview()
}, PREVIEW_REFRESH_MS)

// Assigned only: Task 10 declares `schedulePreview`, a second declaration is a load-time SyntaxError.
schedulePreview = () => {
  paintMarketForm()
  if (state.view === 'pricing') {
    syncPricingMarket()
    paintPricingChanges()
    paintPricingTable()
    previewRequest++
    previewData = null
    if (previewNode) paintPreview()
  }
  if (previewTimer) clearTimeout(previewTimer)
  previewTimer = setTimeout(() => {
    previewTimer = null
    void refreshPreview()
  }, PREVIEW_DEBOUNCE_MS)
}

const refreshPreview = async () => {
  if ((!marketDraft && !(state.view === 'pricing' && pricingSelection?.kind === 'corridor')) || !previewNode) return
  const request = ++previewRequest
  const asked = marketDraft ? feedKey() : null
  previewInFlight = true
  try {
    const next = await api('/api/pricing/preview', {
      method: 'POST',
      body: JSON.stringify(
        state.view === 'pricing'
          ? pricingPreviewRequest()
          : {
              target: 'market',
              market: marketBody(marketDraft),
              marketKey: marketDraft.marketKey,
              ...quoteAsk(),
              readDraftFeed: readDraftFeed(),
            },
      ),
    })
    if (request !== previewRequest) return
    previewData = next
    previewError = null
    if (asked !== null && next?.feed) lastFeed = { key: asked, feed: next.feed }
    if (fillLimits(next?.feed)) schedulePreview()
    else paintMarketForm()
  } catch (error) {
    if (request !== previewRequest) return
    previewData = null
    previewError = error instanceof Error ? error.message : String(error)
  } finally {
    if (request === previewRequest) previewInFlight = false
  }
  paintPreview()
}

const paintPreview = () => {
  if (!previewNode) return
  if (quoteNode) {
    paintQuoteControls()
    clear(quoteNode)
    return void quoteNode.appendChild(quoteBody())
  }
  clear(previewNode)
  previewNode.appendChild(h('h2', 'preview — what a client is quoted'))
  previewNode.appendChild(previewBody())
}

const segment = (options, current, onPick) =>
  h(
    'span.seg',
    { role: 'group' },
    options.map(([value, label]) =>
      h(
        'button',
        {
          'aria-pressed': value === current ? 'true' : 'false',
          onclick: () => (onPick(value), paintPreview(), void refreshPreview()),
        },
        label,
      ),
    ),
  )

const unit = (amount, decimals, label) => {
  const digits = Number(decimals) || 0
  if (digits === 0) return `${BigInt(amount).toLocaleString('en-US')} ${label}`
  const negative = amount.startsWith('-')
  const raw = (negative ? amount.slice(1) : amount).padStart(digits + 1, '0')
  const whole = BigInt(raw.slice(0, -digits)).toLocaleString('en-US')
  return `${negative ? '-' : ''}${whole}.${raw.slice(-digits)} ${label}`
}

const priceText = (mantissa, scale) => {
  const text = unit(mantissa, scale, '').trim()
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text
}

/** A preview leg is 'BTC' or an asset id; the market's own symbol names the asset. */
const amountIn = (amount, decimals, leg) =>
  `${unit(amount, decimals, '')}${leg === 'BTC' ? 'BTC' : nameOf(leg === marketDraft.base ? 'base' : 'quote')}`

const REFUSED = {
  amount_out_of_range: 'outside the limits for this direction',
  fee_consumes_swap: 'the fees would take the whole amount',
  price_unavailable: 'no usable price',
  unsupported_pair: 'this pair is not quoted',
}

/** A refused field in the form's words; the reason itself still uses the API's. */
const fieldName = (key) => {
  const side = directions(marketDraft).find((s) => [s.bound, s.flat, s.bps, s.feed, s.path].includes(key))
  if (side) {
    const field =
      key === side.bound
        ? 'limits'
        : key === side.flat
          ? 'flat fee'
          : key === side.bps
            ? 'fee'
            : key === side.feed
              ? 'price feed'
              : 'JSON path'
    return `${arrow(side)} ${field}`
  }
  if (key === 'baseDecimals' || key === 'quoteDecimals') return `${nameOf(key.slice(0, -'Decimals'.length))} decimals`
  return { feeBps: 'fee', toleranceBps: 'tolerance', feedUrl: 'price feed', pricePath: 'JSON path' }[key] ?? key
}

const carrierText = (sample, legs, carrier) =>
  legs.from !== 'BTC' && legs.to !== 'BTC'
    ? `${carrier.sats} sats on each leg`
    : sample.carrierCharged !== '0'
      ? `${sats(sample.carrierCharged)} sats, paid by the client`
      : sample.carrierReturned !== '0'
        ? `${sats(sample.carrierReturned)} sats paid back, included in what they receive`
        : legs.from === 'BTC'
          ? `not charged: we pay the ${carrier.sats} sats`
          : 'not paid back'

const quoteResult = (side, feed) => {
  const { samples = [], legs, carrier, breakEven, samplesReason } = previewData
  if (String(previewAmounts[previewDirection] ?? '').trim() === '') {
    const closed = samples.length === 0 && samplesReason ? `nothing to price — ${samplesReason}` : null
    return h('p.muted', closed ?? 'Type what the client sends to see what they receive.')
  }
  const asked = quoteAsk().amount
  if (!asked) return h('p.notice', `not an amount of ${nameOf(side.gives)} at its decimals`)
  const sample = samples.find((candidate) => candidate.amount === asked)
  if (!sample) return h('p.notice', 'the server sent no answer for this amount')
  if (!sample.ok) {
    const [min, max] = [side.min, side.max].map((key) => String(marketDraft[key] ?? '').trim())
    return h(
      'p.notice',
      h('span.phase.phase-failed', REFUSED[sample.reason] ?? sample.reason),
      sample.reason === 'amount_out_of_range'
        ? min && max
          ? ` — the client may receive ${min}–${max} ${nameOf(side.receives)}`
          : ' — this direction has no limits, so it is closed'
        : '',
    )
  }
  const belowBreakEven = breakEven?.kind === 'at' && BigInt(sample.fromAmount) < BigInt(breakEven.amountSats)
  const flat = sample.flatFee === '0' ? '' : ` + ${amountIn(sample.flatFee, legs.fromDecimals, legs.from)} flat`
  const fee =
    sample.spreadFee === '0' && !flat ? 'none' : `${amountIn(sample.spreadFee, legs.toDecimals, legs.to)}${flat}`
  return h(
    'table.ladder',
    h(
      'tbody',
      h('tr', h('td', 'client sends'), h('td.num', amountIn(sample.fromAmount, legs.fromDecimals, legs.from))),
      h(
        `tr${belowBreakEven ? '.loss' : ''}`,
        h('td', 'client receives'),
        h('td.num', amountIn(sample.toAmount, legs.toDecimals, legs.to)),
      ),
      h('tr', h('td', 'fee'), h('td.num', fee, sample.marginBps === null ? '' : ` · ${sample.marginBps} bps`)),
      h('tr', h('td', 'carrier'), h('td.num', carrierText(sample, legs, carrier))),
      h(
        'tr',
        h('td', 'price used'),
        h('td.num', `1 ${nameOf('base')} = ${priceText(feed.mantissa, feed.scale)} ${nameOf('quote')}`),
      ),
    ),
  )
}

const breakEvenBlock = (breakEven) => {
  if (breakEven.kind === 'never') {
    return h(
      'div.breakeven',
      h('b', 'At a zero spread this direction never breaks even.'),
      ' We fund the carrier out of margin on every payout and earn nothing back.',
    )
  }
  if (breakEven.kind !== 'at') return null
  return h(
    'div.breakeven',
    h('b', `Below ${BigInt(breakEven.amountSats).toLocaleString('en-US')} sats this direction loses money.`),
    ` The carrier is not priced into the quote, so we pay it out of margin. Switch the carrier on and it is` +
      ' recovered in full — margin is then flat at every size and there is no loss-making range at all.',
  )
}

/** `resolveAssetQuote` is the only refusal this previews; the orchestrator also
 *  refuses on inventory, a per-requester rate limit and a reused rfq id, none of
 *  which are properties of the draft being edited, so they are named, not simulated. */
const scopeLine = () =>
  h(
    'p.faint',
    'This preview prices the configuration only. It does not check inventory, the per-customer rate limit, ' +
      'or a repeated request id — a real quote can still be turned down for any of those.',
  )

const refusedFields = (describe) =>
  h(
    'div',
    h('p.muted', 'nothing is priced while a field is refused:'),
    previewData.invalid.map((item) => h('p.faint', `${describe(item.key)} — ${item.reason}`)),
  )

/** A corridor's ladder; a market prices one typed amount instead, in `quoteBody`. */
const previewBody = () => {
  if (previewError) return h('p.muted', previewError)
  if (!previewData) return h('p.muted', 'pricing…')
  return previewData.invalid.length > 0 ? refusedFields((key) => key) : corridorPreviewBody()
}

const quoteBody = () => {
  if (!marketDraft.marketKey && !ASSET_ID.test(String(marketDraft[draftAssetLeg()] ?? '').trim())) {
    return h('p.muted', 'Paste the asset id to price this market.')
  }
  if (previewError) return h('p.muted', previewError)
  if (!previewData) return h('p.muted', 'pricing…')
  if ((previewData.invalid ?? []).length > 0) return refusedFields(fieldName)
  const feed = previewData.feed
  if (feed?.state !== 'resolved') return h('p.notice', `no price yet — ${feed?.reason ?? 'the feed did not answer'}`)
  // Samples match by atomic amount alone, and 1 BTC and 100 units at 6 decimals are the same number.
  if (previewData.direction !== previewDirection) return h('p.muted', 'pricing…')
  const side = directions(marketDraft).find((candidate) => candidate.wire === previewDirection)
  return h(
    'div',
    marketDraft[side.open] ? null : h('p.notice', `${arrow(side)} is switched off: the client cannot trade this way.`),
    quoteResult(side, feed),
    breakEvenBlock(previewData.breakEven ?? { kind: 'none' }),
    scopeLine(),
  )
}

let quoteControlsNode = null

/** Morphed, not rebuilt: the amount box keeps the caret through every repaint. */
const paintQuoteControls = () => {
  const sides = directions(marketDraft)
  const side = sides.find((candidate) => candidate.wire === previewDirection)
  morphChildren(
    quoteControlsNode,
    h(
      'div',
      h(
        'p.toolbar',
        segment(
          sides.map((candidate) => [candidate.wire, arrow(candidate)]),
          previewDirection,
          (value) => (previewDirection = value),
        ),
        h('span.faint', 'client sends'),
        h('input.amount', {
          'aria-label': 'amount the client sends',
          inputmode: 'decimal',
          value: previewAmounts[previewDirection],
          oninput: (e) => ((previewAmounts[previewDirection] = e.target.value), schedulePreview()),
        }),
        h('span', nameOf(side.gives)),
      ),
    ),
  )
}

const previewPanel = () => {
  quoteControlsNode = marketDraft ? h('div') : null
  quoteNode = marketDraft ? h('div') : null
  previewNode = h(
    'section.panel.sticky',
    quoteNode ? [h('h2', 'preview — what a client is quoted'), quoteControlsNode, quoteNode] : null,
  )
  // Repainted through these references; see `clear`.
  previewNode.painted = true
  paintPreview()
  schedulePreview()
  return previewNode
}

/** What is IN FORCE, not what the form asks for. `offerCharged` stays read-only: in no `editableKeys()`, and boot-read. */
const carrierPolicyLine = () => {
  const c = state.data.markets?.carrier
  if (!c) return '—'
  const who = [c.rfqPriced ? 'rfq quotes' : null, c.offerCharged ? 'offers' : null].filter(Boolean)
  return who.length === 0 ? `nobody — we fund ${c.sats} sats per asset payout` : `charged on ${who.join(' + ')}`
}

const rfqDirectionLine = () => {
  const row = (state.data.markets?.markets ?? []).find((market) => market.marketKey === marketDraft.marketKey)
  const open = row?.rfqDirections
  if (!open) return 'not quoting yet — apply first'
  const names = directions(marketDraft)
    .filter((side) => open[side.bound])
    .map(arrow)
  return names.length === 0 ? 'both closed' : names.join(' + ')
}

let formArgs = []

const marketForm = (save = saveMarket, close = () => ((marketDraft = null), render()), saveLabel = 'Save') => {
  formArgs = [save, close, saveLabel]
  const saved = Boolean(marketDraft.marketKey)
  const leg = draftAssetLeg()
  const assetPair = twoAssetDraft()
  const id = String(marketDraft[leg] ?? '').trim()
  const label = issuerLabel(id)
  const issuer = issuerDecimals(label)
  const sides = directions(marketDraft)
  const [btcIn, assetIn] = sides
  const offered = assetPair ? null : offeredSymbol(id, label)
  const taken = offered !== null && symbolsTaken().has(offered)
  const savedSymbol = (state.data.markets?.markets ?? []).find((row) => row.marketKey === marketDraft.marketKey)?.symbol
  // From what was saved or offered, never from the typed value, so the box being typed into stays shown.
  const askSymbol = saved
    ? !savedSymbol
    : assetPair || (ASSET_ID.test(id) && label !== undefined && (offered === null || taken))
  const symbol = String(marketDraft.symbol ?? '')
    .trim()
    .toUpperCase()
  const source =
    !symbol || (saved && symbol === savedSymbol)
      ? ''
      : symbol === configSymbol(state.data.settings?.knobs, id)
        ? 'from the config'
        : symbol === tickerSymbol(label)
          ? "the issuer's ticker"
          : 'set under Advanced'
  const sats = state.data.markets?.carrier?.sats ?? '?'
  const charged = carrierCharged(marketDraft.carrierMode, carrierDefaultDraft)
  const adopted = state.view === 'pricing' ? pricingSelection?.adopted : marketDraft.adopted
  return h(
    'section.panel.market-form',
    // Said here as well as in the notice above the table, which is read after the save.
    h(
      'h2',
      {
        title:
          'Tightening the price, tolerance or bounds also re-judges maker offers already recorded as fillable: ' +
          'they are refused rather than filled at the old terms, and the maker is not told why their offer went unfilled.',
      },
      saved ? `${pairName()} market` : 'Add market',
    ),
    h(
      'p.notice',
      { hidden: !adopted },
      adopted === 'pending'
        ? `${pairName()} is already in your pending changes — editing it.`
        : `${pairName()} already exists — editing it.`,
    ),
    h(
      'div.form-grid',
      row(
        assetPair ? 'Quote asset' : 'Asset',
        'The asset name, ticker and decimals come from issuer metadata. To trade against a second asset, set its ID under Advanced.',
        [
          h('input', {
            'aria-label': 'asset id',
            value: id,
            readonly: saved,
            placeholder: '68-character asset id',
            oninput: (e) => {
              marketDraft[leg] = e.target.value.trim()
              if (adoptSavedPair()) return
              fillFromLookup()
              schedulePreview()
            },
          }),
          h('span.note', assetNote(id, label, issuer, decimalsOf(marketDraft[`${leg}Decimals`]))),
        ],
      ),
      row(
        'Decimals',
        null,
        [
          field(
            `${leg}Decimals`,
            { 'aria-label': `${nameOf(leg)} decimals`, class: 'short', inputmode: 'numeric' },
            (text) => text.trim(),
          ),
          h('span.note', 'nothing to check it against: confirm it with whoever issued the asset'),
        ],
        !(ASSET_ID.test(id) && label !== undefined && issuer === null),
      ),
      row('Symbol', 'The short name quotes and the config use for this market. No two markets may share one.', [
        h(
          'span',
          { hidden: askSymbol },
          symbol || h('span.faint', ASSET_ID.test(id) ? 'looking up…' : 'follows the asset'),
          source ? h('span.faint', ` · ${source}`) : null,
        ),
        field('symbol', { hidden: !askSymbol, 'aria-label': 'symbol', class: 'short', placeholder: offered ?? '' }),
        h(
          'span.note',
          taken
            ? `${offered} already names another market — choose another`
            : askSymbol && !symbol
              ? 'required to answer RFQ quotes: 1–12 letters or digits'
              : '',
        ),
      ]),
      row(
        'Fee',
        'Our margin, taken out of what the client receives: 50 bps is half of one percent. Advanced can set each direction apart.',
        [
          field('feeBps', { 'aria-label': 'fee bps', class: 'short', inputmode: 'numeric' }),
          ' bps ',
          h('span.faint', '0 = free'),
          h(
            'span.note',
            sides
              .filter((side) => String(marketDraft[side.bps] ?? '').trim() !== '')
              .map((side) => `${arrow(side)} charges ${marketDraft[side.bps]} bps, set under Advanced. `),
          ),
        ],
      ),
      row(
        'Carrier',
        'An asset never moves alone — it rides on a small amount of bitcoin called the carrier, and with this ' +
          'switched off we pay for it ourselves on every asset we send.',
        [
          h(
            'label.check',
            h('input', {
              type: 'checkbox',
              'aria-label': 'the client pays the carrier',
              checked: charged,
              oninput: (e) => ((marketDraft.carrierMode = carrierModeFor(e.target.checked)), schedulePreview()),
            }),
            ' the client pays it',
          ),
          h(
            'span.note',
            charged
              ? `Each asset rides on ${sats} sats: the client pays them on ${arrow(btcIn)} and gets them back on ${arrow(assetIn)}.`
              : `We pay the ${sats} sats on every ${arrow(btcIn)} swap.`,
            marketDraft.carrierMode === 'inherit' ? ' Following the deployment default (Advanced).' : '',
          ),
        ],
        assetPair,
      ),
    ),
    marketPricingFields(sides),
    h(
      'details.advanced',
      h('summary', 'Advanced'),
      h(
        'div.form-grid',
        group('decimals and symbol'),
        row(
          'Base asset ID',
          'Leave BTC here for a bitcoin market. Enter an Arkade asset ID to trade two assets.',
          [
            h('input', {
              'aria-label': 'base asset id',
              value: marketDraft.base,
              readonly: saved,
              oninput: (e) => {
                const id = e.target.value.trim()
                if (id !== marketDraft.base) marketDraft.baseDecimals = isBtcLeg(id) ? '8' : ''
                if (isBtcLeg(id) !== isBtcLeg(marketDraft.base)) {
                  for (const { min, max } of sides) {
                    for (const key of [min, max]) {
                      if (marketDraft.filled?.[key] === marketDraft[key] && !marketDraft.typed?.has(key)) {
                        marketDraft[key] = ''
                      }
                    }
                  }
                }
                marketDraft.base = id
                if (ASSET_ID.test(String(marketDraft.quote ?? '').trim()) && adoptSavedPair()) return
                fillFromLookup()
                schedulePreview()
              },
            }),
          ],
          saved && !assetPair,
        ),
        row(
          'Decimals',
          "Digits after the point in each leg's smallest unit; bitcoin has 8. A wrong value misprices by a power of " +
            'ten — 100× for 6 against 8 — and the preview cannot show it, because it divides by the same digits.',
          ['base', 'quote'].map((key) =>
            h(
              'span.pair',
              field(
                `${key}Decimals`,
                { 'aria-label': `${nameOf(key)} decimals`, class: 'short', inputmode: 'numeric' },
                (text) => text.trim(),
              ),
              ` ${nameOf(key)} `,
            ),
          ),
        ),
        row(
          'Symbol',
          'Replaces the symbol the config or the issuer offered.',
          [field('symbol', { 'aria-label': 'symbol override', class: 'short' })],
          askSymbol,
        ),
        group('what we charge'),
        row(
          'Fee per direction',
          'Our margin for one direction only, in bps. Blank uses the fee above.',
          sides.map((side) =>
            h(
              'span.pair',
              `${arrow(side)} `,
              field(side.bps, {
                'aria-label': `${arrow(side)} fee bps`,
                class: 'short',
                inputmode: 'numeric',
                placeholder: String(marketDraft.feeBps || 0),
              }),
              ' bps ',
            ),
          ),
        ),
        row(
          'Flat fee',
          'A fixed amount taken from what the client sends, before the margin.' +
            (assetPair ? '' : ` With the carrier off, ${toHuman(sats, 8)} BTC on ${arrow(btcIn)} covers it.`),
          sides.map(flatFee),
        ),
        row(
          'Tolerance',
          "How far a maker's own price may sit from the feed before we refuse the offer. RFQ quotes never read it.",
          [
            field('toleranceBps', { 'aria-label': 'tolerance bps', class: 'short', inputmode: 'numeric' }),
            ' bps ',
            h('span.faint', 'maker offers only'),
          ],
        ),
        group('serving'),
        row('Serves', null, [
          checkbox('answer RFQ quotes', 'servesRfq', 'answers RFQ quote requests — live'),
          checkbox(
            'also serve maker offers',
            'servesOffer',
            'takes maker offer packets — live on a running offer path; starting a missing path needs a restart',
          ),
          checkbox(
            'market on',
            'enabled',
            'A switched-off market is served by nothing. It stays set up, so turning it back on does not mean retyping the asset id.',
          ),
        ]),
        row(
          'Carrier',
          null,
          [
            h(
              'label.check.toolbar',
              h('input', {
                type: 'checkbox',
                'aria-label': 'follow the deployment default',
                checked: marketDraft.carrierMode === 'inherit',
                oninput: (e) => (
                  (marketDraft.carrierMode = e.target.checked ? 'inherit' : carrierModeFor(carrierDefaultDraft)),
                  schedulePreview()
                ),
              }),
              'follow the deployment default',
            ),
            h('span.note', `deployment default: ${carrierPolicyLine()}`),
            state.view === 'pricing' ? null : carrierDefaultField(),
          ],
          assetPair,
        ),
      ),
    ),
    h('p.toolbar', h('button.act', { onclick: save }, saveLabel), h('button.act', { onclick: close }, 'Close editor')),
  )
}

/** Patched in place, as the status bar is: a held, painted form would have `render()` replace every input in it. */
const paintMarketForm = () => {
  const live = marketDraft && document.querySelector('section.market-form')
  if (live) morph(live, marketForm(...formArgs))
}

const NOTHING_TITLE =
  'No path fills this market. RFQ follows an enabled row with serves_rfq, a symbol and a bound; ' +
  'the offer path needs serves_offer and a restart.'

// `nothing` gets the failure chip: the row says `trading`, the offer is
// published, and nothing else in the console says the solver is not listening.
// A gap is louder still — the row asks for something this process cannot do.
const capabilityCell = (paths, gaps) =>
  h(
    'td',
    paths.length === 0
      ? h('span.phase.phase-failed', { title: NOTHING_TITLE }, 'nothing')
      : h('span.muted', paths.join(' + ')),
    ...gaps.map((gap) => h('span.phase.phase-failed', { title: gap.detail }, gap.kind)),
  )

const marketsView = () => {
  const m = state.data.markets
  if (!m) return h('p.muted', 'loading…')
  const active = new Set(m.active)
  return h(
    'div',
    // Live on this process: a market added now is quoted on the next RFQ.
    h('p.notice', m.restartNotice),
    h('p.toolbar', h('button.act', { onclick: () => openMarketForm(blankMarket()) }, 'add market')),
    marketDraft ? h('div.split', marketForm(), previewPanel()) : null,
    m.markets.length === 0
      ? h('p.muted', 'no markets configured — this solver trades no asset pairs and refuses every offer')
      : h(
          'table',
          h(
            'thead',
            h(
              'tr',
              h('th', 'pair'),
              h('th', 'feed'),
              h('th', 'tolerance'),
              h('th', 'fee'),
              h('th', 'state'),
              h('th', 'served by'),
              h('th', ''),
            ),
          ),
          h(
            'tbody',
            m.markets.map((market) => {
              const directional = [
                ['sell base', market.sellBaseFeedUrl, market.sellBasePricePath],
                ['buy base', market.buyBaseFeedUrl, market.buyBasePricePath],
              ].flatMap(([label, url, path]) =>
                url || path ? [`${label}: ${url ?? market.feedUrl}${path ? ` ${path}` : ''}`] : [],
              )
              return h(
                'tr',
                h('td', { title: market.marketKey }, legNode(market.base), ' / ', legNode(market.quote)),
                h(
                  'td.faint',
                  {
                    title: [`${market.feedUrl} ${market.pricePath}`, ...directional].filter(Boolean).join('\n'),
                  },
                  shortId(market.feedUrl),
                  directional.length > 0 ? ` +${directional.length} directional` : null,
                ),
                h('td.num', `${market.toleranceBps} bps`),
                h(
                  'td.num',
                  `${market.feeBps} bps + ${market.sellBaseFeeFlat} `,
                  legName(market.base),
                  ` atomic / ${market.buyBaseFeeFlat} `,
                  legName(market.quote),
                  ' atomic',
                ),
                h(
                  'td',
                  // Enabled+active is trading; enabled+not-active is a row
                  // replaceMarkets has not yet attached (should not stick).
                  !market.enabled
                    ? h('span.muted', 'disabled')
                    : active.has(market.marketKey)
                      ? h('span.muted', 'trading')
                      : h('span.phase.phase-exposed', 'not quoting'),
                ),
                // A SECOND axis, never folded into `state`: a market can read
                // `trading` and be filled by nothing.
                capabilityCell(market.serving ?? [], market.gaps ?? []),
                h(
                  'td',
                  h('button.act', { onclick: () => openMarketForm(draftFrom(market)) }, 'edit'),
                  ' ',
                  h('button.act', { onclick: () => deleteMarket(market.marketKey) }, 'delete'),
                ),
              )
            }),
          ),
        ),
  )
}

/* ==== asset markets — END ================================================= */

/* ---- unified pricing ---------------------------------------------------- */

const pricingDraft = new PricingDraft()
const pricingMarketForms = new Map()
let pricingSelection = null
let pricingOriginal = null
let pricingChangesNode = null
let pricingTableNode = null
let pricingOutcome = null

const BTC_CORRIDORS = [
  { key: 'arkade:BTC->lightning:BTC', stem: 'LN_SEND', label: 'Arkade → Lightning' },
  { key: 'lightning:BTC->arkade:BTC', stem: 'LN_RECEIVE', label: 'Lightning → Arkade' },
  { key: 'arkade:BTC->onchain:BTC', stem: 'ONCHAIN_SEND', label: 'Arkade → onchain' },
]

const pricingKnobs = () => state.data.settings?.knobs ?? []
const pricingOverrides = () => pricingDraft.previewOverrides(pricingKnobs())

const syncPricingMarket = () => {
  if (!marketDraft || pricingDraft.busy || pricingSelection?.kind !== 'market') return
  const body = marketBody(marketDraft)
  const stored = state.data.markets.markets.some((row) => row.marketKey === pricingSelection.key)
  const key = stored ? pricingSelection.key : pairKey(body.base, body.quote)
  if (JSON.stringify(body) === pricingOriginal) {
    const stagedKey = pricingSelection.draftKey ?? key
    pricingDraft.markets.delete(stagedKey)
    pricingMarketForms.delete(stagedKey)
  } else {
    if (pricingSelection.draftKey && pricingSelection.draftKey !== key) {
      pricingDraft.markets.delete(pricingSelection.draftKey)
      pricingMarketForms.delete(pricingSelection.draftKey)
    }
    pricingSelection.draftKey = key
    pricingDraft.stageMarket(key, body)
    pricingMarketForms.set(key, { ...marketDraft })
  }
}

const stagePricingOverride = (key, value) => {
  const knob = pricingKnobs().find((item) => item.key === key)
  if (!knob) return
  if (value !== null && value === String(knob.value)) delete pricingDraft.overrides[key]
  else pricingDraft.stageOverride(key, value)
}

const selectPricing = (selection, draft = null, push = true) => {
  syncPricingMarket()
  previewRequest++
  previewData = null
  previewError = null
  pricingSelection = selection
  if (selection?.key && pricingDraft.markets.has(selection.key)) selection.draftKey = selection.key
  if (selection?.kind === 'market') {
    const saved = state.data.markets.markets.find((row) => row.marketKey === selection.key)
    pricingOriginal = JSON.stringify(marketBody(saved ? draftFrom(saved) : blankMarket()))
    marketDraft = { ...(pricingMarketForms.get(selection.key) ?? draft ?? (saved ? draftFrom(saved) : blankMarket())) }
    carrierDefaultDraft = pricingOverrides().ASSET_CARRIER_PRICING === 'true'
  } else marketDraft = null
  route(push)
  render()
}

const pricingPreviewRequest = () =>
  pricingSelection?.kind === 'corridor'
    ? { target: 'corridor', corridor: pricingSelection.key, side: previewSide, overrides: pricingOverrides() }
    : {
        target: 'market',
        market: marketBody(marketDraft),
        ...quoteAsk(),
        readDraftFeed: readDraftFeed(),
        overrides: { ASSET_CARRIER_PRICING: pricingOverrides().ASSET_CARRIER_PRICING },
      }

const applyPricingDraft = async () => {
  syncPricingMarket()
  if (!pricingDraft.size || pricingDraft.busy) return
  const unbounded = [...pricingDraft.markets.values()].flatMap((body) =>
    unboundedOpenDirections(body).map((side) => {
      const twoAssets = !isBtcLeg(body.base) && !isBtcLeg(body.quote)
      const name = (leg) => (twoAssets ? shortId(body[leg]) : isBtcLeg(body[leg]) ? 'BTC' : body.symbol || 'the asset')
      return `${name(side.gives)} → ${name(side.receives)}`
    }),
  )
  if (unbounded.length > 0) {
    pricingOutcome = {
      message:
        `Not applied: ${unbounded.join(' and ')} ${unbounded.length === 1 ? 'is' : 'are'} switched on without both ` +
        'limits, so the market would quote nothing that way. Set both limits, or switch the direction off.',
      failed: true,
    }
    return render()
  }
  pricingOutcome = null
  const from = location.hash
  const applying = pricingDraft.apply(api)
  render()
  try {
    const result = await applying
    pricingOutcome = { message: `${result.applied.length} changes applied.`, revision: result.revision }
  } catch (error) {
    pricingOutcome = { message: error.message, revision: error.revision, failed: true }
  } finally {
    for (const key of pricingMarketForms.keys()) {
      if (!pricingDraft.markets.has(key)) pricingMarketForms.delete(key)
    }
    marketDraft = null
    pricingSelection = null
    // A row Back moved to meanwhile is left for `load` to open.
    if (location.hash === from) route()
    previewRequest++
    await load('pricing')
  }
}

const discardPricingDraft = () => {
  pricingDraft.discard()
  pricingMarketForms.clear()
  marketDraft = null
  pricingSelection = null
  route()
  pricingOutcome = null
  previewRequest++
  render()
}

const removePricingMarket = async (market) => {
  if (pricingDraft.size || pricingDraft.busy) return
  if (
    !window.confirm(
      `Remove ${market.symbol || shortId(market.marketKey)}? This immediately stops new quotes for this market. In-flight swaps remain recoverable.`,
    )
  )
    return
  try {
    const from = location.hash
    await api(`/api/markets/${encodeURIComponent(market.marketKey)}`, { method: 'DELETE' })
    marketDraft = null
    pricingSelection = null
    if (location.hash === from) route()
    await load('pricing')
  } catch (error) {
    fail(error)
  }
}

const paintPricingChanges = () => {
  if (!pricingChangesNode) return
  clear(pricingChangesNode)
  const entries = [
    ...[...pricingDraft.markets].map(([key, row]) => ({
      key,
      label: row.symbol || shortId(key),
      value: 'market edited',
    })),
    ...Object.entries(pricingDraft.overrides).map(([key, value]) => ({
      key,
      label: pricingKnobs().find((knob) => knob.key === key)?.path ?? key,
      value: value === null ? 'use config value' : value,
    })),
  ]
  // Nothing to apply, nothing to show: a permanent "0 pending" bar is one more thing to read past.
  if (entries.length || pricingDraft.busy)
    pricingChangesNode.appendChild(
      h(
        'div.pricing-apply',
        {
          title:
            'Changes stay in this tab until you apply or discard them. Restrictions are applied before relaxations.',
        },
        h(
          'b',
          pricingDraft.busy
            ? 'Applying changes…'
            : `${entries.length} unsaved change${entries.length === 1 ? '' : 's'}`,
        ),
        h(
          'div.toolbar',
          h('button.act', { disabled: pricingDraft.busy, onclick: discardPricingDraft }, 'Discard'),
          h('button.act.primary', { disabled: pricingDraft.busy, onclick: applyPricingDraft }, 'Apply'),
        ),
      ),
    )
  if (entries.length)
    pricingChangesNode.appendChild(
      h(
        'details',
        h('summary', 'review pending changes'),
        h(
          'ul',
          entries.map((entry) => h('li', h('span.mono', entry.label), `: ${entry.value}`)),
        ),
      ),
    )
  if (pricingOutcome)
    pricingChangesNode.appendChild(
      h(
        'p.notice',
        { role: 'status' },
        pricingOutcome.message,
        entries.length ? ` ${entries.length} changes remain in the draft; review before retrying.` : '',
        pricingOutcome.revision ? ` Audit revision: ${pricingOutcome.revision}.` : '',
      ),
    )
}

const pricingKnobField = (knob, label, explanation) => {
  const value = pricingOverrides()[knob.key] ?? String(knob.value)
  const configValue =
    typeof knob.envValue === 'boolean' ? (knob.envValue ? 'On' : 'Off') : knob.envValue?.toLocaleString('en-US')
  const change = (next) => {
    stagePricingOverride(knob.key, next)
    if (knob.key === 'ASSET_CARRIER_PRICING' && marketDraft) {
      carrierDefaultDraft = next === 'true'
    }
    schedulePreview()
  }
  return [
    h('label.label', { for: `pricing-${knob.key}` }, label, tip(explanation)),
    h(
      'span.pricing-input',
      h('input', {
        id: `pricing-${knob.key}`,
        'aria-label': label,
        'aria-describedby': configValue === undefined ? undefined : `pricing-${knob.key}-config`,
        ...(typeof knob.value === 'boolean'
          ? { type: 'checkbox', checked: value === 'true', onchange: (event) => change(String(event.target.checked)) }
          : { value, inputmode: 'numeric', oninput: (event) => change(event.target.value) }),
        disabled: !knob.editable,
      }),
    ),
    h(
      'div.hint.pricing-meta',
      configValue === undefined
        ? null
        : h('span.pricing-config', { id: `pricing-${knob.key}-config` }, 'Config value ', h('b', configValue)),
      knob.source === 'override'
        ? h(
            'button.act',
            {
              'aria-label': `Use config for ${label}`,
              onclick: () => {
                stagePricingOverride(knob.key, null)
                if (knob.key === 'ASSET_CARRIER_PRICING' && marketDraft) {
                  carrierDefaultDraft = String(knob.envValue) === 'true'
                }
                render()
              },
            },
            'Use config',
          )
        : null,
      h('span', !knob.editable ? 'config file only' : knob.restartRequired ? 'after restart' : 'live after apply'),
    ),
  ]
}

const corridorForm = () => {
  const corridor = pricingSelection
  const definitions = [
    [
      'ENABLED',
      'enabled',
      'Whether this direction accepts new swaps. A direction absent at boot must be enabled in the config first.',
    ],
    ['FEE_BPS', 'fee bps', 'The percentage fee taken from the customer payout. 50 bps is half of one percent.'],
    ['FEE_FLAT_SATS', 'flat fee sats', 'A fixed fee per swap, added to the percentage fee.'],
    ['MIN_SATS', 'minimum sats', 'The smallest amount the customer may send, in satoshis.'],
    ['MAX_SATS', 'maximum sats', 'The largest amount the customer may send, in satoshis.'],
  ]
  return h(
    'section.panel',
    h('h2', corridor.label),
    h('p.notice', 'Applies after a restart. The preview shows the draft.'),
    h(
      'div.form-grid',
      definitions.flatMap(([suffix, label, explanation]) => {
        const knob = pricingKnobs().find((item) => item.key === `${corridor.stem}_${suffix}`)
        return knob ? pricingKnobField(knob, label, explanation) : []
      }),
    ),
    h('p.toolbar', h('button.act', { onclick: () => selectPricing(null) }, 'Close editor')),
  )
}

const corridorPreviewBody = () =>
  h(
    'div',
    h(
      'p.toolbar',
      segment(
        [
          ['from', 'they name what they send'],
          ['to', 'they name what they get'],
        ],
        previewSide,
        (value) => (previewSide = value),
      ),
    ),
    !previewData.enabled
      ? h('p.notice', 'This direction is disabled. The amounts below show its pricing if enabled.')
      : null,
    h(
      'table.ladder',
      h(
        'thead',
        h('tr', h('th', 'they send'), h('th.num', 'they receive'), h('th.num', 'spread fee'), h('th.num', 'flat fee')),
      ),
      h(
        'tbody',
        previewData.samples.map((row) =>
          row.ok
            ? h(
                'tr',
                h('td', `${sats(row.giveSats)} sats`),
                h('td.num', `${sats(row.payoutSats)} sats`),
                h('td.num', `${sats(row.spreadSats)} sats`),
                h('td.num', `${sats(row.flatSats)} sats`),
              )
            : h('tr.refused', h('td', `${sats(row.amountSats)} sats`), h('td', { colspan: 3 }, row.reason)),
        ),
      ),
    ),
    h('p.faint', 'Network costs are separate; inventory and routing are not checked.'),
  )

const pricingRows = () => {
  const rows = new Map(state.data.markets.markets.map((row) => [row.marketKey, row]))
  for (const [key, body] of pricingDraft.markets) rows.set(key, { ...rows.get(key), ...body, marketKey: key })
  return rows
}

/** A row opens its editor; the open one is marked. */
const pricingRow = (selected, open, ...cells) =>
  h(
    'tr.clickable',
    { tabindex: '0', class: selected ? 'selected' : '', onclick: open, onkeydown: (e) => e.key === 'Enter' && open() },
    ...cells,
  )

const pricingTable = (overrides, marketRows) =>
  h(
    'tbody',
    (state.data.settings?.btcRail === false ? [] : BTC_CORRIDORS).map((corridor) =>
      pricingRow(
        pricingSelection?.key === corridor.key,
        () => selectPricing({ kind: 'corridor', ...corridor }),
        h('td', corridor.label),
        h('td.num', `${overrides[`${corridor.stem}_FEE_BPS`]} bps + ${overrides[`${corridor.stem}_FEE_FLAT_SATS`]}`),
        h('td.state', overrides[`${corridor.stem}_ENABLED`] === 'true' ? 'enabled' : h('span.faint', 'disabled')),
        h('td.faint', 'after restart'),
      ),
    ),
    [...marketRows].map(([key, row]) =>
      pricingRow(
        pricingSelection?.key === key,
        () => selectPricing({ kind: 'market', key }, pricingMarketForms.get(key) ?? draftFrom(row)),
        h('td', row.symbol ? h('b', row.symbol, ' ') : null, legNode(row.base), ' / ', legNode(row.quote)),
        h('td.num', row.feeBps === null ? '—' : `${row.feeBps} bps`),
        h(
          'td.state',
          row.enabled
            ? `${row.servesRfq ? 'RFQ ' : ''}${row.servesOffer ? 'offers' : ''}`.trim() || 'no serving path'
            : h('span.faint', 'disabled'),
        ),
        h('td.faint', pricingDraft.markets.has(key) ? 'draft' : 'live'),
      ),
    ),
  )

const paintPricingTable = () => {
  if (!pricingTableNode) return
  const next = pricingTable(pricingOverrides(), pricingRows())
  clear(pricingTableNode)
  while (next.firstChild) pricingTableNode.appendChild(next.firstChild)
  labelCells(pricingTableNode.parentNode)
}

const pricingView = () => {
  const settings = state.data.settings
  const markets = state.data.markets
  if (!settings || !markets) return h('p.muted', 'Loading swap settings…')
  const overrides = pricingOverrides()
  const marketRows = pricingRows()
  pricingTableNode = pricingTable(overrides, marketRows)
  // Repainted through this reference while editing; see `clear`.
  pricingTableNode.painted = true
  pricingChangesNode = h('section.pricing-changes')
  paintPricingChanges()
  const close = () => selectPricing(null)
  const saved =
    pricingSelection?.kind === 'market' ? markets.markets.find((row) => row.marketKey === pricingSelection.key) : null
  return h(
    'fieldset.pricing-page',
    { disabled: pricingDraft.busy },
    pricingChangesNode,
    h(
      'div.pricing-table',
      h(
        'table',
        h('thead', h('tr', h('th', 'market or corridor'), h('th.right', 'fees'), h('th', 'state'), h('th', 'applies'))),
        pricingTableNode,
      ),
    ),
    h(
      'p.toolbar',
      h('button.act', { onclick: () => selectPricing({ kind: 'market', key: null }, blankMarket()) }, 'Add market'),
      marketRows.size === 0 ? h('span.faint', 'No asset markets yet.') : null,
      h('span.spacer'),
      // Removal is immediate, so it lives with the market being edited rather than on every row.
      saved
        ? h(
            'button.link.danger',
            {
              disabled: pricingDraft.size > 0,
              title: 'Remove immediately. Apply or discard pending changes first.',
              onclick: () => removePricingMarket(saved),
            },
            `Remove ${saved.symbol || 'this market'}`,
          )
        : null,
      h(
        'span.revert',
        h(
          'button.act',
          {
            title:
              'The config file this solver booted with, console setting changes and asset markets written in. Each ' +
              'credential comes out as a <PLACEHOLDER> to fill back in. The rebalance policy stays in the console.',
            onclick: () => exportConfig(),
          },
          'Export config',
        ),
        revertButton({ scope: 'all' }, 'Revert to config file'),
        saved
          ? revertButton(
              { scope: 'market', marketKey: saved.marketKey },
              `Revert ${saved.symbol || 'this market'} to config`,
            )
          : null,
      ),
    ),
    pricingSelection
      ? h(
          'div.split',
          pricingSelection.kind === 'corridor' ? corridorForm() : marketForm(close, close, 'Keep in draft'),
          previewPanel(),
        )
      : null,
    h(
      'section.panel',
      h('h2', 'Deployment limits & carrier default'),
      h(
        'div.form-grid',
        [
          [
            'MAX_EXPOSED_SATS',
            'exposure cap sats',
            'The most bitcoin the solver may have committed across swaps at once.',
          ],
          ['LOCKUP_TIMEOUT_SECONDS', 'funding window seconds', 'How long a customer has to fund a quoted swap.'],
          [
            'ASSET_CARRIER_PRICING',
            'price the RFQ carrier',
            'Charge the bitcoin carrier cost when a market uses inherit. Per-market off and priced modes override this default.',
          ],
        ].flatMap(([key, label, explanation]) => {
          const knob = pricingKnobs().find((item) => item.key === key)
          return knob ? pricingKnobField(knob, label, explanation) : []
        }),
      ),
    ),
    h(
      'details',
      h('summary', 'config & serving capabilities'),
      h('p.notice', markets.restartNotice),
      h(
        'table',
        h(
          'tbody',
          pricingKnobs()
            .filter((knob) => !knob.editable)
            .map((knob) => h('tr', h('td', { title: knob.key }, knob.path ?? knob.key), h('td', String(knob.value)))),
        ),
      ),
      h(
        'table',
        h(
          'tbody',
          markets.markets.map((row) =>
            h('tr', h('td', row.symbol || shortId(row.marketKey)), capabilityCell(row.serving ?? [], row.gaps ?? [])),
          ),
        ),
      ),
    ),
  )
}

const auditView = () => {
  const a = state.data.audit
  if (!a) return h('p.muted', 'loading…')
  return a.actions.length === 0
    ? h('p.muted', 'no actions recorded')
    : h(
        'table',
        h(
          'thead',
          h('tr', h('th', 'when'), h('th', 'action'), h('th', 'target'), h('th', 'outcome'), h('th', 'detail')),
        ),
        h(
          'tbody',
          a.actions.map((row) =>
            h(
              'tr',
              h('td.muted', ago(row.at)),
              h('td', row.action),
              h('td.faint', shortId(row.target)),
              h('td', row.outcome === 'ok' ? h('span.muted', 'ok') : h('span.phase.phase-failed', 'error')),
              // Clipped to one line with the whole text on hover: a raw result can run to kilobytes.
              h('td.faint', { title: row.detail ?? '' }, h('span.clip', row.detail ?? '')),
            ),
          ),
        ),
      )
}

/* ---- swap detail -------------------------------------------------------- */

/** Discovery: the signed card, and the state of its kind-38859 publish. */
const discoveryView = () => {
  const d = state.data.discovery
  if (!d) return h('p.muted', 'loading…')
  const cardJson = d.card ? JSON.stringify(d.card, null, 2) : null
  const publish = d.publish ?? { mode: 'off', lastPublishedAt: null, lastError: null }
  return h(
    'div.panels.discovery',
    h(
      'section.panel',
      h('h2', 'solver card'),
      // Whatever the card did: an unnameable corridor otherwise reads as unserved.
      (d.cardOmitted ?? []).length
        ? h(
            'details.why',
            h('summary', `${d.cardOmitted.length} market(s) left off the card`),
            d.cardOmitted.map((note) => h('p', note)),
          )
        : null,
      d.cardError
        ? h('p.muted', d.cardError)
        : h(
            'div',
            // Pre-formatted and selectable, not a one-line field: this is JSON
            // a human pastes into a pull request, so it has to be readable and
            // copyable even when the clipboard API is unavailable (no HTTPS,
            // older browser). The button is the convenience, not the only way.
            h('details', h('summary', 'card JSON'), h('pre.faint', cardJson ?? '—')),
            h(
              'p.toolbar',
              h(
                'button.link',
                {
                  onclick: async () => {
                    try {
                      await navigator.clipboard.writeText(cardJson ?? '')
                      state.result = { name: 'copy card', result: 'copied to clipboard' }
                    } catch (error) {
                      // Clipboard access is denied outside a secure context. The
                      // JSON is already on screen and selectable, so say that
                      // rather than pretending the copy worked.
                      state.result = {
                        name: 'copy card',
                        result: `clipboard unavailable (${error instanceof Error ? error.message : String(error)}) — select the JSON above`,
                      }
                    }
                    render()
                  },
                  disabled: cardJson ? undefined : true,
                },
                'Copy card JSON',
              ),
            ),
          ),
    ),
    h(
      'section.panel',
      h(
        'h2',
        {
          title:
            publish.mode === 'manual'
              ? 'Post now publishes the card as kind 38859; every 30 min the last posted card is re-sent unchanged.'
              : 'Publishes the card as kind 38859.',
        },
        'nostr',
      ),
      h(
        'dl.kv',
        h('dt', 'mode'),
        h('dd', publish.mode),
        h('dt', 'last published'),
        h('dd.faint', publish.lastPublishedAt ? ago(publish.lastPublishedAt) : 'never'),
        h('dt', 'last error'),
        h('dd', publish.lastError ? h('span.sans', publish.lastError) : h('span.muted', '—')),
      ),
      h(
        'p.toolbar',
        h(
          'button.act',
          {
            onclick: postAd,
            // Two different reasons this cannot post, and the operator needs to
            // tell them apart: `off` is a decision they made, `!publisher` is
            // that nothing is constructed to publish with. The server refuses
            // both independently — disabling here only spares a click that
            // would come back 409.
            disabled: publish.mode === 'off' || !publish.publisher ? true : undefined,
          },
          'Post now',
        ),
        publish.mode === 'off'
          ? h('span.muted', ' relay.adPublish is off')
          : !publish.publisher
            ? h('span.muted', ' only the relay command publishes')
            : null,
      ),
    ),
  )
}

/**
 * Publish the card on demand.
 *
 * Not `runAction`: a 409 here is a POLICY answer, not a fault. Refusing because
 * the operator set `off`, or because this mode has no relay, is the setting
 * working correctly, and rendering it in the red failure banner would read as
 * a broken console.
 */
const postAd = async () => {
  try {
    const result = await api('/api/actions/post-ad', { method: 'POST', body: JSON.stringify({}) })
    state.banner = null
    state.result = { name: 'post-ad', result: result.publish }
    await load('health')
  } catch (error) {
    if (error.status === 409) {
      state.result = { name: 'post-ad', result: error.body?.detail ?? error.message }
      // Reload even though this is a refusal. All three refusals share a status
      // code, and one of them — a publish that reached the relay and failed —
      // DID move server state: `lastError` is now set. Skipping the reload
      // leaves the notice saying "relay down" directly above a panel row still
      // reading `last error —`, which reads as the console contradicting
      // itself. For `off` and `no_publisher` nothing moved and the reload is
      // merely redundant.
      await load('health')
      return
    }
    fail(error)
  }
}

/** "Is this solver healthy right now?" — probes, payout headroom and advertising on one page. */
const healthView = () => {
  const d = state.data.diagnostics
  if (!d) return h('p.muted', 'loading…')
  // The API keeps the refused rail probes; with no BTC rail they are answers, not faults.
  const backends =
    d.btcRail === false ? d.backends.filter((backend) => !['lightning', 'onchain'].includes(backend.name)) : d.backends
  const corridors = d.btcRail === false ? [] : d.corridors
  const down = backends.filter((backend) => !backend.ok).length
  const short = corridors.filter((row) => !row.canHonourMax).length
  const relayDown = d.relay && !d.relay.connected
  const p = d.publish
  return h(
    'div',
    d.overridesError ? h('p.banner', d.overridesError) : null,
    h(
      'div.figures',
      figure('backends down', String(down), `of ${backends.length}`, down > 0 ? 'c-loss' : null),
      corridors.length > 0 ? figure('short of max', String(short), 'corridors', short > 0 ? 'c-risk' : null) : null,
      figure('relay', d.relay ? (relayDown ? 'down' : 'connected') : '—', null, relayDown ? 'c-loss' : null),
      // Advertising belongs on the health page: "am I publishing?" is part of
      // "is this solver healthy", and the heartbeat says when the next republish falls due.
      figure(
        'card published',
        p?.lastPublishedAt ? `${ago(p.lastPublishedAt)} ago` : 'never',
        p
          ? `${p.mode}${p.publisher ? '' : ', nothing wired'}${p.heartbeatSeconds ? `, every ${duration(p.heartbeatSeconds)}` : ''}`
          : '',
      ),
      figure('uptime', duration(d.uptimeSeconds), d.mode),
    ),
    backendsView(backends),
    corridors.length === 0
      ? null
      : h(
          'section.panel',
          h('h2', 'payout headroom'),
          h(
            'table',
            h(
              'thead',
              h(
                'tr',
                h('th', ''),
                h('th', 'corridor'),
                h('th', 'rail'),
                h('th.right', 'available'),
                h('th.right', 'max'),
              ),
            ),
            h(
              'tbody',
              corridors.map((row) =>
                h(
                  'tr',
                  h('td', h(`span.dot${row.canHonourMax ? '' : '.down'}`)),
                  h('td', corridorLabel(row.corridor)),
                  h('td.faint', row.payoutRail),
                  h('td.num', row.balanceError ? h('span.sans', row.balanceError) : sats(row.availableSats)),
                  h('td.num.faint', sats(row.advertisedMaxSats)),
                ),
              ),
            ),
          ),
        ),
    state.data.discovery ? discoveryView() : null,
  )
}

/** The swap last asked for. A slower read, or a background re-read of any other, is dropped on arrival. */
let detailWanted = null
/** Which read of it counts: a double click, or Back then Forward, leaves two reads of one swap in flight. */
let detailRead = 0
/** Where focus returns when the pane closes. */
let detailOpener = null

const openDetail = async (row, reread = false) => {
  const read = reread ? detailRead : ++detailRead
  const current = () => read === detailRead && row.id === detailWanted
  if (!reread) detailWanted = row.id
  try {
    // A result belonging to a DIFFERENT swap is dropped rather than carried
    // over. Left in place it would neither render here (the modal keys on the
    // swap id) nor be readable there (the page banner sits behind the scrim) —
    // an answer about another row, hidden, next to buttons that move money.
    if (state.result && state.result.forSwap && state.result.forSwap !== row.id) state.result = null
    const detail = await api(`/api/swaps/${encodeURIComponent(row.corridor)}/${encodeURIComponent(row.id)}`)
    if (!current() || (reread && state.detail?.swap.id !== row.id)) return
    const opening = !state.detail
    state.detail = detail
    route()
    render()
    if (opening) {
      detailOpener = document.activeElement
      document.querySelector('.dialog.detail')?.focus()
    }
  } catch (error) {
    if (reread || !current()) return
    // A dead link falls back to the page, not to the swap that was open before it.
    detailWanted = null
    if (state.detail) closeDetail(false)
    route(false)
    fail(error)
  }
}

/** `push` is false when the hash already dropped the swap: writing it back could drop a row not yet loaded. */
const closeDetail = (push = true) => {
  state.detail = null
  detailWanted = null
  if (push) route()
  render()
  if (detailOpener?.isConnected) detailOpener.focus()
}

/** Shorten an id for display; the link carries the whole thing. */
const short = (value) => (value.length > 20 ? `${value.slice(0, 10)}…${value.slice(-6)}` : value)

/**
 * One explorer link, or null when there is nothing to link to.
 *
 * Bases come from the SERVER (`/api/overview`), never a table duplicated here:
 * a second copy in untyped browser code is the copy that eventually points a
 * mainnet swap at a signet explorer.
 */
const explorerLink = (raw, field, chain, label) => {
  const bases = state.overview?.explorers
  const value = raw?.[field]
  if (!bases || typeof value !== 'string' || value.trim().length === 0) return null
  const base = bases[chain]
  if (!base) return null
  const path = field.toLowerCase().includes('address') ? 'address' : 'tx'
  return h(
    'a',
    {
      href: `${base}/${path}/${encodeURIComponent(value.trim())}`,
      target: '_blank',
      // Opener isolation: the console has no authentication, so a tab it opens
      // must not be able to reach back into it.
      rel: 'noreferrer noopener',
      title: value,
    },
    `${label} ${short(value)}`,
  )
}

/**
 * The evidence that belongs on a given timeline step.
 *
 * On the STEP rather than in a section of its own, because the timeline is the
 * narrative and these are what each entry actually did. A separate list made a
 * reader hold a txid in their head while working out which line it came from.
 *
 * Each field against the chain it lives on — Arkade ids to the Arkade explorer,
 * L1 ids to the mempool instance. Crossing them answers "not found", which
 * reads like lost funds. An EXPLICIT list, so a field nobody classified renders
 * as plain text rather than a confident link to the wrong chain.
 */
/**
 * Which identifiers become links, on which step, and on whose explorer.
 *
 * Listed per step rather than per corridor: `explorerLink` yields nothing for a
 * field the row does not carry, so a step may name every corridor's spelling of
 * the same event and each row renders only its own. That is what keeps this
 * table one thing to maintain instead of three.
 *
 * The spellings differ more than they look. `arkade:BTC->lightning:BTC` records
 * its lockup as `lockupTxid`; `lightning:BTC->arkade:BTC` records the very same
 * fact as `arkadeLockupTxid`. This table was written against the first and not
 * revisited, so the receive corridor rendered `armed -> funded` with no link
 * while the txid sat in the row — reported from mainnet on swap 28043f5d.
 * `test/admin/timelineLinks.test.ts` now reads the field names out of the three
 * row types and fails when one of them is unlinked.
 *
 * Chain matters as much as presence. An L1 txid on the Arkade explorer answers
 * "not found", which reads exactly like the money is gone — so anything named
 * `onchain*`, plus `fundingTxid`, goes to mempool and everything else to Arkade.
 */
const STEP_LINKS = {
  quoted: [
    ['lockupAddress', 'arkade', 'lockup address'],
    // Where the client's funds are headed. Known at quote time on both receive
    // corridors, and the first thing looked up when a payout is disputed.
    ['payoutAddress', 'arkade', 'payout address'],
    ['onchainAddress', 'onchain', 'L1 payout address'],
  ],
  funded: [
    ['lockupTxid', 'arkade', 'lockup tx'],
    // The receive corridor's name for the same transaction. Its absence here is
    // the bug this table was fixed for.
    ['arkadeLockupTxid', 'arkade', 'lockup tx'],
    ['onchainLockupTxid', 'onchain', 'L1 lockup tx'],
    ['fundingTxid', 'onchain', 'L1 funding tx'],
  ],
  claimed: [['claimArkTxid', 'arkade', 'claim tx']],
  // The unwind, which had no entry at all — so the one transaction an operator
  // most needs to confirm after a refund was the one they could not open.
  refunded: [
    ['refundArkTxid', 'arkade', 'refund tx'],
    ['onchainRefundTxid', 'onchain', 'L1 refund tx'],
  ],
}
const stepLinks = (raw, step) =>
  // Notes are excluded: they name their own transaction in the text, and
  // `noteLinks` reads it from there rather than guessing at a row field.
  (step.detail ? [] : (STEP_LINKS[step.to] ?? [])).map(([f, c, l]) => explorerLink(raw, f, c, l)).filter(Boolean)

/**
 * The one sentence an operator needs before touching anything.
 *
 * A row of equally-weighted buttons asks "which of these?" and gets answered by
 * pressing them in turn. This answers it first, and changes as evidence lands.
 */
const nextStep = (d) => {
  const read = readVerdict(d.swap.id)
  if (!read) {
    return d.swap.state === 'stuck' || d.swap.phase === 'exposed'
      ? 'Check the payment before moving any money.'
      : 'A recheck resolves most rows on its own.'
  }
  const says = {
    'paid-do-not-refund': 'Paid. Claim the lockup — a refund would pay twice.',
    'self-payment-do-not-refund': 'Our own node may still collect. Do not refund.',
    'not-paid-refund-is-safe': 'Not paid. Refunding the client is safe.',
    'never-submitted': 'Never sent. Refund only if the backend holds nothing.',
    'undecided-push-nothing': 'Undecided. Move nothing yet.',
  }
  return says[read.verdict] ?? `Read says: ${read.verdict}.`
}

/** What the pane leads with: the step the evidence so far points at. Everything else sits in the menu. */
const primaryAction = (d, armed) => {
  const read = readVerdict(d.swap.id)
  if (read?.supports['refund-now'] && armed.includes('refund-now')) return 'refund-now'
  if (read?.supports['claim-now'] && armed.includes('claim-now')) return 'claim-now'
  const unread = !read && (d.swap.state === 'stuck' || d.swap.phase === 'exposed')
  return unread && d.swap.corridor === 'arkade:BTC->lightning:BTC' ? 'read-payment' : 'tick'
}

/** Names an operator reads; the wire name stays on `data-action`. */
const ACTION_LABELS = {
  'refund-now': 'Refund',
  'claim-now': 'Claim',
  'onchain-refund-now': 'Refund on L1',
  'onchain-claim-now': 'Claim on L1',
  'reclaim-l1-htlc': 'Reclaim L1 HTLC',
  'park-swap': 'Park',
  'resolve-stuck': 'Resolve',
  'fund-withdraw': 'Send',
  'pool-mint': 'Reshape pool',
  'restart-solver': 'Restart',
}

/** One armed button, marked by whether the last read supports it. */
const armedButton = (name, d) => {
  const read = readVerdict(d.swap.id)
  const money = name === 'refund-now' || name === 'claim-now'
  const contrary = money && !read?.supports[name]
  const because = !money
    ? null
    : read
      ? `The last read-payment on this swap said: ${read.verdict}.`
      : 'No read-payment has been run on this swap yet, so nothing has been checked.'
  return actButton(
    'button.act.armed',
    {
      'data-action': name,
      class: contrary ? 'contrary' : money ? 'supported' : '',
      title: because ?? undefined,
      onclick: () => {
        if (name !== 'park-swap' && name !== 'resolve-stuck') {
          return armDialog(name, { id: d.swap.id }, contrary ? because : null)
        }
        // `corridor` because park-swap is offered on EVERY row and now dispatches
        // through the registry: a swap id is unique only within its own store.
        // The reason is typed in the confirmation itself.
        return armDialog(name, { id: d.swap.id, corridor: d.swap.corridor })
      },
    },
    `${ACTION_LABELS[name] ?? name}${contrary ? ' anyway' : ''}…`,
  )
}

/**
 * Explorer links for the transactions a history note names.
 *
 * Notes are written by the store as prose that happens to contain ids —
 * `funding <txid>:<vout> — N sats`, `refund pushed <txid>`. Rather than a
 * parallel structure the store would have to keep in step, the ids are read
 * back out of the text.
 *
 * Chain by CORRIDOR: this store's lockup is an Arkade script, so its fundings
 * and covenant refunds are Arkade transactions. An onchain-corridor note would
 * need its own mapping and gets no link rather than a wrong one.
 */
const shortenIds = (text) => String(text).replace(/[0-9a-f]{64}/gi, (id) => short(id))

/** The corridors that move on Arkade and nowhere else. See {@link noteLinks}. */
const ARKADE_ONLY_CORRIDORS = ['arkade:BTC->lightning:BTC', 'lightning:BTC->arkade:BTC']

const noteLinks = (corridor, detail) => {
  const bases = state.overview?.explorers
  // Both PURE-ARKADE corridors, not just the send one. A note reads
  // `refund pushed <txid>`, and on either of these the transaction it names can
  // only be an Arkade one — so the txid is unambiguous and the link is safe.
  //
  // The onchain corridors stay out, and that is the reason for an allowlist
  // rather than a check for `bases.arkade`: those move on two chains, and 64 hex
  // characters in a note do not say which. Guessing sends an operator to an
  // explorer that answers "not found" about the wrong chain, which is the one
  // outcome worse than no link.
  if (!bases?.arkade || !ARKADE_ONLY_CORRIDORS.includes(corridor)) return []
  const ids = [...new Set(String(detail).match(/[0-9a-f]{64}/gi) ?? [])]
  return ids.map((id) =>
    h(
      'div.steplink',
      h(
        'a',
        {
          href: `${bases.arkade}/tx/${encodeURIComponent(id)}`,
          target: '_blank',
          rel: 'noreferrer noopener',
          title: id,
        },
        'open tx',
      ),
    ),
  )
}

/**
 * An action button that knows the console is busy.
 *
 * While ANY action is in flight every one of them is disabled — not just the
 * one pressed — because the hazard is two writes racing the same row, not two
 * clicks on the same button. The one actually running says so, so the operator
 * can see which request they are waiting on rather than a row of dead buttons.
 */
const actButton = (spec, attrs, ...label) => {
  const busy = Boolean(state.running)
  const mine = busy && state.running.name === attrs['data-action']
  return h(
    spec,
    {
      ...attrs,
      disabled: busy || attrs.disabled === true,
      class: [attrs.class, mine ? 'running' : ''].filter(Boolean).join(' '),
    },
    mine ? h('span.spinner') : null,
    ...label,
  )
}

const detailDialog = () => {
  const d = state.detail
  if (!d) return null
  // Not on a DELIVERED swap. Every action below unwinds a lockup, and `done`
  // means the corridor's own terminal success — the solver claimed the client's
  // lockup after paying, so there is nothing at the script to unwind and never
  // will be. `refundNow` already returns `NOTHING_AT_SCRIPT` for exactly this,
  // so offering it costs no money; what it costs is an armed-tier confirmation
  // that can only ever no-op, which is how operators learn to click through the
  // dialogs that DO move funds.
  //
  // Only `done` is withheld. `failed` keeps them all: a `refused` or `stuck`
  // row may hold a funded lockup, and unwinding that is precisely what these
  // are for. `refunded` deliberately lands in `failed` rather than `done`
  // (see DELIVERED in src/admin/projection.ts), so it keeps them too.
  const delivered = d.swap.phase === 'done'
  const stuck = d.swap.state === 'stuck'
  const armed = delivered
    ? []
    : [
        d.swap.corridor === 'arkade:BTC->lightning:BTC' ? 'refund-now' : null,
        // Beside refund-now on purpose: on a stuck send these are the two
        // answers to the SAME question, and `read payment` is what picks.
        d.swap.corridor === 'arkade:BTC->lightning:BTC' ? 'claim-now' : null,
        d.swap.corridor === 'arkade:BTC->onchain:BTC' ? 'onchain-refund-now' : null,
        d.swap.corridor === 'arkade:BTC->onchain:BTC' ? 'onchain-claim-now' : null,
        d.swap.corridor === 'arkade:BTC->onchain:BTC' ? 'reclaim-l1-htlc' : null,
        stuck && (d.swap.corridor === 'arkade:BTC->lightning:BTC' || d.swap.corridor === 'lightning:BTC->arkade:BTC')
          ? 'resolve-stuck'
          : null,
        // Every corridor: a row that cannot progress is not a Lightning-only
        // problem, and this is the only thing that stops the sweep re-driving it.
        'park-swap',
      ].filter(Boolean)
  const why = [d.swap.stateNote, d.swap.failureExplanation].filter(Boolean)
  return h(
    'div.scrim.drawer',
    { onclick: (e) => e.target.classList.contains('scrim') && closeDetail() },
    h(
      'div.dialog.detail',
      { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'detail-title', tabindex: '-1' },
      h(
        'header.detail-head',
        h(
          'div',
          h('h2', { id: 'detail-title' }, `${corridorLabel(d.swap.corridor)} · ${sats(d.swap.amountSats)} sat`),
          h('p.mono.faint', d.swap.id),
        ),
        h('button.icon', { 'aria-label': 'close', title: 'Close (Esc)', onclick: () => closeDetail() }, '✕'),
      ),
      h('p.detail-state', phaseChip(d.swap.phase, d.swap.state), ' ', stateWord(d.swap.state, d.raw)),
      h(
        'p.faint',
        d.swap.payoutSats === null ? '' : `payout ${sats(d.swap.payoutSats)} sat · `,
        `created ${ago(d.swap.createdAt)} ago · updated ${ago(d.swap.updatedAt)} ago`,
      ),
      d.swap.failureReason ? h('p.banner', d.swap.failureReason) : null,
      d.swap.failing ? sweepFailure(d.swap) : null,
      // `stuck` beside a pushed refund reads as an unresolved loss. It is not:
      // the two facts are about different people. `stuck` says an operator
      // should look at WHY the payment died; `refund_outcome` says the client's
      // sats already went back — and the client is told `refunded`, never
      // `stuck` (see `rfqStateFromRow`). The console showed only the frightening
      // half of that.
      d.raw?.refundOutcome
        ? h(
            'p.settled',
            h('b', 'The client has been refunded'),
            d.raw.refundOutcome === 'external' ? ' (by someone else). ' : '. ',
            'Nothing is outstanding for them.',
          )
        : null,
      // The answer to whatever was last pressed, HERE and in full.
      //
      // Above the buttons rather than below them: an operator who has just read
      // `paid-do-not-refund` is about to decide whether to press `refund now`,
      // and the verdict has to be between them and that button, not underneath
      // it where the dialog may already have scrolled past.
      state.result && state.result.forSwap === d.swap.id
        ? h(
            'div.result',
            h(
              'details',
              { open: true },
              h('summary', `${state.result.name} result`),
              h(
                'pre.faint',
                typeof state.result.result === 'string'
                  ? state.result.result
                  : JSON.stringify(state.result.result, null, 2),
              ),
            ),
            h('button.link', { onclick: () => ((state.result = null), render()) }, 'dismiss'),
          )
        : h('div.result'),
      decision(d, armed),
      // The raw reason above stays: it is the exact string the row carries, and
      // an operator comparing against logs needs it verbatim. What follows is
      // what it MEANS, resolved server-side (src/core/refusalReasons.ts).
      why.length
        ? h(
            'details.why',
            h('summary', 'What this means'),
            why.map((note) => [h('p', note.meaning), h('p.muted', note.whatToDo)]),
          )
        : null,
      h('h3', 'timeline'),
      h(
        'table.timeline',
        h(
          'tbody',
          d.history.map((step) => {
            const links = stepLinks(d.raw, step).map((link) => h('div.steplink', link))
            // A NOTE, not a step: something happened to the swap without moving
            // it through the lifecycle. A refund is the only one today, and it
            // is exactly the entry whose absence made one appear from nowhere.
            return step.detail
              ? h(
                  'tr.note',
                  h('td.muted', ago(step.at)),
                  h('td.faint', ''),
                  // A note names its own transaction, so the id is shortened in
                  // the text and the link beside it carries the whole thing —
                  // the id an operator wants to open is the one they are
                  // already reading, not one in a list further down the page.
                  h('td', h('b', shortenIds(step.detail)), ...noteLinks(d.swap.corridor, step.detail)),
                )
              : h(
                  'tr',
                  h('td.muted', ago(step.at)),
                  h('td.faint', step.from ?? '(start)'),
                  h(
                    'td',
                    `→ ${step.to}`,
                    // Glossed HERE too, not only on the chip at the top. This
                    // row is where `paid` was read as "we paid" and the whole
                    // timeline stopped making sense.
                    stateRead(step.to, d.raw) ? h('span.faint', `  ${stateRead(step.to, d.raw)}`) : null,
                    ...links,
                  ),
                )
          }),
        ),
      ),
      // The raw row last and folded: reference material, not the point of the screen.
      h('details.raw', h('summary', 'raw row'), h('pre.faint', JSON.stringify(d.raw, null, 2))),
    ),
  )
}

/** A pick inside a menu closes it; morph leaves `<details>` the way the operator left it. */
const closeMenu = (e) => e.target.closest('.menu-list button') && e.currentTarget.removeAttribute('open')

/** The pane's one decision: what to do next in words, the step it points at, and the rest folded away. */
const decision = (d, armed) => {
  const buttons = {
    tick: actButton(
      'button.act',
      {
        'data-action': 'tick',
        title: 'Re-poll the backend and drive this swap one step, as the sweep does.',
        onclick: () => runAction('tick', { id: d.swap.id, corridor: d.swap.corridor }),
      },
      'recheck',
    ),
    'read-payment':
      d.swap.corridor === 'arkade:BTC->lightning:BTC'
        ? actButton(
            'button.act',
            {
              'data-action': 'read-payment',
              title: 'Ask the Lightning backend what became of this payment. Read-only; decides refund vs claim.',
              onclick: () => runAction('read-payment', { id: d.swap.id, corridor: d.swap.corridor }),
            },
            'read payment',
          )
        : null,
    // On EVERY row, with no corridor gate and no `corridor` in the body: the
    // action iterates the registry to find whichever corridor holds the id.
    'unilateral-exit-plan': actButton(
      'button.act',
      {
        'data-action': 'unilateral-exit-plan',
        title: 'Which leaf the solver can spend without the Arkade Service, and its CSV. Read-only.',
        onclick: () => runAction('unilateral-exit-plan', { id: d.swap.id }),
      },
      'exit plan',
    ),
    ...Object.fromEntries(armed.map((name) => [name, armedButton(name, d)])),
  }
  const lead = primaryAction(d, armed)
  buttons[lead].classList.add('primary')
  const rest = Object.entries(buttons)
    .filter(([name, node]) => node && name !== lead)
    .map(([, node]) => node)
  return h(
    'div.decision',
    h('p.nextstep', nextStep(d)),
    h(
      'div.row',
      buttons[lead],
      h('details.menu', { onclick: closeMenu }, h('summary', 'More'), h('div.menu-list', rest)),
    ),
  )
}

/* ---- actions ------------------------------------------------------------ */

const runAction = async (name, body) => {
  // One at a time, across the WHOLE console. An action is a request to a
  // backend that can take seconds, and until now every button stayed live
  // throughout: a second click on `refund now` was a second refund, and a
  // click on a DIFFERENT button while one was in flight raced two writes
  // against the same row. Neither is something to leave to how fast an
  // operator's hand is.
  //
  // Guarded here rather than on each button, because the rule is about the
  // console having an action outstanding, not about which one was pressed.
  if (state.running) return
  state.running = { name, forSwap: state.detail?.swap.id ?? null }
  render()
  try {
    const result = await api(`/api/actions/${name}`, { method: 'POST', body: JSON.stringify(body) })
    state.banner = null
    state.dialog = null
    // Each withdrawal is typed fresh, as the prompts these fields replaced required.
    if (name === 'fund-withdraw') {
      delete state.data.withdrawDrafts?.[body.source]
      state.withdrawing = null
      delete state.data.funds
    }
    // WHERE the action was pressed decides where its answer goes. An action run
    // from the detail modal is a question about the row the operator is already
    // looking at — `read payment`'s verdict most of all, which is the thing they
    // then act on — so the answer belongs in that modal, in full. Rendered
    // behind the scrim as a page banner it was both hidden and cut to 160
    // characters, which is enough to show `{` and lose the verdict.
    // The swap it was pressed ON, not whichever pane is open when it lands: a
    // verdict for one swap shown in another's pane picks that swap's refund.
    const answer = result.result
    const displayed =
      name === 'pool-mint' && answer?.skipped
        ? answer.skipped === 'inputs-pinned'
          ? 'Pool reshape is waiting because the selected coins are in use. Try again after the current operation finishes.'
          : answer.skipped === 'nothing-to-do'
            ? 'No pool transaction could be planned. No coins were moved.'
            : `Pool reshape skipped: ${answer.skipped}. No coins were moved.`
        : name === 'pool-mint' && Array.isArray(answer?.minted)
          ? `Pool reshape created ${answer.minted.length} new ${answer.minted.length === 1 ? 'coin' : 'coins'}. Transaction: ${answer.txid}`
          : answer
    const journalWarning = name === 'fund-withdraw' && answer?.journalWarning
    state.result = {
      name,
      ...(journalWarning && { warning: true }),
      result: journalWarning
        ? `${journalWarning.message} Withdrawal ${journalWarning.withdrawalId}. Transaction ${answer.reference}`
        : name === 'fund-withdraw' && answer?.assetId
          ? `Asset sent. Transaction ${answer.reference}`
          : displayed,
      forSwap: state.running.forSwap,
    }
    await load(state.view)
    // A refunded or parked row leaves the live set, so no stream event will ever name it.
    if (state.detail) await openDetail(state.detail.swap, true)
  } catch (error) {
    const uncertainWithdrawal =
      name === 'fund-withdraw' &&
      (error?.body?.error === 'withdrawal_uncertain' ||
        typeof error?.status !== 'number' ||
        !error?.body ||
        typeof error.body !== 'object')
    if (uncertainWithdrawal) {
      state.dialog = null
      delete state.data.withdrawDrafts?.[body.source]
      state.withdrawing = null
      delete state.data.funds
      const detail = error instanceof Error ? error.message : String(error)
      state.result = {
        name,
        warning: true,
        result:
          error?.body?.error === 'withdrawal_uncertain'
            ? detail
            : `Withdrawal status is unknown. The payment may have gone out. Check the wallet and chain before retrying. Request error: ${detail}`,
      }
      try {
        await load(state.view)
      } catch {
        // Keep the payment warning even if the wallet refresh fails.
      }
      return
    }
    // A failure belongs INSIDE the dialog that caused it. The page banner
    // renders behind the scrim, so an operator would have to dismiss the
    // dialog — losing the value they typed — just to read why their refund
    // failed. Keeping it armed also means they can retry without re-arming.
    if (state.dialog) {
      state.dialog.error = error instanceof Error ? error.message : String(error)
      return
    }
    fail(error)
  } finally {
    // Cleared on BOTH paths. A failed action that left the console latched
    // would be worse than the double-click it prevents: nothing would move
    // again until a reload, on the screen where an operator is already stuck.
    //
    // The early `return` above lands here too — that is the point of `finally`
    // over a line at the end — and the render it used to do is now this one.
    state.running = null
    render()
    if (state.result?.warning) document.querySelector('.messages [role=alert]')?.scrollIntoView({ block: 'center' })
  }
}

/** A swap action's question names its amount; the rest name what they act on. */
const CONFIRM_TITLES = {
  'park-swap': 'Park this swap?',
  'resolve-stuck': 'Resolve this stuck swap?',
  'fund-withdraw': 'Send this withdrawal?',
  'pool-mint': 'Reshape the VTXO pool?',
  'restart-solver': 'Restart the solver?',
}

/**
 * The arm-to-confirm step: one question, one click.
 *
 * The server still checks the confirmation value independently, so a bare fetch
 * is refused; the dialog supplies it rather than making the operator retype an
 * id. The API's warning text stays one click away instead of on the face of it.
 */
const armDialog = async (name, body, override = null, overrideTitle = null) => {
  const catalogue = state.data.actions ?? (await api('/api/actions'))
  state.data.actions = catalogue
  const definition = catalogue.actions.find((a) => a.name === name)
  const amount = body.id && state.detail?.swap.id === body.id ? state.detail.swap.amountSats : null
  state.dialog = {
    name,
    body,
    title:
      CONFIRM_TITLES[name] ??
      `${ACTION_LABELS[name] ?? name}${amount === null ? '' : ` ${sats(amount)} sat`}${override ? ' anyway' : ''}?`,
    /** Set when the last read-payment does not support this action, or when none has been run. */
    override,
    // The line's headline. `restart-solver` opens it with no read-payment
    // behind it, where the default sentence would be false.
    overrideTitle,
    warning: definition?.warning ?? null,
    // Parsed from the KIND, never matched against one action's name. The server
    // used to hardcode `name === 'pool-mint'` here too, and this line was its
    // mirror: a new armed action with a different literal fell through to
    // `body.id`, which is undefined for anything wallet-level. The operator then
    // types the right word, the comparison never matches, and the button stays
    // disabled - an action unusable through the console while correct on the
    // server. @see ActionDefinition in admin/routes/actions.ts
    // `destination-address` first: the confirmation is the request's OWN
    // destination, so it differs per withdrawal and cannot become the muscle
    // memory a fixed literal becomes. The server compares the same field.
    expects:
      definition?.confirmKind === 'destination-address'
        ? body.address
        : definition?.confirmKind?.startsWith('literal:')
          ? definition.confirmKind.slice('literal:'.length)
          : body.id,
    typed: '', // the reason `park-swap` and `resolve-stuck` record; no other action takes typed input
    armedAt: performance.now(),
    opener: document.activeElement,
  }
  render()
  // Cancel holds focus, so Enter is the safe answer; a reason field takes it instead.
  document.querySelector('.dialog.confirm input.reason, .dialog.confirm button.cancel')?.focus()
}

/** Back out of the confirmation, handing focus to whatever opened it. */
const closeConfirm = () => {
  const opener = state.dialog?.opener
  state.dialog = null
  render()
  if (opener?.isConnected && opener.offsetParent) opener.focus()
  else document.querySelector('.dialog.detail')?.focus()
}

const confirmDialog = () => {
  const d = state.dialog
  if (!d) return null
  if (d.kind === 'revert') return revertDialog(d)
  const needsReason = d.name === 'park-swap' || d.name === 'resolve-stuck'
  return h(
    'div.scrim',
    // Not mid-action: the answer, a failure above all, has to land in this dialog.
    { onclick: (e) => e.target.classList.contains('scrim') && !state.running && closeConfirm() },
    h(
      'div.dialog.confirm',
      { role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'confirm-title' },
      h('h2', { id: 'confirm-title' }, d.title),
      // It names what the read actually said rather than asking a generic "are
      // you sure", because the generic one is the question people answer
      // without reading.
      d.override
        ? h('p.warning', h('b', d.overrideTitle ?? 'This is not the action the last check supports.'), ' ', d.override)
        : null,
      d.body?.assetId
        ? h(
            'dl.kv.withdraw-review',
            h('dt', 'Asset ID'),
            h('dd', d.body.assetId),
            h('dt', 'Base units'),
            h('dd', fundAmount(d.body.assetAmount)),
            h('dt', 'BTC included'),
            h('dd', `${d.body.carrierSats} sats`),
            h('dt', 'To'),
            h('dd', d.body.address),
          )
        : null,
      needsReason
        ? h('input.reason', {
            'aria-label': 'reason',
            placeholder: 'Why? Recorded on the row.',
            value: d.typed,
            oninput: (e) => {
              d.typed = e.target.value
              e.target.closest('.dialog').querySelector('button.armed').disabled = !d.typed.trim()
            },
          })
        : null,
      // The action was attempted and failed. It stays here rather than in the
      // page banner, which the scrim covers. Always a slot, so its arrival keeps the buttons in place.
      h('div.dialog-error', d.error ? h('p.banner', d.error) : null),
      d.warning ? h('details.fine', h('summary', 'What this does'), h('p', d.warning)) : null,
      h(
        'div.row.end',
        actButton('button.act.cancel', { onclick: closeConfirm }, 'Cancel'),
        actButton(
          'button.act.armed',
          {
            'data-action': d.name,
            // The one button that actually moves money. `runAction` refuses a
            // second call on its own, but a live button during a multi-second
            // refund invites the click that produces the confusing log line.
            disabled: needsReason && !d.typed.trim(),
            onclick: (e) => {
              // A double-click on the menu item that opened this lands its second click
              // here; only a fresh, deliberate click counts.
              if (e.detail > 1 || performance.now() - d.armedAt < 500) return
              runAction(d.name, { ...d.body, ...(needsReason ? { reason: d.typed.trim() } : {}), confirm: d.expects })
            },
          },
          `${ACTION_LABELS[d.name] ?? d.name}${d.override && d.body.id ? ' anyway' : ''}`,
        ),
      ),
    ),
  )
}

/**
 * Revert to config file: console state put back to what the config this solver booted with implies.
 * The dialog is built from a dry run, and the apply carries that run's basis, so what the operator
 * confirms is exactly what is written.
 */
const openRevert = async (scope) => {
  try {
    const plan = await api('/api/config/revert', { method: 'POST', body: JSON.stringify({ ...scope, dryRun: true }) })
    if (plan.changes.length === 0) {
      // Including a stale dialog whose review found nothing left: the reload makes the buttons say so.
      state.dialog = null
      await load(state.view)
      return
    }
    state.dialog = {
      kind: 'revert',
      scope,
      plan,
      error: null,
      stale: false,
      armedAt: performance.now(),
      opener: document.activeElement,
    }
    render()
    document.querySelector('.dialog.confirm button.cancel')?.focus()
  } catch (error) {
    fail(error)
  }
}

const applyRevert = async () => {
  const d = state.dialog
  if (!d || state.running) return
  state.running = { name: 'config-revert', forSwap: null }
  render()
  try {
    await api('/api/config/revert', {
      method: 'POST',
      body: JSON.stringify({ ...d.scope, dryRun: false, basis: d.plan.basis }),
    })
    state.dialog = null
    await load(state.view)
  } catch (error) {
    // In the dialog, which the page banner sits behind. A stale preview is read again, never re-applied.
    d.error = error instanceof Error ? error.message : String(error)
    d.stale = error?.status === 409
  } finally {
    state.running = null
    render()
  }
}

const revertDialog = (d) => {
  const group = (applies, title) => {
    const rows = d.plan.changes.filter((change) => change.applies === applies)
    if (rows.length === 0) return null
    return h(
      'section',
      h('h3', title),
      h(
        'table.revert-changes',
        h(
          'tbody',
          rows.map((change) =>
            h(
              'tr',
              h('td', change.target),
              h('td.faint', change.field),
              h('td', `${change.current} → ${change.config}`),
            ),
          ),
        ),
      ),
    )
  }
  return h(
    'div.scrim',
    { onclick: (e) => e.target.classList.contains('scrim') && !state.running && closeConfirm() },
    h(
      'div.dialog.confirm.revert',
      { role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'confirm-title' },
      h('h2', { id: 'confirm-title' }, 'Revert to config file'),
      h('p.faint', `Config as loaded at ${new Date(d.plan.loadedAt * 1000).toLocaleString()}`),
      group('now', 'Applies now'),
      group('restart', 'Applies after restart'),
      h('div.dialog-error', d.error ? h('p.banner', d.error) : null),
      h('p.fine', 'This replaces console changes. To undo, edit them again.'),
      h(
        'div.row.end',
        actButton('button.act.cancel', { onclick: closeConfirm }, 'Cancel'),
        d.stale
          ? actButton(
              'button.act',
              { 'data-action': 'config-revert', onclick: () => openRevert(d.scope) },
              'review again',
            )
          : actButton(
              'button.act.armed',
              {
                'data-action': 'config-revert',
                onclick: (e) => {
                  // As for every armed action: the second click of the double-click that opened it does not count.
                  if (e.detail > 1 || performance.now() - d.armedAt < 500) return
                  applyRevert()
                },
              },
              'revert',
            ),
      ),
    ),
  )
}

/** Disabled, and saying so, when the console already matches; absent when the preview could not be read. */
const revertButton = (scope, label) => {
  const preview = state.data.revert
  if (!Array.isArray(preview?.changes)) return null
  // Not this market's share of the whole preview: alone, it must keep clear of symbols other rows hold.
  if (scope.scope === 'market' && !preview.revertibleAlone?.includes(scope.marketKey)) return null
  const matches = scope.scope === 'all' && preview.changes.length === 0
  return h(
    'button.act',
    {
      disabled: matches,
      title: 'Put console changes back to the config file this solver booted with.',
      onclick: () => openRevert(scope),
    },
    matches ? 'matches config file' : label,
  )
}

/** Read through `api`, not a download link: a failed export must reach the banner, never a file named like a config. */
const exportConfig = async () => {
  try {
    const { document: doc, consoleOnly } = await api('/api/config/export')
    const href = URL.createObjectURL(new Blob([`${JSON.stringify(doc, null, 2)}\n`], { type: 'application/json' }))
    h('a', { href, download: 'solver-config.json' }).click()
    setTimeout(() => URL.revokeObjectURL(href), 60_000)
    state.banner =
      consoleOnly.length === 0
        ? null
        : `Exported, but these stay in the console: ${consoleOnly.map((c) => `${c.path} (${c.reason})`).join('; ')}.`
    render()
  } catch (error) {
    fail(error)
  }
}

const editKnob = (knob) => {
  const next = window.prompt(
    `${knob.path ?? knob.key}\n\nCurrent: ${knob.value}\nTakes effect on restart.`,
    String(knob.value),
  )
  if (next === null) return
  patchSetting(knob.key, next)
}

const patchSetting = async (key, value) => {
  try {
    await applyPricing(api, { overrides: { [key]: value } })
    state.banner = null
    await load('settings')
  } catch (error) {
    // A LIVE key can be STORED and still refused by the reload, so the table is stale in the case the banner is about.
    await load('settings')
    fail(error)
  }
}

/**
 * Shortest term the server will run, mirrored here so the console can say why
 * it is waiting instead of showing a 400. Kept equal to `MIN_SEARCH_LENGTH` in
 * `src/db/page.ts`; a test pins the two together.
 */
const MIN_SEARCH = 3

/** One query per pause in typing, not one per keystroke across four stores. */
const SEARCH_DEBOUNCE_MS = 250
let searchTimer = null

/* ---- p&l ---------------------------------------------------------------- */

/**
 * The book.
 *
 * EVERY PANEL IS PAIRED WITH A TABLE, and that is not belt-and-braces. A chart
 * answers "is something wrong"; the number an operator then reconciles against
 * a wallet has to be readable, copyable and exact. It is also the only form of
 * these panels a screen reader can use.
 *
 * The gross caveat sits ABOVE the figures rather than under them. It decides
 * what every number on the screen means — a corridor quoting 30bps into a fee
 * market that took 40 shows a profit here and lost money in fact — and a reader
 * who meets it after the totals has already formed the wrong impression.
 */

const signedSats = (value) =>
  value === null || value === undefined ? '—' : `${value >= 0 ? '+' : '−'}${Math.abs(value).toLocaleString('en-US')}`

const bps = (value) => (value === null || value === undefined ? '—' : `${value >= 0 ? '+' : '−'}${Math.abs(value)}bp`)

/** A headline number. `tone` is only ever risk: see the palette rule in styles.css. */
const figure = (label, value, note, tone) =>
  h(
    'div.figure',
    h('b', tone ? { class: tone } : null, value),
    h('span', label),
    note ? h('span.faint', ` ${note}`) : null,
  )

const pnlToolbar = () =>
  h(
    'div.toolbar',
    h('span.muted', 'window'),
    h(
      'span.seg',
      { role: 'group', 'aria-label': 'window' },
      ['1h', '6h', '24h', '7d', '30d', '90d'].map((name) =>
        h(
          'button',
          {
            'aria-pressed': String(state.pnl.window === name),
            onclick: () => {
              state.pnl.window = name
              // Cleared, not preserved: a 5-minute bucket chosen for an hour
              // window is sixteen thousand points over ninety days. The server
              // picks a readable default for whatever window is now in force.
              state.pnl.bucket = ''
              load('pnl')
            },
          },
          name,
        ),
      ),
    ),
    h('span.spacer'),
    h('span.muted', 'bucket'),
    h(
      'span.seg',
      { role: 'group', 'aria-label': 'bucket' },
      ['5m', '1h', '6h', '1d'].map((name) =>
        h(
          'button',
          {
            'aria-pressed': String(state.pnl.bucket === name),
            onclick: () => {
              state.pnl.bucket = state.pnl.bucket === name ? '' : name
              load('pnl')
            },
          },
          name,
        ),
      ),
    ),
  )

const nativeAmount = (amount, assetId, decimals) => {
  const asset = assetId === null ? h('span.muted', 'BTC') : legNode(assetId)
  let value
  try {
    value = BigInt(amount)
  } catch {
    return h('span.faint', String(amount), ' ', asset, ' (unreadable amount)')
  }
  const hasScale = Number.isSafeInteger(decimals) && decimals >= 0 && decimals <= 36
  const display = reconAtomic(value < 0n ? -value : value, hasScale ? decimals : 0, 36)
  return h(
    'span',
    value > 0n ? '+' : value < 0n ? '−' : '',
    display,
    ' ',
    asset,
    hasScale ? null : ' (atomic units; decimals unknown)',
  )
}

const nativePnlBreakdown = (components) => {
  if (!components || components.length === 0) return null
  return h(
    'div.faint',
    'native fee revenue before execution fees: ',
    components.map((component, index) => [
      index === 0 ? null : ' / ',
      component.source === 'input_flat_fee' ? 'input flat fee ' : 'output spread ',
      nativeAmount(component.amount, component.assetId, component.decimals),
    ]),
  )
}

const nativePnlPanel = (nativePnl) => {
  if (!nativePnl || nativePnl.assets.length === 0) return null
  return h(
    'section.panel',
    h('h2', 'native P&L by asset'),
    h(
      'p.faint',
      `${nativePnl.recordCount} filled swap${nativePnl.recordCount === 1 ? '' : 's'} with a recorded fee split. ` +
        'These are gross fee amounts; execution fees are reported separately. ' +
        'Each amount stays in the asset where it was charged, with no BTC conversion.',
    ),
    h(
      'table',
      h(
        'thead',
        h(
          'tr',
          h('th', 'asset'),
          h('th.right', 'input flat fee'),
          h('th.right', 'output spread'),
          h('th.right', 'total'),
        ),
      ),
      h(
        'tbody',
        ...nativePnl.assets.map((row) =>
          h(
            'tr',
            h('td', row.assetId === null ? h('span.muted', 'BTC') : legNode(row.assetId)),
            h('td.right', nativeAmount(row.inputFlatFee, row.assetId, row.decimals)),
            h('td.right', nativeAmount(row.outputSpread, row.assetId, row.decimals)),
            h('td.right', h('b', nativeAmount(row.total, row.assetId, row.decimals))),
          ),
        ),
      ),
    ),
  )
}

const pnlFigures = (summary) =>
  h(
    'div.figures',
    figure(
      'spread kept, sats',
      signedSats(summary.grossSats),
      `received minus delivered, over ${summary.pricedCount} priced swap${summary.pricedCount === 1 ? '' : 's'}`,
      summary.grossSats < 0 ? 'c-loss' : null,
    ),
    // Named the spread margin. Unqualified beside a net figure it reads as the
    // net one, which is the same misreading the after-fee column guards against.
    figure('spread margin', bps(summary.marginBps), `on ${sats(summary.volumeSats)} sat volume`),
    // NET, and only where a rail actually reported what execution cost. Shown
    // beside the gross rather than instead of it, with the covered count on the
    // label: a net figure that silently covers a third of the book, standing
    // where the gross used to, is the one misreading this screen must prevent.
    summary.costedCount > 0
      ? figure(
          'after reported fees, sats',
          signedSats(summary.netSats),
          `${bps(summary.netMarginBps)} after ${sats(summary.realizedCostSats)} sat in reported execution fees · ` +
            `${summary.costedCount} of ${summary.pricedCount} priced`,
          summary.netSats !== null && summary.netSats < 0 ? 'c-loss' : null,
        )
      : figure('after reported fees', 'unknown', 'no rail reported an execution fee'),
    // Only rendered when non-zero. A permanent "0 at risk" is a position the
    // eye learns to skip, which is exactly where this number needs to be seen —
    // the same rule the status bar's stuck count follows.
    // The unknown count rides WITH the figure, not beside it: a zero at-risk
    // total next to an uncounted unpriceable loss reads as "nothing
    // outstanding", which is the one reassurance this screen must not give
    // falsely.
    summary.atRiskSats > 0 || summary.atRiskUnknownCount > 0
      ? figure(
          // `≤` when any corridor in the window reports a ceiling rather than a
          // measurement, so the qualifier sits ON the number instead of in a
          // footnote an operator reads once.
          summary.atRiskUpperBound ? 'at risk, sats (at most)' : 'at risk, sats',
          summary.atRiskSats > 0 ? `${summary.atRiskUpperBound ? '≤' : ''}${sats(summary.atRiskSats)}` : '?',
          summary.atRiskUnknownCount > 0
            ? `paid out, not recovered · ${summary.atRiskUnknownCount} more not priceable in sats`
            : 'paid out, not recovered',
          'c-risk',
        )
      : figure('at risk', 'none', 'nothing outstanding'),
    figure('settled', String(summary.realizedCount), `${summary.failedCount} failed`),
    figure('open', String(summary.openCount), 'still in flight'),
    // Realized but not expressible in sats — an asset-to-asset fill. Shown only
    // when there are any, because on a sats-only deployment it is always zero
    // and a permanent zero teaches the reader to stop looking.
    summary.unpricedCount > 0
      ? figure('not in sats', String(summary.unpricedCount), 'native asset P&L is shown separately below')
      : null,
  )

// The headline caveat stays on screen; the paragraph behind it is one hover away.
const pnlBasis = (coverage) =>
  h(
    'p.basis',
    {
      title:
        (coverage.note ??
          'No corridor records what execution actually cost, so chain fees and routing fees are missing from every ' +
            'total here rather than deducted from it.') +
        ' A corridor whose cost is unreported shows a profit here even where a fee market took more than its spread.',
    },
    h('b', coverage.basis === 'mixed' ? 'Some execution fees are included.' : 'Execution fees are not included.'),
    ' A swap keeps the spread between what it receives and delivers; that spread includes our fee and market margin. ',
    'Only fees a rail actually reported are deducted. Native asset revenue is never converted into BTC.',
    coverage.unmeasured.length > 0
      ? h(
          'span',
          h('br'),
          h('b', 'Not measured: '),
          coverage.unmeasured.map(corridorLabel).join(', '),
          ' — unknown, not zero.',
        )
      : null,
    // A corridor that HAS the capability and threw is a fault, not a gap, and
    // someone should go and look. Shown separately from `unmeasured` for that
    // reason — folded together, a live incident reads as a corridor nobody has
    // got round to instrumenting.
    (coverage.failed ?? []).length > 0
      ? h(
          'span',
          h('br'),
          h('b', 'Failed to read: '),
          coverage.failed.map((entry) => `${corridorLabel(entry.corridor)} (${entry.reason})`).join('; '),
          ' — these are missing from every total above.',
        )
      : null,
    coverage.truncated.length > 0
      ? h(
          'span',
          h('br'),
          h('b', 'Truncated: '),
          `${coverage.truncated.map(corridorLabel).join(', ')} had more rows than were read; narrow the window.`,
        )
      : null,
  )

/**
 * The numbers behind the two time charts.
 *
 * Both of those are `role="img"`, which hides their `<title>` marks from a
 * screen reader — and the marks are hover-only for a keyboard user besides. So
 * without this the one panel on the page whose data was unreachable without
 * sight was the headline one.
 *
 * ONLY buckets where something happened. The series deliberately carries empty
 * buckets so a quiet period draws as a gap in the chart, but a table of two
 * thousand rows reading "0" is not a reading aid, and the newest are the ones
 * worth having first.
 */
const SERIES_ROWS = 40

/**
 * A bucket's start, in LOCAL time and the same shape `charts.js` labels its
 * axis with. The two must agree: the table sits directly under the chart it
 * describes, and a UTC table beside a local-time axis is two clocks for one
 * bucket with nothing on screen saying which is which.
 */
const bucketLabel = (unixSeconds) => {
  const date = new Date(unixSeconds * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const seriesTable = (series) => {
  const active = series.filter((point) => point.count > 0).reverse()
  if (active.length === 0) return h('p.muted', 'Nothing settled in this window.')
  const shown = active.slice(0, SERIES_ROWS)
  return h(
    'div',
    h(
      'table',
      h(
        'thead',
        h(
          'tr',
          h('th', 'bucket'),
          h('th.right', 'swaps'),
          h('th.right', 'gross'),
          h('th.right', 'cumulative'),
          h('th.right', 'volume'),
          h('th.right', 'at risk'),
        ),
      ),
      h(
        'tbody',
        ...shown.map((point) =>
          h(
            'tr',
            // LOCAL time, in the same shape the charts label their axis with.
            // `toISOString()` is UTC, so the table and the chart directly above
            // it showed two different clock values for the same bucket — and a
            // reader has no way to tell which one their wallet's timestamps
            // match.
            h('td', bucketLabel(point.at)),
            h('td.right', String(point.count)),
            h('td.right', point.pricedCount === 0 ? h('span.faint', '—') : signedSats(point.grossSats)),
            h('td.right', signedSats(point.cumulativeGrossSats)),
            h('td.right', sats(point.volumeSats)),
            h('td.right', point.atRiskSats > 0 ? h('span.at-risk', sats(point.atRiskSats)) : h('span.faint', '—')),
          ),
        ),
      ),
    ),
    active.length > shown.length
      ? h(
          'p.faint',
          `${active.length - shown.length} earlier bucket(s) not listed — the charts above cover all of them.`,
        )
      : null,
  )
}

const corridorTable = (corridors) =>
  h(
    'table',
    h(
      'thead',
      h(
        'tr',
        h('th', 'corridor'),
        h('th.right', 'spread kept'),
        // Each margin sits beside the figure it describes. A single `margin`
        // column next to the after-fee result would read as that result's margin.
        h('th.right', 'spread bp'),
        h('th.right', 'after fees'),
        h('th.right', 'after-fee bp'),
        h('th.right', 'volume'),
        h('th.right', 'settled'),
        h('th.right', 'failed'),
        h('th.right', 'at risk'),
        h('th.right', 'median fill'),
        h('th.right', 'p90 fill'),
      ),
    ),
    h(
      'tbody',
      ...corridors.map((row) =>
        h(
          'tr',
          h(
            'td.mono',
            { title: row.corridor },
            corridorLabel(row.corridor),
            row.crossAsset ? h('span.faint', ' fx') : null,
          ),
          h('td.right', row.pricedCount === 0 ? h('span.faint', '—') : signedSats(row.grossSats)),
          h('td.right', bps(row.marginBps)),
          h(
            'td.right',
            row.costedCount > 0
              ? h(
                  'span',
                  { title: `after ${row.realizedCostSats.toLocaleString('en-US')} sats of realized cost` },
                  signedSats(row.netSats),
                )
              : h('span.faint', { title: 'This rail reports no execution cost, so it cannot be netted.' }, '—'),
          ),
          h('td.right', bps(row.netMarginBps)),
          h('td.right', sats(row.volumeSats)),
          h('td.right', String(row.realizedCount)),
          h('td.right', row.failedCount > 0 ? String(row.failedCount) : h('span.faint', '0')),
          h(
            'td.right',
            row.atRiskSats > 0
              ? h(
                  'span.at-risk',
                  {
                    title: row.atRiskUpperBound
                      ? 'An upper bound: this corridor parks every failure as stuck, whatever its exposure.'
                      : 'Paid out and not recovered.',
                  },
                  `${row.atRiskUpperBound ? '≤' : ''}${sats(row.atRiskSats)}`,
                )
              : h('span.faint', '—'),
          ),
          h('td.right', duration(row.medianDurationSeconds)),
          h('td.right', duration(row.p90DurationSeconds)),
        ),
      ),
    ),
  )

/**
 * Margin against how long the fill took.
 *
 * THE CHART THE FX QUESTION IS ASKED OF. A quote commits this solver to a price
 * for its validity window while the market keeps moving, so a swap that took
 * two hours was priced against a two-hour-old view. If the bottom band's margin
 * is materially worse than the top's, that gap is what a drawn-out fill costs —
 * and it is invisible in any total that does not split on time.
 */
const durationPanel = (bands) =>
  h(
    'section.panel',
    h(
      'h2',
      {
        title:
          'A quote holds a price while the market moves. Margin falling down this table is the cost of a slow fill.',
      },
      'margin by time to fill',
    ),
    categoryChart(bands, {
      // Basis points of MARGIN, not sats of gross — the default label would
      // have announced the wrong quantity to a screen reader.
      title: 'Realized margin in basis points, banded by time to fill',
      label: (band) => band.label,
      value: (band) => band.marginBps ?? 0,
      note: (band) =>
        `${band.label}: ${band.count} swap(s), ${bps(band.marginBps)} on ${band.volumeSats.toLocaleString('en-US')} sats`,
    }),
    h(
      'details',
      h('summary', 'table'),
      h(
        'table',
        h(
          'thead',
          h(
            'tr',
            h('th', 'time to fill'),
            h('th.right', 'swaps'),
            h('th.right', 'margin'),
            h('th.right', 'median'),
            h('th.right', 'gross'),
            h('th.right', 'volume'),
          ),
        ),
        h(
          'tbody',
          ...bands.map((band) =>
            h(
              'tr',
              h('td', band.label),
              h('td.right', String(band.count)),
              h('td.right', bps(band.marginBps)),
              h('td.right', bps(band.medianBps)),
              h('td.right', band.pricedCount === 0 ? h('span.faint', '—') : signedSats(band.grossSats)),
              h('td.right', sats(band.volumeSats)),
            ),
          ),
        ),
      ),
    ),
  )

/**
 * One panel per directional FX leg, against TWO benchmarks that answer
 * different questions — which is why both are on screen and both are labelled.
 *
 * `vs peers` is this window's volume-weighted mean rate: the solver's own book.
 * It finds a bad fill and is blind to a bad book, because a market that moved
 * against every quote leaves them all looking fine beside each other.
 *
 * `vs market` compares the price a quote FIXED against a feed read again when
 * the fill landed — two observations at two times. The spread sits inside it, so
 * a flat market reads as roughly the margin and ZERO is the breakeven line:
 * below it the market has moved further than the margin covered. The zero
 * crossing is exact; the flat baseline is only approximately `feeBps`.
 */
const fxPanel = (leg) => {
  const worst = [...leg.points].sort((a, b) => (a.driftBps ?? 0) - (b.driftBps ?? 0)).slice(0, 5)
  const name = corridorLabel(leg.leg)
  const where = corridorLabel(leg.corridor)
  const on = where === name ? '' : ` on ${where}`
  return h(
    'section.panel',
    h(
      'h2',
      {
        title:
          'Drift is measured against this window’s volume-weighted mean rate — this solver’s own book. ' +
          'Below the line is a fill that came in worse than its peers.',
      },
      name,
      h('span.faint', ` · ${leg.count} fill${leg.count === 1 ? '' : 's'}${on}`),
    ),
    // The leg-level verdict peer drift cannot give. Coloured only against the
    // solver, and it carries its own denominator: a median over an unstated
    // share of the leg is the reading this screen works to prevent elsewhere.
    leg.medianMarketDriftBps === null || leg.medianMarketDriftBps === undefined
      ? h(
          'p.faint',
          `No market mark: none of these ${leg.count} fills carry both a quote price and a feed read at fill time.`,
        )
      : h(
          'p.muted',
          { title: 'Against the market when it filled. The spread is included, so zero is breakeven.' },
          'Median fill vs market: ',
          leg.medianMarketDriftBps < 0
            ? h('span.at-risk', `${bps(leg.medianMarketDriftBps)} under water`)
            : h('b', `${bps(leg.medianMarketDriftBps)} ahead`),
          ` (${leg.markedCount ?? 0} of ${leg.count} marked)`,
        ),
    // Named per leg, so N of these are distinguishable in a screen reader's
    // list of figures rather than N repeats of one sentence.
    decayChart(leg.points, { title: `Rate drift against time to fill, ${name}${on}` }),
    worst.length === 0
      ? null
      : h(
          'table',
          h(
            'thead',
            h(
              'tr',
              h('th', 'worst fills'),
              h('th.right', 'took'),
              h('th.right', 'vs peers'),
              h('th.right', 'vs market'),
              h('th.right', 'settled'),
            ),
          ),
          h(
            'tbody',
            ...worst.map((point) =>
              h(
                'tr',
                h('td.mono', shortId(point.id)),
                h('td.right', duration(point.durationSeconds)),
                h('td.right', (point.driftBps ?? 0) < 0 ? h('span.at-risk', bps(point.driftBps)) : bps(point.driftBps)),
                h(
                  'td.right',
                  point.marketDriftBps === null || point.marketDriftBps === undefined
                    ? h('span.faint', { title: 'No feed read landed against this fill.' }, '—')
                    : point.marketDriftBps < 0
                      ? h('span.at-risk', bps(point.marketDriftBps))
                      : bps(point.marketDriftBps),
                ),
                h('td.right', ago(point.at)),
              ),
            ),
          ),
        ),
  )
}

const reconciliationToolbar = () =>
  h(
    'div.toolbar',
    h('span.muted', 'window'),
    h(
      'span.seg',
      { role: 'group', 'aria-label': 'reconciliation window' },
      ['1h', '6h', '24h', '7d', '30d', '90d'].map((name) =>
        h(
          'button',
          {
            'aria-pressed': String(state.reconciliation.window === name),
            onclick: () => {
              state.reconciliation.window = name
              load('reconciliation')
            },
          },
          name,
        ),
      ),
    ),
  )

const reconTime = (at) => (at === null || at === undefined ? h('span.faint', 'unknown') : bucketLabel(at))

const sectionFailure = (data, section) =>
  (data.coverage.failedSections ?? []).find((failure) => failure.section === section)?.reason ?? null

const reconAtomic = (raw, decimals, maxDecimals = 20) => {
  try {
    if (decimals > maxDecimals) return String(raw)
    const value = BigInt(raw)
    const scale = 10n ** BigInt(decimals)
    const whole = value / scale
    const fraction = String(value % scale)
      .padStart(decimals, '0')
      .replace(/0+$/, '')
    return `${whole.toLocaleString('en-US')}${fraction ? `.${fraction}` : ''}`
  } catch {
    return String(raw)
  }
}

const reconDelta = (value) => (value === null || value === undefined ? h('span.faint', 'not known') : signedSats(value))

const reconLeg = (leg) => {
  if (leg.amount === null) return h('span.faint', 'not funded')
  const unit = leg.assetId === null ? 'sats' : shortId(leg.assetId)
  const amount =
    leg.assetId !== null && Number.isSafeInteger(leg.decimals)
      ? reconAtomic(leg.amount, leg.decimals)
      : fundAmount(leg.amount)
  return h('span', amount, ' ', h('span.faint', unit))
}

const reconFigures = (data) => {
  const balance = data.balance
  const summary = data.swaps.summary
  const checkpointCount = balance.windowCount ?? balance.checkpoints.length
  const openingPrecedesWindow = balance.observedFrom !== null && balance.observedFrom < data.window.since
  const historyStartsInWindow = balance.windowFullyCovered === false && !balance.limited && balance.openingSats !== null
  const checkpointError = sectionFailure(data, 'checkpoints')
  const swapError = sectionFailure(data, 'swaps')
  const withdrawalError = sectionFailure(data, 'withdrawals')
  const unreportedWithdrawals = data.withdrawals.unreportedFeeCount ?? 0
  return h(
    'div.figures',
    figure(
      'balance change',
      checkpointError ? 'unknown' : reconDelta(balance.changeSats),
      checkpointError
        ? `checkpoint history unavailable: ${checkpointError}`
        : balance.openingSats === null || balance.closingSats === null
          ? 'opening or closing checkpoint is incomplete'
          : `${sats(balance.openingSats)} to ${sats(balance.closingSats)} sat` +
            (balance.limited ? `; oldest of the latest ${balance.limit} checkpoints, not the window start` : '') +
            (openingPrecedesWindow ? '; opening checkpoint predates this window' : '') +
            (historyStartsInWindow ? '; checkpoint history starts after this window began' : ''),
      balance.changeSats !== null && balance.changeSats < 0 ? 'c-loss' : null,
    ),
    figure(
      'closing balance',
      checkpointError || balance.closingSats === null ? 'unknown' : sats(balance.closingSats),
      checkpointError
        ? 'checkpoint history unavailable'
        : balance.observedTo === null
          ? 'no usable checkpoint in this view'
          : `${checkpointCount} checkpoint(s) in window; latest ${ago(balance.observedTo)} ago`,
    ),
    figure(
      'swap spread kept',
      swapError ? 'unknown' : signedSats(summary.grossSats),
      swapError
        ? `swap scan unavailable: ${swapError}`
        : `received minus delivered over ${summary.pricedCount} priced swap(s)`,
      summary.grossSats < 0 ? 'c-loss' : null,
    ),
    figure(
      'execution fees paid',
      swapError ? 'unknown' : summary.costedCount === 0 ? 'not reported' : sats(summary.realizedCostSats),
      swapError
        ? 'swap scan unavailable'
        : summary.costedCount === 0
          ? 'no rail reported an actual fee'
          : `${summary.costedCount} of ${summary.pricedCount} priced swaps include a fee`,
    ),
    figure(
      'after reported fees',
      swapError || summary.netSats === null ? 'unknown' : signedSats(summary.netSats),
      swapError
        ? 'swap scan unavailable'
        : summary.netSats === null
          ? 'spread alone is not net'
          : `${summary.pricedCount - summary.costedCount} priced swap(s) still have no reported fee`,
      summary.netSats !== null && summary.netSats < 0 ? 'c-loss' : null,
    ),
    figure(
      'withdrawn, sats',
      withdrawalError ? 'unknown' : data.withdrawals.sentCount === 0 ? 'none' : sats(data.withdrawals.debitSats),
      withdrawalError
        ? `withdrawal journal unavailable: ${withdrawalError}`
        : data.withdrawals.sentCount === 0
          ? 'no sent withdrawals; unsettled rows remain listed regardless of window'
          : `${data.withdrawals.sentCount} sent, including ${sats(data.withdrawals.feeSats)} sat in reported fees` +
            (unreportedWithdrawals > 0 ? `; ${unreportedWithdrawals} has no reported fee, so this is a minimum` : ''),
    ),
    figure(
      'checkpoint gaps',
      checkpointError ? 'unknown' : String(balance.gaps.length),
      checkpointError
        ? 'checkpoint history unavailable'
        : balance.gaps.length === 0
          ? 'cadence is continuous'
          : 'intervals have no checkpoint',
      balance.gaps.length > 0 ? 'c-risk' : null,
    ),
    figure(
      'incomplete checkpoints',
      checkpointError ? 'unknown' : String(balance.incompleteCount),
      checkpointError
        ? 'checkpoint history unavailable'
        : balance.incompleteCount === 0
          ? 'all samples are usable'
          : 'a rail could not be read',
      balance.incompleteCount > 0 ? 'c-risk' : null,
    ),
  )
}

const reconExplanation = (data) =>
  h(
    'p.basis',
    {
      title:
        'Balance change is the difference between checkpoint totals. A checkpoint increase is incoming balance, but the checkpoint does not record who sent it. Swap spread is the amount kept before execution fees.',
    },
    h('b', 'Read the balance and the swap result together.'),
    ' Balance change is what the wallet actually held between checkpoints. Swap spread is what each settled swap kept before its execution fee. ',
    'Those are related, but a balance also moves for deposits, withdrawals, transfers, and funds still in flight. ',
    'A missing reported fee means unknown, not zero.',
    data.coverage.unmeasured.length > 0
      ? h('span', h('br'), h('b', 'Not measured: '), data.coverage.unmeasured.map(corridorLabel).join(', '), '.')
      : null,
    data.coverage.failed.length > 0
      ? h(
          'span',
          h('br'),
          h('b', 'Failed to read: '),
          data.coverage.failed.map((entry) => `${corridorLabel(entry.corridor)} (${entry.reason})`).join('; '),
          '.',
        )
      : null,
    (data.coverage.failedSections ?? []).length > 0
      ? h(
          'span',
          h('br'),
          h('b', 'Unavailable: '),
          data.coverage.failedSections.map((failure) => `${failure.section} (${failure.reason})`).join('; '),
          '.',
        )
      : null,
  )

const checkpointRow = (checkpoint, baselineAt, btcRail) =>
  h(
    'tr',
    h(
      'td',
      h('span', reconTime(checkpoint.at)),
      checkpoint.at === baselineAt ? h('span.faint', ' baseline') : null,
      checkpoint.gap ? h('span.at-risk', ' gap') : null,
    ),
    h('td.right', checkpoint.totalSats === null ? h('span.faint', 'not usable') : sats(checkpoint.totalSats)),
    h('td.right', reconDelta(checkpoint.deltaSats)),
    h('td.right', reconDelta(checkpoint.arkadeDeltaSats)),
    btcRail ? h('td.right', reconDelta(checkpoint.lightningDeltaSats)) : null,
    btcRail ? h('td.right', reconDelta(checkpoint.onchainDeltaSats)) : null,
    h(
      'td',
      checkpoint.gap
        ? h('span.at-risk', `${duration(checkpoint.gapSeconds)} without a checkpoint`)
        : checkpoint.complete
          ? checkpoint.deltaSats === null
            ? h('span.faint', checkpoint.at === baselineAt ? 'baseline' : 'change unknown')
            : h('span.muted', 'ok')
          : h('span.at-risk', 'incomplete'),
      checkpoint.errors && Object.keys(checkpoint.errors).length > 0
        ? h(
            'div.faint',
            Object.entries(checkpoint.errors)
              .map(([rail, reason]) => `${rail}: ${reason}`)
              .join('; '),
          )
        : null,
    ),
  )

const checkpointTable = (data) => {
  const failure = sectionFailure(data, 'checkpoints')
  if (failure) return h('p.banner', `Checkpoint history unavailable: ${failure}`)
  const rows = [...data.balance.checkpoints].reverse()
  const baselineAt = data.balance.checkpoints[0]?.at ?? null
  const btcRail = data.btcRail !== false
  const table = (subset) =>
    h(
      'table',
      h(
        'thead',
        h(
          'tr',
          h('th', 'checked'),
          h('th.right', 'total sat'),
          h('th.right', 'change'),
          h('th.right', 'Arkade'),
          btcRail ? h('th.right', 'Lightning') : null,
          btcRail ? h('th.right', 'Bitcoin') : null,
          h('th', 'status'),
        ),
      ),
      h('tbody', ...subset.map((checkpoint) => checkpointRow(checkpoint, baselineAt, btcRail))),
    )
  if (rows.length === 0) return h('p.muted', 'No checkpoints exist for this deployment in the selected window.')
  const recent = rows.slice(0, 120)
  return h(
    'div',
    table(recent),
    rows.length > recent.length
      ? h(
          'details',
          h('summary', `${rows.length - recent.length} earlier checkpoint(s)`),
          table(rows.slice(recent.length)),
        )
      : null,
  )
}

const checkpointGapPanel = (data) =>
  h(
    'section.panel',
    h('h2', 'Checkpoint gaps'),
    sectionFailure(data, 'checkpoints')
      ? h('p.banner', `Checkpoint history unavailable: ${sectionFailure(data, 'checkpoints')}`)
      : data.balance.gaps.length === 0
        ? h('p.muted', 'No gap longer than two checkpoint intervals in this view.')
        : h(
            'table',
            h('thead', h('tr', h('th', 'from'), h('th', 'to'), h('th.right', 'gap'))),
            h(
              'tbody',
              data.balance.gaps.map((gap) =>
                h(
                  'tr',
                  h('td', reconTime(gap.from)),
                  h('td', reconTime(gap.to)),
                  h('td.right', h('span.at-risk', duration(gap.seconds))),
                ),
              ),
            ),
          ),
  )

const incomingTable = (data) => {
  const failure = sectionFailure(data, 'checkpoints')
  if (failure) return h('p.banner', `Checkpoint history unavailable: ${failure}`)
  const rows = [...data.balance.incoming].reverse()
  if (rows.length === 0) return h('p.muted', 'No checkpoint increases in this view.')
  const btcRail = data.btcRail !== false
  return h(
    'table',
    h(
      'thead',
      h(
        'tr',
        h('th', 'when'),
        h('th.right', 'increase'),
        h('th.right', 'Arkade'),
        btcRail ? h('th.right', 'Lightning') : null,
        btcRail ? h('th.right', 'Bitcoin') : null,
        h('th', 'source'),
      ),
    ),
    h(
      'tbody',
      rows.map((row) =>
        h(
          'tr',
          h('td', reconTime(row.at)),
          h('td.right', signedSats(row.amountSats)),
          h('td.right', reconDelta(row.arkadeSats)),
          btcRail ? h('td.right', reconDelta(row.lightningSats)) : null,
          btcRail ? h('td.right', reconDelta(row.onchainSats)) : null,
          h('td.faint', 'checkpoint increase, sender not journaled'),
        ),
      ),
    ),
  )
}

const withdrawalTable = (data) => {
  const failure = sectionFailure(data, 'withdrawals')
  if (failure) return h('p.banner', `Withdrawal journal unavailable: ${failure}`)
  if (data.withdrawals.records.length === 0)
    return h('p.muted', 'No operator withdrawals in this window or awaiting settlement.')
  return h(
    'table',
    h(
      'thead',
      h(
        'tr',
        h('th', 'when'),
        h('th', 'source'),
        h('th', 'destination'),
        h('th.right', 'amount'),
        h('th.right', 'fee'),
        h('th.right', 'BTC debit (sats)'),
        h('th', 'state'),
      ),
    ),
    h(
      'tbody',
      data.withdrawals.records
        .slice()
        .reverse()
        .map((row) =>
          h(
            'tr',
            h('td', reconTime(row.createdAt)),
            h('td.muted', row.source),
            h('td', { title: row.address }, h('span.clip', row.address)),
            h(
              'td.right',
              row.asset
                ? [
                    h('div', fundAmount(row.asset.amount), ' base units ', legNode(row.asset.assetId)),
                    h('span.muted', `+ ${sats(row.amountSats)} sat`),
                  ]
                : sats(row.amountSats),
            ),
            h('td.right', row.feeSats === null ? h('span.faint', 'not reported') : sats(row.feeSats)),
            h('td.right', row.debitSats === null ? h('span.faint', 'unknown') : sats(row.debitSats)),
            h('td', row.state),
          ),
        ),
    ),
  )
}

const rebalanceTable = (data) => {
  const failure = sectionFailure(data, 'rebalances')
  if (failure) return h('p.banner', `Rebalance journal unavailable: ${failure}`)
  if (data.rebalances.records.length === 0) return h('p.muted', 'No rebalances in this view.')
  return h(
    'table',
    h(
      'thead',
      h(
        'tr',
        h('th', 'when'),
        h('th', 'into pool'),
        h('th', 'route'),
        h('th.right', 'debit'),
        h('th.right', 'fee'),
        h('th.right', 'credited'),
        h('th', 'state'),
      ),
    ),
    h(
      'tbody',
      data.rebalances.records
        .slice()
        .reverse()
        .map((row) =>
          h(
            'tr',
            h('td', reconTime(row.at)),
            h('td.muted', row.poolId),
            h('td', row.kind),
            h('td.right', sats(row.debitSats)),
            h('td.right', row.feeSats === null ? h('span.faint', 'not reported') : sats(row.feeSats)),
            h('td.right', row.creditedSats === null ? h('span.faint', 'pending') : sats(row.creditedSats)),
            h('td', row.state),
          ),
        ),
    ),
  )
}

const swapEconomicsTable = (data) => {
  const failure = sectionFailure(data, 'swaps')
  if (failure) return h('p.banner', `Swap scan unavailable: ${failure}`)
  if (data.swaps.records.length === 0) return h('p.muted', 'No swaps settled in this view.')
  return h(
    'table',
    h(
      'thead',
      h(
        'tr',
        h('th', 'settled'),
        h('th', 'swap'),
        h('th.right', 'spread kept'),
        h('th.right', 'fee budget'),
        h('th.right', 'fee paid'),
        h('th.right', 'after fees'),
      ),
    ),
    h(
      'tbody',
      data.swaps.records.map((record) =>
        h(
          'tr',
          h('td', { title: record.id }, h('div', reconTime(record.settledAt)), h('div.faint', shortId(record.id))),
          h(
            'td',
            h('div', corridorLabel(record.corridor), h('span.faint', ` ${record.state}`)),
            h(
              'div.faint',
              h('span', 'received '),
              reconLeg(record.inbound),
              h('span', ' / delivered '),
              reconLeg(record.outbound),
            ),
            nativePnlBreakdown(record.nativePnl),
          ),
          h('td.right', record.grossSats === null ? h('span.faint', 'not in sats') : signedSats(record.grossSats)),
          h('td.right', record.quotedCostSats === null ? h('span.faint', 'not set') : sats(record.quotedCostSats)),
          h(
            'td.right',
            record.realizedCostSats === null ? h('span.faint', 'not reported') : sats(record.realizedCostSats),
          ),
          h('td.right', record.netSats === null ? h('span.faint', 'unknown') : signedSats(record.netSats)),
        ),
      ),
    ),
  )
}

const reconciliationView = () => {
  const data = state.data.reconciliation
  if (!data) return h('section.panel', h('p.muted', 'loading…'))
  const checkpointCount = data.balance.windowCount ?? data.balance.checkpoints.length
  return h(
    'div',
    reconciliationToolbar(),
    reconExplanation(data),
    reconFigures(data),
    h(
      'section.panel',
      h('h2', 'Checkpoint balances'),
      h(
        'p.faint',
        data.balance.limited
          ? `Showing the latest ${data.balance.limit} checkpoints. Narrow the window to cover the whole period.`
          : `Showing ${checkpointCount} checkpoint(s) in the window${
              data.balance.checkpoints.length > checkpointCount ? ' plus one baseline' : ''
            }, newest first.`,
      ),
      checkpointTable(data),
    ),
    checkpointGapPanel(data),
    h('section.panel', h('h2', 'Incoming balance'), incomingTable(data)),
    h(
      'section.panel',
      h('h2', 'Operator withdrawals'),
      h(
        'p.faint',
        'Amounts and fees come from the operator withdrawal journal. A pending send is not counted as withdrawn.',
      ),
      withdrawalTable(data),
    ),
    h('section.panel', h('h2', 'Rebalances'), rebalanceTable(data)),
    h(
      'section.panel',
      h('h2', 'Swap economics'),
      h(
        'p.faint',
        'Spread kept is received minus delivered, before execution fees. It includes the quoted fee and market margin; the swap row does not split those two. Fee paid is what the rail reported, not the budget.',
      ),
      swapEconomicsTable(data),
    ),
  )
}

const pnlView = () => {
  const data = state.data.pnl
  if (!data) return h('section.panel', h('p.muted', 'loading…'))

  return h(
    'div',
    pnlToolbar(),
    pnlBasis(data.coverage),
    pnlFigures(data.summary),
    nativePnlPanel(data.summary.nativePnl),
    h(
      'section.panel',
      h('h2', 'cumulative spread kept'),
      cumulativeChart(data.series),
      h(
        'h2',
        { title: 'Spread kept, including pricing fee and market margin. Reported execution fees are separate.' },
        'per bucket',
      ),
      barsChart(data.series),
      h('details', h('summary', 'table'), seriesTable(data.series)),
    ),
    h(
      'section.panel',
      h('h2', 'by corridor'),
      categoryChart(data.corridors, {
        title: 'Spread kept by corridor, in sats',
        label: (row) => corridorLabel(row.corridor),
        value: (row) => row.grossSats,
        note: (row) =>
          `${row.corridor}: ${signedSats(row.grossSats)} sats kept over ${row.realizedCount} settled swap(s)`,
      }),
      corridorTable(data.corridors),
    ),
    durationPanel(data.durationBands),
    ...data.fx.map(fxPanel),
  )
}

/* ---- loading and rendering ---------------------------------------------- */

const ENDPOINTS = {
  swaps: () => {
    const params = new URLSearchParams()
    if (state.filters.corridor) params.set('corridor', state.filters.corridor)
    if (state.filters.phase) params.set('phase', state.filters.phase)
    // Below the server's minimum the request is a 400, so a half-typed term
    // would replace the table with an error banner while someone is still
    // typing. Held back until it can succeed.
    if (state.filters.q.trim().length >= MIN_SEARCH) params.set('q', state.filters.q.trim())
    return `/api/swaps?${params}`
  },
  pnl: () => {
    const params = new URLSearchParams({ window: state.pnl.window })
    if (state.pnl.bucket) params.set('bucket', state.pnl.bucket)
    return `/api/pnl?${params}`
  },
  reconciliation: () => `/api/reconciliation?window=${state.reconciliation.window}`,
  offers: () => '/api/offers',
  refusals: () => '/api/rfq-refusals',
  quotes: () => '/api/quotes',
  wallet: () => '/api/wallet',
  backends: () => '/api/backends',
  diagnostics: () => '/api/diagnostics',
  discovery: () => '/api/card',
  settings: () => '/api/settings',
  markets: () => '/api/markets',
  audit: () => '/api/audit',
}

const activityLoadGenerations = {}
const pendingViewReads = new Map()
const readView = (path) => {
  if (!pendingViewReads.has(path)) {
    pendingViewReads.set(
      path,
      api(path).finally(() => pendingViewReads.delete(path)),
    )
  }
  return pendingViewReads.get(path)
}
let overviewLoadGeneration = 0
let overviewBalanceRead = null
const readOverviewBalances = () => {
  if (!overviewBalanceRead) {
    overviewBalanceRead = api('/api/overview')
      .then((overview) => overview.balances)
      .finally(() => {
        overviewBalanceRead = null
      })
  }
  return overviewBalanceRead
}

const load = async (view) => {
  const overviewGeneration = ++overviewLoadGeneration
  const sections = view === 'activity' ? ACTIVITY_SECTIONS : ACTIVITY_SECTIONS.includes(view) ? [view] : []
  const generations = Object.fromEntries(
    sections.map((key) => [key, (activityLoadGenerations[key] = (activityLoadGenerations[key] ?? 0) + 1)]),
  )
  const ownsView = () => state.view === view || (state.view === 'activity' && ACTIVITY_SECTIONS.includes(view))
  if (ownsView()) state.banner = null
  const overviewRead = api('/api/overview?balances=false').then(
    (overview) => {
      if (overviewGeneration !== overviewLoadGeneration) return
      state.overview = overview
      state.overviewError = null
      paintStatus()
    },
    (error) => {
      if (overviewGeneration !== overviewLoadGeneration) return
      state.overview = null
      state.overviewError = error instanceof Error ? error.message : String(error)
      paintStatus()
    },
  )
  let balancesRead = Promise.resolve()
  // Kept until the new read lands: blanking them on every tick reflowed the grid.
  if (view === 'overview') {
    balancesRead = readOverviewBalances().then(
      (balances) => {
        if (overviewGeneration !== overviewLoadGeneration || state.view !== 'overview') return
        state.data.overviewBalances = balances
        delete state.data.overviewBalanceError
        paintOverviewBalances()
      },
      (error) => {
        if (overviewGeneration !== overviewLoadGeneration || state.view !== 'overview') return
        delete state.data.overviewBalances
        state.data.overviewBalanceError = error instanceof Error ? error.message : String(error)
        paintOverviewBalances()
      },
    )
  }
  const viewRead = (async () => {
    if (sections.length) {
      await Promise.all(
        sections.map(async (key) => {
          try {
            const data = await api(ENDPOINTS[key]())
            if (generations[key] !== activityLoadGenerations[key]) return
            state.data[key] = data
            delete state.activityErrors[key]
          } catch (error) {
            if (generations[key] !== activityLoadGenerations[key]) return
            delete state.data[key]
            state.activityErrors[key] = error instanceof Error ? error.message : String(error)
          }
        }),
      )
    } else if (ENDPOINTS[view]) {
      const data = await readView(ENDPOINTS[view]())
      if (overviewGeneration !== overviewLoadGeneration) return
      state.data[view] = data
      if (view === 'wallet') labelWalletAssets(data)
    } else if (view === 'pricing') {
      const [markets, settings, revert] = await Promise.all([
        api('/api/markets'),
        api('/api/settings'),
        // A preview only, and optional: the revert buttons stay away rather than fail the page.
        api('/api/config/revert', { method: 'POST', body: JSON.stringify({ scope: 'all', dryRun: true }) }).catch(
          () => null,
        ),
      ])
      if (overviewGeneration !== overviewLoadGeneration) return
      state.data.markets = markets
      state.data.settings = settings
      state.data.revert = revert
      pickPricing()
    } else if (view === 'health') {
      const [diagnostics, discovery] = await Promise.all(
        // Not `/api/backends` as well: it runs the same probes, and diagnostics already carries each target.
        ['diagnostics', 'discovery'].map((key) => readView(ENDPOINTS[key]())),
      )
      if (overviewGeneration !== overviewLoadGeneration) return
      Object.assign(state.data, { diagnostics, discovery })
    } else return
    if (ownsView()) render()
  })().catch((error) => {
    if (overviewGeneration !== overviewLoadGeneration || !ownsView()) return
    state.banner = error instanceof Error ? error.message : String(error)
    render()
  })
  await Promise.all([overviewRead, viewRead, balancesRead])
}

/** `#page[/tab][?edit=row&swap=id&corridor=c]`: the page, then what is open on it. Never a dialog. */
const hashParts = () => {
  const [path, ...query] = location.hash.slice(1).split('?')
  return { path: path.split('/'), query: new URLSearchParams(query.join('?')) }
}

const viewFromHash = () => {
  const view = hashParts().path[0] || 'overview'
  if (view === 'markets' || view === 'settings') return 'pricing'
  if (view === 'backends' || view === 'diagnostics' || view === 'discovery') return 'health'
  if (ACTIVITY_SECTIONS.includes(view)) return 'activity'
  return Object.hasOwn(BODIES, view) ? view : 'overview'
}

// An old section link such as `#quotes` opens that tab of the activity page.
const tabFromHash = () => {
  const [page, tab] = hashParts().path
  return ACTIVITY_SECTIONS.find((key) => key === page || (page === 'activity' && key === tab))
}

// Both, because the only swap read is `/api/swaps/:corridor/:id`: nothing finds an id across corridors.
const swapFromHash = () => {
  const { query } = hashParts()
  const [id, corridor] = [query.get('swap'), query.get('corridor')]
  return id && corridor ? { id, corridor } : null
}

const hashFor = (view, tab, edit, swap) => {
  const query = new URLSearchParams()
  // Never both: the pane never opens from Swap Settings, and two halves restoring at once race.
  if (view === 'pricing' && edit && !swap) query.set('edit', edit)
  if (swap) {
    query.set('swap', swap.id)
    query.set('corridor', swap.corridor)
  }
  const path = view === 'activity' && tab && tab !== 'swaps' ? `activity/${tab}` : view
  return `#${path}${String(query) && `?${query}`}`
}

const canonicalHash = () => hashFor(viewFromHash(), tabFromHash(), hashParts().query.get('edit'), swapFromHash())

// pushState, not replaceState: an operator who drills into swaps and hits
// back expects to land where they were. replaceState made the browser's back
// button leave the console entirely. `push = false` only corrects a link to something that is gone.
const route = (push = true) => {
  const hash = hashFor(state.view, state.activityTab, pricingSelection?.key, state.detail?.swap)
  if (location.hash !== hash) history[push ? 'pushState' : 'replaceState'](null, '', hash)
}

const go = (view) => {
  const moved = view !== state.view
  if (view === 'wallet' && state.view !== 'wallet') rebalancePanel.loaded = false
  state.view = view
  // A result belongs to the view it happened on; carrying it across would have
  // an operator reading a refund's outcome on the settings page.
  state.result = null
  route()
  if (moved) show(view)
  else load(view)
}

/** The Swap Settings row the hash names, once the rows have loaded. A row this solver no longer has opens nothing. */
const pickPricing = () => {
  if (state.view !== 'pricing' || pricingDraft.busy || !state.data.settings || !state.data.markets) return
  const key = hashParts().query.get('edit')
  if (key === (pricingSelection?.key ?? null)) return
  const corridor = state.data.settings.btcRail === false ? null : BTC_CORRIDORS.find((row) => row.key === key)
  const market = key === null ? null : pricingRows().get(key)
  if (corridor) selectPricing({ kind: 'corridor', ...corridor }, null, false)
  else if (market) selectPricing({ kind: 'market', key }, pricingMarketForms.get(key) ?? draftFrom(market), false)
  else selectPricing(null, null, false)
}

/** Back, Forward or a pasted link moved the swap. Mid-action the pane and its link stay, as for Escape. */
const followSwap = () => {
  const swap = swapFromHash()
  if ((swap?.id ?? null) === detailWanted) return
  if (state.running) return route()
  state.dialog = null
  if (swap) void openDetail(swap)
  else closeDetail(false)
}

/** Navigation animates and a poll never does; nor under a scrim, which the named `main` would paint over. */
const show = (view) => (state.detail || state.dialog ? load(view) : withViewTransition('view', () => load(view)))

const BODIES = {
  pricing: pricingView,
  overview: overviewView,
  pnl: pnlView,
  reconciliation: reconciliationView,
  activity: activityView,
  wallet: walletView,
  health: healthView,
  settings: settingsView,
  markets: marketsView,
  audit: auditView,
}

// From the figures on screen: one fetched at click time could differ.
const inFlightLine = (o) =>
  `${o.exposure.liveCount} in flight (${o.exposure.exposedCount} exposed), ` +
  `${sats(o.exposure.committedSats)} sat committed, ${o.attention?.stuckCount ?? 0} waiting on you.`

// `KNOB 0 → 25` — whether the change is worth interrupting swaps for. `.muted`
// not `.faint`: these are the banner's substance, and --text-faint reads 4.02:1
// on --exposed-bg, under the AA floor. See contrast.test.ts.
const pendingItem = (item) =>
  h('span.mono', { title: item.key }, item.path ?? item.key, h('span.muted', ` ${item.loaded} → ${item.stored}`))

// On EVERY panel: an operator who changed a knob and moved on is by definition
// not looking at Settings. Same reasoning as the status bar's stuck-row count.
const restartBanner = () => {
  const o = state.overview
  const pending = o?.pendingRestart ?? []
  if (pending.length === 0) return null
  return h(
    'div.restart-banner',
    { role: 'status' },
    h(
      'span',
      h('b', `${pending.length} change${pending.length === 1 ? '' : 's'} wait for a restart: `),
      ...pending.flatMap((item, index) => (index === 0 ? [pendingItem(item)] : [', ', pendingItem(item)])),
    ),
    o.restartEnabled
      ? actButton(
          'button.act.armed',
          // As the OVERRIDE gate: the action's warning is static, this is not.
          {
            'data-action': 'restart-solver',
            onclick: () => armDialog('restart-solver', {}, inFlightLine(o), 'This is what a restart interrupts.'),
          },
          'Restart solver',
        )
      : h(
          'span.muted',
          {
            title:
              'Set admin.restartEnabled to true in the config, and only where a supervisor restarts the process. ' +
              'Without one this stops the solver and nothing brings it back.',
          },
          'restart disabled',
        ),
  )
}

const paintStatus = () => {
  if (state.view === 'overview') return render()
  // A pane opened from a link can land before this read, which carries its explorer bases.
  if (state.detail && !state.dialog) return render()
  const root = document.getElementById('root')
  const status = root.querySelector('.status')
  if (status) morph(status, statusBar())
  const slot = root.querySelector('.restart-banner, .restart-slot')
  if (slot) morph(slot, restartBanner() ?? h('div.restart-slot'))
  const assets = root.querySelector('.wallet-assets, .wallet-assets-slot')
  if (assets && state.data.wallet) morph(assets, walletAssets(state.data.wallet))
}

const render = () => {
  const root = document.getElementById('root')
  // Messages share one box, so one arriving never moves the page body to a new position.
  const messages = h('div.messages')
  const main = h('main', h('header.page-head', h('h1', PAGES[state.view] ?? PAGES.overview)), messages)
  if (state.banner) messages.appendChild(h('p.banner', state.banner))
  // An action's result, inline. This used to be window.alert(), which blocks
  // the whole tab and cannot be read alongside the table it just changed —
  // the wrong shape for a console an operator is scanning.
  // Skipped when the result belongs to an open detail modal — that modal
  // renders it itself, in full. Still shown when the modal has since been
  // closed, so an answer is never lost by dismissing the dialog.
  if (state.result && !(state.result.forSwap && state.detail?.swap.id === state.result.forSwap)) {
    messages.appendChild(
      h(
        state.result.warning ? 'p.banner' : 'p.toast',
        state.result.warning ? { role: 'alert' } : {},
        h('b', state.result.name),
        ' → ',
        // Capped: `tick` returns a whole swap row, and an unbounded dump pushes
        // the table an operator is watching off the screen. The full result is
        // on the audit row either way.
        (() => {
          // A string result is already the message — stringifying it wraps a
          // refusal reason in escaped quotes and makes it read like a value
          // rather than a sentence.
          const r = state.result.result
          const text = typeof r === 'string' ? r : JSON.stringify(r)
          return !state.result.warning && text.length > 160 ? `${text.slice(0, 160)}…` : text
        })(),
        ' ',
        h('button.link', { onclick: () => ((state.result = null), render()) }, 'dismiss'),
      ),
    )
  }
  main.appendChild((BODIES[state.view] ?? overviewView)())
  // The restart banner always takes a slot, for the same reason as `messages`.
  const restart = restartBanner() ?? h('div.restart-slot')
  const sidebar = h('aside.sidebar', statusBar(), restart, nav())
  morphChildren(root, h('div', sidebar, h('div.content', main), detailDialog(), confirmDialog()))
  armExpiryTick()
}

/* ---- live updates ------------------------------------------------------- */

/**
 * Keep a deposit countdown honest on a solver where nothing is happening.
 *
 * `fundDepositOption` recomputes the time remaining on every render, and the
 * ONLY automatic render is the `swaps` stream event below. That is a swap-
 * activity signal, not a clock: on an idle deployment — which is exactly the one
 * an operator is topping up — nothing re-renders, so a countdown minted at
 * button-press freezes and an expired invoice keeps advertising itself as live.
 * The banner that is supposed to replace it never arrives.
 *
 * Armed from `render` rather than started once, so it exists only while there is
 * something to count down. Three guards, each removing a way a periodic
 * render does harm:
 *
 *  - only on the view that shows deposit options, and only when one of them
 *    actually carries an expiry — an address never expires and must not put a
 *    timer on the page;
 *  - never while a dialog is open, the same guard the `swaps` listener uses;
 *  - never while a field has focus: an operator pasting a withdrawal address is
 *    the case that must not be disturbed by a countdown.
 *
 * 15 seconds, not one: the display is minute-granular apart from `<1m`, so a
 * faster tick would render sixty times to change nothing.
 */
let expiryTick = null

const countingDown = () =>
  state.view === 'wallet' &&
  !state.dialog &&
  (state.data.fundRead?.result?.options ?? []).some(
    // STILL IN THE FUTURE, not merely present. An option that has already lapsed
    // has nothing left to count: its banner is final, and every later tick
    // renders the identical sentence. Without this the timer never stops — an
    // operator who leaves the wallet page open goes on rendering the page every
    // 15s until they navigate away or close the tab.
    //
    // The banner still arrives, because `armExpiryTick` runs at the END of
    // `render`: the tick that observes the expiry renders it and only then
    // disarms.
    (option) => option.expiresAt !== undefined && option.expiresAt > Math.floor(Date.now() / 1000),
  )

const armExpiryTick = () => {
  if (countingDown()) {
    if (expiryTick === null) {
      expiryTick = setInterval(() => {
        const active = document.activeElement
        const tag = active?.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
        render()
      }, 15_000)
    }
    return
  }
  if (expiryTick !== null) {
    clearInterval(expiryTick)
    expiryTick = null
  }
}

const listen = () => {
  const source = new EventSource('/api/events')
  source.addEventListener('swaps', (event) => {
    // Reload rather than patching in place: the payload says WHICH swaps moved,
    // and re-asking is both simpler and guaranteed consistent with what the
    // other panels show.
    // `markets` joins `settings` here: neither is derived from swap state, so a
    // reload buys nothing — and a render would reset the draft preview of an
    // open market form.
    //
    // `pnl` and `reconciliation` join them for a different reason. They are
    // derived from swap state, but each runs a full window scan of every swap
    // store per request and answers a question about a window rather than right
    // now. Reloading either on every swap event turns the console into a load
    // generator against the endpoints built to avoid that. An operator who wants
    // it fresher re-picks the window, which reloads.
    if (
      state.view !== 'pricing' &&
      state.view !== 'settings' &&
      state.view !== 'markets' &&
      state.view !== 'pnl' &&
      state.view !== 'reconciliation' &&
      !state.dialog
    )
      load(state.view)
    // Re-read the open swap when it moved, or the pane shows a state the table has left.
    const moved = JSON.parse(event.data).changes?.some((change) => change.id === state.detail?.swap.id)
    if (moved && !state.dialog && !state.running) void openDetail(state.detail.swap, true)
  })
  // EventSource reconnects on its own; nothing to do but not treat it as fatal.
  source.addEventListener('error', () => {})
}

// Back/forward and pasted deep links are same-document navigations, so the
// module never re-runs and the view has to be re-read here. Without this,
// `#swaps` in the address bar rendered the overview.
window.addEventListener('hashchange', () => {
  history.replaceState(null, '', canonicalHash())
  const view = viewFromHash()
  const moved = view !== state.view
  if (view === 'activity') state.activityTab = tabFromHash() ?? 'swaps'
  if (moved) {
    // The same resets as `go`: Back into the wallet must not show an old quote as sendable.
    if (view === 'wallet') rebalancePanel.loaded = false
    state.result = null
    state.view = view
  }
  followSwap()
  if (moved) return show(view)
  pickPricing()
  render()
})

// A menu closes on any click outside it.
document.addEventListener('click', (e) => {
  for (const menu of document.querySelectorAll('details.menu[open]')) if (!menu.contains(e.target)) menu.open = false
})

// Escape backs out one layer: an open menu, then the confirm box, then the swap pane under it.
// Not mid-action: a failure has to land in the dialog that caused it.
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || state.running) return
  const menu = document.querySelector('details.menu[open]')
  if (menu) {
    menu.open = false
    menu.querySelector('summary')?.focus()
  } else if (state.dialog) closeConfirm()
  else if (state.detail) closeDetail()
})

window.addEventListener('beforeunload', (event) => {
  if (pricingDraft.size === 0) return
  event.preventDefault()
  event.returnValue = ''
})

history.replaceState(null, '', canonicalHash())
state.view = viewFromHash()
state.activityTab = tabFromHash()
render()
load(state.view)
if (swapFromHash()) void openDetail(swapFromHash())
listen()
