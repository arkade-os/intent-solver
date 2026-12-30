export type Column = string | number | null

export const numberOrNull = (value: Column | undefined): number | null =>
  value === null || value === undefined ? null : Number(value)

export const textOrNull = (value: Column | undefined): string | null =>
  value === null || value === undefined ? null : String(value)
