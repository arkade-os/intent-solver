import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { SwapStore } from '@arkade-os/solver-corridors/db/swaps.js'
import { NO_GATES, RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { SwapService } from '@arkade-os/solver-next/application/swap_service.js'
import { StaleSwap } from '@arkade-os/solver-next/domain/shared/error.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Reason } from '@arkade-os/solver-next/domain/shared/reason.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import { LIGHTNING_SEND } from '@arkade-os/solver-next/domain/swap/routes.js'
import { LightningSendRepository } from '@arkade-os/solver-next/infrastructure/db/lightning_send_repository.js'
import { ToLightningPayment } from '@arkade-os/solver-next/infrastructure/legs/to_lightning_payment.js'
import { DepositReturnKind, SettlementKind, Transfer, type FromLeg } from '@arkade-os/solver-next/ports/leg.js'
import {
  PaymentEvidence,
  PaymentHashRegistered,
  PaymentNotStarted,
  PaymentResultStatus,
  SendHtlcStatus,
  type PayingNode,
  type PaymentResult,
} from '@arkade-os/solver-next/ports/lightning.js'
import { ref, SECRET, t } from '../domain/support.js'
import { HeldCall } from './heldCall.support.js'

const QUOTED_AT = 1_800_000_000
const REFUND_OPENS_AT = QUOTED_AT + 90_000
const FIRST_SEND_AT = QUOTED_AT + 100
const RESEND_AT = FIRST_SEND_AT + 61
/** The refund margin and the longest the payment can be held: a second later it is refused. */
const LAST_SEND_AT = REFUND_OPENS_AT - 18_600
const ID = SwapId.of('swap-1')
const HASH = Hashlock.ofPreimage(SECRET)
const BLOCKS = {
  finalCltvDelta: 18,
  minRouteHintCltvDelta: 0,
  maxRouteHintCltvDelta: 0,
  routeCltvBudget: 100,
  enforcesRouteCltv: true,
}

type Send = PayingNode['payInvoice']
type Move = () => Promise<Transfer>

let now: number
let store: SwapStore
let service: SwapService
/** How each call of `payInvoice` goes, in order. */
let sends: Send[]
let lookUp: () => Promise<void>
let htlcStatus: SendHtlcStatus
let keysPaid: Set<string>
let calls: string[]
let payment: () => Promise<PaymentResult>
/** How each move of the deposit goes, in order. */
let moves: Move[]

const lands: Send = async ({ idempotencyKey }) => {
  keysPaid.add(idempotencyKey)
  return { id: `payment of ${idempotencyKey}`, status: PaymentResultStatus.Pending }
}
const isLost: Send = async () => Promise.reject(new Error('the answer was lost'))
const isNotStarted: Send = async () => Promise.reject(new PaymentNotStarted('no balance'))
const isRefusedByHash: Send = async () => Promise.reject(new PaymentHashRegistered('already registered'))
const heldAt =
  (call: HeldCall, then: Send): Send =>
  async (order) => {
    await call.wait()
    return then(order)
  }

const node: PayingNode = {
  payInvoice: async (order) => {
    calls.push('pay')
    return sends.shift()!(order)
  },
  getPayment: () => payment(),
  getSendHtlcState: async () => {
    const found = keysPaid.size > 0 ? { status: htlcStatus } : null
    await lookUp()
    return found
  },
  walletFingerprint: async () => 'wallet-a',
  getOwnInvoiceState: async () => null,
}

const deposit: FromLeg = {
  observe: async () => Observation.locked({ units: 10_030n, refundOpensAt: t(REFUND_OPENS_AT), reference: ref('a:0') }),
  settlement: { kind: SettlementKind.ByClaim, settle: () => moves.shift()!() },
  depositReturn: {
    kind: DepositReturnKind.ByUs,
    refund: async () => (calls.push('hand back'), moves.shift()!()),
  },
  closeDeposit: async () => {},
}

const invoices = {
  of: async () => {
    const { invoice, idempotencyKey, paymentBackend, paymentWallet } = await store.get(ID)
    const startedOn = { backend: paymentBackend, wallet: paymentWallet }
    return { invoice, idempotencyKey, startedOn, blocks: BLOCKS, quotedRoutingFeeSats: null }
  },
}

const advanceAt = (at: number) => {
  now = at
  return service.advance(ID, t(at))
}
const row = () => store.get(ID)
/** The deposit is adopted and the first send's answer is lost, so only the hash can say what came of it. */
const paying = async (): Promise<void> => {
  sends = [isLost]
  await advanceAt(FIRST_SEND_AT)
  await expect(advanceAt(FIRST_SEND_AT)).rejects.toThrow('the answer was lost')
  calls = []
}

beforeEach(async () => {
  now = QUOTED_AT
  keysPaid = new Set()
  calls = []
  moves = []
  htlcStatus = SendHtlcStatus.Committed
  payment = async () => ({ id: 'payment', status: PaymentResultStatus.Pending })
  lookUp = async () => {}
  const driver = betterSqliteDriver(':memory:')
  store = await SwapStore.open(driver, () => now)
  await store.insertQuote({
    id: ID,
    invoice: 'lnbcrt100u1...',
    paymentHash: HASH,
    amountSats: 10_030,
    invoiceExpiresAt: REFUND_OPENS_AT,
    quotedRefundDeadline: REFUND_OPENS_AT,
    refundLocktime: REFUND_OPENS_AT,
    senderPubkey: '22'.repeat(32),
    receiverPubkey: '33'.repeat(32),
    serverPubkey: '44'.repeat(32),
    claimDelay: 512,
    refundDelay: 1_024,
    refundWithoutReceiverDelay: 1_536,
    pkScript: '66'.repeat(34),
    lockupAddress: 'tark1lockup',
    nonInteractiveParameters: true,
  })
  const swaps = new LightningSendRepository(
    driver,
    () => t(now),
    () => 10_000,
    async () => ({ backend: null, wallet: 'wallet-a' }),
  )
  const legs = { from: deposit, to: new ToLightningPayment(node, invoices) }
  service = new SwapService([new RouteLegs(LIGHTNING_SEND, legs, NO_GATES)], swaps)
})

afterEach(() => store.close())

describe('a Lightning payment sent again by one pass while another looks at the swap', () => {
  it('is not refused by a pass whose own send would not start', async () => {
    await paying()
    const inFlight = new HeldCall()
    sends = [heldAt(inFlight, lands), isNotStarted]
    const first = advanceAt(RESEND_AT)
    await inFlight.reached

    await advanceAt(RESEND_AT + 1)
    inFlight.release()
    await Promise.allSettled([first])

    expect(calls).toEqual(['pay'])
    expect(await row()).toMatchObject({ state: 'paid', paymentId: `payment of swap-${HASH}`, refundOutcome: null })
  })

  it('is not refused by a pass that finds the time to pay has run out', async () => {
    await paying()
    const inFlight = new HeldCall()
    sends = [heldAt(inFlight, lands)]
    const first = advanceAt(LAST_SEND_AT)
    await inFlight.reached

    await advanceAt(LAST_SEND_AT + 1)
    inFlight.release()
    await Promise.allSettled([first])

    expect(calls).toEqual(['pay'])
    expect(await row()).toMatchObject({ state: 'paid', refundOutcome: null })
  })

  it('is sent by one of two passes that both found it never left', async () => {
    await paying()
    const asked = new HeldCall()
    lookUp = () => asked.wait()
    const slow = advanceAt(RESEND_AT)
    await asked.reached
    lookUp = async () => {}
    const inFlight = new HeldCall()
    sends = [heldAt(inFlight, lands), isNotStarted]
    const first = advanceAt(RESEND_AT)
    await inFlight.reached

    asked.release()
    const [lost] = await Promise.allSettled([slow])
    inFlight.release()
    await Promise.allSettled([first])

    expect(calls).toEqual(['pay'])
    expect(lost).toMatchObject({ status: 'rejected', reason: expect.any(StaleSwap) })
    expect(await row()).toMatchObject({ state: 'paid', refundOutcome: null })
  })

  it('is paid once when it is sent again after a call that hangs past its minute: the key is the same', async () => {
    await paying()
    const hanging = new HeldCall()
    sends = [heldAt(hanging, lands), lands]
    const first = advanceAt(RESEND_AT)
    await hanging.reached
    await advanceAt(RESEND_AT + 61)
    hanging.release()

    await expect(first).rejects.toBeInstanceOf(StaleSwap)
    expect([calls, keysPaid.size]).toEqual([['pay', 'pay'], 1])
    expect(await row()).toMatchObject({ state: 'paid', paymentId: `payment of swap-${HASH}` })
  })
})

describe('a Lightning payment whose answer is lost every time', () => {
  /** One pass every ten seconds from the first send, until the swap ends. */
  const advanceUntilOver = async (send: Send): Promise<void> => {
    await paying()
    for (let at = FIRST_SEND_AT; at <= REFUND_OPENS_AT; at += 10) {
      sends = [send]
      await advanceAt(at).catch(() => undefined)
      if ((await row()).state !== 'paying') {
        return
      }
    }
  }

  it('is sent once a minute at most, and refused once the time to pay has run out', async () => {
    await advanceUntilOver(isLost)
    const resends = calls.filter((call) => call === 'pay').length
    expect((await row()).state).toBe('refused')
    expect(resends).toBeLessThanOrEqual((LAST_SEND_AT - FIRST_SEND_AT) / 60)
    expect(now - LAST_SEND_AT).toBeLessThanOrEqual(70)
  })

  it('is left to a person an hour after the first send when the node keeps refusing the hash', async () => {
    await advanceUntilOver(isRefusedByHash)
    expect((await row()).state).toBe('stuck')
    expect(now - FIRST_SEND_AT).toBeGreaterThanOrEqual(3_600)
    expect(now - FIRST_SEND_AT).toBeLessThanOrEqual(3_670)
    expect(calls).not.toContain('hand back')
  })
})

describe('a deposit two passes move at once', () => {
  const isSpent: Move = async () => Transfer.blocked(Reason.unexpectedError('the outputs are spent'))
  /** One pass moves the deposit and waits for the answer while another finds it spent. */
  const moveTwice = async (txid: string) => {
    const answer = new HeldCall()
    const moved: Move = async () => {
      await answer.wait()
      return Transfer.final(ref(txid))
    }
    moves = [moved, isSpent]
    const first = advanceAt(RESEND_AT)
    await answer.reached
    await advanceAt(RESEND_AT)
    expect((await row()).state).toBe('stuck')
    answer.release()
    const [lost] = await Promise.allSettled([first])
    return lost
  }

  beforeEach(async () => {
    sends = [lands]
    await advanceAt(FIRST_SEND_AT)
    await advanceAt(FIRST_SEND_AT)
  })

  it('is on record as claimed by the pass that claimed it', async () => {
    payment = async () => ({ id: 'payment', status: PaymentResultStatus.Succeeded, preimage: SECRET })
    await advanceAt(FIRST_SEND_AT)
    const lost = await moveTwice('claim-tx')
    expect(await row()).toMatchObject({ state: 'claimed', claimArkTxid: 'claim-tx' })
    expect(lost).toMatchObject({ status: 'rejected', reason: expect.any(StaleSwap) })
  })

  it('is on record as handed back by the pass that handed it back', async () => {
    payment = async () => ({ id: 'payment', status: PaymentResultStatus.Failed, evidence: PaymentEvidence.Terminal })
    htlcStatus = SendHtlcStatus.Returned
    const lost = await moveTwice('refund-tx')
    expect(await row()).toMatchObject({ refundOutcome: 'pushed', refundArkTxid: 'refund-tx' })
    expect(lost).toMatchObject({ status: 'rejected', reason: expect.any(StaleSwap) })
  })
})
