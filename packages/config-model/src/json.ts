// SPDX-License-Identifier: Apache-2.0
// Small helpers for JSON documents. This package targets plain ES2023 (no DOM or Node types), so the Web
// APIs it relies on, which browsers, Node and Workers all provide, are typed here.

/** Deep copy of a JSON value. Config documents hold only JSON, so a round trip is exact. */
export const cloneJson = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))

const { TextEncoder: Encoder } = globalThis as unknown as {
    TextEncoder: new () => { encode(text: string): Uint8Array }
}

export const utf8 = (text: string): Uint8Array => new Encoder().encode(text)
