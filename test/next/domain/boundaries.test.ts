import { readdirSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const DOMAIN = fileURLToPath(new URL('../../../packages/solver-next/src/domain/', import.meta.url))
const RELATIVE = /from ['"](\.\.?\/[^'"]+)['"]/g
const PACKAGE = /from ['"]([^.'"][^'"]*)['"]/g

/** Every source file of the domain, as `context/path/file.ts`. */
const sources = (): string[] =>
  (readdirSync(DOMAIN, { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[])
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => `${entry.parentPath}/${entry.name}`.slice(DOMAIN.length))

const read = (file: string): string => readFileSync(`${DOMAIN}${file}`, 'utf8')
const contextOf = (file: string): string => file.split('/')[0]!

/** The context a relative import lands in; `..` when it leaves the domain. */
const targetOf = (file: string, specifier: string): string => contextOf(posix.join(posix.dirname(file), specifier))

describe('domain boundaries', () => {
  it('has sources to look at', () => {
    expect(sources().length).toBeGreaterThan(0)
  })

  it('lets a context import only itself and shared: the application wires contexts together', () => {
    const offenders = sources().flatMap((file) =>
      [...read(file).matchAll(RELATIVE)]
        .map(([, specifier]) => specifier!)
        .filter((specifier) => ![contextOf(file), 'shared'].includes(targetOf(file, specifier)))
        .map((specifier) => `${file} imports ${specifier}`),
    )
    expect(offenders).toEqual([])
  })

  it('throws only DomainError, so a caller can handle a failure by its code', () => {
    expect(sources().filter((file) => /new Error\(/.test(read(file)))).toEqual([])
  })

  it('depends on no package beyond the hash primitives', () => {
    const packages = sources().flatMap((file) =>
      [...read(file).matchAll(PACKAGE)].map(([, specifier]) => `${file} imports ${specifier}`),
    )
    expect(packages.sort()).toEqual([
      'swap/hashlock.ts imports @noble/hashes/sha2.js',
      'swap/hashlock.ts imports @scure/base',
    ])
  })
})

const SRC = DOMAIN.replace(/domain\/$/, '')
// Inwards only, as arkd lays its core out: the domain knows nobody, ports know the domain, the application
// knows both. A leg brings its own rules and is known by nobody in the core; the row mappings name their legs.
const MAY_IMPORT: Record<string, readonly string[]> = {
  domain: ['domain'],
  ports: ['domain', 'ports'],
  application: ['domain', 'ports', 'application'],
  legs: ['domain', 'ports', 'legs'],
  infrastructure: ['domain', 'ports', 'legs', 'infrastructure'],
}
// The wording files put a decision in the legacy planners' words, for the comparison with today's code only.
const KNOWN = [
  'infrastructure/db/asset_rfq_step.ts imports application',
  'infrastructure/db/onchain_send_step.ts imports application',
  'infrastructure/db/receive_swap_step.ts imports application',
  'infrastructure/db/send_swap_step.ts imports application',
  'ports/lightning.ts imports legs',
]

describe('layer boundaries', () => {
  it('lets a layer import only the layers inside it', () => {
    const files = (readdirSync(SRC, { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[])
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => `${entry.parentPath}/${entry.name}`.slice(SRC.length))
    const offenders = files.flatMap((file) =>
      [...readFileSync(`${SRC}${file}`, 'utf8').matchAll(RELATIVE)]
        .map(([, specifier]) => contextOf(posix.join(posix.dirname(file), specifier!)))
        .filter((layer) => !MAY_IMPORT[contextOf(file)]!.includes(layer))
        .map((layer) => `${file} imports ${layer}`),
    )
    expect([...new Set(offenders)].sort()).toEqual(KNOWN)
  })
})
