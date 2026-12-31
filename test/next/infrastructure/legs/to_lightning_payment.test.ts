import { holdFromToday } from '../../application/support.js'
import { Fill, FillKind, TransferKind } from '@arkade-os/solver-next/ports/leg.js'
import { Binding } from '@arkade-os/solver-next/domain/swap/binding.js'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ToLightningPayment } from '@arkade-os/solver-next/infrastructure/legs/to_lightning_payment.js'
import {
  AnsweringNodeUnread,
  DepositEndsTooSoon,
  FailureOnUnreadNode,
  PreimageMismatch,
} from '@arkade-os/solver-next/domain/shared/error.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import { Reference } from '@arkade-os/solver-next/domain/swap/leg.js'
import type { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import {
  PaymentHashRegistered,
  PaymentNotStarted,
  type HoldState,
  type PayInvoiceParams,
  type PayingNode,
  type PaymentResult,
  type SendHtlcState,
} from '@arkade-os/solver-next/ports/lightning.js'
import { FakeLightningBackend } from '@arkade-os/solver-rails-fake/ln/fake/backend.js'
import { Duration } from '@arkade-os/solver-next/domain/shared/time.js'
import { btc, quoted, ref, SECRET, t } from '../../domain/support.js'

const HASH = Hashlock.ofPreimage(SECRET)
const BLOCKS = {
  finalCltvDelta: 40,
  maxRouteHintCltvDelta: 144,
  minRouteHintCltvDelta: 18,
  routeCltvBudget: 432,
  enforcesRouteCltv: true,
}
const toPay = (invoice = 'lnbcrt1invoice', quotedRoutingFeeSats: number | null = 30) => ({
  of: async () => ({ invoice, blocks: BLOCKS, quotedRoutingFeeSats, idempotencyKey: KEY }),
})
const KEY = `swap-${HASH}`
const NOTHING = { preimage: null, feePaidSats: null, hasNoRecord: false }

const filling = (hashlock: Hashlock = HASH): Swap =>
  quoted({
    binding: Binding.hashlock(hashlock),
    from: { rail: 'arkade', amount: btc(10_000n), contract: 'vhtlc', version: null },
    to: { rail: 'lightning', amount: btc(9_990n), contract: 'lightning', version: null },
  })
    .record(
      'from',
      { state: 'locked', units: 10_000n, reference: ref('lockup:0'), refundOpensAt: t(100_000) },
      t(1_001),
    )
    .startFill(t(1_002))
const sent = (): Swap => filling().record('to', { ...Observation.pending(), reference: ref('pay-1') }, t(1_002))

const nodeSaying = (answers: { payment?: Partial<PaymentResult> | Error; htlc?: SendHtlcState | null | Error }) => {
  const asked: string[] = []
  const orders: PayInvoiceParams[] = []
  const answer = (): PaymentResult => {
    if (answers.payment instanceof Error) {
      throw answers.payment
    }
    return { id: 'pay-1', status: 'pending', ...answers.payment }
  }
  const node: PayingNode = {
    ...SILENT,
    payInvoice: async (order) => (orders.push(order), answer()),
    getPayment: async (id) => (asked.push(`payment ${id}`), answer()),
    ...(answers.htlc === undefined
      ? {}
      : {
          getSendHtlcState: async (hash) => {
            asked.push(`htlc ${hash}`)
            if (answers.htlc instanceof Error) {
              throw answers.htlc
            }
            return answers.htlc ?? null
          },
        }),
  }
  return { leg: new ToLightningPayment(node, toPay()), asked, orders }
}
const DOWN = new Error('node unreachable')
const cannotSay = async (): Promise<never> => Promise.reject(new Error('the node cannot say'))
const SILENT = { getSendHtlcState: cannotSay, walletFingerprint: cannotSay, getOwnInvoiceState: cannotSay }
const neverLeftAt = (now: number) => ({
  state: 'pending',
  refundOpensAt: t(now + (40 + 18 + 1) * 600),
  sent: 'never',
  resend: 'safe',
})

// The fake keeps no payment by its hash, so a test that reads by the id alone is given a node that holds none.
const asked = (node: FakeLightningBackend): PayingNode => ({
  ...SILENT,
  payInvoice: (order) => node.payInvoice(order),
  getPayment: (id) => node.getPayment(id),
  getOwnInvoiceState: async (hash) => {
    const own = await node.getOwnInvoiceState(hash)
    return own && holdFromToday(own)
  },
})

const sentBy = async (leg: ToLightningPayment, swap: Swap): Promise<Reference> => {
  const fill = await leg.fill(swap, t(1_002))
  if (fill.kind !== FillKind.Sent) {
    throw new Error('the fill was not sent')
  }
  return fill.reference
}

describe('a payment from our Lightning node', () => {
  let dir: string
  let node: FakeLightningBackend

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'to-lightning-'))
    node = new FakeLightningBackend(join(dir, 'ln.json'), 'bcrt', () => 1_000)
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('pays the invoice, learns the preimage, and reads the same again by the id it got', async () => {
    const { invoice, paymentHash } = node.forgeInvoice(9_990)
    const leg = new ToLightningPayment(asked(node), toPay(invoice))
    const swap = filling(Hashlock.of(paymentHash))
    const sent = swap.record('to', { ...Observation.pending(), reference: await sentBy(leg, swap) }, t(1_002))
    const payment = await leg.read(sent)
    expect(payment.status).toBe('paid')
    expect(Hashlock.ofPreimage(payment.preimage!)).toBe(paymentHash)
    expect(await leg.observe(sent, t(1_003))).toEqual({ state: 'claimed', preimage: payment.preimage })
  })

  it('reports a payment the node could not route as failed', async () => {
    const stranger = new FakeLightningBackend(join(dir, 'other.json'), 'bcrt', () => 1_000)
    const { invoice, paymentHash } = stranger.forgeInvoice(9_990)
    const leg = new ToLightningPayment(asked(node), toPay(invoice))
    const swap = filling(Hashlock.of(paymentHash))
    const sent = swap.record('to', { ...Observation.pending(), reference: await sentBy(leg, swap) }, t(1_002))
    expect(await leg.read(sent)).toEqual({ status: 'failed', ...NOTHING })
    expect(await leg.observe(sent, t(1_003))).toMatchObject({ state: 'unusable', sent: 'never' })
  })
})

