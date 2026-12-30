import { readFileSync } from 'node:fs'
import { Ajv } from 'ajv'
import { describe, expect, it } from 'vitest'
import { RFQ_CONTRACT_SCHEMAS } from '@arkade-os/solver-corridors/wire/rfqContractSchemas.js'
import { OnchainRfqRequest } from '@arkade-os/solver-corridors/wire/onchainPayloads.js'
import { RfqRequest } from '@arkade-os/solver-corridors/wire/payloads.js'
import { rfqContractsJsonSchema } from '../../scripts/gen-rfq-contract-schemas.mjs'

const published = JSON.parse(
  readFileSync(new URL('../../docs/schemas/rfq-contracts.schema.json', import.meta.url), 'utf8'),
)
const schemaId = 'rfq-contracts'
const ajv = new Ajv()
ajv.addSchema(published, schemaId)
const pubkey = 'ab'.repeat(32)
const paymentHash = 'cd'.repeat(32)
const pkScript = '5120' + pubkey
const invoice = 'lnbcrt1example'
const address = 'tark1example'
const refund = { refund_address: address, client_refund_pubkey: pubkey }
const sendQuote = { refund_without_receiver_delay: 606_208, receiver_pk_script: pkScript }
const onchainQuote = {
  ...sendQuote,
  htlc_pubkey: pubkey,
  htlc_locktime: 1_799_994_800,
  min_confirmations: 1,
  htlc_address: 'bcrt1pexample',
  htlc_refund_pk_script: pkScript,
  htlc_refund_delay: 512,
  htlc_claim_delay: 1024,
  max_network_fee: '1000',
}
const onchainRequest = { ...refund, payment_hash: paymentHash, payout_pubkey: pubkey }
const fixtures = {
  'unified-htlc-v1.lightning-send': {
    pair: 'arkade:BTC->lightning:BTC',
    request: { ...refund, invoice },
    quote: sendQuote,
  },
  'unified-htlc-v1.lightning-receive': {
    pair: 'lightning:BTC->arkade:BTC',
    request: { payment_hash: paymentHash, payout_pubkey: pubkey, payout_address: address },
    quote: { invoice, refund_without_receiver_delay: 7680, solver_refund_pk_script: pkScript },
  },
  'unified-htlc-v1.onchain-send': {
    pair: 'arkade:BTC->onchain:BTC',
    request: { ...onchainRequest, payout_pk_script: pkScript, max_network_fee: '1000' },
    quote: onchainQuote,
  },
  'unified-htlc-v2.onchain-send': {
    pair: 'arkade:BTC->onchain:BTC',
    request: { ...onchainRequest, payout_pk_script: '0014' + 'ab'.repeat(20), max_network_fee: '1000' },
    quote: onchainQuote,
  },
} satisfies Record<keyof typeof RFQ_CONTRACT_SCHEMAS, unknown>

type Contract = keyof typeof RFQ_CONTRACT_SCHEMAS
const contracts = Object.keys(fixtures) as Contract[]
const send = 'unified-htlc-v1.lightning-send'
const receive = 'unified-htlc-v1.lightning-receive'
const l1 = 'unified-htlc-v1.onchain-send'

const request = (id: Contract) => ({
  v: 1,
  type: 'rfq_request',
  rfq_id: '12'.repeat(32),
  pair: fixtures[id].pair,
  amount_side: 'to',
  ...(id.endsWith('.lightning-send') ? {} : { amount: '9000' }),
  contract_versions: ['unknown-v2', RFQ_CONTRACT_SCHEMAS[id].version],
  profile: fixtures[id].request,
})

const quote = (id: Contract) => ({
  v: 1,
  type: 'rfq_quote',
  rfq_id: '12'.repeat(32),
  pair: fixtures[id].pair,
  contract_version: RFQ_CONTRACT_SCHEMAS[id].version,
  from_amount: 10000,
  to_amount: '9000',
  solver_pubkey: pubkey,
  valid_until: 1_799_999_500,
  refund_locktime: 1_800_000_000,
  profile: {
    amount: id.endsWith('.lightning-receive') ? '9000' : '10000',
    payment_hash: paymentHash,
    lockup_address: address,
    ...fixtures[id].quote,
  },
})

const expectValidity = (id: Contract, kind: 'request' | 'quote', wire: unknown, valid: boolean) => {
  const path = `${schemaId}#/definitions/${id}.${kind}`
  const validate = ajv.getSchema(path)
  if (!validate) throw new Error(`Missing ${path}`)
  const parsed = RFQ_CONTRACT_SCHEMAS[id][kind].safeParse(wire)
  expect(parsed.success, parsed.success ? undefined : parsed.error.message).toBe(valid)
  expect(validate(wire), JSON.stringify(validate.errors)).toBe(valid)
  if (valid) expect(ajv.validate(schemaId, wire), JSON.stringify(ajv.errors)).toBe(true)
}

it('ships the draft-07 schema generated from the definitions', () => {
  expect(published).toEqual(rfqContractsJsonSchema(RFQ_CONTRACT_SCHEMAS))
})

