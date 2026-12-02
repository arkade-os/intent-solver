/**
 * `solver.example.json` is the operator's checklist, and `solver-config.schema.json` what an editor
 * checks a document against. Both must stay true to the loader.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { loadConfig } from '@arkade-os/solver-app/config/load.js'
import { documentSchema, parseDocument } from '@arkade-os/solver-app/config/document.js'
import { PATHS } from '@arkade-os/solver-app/config/knobs.js'
import { configJsonSchema } from '../../scripts/gen-config-schema.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const read = (name: string): Record<string, any> => JSON.parse(readFileSync(join(root, name), 'utf8'))
const example = read('solver.example.json')
const at = (doc: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], doc)

// Exactly one of each pair may be set; the example shows the file form.
const ALTERNATIVES = new Set(['rails.lightning.lnd.cert', 'rails.lightning.lnd.macaroon'])
const SECRETS = [
  'rails.arkade.mnemonic',
  'rails.arkade.rebalanceRecovery.readMacaroon',
  'rails.evm.arbitrum.privateKey',
  'notify.telegramBotToken',
  'notify.slackWebhookUrl',
  'sentry.dsn',
]

describe('solver.example.json', () => {
  it('is a well-formed document', () => {
    expect(() => parseDocument(example, [])).not.toThrow()
  })

  it('holds every setting the document knows', () => {
    const missing = PATHS.map(([path]) => path).filter(
      (path) => !ALTERNATIVES.has(path) && at(example, path) === undefined,
    )
    expect(missing).toEqual([])
  })

  it('ships every secret as an obvious placeholder', () => {
    for (const path of SECRETS) expect(at(example, path), path).toMatch(/^<.+>$/)
  })

  it('loads once its placeholders are swapped for regtest values', () => {
    const doc = structuredClone(example)
    doc.network = 'regtest'
    doc.rails.arkade.mnemonic = 'test mnemonic, never a real one'
    doc.rails.arkade.rebalanceRecovery.readMacaroon = '03a267c999d4015b'
    doc.rails.lightning.backend = 'fake'
    doc.rails.evm.arbitrum.privateKey = `0x${'22'.repeat(32)}`
    doc.sentry.dsn = 'https://key@o0.ingest.sentry.io/1'
    const config = loadConfig({ env: { SOLVER_CONFIG_JSON: JSON.stringify(doc) } })
    expect(config.network).toBe('regtest')
    expect(config.arkadeRebalanceProof).toEqual({
      adminUrl: 'https://arkd-admin.example.com/',
      macaroon: doc.rails.arkade.rebalanceRecovery.readMacaroon,
    })
  })
})

describe('solver-config.schema.json', () => {
  it('is what the generator makes of the document schema today', () => {
    expect(read('solver-config.schema.json')).toEqual(configJsonSchema(documentSchema([])))
  })

  it('types a 256-bit amount as a decimal string', () => {
    const schema = read('solver-config.schema.json')
    expect(schema.properties.offers.properties.minFillAmount).toMatchObject({ type: 'string', pattern: '^\\d+$' })
  })

  it('requires each contract version list to be unique', () => {
    const schema = read('solver-config.schema.json')
    expect(schema.properties.offers.properties.contractVersions).toMatchObject({ uniqueItems: true })
    expect(schema.properties.offers.properties.contractVersions.items).toMatchObject({
      type: 'string',
      enum: ['offer-v1', 'offer-v2'],
    })
    expect(schema.properties.rfq.properties.contractVersions).toMatchObject({ uniqueItems: true })
    expect(schema.properties.rfq.properties.contractVersions.items).toMatchObject({
      type: 'string',
      pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
    })
  })
})
