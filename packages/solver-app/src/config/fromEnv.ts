/**
 * The config document for an environment written the old way: the migration
 * path, printed by `cli config-from-env`. The inverse of `knobs.ts`.
 */
import { existsSync } from 'node:fs'
import { posix } from 'node:path'
import { z } from 'zod'
import { ALL_DESCRIPTORS } from '@arkade-os/solver-corridors/corridors/index.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { resolveDbLayout } from '@arkade-os/solver-corridors/db/layout.js'
import {
  feedCredential,
  marketFeedIsPublic,
  MARKET_FEED_PUBLIC_FIELDS,
  type MarketFeedSource,
} from '@arkade-os/solver-core/core/assetMarketConfig.js'
import { parseEvmTokens } from '@arkade-os/solver-core/core/evmCorridorConfig.js'
import { messageOf } from '@arkade-os/solver-core/util/poll.js'
import { swapDbPath } from '../config.js'
import { parseAssetRfqTokens } from '../ops/assetRfqMarkets.js'
import { lightningRailFor, lightningRailNames } from '../ops/rails.js'
import { redactMnemonics, SECRET_KEY } from '../ops/sentry.js'
import { DECIMAL, documentSchema, jsonPath, type SolverDocument } from './document.js'
import { BTC_FAMILY, CORRIDOR_FIELDS, corridorKnob, EVM_FIELDS, legacyEnvName, PATHS, SECRET_KNOBS } from './knobs.js'
import { legacyEnvNames, loadConfig, type LoadOptions } from './load.js'
import * as sql from './fromEnv.sql.js'

/** The two legs of a stored market row; null is BTC. */
export interface MarketPair {
  base: string | null
  quote: string | null
}

const CHAIN_LABELS: Readonly<Record<string, string>> = { '1': 'ethereum', '42161': 'arbitrum', '8453': 'base' }

const SCHEMA = documentSchema([]) as z.ZodTypeAny

const unwrap = (schema: z.ZodTypeAny): z.ZodTypeAny => {
  if (schema.description === DECIMAL) return schema
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return unwrap(schema.unwrap())
  if (schema instanceof z.ZodEffects) return unwrap(schema.innerType())
  return schema
}

const schemaAt = (segments: readonly string[]): z.ZodTypeAny =>
  segments.reduce((schema, key) => {
    const node = unwrap(schema)
    if (node instanceof z.ZodRecord) return node.valueSchema as z.ZodTypeAny
    if (node instanceof z.ZodObject) return (node.shape[key] ?? node._def.catchall) as z.ZodTypeAny
    throw new Error(`no schema at ${segments.join('.')}`)
  }, SCHEMA)

/** A raw environment string as the value the document holds at that path. An unparseable one stays a string, so the schema names it. */
const decodeAt = (segments: readonly string[], raw: string): unknown => {
  const schema = unwrap(schemaAt(segments))
  if (schema.description === DECIMAL || schema instanceof z.ZodString) return raw
  if (schema instanceof z.ZodNumber) return Number.isFinite(Number(raw)) ? Number(raw) : raw
  if (schema instanceof z.ZodBoolean) return raw === 'true' ? true : raw === 'false' ? false : raw
  if (schema instanceof z.ZodArray) {
    return raw
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
  }
  return raw
}

export const setAt = (doc: Record<string, unknown>, segments: readonly string[], value: unknown): void => {
  let node = doc
  for (const key of segments.slice(0, -1)) node = (node[key] ??= {}) as Record<string, unknown>
  node[segments.at(-1)!] = value
}

