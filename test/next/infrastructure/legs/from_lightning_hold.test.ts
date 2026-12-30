import { Binding } from '@arkade-os/solver-next/domain/swap/binding.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RuleViolated, SettleBlocked } from '@arkade-os/solver-next/domain/shared/error.js'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { Transfer } from '@arkade-os/solver-next/ports/leg.js'
import { FromLightningHold } from '@arkade-os/solver-next/infrastructure/legs/from_lightning_hold.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import { Quote } from '@arkade-os/solver-next/domain/swap/quote.js'
import type { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import type { HoldState, HoldStatus, HoldInvoiceNode } from '@arkade-os/solver-next/ports/lightning.js'
import { FakeLightningBackend } from '@arkade-os/solver-rails-fake/ln/fake/backend.js'
import { btc, quoted, ref, SECRET, t } from '../../domain/support.js'

const HASH = Hashlock.ofPreimage(SECRET)
const HTLC_EXPIRES_AT = 9_000

const unfilled = (): Swap =>
  quoted({
    binding: Binding.hashlock(HASH),
    from: { rail: 'lightning', amount: btc(5_000n), contract: 'lightning', version: null },
    to: { rail: 'arkade', amount: btc(4_950n), contract: 'vhtlc', version: null },
  })
const filling = (): Swap =>
  unfilled()
    .record(
      'from',
      { state: 'locked', units: 5_000n, reference: ref(HASH), refundOpensAt: t(HTLC_EXPIRES_AT) },
      t(1_001),
    )
    .startFill(t(1_002))
const toLocked = (): Swap => filling().record('to', { state: 'locked', reference: ref('lockup:0') }, t(1_003))
const filled = (): Swap => toLocked().record('to', { state: 'claimed', preimage: SECRET }, t(1_004))

const nodeSaying = (answer: HoldState | Error, cancel?: () => Promise<void>) => {
  const closed: string[] = []
  const node: HoldInvoiceNode = {
    getHoldState: async () => {
      if (answer instanceof Error) {
        throw answer
      }
      return answer
    },
    settleHold: async () => undefined,
    cancelHold: async (invoice) => {
      closed.push(invoice)
      await cancel?.()
    },
  }
  return { invoice: new FromLightningHold(node), closed }
}
const saying = (status: HoldStatus, expiresAt: number | null = null) => nodeSaying({ status, expiresAt })
const DOWN = new Error('node unreachable')

describe('a hold invoice on our Lightning node', () => {
  let dir: string
  let node: FakeLightningBackend
  let invoice: FromLightningHold

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hold-invoice-'))
    node = new FakeLightningBackend(join(dir, 'ln.json'), 'bcrt', () => 1_000)
    invoice = new FromLightningHold(node)
    await node.createHoldInvoice({
      amountSats: 5_000,
      paymentHash: HASH,
      expirySeconds: 600,
      minFinalCltvBlocks: 40,
    })
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('is pending until a payer pays, then armed until its HTLC expires', async () => {
    expect(await invoice.read(unfilled())).toEqual({ status: 'pending', htlcExpiresAt: null })
    node.armHold(HASH, HTLC_EXPIRES_AT)
    expect(await invoice.read(unfilled())).toEqual({ status: 'armed', htlcExpiresAt: t(HTLC_EXPIRES_AT) })
  })

  it('is settled with the preimage', async () => {
    node.armHold(HASH, HTLC_EXPIRES_AT)
    await invoice.settle(filled())
    expect(await invoice.read(filled())).toEqual({ status: 'settled', htlcExpiresAt: null })
  })

  it('cannot be settled before the preimage is known', async () => {
    node.armHold(HASH, HTLC_EXPIRES_AT)
    await expect(invoice.settle(toLocked())).rejects.toThrow('no preimage to settle the hold with')
    expect((await node.getHoldState(HASH)).status).toBe('armed')
  })

  it('shows as cancelled once the node gave it up', async () => {
    await node.cancelHold(HASH)
    expect(await invoice.read(unfilled())).toEqual({ status: 'cancelled', htlcExpiresAt: null })
    expect(await invoice.read(filled())).toEqual({ status: 'cancelled', htlcExpiresAt: null })
  })

  it('closes an invoice nobody paid', async () => {
    await invoice.closeDeposit(unfilled())
    expect((await node.getHoldState(HASH)).status).toBe('cancelled')
  })
})

describe('the state of a hold', () => {
  it('passes on the words of a node that refuses to settle', async () => {
    const refusing = new FromLightningHold({
      getHoldState: async () => ({ status: 'armed', expiresAt: HTLC_EXPIRES_AT }),
      settleHold: async () => {
        throw new Error('permission denied')
      },
    })
    await expect(refusing.settle(filled())).rejects.toThrow('permission denied')
  })

  it('gives the expiry only for an armed hold, and none when the node gives no usable one', async () => {
    expect(await saying('armed', null).invoice.read(unfilled())).toEqual({ status: 'armed', htlcExpiresAt: null })
    expect(await saying('armed', 9_000.9).invoice.read(unfilled())).toEqual({
      status: 'armed',
      htlcExpiresAt: t(9_000),
    })
    for (const unusable of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, 1e300]) {
      expect(await saying('armed', unusable).invoice.read(unfilled())).toEqual({
        status: 'armed',
        htlcExpiresAt: null,
      })
    }
    for (const status of ['pending', 'settled', 'cancelled', 'unknown'] as const) {
      expect((await saying(status, HTLC_EXPIRES_AT).invoice.read(unfilled())).htlcExpiresAt).toBeNull()
    }
  })

  it('is unknown when the node says something this code does not know', async () => {
    expect(await saying('unknown').invoice.read(unfilled())).toEqual({ status: 'unknown', htlcExpiresAt: null })
    expect((await saying('half_settled' as HoldStatus).invoice.read(unfilled())).status).toBe('unknown')
  })

  it('stops the fill when the node cannot be read', async () => {
    await expect(nodeSaying(DOWN).invoice.read(unfilled())).rejects.toThrow('node unreachable')
  })

  it('is unknown, not an error, when the node cannot be read once the fill has started', async () => {
    for (const swap of [filling(), toLocked(), filled()]) {
      expect(await nodeSaying(DOWN).invoice.read(swap)).toEqual({ status: 'unknown', htlcExpiresAt: null })
    }
  })

  it('does not believe a node that calls a hold pending after we filled against it', async () => {
    expect((await saying('pending').invoice.read(unfilled())).status).toBe('pending')
    for (const swap of [filling(), toLocked(), filled()]) {
      expect((await saying('pending').invoice.read(swap)).status).toBe('unknown')
    }
  })

  it('needs a swap with a hashlock, whatever is asked', async () => {
    const offer = quoted({
      binding: Binding.atomic(),
      quote: Quote.of(null, { fee: btc(0n), spreadBps: 0 }),
      from: { rail: 'arkade', amount: btc(5_000n), contract: 'asset_swap', version: null },
      to: { rail: 'arkade', amount: btc(4_950n), contract: 'asset_swap_payout', version: null },
    })
    const { invoice, closed } = saying('pending')
    await expect(invoice.read(offer)).rejects.toThrow('it has no hashlock')
    await expect(invoice.settle(offer)).rejects.toThrow('it has no hashlock')
    await expect(invoice.closeDeposit(offer)).rejects.toThrow('it has no hashlock')
    expect(closed).toEqual([])
  })
})

