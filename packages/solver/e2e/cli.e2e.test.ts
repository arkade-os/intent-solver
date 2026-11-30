import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { ArkAddress } from '@arkade-os/sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  arkadeBalance,
  arkSend,
  ARKADE,
  BITCOIN,
  BLOCK_SECONDS,
  clientClaim,
  ids,
  keyParty,
  lndCredentials,
  log,
  newSecret,
  payInBackground,
  sleep,
} from './support.js'

const PACKAGE = fileURLToPath(new URL('..', import.meta.url))
const TOKEN = 'cli-e2e-operator-token'

let child: ChildProcess
const events: Record<string, unknown>[] = []
const next = (event: string, timeout = 120_000) =>
  new Promise<Record<string, unknown>>((resolve, reject) => {
    const deadline = Date.now() + timeout
    const look = () => {
      const found = events.find((each) => each.event === event)
      if (found !== undefined) return resolve(found)
      if (Date.now() > deadline || child.exitCode !== null) return reject(new Error(`no ${event} event`))
      setTimeout(look, 200)
    }
    look()
  })

beforeAll(async () => {
  execFileSync('pnpm', ['build'], { cwd: PACKAGE, stdio: 'inherit' })
  const dir = mkdtempSync(join(tmpdir(), 'solver-cli-'))
  const config = {
    network: 'regtest',
    http: { host: '127.0.0.1', port: 0 },
    admin: { host: '127.0.0.1', port: 0, token: TOKEN },
    database: join(dir, 'solver.sqlite'),
    arkade: {
      serverUrl: 'http://localhost:7070',
      privateKey: randomBytes(32).toString('hex'),
      walletDatabase: join(dir, 'wallet.sqlite'),
    },
    executor: {
      url: process.env.EXECUTOR_URL ?? 'http://localhost:7380',
      contract: ARKADE.contract,
      templates: {
        claim: ARKADE.templates.claim,
        refund: ARKADE.templates.refund,
        claimOnchain: BITCOIN.templates.claim,
        refundOnchain: BITCOIN.templates.refund,
      },
      delays: ARKADE.delays,
      maxFee: { arkade: ARKADE.maxFee, bitcoin: BITCOIN.maxFee },
    },
    bitcoin: { esploraUrl: 'http://localhost:3000/api', minConfirmations: 1 },
    lightning: {
      ...lndCredentials('ir-lnd-peer', 10010),
      maxFee: 100,
      blockSeconds: { fastest: BLOCK_SECONDS, slowest: BLOCK_SECONDS },
    },
    pricing: { feeBps: 100, quoteForSeconds: 600, lockForSeconds: 7200, collectWindowSeconds: 600 },
    scheduler: { everyMs: 1000 },
  }
  const path = join(dir, 'solver.json')
  writeFileSync(path, JSON.stringify(config))
  child = spawn('node', ['--enable-source-maps', '--experimental-eventsource', 'dist/interface/cli.js', path], {
    cwd: PACKAGE,
  })
  createInterface({ input: child.stdout! }).on('line', (line) => {
    log('cli', line)
    try {
      events.push(JSON.parse(line) as Record<string, unknown>)
    } catch {
      // not one of ours
    }
  })
  child.stderr!.on('data', (chunk) => log('cli stderr', String(chunk).trim()))
}, 300_000)

afterAll(() => {
  if (child?.exitCode === null) child.kill('SIGKILL')
})

describe('arkade-solver, the process', () => {
  it('starts from its config, quotes and settles a swap over HTTP, and stops on SIGTERM', async () => {
    const { arkadeAddress } = (await next('wallet')) as { arkadeAddress: string }
    const program = Buffer.from(ArkAddress.decode(arkadeAddress).vtxoTaprootKey).toString('hex')
    log('fund the solver', arkSend(arkadeAddress, 500_000n))
    while ((await arkadeBalance(program)) < 500_000n) await sleep(1_000)
    const { http } = (await next('started')) as { http: string }

    const { secret, hash } = newSecret()
    const client = keyParty()
    const info = (await (await fetch('http://localhost:7070/v1/info')).json()) as { signerPubkey: string }
    const payout = new ArkAddress(
      Buffer.from(info.signerPubkey.slice(2), 'hex'),
      Buffer.from(client.program!, 'hex'),
      'tark',
    ).encode()
    const response = await fetch(`${http}/v1/swap`, {
      method: 'POST',
      body: JSON.stringify({
        v: 1,
        type: 'rfq_request',
        rfq_id: hash,
        pair: 'lightning:BTC->arkade:BTC',
        amount_side: 'from',
        amount: '30000',
        contract_versions: ['vhtlc-v1'],
        profile: { payment_hash: hash, payout_address: payout, payout_pubkey: client.program },
      }),
    })
    const quote = (await response.json()) as { profile: { invoice: string } }
    expect(response.status).toBe(201)
    const paying = payInBackground(quote.profile.invoice)

    // The client only knows its quote: it waits for the payout to appear at the address it derives, then claims.
    const admin = (await next('started')) as { admin: string }
    const contract = async () => {
      for (;;) {
        const detail = (await (
          await fetch(`${admin.admin}/v1/solutions/${hash}`, { headers: { authorization: `Bearer ${TOKEN}` } })
        ).json()) as { solution: { legs: { id: string; state: string; contract: never }[] } }
        const out = detail.solution.legs.find((leg) => leg.id === 'out')!
        if (out.state === 'locked') return out.contract
        await sleep(1_000)
      }
    }
    log('client claim', await clientClaim(ids.template_claim!, await contract(), secret))
    for (;;) {
      const status = (await (await fetch(`${http}/v1/rfq/${hash}`)).json()) as { state: string }
      if (status.state === 'settled') break
      await sleep(1_000)
    }
    expect(await paying).toMatch(/SUCCEEDED/)
    expect(await arkadeBalance(client.program!)).toBe(29_700n)

    child.kill('SIGTERM')
    await next('stopped', 30_000)
    expect(events.filter((each) => each.event === 'fault' || each.event === 'fatal')).toEqual([])
  })
})
