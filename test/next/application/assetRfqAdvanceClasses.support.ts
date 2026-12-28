import { AssetRfqFailure } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_reasons.js'
import { Leans, type DifferenceClass, type Parting, type Tick } from './advanceDifference.support.js'

const INJECTED = /^ark\.\w+ failed$/
const SETTLE = 'ark.settle'
const DEPOSIT_COLUMNS = ['depositTxid', 'depositVout', 'updatedAt']
const WALKED_BACK: readonly unknown[] = ['funded', 'refused']
const NOT_WALKED_BACK: readonly unknown[] = ['filling', 'stuck']
const NAMED_FIRST_TODAY: readonly unknown[] = [AssetRfqFailure.QuoteExpired, AssetRfqFailure.ShortDeposit]

const isInjected = (threw: string | null): boolean => threw !== null && INJECTED.test(threw)
const made = (tick: Tick, ...calls: string[]): boolean => tick.calls.join() === calls.join()
const differsOnlyIn = ({ today, model }: Parting, columns: readonly string[]): boolean =>
  Object.keys(today.row).every((column) => columns.includes(column) || today.row[column] === model.row[column])

/** Every way the model parts from production on an asset swap. The first that explains a tick names it. */
export const KNOWN: readonly DifferenceClass[] = [
  {
    name: 'a short deposit is refused when it is first seen: today records it as funded and refuses it a pass later',
    leans: Leans.Safer,
    isInRegister: true,
    explains: ({ today, model }) =>
      today.loaded.state === 'quoted' &&
      today.row.state === 'funded' &&
      model.row.state === 'refused' &&
      model.row.failureReason === AssetRfqFailure.ShortDeposit,
  },
  {
    name: 'the inventory is short and something else stops the fill too: named by the inventory, recorded first',
    leans: Leans.Same,
    isInRegister: true,
    explains: ({ today, model }) =>
      today.row.state === 'refused' &&
      model.row.state === 'refused' &&
      NAMED_FIRST_TODAY.includes(today.row.failureReason) &&
      model.row.failureReason === AssetRfqFailure.ShortInventory,
  },
  {
    name: 'a fill not yet submitted on a row that names a fill transaction is parked, not walked back',
    leans: Leans.Safer,
    isInRegister: true,
    explains: ({ today, model }) =>
      today.loaded.fillTxid !== null &&
      WALKED_BACK.includes(today.row.state) &&
      NOT_WALKED_BACK.includes(model.row.state),
  },
  {
    name: 'a fill the server did not take: taken back and the pass throws, where production notes it and goes on',
    leans: Leans.Same,
    isInRegister: true,
    explains: (parting) =>
      differsOnlyIn(parting, []) &&
      made(parting.today, SETTLE) &&
      made(parting.model, SETTLE) &&
      parting.today.threw === null &&
      parting.model.threw !== null,
  },
  {
    name: 'another deposit seen on a pass that does not fill is put on record at once, not when the fill starts',
    leans: Leans.Same,
    isInRegister: true,
    explains: (parting) =>
      differsOnlyIn(parting, DEPOSIT_COLUMNS) &&
      parting.today.row.depositTxid !== parting.model.row.depositTxid &&
      made(parting.today) &&
      made(parting.model) &&
      parting.today.threw === parting.model.threw,
  },
  {
    name: 'a read failed on one side only: that side keeps what it wrote before the read',
    leans: Leans.Same,
    isInRegister: false,
    explains: ({ today, model }) => today.threw !== model.threw && (isInjected(today.threw) || isInjected(model.threw)),
  },
]
