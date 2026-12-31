import type { Bounds } from './advanceDifference.support.js'

/** What each class of this route may explain: what 100,000 random scenarios showed, read through by hand. */
export const BOUNDS: Readonly<Record<string, Bounds>> = {
  'a fill not yet submitted on a row that names a fill transaction is parked, not walked back': {
    columns: ['failureReason', 'fillPhase', 'state', 'updatedAt'],
    ends: { funded: ['filling', 'stuck'], refused: ['stuck'] },
    onlyModelSends: [],
    onlyTodaySends: [],
  },
  'a fill the server did not take: taken back and the pass throws, where production notes it and goes on': {
    columns: [],
    ends: { funded: ['funded'] },
    onlyModelSends: [],
    onlyTodaySends: [],
  },
  'a short deposit is refused when it is first seen: today records it as funded and refuses it a pass later': {
    columns: ['failureReason', 'state'],
    ends: { funded: ['refused'] },
    onlyModelSends: [],
    onlyTodaySends: [],
  },
  'another deposit seen on a pass that does not fill is put on record at once, not when the fill starts': {
    columns: ['depositTxid', 'depositVout', 'updatedAt'],
    ends: { funded: ['funded'], refused: ['refused'] },
    onlyModelSends: [],
    onlyTodaySends: [],
  },
  'the inventory is short and something else stops the fill too: named by the inventory, recorded first': {
    columns: ['depositTxid', 'depositVout', 'failureReason'],
    ends: { refused: ['refused'] },
    onlyModelSends: [],
    onlyTodaySends: [],
  },
}
