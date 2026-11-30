import { createHash } from 'node:crypto'
import { DomainError } from '../../../domain/error.js'
import type { Time } from '../../../domain/intent.js'
import type { RailId, Value } from '../../../domain/value.js'
import type { Rail } from '../../../ports/rail.js'
import type { Contract, Leg, ContractTerms, Party, Observation } from '../../../domain/solution/leg.js'
import type { Link } from '../../../domain/solution/link.js'
import type { Solution } from '../../../domain/solution/solution.js'

// Below this an absolute locktime is a block height.
const LOCKTIME_IS_TIME = 500_000_000

/** Legs sit in `./vhtlc.ark`. */
export interface ArkadeSettings {
  readonly id: string
  /** The executor's id for the registered `vhtlc.ark`. */
  readonly contract: string
  /** BIP68 sequences, no shorter than the operator's `unilateralExitDelay`: arkd refuses a coin whose exit is shorter. */
  readonly delays: { readonly claim: number; readonly refund: number; readonly refundWithoutReceiver: number }
  readonly maxFee: number
  /** On L1 the same contract uses `claim_onchain` and `refund_onchain`. */
  readonly templates: { readonly claim: string; readonly refund: string }
}

/** arkade-os/executor, `POST /v1/delegation`. The same template and variables return the same delegation. */
export interface Executor {
  delegate(templateId: string, variables: Readonly<Record<string, string>>): Promise<{ id: string; address: string }>
  /** A sealed variable's value: `plaintext` readable by the executor alone, for `templateId` alone. */
  seal(templateId: string, plaintext: string): Promise<string>
}

export interface Coin {
  readonly units: bigint
  /** The earliest its payer's unilateral refund delay could have started counting. */
  readonly since: Time
  readonly spend?: {
    /** Hex items of every input's witness in the spending transactions: a claim's carries the preimage. */
    readonly witness: readonly string[]
    /** Hex output scripts of the transaction that paid it out. */
    readonly outputs: readonly string[]
    readonly final: boolean
  }
}

export interface Watcher {
  coins(address: string): Promise<Coin[]>
}

export interface Wallet {
  pay(address: string, value: Value): Promise<string>
}

/** A Script number, as the executor takes an `int`: minimal, little-endian, positive. */
export const scriptNum = (n: number): string => {
  let hex = ''
  for (let rest = BigInt(n); rest > 0n; rest >>= 8n) hex += (rest & 0xffn).toString(16).padStart(2, '0')
  return hex !== '' && parseInt(hex.slice(-2), 16) >= 0x80 ? `${hex}00` : hex
}

/** The VHTLC checks HASH160(preimage), which is RIPEMD160 of the SHA256 every other rail checks. */
export const hash160Of = (sha256: string): string =>
  createHash('ripemd160').update(Buffer.from(sha256, 'hex')).digest('hex')

export const numOf = (hex: string): number => (hex === '' ? 0 : parseInt(hex.match(/../g)!.reverse().join(''), 16))

// BIP68: bit 22 makes the sequence count 512-second units; otherwise it counts blocks, which bound no time at all.
const delaySeconds = (sequence: number): number => (sequence & (1 << 22) ? (sequence & 0xffff) * 512 : 0)

const preimageOf = (contract: Contract, item: string): boolean =>
  /^[0-9a-f]{64}$/.test(item) &&
  hash160Of(createHash('sha256').update(Buffer.from(item, 'hex')).digest('hex')) === contract.arguments.preimageHash

/**
 * What the coins at a VHTLC say about its leg. A spend is a claim when it shows the preimage or pays the receiver
 * alone, a refund when it pays the sender alone. An in leg's deadline is the earliest its payer could take it back:
 * after the refund locktime, or after the unilateral refund delay counted from when the coin could first be on chain.
 */
export const observationOf = (contract: Contract, coins: readonly Coin[], direction: 'in' | 'out'): Observation => {
  const a = contract.arguments
  const secret = coins.flatMap((coin) => coin.spend?.witness ?? []).find((item) => preimageOf(contract, item))
  const fate = ({ spend }: Coin) => {
    const pays = (program: string | undefined) => spend!.outputs.includes(`5120${program}`)
    if (spend!.witness.some((item) => preimageOf(contract, item))) return 'released'
    if (pays(a.senderScript) === pays(a.receiverScript)) return 'unknown'
    return pays(a.senderScript) ? 'returned' : 'released'
  }
  const gone = coins.filter((coin) => coin.spend?.final)
  const held = coins.filter((coin) => !coin.spend?.final)
  const withSecret = secret === undefined ? {} : { secret }
  const released = gone.filter((coin) => fate(coin) === 'released')
  if (released.length > 0) {
    // Anyone with the preimage can claim, the client included: say how much reached us.
    return { state: 'released', units: released.reduce((sum, coin) => sum + coin.units, 0n), ...withSecret }
  }
  if (held.length > 0) {
    const refund = Math.min(
      numOf(a.refundLocktime!),
      ...held.map((coin) => coin.since + delaySeconds(numOf(a.unilateralRefundWithoutReceiverDelay!))),
    )
    const units = held.reduce((sum, coin) => sum + coin.units, 0n)
    return { state: 'locked', units, ...(direction === 'in' ? { deadline: refund } : {}), ...withSecret }
  }
  if (gone.length > 0 && gone.every((coin) => fate(coin) === 'returned')) return { state: 'returned' }
  return gone.length === 0 ? { state: 'absent' } : { state: 'unknown' }
}

