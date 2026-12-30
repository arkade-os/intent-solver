/**
 * The fund-source seam, the two built-ins, and the friction in front of the one
 * direction that cannot be undone.
 *
 * Three things are being pinned and they are not the same thing:
 *
 *  1. THE SEAM IS GENERAL. A source registered from outside this repo, with its
 *     own unit, its own balance split and its own capability set, flows through
 *     every action unchanged. A seam justified only by its single implementation
 *     is not a seam, so a non-Lightning source is exercised end to end here.
 *  2. CAPABILITY, NOT REQUIREMENT. What a source cannot do is expressed by
 *     OMITTING the method, so the console can tell "cannot" from "is broken" —
 *     and a source that omits `withdraw` cannot be made to withdraw through the
 *     action, however the request is shaped.
 *  3. THE WITHDRAWAL GATE. `fund-withdraw` is the only action in the console
 *     whose destination is not fixed by a swap, so it is the only one where a
 *     wrong value is a permanent loss rather than the wrong swap being unwound.
 *
 * The Lightning rail needed no new port method for any of this — a rail is a
 * pair, so `newReceiveAddress`/`settleReceiveAddress`/`fund` and the two
 * `getBalance()`s already said everything — which is why the rail's own tests
 * here are about its CHECKS rather than about plumbing.
 */

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Address } from '@scure/btc-signer'
import { ArkAddress } from '@arkade-os/sdk'
import { AdminStore } from '@arkade-os/solver-app/admin/db.js'
import { buildAdminApp } from '@arkade-os/solver-app/admin/server.js'
import { ACTIONS } from '@arkade-os/solver-app/admin/routes/actions.js'
import { ONCHAIN_NETWORKS } from '@arkade-os/solver-rails/onchain/htlc.js'
import { createReservationLedger } from '@arkade-os/solver-arkade/arkade/reservations.js'
import {
  capabilitiesOf,
  fundSources,
  registerFundSource,
  requireFundSource,
  summarise,
  type FundDeposit,
  type FundSource,
} from '@arkade-os/solver-app/ops/fundSources.js'
import { railFundSource } from '@arkade-os/solver-app/ops/railFunds.js'
import { arkadeFundSource } from '@arkade-os/solver-app/ops/arkadeFunds.js'
import { balanceCheckpointScope } from '@arkade-os/solver-app/ops/balanceCheckpoints.js'

/** Deterministic, and REAL: a hand-written string would exercise the decode, not the path. */
const addressOn = (network: 'regtest' | 'bitcoin', fill: number): string =>
  Address(ONCHAIN_NETWORKS[network]).encode({ type: 'wpkh', hash: new Uint8Array(20).fill(fill) })

const REGTEST_ADDRESS = addressOn('regtest', 0x11)
const OTHER_REGTEST_ADDRESS = addressOn('regtest', 0x22)
const MAINNET_ADDRESS = addressOn('bitcoin', 0x11)

/** Real, not a placeholder: a withdrawal prices its change output against this address's script. */
const ARKADE_ADDRESS = new ArkAddress(new Uint8Array(32).fill(9), new Uint8Array(32).fill(8), 'tark').encode()

/**
 * The option a test is about, by KIND rather than by index.
 *
 * Position is a real decision — the option needing no follow-up chore goes first
 * — and it is pinned on its own below. Everywhere else, indexing would couple a
 * test about the boarding address to how many other options happen to exist, and
 * the failure would arrive as a wrong assertion rather than as a missing option.
 */
const optionFor = async (source: FundSource, kind: RegExp): Promise<FundDeposit> => {
  const options = await source.depositOptions!()
  const found = options.find((o) => kind.test(o.addressKind))
  if (!found) throw new Error(`no ${kind} option — got [${options.map((o) => o.addressKind).join(', ')}]`)
  return found
}

const onchainBackend = (over: Record<string, unknown> = {}) => ({
  getBalance: vi.fn().mockResolvedValue({ confirmedSats: 1_000_000, unconfirmedSats: 25_000 }),
  estimateFeeRate: vi.fn().mockResolvedValue(7),
  newReceiveAddress: vi.fn().mockResolvedValue(REGTEST_ADDRESS),
  fund: vi.fn().mockResolvedValue({ txid: 'aa'.repeat(32), vout: 1 }),
  ...over,
})

const lnBackend = (over: Record<string, unknown> = {}) => ({
  getBalance: vi.fn().mockResolvedValue({ availableSats: 400_000, incomingSats: 900_000 }),
  ...over,
})

const arkadeWallet = (over: Record<string, unknown> = {}) => ({
  getBalance: vi.fn().mockResolvedValue({
    available: 300_000,
    boarding: { confirmed: 50_000, unconfirmed: 10_000, total: 60_000 },
    recoverable: 7_000,
    total: 367_000,
  }),
  getBoardingAddress: vi.fn().mockResolvedValue(REGTEST_ADDRESS),
  getAddress: vi.fn().mockResolvedValue(ARKADE_ADDRESS),
  ...over,
})

const adminStore = () => ({
  recordAction: vi.fn().mockResolvedValue(undefined),
  listActions: vi.fn().mockResolvedValue([]),
  getOverrides: vi.fn().mockResolvedValue({}),
  createOperatorWithdrawal: vi.fn(async (_input: unknown) => undefined),
  getOperatorWithdrawal: vi.fn(),
  pendingWithdrawalInputs: vi.fn(async () => new Set<string>()),
  transitionOperatorWithdrawal: vi.fn(
    async (_id: string, _from: string, _to: string, _data?: { feeSats?: number; reference?: string }) => undefined,
  ),
})

type Fake = Parameters<typeof arkadeFundSource>[0]

const fakeServices = (over: Record<string, unknown> = {}) =>
  ({
    adminStore: adminStore(),
    config: { network: 'regtest', arkade: { operatorUrl: 'https://ark.test' } },
    ln: lnBackend(),
    onchain: onchainBackend(),
    arkade: { wallet: arkadeWallet(), reservations: createReservationLedger() },
    ...over,
  }) as never as Fake

