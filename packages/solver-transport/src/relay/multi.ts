import {
  relayPublication,
  type RelayConnection,
  type RelayDelivery,
  type RelayEvent,
  type RelayFilter,
  type RelaySubscription,
} from './connection.js'

/**
 * Presents several relay connections as one transport: publishes fan out,
 * and subscriptions merge events without suppressing redelivery.
 */
export const multiRelayConnection = (connections: readonly RelayConnection[]): RelayConnection => {
  if (connections.length === 0) throw new Error('at least one relay connection is required')
  const codecs = new Set(connections.map((connection) => connection.wireCodec).filter((codec) => codec !== undefined))
  if (codecs.size > 1) throw new Error('multi-relay connections must share a wire codec')
  const wireCodec = codecs.values().next().value

  const publish = async (
    event: RelayEvent,
    publication = relayPublication(event),
    targets: readonly RelayConnection[] = connections,
  ): Promise<void> => {
    const results = await Promise.allSettled(targets.map((c) => c.publish(event, publication)))
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failures.length === targets.length)
      throw new AggregateError(
        failures.map((f) => f.reason),
        'all relay publishes failed',
      )
  }
  return {
    wireCodec,
    publish,
    subscribe: async (
      filter: RelayFilter,
      onEvent: (event: RelayEvent, delivery?: RelayDelivery) => void | Promise<void>,
    ) => {
      const subscriptions: RelaySubscription[] = []
      let active = true
      try {
        for (const connection of connections) {
          subscriptions.push(
            await connection.subscribe(filter, async (event) => {
              if (!active) return
              await onEvent(event, {
                publish: (reply) =>
                  publish(
                    reply,
                    undefined,
                    connections.filter((target) => target === connection || target.isConnected()),
                  ),
              })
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
