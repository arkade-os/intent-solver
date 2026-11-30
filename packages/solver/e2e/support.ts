import { execFileSync, spawn } from 'node:child_process'
import { createECDH, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SingleKey, type Wallet } from '@arkade-os/sdk'
import { bech32m } from '@scure/base'
import { authenticatedLndGrpc, createChainAddress, type AuthenticatedLnd } from 'lightning'
import type { SolutionId } from '../src/domain/solution/solution.js'
import type { RailId } from '../src/domain/value.js'
import type { Rail } from '../src/ports/rail.js'
import type { Strategy } from '../src/ports/strategy.js'
import { ArkadeRail, type ArkadeSettings, type Executor } from '../src/infrastructure/rails/arkade/rail.js'
import { ArkadeChain, arkadeParty, arkadeWallet } from '../src/infrastructure/rails/arkade/sdk.js'
import { EsploraWatcher, LndChainWallet } from '../src/infrastructure/rails/bitcoin.js'
import { HttpExecutor } from '../src/infrastructure/rails/arkade/executor.js'
import { LightningRail } from '../src/infrastructure/rails/lightning.js'
import type { Contract, Party } from '../src/domain/solution/leg.js'
import { hashOf } from '../src/domain/solution/link.js'
import { Solution } from '../src/domain/solution/solution.js'
import { MemorySolutionRepository } from '../src/infrastructure/store/memorySolutionRepository.js'
import { Solver } from '../src/application/solver.js'

const STACK = fileURLToPath(new URL('stack/', import.meta.url))
const RUN_DIR = process.env.RUN_DIR ?? join(STACK, '.run')
const ENV_FILE = process.env.ENV_FILE ?? join(STACK, 'stack.env')
const REGTEST_REPO = process.env.REGTEST_REPO ?? '/Users/louis/Code/arkade-regtest'
const EXECUTOR = process.env.EXECUTOR_URL ?? 'http://localhost:7380'
const ARKD = 'http://localhost:7070'
const ESPLORA = 'http://localhost:3000/api'

export const ids = Object.fromEntries(
  readFileSync(join(RUN_DIR, 'ids.env'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split('=') as [string, string]),
)

export const log = (...items: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...items)
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
export const now = () => Math.floor(Date.now() / 1000)

const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: 'utf8' }).trim()
const regtest = (...args: string[]) => run('node', [join(REGTEST_REPO, 'regtest.mjs'), ...args, '--env', ENV_FILE])
export const mine = (n = 1) => void regtest('mine', String(n))
export const faucet = (address: string, sats: bigint) => void regtest('faucet', address, `${Number(sats) / 1e8}`)
/** The regtest `ark` client in the arkd container: the client's Arkade wallet. */
export const arkSend = (address: string, sats: bigint) =>
  run('docker', ['exec', 'ir-arkd', 'ark', 'send', '--to', address, '--amount', String(sats), '--password', 'secret'])

export const lncli = (container: string, ...args: string[]) =>
  run('docker', ['exec', container, 'lncli', '--network=regtest', ...args])
/** A payment that stays in flight while a hold invoice is held: resolves with lncli's output when it ends. */
export const payInBackground = (invoice: string): Promise<string> =>
  new Promise((resolve) => {
    const child = spawn('docker', ['exec', 'ir-lnd', 'lncli', '--network=regtest', 'payinvoice', '--force', invoice])
    let out = ''
    child.stdout.on('data', (chunk) => (out += chunk))
    child.stderr.on('data', (chunk) => (out += chunk))
    child.on('close', () => resolve(out))
  })

/** How to reach an LND container's gRPC, as `authenticatedLndGrpc` and the solver's config take it. */
export const lndCredentials = (container: string, port: number) => {
  const read = (path: string) => execFileSync('docker', ['exec', container, 'cat', path]).toString('base64')
  return {
    cert: read('/root/.lnd/tls.cert'),
    macaroon: read('/root/.lnd/data/chain/bitcoin/regtest/admin.macaroon'),
    socket: `localhost:${port}`,
  }
}

const lndOf = (container: string, port: number): AuthenticatedLnd =>
  authenticatedLndGrpc(lndCredentials(container, port)).lnd

