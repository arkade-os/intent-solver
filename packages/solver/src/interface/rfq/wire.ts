import { ArkAddress } from '@arkade-os/sdk'
import bolt11 from 'light-bolt11-decoder'
import { z } from 'zod'
import type { SwapDetails } from '../../application/strategies/swaps.js'
import type { Intent } from '../../domain/intent.js'
import type { Leg, Party } from '../../domain/solution/leg.js'
import { Solution } from '../../domain/solution/solution.js'
import { value, type RailId } from '../../domain/value.js'

/** The contract version this solver settles on: the universal VHTLC, `vhtlc.ark`. A client opts in by naming it. */
export const VHTLC_V1 = 'vhtlc-v1'

const HEX_32 = z.string().regex(/^[0-9a-f]{64}$/)
const ARKADE_ADDRESS = z.string().min(1).max(200)

const RAIL: Record<string, RailId> = { arkade: 'arkade', lightning: 'lightning', onchain: 'bitcoin' }

const Request = z.object({
  v: z.literal(1),
  type: z.literal('rfq_request'),
  rfq_id: HEX_32,
  pair: z.string(),
  amount_side: z.enum(['from', 'to']),
  amount: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .optional(),
  profile: z.record(z.unknown()),
})
type Request = z.infer<typeof Request>

export interface Us {
  readonly parties: Readonly<Record<RailId, Party>>
  readonly minConfirmations: number
}

type Parsed = { intent: Intent } | { invalid: string }

interface PairProfile {
  readonly pair: string
  readonly envStem: string
  /** The contract version a client predating `contract_versions` derives: never ours. */
  readonly baseline: string
  readonly profile: z.ZodTypeAny
  details(profile: never): { hash: string; from: Party; to: Party; invoiceUnits?: bigint } | string
  /** Compare-only: a client checks these against its own derivation. */
  quoted(solution: Solution, us: Us): Record<string, unknown>
}

const xOnlyKey = (key: string): Party => ({ pubkey: `02${key}`, program: key })
const arkadeParty = (key: string, address: string): Party | string => {
  try {
    return { pubkey: `02${key}`, program: Buffer.from(ArkAddress.decode(address).vtxoTaprootKey).toString('hex') }
  } catch {
    return 'not an Arkade address'
  }
}

const invoiceFields = (invoice: string): { hash: string; units: bigint } | string => {
  try {
    const sections = bolt11.decode(invoice).sections
    const field = (name: string) => (sections.find((section) => section.name === name) as { value?: unknown })?.value
    const [hash, msat] = [field('payment_hash'), field('amount')]
    if (typeof hash !== 'string' || typeof msat !== 'string') return 'an invoice needs a hash and an amount'
    if (BigInt(msat) % 1000n !== 0n) return 'an invoice amount in whole sats'
    return { hash, units: BigInt(msat) / 1000n }
  } catch {
    return 'not a BOLT11 invoice'
  }
}

const legOf = (solution: Solution, id: string): Leg => Solution.leg(solution, id)
const address = (leg: Leg) => leg.contract?.address ?? null
const program = (us: Us, rail: RailId) => `5120${us.parties[rail]?.program ?? ''}`
const delay = (leg: Leg) => Number(leg.contract?.arguments.unilateralRefundWithoutReceiverDelay)

