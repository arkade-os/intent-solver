import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zodToJsonSchema } from 'zod-to-json-schema'

const toDefinition = (zodSchema) => {
  const { $schema, ...definition } = zodToJsonSchema(zodSchema, { $refStrategy: 'none', target: 'jsonSchema7' })
  return definition
}

export const rfqContractsJsonSchema = (contracts) => {
  const definitions = {}
  for (const [id, { version, request, quote }] of Object.entries(contracts)) {
    const requestDefinition = toDefinition(request)
    // The converter erases Zod refinements, including these two array checks.
    Object.assign(requestDefinition.properties.contract_versions, {
      uniqueItems: true,
      contains: { const: version },
    })
    definitions[`${id}.request`] = requestDefinition
    definitions[`${id}.quote`] = toDefinition(quote)
  }
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'Arkade RFQ requests and quotes for versioned HTLC contracts',
    definitions,
    anyOf: Object.keys(definitions).map((name) => ({ $ref: `#/definitions/${name}` })),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { RFQ_CONTRACT_SCHEMAS } = await import('../packages/solver-corridors/dist/wire/rfqContractSchemas.js')
  const directory = new URL('../docs/schemas/', import.meta.url)
  const target = fileURLToPath(new URL('rfq-contracts.schema.json', directory))
  mkdirSync(directory, { recursive: true })
  writeFileSync(target, `${JSON.stringify(rfqContractsJsonSchema(RFQ_CONTRACT_SCHEMAS), null, 2)}\n`)
  console.log(`wrote ${target}`)
}
