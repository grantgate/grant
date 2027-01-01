// SPDX-License-Identifier: Apache-2.0
// Mapping (04 §10.6): what a press of the button sends, a key and its value a row. A text is a template; a
// value of another shape is written as JSON.

import { offeredNames } from '@grantgate/config-model'
import { Button } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
    ConnectionView,
    ConnectorKindView,
    ExecutorKindView,
    ExecutorSettingView,
    LookupList
} from '../api.ts'
import { isObject, member, type Step, same } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { Finding } from '../said.tsx'
import type { SectionForm } from './action-basics.tsx'
import { useExecutors } from './actions.tsx'
import { useBuilder } from './configure.tsx'
import { type Ask, askOf, reasonOf, useList, windowLeft } from './executor-lookup.ts'
import { given } from './executor-settings.tsx'
import { Labelled } from './labelled.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { Problems } from './problems.tsx'
import { type Names, TemplateField } from './template-field.tsx'
import { printsBack, readJson, TypedBox } from './typed-box.tsx'
import { type Row, type RowProblem, useRows } from './use-rows.ts'

type Item = Record<string, unknown>

/** Whether the rows here say a problem themselves: `path` is where it stands in the action. */
export function saidByMapping(path: readonly Step[], _code: string, action: Item) {
    return path[0] === 'mapping' && (action.mapping === undefined || isObject(action.mapping))
}

/** The connection `run` names, where it is there and offers the kind: as for the settings' suggestions. */
function offering(
    run: unknown,
    kinds: readonly ConnectorKindView[] | undefined,
    connections: readonly ConnectionView[] | undefined
) {
    const row = connections?.find((each) => each.id === member(run, 'connection'))
    const offered = kinds?.find((each) => each.kind === row?.kind)?.executors ?? []

    return offered.some((each) => each.kind === member(run, 'kind')) ? row?.id : undefined
}

/** What to ask for the list of what is started takes, where that is known. */
function askTaken(
    executor: ExecutorKindView | undefined,
    run: unknown,
    document: unknown,
    connection: string | undefined
) {
    const lookup = executor?.mapping?.lookup
    const settings = executor?.settings ?? []
    const config = member(run, 'config')
    const stands = (other: ExecutorSettingView) =>
        member(config, other.key) || given(other, settings, config, document)
    // Known only at a run: the list of another one would flag keys that are right.
    const templated = Object.values(lookup?.params ?? {}).some((key) => {
        const setting = settings.find((each) => each.key === key)
        return String((setting && stands(setting)) ?? '').includes('{{')
    })

    return templated ? undefined : askOf(lookup, settings, stands, connection)
}

