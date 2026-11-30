import { readFileSync } from 'node:fs'
import { z } from 'zod'

const HEX_32 = z.string().regex(/^[0-9a-f]{64}$/)
const listen = (port: number) =>
  z.object({ host: z.string().default('127.0.0.1'), port: z.number().int().min(0).max(65_535).default(port) })

const Config = z.object({
  network: z.enum(['bitcoin', 'signet', 'mutinynet', 'regtest']),
  http: listen(8080).default({}),
  admin: listen(8081).extend({ token: z.string().min(16) }),
  database: z.string().min(1),
  arkade: z.object({
    serverUrl: z.string().url(),
    /** Our key: it signs our VHTLC refunds and our relay traffic, and is the `solver_pubkey` of every quote. */
    privateKey: HEX_32,
    walletDatabase: z.string().min(1),
  }),
  executor: z.object({
    url: z.string().url(),
    contract: z.string().min(1),
    templates: z.object({
      claim: z.string().min(1),
      refund: z.string().min(1),
      claimOnchain: z.string().min(1),
      refundOnchain: z.string().min(1),
    }),
    /** BIP68 sequences; time-based (bit 22) on any network whose blocks are not ours to mine. */
    delays: z.object({
      claim: z.number().int().positive(),
      refund: z.number().int().positive(),
      refundWithoutReceiver: z.number().int().positive(),
    }),
    maxFee: z.object({ arkade: z.number().int().min(0).default(0), bitcoin: z.number().int().min(0) }),
  }),
  bitcoin: z.object({ esploraUrl: z.string().url(), minConfirmations: z.number().int().positive().default(1) }),
  lightning: z.object({
    socket: z.string().min(1),
    /** Base64, as LND's files are. */
    cert: z.string().min(1),
    macaroon: z.string().min(1),
    maxFee: z.number().int().min(0),
    blockSeconds: z.object({ fastest: z.number().positive(), slowest: z.number().positive() }),
  }),
  pricing: z.object({
    feeBps: z.number().int().min(0).max(10_000),
    quoteForSeconds: z.number().int().positive().default(60),
    lockForSeconds: z.number().int().positive(),
    collectWindowSeconds: z.number().int().positive(),
  }),
  scheduler: z.object({ everyMs: z.number().int().positive().default(2_000) }).default({}),
  relay: z.object({ url: z.string().url() }).optional(),
})

export type Config = z.infer<typeof Config>

export const loadConfig = (path: string): Config => {
  const parsed = Config.safeParse(JSON.parse(readFileSync(path, 'utf8')))
  if (parsed.success) return parsed.data
  const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
  throw new Error(`config ${path}:\n  ${issues.join('\n  ')}`)
}