export const envToDocument = (
  env: NodeJS.ProcessEnv,
  rows: readonly MarketPair[],
  where = 'the admin database',
): SolverDocument => {
  // Set-but-blank is unset, the discipline every reader applies.
  const read = (name: string): string | undefined => env[name]?.trim() || undefined
  const doc: Record<string, unknown> = {}
  const put = (segments: readonly string[], raw: string | undefined): void => {
    if (raw !== undefined) setAt(doc, segments, decodeAt(segments, raw))
  }

  for (const [path, knob, encode, decode] of PATHS) {
    // A deployment's old file holds the legacy name; the regtest env files hold the id.
    const raw = read(knob) ?? read(legacyEnvName(knob))
    if (raw === undefined) continue
    const segments = path.split('.')
    setAt(doc, segments, decode ? decode(raw) : encode ? encode(true) === raw : decodeAt(segments, raw))
  }

  const backend = read('LN_BACKEND')
  const railBlock = backend === undefined ? undefined : lightningRailFor(backend)?.legacyEnv?.toBlock(env)
  if (railBlock !== undefined) setAt(doc, ['rails', 'lightning', backend!], railBlock)

  for (const { pair, envStem } of ALL_DESCRIPTORS) {
    setAt(doc, ['corridors', pair], {})
    for (const field of CORRIDOR_FIELDS[BTC_FAMILY[pair]!]) {
      put(['corridors', pair, field], read(corridorKnob(envStem, field)))
    }
  }

  const chain = CHAIN_LABELS[read('EVM_CHAIN_ID') ?? ''] ?? 'evm'
  for (const [field, knob] of Object.entries(EVM_FIELDS)) put(['rails', 'evm', chain, field], read(knob))
  for (const token of parseEvmTokens(read('EVM_TOKENS'))) {
    const label = `${token.symbol}@${chain}`
    if (!(doc.rails as { evm?: object } | undefined)?.evm) setAt(doc, ['rails', 'evm', chain], {})
    setAt(doc, ['assets', label], {
      kind: 'erc20',
      chain,
      address: token.address,
      decimals: token.decimals,
      ...(read(`EVM_${token.symbol}_PRICE_FEED`) ? { priceFeed: read(`EVM_${token.symbol}_PRICE_FEED`) } : {}),
      ...(read(`EVM_${token.symbol}_PRICE_FEED_PUBLIC`) === 'true' ? { priceFeedPublic: true } : {}),
      ...(read(`EVM_${token.symbol}_PRICE_PATH`) ? { pricePath: read(`EVM_${token.symbol}_PRICE_PATH`) } : {}),
    })
    for (const [stem, pair] of [
      [`EVM_SEND_${token.symbol}`, `arkade:BTC->${label}`],
      [`EVM_RECEIVE_${token.symbol}`, `${label}->arkade:BTC`],
    ] as const) {
      for (const field of CORRIDOR_FIELDS.erc20) put(['corridors', pair, field], read(corridorKnob(stem, field)))
    }
  }

  const labelOf = new Map<string, string>()
  for (const token of parseAssetRfqTokens(read('ASSET_MARKETS'), () => undefined)) {
    const { symbol, assetId } = token
    labelOf.set(assetId, symbol)
    const threshold = read(`ASSET_${symbol}_APPROVAL_THRESHOLD`)
    setAt(doc, ['assets', symbol], { kind: 'arkade', assetId, ...(threshold ? { approvalThreshold: threshold } : {}) })
    put(['corridors', `${symbol}->arkade:BTC`, 'enabled'], read(`ASSET_${symbol}_TO_BTC_ENABLED`))
    put(['corridors', `arkade:BTC->${symbol}`, 'enabled'], read(`ASSET_${symbol}_FROM_BTC_ENABLED`))
    // The old names were row-relative: `_BUY` is sell_base, the client giving the BASE.
    const row = rows.find(
      (candidate) => (candidate.base ?? candidate.quote) === assetId && !(candidate.base && candidate.quote),
    )
    if (row === undefined) {
      const placed = ['BUY', 'SELL'].map((suffix) => `ASSET_${symbol}_${suffix}_ENABLED`).filter((name) => read(name))
      if (placed.length > 0) {
        throw new Error(
          `${placed.join(' and ')} ${placed.length > 1 ? 'are' : 'is'} set, but no market row in ${where} carries ` +
            `${symbol}: export with the deployment's data volume mounted, or unset it and set the direction in the document`,
        )
      }
      continue
    }
    const assetIsBase = row.base === assetId
    for (const [suffix, givesBase] of [
      ['BUY', true],
      ['SELL', false],
    ] as const) {
      const givesAsset = givesBase === assetIsBase
      put(
        ['corridors', givesAsset ? `${symbol}->arkade:BTC` : `arkade:BTC->${symbol}`, 'enabled'],
        read(`ASSET_${symbol}_${suffix}_ENABLED`),
      )
    }
  }

  const markets = read('OFFER_MARKETS')
  if (markets !== undefined) {
    setAt(
      doc,
      ['offers', 'markets'],
      markets.split(',').map((market) =>
        market
          .trim()
          .split('/')
          .map((leg) => labelOf.get(leg) ?? leg)
          .join('/'),
      ),
    )
  }
  return doc as SolverDocument
}