const read = (party: Party | undefined, field: 'pubkey' | 'program', leg: ContractTerms): string => {
  const hex = party?.[field]
  const shape = field === 'pubkey' ? /^0[23][0-9a-f]{64}$/ : /^[0-9a-f]{64}$/
  if (hex === undefined || !shape.test(hex))
    throw new DomainError('invalid', `leg ${leg.id}: a VHTLC party needs a ${field}`)
  return hex
}

/** The VHTLC a leg's value sits in: the payer is the sender, who gets it back after the deadline. */
export const vhtlc = (settings: ArkadeSettings, terms: ContractTerms, link: Link): Contract => {
  if (link.kind !== 'hashlock') throw new DomainError('invalid', 'a VHTLC is bound by a hash')
  const { deadline } = terms
  if (deadline === null || deadline < LOCKTIME_IS_TIME) {
    throw new DomainError('invalid', `leg ${terms.id}: a VHTLC refunds at a unix time`)
  }
  return {
    definition: settings.contract,
    arguments: {
      sender: read(terms.payer, 'pubkey', terms),
      receiver: read(terms.payee, 'pubkey', terms),
      preimageHash: hash160Of(link.hash),
      refundLocktime: scriptNum(deadline),
      unilateralClaimDelay: scriptNum(settings.delays.claim),
      unilateralRefundDelay: scriptNum(settings.delays.refund),
      unilateralRefundWithoutReceiverDelay: scriptNum(settings.delays.refundWithoutReceiver),
      receiverScript: read(terms.payee, 'program', terms),
      senderScript: read(terms.payer, 'program', terms),
      maxFee: scriptNum(settings.maxFee),
    },
  }
}

const variables = ({ arguments: a }: Contract): Record<string, string> => ({
  sender: a.sender!,
  receiver: a.receiver!,
  refund_locktime: a.refundLocktime!,
  unilateral_claim_delay: a.unilateralClaimDelay!,
  unilateral_refund_delay: a.unilateralRefundDelay!,
  unilateral_refund_without_receiver_delay: a.unilateralRefundWithoutReceiverDelay!,
  receiver_program: a.receiverScript!,
  sender_program: a.senderScript!,
  max_fee: a.maxFee!,
})

const refundOf = (contract: Contract) => ({ ...variables(contract), preimage_hash: contract.arguments.preimageHash! })

/** The refund is registered before anyone is told where to pay, so the payer is refunded with nobody online. */
export class ArkadeRail implements Rail {
  readonly id: RailId

  constructor(
    private readonly settings: ArkadeSettings,
    private readonly executor: Executor,
    private readonly watcher: Watcher,
    private readonly wallet: Wallet,
  ) {
    this.id = settings.id
  }

  async contract(terms: ContractTerms, link: Link): Promise<Contract> {
    // The watcher and the wallet count sats only.
    if (terms.value.asset !== 'BTC') throw new DomainError('invalid', `leg ${terms.id}: a VHTLC here carries BTC only`)
    const contract = vhtlc(this.settings, terms, link)
    return { ...contract, address: (await this.refund(contract)).address }
  }

  async observe(leg: Leg): Promise<Observation> {
    const contract = this.contractOf(leg)
    return observationOf(contract, await this.watcher.coins(contract.address), leg.direction)
  }

  async open(leg: Leg, solution: Solution): Promise<string> {
    const contract = this.contractOf(leg)
    // Owed, and we hold the secret: the payee is paid with nobody online.
    if (solution.secret !== null) await this.claim(contract, solution.secret)
    return this.wallet.pay(contract.address, leg.value)
  }

  /** The executor seals the preimage to its own key: the claim template takes it as a sealed variable. */
  async collect(leg: Leg, solution: Solution): Promise<string> {
    if (solution.secret === null) throw new DomainError('rule', `leg ${leg.id}: no secret to claim with`)
    return this.claim(this.contractOf(leg), solution.secret)
  }

  async reclaim(leg: Leg): Promise<string> {
    return (await this.refund(this.contractOf(leg))).id
  }

  private refund(contract: Contract): Promise<{ id: string; address: string }> {
    return this.executor.delegate(this.settings.templates.refund, refundOf(contract))
  }

  private async claim(contract: Contract, preimage: string): Promise<string> {
    const template = this.settings.templates.claim
    const sealed = await this.executor.seal(template, preimage)
    return (await this.executor.delegate(template, { ...variables(contract), preimage: sealed })).id
  }

  private contractOf(leg: Leg): Contract & { address: string } {
    const { contract } = leg
    if (contract?.definition !== this.settings.contract || contract.address === undefined) {
      throw new DomainError('invalid', `leg ${leg.id} has no VHTLC to pay into`)
    }
    return { ...contract, address: contract.address }
  }
}