const json = async <T>(url: string): Promise<T> => {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`)
  return (await response.json()) as T
}

/** Sats in unspent Arkade coins paying `5120<program>`. */
export const arkadeBalance = async (program: string): Promise<bigint> => {
  const { vtxos } = await json<{ vtxos: { amount: string }[] }>(
    `${ARKD}/v1/indexer/vtxos?scripts=5120${program}&spendableOnly=true`,
  )
  return vtxos.reduce((sum, vtxo) => sum + BigInt(vtxo.amount), 0n)
}

/** A taproot output key as a regtest address. */
export const p2tr = (program: string) => bech32m.encode('bcrt', [1, ...bech32m.toWords(Buffer.from(program, 'hex'))])
const programOf = (address: string) =>
  Buffer.from(bech32m.fromWords(bech32m.decode(address as `${string}1${string}`).words.slice(1))).toString('hex')

/** Confirmed sats at an L1 address. */
export const chainBalance = async (address: string): Promise<bigint> => {
  const utxos = await json<{ value: number; status: { confirmed: boolean } }[]>(`${ESPLORA}/address/${address}/utxo`)
  return utxos.filter((utxo) => utxo.status.confirmed).reduce((sum, utxo) => sum + BigInt(utxo.value), 0n)
}

/** Someone who only holds a key: a VHTLC names them by it and pays them at its x-only program. */
export const keyParty = (): Party => {
  const key = createECDH('secp256k1')
  key.generateKeys()
  const pubkey = key.getPublicKey('hex', 'compressed')
  return { pubkey, program: pubkey.slice(2) }
}

export const newSecret = () => {
  const secret = randomBytes(32).toString('hex')
  return { secret, hash: hashOf(secret) }
}

export const ARKADE: ArkadeSettings = {
  id: 'arkade',
  contract: ids.artifact_vhtlc!,
  // BIP68 time-based (bit 22) in 512 s units: 4096, 12288, 20480 s. arkd wants at least its 512 s exit delay.
  delays: { claim: (1 << 22) | 8, refund: (1 << 22) | 24, refundWithoutReceiver: (1 << 22) | 40 },
  maxFee: 0,
  templates: { claim: ids.template_claim!, refund: ids.template_refund! },
}
export const BITCOIN: ArkadeSettings = {
  ...ARKADE,
  id: 'bitcoin',
  templates: { claim: ids.template_claim_onchain!, refund: ids.template_refund_onchain! },
  maxFee: 1000,
}
export const BLOCK_SECONDS = 60

const executorFor = (): Executor => new HttpExecutor(EXECUTOR)

/** The contract's public arguments under the templates' names. */
const publicVariables = ({ arguments: a }: Contract) => ({
  sender: a.sender!,
  receiver: a.receiver!,
  refund_locktime: a.refundLocktime!,
  unilateral_claim_delay: a.unilateralClaimDelay!,
  unilateral_refund_delay: a.unilateralRefundDelay!,
  unilateral_refund_without_receiver_delay: a.unilateralRefundWithoutReceiverDelay!,
  receiver_program: a.receiverScript!,
  sender_program: a.senderScript!,
  max_fee: a.maxFee!,
})

/** A refund as anyone may register it: it takes public arguments only. */
export const clientRefund = (templateId: string, contract: Contract) =>
  executorFor().delegate(templateId, { ...publicVariables(contract), preimage_hash: contract.arguments.preimageHash! })

/** The client's claim, as a client would register it: the contract's arguments under the template's names. */
export const clientClaim = async (templateId: string, contract: Contract, secret: string) => {
  const executor = executorFor()
  const variables = { ...publicVariables(contract), preimage: await executor.seal(templateId, secret) }
  const delegation = await executor.delegate(templateId, variables)
  if (delegation.address !== contract.address)
    throw new Error(`claim at ${delegation.address}, not ${contract.address}`)
  return delegation
}

/** The solver's side: a funded Arkade wallet, LND on ir-lnd-peer, and the three rails over them. */
export const openSolver = async (fund: bigint) => {
  const wallet: Wallet = await arkadeWallet({
    identity: SingleKey.fromHex(randomBytes(32).toString('hex')),
    arkServerUrl: ARKD,
    databasePath: join(mkdtempSync(join(tmpdir(), 'solver-')), 'wallet.db'),
    esploraUrl: ESPLORA,
  })
  const ark = await arkadeParty(wallet)
  log('solver ark', await wallet.getAddress(), arkSend(await wallet.getAddress(), fund))
  for (let i = 0; (await wallet.getBalance()).available < Number(fund); i++) {
    if (i > 30) throw new Error('the solver wallet was never funded')
    await sleep(1000)
  }
  const lnd = lndOf('ir-lnd-peer', 10010)
  // On L1 we are paid at an LND taproot address: the Arkade program is no key LND or L1 can spend from.
  const { address: l1 } = await createChainAddress({ lnd, format: 'p2tr' })
  const executor = executorFor()
  const chain = new ArkadeChain(wallet)
  const rails = new Map<RailId, Rail>([
    ['arkade', new ArkadeRail(ARKADE, executor, chain, chain)],
    ['bitcoin', new ArkadeRail(BITCOIN, executor, new EsploraWatcher(ESPLORA, 1), new LndChainWallet(lnd))],
    [
      'lightning',
      new LightningRail(
        { id: 'lightning', maxFee: 100, blockSeconds: { fastest: BLOCK_SECONDS, slowest: BLOCK_SECONDS } },
        lnd,
      ),
    ],
  ])
  const us: Record<string, Party> = {
    arkade: ark,
    bitcoin: { pubkey: ark.pubkey!, program: programOf(l1) },
    lightning: {},
  }
  return { wallet, lnd, rails, us, l1 }
}

export type SolverSide = Awaited<ReturnType<typeof openSolver>>

export const solverWith = (side: SolverSide, strategies: Strategy[]) => {
  const store = new MemorySolutionRepository()
  const faults: unknown[] = []
  const solver = new Solver(strategies, side.rails, store, now, (fault) => {
    faults.push(fault)
    log('fault', fault instanceof Error ? fault.message : fault)
  })
  const describe = (s: Solution) =>
    `${Solution.position(s)}${s.haltReason ? ` halted(${s.haltReason})` : ''} ${s.legs.map((l) => `${l.id}:${l.state}`).join(' ')}`

  /** Passes until `until` holds, mining `blocks` between passes. */
  const drive = async (
    id: SolutionId,
    until: (solution: Solution) => boolean,
    { timeout = 180_000, blocks = 0, every = 2_000 } = {},
  ): Promise<Solution> => {
    const end = Date.now() + timeout
    let last = ''
    for (;;) {
      const step = await solver.advance(id)
      const solution = store.peek(id)!.solution
      const seen = `${JSON.stringify(step)} -> ${describe(solution)}`
      if (seen !== last) log(seen)
      last = seen
      if (until(solution)) return solution
      if (Date.now() > end) throw new Error(`timed out at ${seen}`)
      if (blocks > 0) mine(blocks)
      await sleep(every)
    }
  }
  return { solver, store, faults, drive }
}
