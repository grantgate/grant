// SPDX-License-Identifier: Apache-2.0
// What an answer has to satisfy, by the type of the input (03 §8.3.2).

import type { InputType } from '@grantgate/config-model'
import { member, type Path } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { Problems } from './problems.tsx'
import { type BoxKind, TypedBox } from './typed-box.tsx'

type Item = Record<string, unknown>

interface Check {
    key: string
    label: string
    kind: BoxKind
    help?: string
}

const LENGTHS: Check[] = [
    { key: 'minLength', label: 'Shortest, in characters', kind: 'number' },
    { key: 'maxLength', label: 'Longest, in characters', kind: 'number' },
    {
        key: 'pattern',
        label: 'Pattern',
        kind: 'text',
        help: 'A regular expression (RE2) the whole value has to match.'
    }
]

const CHECKS: Partial<Record<InputType, Check[]>> = {
    text: LENGTHS,
    textarea: LENGTHS,
    number: [
        { key: 'min', label: 'Smallest', kind: 'number' },
        { key: 'max', label: 'Largest', kind: 'number' },
        { key: 'step', label: 'In steps of', kind: 'number' }
    ],
    multiselect: [
        { key: 'minItems', label: 'Fewest choices', kind: 'number' },
        { key: 'maxItems', label: 'Most choices', kind: 'number' }
    ],
    datetime: [
        {
            key: 'after',
            label: 'Not before',
            kind: 'text',
            help: 'A length of time from now: 0s allows nothing in the past.'
        },
        {
            key: 'before',
            label: 'Not after',
            kind: 'text',
            help: 'A length of time from now, such as 7d for seven days ahead.'
        }
    ]
}

/** What an input of `type` is checked by: none for a type that is no type, as a written one may be. */
export const checksOf = (type: unknown) => (member(CHECKS, String(type)) ?? []) as Check[]

export function InputChecks({
    input,
    live,
    found,
    put
}: {
    input: Item
    /** The published input of the same key. */
    live: Item | undefined
    /** What is wrong with the input's checks. */
    found: readonly Located[]
    /** Writes at `path` of the input. */
    put: (path: Path, value: unknown, kind?: 'typing' | 'choice') => void
}) {
    const checks = checksOf(input.type)
    const written = (member(input, 'validation') ?? {}) as Item
    const rest = found.filter((issue) => !checks.some((check) => check.key === issue.at[5]))

    const write = (key: string, value: unknown) => {
        const last = value === undefined && Object.keys(written).every((each) => each === key)
        // Nothing left to check, and nothing is written where the published input writes nothing.
        if (last && member(live, 'validation') === undefined) put(['validation'], undefined)
        else put(['validation', key], value)
    }

    return (
        <>
            {checks.map(({ key, label, kind, help }) => (
                <TypedBox
                    key={key}
                    label={label}
                    kind={kind}
                    help={help}
                    value={member(written, key)}
                    found={found.filter((issue) => issue.at[5] === key)}
                    onWrite={(value) => write(key, value)}
                />
            ))}
            {rest.length > 0 && <Problems found={rest} />}
        </>
    )
}
