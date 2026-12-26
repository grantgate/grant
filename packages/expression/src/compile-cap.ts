// SPDX-License-Identifier: Apache-2.0
// The way to bound what the regexes of a config take of a thread, as neither a compile nor a search can be
// interrupted: each is priced before it is made, a compile by its text and a search by its program and text,
// and together they have so many units. Nothing else is asked, so the answer is the same on every machine,
// every time, and whatever is compiled already.

/** What the regexes of one check may still cost (newPatternCap). Whatever is run with the same one shares it. */
export interface PatternCap {
    /** What compiling a pattern costs, from its text; `glob` says that it is what a glob is translated to. */
    readonly price: (pattern: string, glob?: boolean) => number
    /** Units left. */
    left: number
    /** What each pattern compiled here has been paid for with. */
    readonly paid: Map<string, number>
    /**
     * How many times a pattern or a search was refused, whatever became of the OverCap. From the first time on,
     * every search is, and every pattern that there is anything left to pay of.
     */
    refused: number
}

/** A regex asked for, and whether as what a glob is translated to. */
export type Asked = readonly [pattern: string, glob: boolean]

/** Thrown in place of a compile or a search that there are no units for. It says nothing of what was written. */
export class OverCap extends Error {
    override name = 'OverCap'

    constructor() {
        super('There were no units left for a regex')
    }
}

let current: { cap: PatternCap; unjudged: Map<string, unknown> } | undefined
/** Where the patterns asked for are noted, while noting() runs. */
let noted: Asked[] | undefined

/**
 * Runs `run`, which has to be synchronous, with what its regexes cost taken off `cap`. Once one is refused no
 * other is compiled: OverCap is thrown instead. A condition is still read and checked.
 */
export function compilingWithin<Result>(cap: PatternCap, run: () => Result): Result {
    const before = current
    current = { cap, unjudged: new Map() }

    try {
        return run()
    } finally {
        current = before
    }
}

/** Runs `run` under no cap: for a pattern that is Grant's own, which is no part of what a config comes to. */
export function compilingFreely<Result>(run: () => Result): Result {
    const before = [current, noted] as const
    current = undefined
    noted = undefined

    try {
        return run()
    } finally {
        ;[current, noted] = before
    }
}

function take(cap: PatternCap, units: number): void {
    if (cap.refused > 0 || units > cap.left) {
        cap.refused++
        throw new OverCap()
    }

    cap.left -= units
}

/** Asked before a regex is compiled, or given as it is kept: takes what it costs off the cap, once. */
export function payFor(pattern: string, glob = false): void {
    noted?.push([pattern, glob])

    if (!current) return

    const { cap } = current
    const price = cap.price(pattern, glob)
    // The regex of a glob may be written as one too, which costs more: what is owed is what has not been paid,
    // so that the two come to the same in either order.
    const owed = price - (cap.paid.get(pattern) ?? 0)

    if (owed <= 0) return

    take(cap, owed)
    cap.paid.set(pattern, price)
}

/** Takes a search off the cap, if there is one, as often as it is made: a check searches every default. */
export function payForSearch(units: number): void {
    if (current) take(current.cap, units)
}

/** What `run` gives, and the patterns it asked for in the order it did. */
export function noting<Result>(run: () => Result): [Result, readonly Asked[]] {
    const before = noted
    const patterns: Asked[] = []
    noted = patterns

    try {
        return [run(), patterns]
    } finally {
        noted = before
    }
}

/** Pays for patterns that were asked for before, as if they were now; false where one is refused. */
export function affords(patterns: readonly Asked[]): boolean {
    try {
        for (const [pattern, glob] of patterns) payFor(pattern, glob)

        return true
    } catch (error) {
        if (!(error instanceof OverCap)) throw error

        return false
    }
}

/** Where this run keeps what it could not judge, so as not to read it again each time it is asked for. */
export const unjudgedInRun = <Value>() => current?.unjudged as Map<string, Value> | undefined
