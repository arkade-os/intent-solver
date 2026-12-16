import { describe, expect, it, vi } from 'vitest'
import type { lookup } from 'node:dns/promises'
import { createConnection, type Socket } from 'node:net'
import { RateLimiter } from '@arkade-os/solver-core/core/rateLimit.js'
import {
  createPinnedTaxiFetch,
  guardedTaxiFetch,
  normalizeTaxiUrl,
  publicTaxiAddress,
  TaxiConnectError,
  TaxiLookupError,
  TaxiRateLimitedError,
} from '@arkade-os/solver-app/ops/taxiUrlGuard.js'

const mainnet = { isMainnet: true, allowPrivate: false }
const regtest = { isMainnet: false, allowPrivate: false }
const resolver = (...answers: { address: string; family: number }[]) =>
  (async () => answers) as unknown as typeof lookup
const limiter = () => new RateLimiter(10, 60, () => 0)

describe('a request-named Taxi URL', () => {
  it('normalises a public https origin', () => {
    expect(normalizeTaxiUrl('https://Taxi.Example.com./', mainnet)).toBe('https://taxi.example.com')
    expect(normalizeTaxiUrl('https://taxi.example.com:443/v1', mainnet)).toBe('https://taxi.example.com/v1')
  })

  it.each([
    ['http://taxi.example.com', 'https on mainnet'],
    ['https://taxi.example.com:8443', 'port 443'],
    ['https://93.184.216.34', 'DNS name'],
    ['https://user:pw@taxi.example.com', 'credentials'],
    ['https://taxi.example.com/?a=1', 'query'],
    ['https://taxi.example.com/#f', 'fragment'],
    ['https://localhost../', 'empty label'],
    ['ftp://taxi.example.com', 'http or https'],
    ['taxi.example.com', 'absolute URL'],
  ])('refuses %s on mainnet', (raw, reason) => {
    expect(() => normalizeTaxiUrl(raw, mainnet)).toThrow(reason)
  })

  it.each([
    'http://localhost:3000',
    'http://127.0.0.1',
    'http://10.1.2.3',
    'http://100.64.0.1',
    'http://169.254.169.254',
    'http://172.16.0.1',
    'http://192.168.1.1',
    'http://192.0.2.0',
    'http://192.0.2.255',
    'http://198.51.100.0',
    'http://198.51.100.255',
    'http://203.0.113.0',
    'http://203.0.113.255',
    'http://[::1]',
    'http://[::]',
    'http://[fd00::1]',
    'http://[fe80::1]',
    'http://[fec0::1]',
    'http://[feff::1]',
    'http://[::ffff:127.0.0.1]',
    'http://[::a00:1]',
    'http://[::100]',
    'http://[64:ff9b::a00:1]',
    'http://[64:ff9b::100]',
    'http://[64:ff9b:1::a00:1]',
    'http://[2002:a00:1::]',
    'http://[2001::1]',
    'http://[2001:2::1]',
    'http://[2001:1::1]',
    'http://[2001:3::1]',
    'http://[2001:10::1]',
    'http://[2001:1ff::1]',
    'http://[2001:db8::1]',
    'http://[3fff::1]',
    'http://[3fff:fff::1]',
    'http://[ff02::1]',
    'http://[4000::1]',
    'http://taxi',
    'http://taxi.internal',
    'http://taxi.local.',
  ])('refuses the private host %s', (raw) => {
    expect(() => normalizeTaxiUrl(raw, regtest)).toThrow('must not be private')
  })

  it('admits a private host only when the composition root allows it', () => {
    expect(normalizeTaxiUrl('http://taxi:3000', { isMainnet: false, allowPrivate: true })).toBe('http://taxi:3000')
  })

  it.each(['192.0.1.255', '192.0.3.0', '198.51.99.255', '198.51.101.0', '203.0.112.255', '203.0.114.0'])(
    'admits %s, a public address next to a documentation range',
    (address) => {
      expect(normalizeTaxiUrl(`http://${address}`, regtest)).toBe(`http://${address}`)
    },
  )

  it.each(['2606:4700:4700::1111', '3fff:1000::1', '2001:200::1'])('admits the global unicast host %s', (address) => {
    expect(normalizeTaxiUrl(`http://[${address}]`, regtest)).toBe(`http://[${address}]`)
  })
})