describe('paying', () => {
  it('sends the invoice with the key production uses, capped to end two hours before the deposit does', async () => {
    const { leg, orders } = nodeSaying({})
    expect(await leg.fill(filling(), t(1_002))).toEqual(Fill.sent(Reference.of('pay-1')))
    expect(orders).toEqual([
      { invoice: 'lnbcrt1invoice', maxFeeSats: 30, maxCltvBlocks: 152, idempotencyKey: `swap-${HASH}` },
    ])
  })

  it('caps the routing fee by the amount where the quote kept none', async () => {
    const orders: PayInvoiceParams[] = []
    const node: PayingNode = {
      ...SILENT,
      payInvoice: async (order) => (orders.push(order), { id: 'pay-1', status: 'pending' }),
      getPayment: async () => Promise.reject(DOWN),
    }
    await new ToLightningPayment(node, toPay('lnbcrt1invoice', null)).fill(filling(), t(1_002))
    expect(orders[0]?.maxFeeSats).toBe(50)
  })

  it('sends nothing when the deposit ends too soon for any route to fit', async () => {
    const { leg, orders } = nodeSaying({})
    const soon = t(1_002 + 2 * 3_600 + (40 + 18) * 600 + 599)
    const short = filling().record('from', { state: 'locked', units: 10_000n, refundOpensAt: soon }, t(1_002))
    await expect(leg.fill(short, t(1_002))).rejects.toThrow(DepositEndsTooSoon)
    expect(orders).toEqual([])
  })

  it('lets a failure through', async () => {
    await expect(nodeSaying({ payment: DOWN }).leg.fill(filling(), t(1_002))).rejects.toThrow('node unreachable')
  })

  it('says nothing was sent when the node is certain that the call sent nothing', async () => {
    const { leg } = nodeSaying({ payment: new PaymentNotStarted('insufficient balance') })
    expect((await leg.fill(filling(), t(1_002))).kind).toBe(FillKind.NotSent)
  })

  describe('a hash the node refuses while it holds nothing for it', () => {
    const registered = new PaymentHashRegistered('hash already registered')
    const blocked = (htlc?: null) => nodeSaying({ payment: registered, ...(htlc === null ? { htlc } : {}) }).leg
    const HOUR = 3_600

    it('is tried again for an hour from the start of the fill, then left to a person in the words of today', async () => {
      await expect(blocked(null).fill(filling(), t(1_002 + HOUR - 1))).rejects.toBe(registered)
      expect(await blocked(null).fill(filling(), t(1_002 + HOUR))).toEqual(
        Fill.blocked(Reason.orphanedRegistration('hash already registered')),
      )
    })
  })

  it('has nothing to take back: a payment that fails returns by itself', async () => {
    expect((await nodeSaying({}).leg.refund()).kind).toBe(TransferKind.NotSent)
  })
})

