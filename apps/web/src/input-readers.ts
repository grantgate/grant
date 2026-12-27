// SPDX-License-Identifier: Apache-2.0
// Where an action reads one of its inputs: a key read somewhere may not change, or what reads it would find
// nothing. Only the action itself can read its inputs (07), and only what is evaluated reads anything.

import { strings } from './action-facts.ts'
import { isObject, keyOf, member } from './draft-document.ts'

type Item = Record<string, unknown>

/** Each text written under `value`. */
function* texts(value: unknown): Generator<string> {
    if (typeof value === 'string') yield value
    else if (Array.isArray(value)) for (const each of value) yield* texts(each)
    else if (isObject(value)) for (const each of Object.values(value)) yield* texts(each)
}

/** What of an input is evaluated, by what it is called: its label and help are only shown. */
const evaluated = (input: Item) => {
    const remote = member(input.options, 'remote')

    return {
        'asked only when': input.visibleWhen,
        default: member(input.default, 'expr'),
        options: [member(remote, 'url'), strings(member(remote, 'dependsOn')).map((key) => `inputs.${key}`)]
    }
}

/**
 * What of `action` reads `input`, in words: empty where nothing does. What the input reads of itself keeps
 * it from being renamed, and goes with it when it is removed: that is asked for with `own`.
 */
export function readersOf(input: Item, action: Item, own = false): string[] {
    const key = input.key
    if (typeof key !== 'string' || !key) return []
    const written = member(action, 'inputs')
    const others = (Array.isArray(written) ? written.filter(isObject) : []).filter(
        (each) => keyOf(each) !== keyOf(input)
    )
    // Of two with one key, the other stays for what reads it.
    if (others.some((each) => each.key === key)) return []

    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const named = new RegExp(`\\binputs\\s*(?:\\.\\s*${escaped}(?!\\w)|\\[\\s*(["'])${escaped}\\1\\s*\\])`)
    const reads = (value: unknown) => [...texts(value)].some((text) => named.test(text))

    return [
        ...(reads(action.mapping) ? ['the mapping'] : []),
        ...(reads(member(action.executor, 'config')) ? ['the executor'] : []),
        ...(reads(action.result) ? ['the result'] : []),
        ...others
            .filter((each) => reads(evaluated(each)))
            .map((each) => `the input ${each.label || each.key}`),
        ...(own ? Object.entries(evaluated(input)) : [])
            .filter(([, value]) => reads(value))
            .map(([name]) => `its own “${name}”`)
    ]
}
