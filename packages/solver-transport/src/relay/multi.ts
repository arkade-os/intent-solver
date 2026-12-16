import {
  relayPublication,
  type RelayConnection,
  type RelayEvent,
  type RelayFilter,
  type RelaySubscription,
} from './connection.js'

const MAX_SEEN_EVENT_IDS = 4096

/**
 * Presents several relay connections as one transport: publishes fan out,
 * subscriptions merge events, and repeated delivery is suppressed by event id.
 */
export const multiRelayConnection = (connections: readonly RelayConnection[]): RelayConnection => {
  if (connections.length === 0) throw new Error('at least one relay connection is required')
  const codecs = new Set(connections.map((connection) => connection.wireCodec).filter((codec) => codec !== undefined))
  if (codecs.size > 1) throw new Error('multi-relay connections must share a wire codec')
  const wireCodec = codecs.values().next().value

  return {
    wireCodec,
    publish: async (event, publication = relayPublication(event)) => {
      const results = await Promise.allSettled(connections.map((c) => c.publish(event, publication)))
      const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      if (failures.length === connections.length)
        throw new AggregateError(
          failures.map((f) => f.reason),
          'all relay publishes failed',
        )
    },
    subscribe: async (filter: RelayFilter, onEvent: (event: RelayEvent) => void | Promise<void>) => {
      const recentIds = new Set<string>()
      const subscriptions: RelaySubscription[] = []
      let active = true
      try {
        for (const connection of connections) {
          subscriptions.push(
            await connection.subscribe(filter, async (event) => {
              if (!active || recentIds.has(event.id)) return
              recentIds.add(event.id)
              // Set preserves insertion order; delete the oldest to keep the window bounded.
              if (recentIds.size > MAX_SEEN_EVENT_IDS) recentIds.delete(recentIds.values().next().value!)
              await onEvent(event)
            }),
          )
        }
      } catch (error) {
        active = false
        const closed = await Promise.allSettled(subscriptions.map((subscription) => subscription.close()))
        const failures = closed.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        if (failures.length > 0) {
          throw new AggregateError(
            [error, ...failures.map((failure) => failure.reason)],
            'relay subscription setup failed and cleanup was incomplete',
          )
        }
        throw error
      }

      return {
        close: async () => {
          active = false
          await Promise.allSettled(subscriptions.map((subscription) => subscription.close()))
        },
      }
    },
    isConnected: () => connections.some((connection) => connection.isConnected()),
    close: async () => {
      await Promise.allSettled(connections.map((connection) => connection.close()))
    },
  }
}
