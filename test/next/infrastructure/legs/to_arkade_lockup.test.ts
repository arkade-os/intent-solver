import { Reference } from '@arkade-os/solver-next/domain/swap/leg.js'
import { Fill, FillKind, Transfer, TransferKind } from '@arkade-os/solver-next/ports/leg.js'
import { Binding } from '@arkade-os/solver-next/domain/swap/binding.js'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { hex } from '@scure/base'
import { beforeEach, describe, expect, it } from 'vitest'
import { ToArkadeLockup } from '@arkade-os/solver-next/infrastructure/legs/to_arkade_lockup.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import type { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import type { ArkadeLockups, LockupContract, LockupOutpoint } from '@arkade-os/solver-next/ports/arkade.js'
import { Duration } from '@arkade-os/solver-next/domain/shared/time.js'
import { btc, d, quoted, ref, SECRET, t } from '../../domain/support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

const PAYOUT = 4_950
const HASH = Hashlock.ofPreimage(SECRET)
const WRONG_PREIMAGE = '22'.repeat(32)

const CONTRACT: LockupContract = {
  id: SwapId.of('swap-1'),
  paymentHash: HASH,
  outputScript: OutputScript.of('5120aa'),
  lockupAddress: 'tark1lockup',
  payoutAddress: 'tark1payout',
  payoutSats: PAYOUT,
  claimPacket: null,
  refundLocktime: 9_000,
  claimDelay: 512,
  refundDelay: 1_024,
  refundWithoutReceiverDelay: 1_536,
  receiverPubkey: '02',
  receiverScript: OutputScript.of('51'),
  operatorPubkey: '04',
  emulatorPubkey: '05',
  clientRefundPubkey: '03',
  refundScript: OutputScript.of('52'),
  nonInteractiveParameters: true,
}

// Arkade as the leg sees it. A test sets what the indexer shows and what the wallet answers.
interface World {
  history: LockupOutpoint[]
  /** The outpoint whose claim reveals a preimage, and which one. */
  claimedOn: string | null
  revealed: string
  lostRefund: Txid | null
  refundOpen: boolean
  fund: () => Promise<Txid | null>
  refund: () => Promise<Txid>
  /** Outputs a refund leaves where they are. */
  leftOut: string[]
  refunded: string[][]
  reads: string[]
  searched: string[]
}

let world: World
let lockup: ToArkadeLockup

const output = (txid: string, value = PAYOUT, flags: Partial<LockupOutpoint> = {}): LockupOutpoint => ({
  txid: Txid.of(txid),
  vout: 0,
  value,
  spent: false,
  unrolled: false,
  ...flags,
})

const spentPayout = (): LockupOutpoint => output('pay', PAYOUT, { spent: true })
const spentAndUnrolledPayout = (): LockupOutpoint => output('pay', PAYOUT, { spent: true, unrolled: true })

const arkade = (): ArkadeLockups => ({
  canRefundUnrolled: true,
  spendable: async () => (world.reads.push('spendable'), world.history.filter((o) => !o.spent && !o.unrolled)),
  history: async () => (world.reads.push('history'), world.history),
  claimPreimage: async (_contract, outpoints) => {
    world.reads.push('claimPreimage')
    world.searched = outpoints.map((o) => `${o.txid}:${o.vout}`)
    return world.searched.includes(world.claimedOn ?? '') ? hex.decode(world.revealed) : null
  },
  fund: () => world.fund(),
  refund: async (_contract, outputs) => {
    world.refunded.push(outputs.map((o) => `${o.txid}:${o.vout}`))
    return { txid: await world.refund(), spent: outputs.filter((o) => !world.leftOut.includes(o.txid)) }
  },
  finalizePendingRefund: async () => world.lostRefund,
  isRefundOpen: async () => world.refundOpen,
  refundOpensAt: async () => t(CONTRACT.refundLocktime),
  unilateralRefundDelay: () => d(1_536),
})

