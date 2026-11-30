import { timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import type { Solver } from '../application/solver.js'
import { DomainError } from '../domain/error.js'
import { Solution } from '../domain/solution/solution.js'
import { toJson } from '../infrastructure/json.js'
import type { SolutionRepository } from '../ports/solutionRepository.js'
import { stateOf } from './rfq/wire.js'

const summary = (solution: Solution) => ({
  id: solution.id,
  position: Solution.position(solution),
  state: stateOf(solution),
  haltReason: solution.haltReason,
  legs: solution.legs.map((leg) => ({
    id: leg.id,
    direction: leg.direction,
    state: leg.state,
    deadline: leg.deadline,
  })),
})

const sameToken = (given: string, token: string): boolean =>
  given.length === token.length && timingSafeEqual(Buffer.from(given), Buffer.from(token))

export const adminApp = (solver: Solver, solutions: SolutionRepository, token: string): Hono => {
  const app = new Hono()
  app.use('/v1/*', async (c, next) => {
    const given = c.req.header('authorization')?.replace(/^Bearer /, '') ?? ''
    if (!sameToken(given, token)) return c.json({ error: 'unauthorized' }, 401)
    await next()
  })
  app.onError((error, c) => {
    const known = error instanceof DomainError
    return c.json({ error: error.message }, known ? 409 : 500)
  })

  app.get('/healthz', (c) => c.json({ ok: true }))

  app.get('/v1/solutions', async (c) => {
    const live = await Promise.all((await solutions.live()).map((id) => solutions.load(id)))
    const listed = live.flatMap((stored) => (stored === null ? [] : [summary(stored.solution)]))
    const halted = c.req.query('halted') !== undefined
    return c.json(halted ? listed.filter((each) => each.haltReason !== null) : listed)
  })

  app.get('/v1/solutions/:id', async (c) => {
    const stored = await solutions.load(c.req.param('id'))
    if (stored === null) return c.json({ error: 'not found' }, 404)
    return c.body(toJson({ ...stored, summary: summary(stored.solution) }), 200, { 'content-type': 'application/json' })
  })

  const change = (path: string, apply: (solution: Solution, body: Record<string, unknown>, leg: string) => Solution) =>
    app.post(path, async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
      const changed = await solver.change(c.req.param('id')!, (s) => apply(s, body, c.req.param('leg') ?? ''))
      return c.json(summary(changed))
    })
  change('/v1/solutions/:id/halt', (s, body) => Solution.halt(s, String(body.reason ?? 'halted by an operator')))
  change('/v1/solutions/:id/resume', (s) => Solution.resume(s))
  // Only when it is certain nothing left our wallet for this leg: an abort lets the open be sent again.
  change('/v1/solutions/:id/legs/:leg/abort', (s, _, leg) => Solution.abort(s, leg, Math.floor(Date.now() / 1000)))

  return app
}
