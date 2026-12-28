// SPDX-License-Identifier: Apache-2.0
// What an answer has to satisfy, by the type of the input (03 §8.3.2).

import type { InputType } from '@grantgate/config-model'
import { useTranslation } from 'react-i18next'
import { member, type Path } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { Problems } from './problems.tsx'
import { type BoxKind, TypedBox } from './typed-box.tsx'

type Item = Record<string, unknown>

type CheckWord =
    | 'inputs.checkMinLength'
    | 'inputs.checkMaxLength'
    | 'inputs.checkPattern'
    | 'inputs.checkPatternHelp'
    | 'inputs.checkMin'
    | 'inputs.checkMax'
    | 'inputs.checkStep'
    | 'inputs.checkMinItems'
    | 'inputs.checkMaxItems'
    | 'inputs.checkAfter'
    | 'inputs.checkAfterHelp'
    | 'inputs.checkBefore'
    | 'inputs.checkBeforeHelp'

interface Check {
    key: string
    label: CheckWord
    kind: BoxKind
    help?: CheckWord
}

const LENGTHS: Check[] = [
    { key: 'minLength', label: 'inputs.checkMinLength', kind: 'whole' },
    { key: 'maxLength', label: 'inputs.checkMaxLength', kind: 'whole' },
    {
        key: 'pattern',
        label: 'inputs.checkPattern',
        kind: 'text',
        help: 'inputs.checkPatternHelp'
    }
]

const CHECKS: Partial<Record<InputType, Check[]>> = {
    text: LENGTHS,
    textarea: LENGTHS,
    number: [
        { key: 'min', label: 'inputs.checkMin', kind: 'number' },
        { key: 'max', label: 'inputs.checkMax', kind: 'number' },
        { key: 'step', label: 'inputs.checkStep', kind: 'number' }
    ],
    multiselect: [
        { key: 'minItems', label: 'inputs.checkMinItems', kind: 'whole' },
        { key: 'maxItems', label: 'inputs.checkMaxItems', kind: 'whole' }
    ],
    datetime: [
        {
            key: 'after',
            label: 'inputs.checkAfter',
            kind: 'text',
            help: 'inputs.checkAfterHelp'
        },
        {
            key: 'before',
            label: 'inputs.checkBefore',
            kind: 'text',
            help: 'inputs.checkBeforeHelp'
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
    const { t } = useTranslation('build')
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
                    label={t(label)}
                    kind={kind}
                    help={help ? t(help) : undefined}
                    value={member(written, key)}
                    found={found.filter((issue) => issue.at[5] === key)}
                    onWrite={(value) => write(key, value)}
                />
            ))}
            {rest.length > 0 && <Problems found={rest} />}
        </>
    )
}