const armed = (): Swap =>
  quoted({
    binding: Binding.hashlock(HASH),
    from: { rail: 'lightning', amount: btc(5_000n), contract: 'lightning', version: null },
    to: { rail: 'arkade', amount: btc(BigInt(PAYOUT)), contract: 'vhtlc', version: null },
  }).record('from', { state: 'locked', units: 5_000n, reference: ref(HASH), refundOpensAt: t(8_000) }, t(1_001))
const filling = (sentTx?: string): Swap => armed().startFill(t(1_002), sentTx === undefined ? undefined : ref(sentTx))
const lockedAt = (outpoint: string): Swap =>
  filling().record('to', { state: 'locked', reference: ref(outpoint) }, t(1_003))
const toLocked = (outpoint = 'pay:0'): Swap => lockedAt(outpoint)
const refunding = (refundTx?: string): Swap =>
  toLocked().startRefund(t(1_010), refundTx === undefined ? undefined : ref(refundTx))

const NOT_FUNDED = { status: 'not_funded', outpoint: null, preimage: null, refundTx: null }
const at = (status: string, outpoint = 'pay:0', extra: object = {}) => ({
  status,
  outpoint,
  preimage: null,
  refundTx: null,
  ...extra,
})

beforeEach(() => {
  world = {
    history: [],
    claimedOn: null,
    revealed: SECRET,
    lostRefund: null,
    refundOpen: false,
    fund: async () => Txid.of('pay'),
    refund: async () => Txid.of('refund-tx'),
    leftOut: [],
    refunded: [],
    reads: [],
    searched: [],
  }
  lockup = new ToArkadeLockup({ contract: async () => CONTRACT }, arkade())
})