describe('a hold on the from leg of a swap', () => {
  const settling = (): Swap => filled().startSettle(t(1_005))
  const failing = (status: HoldStatus) =>
    new FromLightningHold({
      getHoldState: async () => ({ status, expiresAt: null }),
      settleHold: async () => {
        throw new Error('no answer')
      },
    })

  it('is the deposit once it is armed, and nothing before', async () => {
    expect(await saying('pending').invoice.observe(unfilled(), t(1_000))).toEqual({ state: 'unknown' })
    expect(await saying('armed', HTLC_EXPIRES_AT).invoice.observe(unfilled(), t(1_000))).toMatchObject({
      state: 'locked',
      units: 5_000n,
      refundOpensAt: t(HTLC_EXPIRES_AT),
    })
  })

  it('is not read while our payout waits for the client', async () => {
    expect(await nodeSaying(DOWN).invoice.observe(toLocked(), t(HTLC_EXPIRES_AT))).toEqual({ state: 'unknown' })
  })

  it('reads as claimed when a settle already sent shows on the node', async () => {
    expect(await saying('settled').invoice.observe(settling(), t(1_010))).toMatchObject({ state: 'claimed' })
    expect(await saying('settled').invoice.observe(filled(), t(1_010))).toEqual({ state: 'unknown' })
  })

  it('goes back to its payer once the expiry it was armed under is reached', async () => {
    const { invoice } = saying('armed', HTLC_EXPIRES_AT)
    expect(await invoice.observe(settling(), t(HTLC_EXPIRES_AT - 1))).toEqual({ state: 'unknown' })
    expect(await invoice.observe(settling(), t(HTLC_EXPIRES_AT))).toMatchObject({
      state: 'refundable',
      refundOpensAt: t(HTLC_EXPIRES_AT),
    })
  })

  it('counts as settled when the settle fails and the node holds it settled', async () => {
    expect(await failing('settled').settle(settling())).toEqual(Transfer.final())
    await expect(failing('armed').settle(settling())).rejects.toThrow('no answer')
  })

  it('blocks a settle that fails with no expiry on record to stop at', async () => {
    const paid = unfilled().record('from', { state: 'locked', units: 5_000n, reference: ref(HASH) }, t(1_001))
    const claimedByClient = paid
      .startFill(t(1_002))
      .record('to', { state: 'locked', reference: ref('lockup:0') }, t(1_003))
      .record('to', { state: 'claimed', preimage: SECRET }, t(1_004))
    const blocked = await failing('armed')
      .settle(claimedByClient)
      .catch((error: unknown) => error)
    expect(blocked).toBeInstanceOf(SettleBlocked)
    expect((blocked as SettleBlocked).reason).toEqual(Reason.of(ReasonCode.HoldExpiryUnknown))
  })

  it('is never handed back by us', async () => {
    await expect(saying('armed').invoice.refund(filling())).rejects.toBeInstanceOf(RuleViolated)
  })
})

