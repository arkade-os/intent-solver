import type { RelayConnection, RelayEvent, RelayFilter, RelaySubscription } from './connection.js'

const MAX_SEEN_EVENT_IDS = 4096

/**
 * Presents several relay connections as one transport: publishes fan out,
 * subscriptions merge events, and repeated delivery is suppressed by event id.
 */
export const multiRelayConnection = (connections: readonly RelayConnection[]): RelayConnection => {
  if (connections.length === 0) throw new Error('at least one relay connection is required')

  return {
    publish: async (event) => {
      await Promise.all(connections.map((connection) => connection.publish(event)))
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
          await Promise.all(subscriptions.map((subscription) => subscription.close()))
        },
      }
    },
    isConnected: () => connections.some((connection) => connection.isConnected()),
    close: async () => {
      await Promise.all(connections.map((connection) => connection.close()))
    },
  }
}
