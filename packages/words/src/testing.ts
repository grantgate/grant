// SPDX-License-Identifier: Apache-2.0
// For the tests of whoever says something: nothing may be told beside the English that the English does not.

import { type Field, type Joined, type Kind, SAYINGS, type Words } from './index.ts'

/** The parameters of a saying that its English does not hold, and an id that is not one. Empty is right. */
export function untold(
    answer: { words?: Words | Joined | undefined } & Partial<Record<Field, unknown>>
): string[] {
    const { words } = answer
    if (!words) return ['no words']
    if (!('id' in words)) {
        return (['message', 'hint'] as const).flatMap((field) =>
            (words[field] ?? []).flatMap((each) => {
                if ('id' in each) return untold({ ...answer, words: each })
                const whole = String(answer[field] ?? '')

                return whole.includes(each.english) ? [] : [`not in the ${field}: ${each.english}`]
            })
        )
    }

    const saying = Object.hasOwn(SAYINGS, words.id) ? SAYINGS[words.id as keyof typeof SAYINGS] : undefined
    if (!saying) return [`unknown id ${words.id}`]

    const english = saying.fields.map((field) => String(answer[field] ?? '')).join('\n')
    const kinds: Readonly<Record<string, Kind>> = saying.params
    const given = words.params ?? {}
    const named = new Set([...Object.keys(kinds), ...Object.keys(given)])

    return [...named].filter((name) => {
        const kind = kinds[name]
        const value = given[name]
        if (kind === undefined || value === undefined) return true
        // One of a closed set says which sentence is meant, and a time may be written in another way.
        if (kind === 'time' || typeof kind !== 'string') return false

        return [value].flat().some((each) => !english.includes(String(each)))
    })
}