describe('closing an invoice', () => {
  it('closes only one the node calls pending', async () => {
    for (const status of ['armed', 'settled', 'cancelled', 'unknown'] as const) {
      const { invoice, closed } = saying(status)
      await invoice.closeDeposit(unfilled())
      expect(closed, status).toEqual([])
    }
    const { invoice, closed } = saying('pending')
    await invoice.closeDeposit(unfilled())
    expect(closed).toEqual([HASH])
  })

  it('never closes one we started filling against', async () => {
    const { invoice, closed } = saying('pending')
    for (const swap of [filling(), toLocked(), filled()]) {
      await invoice.closeDeposit(swap)
    }
    expect(closed).toEqual([])
  })

  it('waits for the node to finish closing', async () => {
    let finished = false
    const { invoice } = nodeSaying({ status: 'pending', expiresAt: null }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      finished = true
    })
    await invoice.closeDeposit(unfilled())
    expect(finished).toBe(true)
  })

  it('never stops the swap: a node that is down, or refuses, is ignored', async () => {
    await expect(nodeSaying(DOWN).invoice.closeDeposit(unfilled())).resolves.toBeUndefined()
    const refusing = nodeSaying({ status: 'pending', expiresAt: null }, async () => {
      throw new Error('a payment just arrived')
    })
    await expect(refusing.invoice.closeDeposit(unfilled())).resolves.toBeUndefined()
  })

  it('does nothing on a node that cannot close invoices', async () => {
    let asked = false
    const cannotClose: HoldInvoiceNode = {
      getHoldState: async () => {
        asked = true
        return { status: 'pending', expiresAt: null }
      },
      settleHold: async () => undefined,
    }
    await new FromLightningHold(cannotClose).closeDeposit(unfilled())
    expect(asked).toBe(false)
  })
})

describe('a hold invoice: what it shows the swap', () => {
  it('is locked for the whole amount once armed, until its HTLC expires', async () => {
    expect(await saying('armed', HTLC_EXPIRES_AT).invoice.observe(unfilled(), t(1_000))).toEqual({
      state: 'locked',
      units: 5_000n,
      refundOpensAt: t(HTLC_EXPIRES_AT),
    })
  })

  it('shows no expiry when the node gives none, so nothing is filled against it', async () => {
    expect(await saying('armed').invoice.observe(unfilled(), t(1_000))).toStrictEqual({
      state: 'locked',
      units: 5_000n,
      refundOpensAt: undefined,
    })
  })

  it.each(['pending', 'settled', 'cancelled', 'unknown'] as const)(
    'says nothing while the node calls it %s',
    async (status) => {
      expect(await saying(status).invoice.observe(unfilled(), t(1_000))).toEqual({ state: 'unknown' })
    },
  )

  it('is not read once the fill is started', async () => {
    expect(await nodeSaying(DOWN).invoice.observe(filling(), t(1_000))).toEqual({ state: 'unknown' })
  })
})
