#!/usr/bin/env node
// The long comparison of the model against production, with the seeds of each route split over the cores.
//
//   node scripts/compare-with-production.mjs [--seeds 24000] [--jobs 4] [--out <dir>] [route ...]
//
// Routes: send, onchain, receive, asset. All four when none is named.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const ROUTES = {
  send: { env: 'SEND_ADVANCE', file: 'lightningSendAdvanceVsToday' },
  onchain: { env: 'ONCHAIN_ADVANCE', file: 'onchainSendAdvanceVsToday' },
  receive: { env: 'RECEIVE_ADVANCE', file: 'lightningReceiveAdvanceVsToday' },
  asset: { env: 'ASSET_ADVANCE', file: 'assetRfqAdvanceVsToday' },
}
// The harness compares in batches of this many, so a shard is a whole number of them.
const BATCH = 200
const MAX_FIRST_SEEDS = 5

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { seeds: { type: 'string' }, jobs: { type: 'string' }, out: { type: 'string' } },
})
const seeds = Number(values.seeds ?? 24_000)
// Bounded by memory, not cores: a shard holds its scenarios' databases, and a machine that swaps runs slower than one core.
const jobs = Number(values.jobs ?? Math.min(4, availableParallelism()))
const out = values.out ?? mkdtempSync(join(tmpdir(), 'compare-with-production-'))
const routes = positionals.length > 0 ? positionals : Object.keys(ROUTES)
const unknown = routes.filter((route) => !(route in ROUTES))
if (unknown.length > 0 || !(seeds > 0) || !(jobs > 0)) {
  console.error(`usage: compare-with-production.mjs [--seeds n] [--jobs n] [--out dir] [${Object.keys(ROUTES).join('|')} ...]`)
  process.exit(2)
}
mkdirSync(out, { recursive: true })

// Small, so that progress is seen often and no process holds many scenarios at once.
const shardSeeds = 6 * BATCH
const shards = routes.flatMap((route) =>
  Array.from({ length: Math.ceil(seeds / shardSeeds) }, (_, index) => {
    const from = index * shardSeeds
    return { route, from, seeds: Math.min(shardSeeds, seeds - from), report: join(out, `${route}-${from}.json`) }
  }),
)

const run = (shard) =>
  new Promise((resolve) => {
    const { env, file } = ROUTES[shard.route]
    const child = spawn('node_modules/.bin/vitest', ['run', `test/next/application/${file}.test.ts`], {
      env: {
        ...process.env,
        [`${env}_SEEDS`]: String(shard.seeds),
        [`${env}_FROM`]: String(shard.from),
        [`${env}_REPORT`]: shard.report,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let log = ''
    child.stdout.on('data', (chunk) => (log += chunk))
    child.stderr.on('data', (chunk) => (log += chunk))
    child.on('close', (code) => {
      writeFileSync(shard.report.replace(/\.json$/, '.log'), log)
      resolve({ ...shard, code })
    })
  })

const startedAt = Date.now()
const secondsSince = (at) => Math.round((Date.now() - at) / 1000)
const showProgress = (finished) => {
  const elapsed = secondsSince(startedAt)
  const left = Math.round((elapsed / done.length) * (shards.length - done.length))
  const failed = finished.code === 0 ? '' : `  FAILED ${finished.route} from seed ${finished.from}`
  const line = `${done.length}/${shards.length} shards  ${Math.round((100 * done.length) / shards.length)}%  ${elapsed}s gone, about ${left}s left${failed}`
  process.stderr.write(process.stderr.isTTY && failed === '' ? `\r${line}\x1b[K` : `${line}\n`)
}

// Interleaved by route, so the time left is not guessed from the fastest route alone.
const pending = shards.toSorted((a, b) => a.from - b.from)
const done = []
const worker = async () => {
  for (let shard = pending.shift(); shard !== undefined; shard = pending.shift()) {
    const finished = await run(shard)
    done.push(finished)
    showProgress(finished)
  }
}
await Promise.all(Array.from({ length: jobs }, worker))
if (process.stderr.isTTY) {
  process.stderr.write('\n')
}

const addCounts = (into, from) => {
  for (const [key, count] of Object.entries(from)) {
    into[key] = (into[key] ?? 0) + count
  }
}

const merge = (reports) => {
  const merged = {
    from: 0,
    seeds,
    identical: 0,
    classed: 0,
    skipped: {},
    classes: {},
    unexplained: [],
    unexplainedScenarios: 0,
    breaches: [],
    waived: {},
    drifted: 0,
    followed: 0,
    actedWhileHalted: [],
  }
  for (const report of reports) {
    for (const key of ['identical', 'classed', 'unexplainedScenarios', 'drifted', 'followed']) {
      merged[key] += report[key]
    }
    for (const key of ['unexplained', 'breaches', 'actedWhileHalted']) {
      merged[key].push(...report[key])
    }
    addCounts(merged.skipped, report.skipped)
    addCounts(merged.waived, report.waived)
    for (const [name, found] of Object.entries(report.classes)) {
      const into = (merged.classes[name] ??= { ...found, scenarios: 0, alone: 0, endTheSame: 0, callsAlike: 0, moreCalls: {}, firstSeeds: [] })
      for (const key of ['scenarios', 'alone', 'endTheSame', 'callsAlike']) {
        into[key] += found[key]
      }
      addCounts(into.moreCalls, found.moreCalls)
      into.firstSeeds = [...into.firstSeeds, ...found.firstSeeds].sort((a, b) => a - b).slice(0, MAX_FIRST_SEEDS)
    }
  }
  return merged
}

let isClean = true
for (const route of routes) {
  const mine = done.filter((shard) => shard.route === route).sort((a, b) => a.from - b.from)
  const unreported = mine.filter((shard) => {
    try {
      shard.tally = JSON.parse(readFileSync(shard.report, 'utf8'))
      return false
    } catch {
      return true
    }
  })
  if (unreported.length > 0) {
    isClean = false
    console.log(`${route}: no report from the shards at ${unreported.map((shard) => shard.from).join(', ')}; see ${out}`)
    continue
  }
  const merged = merge(mine.map((shard) => shard.tally))
  writeFileSync(join(out, `${route}.json`), JSON.stringify(merged, null, 1))
  const failed = mine.filter((shard) => shard.code !== 0).map((shard) => shard.from)
  isClean &&= failed.length === 0 && merged.unexplainedScenarios === 0 && merged.breaches.length === 0
  console.log(
    `${route}: ${merged.identical} identical, ${merged.classed} classed in ${Object.keys(merged.classes).length} classes, ` +
      `${merged.unexplainedScenarios} unexplained, ${merged.breaches.length} breaches, skipped ${JSON.stringify(merged.skipped)}` +
      (failed.length > 0 ? `, failed shards at ${failed.join(', ')}` : ''),
  )
}
console.log(`${secondsSince(startedAt)}s, reports in ${out}`)
process.exit(isClean ? 0 : 1)
