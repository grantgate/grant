// SPDX-License-Identifier: Apache-2.0
// Mapping (04 §10.6): what a press of the button sends, a key and its value a row. A text is a template; a
// value of another shape is written as JSON.

import { Button } from '@grantgate/ui'
import { useRef, useState } from 'react'
import type { ExecutorKindView } from '../api.ts'
import { isObject, member, type Step, same } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import type { SectionForm } from './action-basics.tsx'
import { useExecutors } from './actions.tsx'
import { useBuilder } from './configure.tsx'
import { Labelled } from './labelled.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { Problems } from './problems.tsx'
import { TemplateField } from './template-field.tsx'
import { printsBack, readJson, TypedBox } from './typed-box.tsx'
import { type Row, useRows } from './use-rows.ts'

type Item = Record<string, unknown>

/** Whether the rows here say a problem themselves: `path` is where it stands in the action. */
export function saidByMapping(path: readonly Step[], _code: string, action: Item) {
    return path[0] === 'mapping' && (action.mapping === undefined || isObject(action.mapping))
}

export function MappingSection({ action, published, canEdit, found, put }: SectionForm) {
    const { executors } = useExecutors(useBuilder())
    const executor = executors.get(String(member(action.executor, 'kind')))
    // `null` is something else too: only a mapping left out is one with no rows.
    const mapping = action.mapping === undefined ? {} : action.mapping
    if (!isObject(mapping)) {
        return (
            <p className="soft">
                What it sends is not written as the builder can show it. Correct it in the JSON.
            </p>
        )
    }
    const live = (Array.isArray(member(published, 'actions')) ? (published as Item).actions : []) as Item[]
    const was = member(
        live.find((each) => member(each, 'id') === action.id),
        'mapping'
    )

    return (
        <Rows
            // Another kind sends other keys: a row not written yet belongs to the one it was added for.
            key={String(member(action.executor, 'kind'))}
            executor={executor}
            config={member(action.executor, 'config')}
            value={mapping}
            canEdit={canEdit}
            found={found(['mapping'])}
            // With nothing left it is left out, but where the published one is itself written empty.
            onWrite={(next, kind) =>
                put(['mapping'], Object.keys(next).length ? next : same(was, {}) ? {} : undefined, kind)
            }
        />
    )
}

interface RowsForm {
    executor: ExecutorKindView | undefined
    config: unknown
    value: Item
    canEdit: boolean
    /** What is wrong with the mapping. */
    found: readonly Located[]
    onWrite: (value: Item, kind: 'typing' | 'choice') => void
}

