import type { AddressInfo } from 'node:net'
import { serve, type ServerType } from '@hono/node-server'
import { buildApp } from '@arkade-os/solver-transport/http/server.js'
import { RelayIngress } from '@arkade-os/solver-transport/ingress/relay.js'
import type { RfqRefusalObserver } from '@arkade-os/solver-transport/ingress/refusals.js'
import { webSocketRelayConnection } from '@arkade-os/solver-transport/relay/connection.js'
import { nostrCodec } from '@arkade-os/solver-transport/relay/nostr.js'
import type { Hono } from 'hono'
import type { Solver } from '../application/solver.js'
import type { SolutionRepository } from '../ports/solutionRepository.js'
import { adminApp } from './admin.js'
import { corridorsFor } from './rfq/corridors.js'
import type { Us } from './rfq/wire.js'
import { Scheduler } from './scheduler.js'

export interface SolverNodeOptions {
  readonly solver: Solver
  readonly solutions: SolutionRepository
  readonly us: Us
  readonly network: string
  readonly http: { readonly host: string; readonly port: number }
  readonly admin: { readonly host: string; readonly port: number; readonly token: string }
  readonly everyMs: number
  /** Relay ingress, signing with our Arkade key so the relay identity is the quotes' `solver_pubkey`. */
  readonly relay?: { readonly url: string; readonly secretKey: Uint8Array }
  readonly log: (event: string, fields?: Record<string, unknown>) => void
}

export interface SolverNode {
  readonly httpUrl: string
  readonly adminUrl: string
  readonly scheduler: Scheduler
  stop(): Promise<void>
}

const listen = (app: Hono, host: string, port: number): Promise<{ server: ServerType; url: string }> =>
  new Promise((resolve) => {
    const server = serve({ fetch: app.fetch, hostname: host, port }, (info: AddressInfo) =>
      resolve({ server, url: `http://${host}:${info.port}` }),
    )
  })

const close = (server: ServerType): Promise<void> => new Promise((resolve) => server.close(() => resolve()))

export const startSolverNode = async (options: SolverNodeOptions): Promise<SolverNode> => {
  const { solver, solutions, us, log } = options
  const { corridors, readers } = corridorsFor(solver, solutions, us)
  const onError = (context: string, error: unknown) =>
    log('fault', { context, error: error instanceof Error ? error.message : String(error) })
  const onRefusal: RfqRefusalObserver = (context, detail, metadata) => log('refused', { context, detail, ...metadata })

  const http = await listen(
    buildApp({ corridors, readers, network: options.network, onError, onRefusal }),
    options.http.host,
    options.http.port,
  )
  const admin = await listen(adminApp(solver, solutions, options.admin.token), options.admin.host, options.admin.port)

  let relay: RelayIngress | null = null
  if (options.relay !== undefined) {
    const pubkey = (us.parties.arkade?.pubkey ?? '').slice(2)
    const codec = nostrCodec({ secretKey: options.relay.secretKey, pubkey })
    const connection = webSocketRelayConnection(options.relay.url, { codec })
    relay = new RelayIngress({ connection, corridors, readers, providerPubkey: pubkey, onError, onRefusal })
    await relay.start()
  }

  const scheduler = new Scheduler(solver, solutions, options.everyMs, (id, fault) => onError(`advance ${id}`, fault))
  scheduler.start()
  log('started', { http: http.url, admin: admin.url, relay: options.relay?.url ?? null })

  return {
    httpUrl: http.url,
    adminUrl: admin.url,
    scheduler,
    async stop() {
      await scheduler.stop()
      await relay?.stop()
      await Promise.all([close(http.server), close(admin.server)])
      log('stopped')
    },
  }
}