export const PAIRS: readonly PairProfile[] = [
  {
    pair: 'lightning:BTC->arkade:BTC',
    envStem: 'SOLVER_LN_TO_ARKADE',
    baseline: 'lightning-receive-v2',
    profile: z.object({ payment_hash: HEX_32, payout_address: ARKADE_ADDRESS, payout_pubkey: HEX_32 }).strict(),
    details: (profile: { payment_hash: string; payout_address: string; payout_pubkey: string }) => {
      const to = arkadeParty(profile.payout_pubkey, profile.payout_address)
      return typeof to === 'string' ? to : { hash: profile.payment_hash, from: {}, to }
    },
    quoted: (solution, us) => ({
      payment_hash: hashOf(solution),
      invoice: legOf(solution, 'in').contract?.arguments.invoice,
      lockup_address: address(legOf(solution, 'out')),
      solver_refund_pk_script: program(us, 'arkade'),
    }),
  },
  {
    pair: 'arkade:BTC->lightning:BTC',
    envStem: 'SOLVER_ARKADE_TO_LN',
    baseline: 'lightning-send-v2',
    profile: z
      .object({ invoice: z.string().min(1).max(2048), refund_address: ARKADE_ADDRESS, client_refund_pubkey: HEX_32 })
      .strict(),
    details: (profile: { invoice: string; refund_address: string; client_refund_pubkey: string }) => {
      const fields = invoiceFields(profile.invoice)
      if (typeof fields === 'string') return fields
      const from = arkadeParty(profile.client_refund_pubkey, profile.refund_address)
      if (typeof from === 'string') return from
      return { hash: fields.hash, from, to: { invoice: profile.invoice }, invoiceUnits: fields.units }
    },
    quoted: (solution, us) => ({
      payment_hash: hashOf(solution),
      lockup_address: address(legOf(solution, 'in')),
      receiver_pk_script: program(us, 'arkade'),
      refund_without_receiver_delay: delay(legOf(solution, 'in')),
    }),
  },
  {
    pair: 'arkade:BTC->onchain:BTC',
    envStem: 'SOLVER_ARKADE_TO_ONCHAIN',
    baseline: 'onchain-send-v2',
    profile: z
      .object({
        payment_hash: HEX_32,
        payout_pubkey: HEX_32,
        refund_address: ARKADE_ADDRESS,
        client_refund_pubkey: HEX_32,
      })
      .strict(),
    details: (profile: {
      payment_hash: string
      payout_pubkey: string
      refund_address: string
      client_refund_pubkey: string
    }) => {
      const from = arkadeParty(profile.client_refund_pubkey, profile.refund_address)
      return typeof from === 'string' ? from : { hash: profile.payment_hash, from, to: xOnlyKey(profile.payout_pubkey) }
    },
    quoted: (solution, us) => ({
      payment_hash: hashOf(solution),
      lockup_address: address(legOf(solution, 'in')),
      htlc_address: address(legOf(solution, 'out')),
      htlc_locktime: legOf(solution, 'out').plannedDeadline,
      min_confirmations: us.minConfirmations,
      receiver_pk_script: program(us, 'arkade'),
      refund_without_receiver_delay: delay(legOf(solution, 'in')),
    }),
  },
  {
    pair: 'onchain:BTC->arkade:BTC',
    envStem: 'SOLVER_ONCHAIN_TO_ARKADE',
    baseline: 'onchain-receive-v1',
    profile: z
      .object({
        payment_hash: HEX_32,
        payout_address: ARKADE_ADDRESS,
        payout_pubkey: HEX_32,
        client_refund_pubkey: HEX_32,
      })
      .strict(),
    details: (profile: {
      payment_hash: string
      payout_address: string
      payout_pubkey: string
      client_refund_pubkey: string
    }) => {
      const to = arkadeParty(profile.payout_pubkey, profile.payout_address)
      if (typeof to === 'string') return to
      return { hash: profile.payment_hash, from: xOnlyKey(profile.client_refund_pubkey), to }
    },
    quoted: (solution, us) => ({
      payment_hash: hashOf(solution),
      htlc_address: address(legOf(solution, 'in')),
      lockup_address: address(legOf(solution, 'out')),
      min_confirmations: us.minConfirmations,
      solver_refund_pk_script: program(us, 'arkade'),
    }),
  },
]

const hashOf = (solution: Solution) => (solution.link.kind === 'hashlock' ? solution.link.hash : null)

const railsOf = (pair: string): { from: RailId; to: RailId } => {
  const [from, to] = pair.split('->').map((side) => RAIL[side.split(':')[0]!]!)
  return { from: from!, to: to! }
}

/**
 * A request as an intent. The intent carries nothing but the request, so a retry of the same request is the same
 * intent, and the solver re-emits the quote rather than calling it a conflict.
 */