function Rows({ executor, config, value, canEdit, found, onWrite }: RowsForm) {
    const { rows, isWritten, problemOf, change, remove, add } = useRows(value, onWrite)
    // The rows of a text that is to be written as JSON; any other value is, whatever is said here.
    const [asJson, setAsJson] = useState<ReadonlySet<number>>(new Set())
    const list = useRef<HTMLUListElement>(null)
    const more = useRef<HTMLDivElement>(null)
    const focusNext = useFocusNext()

    const spec = executor?.mapping
    // The name of a kind that is sent nothing.
    const silent = spec?.target === 'none' ? executor?.name : undefined
    const none = silent !== undefined
    // What Grant adds by itself, where the setting that leaves it out is not off.
    const added = (spec?.adds ?? []).flatMap(({ key, setting }) => {
        const declared = executor?.settings?.find((each) => each.key === setting)
        const on = (member(config, setting) ?? declared?.default ?? true) !== false

        return on ? [{ key, label: declared?.label ?? setting }] : []
    })
    // A key Grant adds counts once, also where a row has its name.
    const count = new Set([...Object.keys(value), ...added.map(({ key }) => key)]).size
    // Said at the row that is written, and not at another of its name; where there is none, below them all.
    const atRow = (issue: Located) => rows.some((row) => isWritten(row) && row.name === issue.at[3])
    const rest = found.filter((issue) => !atRow(issue))

    const append = () => {
        focusNext(() =>
            [...(list.current?.querySelectorAll<HTMLElement>('[data-row] input') ?? [])]
                .filter((each) => each.matches('.input'))
                .at(-1)
        )
        add()
    }
    const drop = (row: Row, place: number) => {
        focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove]') ?? [])]
            return left[Math.min(place, left.length - 1)] ?? more.current?.querySelector('button')
        })
        remove(row)
    }
    const json = (row: Row) => typeof row.value !== 'string' || asJson.has(row.id)
    /** `box`: what stands in the row's box, written or not. */
    const writeAsJson = (row: Row, to: boolean, box: string) => {
        setAsJson((was) => {
            const next = new Set(was)
            if (to) next.add(row.id)
            else next.delete(row.id)
            return next
        })
        const said = readJson(box)
        const unchanged = 'value' in said && printsBack(box, said.value)
        if (to) {
            // A text that is JSON already is what it says, unless that would change it; it is then quoted.
            if (unchanged) change(row, { value: said.value }, 'choice')
            return
        }
        // A quoted text is its text; other JSON is written on one line; anything else stays as typed.
        let text = box
        if ('value' in said && typeof said.value === 'string') text = said.value
        else if (unchanged) text = JSON.stringify(said.value)
        change(row, { value: text }, 'choice')
    }

    if (none && !rows.length) {
        return (
            <>
                <p className="soft">{silent} is sent nothing.</p>
                {rest.length > 0 && <Problems found={rest} />}
            </>
        )
    }

    return (
        <fieldset className="actform edits" disabled={!canEdit}>
            {none && <p className="help">{silent} is sent nothing: remove what is mapped here.</p>}
            <ul className="maprows" ref={list}>
                {rows.map((row, place) => {
                    const own = isWritten(row) ? found.filter((issue) => issue.at[3] === row.name) : []

                    return (
                        <li key={row.id} data-row className="maprow">
                            <Labelled label="Key" error={problemOf(row)}>
                                {(tied) => (
                                    <input
                                        {...tied}
                                        className="input input--code"
                                        value={row.name}
                                        spellCheck={false}
                                        onChange={(event) => change(row, { name: event.target.value })}
                                    />
                                )}
                            </Labelled>
                            {json(row) ? (
                                <TypedBox
                                    label="Value, as JSON"
                                    kind="json"
                                    rows={3}
                                    value={row.value}
                                    found={own}
                                    onWrite={(next) => {
                                        // Stays a JSON box, also where what is typed is a text.
                                        setAsJson((was) => new Set(was).add(row.id))
                                        change(row, { value: next })
                                    }}
                                />
                            ) : (
                                <TemplateField
                                    label="Value"
                                    context="mapping"
                                    value={String(row.value)}
                                    problems={own}
                                    onChange={(next) => change(row, { value: next })}
                                />
                            )}
                            {/* Also the way out for what is no text, where texts only are sent. */}
                            {!none && (spec?.valueType === 'json' || json(row)) && (
                                <label className="check">
                                    <input
                                        type="checkbox"
                                        checked={json(row)}
                                        onChange={({ target }) => {
                                            const box = target.closest('li')?.querySelector('textarea')
                                            writeAsJson(row, target.checked, box?.value ?? '')
                                        }}
                                    />
                                    Written as JSON
                                </label>
                            )}
                            <Button
                                variant="quiet"
                                size="s"
                                className="edits"
                                data-remove
                                aria-label={`Remove ${row.name || 'the row without a name'}`}
                                onClick={() => drop(row, place)}
                            >
                                Remove
                            </Button>
                        </li>
                    )
                })}
                {!none &&
                    added.map(({ key, label }) => (
                        <li key={key} className="maprow">
                            <p>
                                <code>{key}</code>
                            </p>
                            <p className="help">
                                Grant adds it: turn off “{label}” under Executor to leave it out.
                            </p>
                        </li>
                    ))}
            </ul>
            {!none && (
                <div ref={more} className="edits">
                    <Button size="s" onClick={append}>
                        Add a key
                    </Button>
                </div>
            )}
            {!none && spec?.maxKeys !== undefined && (
                <Count
                    count={count}
                    max={spec.maxKeys}
                    checked={found.some((issue) => issue.code === 'CFG-402')}
                />
            )}
            {rest.length > 0 && <Problems found={rest} />}
        </fieldset>
    )
}

/** How many of the keys are used; `checked`: a check already says that they are too many. */
function Count({ count, max, checked }: { count: number; max: number; checked: boolean }) {
    if (count <= max) {
        return (
            <p className="help">
                {count} of {max} keys at most.
            </p>
        )
    }

    return checked ? null : (
        <p className="fault">
            {count} keys, and {max} at most are sent: remove {count - max}.
        </p>
    )
}