describe('the address a Taxi host resolves to', () => {
  it('refuses a name with any private answer, or with none', async () => {
    const mixed = vi.fn(resolver({ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }))
    await expect(publicTaxiAddress('taxi.example.com', mixed as unknown as typeof lookup)).rejects.toThrow(
      'private address',
    )
    expect(mixed).toHaveBeenCalledWith('taxi.example.com', expect.objectContaining({ all: true }))
    const mapped = resolver({ address: '::ffff:7f00:1', family: 6 })
    await expect(publicTaxiAddress('taxi.example.com', mapped)).rejects.toThrow('private address')
    await expect(publicTaxiAddress('taxi.example.com', resolver())).rejects.toThrow('no addresses')
  })

  it.each(['64:ff9b::100', '::100'])('refuses %s, whose IPv4 tail is 0.0.1.0', async (address) => {
    await expect(publicTaxiAddress('taxi.example.com', resolver({ address, family: 6 }))).rejects.toThrow(
      'private address',
    )
  })

  it.each([
    ['192.0.2.0', '192.0.1.255'],
    ['192.0.2.255', '192.0.3.0'],
    ['198.51.100.0', '198.51.99.255'],
    ['198.51.100.255', '198.51.101.0'],
    ['203.0.113.0', '203.0.112.255'],
    ['203.0.113.255', '203.0.114.0'],
  ])('refuses the documentation address %s and keeps the adjacent %s', async (refused, admitted) => {
    await expect(publicTaxiAddress('taxi.example.com', resolver({ address: refused, family: 4 }))).rejects.toThrow(
      'private address',
    )
    await expect(publicTaxiAddress('taxi.example.com', resolver({ address: admitted, family: 4 }))).resolves.toEqual([
      { address: admitted, family: 4 },
    ])
  })

  it.each([
    ['2001:db8::1', '2606:4700:4700::1111'],
    ['2001:1ff::1', '2001:200::1'],
    ['3fff::1', '3fff:1000::1'],
    ['ff02::1', '2a00:1450:4001::1'],
    ['4000::1', '2001:4860:4860::8888'],
  ])('refuses the non-global answer %s and keeps the global %s', async (refused, admitted) => {
    await expect(publicTaxiAddress('taxi.example.com', resolver({ address: refused, family: 6 }))).rejects.toThrow(
      'private address',
    )
    await expect(publicTaxiAddress('taxi.example.com', resolver({ address: admitted, family: 6 }))).resolves.toEqual([
      { address: admitted, family: 6 },
    ])
  })

  it.each(['::ffff:10.0.0.1', '::10.0.0.1'])('refuses %s, an answer with a dotted IPv4 tail', async (address) => {
    await expect(publicTaxiAddress('taxi.example.com', resolver({ address, family: 6 }))).rejects.toThrow(
      'private address',
    )
  })

  it('returns every answer when every one is public, so the connection can fall back', async () => {
    const answers = resolver(
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1::1', family: 6 },
      { address: '64:ff9b::5db8:d822', family: 6 },
      { address: '::ffff:8.8.8.8', family: 6 },
    )
    await expect(publicTaxiAddress('taxi.example.com', answers)).resolves.toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1::1', family: 6 },
      { address: '64:ff9b::5db8:d822', family: 6 },
      { address: '::ffff:8.8.8.8', family: 6 },
    ])
  })
})