const post = (name: string, body: unknown, services: unknown) =>
  buildAdminApp({ services: services as never, startedAt: 1_000_000, mode: 'relay' }).fetch(
    new Request(`http://admin/api/actions/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )

const resultOf = async (response: Response): Promise<unknown> =>
  ((await response.json()) as { result?: unknown }).result

/**
 * A source this repo has never heard of, registered the way a consumer's would
 * be — and deliberately UNLIKE both built-ins in every dimension the seam is
 * supposed to abstract over.
 *
 * The unit is a token symbol rather than sats; the balance splits into one
 * figure rather than five; the amount is a 256-bit quantity that a JS number
 * cannot hold; it can withdraw but has no deposit address and no settle step.
 * If any of that required a change to the interface, the interface would be the
 * wrong shape — which is precisely the claim the tests below check.
 *
 * Registered at module scope on purpose: `registerFundSource` is module-level
 * state exactly like `registerLightningRail`, so this exercises the real
 * registration path rather than a hand-assembled list. Vitest isolates modules
 * per file, so it does not leak.
 */
const TOKEN_WITHDRAWALS: { address: string; amount: string }[] = []
const HUGE = '123456789012345678901234567890'

registerFundSource(() => ({
  id: 'token-vault',
  label: 'token vault',
  unit: 'USDX',
  readBalance: async () => ({ unit: 'USDX', figures: [{ label: 'held', amount: HUGE }] }),
  withdraw: async ({ address, amount }) => {
    TOKEN_WITHDRAWALS.push({ address, amount })
    return { reference: '0xdeadbeef', address, amount }
  },
}))

/**
 * A source that CAN take deposits and has none to offer right now — the case the
 * empty list exists to express, and the only one that separates "this source has
 * no inbound route" from "its node is unreachable this second".
 *
 * A second registration rather than a flag on `token-vault`: that one is the
 * source with no deposit capability at all, and the whole point here is the
 * difference between the two. Collapsing them into one fixture would leave the
 * distinction untested by construction.
 */
registerFundSource(() => ({
  id: 'drained-vault',
  label: 'drained vault',
  unit: 'USDX',
  readBalance: async () => ({ unit: 'USDX', figures: [{ label: 'held', amount: '0' }] }),
  depositOptions: async () => [],
}))

describe('the seam is general, not Lightning-shaped', () => {
  it('lists a consumer source beside the built-ins', async () => {
    const summaries = fundSources(fakeServices()).map(summarise)

    expect(summaries.map((s) => s.id)).toEqual(['rail', 'arkade', 'token-vault', 'drained-vault'])
  })

  it('lets each source declare its own unit and its own balance split', async () => {
    const services = fakeServices()
    const byId = Object.fromEntries(fundSources(services).map((s) => [s.id, s]))

    const rail = await byId['rail']!.readBalance()
    const arkade = await byId['arkade']!.readBalance()
    const token = await byId['token-vault']!.readBalance()

    // Three sources, three different splits and two different units. A seam with
    // fixed fields could carry at most one of these.
    expect(rail.figures.map((f) => f.label)).toContain('channel out')
    expect(arkade.figures.map((f) => f.label)).toContain('boarding confirmed')
    expect(rail.figures.map((f) => f.label)).not.toEqual(arkade.figures.map((f) => f.label))
    expect(token.unit).toBe('USDX')
  })

  it('carries an amount a JS number cannot hold, unchanged, end to end', async () => {
    // The reason amounts are strings: `evm_amount` is TEXT in the EVM corridor's
    // own store because ERC20 quantities are 256-bit. A numeric field here would
    // have worked for every BTC source and silently truncated the first token
    // one — which is the definition of the wrong seam.
    const response = await post(
      'fund-withdraw',
      { source: 'token-vault', address: '0xabc', amount: HUGE, confirm: '0xabc' },
      fakeServices(),
    )

    expect(response.status).toBe(200)
    expect(TOKEN_WITHDRAWALS.at(-1)).toEqual({ address: '0xabc', amount: HUGE })
  })

  it('reads a balance through the action for a source this repo does not implement', async () => {
    const body = await resultOf(await post('fund-balance', { source: 'token-vault' }, fakeServices()))

    expect(body).toMatchObject({ unit: 'USDX', figures: [{ label: 'held', amount: HUGE }] })
  })

  // The duplicate-id refusal lives in `fundSourceRegistry.test.ts`: the registry
  // is append-only module state, exactly like `registerLightningRail`'s, so
  // registering a clashing id here would poison every test after it.
})

describe('capability, not requirement', () => {
  const services = fakeServices()

  it('reads what a source can do off its METHODS', () => {
    expect(capabilitiesOf(railFundSource(services)!)).toEqual({ deposit: true, settle: false, withdraw: true })
    expect(capabilitiesOf(arkadeFundSource(services))).toEqual({ deposit: true, settle: false, withdraw: true })
  })

  it('turns the rail’s settle step on only where the backend has one', () => {
    const withStep = fakeServices({ onchain: onchainBackend({ settleReceiveAddress: vi.fn() }) })

    expect(capabilitiesOf(railFundSource(services)!).settle).toBe(false)
    expect(capabilitiesOf(railFundSource(withStep)!).settle).toBe(true)
  })

  it('has no rail source at all on a deployment with no BTC rail', () => {
    // The same treatment the four BTC corridors get: absent, not present and
    // failing. A panel reporting the rail as unreadable would report a fault
    // that is actually a configuration.
    const railless = fakeServices({ ln: null, onchain: null })

    expect(railFundSource(railless)).toBeNull()
    expect(fundSources(railless).map((s) => s.id)).not.toContain('rail')
  })

  it('refuses a withdrawal from a source that cannot withdraw, by name', async () => {
    const response = await post(
      'fund-withdraw',
      { source: 'drained-vault', address: REGTEST_ADDRESS, amount: '1000', confirm: REGTEST_ADDRESS },
      fakeServices(),
    )

    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({
      message: expect.stringContaining('drained vault source cannot withdraw'),
    })
  })

  it('refuses a settle on a source with no settle step, rather than an empty list', async () => {
    // "settled 0 deposits" and "this source has no settle step" look identical
    // through `[]`, and only one of them means the operator should keep waiting.
    const response = await post('fund-settle-deposits', { source: 'rail' }, fakeServices())

    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ message: expect.stringContaining('cannot settle deposits') })
  })

  it('refuses an EMPTY option list distinctly from a source that cannot take deposits at all', async () => {
    // The same trap as the settle refusal above, one seam over. `{ options: [] }`
    // would reach the console as a 200 and render as blank space, so an operator
    // would press the button, watch nothing appear, and have no reason to think
    // anything is wrong — the worst of the three answers, because it is the only
    // one that looks like it worked.
    const drained = await post('fund-deposit-address', { source: 'drained-vault' }, fakeServices())
    expect(drained.status).toBe(500)
    expect(await drained.json()).toMatchObject({
      message: expect.stringContaining('no deposit route available right now'),
    })

    // And the OTHER refusal still reads differently: this source never had an
    // inbound route, which is a deployment fact rather than a transient one.
    const never = await post('fund-deposit-address', { source: 'token-vault' }, fakeServices())
    expect(never.status).toBe(500)
    expect(await never.json()).toMatchObject({ message: expect.stringContaining('no inbound route of its own') })
  })

  it('hands back every option a source offers, not the first', async () => {
    // The regression this whole change is about. Asserting the COUNT is what
    // fails if the action ever goes back to answering with one.
    const body = (await resultOf(await post('fund-deposit-address', { source: 'arkade' }, fakeServices()))) as {
      options: { addressKind: string; settleRequired: boolean }[]
    }

    expect(body.options).toHaveLength(2)
    // Chore-free first: an operator taking the top option gets spendable float.
    expect(body.options[0]!.settleRequired).toBe(false)
    expect(body.options[1]!.settleRequired).toBe(true)
  })

  it('names what IS available when the source is unknown', async () => {
    // The id an operator typed is usually right for a deployment they are
    // thinking of; the useful answer is which deployment this one is.
    const response = await post('fund-balance', { source: 'lightning' }, fakeServices())

    expect(await response.json()).toMatchObject({ message: expect.stringContaining('it has rail, arkade') })
  })

  it('advertises each source’s capabilities so the console draws only the buttons that work', async () => {
    const body = (await resultOf(await post('fund-sources', {}, fakeServices()))) as {
      sources: { id: string; can: Record<string, boolean> }[]
    }

    expect(body.sources.find((s) => s.id === 'arkade')?.can).toEqual({
      deposit: true,
      settle: false,
      withdraw: true,
    })
  })
})

describe('the lightning rail source', () => {
  it('reports channel and onchain figures apart, never summed', async () => {
    const balance = await railFundSource(fakeServices())!.readBalance()
    const labelled = Object.fromEntries(balance.figures.map((f) => [f.label, f.amount]))

    // Outbound and inbound answer different questions, and so do confirmed and
    // unconfirmed. One number would hide a rail that is dead for one direction
    // and healthy for the other.
    expect(labelled).toMatchObject({
      'channel out': '400000',
      'channel in': '900000',
      'onchain confirmed': '1000000',
      'onchain unconfirmed': '25000',
    })
  })

  it('still reports the side that answered when the other is down', async () => {
    const services = fakeServices({
      ln: lnBackend({ getBalance: vi.fn().mockRejectedValue(new Error('node unreachable')) }),
    })
    const figures = (await railFundSource(services)!.readBalance()).figures
    const byLabel = Object.fromEntries(figures.map((f) => [f.label, f]))

    // "L1 holds a million, the node is unreachable" is a decision an operator
    // can act on; one error for the whole read is only a shrug.
    expect(byLabel['channel out']!.amount).toBeNull()
    expect(byLabel['channel out']!.note).toBe('node unreachable')
    expect(byLabel['onchain confirmed']!.amount).toBe('1000000')
  })

  it('drops the float reading after a withdrawal, which leaves no row to count', async () => {
    const invalidate = vi.fn()
    const services = fakeServices({ onchainFloat: { read: () => ({ sats: 1_000_000, ageMs: 0 }), invalidate } })
    await railFundSource(services)!.withdraw!({ address: REGTEST_ADDRESS, amount: '1000' })
    expect(invalidate).toHaveBeenCalledTimes(1)
  })

  it('withdraws unchanged on a deployment running no onchain corridor', async () => {
    const services = fakeServices()
    await expect(
      railFundSource(services)!.withdraw!({ address: REGTEST_ADDRESS, amount: '1000' }),
    ).resolves.toMatchObject({ amount: '1000' })
  })

  it('warns about a shared pool only when the backend says so', async () => {
    // Three cases because ABSENT and explicit FALSE are different facts that
    // must produce the same silence: the flag is optional on the port, so
    // absence means "not stated", and warning on anything short of an explicit
    // `true` would put this on every LND deployment — which really does keep two
    // pools, and whose adapter never sets the flag.
    const balanceWith = (sharedWithLightning?: boolean) =>
      railFundSource(
        fakeServices({
          onchain: onchainBackend({
            getBalance: vi.fn().mockResolvedValue({ confirmedSats: 1, unconfirmedSats: 0, sharedWithLightning }),
          }),
        }),
      )!.readBalance()

    expect((await balanceWith(undefined)).figures.map((f) => f.label)).not.toContain('pools')
    expect((await balanceWith(false)).figures.map((f) => f.label)).not.toContain('pools')
    expect((await balanceWith(true)).figures.find((f) => f.label === 'pools')?.note).toMatch(/ONE pool/)
  })

  it('refuses a deposit address that does not belong to this deployment’s network', async () => {
    // The backend pointed at the wrong chain. Handing this over would be an
    // irreversible send to a wallet this solver is not running — and unlike a
    // withdrawal, the operator has no reason to doubt an address the console
    // itself gave them.
    const services = fakeServices({
      onchain: onchainBackend({ newReceiveAddress: vi.fn().mockResolvedValue(MAINNET_ADDRESS) }),
    })

    await expect(railFundSource(services)!.depositOptions!()).rejects.toThrow(/not a regtest address/i)
  })

  it('says arrivals need settling exactly when the backend has a settle step', async () => {
    const plain = await optionFor(railFundSource(fakeServices())!, /^bitcoin/)
    const deposits = await optionFor(
      railFundSource(fakeServices({ onchain: onchainBackend({ settleReceiveAddress: vi.fn() }) }))!,
      /^bitcoin/,
    )

    // Without this the operator is left watching a balance that will never move
    // on its own.
    expect(plain.settleRequired).toBe(false)
    expect(deposits.settleRequired).toBe(true)
  })

  it('says out loud that a deposit does not become channel liquidity', async () => {
    // Neither port has a channel primitive. A deposit that silently only funded
    // the onchain half would be read as the other thing, on the screen where the
    // corridor's capacity is being judged.
    const deposit = await optionFor(railFundSource(fakeServices())!, /^bitcoin/)

    expect(deposit.note).toMatch(/does not open a channel/i)
  })

  /**
   * `createInvoice` is an OPTIONAL port capability, so both halves are pinned:
   * the rail that has one offers it, and the rail that does not still has
   * somewhere to send. A backend without it must not lose its onchain option to
   * a `TypeError`, which is what an unguarded call would produce.
   */
  it('offers an invoice first where the backend can mint one, and onchain regardless', async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 3600
    const createInvoice = vi.fn().mockResolvedValue({ invoice: 'lnbcrt1solverfloat', expiresAt })
    const withInvoice = railFundSource(fakeServices({ ln: lnBackend({ createInvoice }) }))!

    expect((await withInvoice.depositOptions!()).map((o) => o.addressKind)).toEqual([
      'lightning invoice',
      'bitcoin regtest',
    ])
    // Amountless, because the console asks for no amount before showing an
    // option: minting for a guessed one hands over an invoice the operator
    // cannot pay what they meant to.
    expect(createInvoice).toHaveBeenCalledWith({ memo: expect.any(String) })
    const invoice = (await withInvoice.depositOptions!())[0]!
    expect(invoice).toMatchObject({ address: 'lnbcrt1solverfloat', settleRequired: false, expiresAt })
    expect(invoice.amountSats).toBeUndefined()

    // The fake `lnBackend` has no `createInvoice` — the shape of a backend that
    // cannot mint one — and the onchain option survives it.
    expect((await railFundSource(fakeServices())!.depositOptions!()).map((o) => o.addressKind)).toEqual([
      'bitcoin regtest',
    ])
  })

  /**
   * The other half of the same promise, and the one an unguarded `await` breaks:
   * a backend that HAS `createInvoice` and fails the call. A node that is down,
   * restarting, or holding a macaroon without `invoices:write` — that last one
   * answers `newReceiveAddress` perfectly well while refusing to mint, so the
   * onchain option is genuinely available and would have been thrown away.
   *
   * This is the state an operator is in precisely when they are trying to fund a
   * node that is already unwell, which is when a way in matters most. Before the
   * guard, `depositOptions()` rejected outright and the console showed neither
   * option.
   */
  it('keeps the onchain option when the backend HAS createInvoice and the call fails', async () => {
    const createInvoice = vi.fn().mockRejectedValue(new Error('14 UNAVAILABLE: connection refused'))
    const source = railFundSource(fakeServices({ ln: lnBackend({ createInvoice }) }))!

    const options = await source.depositOptions!()

    expect(options.map((o) => o.addressKind)).toEqual(['bitcoin regtest'])
    // The reason travels with it. An option that just disappears reads as "this
    // rail cannot do Lightning deposits" — a different, permanent-sounding claim
    // than "it could not right now".
    expect(options[0]!.note).toContain('Lightning deposit unavailable')
    expect(options[0]!.note).toContain('14 UNAVAILABLE')

    // The note it already carried is still there, not replaced — asserted
    // against the note the UNFAILING path actually produces rather than against
    // a phrase copied out of it. Prose gets rewritten; a test that hardcodes a
    // sentence fails on the edit instead of on the behaviour, and one that
    // reads the real base note keeps checking the thing it is named for.
    const base = (await railFundSource(fakeServices())!.depositOptions!())[0]!.note!
    expect(options[0]!.note!.startsWith(base)).toBe(true)
  })

  it('says nothing about Lightning when the backend simply cannot mint', async () => {
    // The contrast that makes the note above meaningful: absent capability is a
    // deployment fact, not a fault, and annotating it would report a problem
    // that does not exist on every deployment without the capability.
    const options = await railFundSource(fakeServices())!.depositOptions!()

    expect(options[0]!.note).not.toContain('Lightning deposit unavailable')
  })

  it('runs the backend’s own claim step and reports each outcome', async () => {
    const settleReceiveAddress = vi.fn().mockResolvedValue([
      { settled: true, txid: 'bb'.repeat(32), vout: 0, reference: 'transfer-1' },
      { settled: false, txid: 'cc'.repeat(32), vout: 2, reason: 'not confirmed yet' },
    ])
    const source = railFundSource(fakeServices({ onchain: onchainBackend({ settleReceiveAddress }) }))!

    const settlements = await source.settleDeposits!()

    // One failure must not hide the deposits either side of it.
    expect(settlements).toEqual([
      { settled: true, reference: `${'bb'.repeat(32)}:0 (transfer-1)` },
      { settled: false, reference: `${'cc'.repeat(32)}:2`, reason: 'not confirmed yet' },
    ])
  })
})

describe('the arkade float source', () => {
  it('splits the balance the way a FUNDING decision needs it', async () => {
    const figures = (await arkadeFundSource(fakeServices()).readBalance()).figures
    const labelled = Object.fromEntries(figures.map((f) => [f.label, f.amount]))

    // `available` is the only figure that answers "can this fund a swap", and
    // each of the others is a way it can be low while the wallet looks full.
    expect(labelled).toMatchObject({ available: '300000', 'boarding confirmed': '50000', recoverable: '7000' })
  })

  it('names recoverable float as the trap it is', async () => {
    // It reads as balance and funds nothing until recovery runs, and a float in
    // that state fails every corridor with a reason that names the corridor
    // rather than the float.
    const figures = (await arkadeFundSource(fakeServices()).readBalance()).figures

    expect(figures.find((f) => f.label === 'recoverable')?.note).toMatch(/funds nothing until/i)
  })

  it('hands out the boarding address and points at the action that settles it', async () => {
    const deposit = await optionFor(arkadeFundSource(fakeServices()), /boarding/)

    expect(deposit.address).toBe(REGTEST_ADDRESS)
    // `settleRequired` true with NO settle method is not a contradiction — the
    // two are different facts, and the note is what closes the gap.
    expect(deposit.settleRequired).toBe(true)
    expect(deposit.note).toMatch(/float-lifecycle/)
    expect(arkadeFundSource(fakeServices()).settleDeposits).toBeUndefined()
  })

  it('refuses a boarding address for another chain', async () => {
    const services = fakeServices({
      arkade: { wallet: arkadeWallet({ getBoardingAddress: vi.fn().mockResolvedValue(MAINNET_ADDRESS) }) },
    })

    await expect(arkadeFundSource(services).depositOptions!()).rejects.toThrow(/not a regtest address/i)
  })

  /**
   * The same guard on the OTHER address, which this source used to skip.
   *
   * The reasoning for skipping it was that an Arkade address is derived from the
   * connected server and so has no wrong-chain form. The SDK's own network table
   * refutes that: `hrp` is `ark` on bitcoin and `tark` on every test network, so
   * a wallet pointed at a mainnet server hands back a well-formed `ark1…` that
   * this file would have labelled `arkade regtest` — an irreversible send to a
   * wallet this solver is not running, against an address the operator never
   * typed.
   */
  it('refuses an Arkade address for another Arkade network', async () => {
    const services = fakeServices({
      arkade: { wallet: arkadeWallet({ getAddress: vi.fn().mockResolvedValue('ark1mainnetfloat') }) },
    })

    await expect(arkadeFundSource(services).depositOptions!()).rejects.toThrow(/not a regtest Arkade address/i)
  })

  it('shows NOTHING at all when the wallet is on the wrong network, not one good option', async () => {
    // The realistic misconfiguration moves both addresses together — one server,
    // one network, both derived from it. What matters to an operator is that the
    // answer is all-or-nothing: `depositOptions` awaits both, so either refusal
    // takes the whole answer down rather than leaving a valid-looking option
    // beside a refused one.
    const services = fakeServices({
      arkade: {
        wallet: arkadeWallet({
          getAddress: vi.fn().mockResolvedValue('ark1mainnetfloat'),
          getBoardingAddress: vi.fn().mockResolvedValue(MAINNET_ADDRESS),
        }),
      },
    })

    await expect(arkadeFundSource(services).depositOptions!()).rejects.toThrow()
  })

  /**
   * The plural half, and the reason this feature exists.
   *
   * Offering only the boarding address told an operator already holding VTXOs to
   * go out to L1 and wait for a settlement — a chore with a cheaper alternative
   * the console simply did not mention.
   */
  it('offers the Arkade address BESIDE the boarding one, and puts the chore-free one first', async () => {
    const options = await arkadeFundSource(fakeServices()).depositOptions!()

    // Order is the recommendation. An operator who takes the top option should
    // get spendable float rather than a second thing to run.
    expect(options.map((o) => o.settleRequired)).toEqual([false, true])
    expect(options[0]).toMatchObject({ address: ARKADE_ADDRESS, addressKind: 'arkade regtest' })
    expect(options[0]!.note).toMatch(/on arrival/i)
    expect(options[1]!.address).toBe(REGTEST_ADDRESS)
  })
})

describe('withdrawing from the rail — the checks that run before the backend is touched', () => {
  const withdraw = (services: Fake, params: { address: string; amount: string }) =>
    railFundSource(services)!.withdraw!(params)

  it('pays the address once every check passes', async () => {
    const onchain = onchainBackend()
    const result = await withdraw(fakeServices({ onchain }), { address: REGTEST_ADDRESS, amount: '50000' })

    expect(onchain.fund).toHaveBeenCalledWith(expect.objectContaining({ address: REGTEST_ADDRESS, amountSats: 50_000 }))
    // The vout the wallet actually used, never 0 by assumption: a wallet-funded
    // spend may put its change first.
    expect(result).toMatchObject({ reference: 'aa'.repeat(32), amount: '50000', detail: { vout: 1 } })
  })

  it('refuses an address for another chain WITHOUT touching the backend', async () => {
    // The one mistake retyping the address cannot catch: the operator confirms
    // the same wrong string a second time. So it is caught here, before `fund`.
    const onchain = onchainBackend()

    await expect(withdraw(fakeServices({ onchain }), { address: MAINNET_ADDRESS, amount: '50000' })).rejects.toThrow(
      /not a valid regtest address/i,
    )
    expect(onchain.fund).not.toHaveBeenCalled()
  })

  it('refuses more than the CONFIRMED balance, and names both numbers', async () => {
    // Unconfirmed sats can still be replaced, so spending them chains the
    // withdrawal behind whatever might be.
    const onchain = onchainBackend()

    await expect(withdraw(fakeServices({ onchain }), { address: REGTEST_ADDRESS, amount: '1000001' })).rejects.toThrow(
      /requested: 1000001, confirmed: 1000000/,
    )
    expect(onchain.fund).not.toHaveBeenCalled()
  })

  it('refuses anything that is not exactly a whole positive sat count', async () => {
    const onchain = onchainBackend()
    // `1e3` and ` 12 ` both coerce to a number happily, which is why the parse
    // is round-tripped rather than merely coerced — and a 256-bit token quantity
    // that wandered in must not be silently truncated to a sat count.
    for (const amount of ['0', '-1', '0.5', 'abc', '1e3', '  ', '9007199254740993', HUGE]) {
      await expect(withdraw(fakeServices({ onchain }), { address: REGTEST_ADDRESS, amount }), amount).rejects.toThrow(
        /whole positive number of sats/i,
      )
    }
    expect(onchain.fund).not.toHaveBeenCalled()
  })

  it('uses a DIFFERENT idempotency key per attempt', async () => {
    // Deliberate. Nothing persists or re-drives this call, so a key derived from
    // address-and-amount would make a second, intended withdrawal of the same
    // amount to the same address return the FIRST txid and move nothing — a
    // silent no-op wearing a success. Two presses can also land in the same
    // millisecond, so a clock-derived key would be stable for exactly the case
    // it must not be.
    const onchain = onchainBackend()
    const services = fakeServices({ onchain })
    await withdraw(services, { address: REGTEST_ADDRESS, amount: '1000' })
    await withdraw(services, { address: REGTEST_ADDRESS, amount: '1000' })

    const keys = onchain.fund.mock.calls.map((call) => (call[0] as { idempotencyKey: string }).idempotencyKey)
    expect(keys[0]).not.toBe(keys[1])
  })

  // The withdraw wallet is the onchain-send funding wallet; a funded send already claimed part of it.
  const owing = (sats: number) => ({ onchainStore: { owedPayoutSats: vi.fn().mockResolvedValue(sats) } })

  it('refuses sats already owed to a funded onchain send, even when confirmed covers it', async () => {
    const onchain = onchainBackend()
    await expect(
      withdraw(fakeServices({ onchain, ...owing(700_000) }), { address: REGTEST_ADDRESS, amount: '500000' }),
    ).rejects.toThrow(/owed: 700000/)
    expect(onchain.fund).not.toHaveBeenCalled()
  })

  it('pays what is left once the owed payouts are set aside', async () => {
    const onchain = onchainBackend()
    const result = await withdraw(fakeServices({ onchain, ...owing(700_000) }), {
      address: REGTEST_ADDRESS,
      amount: '300000',
    })
    expect(onchain.fund).toHaveBeenCalledWith(expect.objectContaining({ amountSats: 300_000 }))
    expect(result).toMatchObject({ amount: '300000' })
  })
})

describe('withdrawing from the arkade float — both rails out, routed by the destination', () => {
  // REAL addresses: the withdraw path decodes the destination to pick its
  // route, so a placeholder would exercise the refusal, never the spend.
  const TESTNET_ARKADE_ADDRESS = new ArkAddress(new Uint8Array(32).fill(2), new Uint8Array(32).fill(3), 'tark').encode()

  const coin = (fill: number, value: number, over: Record<string, unknown> = {}) => ({
    txid: fill.toString(16).padStart(2, '0').repeat(32),
    vout: 0,
    value,
    createdAt: new Date('2026-09-01T00:00:00Z'),
    ...over,
  })

  const withdrawingWallet = (coins: unknown[], over: Record<string, unknown> = {}) =>
    arkadeWallet({
      getSpendableVtxos: vi.fn().mockResolvedValue(coins),
      arkProvider: {
        getInfo: vi.fn().mockResolvedValue({ dust: 330n, vtxoMaxAmount: -1n, fees: { intentFee: {} } }),
      },
      send: vi.fn().mockResolvedValue('ee'.repeat(32)),
      settle: vi.fn().mockResolvedValue('ff'.repeat(32)),
      ...over,
    }) as ReturnType<typeof arkadeWallet> & { send: ReturnType<typeof vi.fn>; settle: ReturnType<typeof vi.fn> }

  const servicesWith = (wallet: unknown, reservations = createReservationLedger()) =>
    fakeServices({ arkade: { wallet, reservations } })

  const withdraw = (services: Fake, params: { address: string; amount: string }) =>
    arkadeFundSource(services).withdraw!(params)

  const assetId = 'ab'.repeat(34)
  const assetRequest = {
    source: 'arkade',
    address: TESTNET_ARKADE_ADDRESS,
    confirm: TESTNET_ARKADE_ADDRESS,
    assetId,
    assetAmount: '9007199254740993',
  }
  const assetCoin = (id: number, amount: bigint, value = 330, other = false) =>
    coin(id, value, { assets: [{ assetId, amount }, ...(other ? [{ assetId: 'cd'.repeat(34), amount: 1n }] : [])] })
  const assetServices = (coins: unknown[], over: Record<string, unknown> = {}, maximum = -1n) => {
    const wallet = withdrawingWallet(coins, {
      arkProvider: {
        getInfo: vi.fn().mockResolvedValue({
          dust: 330n,
          vtxoMinAmount: 400n,
          vtxoMaxAmount: maximum,
          signerPubkey: '02'.repeat(33),
        }),
      },
      ...over,
    })
    const services = servicesWith(wallet)
    services.arkade.dustSats = 330n
    services.arkade.vtxoMinSats = 400n
    return { services, wallet, reservations: services.arkade.reservations }
  }

  it('points operators to Reconciliation when unresolved withdrawals hold the coins', async () => {
    const held = [assetCoin(1, BigInt(assetRequest.assetAmount), 400), coin(2, 2000)]
    const { services, wallet } = assetServices(held)
    vi.mocked(services.adminStore.pendingWithdrawalInputs).mockResolvedValue(new Set(held.map((c) => `${c.txid}:0`)))
    const btc = { source: 'arkade', address: assetRequest.address, confirm: assetRequest.address, amount: '1000' }
    for (const body of [assetRequest, btc]) {
      const response = await post('fund-withdraw', body, services)
      expect(await response.json()).toMatchObject({
        error: 'action_failed',
        message: expect.stringMatching(/unresolved withdrawal.*Reconciliation/),
      })
    }
    expect(wallet.send).not.toHaveBeenCalled()
  })

  it.each([
    ['part of the asset', [assetCoin(1, 60n, 400), assetCoin(2, 40n, 400), coin(3, 2000)], 0],
    ['the BTC for change', [assetCoin(1, 100n, 330), coin(2, 2000)], 1],
  ])('points to Reconciliation when an unresolved withdrawal holds %s', async (_, coins, held) => {
    const { services, wallet } = assetServices(coins)
    vi.mocked(services.adminStore.pendingWithdrawalInputs).mockResolvedValue(new Set([`${coins[held]!.txid}:0`]))
    const response = await post('fund-withdraw', { ...assetRequest, assetAmount: held ? '50' : '100' }, services)
    expect(await response.json()).toMatchObject({ message: expect.stringMatching(/unresolved withdrawal/) })
    expect(wallet.send).not.toHaveBeenCalled()
  })

  it('skips an uncertain withdrawal input until its journal is resolved', async () => {
    const first = assetCoin(1, BigInt(assetRequest.assetAmount), 400)
    const second = assetCoin(2, BigInt(assetRequest.assetAmount), 400)
    const { services, wallet } = assetServices([first, second])
    const pending = new Set([`${first.txid}:0`])
    vi.mocked(services.adminStore.pendingWithdrawalInputs).mockResolvedValue(pending)
    expect((await post('fund-withdraw', assetRequest, services)).status).toBe(200)
    expect(wallet.send.mock.calls[0]![0].selectedVtxos).toEqual([second])
    pending.clear()
    expect((await post('fund-withdraw', assetRequest, services)).status).toBe(200)
    expect(wallet.send.mock.calls[1]![0].selectedVtxos).toEqual([first])
  })

  it('sends exact asset units, pins the carrier and change inputs and journals only the carrier as BTC', async () => {
    const pinned = assetCoin(1, 10n ** 17n)
    const held = assetCoin(2, BigInt(assetRequest.assetAmount), 400, true)
    const extra = coin(3, 500)
    const { services, wallet, reservations } = assetServices([pinned, held, extra, coin(4, 1000)])
    const release = reservations.reserve([pinned])
    wallet.send.mockImplementationOnce(async ({ selectedVtxos }) => {
      expect([...reservations.reserved()]).toEqual([pinned, ...selectedVtxos].map((c) => `${c.txid}:0`))
      return 'ee'.repeat(32)
    })
    const response = await post('fund-withdraw', assetRequest, services)
    expect(await resultOf(response)).toMatchObject({
      amount: assetRequest.assetAmount,
      assetId,
      reference: 'ee'.repeat(32),
      detail: { route: 'arkade', carrierSats: '400', feeSats: '0' },
    })
    expect(wallet.send).toHaveBeenCalledWith({
      recipients: [{ address: assetRequest.address, amount: 400, assets: [{ assetId, amount: 9007199254740993n }] }],
      selectedVtxos: [held, extra],
    })
    expect(services.adminStore.createOperatorWithdrawal).toHaveBeenCalledWith(
      expect.objectContaining({ amountSats: 400, asset: { assetId, amount: assetRequest.assetAmount } }),
    )
    expect(services.adminStore.transitionOperatorWithdrawal).toHaveBeenCalledWith(
      expect.any(String),
      'preparing',
      'sending',
      { feeSats: 0, assetInput: `${held.txid}:0`, additionalInputs: [`${extra.txid}:0`] },
    )
    expect(services.adminStore.transitionOperatorWithdrawal).toHaveBeenLastCalledWith(
      expect.any(String),
      'sending',
      'sent',
      { reference: 'ee'.repeat(32) },
    )
    expect([...reservations.reserved()]).toEqual([`${pinned.txid}:0`])
    release()
  })

  it('lets only one of two concurrent withdrawals send from the same wallet snapshot', async () => {
    const coins = [assetCoin(1, 10n, 400)]
    let release!: () => void
    const ready = new Promise<void>((resolve) => (release = resolve))
    let reads = 0
    const { services, wallet, reservations } = assetServices(coins, {
      getSpendableVtxos: async () => {
        if (++reads === 2) release()
        await ready
        return coins
      },
    })
    const journal = adminStore()
    const request = () =>
      post('fund-withdraw', { ...assetRequest, assetAmount: '10' }, { ...services, adminStore: journal })
    const responses = await Promise.all([request(), request()])
    expect(responses.map((r) => r.status).sort()).toEqual([200, 500])
    expect(journal.transitionOperatorWithdrawal.mock.calls.map((call) => call[2]).sort()).toEqual([
      'failed',
      'sending',
      'sent',
    ])
    expect(wallet.send).toHaveBeenCalledOnce()
    expect(reservations.reserved().size).toBe(0)
  })

  it('finds smaller inputs when the largest asset coins would exceed the change limit', async () => {
    const coins = [assetCoin(1, 9n, 1000), assetCoin(2, 8n, 1000), assetCoin(3, 2n, 400)]
    const { services, wallet, reservations } = assetServices(coins, {}, 1000n)
    const response = await post('fund-withdraw', { ...assetRequest, assetAmount: '10' }, services)
    expect(response.status).toBe(200)
    const selected = wallet.send.mock.calls[0]![0].selectedVtxos as typeof coins
    expect(selected).toHaveLength(2)
    expect(selected).toContain(coins[2])
    expect(selected.reduce((sum, coin) => sum + coin.value, 0) - 400).toBe(1000)
    expect(reservations.reserved().size).toBe(0)
  })

  it('can drop the first candidate when no other asset coin fits beside it', async () => {
    const coins = [assetCoin(1, 9n, 1000), assetCoin(2, 8n, 600), assetCoin(3, 7n, 600)]
    const { services, wallet } = assetServices(coins, {}, 1000n)
    const response = await post('fund-withdraw', { ...assetRequest, assetAmount: '15' }, services)
    expect(response.status).toBe(200)
    expect(wallet.send.mock.calls[0]![0].selectedVtxos).toEqual(coins.slice(1))
  })

  it.each([
    ['single asset input', [assetCoin(1, 3n, 300), assetCoin(2, 7n, 900), assetCoin(3, 2n, 300)], [1]],
    ['asset subset', [assetCoin(1, 3n, 300), assetCoin(2, 2n, 450), assetCoin(3, 2n, 450)], [1, 2]],
    ['plain top-ups', [assetCoin(1, 3n, 300), coin(2, 450), coin(3, 300), coin(4, 300)], [0, 2, 3]],
  ] as const)('checks %s before rejecting oversized change', async (_, coins, expected) => {
    const { services, wallet, reservations } = assetServices([...coins], {}, 600n)
    const response = await post('fund-withdraw', { ...assetRequest, assetAmount: '3' }, services)
    expect(response.status).toBe(200)
    expect(wallet.send).toHaveBeenCalledOnce()
    expect(wallet.send.mock.calls[0]![0].selectedVtxos).toEqual(expected.map((i) => coins[i]))
    expect(reservations.reserved().size).toBe(0)
  })

  it('refuses oversized change when the only smaller alternative is pinned', async () => {
    const pinned = assetCoin(3, 2n, 400)
    const { services, wallet, reservations } = assetServices(
      [assetCoin(1, 9n, 1000), assetCoin(2, 8n, 1000), pinned],
      {},
      1000n,
    )
    const release = reservations.reserve([pinned])
    const response = await post('fund-withdraw', { ...assetRequest, assetAmount: '10' }, services)
    expect(await response.json()).toMatchObject({ message: expect.stringContaining('output limit') })
    expect(wallet.send).not.toHaveBeenCalled()
    expect([...reservations.reserved()]).toEqual([`${pinned.txid}:0`])
    release()
  })

  it('closes a failed sending readback before the payment can start', async () => {
    const { services, wallet } = assetServices([assetCoin(1, 10n, 400)])
    const store = await AdminStore.open(':memory:')
    try {
      const read = store.getOperatorWithdrawal.bind(store)
      const fault = vi.spyOn(store, 'getOperatorWithdrawal').mockImplementation(async (id) => {
        const row = await read(id)
        if (row?.state === 'sending') {
          fault.mockRestore()
          throw new Error('sending readback failed')
        }
        return row
      })
      const request = () =>
        post('fund-withdraw', { ...assetRequest, assetAmount: '10' }, { ...services, adminStore: store })
      const response = await request()
      expect(response.status).toBe(500)
      expect(await response.json()).toMatchObject({ message: 'sending readback failed' })
      expect(wallet.send).not.toHaveBeenCalled()
      const scope = balanceCheckpointScope(services)
      expect(await store.listOperatorWithdrawals(scope, 0)).toEqual([expect.objectContaining({ state: 'failed' })])
      expect(await store.pendingWithdrawalInputs(scope)).toEqual(new Set())
      expect((await request()).status).toBe(200)
      expect(wallet.send).toHaveBeenCalledOnce()
    } finally {
      await store.close()
    }
  })

  it('retries only the completion write after a settled asset payment', async () => {
    const { services, wallet } = assetServices([assetCoin(1, 10n, 400)])
    const journal = adminStore()
    journal.transitionOperatorWithdrawal.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('locked'))
    journal.getOperatorWithdrawal.mockResolvedValue({ state: 'sending' })
    const response = await post(
      'fund-withdraw',
      { ...assetRequest, assetAmount: '10' },
      { ...services, adminStore: journal },
    )
    expect(response.status).toBe(200)
    expect(await resultOf(response)).not.toHaveProperty('journalWarning')
    expect(wallet.send).toHaveBeenCalledOnce()
    expect(journal.transitionOperatorWithdrawal.mock.calls[2]).toEqual(
      journal.transitionOperatorWithdrawal.mock.calls[1],
    )
  })

  it('accepts a failed readback only if the journal already has the settled transaction', async () => {
    const { services, wallet } = assetServices([assetCoin(1, 10n, 400)])
    const journal = adminStore()
    journal.transitionOperatorWithdrawal.mockResolvedValueOnce(undefined).mockRejectedValue(new Error('readback'))
    journal.getOperatorWithdrawal.mockResolvedValue({ state: 'sent', reference: 'ee'.repeat(32) })
    const response = await post(
      'fund-withdraw',
      { ...assetRequest, assetAmount: '10' },
      { ...services, adminStore: journal },
    )
    expect(response.status).toBe(200)
    expect(await resultOf(response)).not.toHaveProperty('journalWarning')
    expect(wallet.send).toHaveBeenCalledOnce()
    expect(journal.getOperatorWithdrawal).toHaveBeenCalledOnce()
    expect(journal.transitionOperatorWithdrawal).toHaveBeenCalledTimes(2)
  })

  it('returns payment success with a reconciliation warning if the asset journal stays unavailable', async () => {
    const { services, wallet } = assetServices([assetCoin(1, 10n, 400)])
    const journal = adminStore()
    journal.transitionOperatorWithdrawal.mockResolvedValueOnce(undefined).mockRejectedValue(new Error('locked'))
    journal.getOperatorWithdrawal.mockRejectedValue(new Error('unavailable'))
    const response = await post(
      'fund-withdraw',
      { ...assetRequest, assetAmount: '10' },
      { ...services, adminStore: journal },
    )
    const id = journal.transitionOperatorWithdrawal.mock.calls[0]![0]
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: true,
      result: {
        reference: 'ee'.repeat(32),
        assetId,
        journalWarning: { withdrawalId: id, message: expect.stringMatching(/do not (retry|resend)/i) },
      },
    })
    expect(wallet.send).toHaveBeenCalledOnce()
    expect(journal.recordAction).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'ok', detail: expect.stringContaining(id) }),
    )
    const { detail, target } = journal.recordAction.mock.calls[0]![0]
    expect(target).toBe(assetRequest.address)
    expect(detail.length).toBeLessThanOrEqual(500)
    expect(JSON.parse(detail)).toMatchObject({
      reference: 'ee'.repeat(32),
      journalWarning: { withdrawalId: id },
      assetId,
      amount: '10',
      detail: { carrierSats: '400', feeSats: '0' },
    })
  })

  it('allows an exact asset sweep without demanding a second carrier', async () => {
    const { services, wallet } = assetServices([assetCoin(1, 4n, 400), assetCoin(2, 1n, 400)])
    expect((await post('fund-withdraw', { ...assetRequest, assetAmount: '4' }, services)).status).toBe(200)
    expect(wallet.send.mock.calls[0]![0].selectedVtxos).toHaveLength(1)
  })

  it('can make change from another coin of the same asset when there are no plain sats', async () => {
    const coins = [assetCoin(1, 80n, 400), assetCoin(2, 20n, 400)]
    const { services, wallet } = assetServices(coins)
    expect((await post('fund-withdraw', { ...assetRequest, assetAmount: '61' }, services)).status).toBe(200)
    expect(wallet.send.mock.calls[0]![0].selectedVtxos).toEqual(coins)
  })

  it('refuses ambiguous amounts, bad identifiers, other sources, wrong destinations and stale carriers before sending', async () => {
    const { services, wallet } = assetServices([assetCoin(1, 100n, 1200), coin(2, 5000)])
    const wrongSigner = new ArkAddress(new Uint8Array(32).fill(4), new Uint8Array(32).fill(3), 'tark').encode()
    const wrongNetwork = new ArkAddress(new Uint8Array(32).fill(2), new Uint8Array(32).fill(3), 'ark').encode()
    for (const change of [
      { amount: '1000' },
      { assetId: null },
      { assetId: 'DePix' },
      { assetId: assetId.toUpperCase() },
      { assetId: undefined },
      { assetAmount: undefined },
      { assetAmount: 5 },
      { assetAmount: '1.2' },
      { assetAmount: '1e1' },
      { assetAmount: '0' },
      { assetAmount: '-5' },
      { source: 'rail', amount: '1000' },
      { carrierSats: 330 },
      { confirm: 'other' },
      ...[REGTEST_ADDRESS, wrongSigner, wrongNetwork, 'bad'].map((address) => ({ address, confirm: address })),
    ]) {
      const response = await post('fund-withdraw', { ...assetRequest, assetAmount: '5', ...change }, services)
      expect(response.ok, JSON.stringify(change)).toBe(false)
    }
    expect(wallet.send).not.toHaveBeenCalled()
    expect(wallet.settle).not.toHaveBeenCalled()
    expect(services.onchain!.fund).not.toHaveBeenCalled()
    expect(services.adminStore.transitionOperatorWithdrawal).not.toHaveBeenCalledWith(
      expect.anything(),
      'preparing',
      'sending',
      expect.anything(),
    )
  })

  it('distinguishes malformed carrier quotes from changed quotes before opening the journal', async () => {
    const { services, wallet } = assetServices([assetCoin(1, 10n, 400)])
    const request = (carrierSats: unknown) =>
      post('fund-withdraw', { ...assetRequest, assetAmount: '10', carrierSats }, services)
    for (const value of ['400', null, false, 0, -1, 400.5, Number.MAX_SAFE_INTEGER + 1]) {
      const response = await request(value)
      expect(await response.json()).toMatchObject({
        message: expect.stringMatching(/carrierSats.*positive.*integer/),
      })
    }
    const stale = await request(330)
    expect(await stale.json()).toMatchObject({ message: expect.stringContaining('BTC sent with this asset changed') })
    expect(services.adminStore.createOperatorWithdrawal).not.toHaveBeenCalled()
    expect(wallet.send).not.toHaveBeenCalled()
    expect((await request(400)).status).toBe(200)
    expect(wallet.send).toHaveBeenCalledTimes(1)
  })

  it('rechecks the live carrier minimum even without an explicit carrier quote', async () => {
    const { services, wallet } = assetServices([assetCoin(1, 10n, 400)])
    services.arkade.vtxoMinSats = 330n
    const response = await post('fund-withdraw', { ...assetRequest, assetAmount: '10' }, services)
    expect(await response.json()).toMatchObject({ message: expect.stringMatching(/output minimum changed. Restart/) })
    expect(wallet.send).not.toHaveBeenCalled()
    expect(services.adminStore.transitionOperatorWithdrawal).toHaveBeenLastCalledWith(
      expect.anything(),
      'preparing',
      'failed',
    )
  })

  it('refuses unavailable units, unsafe change and excessive inputs without entering sending', async () => {
    for (const coins of [
      [assetCoin(1, 1n, 400), coin(2, 4000)],
      [assetCoin(1, 100n, 400)],
      [assetCoin(1, 51n, 401)],
      Array.from({ length: 51 }, (_, i) => assetCoin(i, 1n, 400)),
    ]) {
      const { services, wallet, reservations } = assetServices(coins)
      const response = await post('fund-withdraw', { ...assetRequest, assetAmount: '51' }, services)
      expect(response.status).toBe(500)
      expect(wallet.send).not.toHaveBeenCalled()
      expect(reservations.reserved().size).toBe(0)
      expect(services.adminStore.transitionOperatorWithdrawal).toHaveBeenLastCalledWith(
        expect.anything(),
        'preparing',
        'failed',
      )
    }
  })

  it('marks a lost asset send response uncertain and releases the inputs', async () => {
    const { services, reservations } = assetServices([assetCoin(1, 100n, 1000)], {
      send: vi.fn().mockRejectedValue(new Error('response lost')),
    })
    const response = await post('fund-withdraw', { ...assetRequest, assetAmount: '51' }, services)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'withdrawal_uncertain' })
    expect(services.adminStore.transitionOperatorWithdrawal).toHaveBeenLastCalledWith(
      expect.any(String),
      'sending',
      'uncertain',
    )
    expect(reservations.reserved().size).toBe(0)
  })

  it('pays an Arkade address offchain, exactly the typed amount', async () => {
    const wallet = withdrawingWallet([coin(0x01, 100_000)])

    const result = await withdraw(servicesWith(wallet), { address: TESTNET_ARKADE_ADDRESS, amount: '50000' })

    expect(wallet.send).toHaveBeenCalledWith({
      recipients: [{ address: TESTNET_ARKADE_ADDRESS, amount: 50_000 }],
      selectedVtxos: [expect.objectContaining({ value: 100_000 })],
    })
    expect(wallet.settle).not.toHaveBeenCalled()
    expect(result).toMatchObject({ reference: 'ee'.repeat(32), amount: '50000', detail: { route: 'arkade' } })
  })

  it('pays a bitcoin address by collaborative exit, with the fee out of the change', async () => {
    // Flat CEL fees make the arithmetic exact: 100 for the exit output, 7 per input.
    const intentFee = { onchainOutput: '100.0', offchainInput: '7.0' }
    const wallet = withdrawingWallet([coin(0x01, 100_000)], {
      arkProvider: { getInfo: vi.fn().mockResolvedValue({ dust: 330n, vtxoMaxAmount: -1n, fees: { intentFee } }) },
    })

    const result = await withdraw(servicesWith(wallet), { address: REGTEST_ADDRESS, amount: '50000' })

    // Params, not the whole call: the exit goes through the SDK's ramp now, which
    // passes its (absent) settlement-event callback explicitly.
    expect(wallet.settle.mock.calls[0]![0]).toEqual({
      inputs: [expect.objectContaining({ value: 100_000 })],
      outputs: [
        { address: REGTEST_ADDRESS, amount: 50_000n },
        { address: ARKADE_ADDRESS, amount: 49_893n },
      ],
    })
    expect(wallet.send).not.toHaveBeenCalled()
    expect(result).toMatchObject({ reference: 'ff'.repeat(32), detail: { route: 'onchain', feeSats: '107' } })
  })

  it('pays for the change output too, so the settlement is not underfunded', async () => {
    // 100 exit + 7 input + 50 change = 157, so the float keeps 49_843 rather than 49_893.
    const intentFee = { onchainOutput: '100.0', offchainInput: '7.0', offchainOutput: '50.0' }
    const wallet = withdrawingWallet([coin(0x01, 100_000)], {
      arkProvider: { getInfo: vi.fn().mockResolvedValue({ dust: 330n, vtxoMaxAmount: -1n, fees: { intentFee } }) },
    })

    const result = await withdraw(servicesWith(wallet), { address: REGTEST_ADDRESS, amount: '50000' })

    const outputs: { address: string; amount: bigint }[] = wallet.settle.mock.calls[0]![0].outputs
    expect(outputs).toEqual([
      { address: REGTEST_ADDRESS, amount: 50_000n },
      { address: ARKADE_ADDRESS, amount: 49_843n },
    ])
    expect(outputs.reduce((sum, o) => sum + o.amount, 157n)).toBe(100_000n)
    expect(result).toMatchObject({ detail: { route: 'onchain', feeSats: '157' } })
  })

  it('settles the change the selection budgeted, on a percentage exit fee too', async () => {
    // The exit is charged on the DESTINATION output — 1% of the 50_000 the
    // recipient is handed, not of the 50_500 the float gives up — so the change
    // is the 49_500 the selection above budgeted for. Until ts-sdk#956 the SDK
    // deducted its fee from its own grossed-up figure instead: measured against
    // the released 0.4.74 this settles 49_495 of change and 49_999 to the
    // recipient, so the exit kept five sats and short-paid the destination one.
    const intentFee = { onchainOutput: 'amount * 0.01' }
    const wallet = withdrawingWallet([coin(0x01, 100_000)], {
      arkProvider: { getInfo: vi.fn().mockResolvedValue({ dust: 330n, vtxoMaxAmount: -1n, fees: { intentFee } }) },
    })

    await withdraw(servicesWith(wallet), { address: REGTEST_ADDRESS, amount: '50000' })

    expect(wallet.settle.mock.calls[0]![0].outputs).toEqual([
      { address: REGTEST_ADDRESS, amount: 50_000n },
      { address: ARKADE_ADDRESS, amount: 49_500n },
    ])
  })

  it('refuses a change fee that never settles, rather than underfunding the exit', async () => {
    // Charging the whole output oscillates change → 0 → change, never reaching a fixpoint.
    const intentFee = { onchainOutput: '100.0', offchainOutput: 'amount' }
    const wallet = withdrawingWallet([coin(0x01, 100_000)], {
      arkProvider: { getInfo: vi.fn().mockResolvedValue({ dust: 330n, vtxoMaxAmount: -1n, fees: { intentFee } }) },
    })

    await expect(withdraw(servicesWith(wallet), { address: REGTEST_ADDRESS, amount: '50000' })).rejects.toThrow(
      /change fee/i,
    )
    expect(wallet.settle).not.toHaveBeenCalled()
  })

  it('spends only enough unpinned coins, leaving the rest available to swaps', async () => {
    const coins = [coin(0x01, 60_000), coin(0x02, 60_000)]
    const wallet = withdrawingWallet(coins)

    await withdraw(servicesWith(wallet), { address: TESTNET_ARKADE_ADDRESS, amount: '50000' })
    await withdraw(servicesWith(wallet), { address: REGTEST_ADDRESS, amount: '50000' })

    expect(wallet.send).toHaveBeenCalledWith(expect.objectContaining({ selectedVtxos: [coins[0]] }))
    expect(wallet.settle.mock.calls[0]![0]).toEqual({
      inputs: [coins[0]],
      outputs: [
        { address: REGTEST_ADDRESS, amount: 50_000n },
        { address: ARKADE_ADDRESS, amount: 10_000n },
      ],
    })
  })

  it('withdraws the full requested amount without putting the entire float into the proof', async () => {
    const large = coin(0x01, 7_279_149)
    const coins = [...Array.from({ length: 80 }, (_, i) => coin(i + 2, 50_000)), large]
    const wallet = withdrawingWallet(coins, {
      settle: vi.fn(async ({ inputs }: { inputs: unknown[] }) => {
        if (inputs.length > 50) throw new Error('TX_TOO_LARGE (46): proof weight is too high: 43917')
        return 'ff'.repeat(32)
      }),
    })

    const result = await withdraw(servicesWith(wallet), { address: REGTEST_ADDRESS, amount: '3000000' })

    expect(wallet.settle).toHaveBeenCalledTimes(1)
    expect(wallet.settle.mock.calls[0]![0]).toEqual({
      inputs: [large],
      outputs: [
        { address: REGTEST_ADDRESS, amount: 3_000_000n },
        { address: ARKADE_ADDRESS, amount: 4_279_149n },
      ],
    })
    expect(result.amount).toBe('3000000')
  })

  it('adds an input when the first one cannot cover the quoted fee', async () => {
    const coins = [coin(0x01, 50_100), coin(0x02, 1_000), coin(0x03, 500)]
    const wallet = withdrawingWallet(coins, {
      arkProvider: {
        getInfo: vi
          .fn()
          .mockResolvedValue({ dust: 330n, vtxoMaxAmount: -1n, fees: { intentFee: { onchainOutput: '200.0' } } }),
      },
    })

    await withdraw(servicesWith(wallet), { address: REGTEST_ADDRESS, amount: '50000' })

    expect(wallet.settle.mock.calls[0]![0]).toEqual({
      inputs: coins.slice(0, 2),
      outputs: [
        { address: REGTEST_ADDRESS, amount: 50_000n },
        { address: ARKADE_ADDRESS, amount: 900n },
      ],
    })
  })

  it('adds an input to avoid dust change and keeps unused coins unreserved during settlement', async () => {
    const coins = [coin(0x01, 50_200), coin(0x02, 1_000), coin(0x03, 500)]
    const reservations = createReservationLedger()
    const wallet = withdrawingWallet(coins, {
      settle: vi.fn(async () => {
        expect([...reservations.reserved()]).toEqual(coins.slice(0, 2).map((c) => `${c.txid}:0`))
        return 'ff'.repeat(32)
      }),
    })

    await withdraw(servicesWith(wallet, reservations), { address: REGTEST_ADDRESS, amount: '50000' })

    expect(wallet.settle.mock.calls[0]![0].inputs).toEqual(coins.slice(0, 2))
    expect(reservations.reserved().size).toBe(0)
  })

  it('refreshes unselected coins after a competing swap spends during the quote', async () => {
    const first = coin(0x01, 50_100)
    const competing = coin(0x02, 1_000)
    const remaining = coin(0x03, 500)
    let spendable = [first, competing, remaining]
    let startQuote!: () => void
    const quoting = new Promise<void>((resolve) => {
      startQuote = resolve
    })
    let finishQuote!: (address: string) => void
    const quotedAddress = new Promise<string>((resolve) => {
      finishQuote = resolve
    })
    const reservations = createReservationLedger()
    const wallet = withdrawingWallet(spendable, {
      getSpendableVtxos: vi.fn(async () => spendable),
      getAddress: vi
        .fn()
        .mockImplementationOnce(() => {
          startQuote()
          return quotedAddress
        })
        .mockResolvedValue(ARKADE_ADDRESS),
      arkProvider: {
        getInfo: vi
          .fn()
          .mockResolvedValue({ dust: 330n, vtxoMaxAmount: -1n, fees: { intentFee: { onchainOutput: '200.0' } } }),
      },
    })

    const withdrawal = withdraw(servicesWith(wallet, reservations), { address: REGTEST_ADDRESS, amount: '50000' })
    await quoting
    const releaseCompeting = reservations.reserve([competing])
    spendable = [first, remaining]
    releaseCompeting()
    finishQuote(ARKADE_ADDRESS)
    await withdrawal

    expect(wallet.settle).toHaveBeenCalledTimes(1)
    expect(wallet.settle.mock.calls[0]![0].inputs).toEqual([first, remaining])
    expect(reservations.reserved().size).toBe(0)
  })

  it('allows asset-free Arkade change below Bitcoin dust when the operator minimum allows it', async () => {
    const input = coin(0x01, 50_200)
    const wallet = withdrawingWallet([input], {
      arkProvider: {
        getInfo: vi
          .fn()
          .mockResolvedValue({ dust: 330n, vtxoMinAmount: 0n, vtxoMaxAmount: -1n, fees: { intentFee: {} } }),
      },
    })

    await withdraw(servicesWith(wallet), { address: TESTNET_ARKADE_ADDRESS, amount: '50000' })

    expect(wallet.send).toHaveBeenCalledWith({
      recipients: [{ address: TESTNET_ARKADE_ADDRESS, amount: 50_000 }],
      selectedVtxos: [input],
    })
    expect(wallet.settle).not.toHaveBeenCalled()
  })

  it('refuses an input-heavy withdrawal before sending and never sends a partial amount', async () => {
    const reservations = createReservationLedger()
    const wallet = withdrawingWallet(Array.from({ length: 51 }, (_, i) => coin(i + 1, 1_000)))

    await expect(
      withdraw(servicesWith(wallet, reservations), { address: REGTEST_ADDRESS, amount: '51000' }),
    ).rejects.toThrow('needs more than 50 inputs')

    expect(wallet.settle).not.toHaveBeenCalled()
    expect(wallet.send).not.toHaveBeenCalled()
    expect(reservations.reserved().size).toBe(0)
  })

  it('leaves an asset-bearing coin out of both routes, and refuses when nothing else is free', async () => {
    const assetCoin = coin(0x01, 60_000, { assets: [{ assetId: 'aa'.repeat(32), amount: 5n }] })
    const plain = coin(0x02, 60_000)
    const wallet = withdrawingWallet([assetCoin, plain])

    await withdraw(servicesWith(wallet), { address: TESTNET_ARKADE_ADDRESS, amount: '50000' })
    await withdraw(servicesWith(wallet), { address: REGTEST_ADDRESS, amount: '50000' })

    expect(wallet.send).toHaveBeenCalledWith(expect.objectContaining({ selectedVtxos: [plain] }))
    expect(wallet.settle.mock.calls[0]![0].inputs).toEqual([plain])
    await expect(
      withdraw(servicesWith(withdrawingWallet([assetCoin])), { address: TESTNET_ARKADE_ADDRESS, amount: '1000' }),
    ).rejects.toThrow(/asset-free coin/)
  })

  it('never selects a coin a funding has pinned, and releases its own pin afterwards', async () => {
    const reservations = createReservationLedger()
    const pinned = coin(0x01, 100_000)
    reservations.reserve([pinned])
    const free = coin(0x02, 100_000)
    const wallet = withdrawingWallet([pinned, free])

    await withdraw(servicesWith(wallet, reservations), { address: TESTNET_ARKADE_ADDRESS, amount: '50000' })

    expect(wallet.send).toHaveBeenCalledWith(expect.objectContaining({ selectedVtxos: [free] }))
    expect([...reservations.reserved()]).toEqual([`${pinned.txid}:0`])
  })

  it('releases the pin when the spend throws', async () => {
    const reservations = createReservationLedger()
    const wallet = withdrawingWallet([coin(0x01, 100_000)], {
      send: vi.fn().mockRejectedValue(new Error('server unreachable')),
    })

    await expect(
      withdraw(servicesWith(wallet, reservations), { address: TESTNET_ARKADE_ADDRESS, amount: '50000' }),
    ).rejects.toThrow('server unreachable')
    expect(reservations.reserved().size).toBe(0)
  })

  it('releases the pin when the exit throws', async () => {
    const reservations = createReservationLedger()
    const wallet = withdrawingWallet([coin(0x01, 100_000)], {
      settle: vi.fn().mockRejectedValue(new Error('batch rejected')),
    })

    await expect(
      withdraw(servicesWith(wallet, reservations), { address: REGTEST_ADDRESS, amount: '50000' }),
    ).rejects.toThrow('batch rejected')
    expect(reservations.reserved().size).toBe(0)
  })

  it.each([
    // The SDK's rail id, which the refusal quotes: `arkRail().id`.
    { rail: 'ark', spend: 'send', address: TESTNET_ARKADE_ADDRESS },
    { rail: 'onchain', spend: 'settle', address: REGTEST_ADDRESS },
  ])('refuses a $rail spend that settles without a transaction id', async ({ rail, spend, address }) => {
    const reservations = createReservationLedger()
    const wallet = withdrawingWallet([coin(0x01, 100_000)], { [spend]: vi.fn().mockResolvedValue('') })

    await expect(withdraw(servicesWith(wallet, reservations), { address, amount: '50000' })).rejects.toThrow(
      `the ${rail} rail settled without a transaction id`,
    )
    expect(reservations.reserved().size).toBe(0)
  })

  it('refuses when every coin is pinned, and says who holds them', async () => {
    const reservations = createReservationLedger()
    reservations.reserve([coin(0x01, 100_000)])
    const wallet = withdrawingWallet([coin(0x01, 100_000)])

    await expect(
      withdraw(servicesWith(wallet, reservations), { address: TESTNET_ARKADE_ADDRESS, amount: '50000' }),
    ).rejects.toThrow(/pinned by a live swap's funding/)
    expect(wallet.send).not.toHaveBeenCalled()
  })

  it('refuses a bitcoin address for another network without touching the wallet', async () => {
    const wallet = withdrawingWallet([coin(0x01, 100_000)])

    await expect(withdraw(servicesWith(wallet), { address: MAINNET_ADDRESS, amount: '1000' })).rejects.toThrow(
      /bitcoin address for another network, not regtest/,
    )
    expect(wallet.send).not.toHaveBeenCalled()
    expect(wallet.settle).not.toHaveBeenCalled()
  })

  it('refuses an address that is neither Arkade nor bitcoin', async () => {
    const wallet = withdrawingWallet([coin(0x01, 100_000)])

    await expect(withdraw(servicesWith(wallet), { address: 'not-an-address', amount: '1000' })).rejects.toThrow(
      /no rail for: not-an-address/,
    )
    expect(wallet.send).not.toHaveBeenCalled()
  })

  it('refuses more than the unpinned coins net, and names both numbers', async () => {
    const wallet = withdrawingWallet([coin(0x01, 100_000)])

    await expect(withdraw(servicesWith(wallet), { address: REGTEST_ADDRESS, amount: '300001' })).rejects.toThrow(
      /net 100000 sats, 300001 needed/,
    )
    expect(wallet.settle).not.toHaveBeenCalled()
  })

  it('refuses anything that is not exactly a whole positive sat count', async () => {
    const wallet = withdrawingWallet([coin(0x01, 100_000)])
    for (const amount of ['0', '-1', '0.5', 'abc', '1e3', '  ', '9007199254740993', HUGE]) {
      await expect(withdraw(servicesWith(wallet), { address: TESTNET_ARKADE_ADDRESS, amount }), amount).rejects.toThrow(
        /whole positive number of sats/i,
      )
    }
    expect(wallet.send).not.toHaveBeenCalled()
  })

  it('refuses when the change would be below dust', async () => {
    const wallet = withdrawingWallet([coin(0x01, 50_200)])

    await expect(withdraw(servicesWith(wallet), { address: REGTEST_ADDRESS, amount: '50000' })).rejects.toThrow(
      /change 200 sats is below dust threshold 330/,
    )
    expect(wallet.settle).not.toHaveBeenCalled()
  })

  it('drains a coin exactly, with no change output', async () => {
    const wallet = withdrawingWallet([coin(0x01, 50_000)])

    await withdraw(servicesWith(wallet), { address: REGTEST_ADDRESS, amount: '50000' })

    expect(wallet.settle.mock.calls[0]![0]).toEqual({
      inputs: [expect.objectContaining({ value: 50_000 })],
      outputs: [{ address: REGTEST_ADDRESS, amount: 50_000n }],
    })
  })

  it('refuses when the change would exceed the server’s per-output ceiling', async () => {
    const info = { dust: 330n, vtxoMaxAmount: 40_000n, fees: { intentFee: {} } }
    const wallet = withdrawingWallet([coin(0x01, 100_000)], {
      arkProvider: { getInfo: vi.fn().mockResolvedValue(info) },
    })

    await expect(withdraw(servicesWith(wallet), { address: REGTEST_ADDRESS, amount: '50000' })).rejects.toThrow(
      /per-output ceiling/,
    )
    expect(wallet.settle).not.toHaveBeenCalled()
  })

  it('pays out of the arkade float through the action once the typed address matches', async () => {
    const wallet = withdrawingWallet([coin(0x01, 900), coin(0x02, 800)])
    const services = servicesWith(wallet)

    const response = await post(
      'fund-withdraw',
      { source: 'arkade', address: TESTNET_ARKADE_ADDRESS, amount: '1000', confirm: TESTNET_ARKADE_ADDRESS },
      services,
    )

    expect(response.status).toBe(200)
    expect(wallet.send).toHaveBeenCalledTimes(1)
    const journal = (services as unknown as { adminStore: ReturnType<typeof adminStore> }).adminStore
    expect(journal.createOperatorWithdrawal).toHaveBeenCalledWith({
      id: expect.any(String),
      scope: balanceCheckpointScope(services),
      source: 'arkade',
      address: TESTNET_ARKADE_ADDRESS,
      amountSats: 1000,
    })
    const id = (journal.createOperatorWithdrawal.mock.calls[0]![0] as { id: string }).id
    expect(journal.transitionOperatorWithdrawal).toHaveBeenNthCalledWith(1, id, 'preparing', 'sending', {
      feeSats: 0,
      btcInput: `${'01'.repeat(32)}:0`,
      additionalInputs: [`${'02'.repeat(32)}:0`],
    })
    expect(journal.transitionOperatorWithdrawal).toHaveBeenNthCalledWith(2, id, 'sending', 'sent', {
      reference: 'ee'.repeat(32),
    })
    expect(journal.createOperatorWithdrawal.mock.invocationCallOrder[0]).toBeLessThan(
      journal.transitionOperatorWithdrawal.mock.invocationCallOrder[0]!,
    )
    expect(journal.transitionOperatorWithdrawal.mock.invocationCallOrder[0]).toBeLessThan(
      wallet.send.mock.invocationCallOrder[0]!,
    )
  })

  it('records an onchain exit fee before settling', async () => {
    const intentFee = { onchainOutput: '100.0', offchainInput: '7.0' }
    const wallet = withdrawingWallet([coin(0x01, 100_000)], {
      arkProvider: { getInfo: vi.fn().mockResolvedValue({ dust: 330n, vtxoMaxAmount: -1n, fees: { intentFee } }) },
    })
    const services = servicesWith(wallet)
    const journal = (services as unknown as { adminStore: ReturnType<typeof adminStore> }).adminStore

    const response = await post(
      'fund-withdraw',
      { source: 'arkade', address: REGTEST_ADDRESS, amount: '50000', confirm: REGTEST_ADDRESS },
      services,
    )

    expect(response.status).toBe(200)
    expect(journal.transitionOperatorWithdrawal).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      'preparing',
      'sending',
      { feeSats: 107, btcInput: `${'01'.repeat(32)}:0` },
    )
    expect(journal.transitionOperatorWithdrawal.mock.invocationCallOrder[0]).toBeLessThan(
      wallet.settle.mock.invocationCallOrder[0]!,
    )
  })

  it('does not send when the durable withdrawal row cannot be created', async () => {
    const wallet = withdrawingWallet([coin(0x01, 100_000)])
    const services = servicesWith(wallet)
    const journal = (services as unknown as { adminStore: ReturnType<typeof adminStore> }).adminStore
    journal.createOperatorWithdrawal.mockRejectedValue(new Error('journal unavailable'))

    const response = await post(
      'fund-withdraw',
      { source: 'arkade', address: TESTNET_ARKADE_ADDRESS, amount: '1000', confirm: TESTNET_ARKADE_ADDRESS },
      services,
    )

    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ message: 'journal unavailable' })
    expect(wallet.send).not.toHaveBeenCalled()
    expect(journal.transitionOperatorWithdrawal).not.toHaveBeenCalled()
    expect(journal.recordAction).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error' }))
  })

  it('marks a preflight refusal failed without sending', async () => {
    const wallet = withdrawingWallet([])
    const services = servicesWith(wallet)
    const journal = (services as unknown as { adminStore: ReturnType<typeof adminStore> }).adminStore

    const response = await post(
      'fund-withdraw',
      { source: 'arkade', address: TESTNET_ARKADE_ADDRESS, amount: '1000', confirm: TESTNET_ARKADE_ADDRESS },
      services,
    )

    expect(response.status).toBe(500)
    expect(wallet.send).not.toHaveBeenCalled()
    expect(journal.transitionOperatorWithdrawal).toHaveBeenCalledWith(expect.any(String), 'preparing', 'failed')
  })

  it('marks a send error uncertain and preserves its original cause', async () => {
    const wallet = withdrawingWallet([coin(0x01, 100_000)], {
      send: vi.fn().mockRejectedValue(new Error('server unreachable')),
    })
    const services = servicesWith(wallet)
    const journal = (services as unknown as { adminStore: ReturnType<typeof adminStore> }).adminStore

    const response = await post(
      'fund-withdraw',
      { source: 'arkade', address: TESTNET_ARKADE_ADDRESS, amount: '1000', confirm: TESTNET_ARKADE_ADDRESS },
      services,
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      error: 'withdrawal_uncertain',
      withdrawalId: expect.any(String),
      message: expect.stringContaining('Check the wallet and chain before retrying'),
      cause: 'server unreachable',
    })
    expect(journal.transitionOperatorWithdrawal).toHaveBeenNthCalledWith(2, expect.any(String), 'sending', 'uncertain')
    expect(journal.recordAction).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error' }))
  })

  it('keeps the payment successful when the completion journal write fails', async () => {
    const wallet = withdrawingWallet([coin(0x01, 100_000)])
    const services = servicesWith(wallet)
    const journal = (services as unknown as { adminStore: ReturnType<typeof adminStore> }).adminStore
    journal.transitionOperatorWithdrawal.mockImplementation(async (_id, _from, to) => {
      if (to === 'sent') throw new Error('database is locked')
    })

    const response = await post(
      'fund-withdraw',
      { source: 'arkade', address: TESTNET_ARKADE_ADDRESS, amount: '1000', confirm: TESTNET_ARKADE_ADDRESS },
      services,
    )

    expect(response.status).toBe(200)
    expect(wallet.send).toHaveBeenCalledTimes(1)
    expect(journal.recordAction).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'ok' }))
  })

  it('does not send when the journal cannot enter the sending state', async () => {
    const wallet = withdrawingWallet([coin(0x01, 100_000)])
    const services = servicesWith(wallet)
    const journal = (services as unknown as { adminStore: ReturnType<typeof adminStore> }).adminStore
    journal.transitionOperatorWithdrawal.mockRejectedValue(new Error('journal transition unavailable'))

    const response = await post(
      'fund-withdraw',
      { source: 'arkade', address: TESTNET_ARKADE_ADDRESS, amount: '1000', confirm: TESTNET_ARKADE_ADDRESS },
      services,
    )

    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ message: 'journal transition unavailable' })
    expect(wallet.send).not.toHaveBeenCalled()
  })
})

/**
 * The gate, asserted at the API — the way an operator scripting around the
 * console at 3am reaches it, with no browser and no dialog in the way.
 */
describe('the withdrawal confirmation', () => {
  it('is armed, and confirms on the DESTINATION rather than a fixed word', () => {
    const action = ACTIONS['fund-withdraw']
    expect(action?.tier).toBe('armed')
    if (action?.tier !== 'armed') throw new Error('fund-withdraw is not armed')
    // A literal is the same keystrokes every time and becomes muscle memory; a
    // confirmation that differs per request cannot.
    expect(action.confirmKind).toBe('destination-address')
    expect(action.expectedConfirm({ address: REGTEST_ADDRESS })).toBe(REGTEST_ADDRESS)
  })

  it('refuses when the typed address is a DIFFERENT valid address', async () => {
    // The case a length or format check would wave through: both are real
    // regtest addresses, and only one of them is the one being paid.
    const onchain = onchainBackend()
    const response = await post(
      'fund-withdraw',
      { source: 'rail', address: REGTEST_ADDRESS, amount: '1000', confirm: OTHER_REGTEST_ADDRESS },
      fakeServices({ onchain }),
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'confirm_required' })
    expect(onchain.fund).not.toHaveBeenCalled()
  })

  it('refuses with no confirmation at all, and audits nothing', async () => {
    const services = fakeServices({ onchain: onchainBackend() })
    const response = await post('fund-withdraw', { source: 'rail', address: REGTEST_ADDRESS, amount: '1000' }, services)

    expect(response.status).toBe(400)
    // Nothing was attempted, so an audit row would record something that never
    // happened.
    expect(
      (services as unknown as { adminStore: { recordAction: unknown } }).adminStore.recordAction,
    ).not.toHaveBeenCalled()
  })

  it('refuses a request that names no destination, however it is confirmed', async () => {
    // `expectedConfirm` answers null, and the route rejects rather than letting
    // an undefined confirm match an undefined address.
    for (const body of [
      { source: 'rail', amount: '1000' },
      { source: 'rail', amount: '1000', confirm: '' },
      { source: 'rail', address: '   ', confirm: '   ' },
    ]) {
      expect((await post('fund-withdraw', body, fakeServices())).status, JSON.stringify(body)).toBe(400)
    }
  })

  it('pays once the typed address matches', async () => {
    const onchain = onchainBackend()
    const response = await post(
      'fund-withdraw',
      { source: 'rail', address: REGTEST_ADDRESS, amount: '1000', confirm: REGTEST_ADDRESS },
      fakeServices({ onchain }),
    )

    expect(response.status).toBe(200)
    expect(onchain.fund).toHaveBeenCalledTimes(1)
  })

  it('tolerates surrounding whitespace on both sides, so a pasted address still matches', async () => {
    // Trimmed on the SAME path the payment uses, never separately: a confirm
    // that matched a string different from the one being paid would be worse
    // than no confirm at all.
    const onchain = onchainBackend()
    const response = await post(
      'fund-withdraw',
      { source: 'rail', address: ` ${REGTEST_ADDRESS} `, amount: '1000', confirm: REGTEST_ADDRESS },
      fakeServices({ onchain }),
    )

    expect(response.status).toBe(200)
    expect(onchain.fund).toHaveBeenCalledWith(expect.objectContaining({ address: REGTEST_ADDRESS }))
  })

  it('refuses a request that names no source, without a default', async () => {
    // There is no sensible default wallet to pay out of, and guessing one is a
    // withdrawal from somewhere nobody chose.
    const response = await post(
      'fund-withdraw',
      { address: REGTEST_ADDRESS, amount: '1000', confirm: REGTEST_ADDRESS },
      fakeServices(),
    )

    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ message: expect.stringContaining('source is required') })
  })

  it('records the destination on the audit row, on success AND on failure', async () => {
    const ok = fakeServices({ onchain: onchainBackend() })
    await post(
      'fund-withdraw',
      { source: 'rail', address: REGTEST_ADDRESS, amount: '1000', confirm: REGTEST_ADDRESS },
      ok,
    )

    const broken = fakeServices({
      onchain: onchainBackend({ fund: vi.fn().mockRejectedValue(new Error('wallet locked')) }),
    })
    await post(
      'fund-withdraw',
      { source: 'rail', address: REGTEST_ADDRESS, amount: '1000', confirm: REGTEST_ADDRESS },
      broken,
    )

    const record = (s: unknown) =>
      (s as { adminStore: { recordAction: { mock: { calls: [Record<string, unknown>][] } } } }).adminStore.recordAction
    expect(record(ok).mock.calls[0]![0]).toMatchObject({
      action: 'fund-withdraw',
      target: REGTEST_ADDRESS,
      outcome: 'ok',
    })
    // A withdrawal that threw is exactly the one an operator needs a record of.
    expect(record(broken).mock.calls[0]![0]).toMatchObject({ target: REGTEST_ADDRESS, outcome: 'error' })
  })

  it('warns about what is actually dangerous here, not a borrowed hazard', () => {
    const warning = ACTIONS['fund-withdraw']?.warning ?? ''
    expect(warning).toMatch(/irreversible/i)
    // The two facts an operator cannot recover from being wrong about.
    expect(warning).toMatch(/NOT SAFE TO REPEAT/i)
    expect(warning).toMatch(/NOT channel liquidity/i)
    // The send legs' hazard is a different one; claiming it here would train an
    // operator to discount the warning that does apply.
    expect(warning).not.toMatch(/DOUBLE-PAYOUT/i)
  })
})

/** The confirmation proves the operator meant this destination, never that they sent the request. */
describe('a mutating request from another origin', () => {
  const WITHDRAWAL = JSON.stringify({
    source: 'rail',
    address: REGTEST_ADDRESS,
    amount: '1000',
    confirm: REGTEST_ADDRESS,
  })

  const send = (headers: Record<string, string>, services: Fake) =>
    buildAdminApp({ services: services as never, startedAt: 1_000_000, mode: 'relay' }).fetch(
      new Request('http://admin/api/actions/fund-withdraw', { method: 'POST', headers, body: WITHDRAWAL }),
    )

  it('refuses a body that is not declared JSON, without paying', async () => {
    // What a form post sends, on a browser volunteering neither header below.
    const onchain = onchainBackend()
    const response = await send({ 'content-type': 'text/plain' }, fakeServices({ onchain }))

    expect(response.status).toBe(415)
    expect(onchain.fund).not.toHaveBeenCalled()
  })

  it('refuses a cross-site request that does declare JSON, without paying', async () => {
    const onchain = onchainBackend()
    const response = await send(
      { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
      fakeServices({ onchain }),
    )

    expect(response.status).toBe(403)
    expect(onchain.fund).not.toHaveBeenCalled()
  })

  it('refuses a foreign Origin, which is all an older browser sends', async () => {
    const onchain = onchainBackend()
    const response = await send(
      { 'content-type': 'application/json', origin: 'https://another.example' },
      fakeServices({ onchain }),
    )

    expect(response.status).toBe(403)
    expect(onchain.fund).not.toHaveBeenCalled()
  })

  it('still pays for the console’s own request', async () => {
    const onchain = onchainBackend()
    const response = await send(
      { 'content-type': 'application/json', origin: 'http://admin', 'sec-fetch-site': 'same-origin' },
      fakeServices({ onchain }),
    )

    expect(response.status).toBe(200)
    expect(onchain.fund).toHaveBeenCalledTimes(1)
  })
})

describe('the read-only fund actions stay unarmed', () => {
  // So an operator is not trained to click through warnings on the reads and
  // then does the same on the one that empties a wallet.
  it.each(['fund-sources', 'fund-balance', 'fund-deposit-address', 'fund-settle-deposits'])('%s is safe', (name) => {
    expect(ACTIONS[name]?.tier).toBe('safe')
  })
})

describe('requireFundSource', () => {
  const source = (id: string): FundSource => ({
    id,
    label: id,
    unit: 'sats',
    readBalance: async () => ({ unit: 'sats', figures: [] }),
  })

  it('refuses a missing or non-string id by naming what is here', () => {
    for (const id of [undefined, '', 42, null]) {
      expect(() => requireFundSource([source('a')], id)).toThrow(/source is required and must be one of a/)
    }
  })
})

/**
 * The console half. `app.js` is a browser module with no exports and no DOM
 * here, so this reads the source the way `test/admin/armedActions.test.ts` does.
 */
describe('the wallet page’s funding panel', () => {
  const appSource = readFileSync(
    fileURLToPath(new URL('../../packages/solver-app/src/admin/static/app.js', import.meta.url)),
    'utf8',
  )

  const runWithdrawal = async (api: ReturnType<typeof vi.fn>) => {
    const start = appSource.indexOf('const runAction = async')
    const end = appSource.indexOf('\n}', start)
    const source = appSource.slice(start, end + 2)
    const state = {
      running: null,
      detail: null,
      dialog: { name: 'fund-withdraw', error: null as string | null },
      data: { withdrawDrafts: { arkade: { address: REGTEST_ADDRESS, amount: '1000' } }, funds: {} as unknown },
      withdrawing: 'arkade',
      banner: null as string | null,
      result: null as { result: string; warning?: boolean } | null,
      view: 'wallet',
    }
    const render = vi.fn()
    const fail = vi.fn()
    const scrollIntoView = vi.fn()
    const load = vi.fn(() => void (state.banner = null))
    const runAction = new Function(
      'state',
      'api',
      'render',
      'load',
      'openDetail',
      'fail',
      'document',
      `${source}; return runAction`,
    )(state, api, render, load, vi.fn(), fail, { querySelector: () => ({ scrollIntoView }) }) as (
      name: string,
      body: Record<string, string>,
    ) => Promise<void>

    await runAction('fund-withdraw', { source: 'arkade', address: REGTEST_ADDRESS, amount: '1000' })

    return { state, api, render, fail, scrollIntoView, load }
  }

  const runWithdrawalWithError = (error: unknown) => runWithdrawal(vi.fn().mockRejectedValue(error))

  it('disarms and displays both identifiers when payment succeeded but the journal is unconfirmed', async () => {
    const reference = 'ef'.repeat(32)
    const withdrawalId = 'c8962d12-8d85-4da3-b050-c4e9a1dd94fc'
    const { state, api, scrollIntoView } = await runWithdrawal(
      vi.fn().mockResolvedValue({
        result: {
          assetId: 'aa'.repeat(34),
          reference,
          journalWarning: { withdrawalId, message: 'Payment sent. Do not resend. Check the withdrawal journal.' },
        },
      }),
    )
    expect(api).toHaveBeenCalledOnce()
    expect(state.dialog).toBeNull()
    expect(state.withdrawing).toBeNull()
    expect(state.data.withdrawDrafts.arkade).toBeUndefined()
    expect(state.result?.warning).toBe(true)
    expect(scrollIntoView).toHaveBeenCalledOnce()
    expect(state.result?.result).toContain('Do not resend')
    expect(state.result?.result).toContain(reference)
    expect(state.result?.result).toContain(withdrawalId)
  })

  it('closes the armed withdrawal and clears its draft when sending is uncertain', async () => {
    const error = Object.assign(new Error('Withdrawal record-123 may have gone out. Check before retrying.'), {
      body: { error: 'withdrawal_uncertain', withdrawalId: 'record-123' },
      status: 409,
    })
    const { state, api, render, fail, load, scrollIntoView } = await runWithdrawalWithError(error)

    expect(api).toHaveBeenCalledTimes(1)
    expect(state.dialog).toBeNull()
    expect(state.data.withdrawDrafts.arkade).toBeUndefined()
    expect(state.withdrawing).toBeNull()
    expect(state.data.funds).toBeUndefined()
    expect(load).toHaveBeenCalledWith('wallet')
    expect(state.result).toMatchObject({ warning: true, result: expect.stringContaining('Check before retrying') })
    expect(scrollIntoView).toHaveBeenCalledOnce()
    expect(state.running).toBeNull()
    expect(fail).not.toHaveBeenCalled()
    expect(render).toHaveBeenCalled()
  })

  it('disarms a withdrawal when the browser loses its response', async () => {
    const { state, api, scrollIntoView } = await runWithdrawalWithError(new TypeError('Failed to fetch'))

    expect(api).toHaveBeenCalledTimes(1)
    expect(state.dialog).toBeNull()
    expect(state.data.withdrawDrafts.arkade).toBeUndefined()
    expect(state.withdrawing).toBeNull()
    expect(state.result?.result).toContain('Check the wallet and chain before retrying')
    expect(state.result?.result).toContain('Failed to fetch')
    expect(scrollIntoView).toHaveBeenCalledOnce()
    expect(state.running).toBeNull()
  })

  it('disarms a withdrawal when an HTTP error has no parsed body', async () => {
    const error = Object.assign(new Error('502 Bad Gateway'), { body: null, status: 502 })
    const { state } = await runWithdrawalWithError(error)

    expect(state.dialog).toBeNull()
    expect(state.data.withdrawDrafts.arkade).toBeUndefined()
    expect(state.result?.result).toContain('Check the wallet and chain before retrying')
    expect(state.result?.result).toContain('502 Bad Gateway')
  })

  it('keeps a parsed pre-send failure in the confirmation for correction', async () => {
    const error = Object.assign(new Error('no spendable coins'), {
      body: { error: 'action_failed', message: 'no spendable coins' },
      status: 500,
    })
    const { state } = await runWithdrawalWithError(error)

    expect(state.dialog).toMatchObject({ name: 'fund-withdraw', error: 'no spendable coins' })
    expect(state.data.withdrawDrafts.arkade).toEqual({ address: REGTEST_ADDRESS, amount: '1000' })
    expect(state.withdrawing).toBe('arkade')
    expect(state.banner).toBeNull()
  })
  const walletView = (): string => {
    const start = appSource.indexOf('const walletView')
    if (start === -1) throw new Error('walletView is gone')
    return appSource.slice(start, appSource.indexOf('const backendsView', start))
  }

  it('is rendered from the wallet view, not merely defined beside it', () => {
    // Adding the panel and forgetting the call is how a change ships invisible.
    expect(walletView()).toContain('fundsPanel()')
  })

  it('draws each button only where the source declares the capability', () => {
    // A button for something the source cannot do is a click guaranteed to fail
    // — and on this screen "cannot" and "is broken" must not look the same.
    const start = appSource.indexOf('const fundSourcePanel')
    const block = appSource.slice(start, appSource.indexOf('const fundsPanel', start))
    expect(block).toContain('source.can.deposit')
    expect(block).toContain('source.can.settle')
    expect(block).toContain('source.can.withdraw')
  })

  it('asks the dialog for the address, so the prompt matches what the server checks', () => {
    // The server compares `body.address`. A dialog that asked for anything else
    // would be a confirmation nobody can pass — correct on the server, unusable
    // through the console.
    expect(appSource).toMatch(/confirmKind === 'destination-address'\s*\?\s*body\.address/)
  })

  it('puts the source, amount and destination in front of the operator before the confirm box', () => {
    // `armDialog`'s third argument is the line the confirmation shows: source,
    // amount and the full destination.
    const start = appSource.indexOf('const fundWithdraw')
    expect(start).toBeGreaterThan(-1)
    const block = appSource.slice(start, appSource.indexOf('const fundFigureRows', start))
    // Whitespace-tolerant: prettier owns the wrapping, and an assertion on its
    // exact output would fail on a reformat that changed nothing.
    expect(block).toMatch(/armDialog\(\s*'fund-withdraw',\s*\{ source: source\.id, address, amount \},/)
    expect(block).toMatch(/About to send \$\{fundAmount\(amount\)\} \$\{source\.unit\} from \$\{source\.label\}/)
  })

  /** One option's own render, bounded so an assertion cannot pass on its caller. */
  const depositBlock = (): string => {
    const start = appSource.indexOf('const fundDepositOption')
    if (start === -1) throw new Error('fundDepositOption is gone')
    return appSource.slice(start, appSource.indexOf('const fundResult', start))
  }

  /** The list around them, and the two answers that are not a list. */
  const resultBlock = (): string => {
    const start = appSource.indexOf('const fundResult')
    if (start === -1) throw new Error('fundResult is gone')
    return appSource.slice(start, appSource.indexOf('const fundSourcePanel', start))
  }

  it('renders a deposit address untruncated', () => {
    // The shared result banner cuts at 160 characters. A silently shortened
    // address is a send to nowhere, so this answer gets its own slice and a
    // selectable block.
    expect(depositBlock()).toContain("h('pre.faint', option.address)")
    expect(depositBlock()).not.toContain('slice(0, 160)')
    expect(depositBlock()).not.toContain('shortId(')
  })

  it('renders EVERY option rather than the first', () => {
    // The whole feature. A render that reached for `options[0]` would drop the
    // boarding address on Arkade and the onchain one on the rail — and would
    // look correct, because the option it kept is a real one.
    expect(resultBlock()).toContain('options.map(fundDepositOption)')
    expect(resultBlock()).not.toMatch(/options\[0\]/)
  })

  it('says an expired option is dead, rather than showing a stale countdown', () => {
    // An invoice paid late fails at the payer's node with an error that names
    // none of this. The console has to be what says the string is no longer
    // good, and it must say it as a banner — a faint note beside an address is
    // read as a caption, not as "do not pay this".
    expect(depositBlock()).toMatch(/left <= 0[\s\S]{0,80}h\('p\.banner'/)
    // Recomputed per render against the clock, never a value frozen when the
    // option was fetched.
    expect(depositBlock()).toContain('Math.floor(Date.now() / 1000)')
  })

  /**
   * Recomputing per render is necessary and not sufficient, and the difference
   * is a whole deployment: the `swaps` stream event is the only other thing that
   * renders, and it fires on swap ACTIVITY. An idle solver — the one an operator
   * is topping up — never ticks, so the countdown freezes at whatever it read
   * when the button was pressed and the expiry banner never arrives.
   */
  it('re-renders on a timer so the expiry banner arrives on an idle solver', () => {
    const tick = (): string => {
      const start = appSource.indexOf('const armExpiryTick')
      if (start === -1) throw new Error('armExpiryTick is gone')
      return appSource.slice(start, start + 800)
    }

    // Armed from render, so it exists only while something is counting down.
    expect(appSource).toMatch(/armExpiryTick\(\)\s*\n\}/)
    expect(tick()).toContain('setInterval')
    // And DISARMED, or a page left on the wallet view keeps rebuilding itself
    // after the last expiring option is gone.
    expect(tick()).toContain('clearInterval')

    const guard = (): string => {
      const start = appSource.indexOf('const countingDown')
      if (start === -1) throw new Error('countingDown is gone')
      return appSource.slice(start, appSource.indexOf('const armExpiryTick', start))
    }
    // Only where an option actually expires: an address does not, and a timer on
    // a page showing only addresses rebuilds the tree to change nothing.
    expect(guard()).toContain('option.expiresAt !== undefined')
    expect(guard()).toContain('!state.dialog')
    // And only while a deadline is STILL AHEAD. A lapsed option has nothing left
    // to count — its banner is final — so a timer that kept running would
    // rebuild the tree every 15s forever on a page an operator left open.
    expect(guard()).toContain('option.expiresAt > Math.floor(Date.now() / 1000)')

    // Never under a focused field. `render` restores the caret for `.search`
    // alone, so a rebuild beneath any other input eats what is being typed — and
    // an operator pasting a withdrawal address is on this very view.
    expect(tick()).toMatch(/INPUT|TEXTAREA|SELECT/)
  })

  it('distinguishes an empty option list from an answer it cannot render', () => {
    // A source that declared the capability and produced nothing is a fault.
    // Rendering it as blank space leaves an operator pressing a button that
    // appears to do nothing at all.
    expect(resultBlock()).toMatch(/options\.length === 0[\s\S]{0,40}h\('p\.banner'/)
    expect(resultBlock()).toContain('JSON.stringify(read.result, null, 2)')
  })

  it('emits the figure rows FLAT, as `.kv` grid children', () => {
    // `.kv` is a two-column grid and its items are its direct children, so
    // pairing each label with its value inside a wrapper collapses the list into
    // one stacked column. Caught by reading styles.css, not by any test that
    // could see it — there is no DOM here.
    const start = appSource.indexOf('const fundFigureRows')
    const block = appSource.slice(start, appSource.indexOf('const fundSourcePanel', start))
    expect(block).toContain('flatMap')
    expect(block).toMatch(/h\('dt', f\.label\),/)
  })

  it('groups a figure only where the grouping is exact', () => {
    // A 256-bit token quantity does not round-trip through `Number`, and a
    // grouped-but-wrong figure is worse than an ungrouped right one on the
    // screen someone funds a wallet from.
    const start = appSource.indexOf('const fundAmount')
    const block = appSource.slice(start, appSource.indexOf('const fundAction', start))
    expect(block).toMatch(/Number\.isSafeInteger\(n\) && String\(n\) === String\(raw\)/)
  })
})