/** Each stored row's legs, read without opening the store, whose open migrates the schema. */
const storedPairs = async (path: string): Promise<MarketPair[]> => {
  if (!existsSync(path)) return []
  const driver = betterSqliteDriver(path)
  try {
    return await driver.all<MarketPair>(sql.marketPairs)
  } catch (error) {
    if (/no such table/.test(messageOf(error))) return []
    throw error
  } finally {
    await driver.close()
  }
}

/** The document for this environment, checked by the loader that will read it, with the deployment's profile. */
const exportDocument = async (env: NodeJS.ProcessEnv, profile?: LoadOptions['profile']): Promise<SolverDocument> => {
  const admin = resolveDbLayout(swapDbPath(env)).admin
  const doc = envToDocument(env, await storedPairs(admin), admin)
  loadConfig({ env: { SOLVER_CONFIG_JSON: JSON.stringify(doc) }, profile })
  return doc
}

export const exportConfig = async (env: NodeJS.ProcessEnv, profile?: LoadOptions['profile']): Promise<string> =>
  JSON.stringify(await exportDocument(env, profile), null, 2)

// A rail's own credentials are known only by name; a price feed's URL can carry its API key.
const CREDENTIAL_NAME = new RegExp(`${SECRET_KEY}|_PRICE_FEED$`, 'i')
const SECRET_FIELD = new RegExp(SECRET_KEY, 'i')
const URL_CREDENTIAL = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*@|[^#]*\?)/i

const credentialShaped = (value: string): boolean => URL_CREDENTIAL.test(value) || redactMnemonics(value) !== value

/**
 * The document with each credential as `<VARIABLE>`, matched by value. Null where one arrived in a form no
 * variable holds, which a rail's `toBlock` can produce: that one cannot be named, so nothing is printed.
 */
export const documentForLog = (doc: unknown, env: NodeJS.ProcessEnv): string | null => {
  const named = new Map<string, string>()
  for (const [name, raw] of Object.entries(env)) {
    const value = raw?.trim()
    if (value && (SECRET_KNOBS.has(name) || CREDENTIAL_NAME.test(name) || credentialShaped(value))) {
      named.set(value, `<${name}>`)
    }
  }
  let unnamed = false
  const text = JSON.stringify(
    doc,
    (key, value: unknown) => {
      const name = typeof value === 'string' ? named.get(value.trim()) : undefined
      if (name) return name
      const secret = SECRET_FIELD.test(key)
      if (
        typeof value === 'string'
          ? secret || credentialShaped(value)
          : secret && value !== null && typeof value === 'object'
      ) {
        unnamed = true
      }
      return value
    },
    2,
  )
  return unnamed ? null : text
}

const placeholder = (at: readonly (string | number)[]): string =>
  `<${at
    .join('_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/\W+/g, '_')
    .toUpperCase()}>`

const SECRET_PATHS = new Set(PATHS.flatMap(([path, knob]) => (SECRET_KNOBS.has(knob) ? [path] : [])))
const SECRET_EVM_FIELDS = new Set(
  Object.entries(EVM_FIELDS).flatMap(([field, knob]) => (SECRET_KNOBS.has(knob) ? [field] : [])),
)

/**
 * The document with each credential as a `<PATH>` placeholder the loader refuses, so a copy cannot boot until
 * every one is filled back in. SECRET_KNOBS are placed by position, under any EVM chain label and whatever a
 * profile did to the loaded copy; a rail's own block is reachable only by key name and value shape, and every
 * URL in it counts, as an RPC URL's key can sit in its path.
 */
export const redactDocument = (doc: unknown): unknown => {
  const rails = new Set(lightningRailNames())
  const walk = (node: unknown, at: readonly (string | number)[], parent?: Record<string, unknown>): unknown => {
    const key = String(at.at(-1) ?? '')
    const marketFeed =
      at.length === 3 && at[0] === 'markets' && MARKET_FEED_PUBLIC_FIELDS.some(([field]) => field === key)
    const evmFeed = at.length === 3 && at[0] === 'assets' && key === 'priceFeed'
    if (typeof node === 'string' && (marketFeed || evmFeed)) {
      const url = node.trim()
      const declaredPublic = marketFeed
        ? marketFeedIsPublic((parent ?? {}) as Partial<MarketFeedSource>, url)
        : parent?.priceFeedPublic === true
      return (evmFeed && !declaredPublic) || feedCredential(url, declaredPublic) ? placeholder(at) : node
    }
    const evmSecret = at.length === 4 && at[0] === 'rails' && at[1] === 'evm' && SECRET_EVM_FIELDS.has(key)
    // A record's key is a name the operator chose (an asset, corridor, chain or rail), not a field to judge.
    const recordKey =
      at.length === 2
        ? at[0] === 'assets' || at[0] === 'corridors'
        : at.length === 3 && at[0] === 'rails' && (at[1] === 'evm' || at[1] === 'lightning')
    const secretName = !recordKey && (SECRET_FIELD.test(key) || /priceFeed$/i.test(key))
    const named = SECRET_PATHS.has(jsonPath(at)) || evmSecret || secretName
    const inRail = at[0] === 'rails' && at[1] === 'lightning' && rails.has(String(at[2]))
    const shaped =
      typeof node === 'string' && (credentialShaped(node) || (inRail && /^[a-z][a-z0-9+.-]*:\/\//i.test(node)))
    if ((named && node !== null) || shaped) return placeholder(at)
    if (Array.isArray(node)) return node.map((item, index) => walk(item, [...at, index]))
    if (node === null || typeof node !== 'object') return node
    const record = node as Record<string, unknown>
    return Object.fromEntries(Object.entries(record).map(([name, value]) => [name, walk(value, [...at, name], record)]))
  }
  return walk(doc, [])
}

/** The export for a deployment started under the old variables, for its log. */
export const migrationHint = async (env: NodeJS.ProcessEnv): Promise<string | null> => {
  if (legacyEnvNames(env).length === 0) return null
  let doc: SolverDocument
  try {
    doc = await exportDocument(env)
  } catch (error) {
    return `The old environment variables are still set, but do not convert as they stand: ${messageOf(error)}`
  }
  const text = documentForLog(doc, env)
  if (text === null) {
    return 'The old environment variables are still set, and their document holds a credential no variable names, so it is not printed here.'
  }
  return [
    "The old environment variables are still set. The document they describe follows, each credential shown as <VARIABLE>: put that variable's value in its place, set the result as SOLVER_CONFIG_JSON (or a file named by SOLVER_CONFIG), then unset the old variables.",
    text,
    healthPathNote(env),
  ]
    .filter(Boolean)
    .join('\n')
}

// Resolved from the image's working directory, where `.data` links onto the volume.
const IMAGE_HEALTH_PATHS = ['/data/relay-health', '/app/.data/relay-health']

/** The image's HEALTHCHECK read RELAY_HEALTH_PATH; it now reads a fixed path, so a custom one goes unwatched. */
export const healthPathNote = (env: NodeJS.ProcessEnv): string | null => {
  const path = env.RELAY_HEALTH_PATH?.trim()
  return path && !IMAGE_HEALTH_PATHS.includes(posix.resolve('/app', path))
    ? `relay.healthPath is ${path}: the image's HEALTHCHECK reads /data/relay-health only`
    : null
}
