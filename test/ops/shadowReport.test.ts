import { describe, expect, it } from 'vitest'
import { shadowReport } from '@arkade-os/solver-app/ops/shadowReport.js'

const reportTo = () => {
  const logged: string[] = []
  const alerted: string[] = []
  const report = shadowReport(
    'shadow',
    (line) => logged.push(line),
    (line) => alerted.push(line),
  )
  return { report, logged, alerted }
}

const row = (id: string) => ({ id, state: 'funded' })
const WAIT = { kind: 'wait' }
const FILL = { kind: 'fill' }

describe('what a shadow reports', () => {
  it('alerts a difference once for a row and state, and says nothing where the two agree', () => {
    const { report, logged, alerted } = reportTo()
    report.compared(row('a'), WAIT, WAIT)
    report.compared(row('a'), WAIT, FILL)
    report.compared(row('a'), WAIT, FILL)
    expect(alerted).toEqual(['shadow_diff {"swapId":"a","state":"funded","old":"wait","next":"fill"}'])
    expect(logged).toEqual(alerted)
  })

  it('logs a failure every time and alerts it once', () => {
    const { report, logged, alerted } = reportTo()
    report.failed(row('a'), new Error('boom'))
    report.failed(row('a'), new Error('boom'))
    expect([logged.length, alerted]).toEqual([2, ['shadow_failed {"swapId":"a","state":"funded","error":"boom"}']])
  })

  it('stops alerting after fifty, says so once, and keeps logging', () => {
    const { report, logged, alerted } = reportTo()
    for (let i = 0; i < 60; i++) {
      report.compared(row(`swap-${i}`), WAIT, FILL)
    }
    expect([logged.length, alerted.length]).toEqual([60, 51])
    expect(alerted[50]).toBe('shadow: over 50 differences, the rest are in the log only')
  })
})
