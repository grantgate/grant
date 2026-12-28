// SPDX-License-Identifier: Apache-2.0
// The options of a choice (04 §10.4): what is written for each, and what people read, in the order offered.

import { Button } from '@grantgate/ui'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { isItemList, keyOf, member, type Path } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { Labelled } from './labelled.tsx'
import { OrderButtons, useOrder } from './order-buttons.tsx'
import { Problems } from './problems.tsx'

type Item = Record<string, unknown>

interface Options {
    input: Item
    canEdit: boolean
    /** What is wrong with the input's options. */
    found: readonly Located[]
    /** Writes at `path` of the input. */
    put: (path: Path, value: unknown, kind?: 'typing' | 'choice') => void
}

/** A value no option has, to start a new one with. */
function freeValue(options: readonly Item[]) {
    const taken = new Set(options.map((option) => option.value))
    let number = options.length + 1
    while (taken.has(`option_${number}`)) number += 1

    return { value: `option_${number}`, label: `Option ${number}` }
}

export function InputOptions({ input, canEdit, found, put }: Options) {
    const { t } = useTranslation('build')
    const list = useRef<HTMLOListElement>(null)
    const add = useRef<HTMLDivElement>(null)
    const order = useOrder(list)
    const options = member(input, 'options')
    const written = member(options, 'static') ?? []

    if (member(options, 'remote') !== undefined || !isItemList(written)) {
        return (
            <>
                <p className="help">{t('inputs.optionsUnreadable')}</p>
                {found.length > 0 && <Problems found={found} />}
            </>
        )
    }

    const rows: readonly Item[] = written
    const nameOf = (option: Item) => String(option.label || option.value || t('inputs.unnamed'))
    // Said of one option's field, or else of the list.
    const at = (key: string, field: string) =>
        found.filter((issue) => (issue.at[6] as { key?: string })?.key === key && issue.at[7] === field)
    const rest = found.filter((issue) => !['value', 'label'].includes(String(issue.at[7])))
    /** What no check says of a value: it is what an answer is, so it is there, and one option's alone. */
    const valueProblem = (option: Item) => {
        const value = String(option.value ?? '')
        if (value === '') return t('inputs.emptyValue')
        const twin = rows.some((other) => other !== option && String(other.value ?? '') === value)
        return twin ? t('inputs.twinValue') : undefined
    }

    const append = () => {
        order.focusNext(() => list.current?.querySelector<HTMLInputElement>('li:last-child input'))
        put(['options', 'static'], [...rows, freeValue(rows)], 'choice')
    }
    const move = (place: number, way: -1 | 1) => {
        const next = [...rows]
        const [option] = next.splice(place, 1) as [Item]
        next.splice(place + way, 0, option)
        order.moved(keyOf(option) as string, way, nameOf(option), place + way + 1)
        put(['options', 'static'], next, 'choice')
    }
    const remove = (place: number) => {
        order.focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove]') ?? [])]
            return left[Math.min(place, left.length - 1)] ?? add.current?.querySelector('button')
        })
        const key = keyOf(rows[place]) as string
        // An empty list is none at all, and `options` that held nothing else goes with it.
        if (rows.length > 1) put(['options', 'static', { key }], undefined, 'choice')
        else if (Object.keys(options as Item).length > 1) put(['options', 'static'], undefined, 'choice')
        else put(['options'], undefined, 'choice')
    }

    return (
        <fieldset className="control">
            <legend className="label">{t('inputs.options')}</legend>
            {rest.length > 0 && <Problems found={rest} />}
            <ol className="optionrows" ref={list}>
                {rows.map((option, place) => {
                    const key = keyOf(option) as string

                    return (
                        <li key={key} data-key={key} className="optionrow">
                            {canEdit && (
                                <OrderButtons
                                    name={t('inputs.optionName', { name: nameOf(option) })}
                                    first={place === 0}
                                    last={place === rows.length - 1}
                                    onMove={(way) => move(place, way)}
                                />
                            )}
                            {(['value', 'label'] as const).map((field) => (
                                <Labelled
                                    key={field}
                                    label={field === 'value' ? t('mapping.value') : t('inputs.shownAs')}
                                    error={field === 'value' ? valueProblem(option) : undefined}
                                    found={at(key, field)}
                                >
                                    {(tied) => (
                                        <input
                                            {...tied}
                                            className={field === 'value' ? 'input input--code' : 'input'}
                                            value={String(option[field] ?? '')}
                                            maxLength={field === 'value' ? 200 : 60}
                                            spellCheck={field === 'label'}
                                            onChange={(event) =>
                                                put(['options', 'static', { key }, field], event.target.value)
                                            }
                                        />
                                    )}
                                </Labelled>
                            ))}
                            {canEdit && (
                                <Button
                                    variant="quiet"
                                    size="s"
                                    className="edits"
                                    data-remove
                                    aria-label={t('inputs.removeOption', { name: nameOf(option) })}
                                    onClick={() => remove(place)}
                                >
                                    {t('mapping.remove')}
                                </Button>
                            )}
                        </li>
                    )
                })}
            </ol>
            {order.status}
            {canEdit && (
                <div ref={add} className="edits">
                    <Button size="s" onClick={append}>
                        {t('inputs.addOption')}
                    </Button>
                </div>
            )}
        </fieldset>
    )
}