describe.each(contracts)('%s', (id) => {
  it('accepts its request and quote', () => {
    expectValidity(id, 'request', request(id), true)
    expectValidity(id, 'quote', quote(id), true)
  })

  it('requires negotiation for this version and rejects extra fields', () => {
    const { contract_versions, ...unversioned } = request(id)
    expectValidity(id, 'request', unversioned, false)
    expectValidity(id, 'request', { ...unversioned, contract_versions: ['unknown-v2'] }, false)
    expectValidity(
      id,
      'request',
      { ...unversioned, contract_versions: [...contract_versions, ...contract_versions] },
      false,
    )
    const { profile, ...envelope } = request(id)
    expectValidity(id, 'request', { ...envelope, pair: 'arkade:USD->onchain:BTC', profile }, false)
    expectValidity(id, 'request', { ...envelope, profile: { ...profile, emulator_pubkey: pubkey } }, false)
    expectValidity(id, 'quote', { ...quote(id), contract_version: 'unknown-v2' }, false)
    expectValidity(id, 'quote', { ...quote(id), extra: true }, false)
    expectValidity(id, 'quote', { ...quote(id), profile: { ...quote(id).profile, asset: '11'.repeat(34) } }, false)
  })

  it('uses canonical decimal strings and lossless v1 numbers', () => {
    const rfq = request(id)
    for (const amount of ['010', '0', '1e3', 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expectValidity(id, 'request', { ...rfq, amount }, false)
      expectValidity(id, 'quote', { ...quote(id), from_amount: amount }, false)
    }
    for (const amount of ['9007199254740992', Number.MAX_SAFE_INTEGER]) {
      expectValidity(id, 'request', { ...rfq, amount }, true)
    }
    const rfqQuote = quote(id)
    expectValidity(id, 'quote', { ...rfqQuote, profile: { ...rfqQuote.profile, amount: 9000 } }, false)
  })
})

it('preserves the original request schema and invoice-priced request semantics', () => {
  const { contract_versions: _, ...unversioned } = request(send)
  const { profile, ...envelope } = unversioned
  expect(RfqRequest.safeParse({ ...envelope, profile: { ...profile, emulator_pubkey: pubkey } }).success).toBe(true)
  expectValidity(send, 'request', { ...request(send), amount_side: 'from' }, false)
  const { amount: __, ...missing } = request(receive)
  expectValidity(receive, 'request', missing, false)
  expectValidity(
    receive,
    'request',
    { ...request(receive), profile: { ...request(receive).profile, claim_packet: 'cGFja2V0' } },
    true,
  )
})

it('requires the L1 fields for onchain send and rejects them on Lightning', () => {
  expectValidity(l1, 'request', { ...request(l1), profile: onchainRequest }, false)
  const partialQuote = quote(l1)
  const {
    htlc_refund_pk_script: _,
    htlc_refund_delay: __,
    htlc_claim_delay: ___,
    max_network_fee: ____,
    ...partialProfile
  } = { ...partialQuote.profile, ...fixtures[l1].quote }
  expectValidity(l1, 'quote', { ...partialQuote, profile: partialProfile }, false)
  const lightning = request(send)
  expectValidity(
    send,
    'request',
    { ...lightning, profile: { ...lightning.profile, payout_pk_script: pkScript } },
    false,
  )
  const { profile, ...envelope } = request(l1)
  const { contract_versions: _legacyVersions, ...legacyEnvelope } = envelope
  expect(OnchainRfqRequest.safeParse({ ...legacyEnvelope, profile: onchainRequest }).success).toBe(true)
  expect(OnchainRfqRequest.safeParse({ ...legacyEnvelope, profile }).success).toBe(true)
  expectValidity(
    l1,
    'request',
    { ...envelope, profile: { ...profile, payout_pk_script: '0014' + 'ab'.repeat(20) } },
    false,
  )
  expectValidity(l1, 'request', { ...envelope, profile: { ...profile, max_network_fee: '01' } }, false)
  expectValidity(l1, 'request', { ...envelope, profile: { ...profile, max_network_fee: '0' } }, true)
})

it('requires the unified receive delay in either encodable CSV unit', () => {
  const { profile, ...envelope } = quote(receive)
  const { refund_without_receiver_delay: _, ...missing } = profile
  expectValidity(receive, 'quote', { ...envelope, profile: missing }, false)
  expectValidity(receive, 'quote', { ...envelope, profile: { ...profile, refund_without_receiver_delay: 12 } }, true)
  expectValidity(receive, 'quote', { ...envelope, profile: { ...profile, refund_without_receiver_delay: 513 } }, false)
})

it('allows only standard Bitcoin destinations on v2 and keeps the refund Taproot', () => {
  const id = 'unified-htlc-v2.onchain-send'
  const { profile, ...envelope } = request(id)
  const hash = 'ab'.repeat(20)
  for (const payout_pk_script of [
    pkScript,
    '0020' + pubkey,
    '0014' + hash,
    '76a914' + hash + '88ac',
    'a914' + hash + '87',
  ]) {
    expectValidity(id, 'request', { ...envelope, profile: { ...profile, payout_pk_script } }, true)
  }
  for (const payout_pk_script of [
    '6a',
    '5220' + pubkey,
    '5114' + hash,
    '0014' + pubkey,
    'a914' + hash,
    '76a914' + hash + '88ad',
    pkScript + '00',
  ]) {
    expectValidity(id, 'request', { ...envelope, profile: { ...profile, payout_pk_script } }, false)
  }
  expectValidity(
    id,
    'quote',
    { ...quote(id), profile: { ...quote(id).profile, htlc_refund_pk_script: '0014' + hash } },
    false,
  )
})

it('requires representable integer seconds for L1 CSV and permits block-mode Arkade CSV', () => {
  const { profile, ...envelope } = quote(l1)
  for (const htlc_refund_delay of ['512', 0, 40, 513, 33_554_432]) {
    expectValidity(l1, 'quote', { ...envelope, profile: { ...profile, htlc_refund_delay } }, false)
  }
  expectValidity(l1, 'quote', { ...envelope, profile: { ...profile, refund_without_receiver_delay: 40 } }, true)
  const { htlc_claim_delay: _, ...required } = { ...profile, ...fixtures[l1].quote }
  expectValidity(l1, 'quote', { ...envelope, profile: required }, false)
})
