import { nonEmpty, type Brand } from './brand.js'

/** The script an output is locked under, in hex: it says who can spend it. */
export type OutputScript = Brand<string, 'OutputScript'>
export const OutputScript = { of: (value: string): OutputScript => nonEmpty('output script', value) }