describe('the state of a payment with its id on record', () => {
  it.each([
    ['pending', {}, { status: 'in_flight', ...NOTHING }],
    ['failed', {}, { status: 'failed', ...NOTHING }],
    ['failed', { evidence: 'no_record' }, { status: 'failed', ...NOTHING, hasNoRecord: true }],
    ['failed', { evidence: 'terminal' }, { status: 'failed', ...NOTHING }],
    ['succeeded', {}, { status: 'paid', ...NOTHING }],
    [
      'succeeded',
      { preimage: SECRET, feePaidSats: 7 },
      { status: 'paid', ...NOTHING, preimage: SECRET, feePaidSats: 7 },
    ],
    ['succeeded', { preimage: SECRET.toUpperCase() }, { status: 'paid', ...NOTHING, preimage: SECRET }],
    ['something new', {}, { status: 'unknown', ...NOTHING }],
  ] as const)('a node saying %s %o', async (status, more, expected) => {
    const { leg, asked } = nodeSaying({ payment: { status: status as never, ...more }, htlc: null })
    expect(await leg.read(sent())).toEqual(expected)
    expect(asked).toEqual(['payment pay-1'])
  })

  it.each(['22'.repeat(32), 'not a preimage'])('refuses a preimage that is %s', async (preimage) => {
    const { leg } = nodeSaying({ payment: { status: 'succeeded', preimage } })
    await expect(leg.read(sent())).rejects.toThrow(PreimageMismatch)
  })

  it('lets a failed read through', async () => {
    await expect(nodeSaying({ payment: DOWN }).leg.read(sent())).rejects.toThrow('node unreachable')
  })
})

describe('the state of a payment with no id on record', () => {
  it.each([
    [null, { status: 'not_sent', ...NOTHING }],
    [{ status: 'committed' }, { status: 'in_flight', ...NOTHING }],
    [{ status: 'returned' }, { status: 'failed', ...NOTHING }],
    [{ status: 'settled' }, { status: 'paid', ...NOTHING }],
    [
      { status: 'settled', preimage: SECRET },
      { status: 'paid', ...NOTHING, preimage: SECRET },
    ],
    [{ status: 'something new' }, { status: 'unknown', ...NOTHING }],
  ] as const)('a node holding %o against the hash', async (htlc, expected) => {
    const { leg, asked } = nodeSaying({ htlc: htlc as SendHtlcState | null })
    expect(await leg.read(filling())).toEqual(expected)
    expect(asked).toEqual([`htlc ${HASH}`])
  })

  it('is left to a person when the node settled it by the hash and shows no preimage', async () => {
    const { leg } = nodeSaying({ htlc: { status: 'settled' } })
    expect(await leg.observe(filling(), t(1_300))).toMatchObject({
      state: 'unusable',
      reason: Reason.of(ReasonCode.SettledWithoutPreimage),
    })
  })

  it('does not take a node that cannot answer for a node that holds nothing', async () => {
    await expect(nodeSaying({ htlc: DOWN }).leg.read(filling())).rejects.toThrow('node unreachable')
  })

  it('refuses a preimage that does not open the hashlock', async () => {
    const { leg } = nodeSaying({ htlc: { status: 'settled', preimage: '22'.repeat(32) } })
    await expect(leg.read(filling())).rejects.toThrow('does not open the hashlock')
  })
})

