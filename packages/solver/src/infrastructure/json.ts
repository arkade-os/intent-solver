// JSON has no bigint, so amounts go through as `{ "$bigint": "123" }`.
const TAG = '$bigint'

export const toJson = (data: unknown): string =>
  JSON.stringify(data, (_, item: unknown) => (typeof item === 'bigint' ? { [TAG]: item.toString() } : item))

export const fromJson = <T>(text: string): T =>
  JSON.parse(text, (_, item: unknown) => {
    if (item === null || typeof item !== 'object' || !(TAG in item)) return item
    const digits = (item as Record<string, unknown>)[TAG]
    if (typeof digits !== 'string' || !/^-?[0-9]+$/.test(digits)) throw new Error(`not a stored bigint: ${digits}`)
    return BigInt(digits)
  }) as T