describe('our lockup on Arkade: its state', () => {
  it('is not funded while nothing of ours is at the script', async () => {
    expect(await lockup.read(armed())).toEqual(NOT_FUNDED)
    expect(await lockup.read(filling())).toEqual(NOT_FUNDED)
  })

  it('takes an output of exactly the payout as ours, and ignores dust sent to the address', async () => {
    world.history = [output('dust', 330), output('pay')]
    expect(await lockup.read(armed())).toEqual(at('funded'))
    world.history = [output('dust', 330)]
    expect(await lockup.read(armed())).toEqual(NOT_FUNDED)
  })

  it('still finds a fill that was already claimed, so it is not sent again', async () => {
    world.history = [spentPayout()]
    world.claimedOn = 'pay:0'
    expect(await lockup.read(armed())).toEqual(at('claimed', 'pay:0', { preimage: SECRET }))
  })

  it('prefers the unspent output when the fill went out twice', async () => {
    world.history = [output('first', PAYOUT, { spent: true }), output('second')]
    expect(await lockup.read(armed())).toEqual(at('funded', 'second:0'))
  })

  it('finds the output of a fill whose transaction was just sent', async () => {
    world.history = [output('other'), output('pay')]
    expect(await lockup.read(filling('pay'))).toEqual(at('funded'))
  })

  it('is funded while our recorded output is still there', async () => {
    world.history = [output('pay'), output('dust', 330)]
    expect(await lockup.read(toLocked())).toEqual(at('funded'))
  })

  it('reads the preimage from a claim of a sibling output', async () => {
    world.history = [output('pay'), output('sibling', PAYOUT, { spent: true })]
    world.claimedOn = 'sibling:0'
    expect(await lockup.read(refunding())).toEqual(at('claimed', 'pay:0', { preimage: SECRET }))
  })

  it('searches our own output even when the indexer does not list it yet', async () => {
    world.history = [output('dust', 330)]
    world.claimedOn = 'pay:0'
    expect(await lockup.read(refunding())).toEqual(at('claimed', 'pay:0', { preimage: SECRET }))
    expect(world.searched).toEqual(['dust:0', 'pay:0'])
  })

  it("stops on a claim that reveals anything but this swap's preimage: nothing may act on that", async () => {
    world.history = [spentPayout()]
    world.claimedOn = 'pay:0'
    for (const revealed of [WRONG_PREIMAGE, '11'.repeat(31), '11'.repeat(33)]) {
      world.revealed = revealed
      await expect(lockup.read(toLocked())).rejects.toThrow('does not open the hashlock')
    }
  })

  it('asks about our own output, not the script: dust does not make a spent fill look funded', async () => {
    world.history = [spentPayout(), output('dust', 330)]
    expect(await lockup.read(toLocked())).toEqual(at('gone'))
  })

  it('is gone, not funded, when its batch expired: neither spent nor spendable', async () => {
    const arkadeWithExpiredBatch = { ...arkade(), spendable: async () => [] }
    world.history = [output('pay')]
    const expired = new ToArkadeLockup({ contract: async () => CONTRACT }, arkadeWithExpiredBatch)
    expect(await expired.read(toLocked())).toEqual(at('gone'))
  })

  it('is refunded once the wallet proves our refund spent the output, and not before', async () => {
    world.history = [output('pay')]
    expect(await lockup.read(refunding('refund-tx'))).toEqual(at('funded'))
    world.history = [spentPayout()]
    world.lostRefund = Txid.of('refund-tx')
    expect(await lockup.read(refunding('refund-tx'))).toEqual(at('refunded', 'pay:0', { refundTx: 'refund-tx' }))
  })

  it('does not take a refund id on record as proof: a refund by hand may have swept dust while a claim took ours', async () => {
    world.history = [spentPayout()]
    expect(await lockup.read(refunding('dust-refund'))).toEqual(at('gone'))
    // The claim becomes readable a moment later, and the swap is still there to settle on it.
    world.claimedOn = 'pay:0'
    expect((await lockup.read(refunding('dust-refund'))).status).toBe('claimed')
  })

  it('is not refunded by a refund on record alone: it may have swept only dust', async () => {
    const expiredBatch = new ToArkadeLockup(
      { contract: async () => CONTRACT },
      { ...arkade(), spendable: async () => [] },
    )
    world.history = [output('pay'), output('dust', 330, { spent: true })]
    expect(await expiredBatch.read(refunding('dust-refund'))).toEqual(at('gone'))
    world.history = [output('dust', 330, { spent: true })]
    expect(await expiredBatch.read(refunding('dust-refund'))).toEqual(at('gone'))
  })

  it('is gone, not funded, when only dust is spendable and our output is not listed', async () => {
    world.history = [output('dust', 330)]
    expect(await lockup.read(toLocked())).toEqual(at('gone'))
  })

  it('finishes a refund whose answer was lost, only while refunding', async () => {
    world.history = [spentPayout()]
    world.lostRefund = Txid.of('refund-tx')
    expect(await lockup.read(refunding())).toEqual(at('refunded', 'pay:0', { refundTx: 'refund-tx' }))
    expect(await lockup.read(toLocked())).toEqual(at('gone'))
  })

  it('finishes a lost refund while the indexer does not list our output yet, but not for one in an expired batch', async () => {
    world.lostRefund = Txid.of('refund-tx')
    world.history = []
    expect(await lockup.read(refunding())).toEqual(at('refunded', 'pay:0', { refundTx: 'refund-tx' }))
    const expiredBatch = new ToArkadeLockup(
      { contract: async () => CONTRACT },
      { ...arkade(), spendable: async () => [] },
    )
    world.history = [output('pay')]
    expect(await expiredBatch.read(refunding())).toEqual(at('gone'))
  })

  it('lets a claim win over a refund that was recorded', async () => {
    world.history = [spentPayout()]
    world.claimedOn = 'pay:0'
    expect((await lockup.read(refunding('refund-tx'))).status).toBe('claimed')
  })

  it('shows a claim made on Bitcoin after the lockup was unrolled, and tells the reader which outputs were', async () => {
    world.history = [spentAndUnrolledPayout()]
    world.claimedOn = 'pay:0'
    const unrolledSeen: (boolean | undefined)[] = []
    const watching = new ToArkadeLockup(
      { contract: async () => CONTRACT },
      {
        ...arkade(),
        claimPreimage: async (contract, outpoints) => {
          unrolledSeen.push(...outpoints.map((o) => o.unrolled))
          return arkade().claimPreimage(contract, outpoints)
        },
      },
    )
    expect((await watching.read(refunding())).status).toBe('claimed')
    expect(unrolledSeen).toEqual([true])
  })

  it('is unrolled when a unilateral exit took it onto Bitcoin, whatever the spendable read says', async () => {
    world.history = [output('pay', PAYOUT, { unrolled: true })]
    expect(await lockup.read(refunding())).toEqual(at('unrolled'))
    world.history = [spentAndUnrolledPayout()]
    expect(await lockup.read(refunding('refund-tx'))).toEqual(at('unrolled'))
  })

  it('takes our output as unrolled when the history lists it twice and only one listing says so', async () => {
    world.history = [output('pay', PAYOUT), spentAndUnrolledPayout()]
    expect(await lockup.read(refunding())).toEqual(at('unrolled'))
  })

  it('judges an unrolled lockup like any other where it cannot be refunded on Bitcoin', async () => {
    const cannot = new ToArkadeLockup({ contract: async () => CONTRACT }, { ...arkade(), canRefundUnrolled: false })
    world.history = [spentAndUnrolledPayout()]
    expect(await cannot.read(refunding())).toEqual(at('gone'))
    world.lostRefund = Txid.of('refund-tx')
    expect(await cannot.read(refunding())).toEqual(at('refunded', 'pay:0', { refundTx: 'refund-tx' }))
  })

  it('looks for a claim before a refund once the refund is open, even while our output is still there', async () => {
    world.history = [output('pay')]
    world.claimedOn = 'pay:0'
    world.refundOpen = true
    expect((await lockup.read(toLocked())).status).toBe('claimed')
  })

  it('shows a claim even when it cannot learn whether the refund is open', async () => {
    world.history = [spentPayout()]
    world.claimedOn = 'pay:0'
    const noChainTip = new ToArkadeLockup(
      { contract: async () => CONTRACT },
      {
        ...arkade(),
        isRefundOpen: async () => {
          throw new Error('no chain tip')
        },
      },
    )
    expect((await noChainTip.read(toLocked())).status).toBe('claimed')
    world.history = [output('pay')]
    world.claimedOn = null
    world.reads = []
    expect(await noChainTip.read(toLocked())).toEqual(at('funded'))
    expect(world.reads).toEqual(['spendable', 'history', 'claimPreimage'])
  })

  it('tells outputs of one transaction apart, and takes no output larger than the payout', async () => {
    world.history = [output('pay', PAYOUT, { vout: 0, spent: true }), output('pay', PAYOUT, { vout: 3 })]
    expect(await lockup.read(toLocked('pay:3'))).toEqual(at('funded', 'pay:3'))
    expect((await lockup.read(toLocked('pay:0'))).status).toBe('gone')
    world.history = [output('big', PAYOUT + 1)]
    expect(await lockup.read(armed())).toEqual(NOT_FUNDED)
  })

  it('falls back to an exact output when the transaction it sent is not listed', async () => {
    world.history = [output('older')]
    expect(await lockup.read(filling('pay'))).toEqual(at('funded', 'older:0'))
  })

  it('refuses a swap that is locked or refunding with no outpoint on record, and a reference that is not one', async () => {
    const bare = lockedAt('pay')
    await expect(lockup.read(bare)).rejects.toThrow('with no funded outpoint recorded')
    await expect(lockup.refund(bare.startRefund(t(1_010)), t(1_020))).rejects.toThrow(
      'with no funded outpoint recorded',
    )
    for (const odd of ['pay:', 'pay:x', 'pay:0:7', 'pay:00', ':0']) {
      await expect(lockup.read(lockedAt(odd)), odd).rejects.toThrow('not an outpoint')
    }
  })
})

