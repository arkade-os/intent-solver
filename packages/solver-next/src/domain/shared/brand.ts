import { EmptyValue } from './error.js'

declare const brand: unique symbol

export type Brand<T, Name extends string> = T & { readonly [brand]: Name }

export type ValueOf<T> = T[keyof T]

export const nonEmpty = <B extends Brand<string, string>>(name: string, value: string): B => {
  if (value === '') {
    throw new EmptyValue(name)
  }
  return value as B
}