export function MappingSection({ action, published, document, canEdit, found, put }: SectionForm) {
    const { t } = useTranslation('build')
    const builder = useBuilder()
    const { client, organization, project } = builder
    const { kinds, executors } = useExecutors(builder)
    // The read the settings above make, asked once.
    const connections = useQuery({
        queryKey: ['connections', organization, project],
        queryFn: () => client.connections(project)
    })
    const executor = executors.get(String(member(action.executor, 'kind')))
    // `null` is something else too: only a mapping left out is one with no rows.
    const mapping = action.mapping === undefined ? {} : action.mapping
    if (!isObject(mapping)) {
        return <p className="soft">{t('mapping.notShown')}</p>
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
            names={canEdit ? offeredNames(document, action) : undefined}
            ask={askTaken(
                executor,
                action.executor,
                document,
                offering(action.executor, kinds.data?.items, connections.data)
            )}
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
    /** The list of what the target takes; absent where that cannot be asked. */
    ask: Ask | undefined
    value: Item
    /** What a value can be made of; absent where nothing is to be changed. */
    names: Names | undefined
    canEdit: boolean
    /** What is wrong with the mapping. */
    found: readonly Located[]
    onWrite: (value: Item, kind: 'typing' | 'choice') => void
}

const ROW_PROBLEM_KEYS = {
    rowName: 'mapping.rowName',
    rowValue: 'mapping.rowValue',
    rowSame: 'mapping.rowSame',
    rowDraft: 'mapping.rowDraft'
} as const satisfies Record<RowProblem, string>

const rowProblem = (problem: RowProblem | undefined, t: TFunction<'build'>) =>
    problem ? t(ROW_PROBLEM_KEYS[problem]) : undefined

function Rows({ executor, config, names: offered, ask, value, canEdit, found, onWrite }: RowsForm) {
    const { t } = useTranslation('build')
    // Read while the focus is here: not for a page that is only looked at, nor while the settings are typed.
    const [within, setWithin] = useState(false)
    const takes = useList(ask, within)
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
    // Grant's own names: what it adds by itself, unless the setting that leaves it out is off.
    const grants = (spec?.adds ?? []).map(({ key, setting }) => {
        const declared = executor?.settings?.find((each) => each.key === setting)
        const on = (member(config, setting) ?? declared?.default ?? true) !== false

        return { key, label: declared?.label ?? setting, on }
    })
    const added = grants.filter(({ on }) => on)
    /** A name that is Grant's is not offered, nor a row's to take, whether it adds it or not. */
    const grantsOwn = (name: string) => grants.find(({ key }) => key === name)
    const read = takes.data
    const items = read?.unusable === undefined ? (read?.items ?? []) : []
    const names = new Set(items.map((item) => item.value))
    // Against a list that may lack names, a key it lacks may be one that was left out.
    const namesShort = Boolean(read?.incomplete && !read.itemsWhole)
    const known = read !== undefined && !namesShort && read.unusable === undefined
    const unsent = items.filter(
        (item) => !grantsOwn(item.value) && !rows.some((row) => row.name === item.value)
    )
    // What has to be sent and is Grant's to send, where the setting keeps it from doing so.
    const off = grants.flatMap((each) => {
        const input = each.on ? undefined : items.find((item) => item.value === each.key)?.input
        const must = input?.mustSend ? 'has' : input?.mustSendUnknown ? 'may have' : undefined

        return must ? [{ ...each, must }] : []
    })
    /** The row whose key has the focus: a name on its way to one that is taken is not flagged yet. */
    const [typing, setTyping] = useState<number>()
    const keyFault = (row: Row) => {
        const why = rowProblem(problemOf(row), t)
        if (why) return why
        const own = grantsOwn(row.name)
        if (own) {
            return t('mapping.keepsName', {
                send: own.on ? '' : t('mapping.sendIt', { label: own.label })
            })
        }
        const begun = typing === row.id && [...names].some((name) => name.startsWith(row.name))

        return known && row.name !== '' && !names.has(row.name) && !begun
            ? t('mapping.takesNothing')
            : undefined
    }
    // A key Grant adds counts once, also where a row has its name.
    const count = new Set([...Object.keys(value), ...added.map(({ key }) => key)]).size
    // Said at the row that is written, and not at another of its name; where there is none, below them all.
    const atRow = (issue: Located) => rows.some((row) => isWritten(row) && row.name === issue.at[3])
    const rest = found.filter((issue) => !atRow(issue))

    const addTaken = (name: string) => {
        focusNext(() =>
            [...(list.current?.querySelectorAll('[data-row]') ?? [])].at(-1)?.querySelector('textarea')
        )
        add(name)
    }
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
                <p className="soft">{t('mapping.sentNothing', { name: silent ?? '' })}</p>
                {rest.length > 0 && <Problems found={rest} />}
            </>
        )
    }

    return (
        <fieldset
            className="actform edits"
            disabled={!canEdit}
            onFocus={() => setWithin(true)}
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget) && !windowLeft()) setWithin(false)
            }}
        >
            {none && <p className="help">{t('mapping.removeMapped', { name: silent ?? '' })}</p>}
            <ul className="maprows" ref={list}>
                {rows.map((row, place) => {
                    const own = isWritten(row) ? found.filter((issue) => issue.at[3] === row.name) : []

                    return (
                        <li key={row.id} data-row className="maprow">
                            <Labelled label={t('mapping.key')} error={keyFault(row)}>
                                {(tied) => (
                                    <>
                                        <input
                                            {...tied}
                                            className="input input--code"
                                            value={row.name}
                                            spellCheck={false}
                                            list={items.length ? `${tied.id}-keys` : undefined}
                                            onChange={(event) => change(row, { name: event.target.value })}
                                            onFocus={() => setTyping(row.id)}
                                            onBlur={() => {
                                                if (!windowLeft()) setTyping(undefined)
                                            }}
                                        />
                                        <datalist id={`${tied.id}-keys`}>
                                            {items
                                                .filter(
                                                    (each) =>
                                                        unsent.includes(each) ||
                                                        (each.value === row.name && !grantsOwn(each.value))
                                                )
                                                .map((item) => (
                                                    <option key={item.value} value={item.value}>
                                                        {item.description
                                                            ? `${item.value} (${item.description})`
                                                            : item.value}
                                                    </option>
                                                ))}
                                        </datalist>
                                    </>
                                )}
                            </Labelled>
                            {json(row) ? (
                                <TypedBox
                                    label={t('mapping.valueJson')}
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
                                    label={t('mapping.value')}
                                    context="mapping"
                                    names={offered}
                                    into={row.name || t('mapping.rowWithoutName')}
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
                                    {t('mapping.writtenJson')}
                                </label>
                            )}
                            <Button
                                variant="quiet"
                                size="s"
                                className="edits"
                                data-remove
                                aria-label={t('mapping.removeRow', {
                                    name: row.name || t('mapping.rowWithoutName')
                                })}
                                onClick={() => drop(row, place)}
                            >
                                {t('mapping.remove')}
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
                            {known && !names.has(key) ? (
                                <p className="fault">{t('mapping.doesNotTake', { key, label })}</p>
                            ) : (
                                <p className="help">{t('mapping.adds', { label })}</p>
                            )}
                        </li>
                    ))}
            </ul>
            {!none && (
                <div ref={more} className="edits">
                    <Button size="s" onClick={append}>
                        {t('mapping.addKey')}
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
            {!none && (
                <Taken
                    list={read}
                    error={takes.error}
                    namesShort={namesShort}
                    unsent={unsent}
                    off={off}
                    onAdd={addTaken}
                />
            )}
            {rest.length > 0 && <Problems found={rest} />}
        </fieldset>
    )
}

/** How many of the keys are used; `checked`: a check already says that they are too many. */
function Count({ count, max, checked }: { count: number; max: number; checked: boolean }) {
    const { t } = useTranslation('build')

    if (count <= max) return <p className="help">{t('mapping.countMax', { count, max })}</p>

    return checked ? null : (
        <p className="fault">{t('mapping.countOver', { count, max, over: count - max })}</p>
    )
}

/** What the target takes that no row sends, what has to be sent first; and why that is not known. */
function Taken({
    list,
    error,
    namesShort,
    unsent,
    off,
    onAdd
}: {
    list: LookupList | undefined
    error: Error | null
    namesShort: boolean
    unsent: LookupList['items']
    /** Grant's own names that have to be sent while their setting is off. */
    off: ReadonlyArray<{ key: string; label: string; must: string }>
    onAdd: (name: string) => void
}) {
    const { t } = useTranslation('build')
    const why = reasonOf(error)
    const need = ({ input }: LookupList['items'][number]) =>
        input?.mustSend ? 2 : input?.mustSendUnknown ? 1 : 0

    return (
        <>
            {why && <p className="help">{t(list ? 'mapping.notReadAgain' : 'mapping.notRead', { why })}</p>}
            {list?.unusable !== undefined && (
                <p className="fault">
                    <Finding issue={{ message: list.unusable, words: list.unusableWords }} />
                </p>
            )}
            {namesShort && <p className="help">{t('mapping.notAll')}</p>}
            {off.map(({ key, label, must }) => (
                <p key={key} className="fault">
                    {t(must === 'has' ? 'mapping.must' : 'mapping.may', { key, label })}
                </p>
            ))}
            {unsent.length > 0 && (
                <div>
                    <p className="help">{t('mapping.takesMore')}</p>
                    <ul className="maptakes">
                        {[...unsent]
                            .sort((a, b) => need(b) - need(a))
                            .map((item) => (
                                <li key={item.value}>
                                    <Button size="s" className="edits" onClick={() => onAdd(item.value)}>
                                        {t('mapping.addName', { name: item.value })}
                                    </Button>
                                    {need(item) > 0 && (
                                        <span className="fault">
                                            {t(
                                                need(item) === 2 ? 'mapping.unsentMust' : 'mapping.unsentMay',
                                                { name: item.value }
                                            )}
                                        </span>
                                    )}
                                </li>
                            ))}
                    </ul>
                </div>
            )}
        </>
    )
}
