import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { compiledFilesUnder, externalImports, localImports } from '../support/importScan.js'

const SRC = fileURLToPath(new URL('../../packages/solver/src/', import.meta.url))

type Layer = 'domain' | 'ports' | 'application' | 'infrastructure' | 'interface'
const MAY_IMPORT: Record<Layer, readonly Layer[]> = {
  domain: [],
  ports: ['domain'],
  application: ['domain', 'ports'],
  infrastructure: ['domain', 'ports'],
  interface: ['domain', 'ports', 'application', 'infrastructure'],
}
// The rest of the workspace is the old solver: only the edges reach it, and only for what they reuse.
const MAY_REUSE: Record<Layer, readonly string[]> = {
  domain: [],
  ports: [],
  application: [],
  infrastructure: ['@arkade-os/solver-core'],
  interface: ['@arkade-os/solver-core', '@arkade-os/solver-db', '@arkade-os/solver-transport'],
}
const layerOf = (file: string) => relative(SRC, file).split(/[\\/]/)[0] as Layer

describe('the solver package', () => {
  const files = compiledFilesUnder(SRC)

  it('keeps every file in a layer', () => {
    expect(files.map(layerOf).filter((layer) => !(layer in MAY_IMPORT))).toEqual([])
  })

  it('points every import inward, and keeps the domain free of anything outside it', () => {
    const edges = new Set<string>()
    for (const file of files) {
      const from = layerOf(file)
      const source = readFileSync(file, 'utf8')
      for (const specifier of localImports(source)) {
        const to = layerOf(resolve(dirname(file), specifier))
        if (to !== from && !MAY_IMPORT[from].includes(to)) edges.add(`${from} -> ${to}`)
      }
      for (const specifier of externalImports(source)) {
        if (from === 'domain') edges.add(`domain -> ${specifier}`)
        else if (specifier.startsWith('@arkade-os/solver-') && !MAY_REUSE[from].includes(specifier)) {
          edges.add(`${from} -> ${specifier}`)
        }
      }
    }
    expect([...edges]).toEqual([])
  })
})
