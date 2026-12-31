import { Unhandled } from './error.js'

export const assertUnreachable = (value: never): never => {
  throw new Unhandled(value)
}
