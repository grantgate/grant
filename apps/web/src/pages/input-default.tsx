// SPDX-License-Identifier: Apache-2.0
// The value an input starts with (03 §8.3): written as it is, or worked out with an expression.

import { Button, ErrorIcon } from '@grantgate/ui'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { emptied } from '../action-facts.ts'
import { isObject, member } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { Choices } from './choices.tsx'
import { ExpressionField } from './expression-field.tsx'
import { Labelled } from './labelled.tsx'
import { Problems } from './problems.tsx'
import { TypedBox } from './typed-box.tsx'

interface DefaultForm {
    input: Record<string, unknown>
    /** The published input of the same key. */
    live: Record<string, unknown> | undefined
    /** What is wrong with the default. */
    found: readonly Located[]
    /** Writes a field of the input. */
    put: (field: string, value: unknown, kind?: 'typing' | 'choice') => void
}

export function InputDefault({ input, live, found, put }: DefaultForm) {
    const { t } = useTranslation('build')
    if (input.type !== 'secret') return <DefaultField input={input} live={live} found={found} put={put} />
    if (input.default === undefined || input.default === null) return null

    return (
        <div>
            {/* What it holds is not shown: it may be the secret itself. */}
            {found.length > 0 ? (
                <Problems found={found} />
            ) : (
                <p className="fault">
                    <ErrorIcon />
                    <span>{t('inputs.secretDefault')}</span>
                </p>
            )}
            <Button size="s" onClick={() => put('default', undefined, 'choice')}>
                {t('inputs.removeDefault')}
            </Button>
        </div>
    )
}

/** The value a field starts with: one written as it is, or worked out with an expression when it is asked. */
function DefaultField({ input, live, found, put }: DefaultForm) {
    const { t } = useTranslation('build')
    const written = input.default
    const expression = member(written, 'expr')
    const text = typeof expression === 'string' ? expression : undefined
    const literal = text === undefined && written !== undefined && written !== null && written !== ''
    // Which box it is. Only the tick changes it, or a value from elsewhere that is of the other kind: an
    // expression cleared leaves nothing written, and the box stays the expression's.
    const [worked, setWorked] = useState(text !== undefined)
    useEffect(() => {
        if (text !== undefined) setWorked(true)
        else if (literal) setWorked(false)
    }, [text, literal])

    return (
        <>
            {worked ? (
                <ExpressionField
                    label={t('inputs.default')}
                    context="input.default"
                    value={text ?? ''}
                    problems={found}
                    onChange={(value) => put('default', value ? { expr: value } : emptied(live, 'default'))}
                />
            ) : (
                <WrittenDefault input={input} live={live} found={found} put={put} />
            )}
            <label className="check">
                <input
                    type="checkbox"
                    checked={worked}
                    onChange={(event) => {
                        setWorked(event.target.checked)
                        if (text !== undefined || literal) {
                            put('default', emptied(live, 'default'), 'choice')
                        }
                    }}
                />
                {t('inputs.workExpression')}
            </label>
        </>
    )
}

/** The box for a value written as it is: by the type, and by the options where the input lists them. */
function WrittenDefault({ input, live, found, put }: DefaultForm) {
    const { t } = useTranslation('build')
    const type = input.type
    const written = input.default
    const offered = member(input.options, 'static')
    // Each value once, and none for the empty one, which is no answer: two boxes of a value would tick as one.
    const options: { id: string; name: string }[] = []
    for (const option of Array.isArray(offered) ? offered.filter(isObject) : []) {
        const id = String(option.value ?? '')
        if (id && !options.some((each) => each.id === id)) {
            options.push({ id, name: String(option.label || id) })
        }
    }
    const write = (value: unknown, kind?: 'typing' | 'choice') =>
        put('default', value === undefined ? emptied(live, 'default') : value, kind)

    if (type === 'boolean' || (type === 'select' && options.length)) {
        const value = written === undefined || written === null ? '' : String(written)
        const choices =
            type === 'boolean'
                ? [
                      { id: 'true', name: t('inputs.yes') },
                      { id: 'false', name: t('inputs.no') }
                  ]
                : options
        const lost = value !== '' && !choices.some((each) => each.id === value)

        return (
            <Labelled label={t('inputs.default')} found={found}>
                {(tied) => (
                    <select
                        {...tied}
                        className="input"
                        value={value}
                        onChange={(event) => {
                            const chosen = event.target.value
                            if (chosen === '') write(undefined, 'choice')
                            else write(type === 'boolean' ? chosen === 'true' : chosen, 'choice')
                        }}
                    >
                        <option value="">{t('inputs.noValue')}</option>
                        {choices.map((each) => (
                            <option key={each.id} value={each.id}>
                                {each.name}
                            </option>
                        ))}
                        {lost && <option value={value}>{t('actions.missing', { id: value })}</option>}
                    </select>
                )}
            </Labelled>
        )
    }
    if (type === 'multiselect' && options.length) {
        // What is written is ticked even where it is no list of values, for it to be unticked.
        const chosen = [written]
            .flat()
            .filter((each) => each !== undefined && each !== null && each !== '')
            .map((each) => (typeof each === 'string' ? each : JSON.stringify(each)))

        return (
            <Choices
                legend={t('inputs.default')}
                options={options}
                chosen={chosen}
                onChoose={(next) => write(next.length ? next : undefined, 'choice')}
                found={found}
            />
        )
    }

    return (
        <TypedBox
            label={t('inputs.default')}
            kind={type === 'number' ? 'number' : type === 'multiselect' ? 'lines' : 'text'}
            value={written}
            rows={type === 'textarea' || type === 'multiselect' ? 3 : undefined}
            help={type === 'multiselect' ? t('inputs.oneValueLine') : undefined}
            found={found}
            onWrite={write}
        />
    )
}