export const intentOf = (pairProfile: PairProfile, payload: unknown): Parsed => {
  const request = Request.safeParse(payload)
  if (!request.success) return { invalid: `schema: ${request.error.issues.map((issue) => issue.path.join('.'))}` }
  const profile = pairProfile.profile.safeParse(request.data.profile)
  if (!profile.success) return { invalid: `profile: ${profile.error.issues.map((issue) => issue.path.join('.'))}` }
  const details = pairProfile.details(profile.data as never)
  if (typeof details === 'string') return { invalid: details }
  const amount = amountOf(request.data, details.invoiceUnits)
  if (typeof amount === 'string') return { invalid: amount }

  const { from, to } = railsOf(pairProfile.pair)
  const exactOut = request.data.amount_side === 'to'
  const swap: SwapDetails = { hash: details.hash, from: details.from, to: details.to, exactOut }
  return {
    intent: {
      id: request.data.rfq_id,
      kind: 'swap',
      // Exact out caps what the client gives at twice what it wants: no fee we quote comes near.
      gives: [value(from, 'BTC', exactOut ? amount * 2n : amount)],
      wants: [value(to, 'BTC', exactOut ? amount : 1n)],
      // The wire carries no expiry: the quote's own window bounds it.
      expiresAt: Number.MAX_SAFE_INTEGER,
      details: swap,
    },
  }
}

const amountOf = (request: Request, invoiceUnits: bigint | undefined): bigint | string => {
  if (invoiceUnits === undefined) return request.amount === undefined ? 'an amount' : BigInt(request.amount)
  // An invoice fixes what the client receives.
  if (request.amount_side !== 'to') return 'an invoice is exact out'
  if (request.amount !== undefined && BigInt(request.amount) !== invoiceUnits) return 'the amount is the invoice amount'
  return invoiceUnits
}

export const quotePayload = (pairProfile: PairProfile, solution: Solution, us: Us): Record<string, unknown> => {
  const [incoming, outgoing] = [legOf(solution, 'in'), legOf(solution, 'out')]
  return {
    v: 1,
    type: 'rfq_quote',
    rfq_id: solution.id,
    pair: pairProfile.pair,
    from_amount: incoming.value.units.toString(),
    to_amount: outgoing.value.units.toString(),
    solver_pubkey: (us.parties.arkade?.pubkey ?? '').slice(2),
    valid_until: solution.validUntil,
    // When the client's own refund path opens: the deadline its deposit was written with.
    refund_locktime: incoming.plannedDeadline,
    profile: pairProfile.quoted(solution, us),
  }
}

/** The RFQ lifecycle state of a solution (protocol § 8). */
export const stateOf = (solution: Solution): string => {
  if (solution.haltReason !== null && !Solution.isDone(solution)) return 'stuck'
  const delivered = Solution.outgoing(solution).some((leg) => leg.state === 'released')
  switch (Solution.position(solution)) {
    case 'waiting':
      return solution.closeReason === null ? 'quoted' : 'expired'
    case 'secured':
      return 'funded'
    case 'exposed':
      return delivered ? 'filled' : 'filling'
    case 'owing':
      return 'filled'
    case 'settled':
      return 'settled'
    case 'unwound':
      return Solution.incoming(solution).some((leg) => leg.state === 'returned') ? 'refunded' : 'expired'
    case 'lost':
    case 'irregular':
      return 'stuck'
  }
}

export const statusPayload = (solution: Solution): Record<string, unknown> => {
  const state = stateOf(solution)
  return {
    v: 1,
    type: 'rfq_status',
    rfq_id: solution.id,
    state,
    updated_at: Math.max(...solution.legs.map((leg) => leg.changedAt)),
    profile: {
      payment_hash: hashOf(solution),
      // The preimage is our leverage until the swap is settled, and never exists on a failed one.
      ...(state === 'settled' && solution.secret !== null ? { preimage: solution.secret } : {}),
    },
  }
}