describe('a payment from our node: what it shows the swap before it is sent', () => {
  const funded = (): Swap => sent().abortFill(t(1_003))
  const legWith = (blocks = BLOCKS) =>
    new ToLightningPayment(
      { ...SILENT, payInvoice: async () => Promise.reject(DOWN), getPayment: async () => Promise.reject(DOWN) },
      { of: async () => ({ invoice: 'lnbcrt1invoice', blocks, quotedRoutingFeeSats: null, idempotencyKey: KEY }) },
    )

  it('is pending, with the shortest HTLC the invoice can be paid with as the time our money could be out', async () => {
    expect(await legWith().observe(funded(), t(1_500))).toEqual({
      state: 'pending',
      refundOpensAt: t(1_500 + (40 + 18 + 1) * 600),
      unilateralRefundAfter: undefined,
      sent: 'maybe',
      resend: 'unsafe',
    })
  })

  it('counts the worst route hint and the whole route budget for a node that cannot cap the route', async () => {
    expect(await legWith({ ...BLOCKS, enforcesRouteCltv: false }).observe(funded(), t(1_500))).toEqual({
      state: 'pending',
      refundOpensAt: t(1_500 + (40 + 144 + 1) * 600),
      unilateralRefundAfter: Duration.seconds((40 + 144 + 432) * 600),
      sent: 'maybe',
      resend: 'unsafe',
    })
  })

  it('is unusable when the invoice has under two minutes left', async () => {
    expect(await legWith().observe(funded(), t(1_881))).toEqual({
      state: 'unusable',
      reason: Reason.of(ReasonCode.InvoiceExpiresTooSoon),
      sent: 'maybe',
    })
    expect((await legWith().observe(funded(), t(1_880))).state).toBe('pending')
  })

  it('is unusable when our own node issued the invoice, and pending when the node cannot say', async () => {
    const issuedBy = (getOwnInvoiceState: PayingNode['getOwnInvoiceState']) =>
      new ToLightningPayment(
        { ...SILENT, payInvoice: cannotSay, getPayment: cannotSay, getOwnInvoiceState },
        {
          of: async () => ({
            invoice: 'lnbcrt1invoice',
            blocks: BLOCKS,
            quotedRoutingFeeSats: null,
            idempotencyKey: KEY,
          }),
        },
      )
    const ours = issuedBy(async () => ({ status: 'pending', expiresAt: null }))
    expect(await ours.observe(funded(), t(1_500))).toEqual({
      state: 'unusable',
      reason: Reason.of(ReasonCode.OwnInvoice),
      sent: 'maybe',
    })
    expect((await issuedBy(async () => null).observe(funded(), t(1_500))).state).toBe('pending')
    expect((await issuedBy(cannotSay).observe(funded(), t(1_500))).state).toBe('pending')
  })

  it('says nothing about a started payment until it is paid and its preimage is here', async () => {
    for (const payment of [{ status: 'pending' }, { status: 'succeeded' }] as const) {
      expect(await nodeSaying({ payment }).leg.observe(sent(), t(1_500)), payment.status).toEqual({ state: 'unknown' })
    }
    const paid = nodeSaying({ payment: { status: 'succeeded', preimage: SECRET } })
    expect(await paid.leg.observe(sent(), t(1_500))).toEqual({ state: 'claimed', preimage: SECRET })
  })

  it('never left, once the node says it holds nothing on the hash and a minute has passed', async () => {
    const { leg } = nodeSaying({ htlc: null })
    expect(await leg.observe(filling(), t(1_002 + 59))).toEqual({ state: 'unknown' })
    expect(await leg.observe(filling(), t(1_002 + 60))).toEqual(neverLeftAt(1_002 + 60))
  })

  it('never left is sent again as it stands, with nothing asked of the invoice: the node turns down a lapsed one', async () => {
    const { leg } = nodeSaying({ htlc: null })
    expect(await leg.observe(filling(), t(1_881))).toEqual(neverLeftAt(1_881))
  })

  it('is left to a person, not sent again, when the row kept no idempotency key', async () => {
    const down = async () => Promise.reject(DOWN)
    const keyless = (node: PayingNode) =>
      new ToLightningPayment(node, { of: async () => ({ ...(await toPay().of()), idempotencyKey: null }) })
    const noKey = { state: 'unusable', reason: Reason.of(ReasonCode.NoIdempotencyKey), sent: 'maybe' }
    const asked = keyless({ ...SILENT, payInvoice: down, getPayment: down, getSendHtlcState: async () => null })
    expect(await asked.observe(filling(), t(1_002 + 59))).toEqual(noKey)
    expect(await asked.observe(filling(), t(1_002 + 60))).toEqual(noKey)
  })

  describe('a payment started on a node that kept its name', () => {
    const startedOn = { backend: 'node-a', wallet: 'wallet-a' }
    const legOn = (
      backendName: string | undefined,
      wallet: string | Error | undefined,
      htlc: SendHtlcState | null = null,
    ) => {
      const node: PayingNode = {
        ...SILENT,
        ...SILENT,
        payInvoice: async () => Promise.reject(DOWN),
        getPayment: async () => Promise.reject(DOWN),
        getSendHtlcState: async () => htlc,
        ...(wallet === undefined
          ? {}
          : { walletFingerprint: async () => (wallet instanceof Error ? Promise.reject(wallet) : wallet) }),
      }
      const invoice = {
        invoice: 'lnbcrt1invoice',
        blocks: BLOCKS,
        quotedRoutingFeeSats: null,
        idempotencyKey: KEY,
        startedOn,
      }
      return new ToLightningPayment(node, { of: async () => invoice }, backendName)
    }

    it('is left to a person when another backend or another wallet is answering now', async () => {
      expect(await legOn('node-b', 'wallet-a').observe(filling(), t(1_500))).toEqual({
        state: 'unusable',
        reason: Reason.paymentOnAnotherNode({ startedOn: 'node-a/wallet-a', answeringOn: 'node-b/wallet-a' }),
        sent: 'maybe',
      })
      expect((await legOn('node-a', 'wallet-b').observe(filling(), t(1_500))).state).toBe('unusable')
    })

    it('is read as usual on the same node, and where the side answering kept no name to compare', async () => {
      const neverLeft = neverLeftAt(1_500)
      expect(await legOn('node-a', 'wallet-a').observe(filling(), t(1_500))).toEqual(neverLeft)
      expect(await legOn(undefined, 'wallet-a').observe(filling(), t(1_500))).toEqual(neverLeft)
    })

    it('is not judged while the wallet answering cannot be read, unless the payment shows its preimage', async () => {
      await expect(legOn('node-a', DOWN).observe(filling(), t(1_500))).rejects.toThrow(AnsweringNodeUnread)
      await expect(legOn('node-a', undefined).observe(filling(), t(1_500))).rejects.toThrow(AnsweringNodeUnread)
      const paid: SendHtlcState = { status: 'settled', preimage: SECRET }
      expect(await legOn('node-a', DOWN, paid).observe(filling(), t(1_500))).toEqual({
        state: 'claimed',
        preimage: SECRET,
      })
    })
  })

  it('is not believed to have failed on the word of another node, or of one that cannot be told apart', async () => {
    const startedOn = { backend: 'node-a', wallet: 'wallet-a' }
    const failedOn = (backendName: string, wallet: string | undefined) => {
      const node: PayingNode = {
        ...SILENT,
        ...SILENT,
        payInvoice: async () => Promise.reject(DOWN),
        getPayment: async () => ({ id: 'pay-1', status: 'failed' }),
        getOwnInvoiceState: async () => null,
        ...(wallet === undefined ? {} : { walletFingerprint: async () => wallet }),
      }
      return new ToLightningPayment(node, { of: async () => ({ ...(await toPay().of()), startedOn }) }, backendName)
    }
    const observe = (backendName: string, wallet?: string) => failedOn(backendName, wallet).observe(sent(), t(1_500))
    await expect(observe('node-b', 'wallet-a')).rejects.toThrow('not believing that the payment failed')
    await expect(observe('node-a')).rejects.toThrow(FailureOnUnreadNode)
    expect(await observe('node-a', 'wallet-a')).toMatchObject({ state: 'unusable', sent: 'never' })
  })

  it('does not believe that a payment sent under a minute ago was never heard of', async () => {
    const { leg } = nodeSaying({ payment: { status: 'failed', evidence: 'no_record' } })
    expect(await leg.observe(sent(), t(1_002 + 59))).toEqual({ state: 'unknown' })
    expect((await leg.observe(sent(), t(1_002 + 60))).state).toBe('unusable')
  })

  describe('a payment that failed', () => {
    const failed = (ownInvoice?: (() => Promise<HoldState | null>) | undefined) => {
      const node: PayingNode = {
        ...SILENT,
        ...SILENT,
        payInvoice: async () => Promise.reject(DOWN),
        getPayment: async () => ({ id: 'pay-1', status: 'failed' }),
        getSendHtlcState: async () => ({ status: 'returned' }),
        ...(ownInvoice ? { getOwnInvoiceState: ownInvoice } : {}),
      }
      return new ToLightningPayment(node, toPay())
    }
    const own = (status: HoldState['status']) => async () => ({ status, expiresAt: null })

    it('never left, once our node says the invoice is not ours', async () => {
      expect(await failed(async () => null).observe(sent(), t(1_500))).toEqual({
        state: 'unusable',
        reason: Reason.of(ReasonCode.PaymentFailed),
        sent: 'never',
      })
    })

    it.each(['pending', 'cancelled'] as const)('never left, when the invoice is ours and still %s', async (status) => {
      expect(await failed(own(status)).observe(sent(), t(1_500))).toEqual({
        state: 'unusable',
        reason: Reason.of(ReasonCode.OwnInvoiceUnpaid),
        sent: 'never',
      })
    })

    it.each(['armed', 'settled'] as const)(
      'may still be collected by our own node while its invoice is %s',
      async (status) => {
        const seen = await failed(own(status)).observe(sent(), t(1_500))
        expect(seen).toEqual({
          state: 'unusable',
          reason: Reason.of(ReasonCode.OwnInvoiceMayCollect),
          sent: 'maybe',
        })
      },
    )

    it('is left to a person when our node cannot be asked about the invoice', async () => {
      const asked = [failed(), failed(async () => Promise.reject(DOWN))]
      for (const leg of asked) {
        expect(await leg.observe(sent(), t(1_500))).toEqual({
          state: 'unusable',
          reason: Reason.of(ReasonCode.OwnInvoiceNotAsked),
          sent: 'maybe',
        })
      }
    })

    it('never left when it is known by its hash alone either: the node says the same thing', async () => {
      expect(await failed(async () => null).observe(filling(), t(1_500))).toEqual({
        state: 'unusable',
        reason: Reason.of(ReasonCode.PaymentFailed),
        sent: 'never',
      })
    })
  })

  it.each(['22'.repeat(32), 'not a preimage'])(
    'is left to a person when paid with the preimage %s',
    async (preimage) => {
      const { leg } = nodeSaying({ payment: { status: 'succeeded', preimage } })
      expect(await leg.observe(sent(), t(1_500))).toEqual({
        state: 'unusable',
        reason: Reason.of(ReasonCode.WrongPreimage),
        sent: 'maybe',
      })
    },
  )
})
