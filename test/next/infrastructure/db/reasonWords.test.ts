import { describe, expect, it } from 'vitest'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import {
  ONCHAIN_SEND_ROW_WORDS,
  ONCHAIN_SEND_STEP_WORDS,
  onchainSendReasonOf,
} from '@arkade-os/solver-next/infrastructure/db/onchain_send_reasons.js'
import {
  MODEL_WORDS,
  modelReasonOf,
  modelWords,
  wordsOf,
} from '@arkade-os/solver-next/infrastructure/db/reason_words.js'
import {
  LIGHTNING_RECEIVE_WORDS,
  lightningReceiveReasonOf,
  lightningReceiveWords,
} from '@arkade-os/solver-next/infrastructure/db/lightning_receive_reasons.js'
import {
  LIGHTNING_SEND_WORDS,
  lightningSendReasonOf,
  lightningSendWords,
} from '@arkade-os/solver-next/infrastructure/db/lightning_send_reasons.js'

const ROW = { amountUnits: 10_030n, rowState: 'awaiting_claim' }
const onchainRowWords = (reason: Reason): string => wordsOf(ONCHAIN_SEND_ROW_WORDS, reason, ROW)
const receiveRowWords = (reason: Reason): string => lightningReceiveWords(reason, { isArmed: true })
const fixedTexts = (table: object): string[] =>
  Object.values(table).filter((words): words is string => typeof words === 'string')

describe('the words of a reason', () => {
  const failed = Reason.of(ReasonCode.PaymentFailed)

  it('are the ones each route already writes', () => {
    expect(modelWords(Reason.of(ReasonCode.QuoteExpired))).toBe('quote_expired')
    expect(lightningSendWords(Reason.of(ReasonCode.QuoteExpired))).toBe('refused to pay: invoice_expired')
    expect(lightningSendWords(failed)).toBe('lightning payment failed terminally; client refunded')
    expect(onchainRowWords(Reason.of(ReasonCode.KeyRotated))).toContain('refusing to fund')
    expect(onchainRowWords(Reason.of(ReasonCode.LockupArrivedLate))).toBe('lockup timeout with partial 10030 sats')
    expect(onchainRowWords(Reason.of(ReasonCode.NoFundingOutpoint))).toBe(
      'awaiting_claim state with no funding txid/vout',
    )
  })

  it('put a reason after the one it follows', () => {
    const notReturned = Reason.depositNotReturned(failed)
    const settleFailed = Reason.settleFailedRefundOpen(Reason.unexpectedError('server down'))
    expect(modelWords(notReturned)).toBe('lightning payment failed terminally; the deposit was not handed back')
    expect(lightningSendWords(notReturned)).toBe('lightning payment failed terminally; the refund did not land')
    expect(lightningSendWords(settleFailed)).toBe('claim failing past the refund deadline: server down')
    expect(onchainRowWords(settleFailed)).toBe('claim failing past the refund deadline: server down')
  })

  it('tell the planner the figures the onchain row still leaves out', () => {
    const short = Reason.depositNotLocked(4_000n, 10_030n)
    expect(wordsOf(ONCHAIN_SEND_STEP_WORDS, short, ROW)).toBe(
      'lockup holds 4000 of 10030 sats at funding: unrolled, swept or spent',
    )
    expect(onchainRowWords(short)).toBe('deposit_not_locked')
  })
})

describe('a reason read back from a row', () => {
  it.each([
    ['send_swap', LIGHTNING_SEND_WORDS, lightningSendReasonOf, lightningSendWords],
    ['send_onchain_swap', ONCHAIN_SEND_ROW_WORDS, onchainSendReasonOf, onchainRowWords],
    ['receive_swap', LIGHTNING_RECEIVE_WORDS, lightningReceiveReasonOf, receiveRowWords],
    ['the model', MODEL_WORDS, modelReasonOf, modelWords],
  ] as const)(
    'is the code of every fixed text %s writes, and words it the same again',
    (_route, table, read, words) => {
      for (const text of fixedTexts(table)) {
        const reason = read(text)
        expect([reason.code, words(reason)], text).toEqual([expect.not.stringMatching('legacy_unmapped'), text])
      }
    },
  )

  it('takes the reason a text follows apart, and puts it together the same', () => {
    const notReturned = lightningSendReasonOf('lightning payment failed terminally; the refund did not land')
    expect(notReturned).toEqual(Reason.depositNotReturned(Reason.of(ReasonCode.PaymentFailed)))
    for (const text of ['made up; the refund did not land', 'claim failing past the refund deadline: server down']) {
      expect(lightningSendWords(lightningSendReasonOf(text))).toBe(text)
    }
    const settleFailed = onchainSendReasonOf('claim failing past the refund deadline: server down')
    expect([settleFailed.code, onchainRowWords(settleFailed)]).toEqual([
      'settle_failed_refund_open',
      'claim failing past the refund deadline: server down',
    ])
  })

  it('words an expired invoice of a receive by whether it was ever paid into', () => {
    const expired = Reason.of(ReasonCode.QuoteExpired)
    expect(lightningReceiveWords(expired, { isArmed: false })).toBe('invoice expired before it was ever armed')
    expect(lightningReceiveWords(expired, { isArmed: true })).toBe('refused to fund: invoice_expired')
    for (const text of ['settle failing past E: node down', 'refund failing past the refund deadline: no — exit']) {
      expect(receiveRowWords(lightningReceiveReasonOf(text))).toBe(text)
    }
  })

  it('keeps any other text byte for byte', () => {
    const text = 'lockup timeout with partial 4000 sats — written by hand '
    for (const [read, words] of [
      [lightningSendReasonOf, lightningSendWords],
      [onchainSendReasonOf, onchainRowWords],
    ] as const) {
      expect(read(text)).toEqual(Reason.legacyUnmapped(text))
      expect(words(read(text))).toBe(text)
    }
  })
})
