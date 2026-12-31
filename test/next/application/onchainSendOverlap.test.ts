import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { OnchainSendSwapStore } from '@arkade-os/solver-corridors/db/onchainSwaps.js'
import { NO_GATES, RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { SwapService } from '@arkade-os/solver-next/application/swap_service.js'
import { BoardingExitDelay } from '@arkade-os/solver-next/domain/contract/onchain_boarding_delay.js'
import { StaleSwap } from '@arkade-os/solver-next/domain/shared/error.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import { ONCHAIN_SEND } from '@arkade-os/solver-next/domain/swap/routes.js'
import { OnchainSendRepository } from '@arkade-os/solver-next/infrastructure/db/onchain_send_repository.js'
import { ToOnchainHtlc } from '@arkade-os/solver-next/infrastructure/legs/to_onchain_htlc.js'
import { DepositReturnKind, SettlementKind, Transfer, type FromLeg } from '@arkade-os/solver-next/ports/leg.js'
import {
  TxOutcome,
  type PayoutChain,
  type PayoutHtlc,
  type PayoutSends,
  type PayoutWallet,
} from '@arkade-os/solver-next/ports/onchain.js'
import { ref, SECRET, t, rate } from '../domain/support.js'
import { HeldCall } from './heldCall.support.js'
import { onchainSendQuote } from './support.js'
import { Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'

const QUOTED_AT = 1_800_000_000
const QUOTE = onchainSendQuote('swap-1', Hashlock.ofPreimage(SECRET), QUOTED_AT)
/** One confirmation and the client's 90 minutes: from here on the HTLC is not funded any more. */
const FUNDING_CLOSES_AT = QUOTE.htlcLocktime - 6_000
const REFUND_OPENS_AT = QUOTE.htlcLocktime + 5_400
const ID = SwapId.of('swap-1')

let now: number
let driver: SqlDriver
let store: OnchainSendSwapStore
let service: SwapService
let mempool: string[]
/** The next broadcast waits here before it is sent. */
let sending: HeldCall[]
/** The next signing fails, or the next broadcast is sent and its answer lost. */
let isSigningDown: boolean
let isAnswerLost: boolean
let afterChainRead: () => Promise<void>
/** Each refund waits here once its fee is chosen. */
let signing: HeldCall[]
let refundsSigned: number

const row = () => store.get(ID)
const advanceAt = (at: number) => {
  now = at
  return service.advance(ID, t(at))
}

const htlc = async (): Promise<PayoutHtlc> => {
  const held = await row()
  return {
    id: SwapId.of(held.id),
    payoutSats: held.payoutSats,
    refundLocktime: t(held.htlcLocktime),
    refundCsvDelay: null,
    minConfirmations: held.minConfirmations,
    funding: held.fundingTxid === null ? null : { txid: Txid.of(held.fundingTxid), vout: held.fundingVout },
    isFundingSigned: held.fundingTx !== null,
    fundingStartedAt: Timestamp.ofUnixSecondsOrNull(held.fundStartedAt),
    fundingConfirmedAt: null,
    isRefundSent: held.onchainRefundTxid !== null,
    depositRefundOpensAt: t(held.refundLocktime),
    depositBatchExpiresAt: null,
  }
}
const outcomeOf = async (txid: string | null) =>
  txid !== null && mempool.includes(txid) ? TxOutcome.Mempool : TxOutcome.Unknown
const chain: PayoutChain = {
  outputsAt: async () => (await afterChainRead(), []),
  spendOf: async () => null,
  fundingOutcome: async () => TxOutcome.Mempool,
  refundOutcome: async () => {
    const { onchainRefundTxid: txid } = await row()
    return { outcome: await outcomeOf(txid), txid: txid === null ? null : Txid.of(txid) }
  },
}
const wallet: PayoutWallet = {
  feeRate: async () => rate(2),
  signFunding: async () => {
    if (isSigningDown) {
      isSigningDown = false
      throw new Error('wallet down')
    }
    return { tx: 'fund', txid: Txid.of('fund'), vout: 0 }
  },
  refundVsize: async () => 100,
  signRefund: async () => {
    refundsSigned += 1
    const txid = Txid.of(`refund-${refundsSigned}`)
    await signing.shift()?.wait()
    return { tx: txid, txid }
  },
  outcome: outcomeOf,
  broadcast: async (tx) => {
    await sending.shift()?.wait()
    mempool.push(tx)
    if (isAnswerLost) {
      isAnswerLost = false
      throw new Error('the answer was lost')
    }
  },
}
const sends: PayoutSends = {
  takeFundLease: () => store.claimFundLease(ID, 'funding_onchain'),
  releaseFundLease: () => store.releaseFundLease(ID),
  signedFunding: async () => {
    const { fundingTx } = await row()
    return fundingTx === null ? null : { tx: fundingTx, txid: Txid.of(fundingTx), vout: 0 }
  },
  saveSignedFunding: (_id, { tx }) => store.recordFundingTx(ID, tx),
  latestRefund: async () => {
    const { onchainRefundTxid: txid, onchainRefundFeeRate: feeRate, onchainRefundBroadcastAt: sentAt } = await row()
    return txid === null
      ? null
      : { txid: Txid.of(txid), feeRate: feeRate === null ? null : rate(feeRate), sentAt: t(sentAt!) }
  },
  saveRefund: async (_id, { txid, feeRate, sentAt }, replaced) => {
    const saved = await driver.run(
      `UPDATE send_onchain_swap
       SET onchain_refund_txid = ?, onchain_refund_fee_rate = ?, onchain_refund_broadcast_at = ?
       WHERE id = ? AND onchain_refund_txid IS ?`,
      [txid, feeRate.toSatsPerVbyte(), sentAt.toUnixSeconds(), ID, replaced?.txid ?? null],
    )
    return saved.changes === 1
  },
}
const deposit: FromLeg = {
  observe: async () =>
    Observation.locked({ units: 10_030n, refundOpensAt: t(QUOTE.refundLocktime), reference: ref('a:0:10030') }),
  settlement: { kind: SettlementKind.ByClaim, settle: async () => Transfer.notSent('nothing to claim yet') },
  depositReturn: { kind: DepositReturnKind.ByUs, refund: async () => Transfer.notSent('nothing to hand back') },
  closeDeposit: async () => {},
}

beforeEach(async () => {
  now = QUOTED_AT
  mempool = []
  sending = []
  isSigningDown = false
  isAnswerLost = false
  afterChainRead = async () => {}
  signing = []
  refundsSigned = 0
  driver = betterSqliteDriver(':memory:')
  store = await OnchainSendSwapStore.open(driver, () => now)
  await store.insertQuote(QUOTE)
  const operator = { boardingExitDelay: async () => BoardingExitDelay.unusable() }
  const legs = { from: deposit, to: new ToOnchainHtlc({ htlc }, chain, wallet, sends, operator) }
  const swaps = new OnchainSendRepository(driver, () => t(now))
  service = new SwapService([new RouteLegs(ONCHAIN_SEND, legs, NO_GATES)], swaps)
  await advanceAt(QUOTED_AT + 1)
})

afterEach(() => store.close())

const held = (): HeldCall => {
  const call = new HeldCall()
  sending.push(call)
  return call
}
const FUNDED = { fundingTxid: 'fund', fundingVout: 0 }

describe('a funding one pass is sending while another looks at the swap', () => {
  it('stays on record with its output when the other pass leaves the swap to a person', async () => {
    await advanceAt(QUOTED_AT + 2)
    const broadcast = held()
    const first = advanceAt(FUNDING_CLOSES_AT - 1)
    await broadcast.reached
    await advanceAt(FUNDING_CLOSES_AT)
    expect((await row()).state).toBe('stuck')

    broadcast.release()
    const [lost] = await Promise.allSettled([first])

    expect(mempool).toEqual(['fund'])
    expect(await row()).toMatchObject(FUNDED)
    expect(lost).toMatchObject({ status: 'rejected', reason: expect.any(StaleSwap) })
  })

  it('is found by the pass after, when it was signed and sent since the other pass read the swap', async () => {
    isSigningDown = true
    await expect(advanceAt(QUOTED_AT + 2)).rejects.toThrow('wallet down')
    const read = new HeldCall()
    afterChainRead = () => read.wait()
    const late = advanceAt(FUNDING_CLOSES_AT)
    await read.reached
    afterChainRead = async () => {}

    await advanceAt(FUNDING_CLOSES_AT - 2)
    isAnswerLost = true
    await expect(advanceAt(FUNDING_CLOSES_AT - 1)).rejects.toThrow('the answer was lost')
    read.release()
    const [lost] = await Promise.allSettled([late])
    await advanceAt(FUNDING_CLOSES_AT + 1)

    expect(await row()).toMatchObject({ state: 'awaiting_claim', ...FUNDED })
    expect(lost).toMatchObject({ status: 'rejected', reason: expect.any(StaleSwap) })
  })
})

describe('a refund of our HTLC that two passes mean to send at once', () => {
  it('is signed by both and sent by the one that got it on record', async () => {
    await advanceAt(QUOTED_AT + 2)
    await advanceAt(QUOTED_AT + 3)
    await advanceAt(QUOTED_AT + 4)
    const [one, other] = [new HeldCall(), new HeldCall()]
    signing = [one, other]
    const passes = [advanceAt(REFUND_OPENS_AT)]
    await one.reached
    passes.push(advanceAt(REFUND_OPENS_AT))
    await other.reached

    one.release()
    other.release()
    const outcomes = await Promise.allSettled(passes)

    const { onchainRefundTxid } = await row()
    expect(mempool).toEqual(['fund', onchainRefundTxid])
    expect(outcomes.filter(({ status }) => status === 'rejected')).toMatchObject([{ reason: expect.any(StaleSwap) }])
  })
})
