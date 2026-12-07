// SPDX-License-Identifier: Apache-2.0
// Port interfaces. Adapters live in apps/* and packages/db; core never imports them (09 §5.2).

export interface Clock {
    now(): Date
}

export interface IdGenerator {
    /** UUIDv7, so ids sort by creation time (D-21). */
    next(): string
}
