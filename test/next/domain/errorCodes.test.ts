import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ErrorCode } from '@arkade-os/solver-next/domain/shared/error.js'
import { describe, expect, it } from 'vitest'

const SRC = fileURLToPath(new URL('../../../packages/solver-next/src/', import.meta.url))
const ERROR_FILES = ['domain/shared/error.ts', 'domain/swap/error.ts']
const CONCRETE_CLASS = /^export class (\w+) extends \w+ \{\n([^]*?)^\}/gm
const CODE = /^  readonly code = ErrorCode\.(\w+)$/m

const read = (file: string): string => readFileSync(`${SRC}${file}`, 'utf8')

const sources = (): string[] =>
  (readdirSync(SRC, { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[])
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => `${entry.parentPath}/${entry.name}`.slice(SRC.length))

/** Each concrete error class with the key of the code it declares; undefined when it declares none. */
const classes = (): [name: string, code: string | undefined][] =>
  ERROR_FILES.flatMap((file) =>
    [...read(file).matchAll(CONCRETE_CLASS)].map(([, name, body]): [string, string | undefined] => [
      name!,
      CODE.exec(body!)?.[1],
    ]),
  )

describe('error codes', () => {
  it('gives every code its own value', () => {
    const values = Object.values(ErrorCode)
    expect(new Set(values).size).toBe(values.length)
  })

  it('throws no bare Error anywhere in the package', () => {
    expect(sources().filter((file) => /new Error\(/.test(read(file)))).toEqual([])
  })

  it('gives every concrete error class a code from the registry, shared with no other class', () => {
    const found = classes()
    expect(found.length).toBeGreaterThan(0)
    expect(found.filter(([, code]) => code === undefined || !(code in ErrorCode))).toEqual([])
    const codes = found.map(([, code]) => code)
    expect(codes.filter((code, at) => codes.indexOf(code) !== at)).toEqual([])
  })

  it('has a class for every code', () => {
    const used = new Set(classes().map(([, code]) => code))
    expect(Object.keys(ErrorCode).filter((key) => !used.has(key))).toEqual([])
  })
})
