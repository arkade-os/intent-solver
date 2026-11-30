import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '@arkade-os/solver/interface/config.js'

const EXAMPLE = fileURLToPath(new URL('../../packages/solver/solver.example.json', import.meta.url))

describe('the config', () => {
  it('names every field the example leaves to fill in, and accepts nothing less', () => {
    expect(() => loadConfig(EXAMPLE)).toThrow('arkade.privateKey')
  })
})
