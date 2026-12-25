// SPDX-License-Identifier: Apache-2.0
// The name someone most likely meant, for a message about one that nothing has.

/** Edits between two names, a swap of neighbours counted as one. */
function edits(a: string, b: string) {
    let before: number[] = []
    let row = Array.from({ length: b.length + 1 }, (_, i) => i)

    for (let i = 1; i <= a.length; i++) {
        const next = [i]

        for (let j = 1; j <= b.length; j++) {
            const kept = (row[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1)
            const swapped = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]

            next.push(
                Math.min(
                    kept,
                    (row[j] as number) + 1,
                    (next[j - 1] as number) + 1,
                    swapped ? (before[j - 2] as number) + 1 : Infinity
                )
            )
        }
        before = row
        row = next
    }

    return row[b.length] as number
}

/**
 * The candidate close enough to `name` to be what was meant, whatever the case of either: one edit for a
 * short name, two otherwise, and always fewer than the name has characters.
 */
export function nearestName(name: string, candidates: Iterable<string>): string | undefined {
    const wanted = name.toLowerCase()
    let found: string | undefined
    let fewest = Math.min(name.length <= 4 ? 1 : 2, name.length - 1) + 1

    for (const candidate of candidates) {
        if (Math.abs(candidate.length - name.length) >= fewest) continue

        const count = edits(wanted, candidate.toLowerCase())

        if (count < fewest) {
            found = candidate
            fewest = count
        }
    }

    return found
}
