import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { localPins } from '../../scripts/check-local-pins.mjs'

describe('localPins', () => {
  let root: string
  const write = (path: string, body: string) => writeFileSync(join(root, path), body)

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pins-'))
    mkdirSync(join(root, 'packages', 'a'), { recursive: true })
    write('package.json', '{}')
    write('packages/a/package.json', '{"dependencies":{"x":"1.0.0"},"devDependencies":{"y":"file:../y"}}')
    write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n# x: file:../x\n")
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('accepts published pins, ignoring dev dependencies and comments', () => {
    expect(localPins(root)).toEqual([])
  })

  it('names a local pin in a package manifest, root override or workspace override', () => {
    write('package.json', '{"pnpm":{"overrides":{"r":"file:vendor/r.tgz"}}}')
    write('packages/a/package.json', '{"dependencies":{"x":"link:../x"}}')
    write('pnpm-workspace.yaml', "overrides:\n  '@arkade-os/sdk': 'file:vendor/sdk.tgz'\n")
    expect(localPins(root)).toEqual([
      'package.json: r -> file:vendor/r.tgz',
      'packages/a/package.json: x -> link:../x',
      "pnpm-workspace.yaml: '@arkade-os/sdk': 'file:vendor/sdk.tgz'",
    ])
  })
})
