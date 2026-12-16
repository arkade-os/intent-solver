import { describe, expect, it, vi } from 'vitest'
import { devCodec, type WireCodec } from '@arkade-os/solver-transport/relay/connection.js'
import type {
  RelayConnection,
  RelayEvent,
  RelayFilter,
  RelaySubscription,
} from '@arkade-os/solver-transport/relay/connection.js'
import { multiRelayConnection } from '@arkade-os/solver-transport/relay/multi.js'

const relay = () => {
  const handlers: ((event: RelayEvent) => void | Promise<void>)[] = []
  const published: RelayEvent[] = []
  let connected = false
  const closeSubscription = vi.fn(async () => {})
  const connection: RelayConnection = {
    publish: async (event) => {
      published.push(event)
    },
    subscribe: async (_filter: RelayFilter, onEvent): Promise<RelaySubscription> => {
      handlers.push(onEvent)
      return { close: closeSubscription }
    },
    isConnected: () => connected,
    close: vi.fn(async () => {}),
  }
  return {
    connection,
    handlers,
    published,
    closeSubscription,
    setConnected: (value: boolean) => {
      connected = value
    },
    emit: async (event: RelayEvent) => Promise.all(handlers.map((handler) => handler(event))),
  }
}

const event = (id: string): RelayEvent => ({
  id,
  author: 'author',
  createdAtMs: 1,
  payload: { type: 'rfq_request' },
})

describe('multiRelayConnection', () => {
  it('fans publishes out and forwards redeliveries to the handler', async () => {
    const first = relay()
    const second = relay()
    const connection = multiRelayConnection([first.connection, second.connection])
    const received: RelayEvent[] = []
    await connection.subscribe({ recipient: 'solver' }, (incoming) => void received.push(incoming))
    const request = event('same-event')

    await Promise.all([first.emit(request), second.emit(request)])
    await connection.publish(request)

    await first.emit(request)
    expect(received).toEqual([request, request, request])
    expect(first.published).toEqual([request])
    expect(second.published).toEqual([request])
  })

  it('routes replies to the originating relay and connected relays only', async () => {
    const first = relay()
    const second = relay()
    const third = relay()
    first.setConnected(true)
    second.setConnected(true)
    const connection = multiRelayConnection([first.connection, second.connection, third.connection])
    await connection.subscribe({}, async (request, delivery) => {
      first.setConnected(false)
      await delivery!.publish(request)
    })

    await first.emit(event('reply'))

    expect(first.published).toEqual([event('reply')])
    expect(second.published).toEqual([event('reply')])
    expect(third.published).toEqual([])
  })

  it('reports connected when any relay is connected and closes every connection', async () => {
    const first = relay()
    const second = relay()
    const connection = multiRelayConnection([first.connection, second.connection])

    expect(connection.isConnected()).toBe(false)
    second.setConnected(true)
    expect(connection.isConnected()).toBe(true)
    await connection.close()

    expect(first.connection.close).toHaveBeenCalledOnce()
    expect(second.connection.close).toHaveBeenCalledOnce()
  })

  it('closes subscriptions on every relay when the merged subscription is closed', async () => {
    const first = relay()
    const second = relay()
    const connection = multiRelayConnection([first.connection, second.connection])
    const subscription = await connection.subscribe({}, () => {})

    await subscription.close()

    expect(first.closeSubscription).toHaveBeenCalledOnce()
    expect(second.closeSubscription).toHaveBeenCalledOnce()
  })

  it('closes already-opened subscriptions when a later subscribe fails', async () => {
    const first = relay()
    const second = relay()
    const failure = new Error('subscribe failed')
    vi.spyOn(second.connection, 'subscribe').mockRejectedValue(failure)
    const connection = multiRelayConnection([first.connection, second.connection])

    await expect(connection.subscribe({}, () => {})).rejects.toBe(failure)

    expect(first.closeSubscription).toHaveBeenCalledOnce()
  })

  it('refuses connections with different wire codecs', () => {
    const first = relay()
    const second = relay()
    const otherCodec: WireCodec = { ...devCodec }

    expect(() =>
      multiRelayConnection([
        { ...first.connection, wireCodec: devCodec },
        { ...second.connection, wireCodec: otherCodec },
      ]),
    ).toThrow('multi-relay connections must share a wire codec')
  })

  it('refuses an empty relay group', () => {
    expect(() => multiRelayConnection([])).toThrow('at least one relay connection is required')
  })
})