describe('a guarded Taxi fetch', () => {
  it('refuses a redirect even from a fetch that ignored redirect: error', async () => {
    const base = vi.fn<typeof fetch>(async () => new Response(null, { status: 302 }))
    await expect(guardedTaxiFetch(base, limiter())('https://taxi.example.com/v1/quote')).rejects.toThrow('redirect')
    expect(base.mock.calls[0]![1]).toMatchObject({ redirect: 'error' })
  })

  it('refuses a body over the cap, declared or streamed', async () => {
    const big = new Uint8Array(256 * 1024 + 1)
    const declared = async () => new Response(big, { headers: { 'content-length': String(big.length) } })
    await expect(guardedTaxiFetch(declared, limiter())('https://taxi.example.com')).rejects.toThrow('content-length')
    const cancel = vi.fn()
    // Each chunk under the cap, so only a running total refuses; the third keeps the stream open to cancel.
    const half = new Uint8Array(128 * 1024 + 1)
    const streamed = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of [half, half, half]) controller.enqueue(chunk)
            controller.close()
          },
          cancel,
        }),
      )
    await expect(guardedTaxiFetch(streamed, limiter())('https://taxi.example.com')).rejects.toThrow('over 262144 bytes')
    expect(cancel).toHaveBeenCalledOnce()
  })

  it.each([
    ['a redirect', { status: 302 }, 'redirect'],
    ['an oversized declared length', { headers: { 'content-length': String(256 * 1024 + 1) } }, 'content-length'],
  ])('cancels the body of %s it refuses on headers alone', async (_what, init, reason) => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({ cancel })
    const guarded = guardedTaxiFetch(async () => new Response(body, init), limiter())
    await expect(guarded('https://taxi.example.com')).rejects.toThrow(reason)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('keeps the header refusal when cancelling its body fails', async () => {
    const body = new ReadableStream<Uint8Array>({
      cancel: () => {
        throw new Error('cancel failed')
      },
    })
    const guarded = guardedTaxiFetch(async () => new Response(body, { status: 302 }), limiter())
    await expect(guarded('https://taxi.example.com')).rejects.toThrow('redirect')
  })

  it.each([204, 205])('passes a %i through with the null body its status requires', async (status) => {
    const reply = await guardedTaxiFetch(
      async () => new Response(null, { status }),
      limiter(),
    )('https://taxi.example.com')
    expect(reply.status).toBe(status)
    expect(reply.body).toBeNull()
  })

  it('spends the host budget before the network, and the global one only after it', async () => {
    const base = vi.fn<typeof fetch>(async () => new Response('{}'))
    const global = new RateLimiter(2, 60, () => 0)
    const guarded = guardedTaxiFetch(base, new RateLimiter(1, 60, () => 0), { global })
    await guarded('https://a.example.com')
    const perHost = await guarded('https://a.example.com').catch((error: unknown) => error)
    expect(perHost).toBeInstanceOf(TaxiRateLimitedError)
    expect(String(perHost)).toContain('rate-limited: a.example.com')
    await guarded('https://b.example.com')
    const everyHost = await guarded('https://c.example.com').catch((error: unknown) => error)
    expect(everyHost).toBeInstanceOf(TaxiRateLimitedError)
    expect(String(everyHost)).toContain('across every host')
    expect(base).toHaveBeenCalledTimes(2)
  })

  it('leaves the host budget intact when the global one refuses, so its own window still serves', async () => {
    const base = vi.fn<typeof fetch>(async () => new Response('{}'))
    let now = 0
    // The host window outlasts the global one, so only the global budget turns over below.
    const global = new RateLimiter(1, 60, () => now)
    const guarded = guardedTaxiFetch(base, new RateLimiter(2, 600, () => now), { global })
    await guarded('https://a.example.com')
    const refused = await guarded('https://a.example.com').catch((error: unknown) => error)
    expect(String(refused)).toContain('across every host')
    now = 60
    const after = await guarded('https://a.example.com').catch((error: unknown) => error)
    expect(after).toBeInstanceOf(Response)
    expect(base).toHaveBeenCalledTimes(2)
  })

  it('times out a pinned body that outlasts the deadline after prompt headers', async () => {
    const { createServer } = await import('node:http')
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      if (request.url === '/prompt') response.end('{}')
      else response.write('{')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const pinned = createPinnedTaxiFetch(async () => [{ address: '127.0.0.1', family: 4 }])
    const answered: string[] = []
    const recorded: typeof fetch = async (input, init) => {
      const response = await pinned(input, init)
      answered.push(new URL(String(input)).pathname)
      return response
    }
    const guarded = guardedTaxiFetch(recorded, limiter(), { timeoutMs: 500 })
    let stall: NodeJS.Timeout | undefined
    const stalled = new Promise<never>((_, reject) => {
      stall = setTimeout(reject, 3_000, new Error('body read never settled'))
    })
    try {
      expect(await (await guarded(`http://taxi.example:${port}/prompt`)).json()).toEqual({})
      await expect(Promise.race([guarded(`http://taxi.example:${port}/slow`), stalled])).rejects.toThrow(/abort/i)
      expect(answered).toEqual(['/prompt', '/slow'])
    } finally {
      clearTimeout(stall)
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('the pinned Taxi fetch', () => {
  it('connects to the address it pinned and carries the request and reply through', async () => {
    const { createServer } = await import('node:http')
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        response.setHeader('content-type', 'application/json')
        const { host, 'content-length': length, 'transfer-encoding': encoding } = request.headers
        response.end(JSON.stringify({ method: request.method, host, length, encoding, body }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const pinned: string[] = []
    const pinnedFetch = createPinnedTaxiFetch(async (host) => {
      pinned.push(host)
      return [{ address: '127.0.0.1', family: 4 }]
    })
    try {
      const reply = await pinnedFetch(`http://taxi.example:${port}/v1/fills`, { method: 'POST', body: 'signed' })
      expect(reply.status).toBe(200)
      expect(await reply.json()).toEqual({ method: 'POST', host: `taxi.example:${port}`, length: '6', body: 'signed' })
      expect(pinned).toEqual(['taxi.example'])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('asks for an identity body, since nothing on the pinned path decodes one', async () => {
    const { createServer } = await import('node:http')
    const { gzipSync } = await import('node:zlib')
    const server = createServer((request, response) => {
      const json = JSON.stringify({ ok: true })
      if (request.headers['accept-encoding'] === 'identity') return void response.end(json)
      response.setHeader('content-encoding', 'gzip')
      response.end(gzipSync(json))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const pinnedFetch = createPinnedTaxiFetch(async () => [{ address: '127.0.0.1', family: 4 }])
    try {
      const reply = await pinnedFetch(`http://taxi.example:${port}/v1/info`, {
        headers: { 'accept-encoding': 'gzip' },
      })
      expect(await reply.json()).toEqual({ ok: true })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('connects directly even when the global agent, and any new agent of its class, proxies', async () => {
    const http = (await import('node:http')).default
    const target = http.createServer((_request, response) => response.end('direct'))
    const proxied: string[] = []
    const proxy = http.createServer((request, response) => {
      proxied.push(request.url ?? '')
      response.end('proxied')
    })
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const port = (target.address() as { port: number }).port
    const proxyPort = (proxy.address() as { port: number }).port
    class Proxying extends http.Agent {
      override createConnection() {
        return createConnection({ host: '127.0.0.1', port: proxyPort })
      }
    }
    const globalAgent = http.globalAgent
    http.globalAgent = new Proxying()
    const pinnedFetch = createPinnedTaxiFetch(async () => [{ address: '127.0.0.1', family: 4 }])
    try {
      const reply = await pinnedFetch(`http://taxi.example:${port}/v1/info`)
      expect(await reply.text()).toBe('direct')
      expect(proxied).toEqual([])
      await new Promise((resolve, reject) =>
        http.get(`http://127.0.0.1:${port}/`, (response) => response.resume().on('end', resolve)).on('error', reject),
      )
      expect(proxied).toEqual(['/'])
    } finally {
      http.globalAgent = globalAgent
      await new Promise<void>((resolve) => target.close(() => resolve()))
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    }
  })

  it('falls back to the second vetted answer, and still writes the POST exactly once', async () => {
    const { createServer } = await import('node:http')
    const bodies: string[] = []
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        bodies.push(body)
        response.end('{"ok":true}')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const pinnedFetch = createPinnedTaxiFetch(async () => [
      { address: '127.0.0.2', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ])
    const { getDefaultAutoSelectFamily, setDefaultAutoSelectFamily } = await import('node:net')
    const processDefault = getDefaultAutoSelectFamily()
    setDefaultAutoSelectFamily(false)
    try {
      const reply = await pinnedFetch(`http://taxi.example:${port}/v1/fills`, { method: 'POST', body: 'signed' })
      expect(await reply.json()).toEqual({ ok: true })
      expect(bodies).toEqual(['signed'])
    } finally {
      setDefaultAutoSelectFamily(processDefault)
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('refuses before connecting when the name resolves to a private address', async () => {
    const resolve = (async () => [{ address: '10.0.0.7', family: 4 }]) as never
    const pinnedFetch = createPinnedTaxiFetch((host) => publicTaxiAddress(host, resolve))
    await expect(pinnedFetch('https://taxi.example/v1/info')).rejects.toThrow('private address')
  })

  it('types a failed lookup as one that never connected, its message kept', async () => {
    const pinnedFetch = createPinnedTaxiFetch(async () => {
      throw new Error('getaddrinfo EAI_AGAIN taxi.example')
    })
    const sent = pinnedFetch('https://taxi.example/v1/fills', { method: 'POST', body: 'signed' })
    await expect(sent).rejects.toBeInstanceOf(TaxiLookupError)
    await expect(sent).rejects.toThrow('getaddrinfo EAI_AGAIN taxi.example')
  })

  it('types a refused connection as one that never connected', async () => {
    const { createServer } = await import('node:net')
    const freed = createServer()
    await new Promise<void>((resolve) => freed.listen(0, '127.0.0.1', resolve))
    const port = (freed.address() as { port: number }).port
    await new Promise<void>((resolve) => freed.close(() => resolve()))
    const pinnedFetch = createPinnedTaxiFetch(async () => [{ address: '127.0.0.1', family: 4 }])
    const sent = pinnedFetch(`http://taxi.example:${port}/v1/fills`, { method: 'POST', body: 'signed' })
    await expect(sent).rejects.toBeInstanceOf(TaxiConnectError)
    await expect(sent).rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } })
  })

  it('leaves an error after the connect untyped, since the request may have left', async () => {
    const { createServer } = await import('node:net')
    const server = createServer((socket) => socket.once('data', () => socket.destroy()))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const pinnedFetch = createPinnedTaxiFetch(async () => [{ address: '127.0.0.1', family: 4 }])
    try {
      const sent = pinnedFetch(`http://taxi.example:${port}/v1/fills`, { method: 'POST', body: 'signed' })
      await expect(sent).rejects.toThrow()
      await expect(sent).rejects.not.toBeInstanceOf(TaxiConnectError)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('rejects rather than crashing when the status is above what a Response holds', async () => {
    const { createServer } = await import('node:net')
    const server = createServer((socket) => {
      socket.on('data', () => socket.end('HTTP/1.1 600 Odd\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}'))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const pinnedFetch = createPinnedTaxiFetch(async () => [{ address: '127.0.0.1', family: 4 }])
    try {
      const sent = pinnedFetch(`http://taxi.example:${port}/v1/fills`, { method: 'POST', body: 'signed' })
      await expect(sent).rejects.toThrow('range of 200 to 599')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('rejects a protocol upgrade and closes the socket Node hands over with it', async () => {
    const { createServer } = await import('node:net')
    let closed: Promise<void> | undefined
    let accepted: Socket | undefined
    const server = createServer((socket) => {
      accepted = socket
      closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
      socket.once('data', () =>
        socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n'),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const pinnedFetch = createPinnedTaxiFetch(async () => [{ address: '127.0.0.1', family: 4 }])
    let stall: NodeJS.Timeout | undefined
    // Raced rather than awaited bare: vitest abandons a timed-out test without unwinding it, so a
    // request that never settles would leave the `finally` below unrun and the server listening.
    const stalled = new Promise<never>((_, reject) => {
      stall = setTimeout(reject, 1_000, new Error('upgrade request never settled'))
    })
    try {
      const sent = pinnedFetch(`http://taxi.example:${port}/v1/fills`, { method: 'POST', body: 'signed' })
      await expect(Promise.race([sent, stalled])).rejects.toThrow('protocol upgrade')
      // Under the test timeout, so a client that leaves the socket open fails here rather than hanging.
      await expect(
        Promise.race([closed, new Promise((_, reject) => setTimeout(reject, 1_000, new Error('socket stayed open')))]),
      ).resolves.toBeUndefined()
    } finally {
      clearTimeout(stall)
      // After the assertion, so this cleanup can never be what makes the regression pass.
      accepted?.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
