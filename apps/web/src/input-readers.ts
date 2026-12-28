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
        askedOnlyWhen: input.visibleWhen,
        default: member(input.default, 'expr'),
        options: [member(remote, 'url'), strings(member(remote, 'dependsOn')).map((key) => `inputs.${key}`)]
    }
}

/** Where an input is read, as data for the page to say: a name is the reader's own, never a sentence. */
export type Reader =
    | { kind: 'mapping' | 'executor' | 'result' }
    | { kind: 'input'; name: string }
    | { kind: 'own'; field: 'askedOnlyWhen' | 'default' | 'options' }

/**
 * What of `action` reads `input`: empty where nothing does. What the input reads of itself keeps it from
 * being renamed, and goes with it when it is removed: that is asked for with `own`.
 */
export function readersOf(input: Item, action: Item, own = false): Reader[] {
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
    const fields = Object.entries(evaluated(input)) as Array<
        ['askedOnlyWhen' | 'default' | 'options', unknown]
    >

    return [
        ...(reads(action.mapping) ? ([{ kind: 'mapping' }] as const) : []),
        ...(reads(member(action.executor, 'config')) ? ([{ kind: 'executor' }] as const) : []),
        ...(reads(action.result) ? ([{ kind: 'result' }] as const) : []),
        ...others
            .filter((each) => reads(evaluated(each)))
            .map((each) => ({ kind: 'input' as const, name: String(each.label || each.key) })),
        ...(own ? fields : [])
            .filter(([, value]) => reads(value))
            .map(([field]) => ({ kind: 'own' as const, field }))
    ]
}