describe('our lockup on Arkade: how much it reads', () => {
  it('makes one read while nothing was filled', async () => {
    await lockup.read(armed())
    expect(world.reads).toEqual(['history'])
  })

  it('makes one read to adopt an untouched fill', async () => {
    world.history = [output('pay')]
    await lockup.read(armed())
    await lockup.read(filling('pay'))
    expect(world.reads).toEqual(['history', 'history'])
  })

  it('reads the spendable list once, late, for an output the history calls unspent', async () => {
    world.history = [output('pay')]
    await lockup.read(refunding())
    expect(world.reads).toEqual(['history', 'claimPreimage', 'spendable'])
  })

  it('makes one read while the fill waits for the client', async () => {
    world.history = [output('pay')]
    await lockup.read(toLocked())
    expect(world.reads).toEqual(['spendable'])
  })

  it('reads the rest only once our output is gone, and the spendable list only once', async () => {
    world.history = [spentPayout()]
    world.claimedOn = 'pay:0'
    await lockup.read(toLocked())
    expect(world.reads).toEqual(['spendable', 'history', 'claimPreimage'])
  })
})

describe('our lockup on Arkade: funding and refunding', () => {
  it('funds and gives the transaction', async () => {
    expect(await lockup.fill(armed())).toEqual(Fill.sent(Reference.of('pay')))
  })

  it('defers the fill only when the wallet is certain nothing left it, and passes on any other failure', async () => {
    world.fund = async () => null
    expect((await lockup.fill(armed())).kind).toBe(FillKind.Deferred)
    world.fund = async () => {
      throw new Error('arkd timed out')
    }
    await expect(lockup.fill(armed())).rejects.toThrow('arkd timed out')
  })

  it('refunds everything spendable at the script', async () => {
    world.history = [output('pay'), output('dust', 330)]
    expect(await lockup.refund(refunding(), t(1_020))).toEqual(Transfer.final(Reference.of('refund-tx')))
    expect(world.refunded).toEqual([['pay:0', 'dust:0']])
  })

  it('is not over while the refund left our output where it is', async () => {
    world.history = [output('pay'), output('dust', 330)]
    world.leftOut = ['pay']
    expect(await lockup.refund(refunding(), t(1_020))).toEqual(Transfer.partial(Reference.of('refund-tx')))
  })

  it('sends no refund when our own output is not there, even with dust at the address', async () => {
    expect((await lockup.refund(refunding(), t(1_020))).kind).toBe(TransferKind.NotSent)
    world.history = [spentPayout(), output('dust', 330)]
    expect((await lockup.refund(refunding(), t(1_020))).kind).toBe(TransferKind.NotSent)
    expect(world.refunded).toEqual([])
  })

  it('leaves an unrolled lockup to a person, as its refund is a spend on Bitcoin', async () => {
    world.history = [output('pay', PAYOUT, { unrolled: true })]
    const blocked = await lockup.refund(refunding(), t(1_020))
    expect(blocked).toMatchObject({ kind: TransferKind.Blocked, reason: { code: 'lockup_unrolled' } })
    expect(world.refunded).toEqual([])
  })

  it('passes on the words of a server that refuses the refund', async () => {
    world.history = [output('pay')]
    world.refund = async () => {
      throw new Error('arkd refused to co-sign')
    }
    await expect(lockup.refund(refunding(), t(1_020))).rejects.toThrow('arkd refused to co-sign')
  })

  it('leaves a refund that has failed for six hours to a person, with what can be done without the server', async () => {
    world.history = [output('pay')]
    world.refund = async () => {
      throw new Error('arkd refused to co-sign')
    }
    const sixHoursOn = t(1_010 + 6 * 3_600)
    await expect(lockup.refund(refunding(), t(1_010 + 6 * 3_600 - 1))).rejects.toThrow('arkd refused to co-sign')
    expect(await lockup.refund(refunding(), sixHoursOn)).toEqual(
      Transfer.blocked(Reason.refundFailing('arkd refused to co-sign')),
    )
  })

  it('shows a fill nobody recorded: an output of the payout at the address of a swap with no funding on record', async () => {
    expect(await lockup.hasUnrecordedFill(armed())).toBe(false)
    world.history = [output('dust', 330)]
    expect(await lockup.hasUnrecordedFill(armed())).toBe(false)
    world.history = [output('stray')]
    expect(await lockup.hasUnrecordedFill(armed())).toBe(true)
    expect(await lockup.hasUnrecordedFill(toLocked('stray:0'))).toBe(false)
  })
})

