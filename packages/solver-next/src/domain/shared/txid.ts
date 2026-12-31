import { nonEmpty, type Brand } from './brand.js'

export type Txid = Brand<string, 'Txid'>
export const Txid = { of: (value: string): Txid => nonEmpty('txid', value) }
