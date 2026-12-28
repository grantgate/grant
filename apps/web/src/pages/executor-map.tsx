// SPDX-License-Identifier: Apache-2.0
// A setting that is names to texts, such as headers, a row for each. A row is written once it has a name of
// its own: until then it is kept here and nowhere else.

import { Button } from '@grantgate/ui'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { Located } from '../draft-issues.ts'
import { Labelled } from './labelled.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { Problems } from './problems.tsx'
import { type Row, type RowProblem, useRows } from './use-rows.ts'

type Texts = Record<string, string>

const ROW_PROBLEM_KEYS = {
    rowName: 'mapping.rowName',
    rowValue: 'mapping.rowValue',
    rowSame: 'mapping.rowSame',
    rowDraft: 'mapping.rowDraft'
} as const satisfies Record<RowProblem, string>

const rowProblem = (problem: RowProblem | undefined, t: ReturnType<typeof useTranslation<'build'>>['t']) =>
    problem ? t(ROW_PROBLEM_KEYS[problem]) : undefined

export function MapSetting({
    label,
    help,
    value,
    found,
    onWrite
}: {
    label: string
    help: string
    value: Texts
    found: readonly Located[]
    /** Writes the names and texts; an empty object where there are none left. */
    onWrite: (value: Texts, kind: 'typing' | 'choice') => void
}) {
    const { t } = useTranslation('build')
    const {
        rows,
        problemOf,
        change,
        remove,
        add: more
    } = useRows(value, (next, kind) => onWrite(next as Texts, kind))
    const list = useRef<HTMLUListElement>(null)
    const add = useRef<HTMLDivElement>(null)
    const focusNext = useFocusNext()

    const append = () => {
        focusNext(() => list.current?.querySelector<HTMLInputElement>('li:last-child input'))
        more()
    }
    const drop = (row: Row, place: number) => {
        focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove]') ?? [])]
            return left[Math.min(place, left.length - 1)] ?? add.current?.querySelector('button')
        })
        remove(row)
    }

    return (
        <fieldset className="control">
            <legend className="label">{label}</legend>
            <p className="help">{help}</p>
            <ul className="optionrows" ref={list}>
                {rows.map((row, place) => (
                    <li key={row.id} className="optionrow">
                        {(['name', 'value'] as const).map((part) => (
                            <Labelled
                                key={part}
                                label={part === 'name' ? t('mapping.name') : t('mapping.value')}
                                error={part === 'name' ? rowProblem(problemOf(row), t) : undefined}
                            >
                                {(tied) => (
                                    <input
                                        {...tied}
                                        className="input input--code"
                                        value={String(row[part])}
                                        spellCheck={false}
                                        onChange={(event) => change(row, { [part]: event.target.value })}
                                    />
                                )}
                            </Labelled>
                        ))}
                        <Button
                            variant="quiet"
                            size="s"
                            className="edits"
                            data-remove
                            aria-label={t('mapping.removeFrom', {
                                row: row.name || t('mapping.rowWithoutName'),
                                label
                            })}
                            onClick={() => drop(row, place)}
                        >
                            {t('mapping.remove')}
                        </Button>
                    </li>
                ))}
            </ul>
            <div ref={add} className="edits">
                <Button size="s" aria-label={t('executor.addTo', { label })} onClick={append}>
                    {t('executor.add')}
                </Button>
            </div>
            {found.length > 0 && <Problems found={found} />}
        </fieldset>
    )
}