describe('our lockup on Arkade: what it shows the swap', () => {
  const spent = () => [spentPayout()]

  it('is pending while nothing is there, with when our refund would open and how long refunding alone takes', async () => {
    expect(await lockup.observe(armed(), t(2_000))).toEqual({
      state: 'pending',
      refundOpensAt: t(9_000),
      unilateralRefundAfter: Duration.seconds(1_536),
      sent: 'maybe',
      resend: 'unsafe',
    })
    const lenient = new ToArkadeLockup({ contract: async () => CONTRACT }, arkade(), {
      isUnilateralRefundIgnored: true,
    })
    expect(await lenient.observe(armed(), t(2_000))).toEqual({
      state: 'pending',
      refundOpensAt: t(9_000),
      sent: 'maybe',
      resend: 'unsafe',
    })
  })

  it('shows a fill it finds before the swap has it on record, as locked and nothing more', async () => {
    world.history = spent()
    world.claimedOn = 'pay:0'
    expect(await lockup.observe(armed(), t(2_000))).toEqual({ state: 'locked', reference: 'pay:0' })
  })

  it('is locked until the server says our refund is open, whatever the estimate of when says', async () => {
    world.history = [output('pay')]
    const closed = { state: 'locked', refundOpensAt: t(9_000) }
    expect(await lockup.observe(toLocked(), t(2_000))).toEqual(closed)
    expect(await lockup.observe(toLocked(), t(9_500))).toEqual(closed)
    world.refundOpen = true
    expect(await lockup.observe(toLocked(), t(2_000))).toEqual({ state: 'refundable', refundOpensAt: t(9_000) })
  })

  it('is claimed once the claim shows the preimage', async () => {
    world.history = spent()
    world.claimedOn = 'pay:0'
    expect(await lockup.observe(toLocked(), t(2_000))).toEqual({ state: 'claimed', preimage: SECRET })
  })

  it('is refunded only for a refund we started and the wallet proves', async () => {
    world.history = spent()
    expect(await lockup.observe(refunding('refund-tx'), t(1_100))).toEqual({ state: 'unknown' })
    world.lostRefund = Txid.of('refund-tx')
    expect(await lockup.observe(refunding('refund-tx'), t(2_000))).toEqual({
      state: 'refunded',
      reference: 'refund-tx',
    })
  })

  it('says nothing about an output that is gone until the grace is over and the hold can no longer be settled', async () => {
    world.history = spent()
    expect(await lockup.observe(refunding(), t(1_100))).toEqual({ state: 'unknown' })
    expect(await lockup.observe(refunding(), t(7_999))).toEqual({ state: 'unknown' })
    expect(await lockup.observe(refunding(), t(8_000))).toEqual({
      state: 'unusable',
      reason: Reason.of(ReasonCode.FundedOutputGone),
      sent: 'maybe',
    })
  })

  it('is unusable when the swap says it was filled and no outpoint is on record', async () => {
    expect(await lockup.observe(lockedAt('pay'), t(2_000))).toEqual({
      state: 'unusable',
      reason: Reason.noFundedOutpoint({ isRefunding: false }),
      sent: 'maybe',
    })
    expect(world.reads).toEqual([])
  })
})
