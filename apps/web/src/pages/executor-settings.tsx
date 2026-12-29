// SPDX-License-Identifier: Apache-2.0
// The form of `executor.config`, drawn from what the kind declares of its settings (11 §17.4). It describes
// and never judges: what it cannot draw stays as it is written, to be changed in the JSON.

import { identityOf } from '@grantgate/config-model'
import { Button } from '@grantgate/ui'
import type { TFunction } from 'i18next'
import { useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { emptied } from '../action-facts.ts'
import type { ExecutorSettingView } from '../api.ts'
import { joinAnd } from '../builder-words.ts'
import {
    isItemList,
    isObject,
    keyOf,
    member,
    type Path,
    type Step,
    same,
    sameName
} from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { HelpButton } from '../help-button.tsx'
import type { HelpTopic } from '../help-topics.ts'
import { type Ask, askOf, useSuggestions } from './executor-lookup.ts'
import { MapSetting } from './executor-map.tsx'
import { Labelled } from './labelled.tsx'
import { OrderButtons, useOrder } from './order-buttons.tsx'
import { Problems } from './problems.tsx'
import { TypedBox } from './typed-box.tsx'

type Item = Record<string, unknown>
type Fields = readonly ExecutorSettingView[]
type Kind = 'typing' | 'choice'
/** Writes at `path` of the config. */
type PutAt = (path: Path, value: unknown, kind?: Kind) => void
/** Writes the one setting it was made for. */
type Put = (value: unknown, kind?: Kind) => void
/** What a choice took from the object named `at`, kept for this visit; the same one each time it is asked. */
type Kept = (at: string) => Item

interface Settings {
    /** Absent: the kind declares none, or is not offered here. */
    settings: readonly ExecutorSettingView[] | undefined
    config: unknown
    /** The published `executor.config`. */
    live: unknown
    document: unknown
    /** The connection whose lists may suggest values; absent where none can be asked. */
    connection: string | undefined
    /** What is wrong at `path` of the config. */
    found: (path: Path) => Located[]
    put: PutAt
    kept: Kept
}

/** What the project's sources give a setting that is left out, as publishing reads them. */
export function given(
    setting: ExecutorSettingView,
    settings: readonly ExecutorSettingView[],
    config: unknown,
    document: unknown
): string | undefined {
    const { fromSource } = setting
    const sources = member(document, 'sources')
    if (!fromSource || !Array.isArray(sources)) return undefined

    let beside: unknown
    const { matching } = fromSource
    if (matching) {
        const other = settings.find((each) => each.key === matching)
        beside = member(config, matching) || (other && given(other, settings, config, document))
    }
    const source = sources.find(
        (each) =>
            member(each, 'kind') === fromSource.kind &&
            (matching === undefined ||
                String(member(each, matching)).toLowerCase() === String(beside).toLowerCase())
    )
    const value = member(source, fromSource.field)

    return typeof value === 'string' && value ? value : undefined
}

/** Those of `fields` that are of use with what `values` holds, or what leaving it out means. */
function inUse(fields: Fields, values: unknown, unwritten?: unknown) {
    const standing = (key: string) =>
        member(values, key) ?? member(unwritten, key) ?? fields.find((each) => each.key === key)?.default

    return fields.filter(({ when }) => !when || (when.is as readonly unknown[]).includes(standing(when.key)))
}

/**
 * `values` with `key` set to `value`. A choice that leaves a field beside it without use takes that field
 * too, as nothing would draw it, and gives it back when it is of use again; `more` says that the whole object
 * is then to be written, at once. `unwritten` is what leaving the whole object out means.
 */
function written(fields: Fields, values: Item, key: string, value: unknown, kept: Item, unwritten?: unknown) {
    const next: Item = { ...values, [key]: value }
    if (value === undefined) delete next[key]
    const used = inUse(fields, next, Object.keys(next).length ? undefined : unwritten)
    let more = false
    for (const field of fields.filter((each) => each.when?.key === key)) {
        const there = Object.hasOwn(next, field.key)
        if (there && !used.includes(field)) {
            kept[field.key] = next[field.key]
            delete next[field.key]
            more = true
        } else if (!there && used.includes(field) && Object.hasOwn(kept, field.key)) {
            next[field.key] = kept[field.key]
            delete kept[field.key]
            more = true
        }
    }

    return { next, more }
}

export function ExecutorSettings({
    settings,
    config,
    live,
    document,
    connection,
    found,
    put,
    kept
}: Settings) {
    const { t } = useTranslation('build')
    if (config !== undefined && !isObject(config)) {
        return (
            <>
                <p className="soft">{t('executor.storedElsewhere')}</p>
                <Problems found={found([])} />
            </>
        )
    }
    const values = config ?? {}
    if (!settings) {
        return (
            <>
                <p className="help">{t('executor.settingsInJson')}</p>
                <Problems found={found([])} />
            </>
        )
    }

    const shown = inUse(settings, values)
    const others = Object.keys(values).filter((key) => !settings.some((each) => each.key === key))
    const unsaid = found([]).filter((issue) => !shown.some((each) => each.key === issue.at[4]))
    const write = (key: string, value: unknown, kind?: Kind) => {
        const { next, more } = written(settings, values, key, value, kept(''))
        if (more) put([], next, kind)
        else put([key], value, kind)
    }

    return (
        <>
            {shown.map((setting) => {
                const common = {
                    setting,
                    value: member(values, setting.key),
                    live: member(live, setting.key),
                    found: found([setting.key])
                }
                if (setting.type === 'group') {
                    return <Group key={setting.key} {...common} put={put} kept={kept} />
                }
                if (setting.type === 'list') {
                    return <List key={setting.key} {...common} found={found} put={put} kept={kept} />
                }

                const stands = (other: ExecutorSettingView) =>
                    member(values, other.key) || given(other, settings, values, document)

                const help = HELP[setting.key]
                const one = (
                    <Setting
                        key={setting.key}
                        {...common}
                        live={live}
                        from={given(setting, settings, values, document)}
                        ask={askOf(setting.lookup, settings, stands, connection)}
                        put={(value, kind) => write(setting.key, value, kind)}
                    />
                )

                return help ? (
                    <div key={setting.key} className="helpbox" data-help={help}>
                        <div>{one}</div>
                        <HelpButton topic={help} name={setting.label} />
                    </div>
                ) : (
                    one
                )
            })}
            {others.length > 0 && <Others keys={others} />}
            {unsaid.length > 0 && <Problems found={unsaid} />}
        </>
    )
}

/** The settings that have a text of their own, whatever kind of executor asks for them. */
const HELP: Readonly<Record<string, HelpTopic>> = {
    ref: 'action.executor.config.ref',
    includeGrantContext: 'action.executor.config.includeGrantContext'
}

function Others({ keys }: { keys: readonly string[] }) {
    const { t } = useTranslation('build')

    return <p className="help">{t('executor.alsoWrites', { keys: joinAnd(keys, t) })}</p>
}

/** A setting that no control here can show as it is written. */
function Elsewhere({ words, found }: { words: string; found: readonly Located[] }) {
    return (
        <div>
            <p className="help">{words}</p>
            {found.length > 0 && <Problems found={found} />}
        </div>
    )
}
const otherwise = (label: string, t: TFunction<'build'>) => t('executor.otherwise', { label })

interface Nested {
    setting: ExecutorSettingView
    value: unknown
    /** What the published config holds of it. */
    live: unknown
}

/** An object of fields, such as how a request signs in. */
function Group({
    setting,
    value,
    live,
    found,
    put,
    kept
}: Nested & { found: Located[]; put: PutAt; kept: Kept }) {
    const { t } = useTranslation('build')
    const { key, label, help, fields = [] } = setting
    if (value !== undefined && !isObject(value)) {
        return <Elsewhere words={otherwise(label, t)} found={found} />
    }

    const values = value ?? {}
    const write = (field: string, next: unknown, kind?: Kind) => {
        const { next: group, more } = written(fields, values, field, next, kept(key), setting.default)
        // With nothing left it is left out, but where the published one is itself written empty.
        if (!Object.keys(group).length) put([key], same(live, {}) ? {} : undefined, kind)
        else if (more) put([key], group, kind)
        else put([key, field], next, kind)
    }

    return (
        <fieldset className="control setgroup">
            <legend className="label">{label}</legend>
            <p className="help">{help}</p>
            <Entry
                // Required of a group that is not there is nothing: none of its fields is to be filled in yet.
                fields={
                    value || setting.required ? fields : fields.map((each) => ({ ...each, required: false }))
                }
                values={values}
                live={live}
                // What leaving it out means is no default of one that is there.
                unwritten={value === undefined ? setting.default : undefined}
                found={found}
                depth={5}
                put={write}
            />
        </fieldset>
    )
}

/** The fields of a group, or of one entry of a list. `depth`: where a problem's place names its field. */
function Entry({
    fields,
    values,
    live,
    unwritten,
    found,
    depth,
    put
}: {
    fields: Fields
    values: Item
    live: unknown
    /** What leaving the whole out means. */
    unwritten?: unknown
    found: readonly Located[]
    depth: number
    put: (field: string, value: unknown, kind?: Kind) => void
}) {
    const shown = inUse(fields, values, unwritten)
    const others = Object.keys(values).filter((key) => !fields.some((each) => each.key === key))
    const unsaid = found.filter((issue) => !shown.some((each) => each.key === issue.at[depth]))

    return (
        <>
            {shown.map((field) => (
                <Setting
                    key={field.key}
                    setting={{ ...field, default: member(unwritten, field.key) ?? field.default }}
                    value={member(values, field.key)}
                    live={live}
                    found={found.filter((issue) => issue.at[depth] === field.key)}
                    put={(value, kind) => put(field.key, value, kind)}
                />
            ))}
            {others.length > 0 && <Others keys={others} />}
            {unsaid.length > 0 && <Problems found={unsaid} />}
        </>
    )
}

/** Entries of the same fields, in the order written, such as the things of a checklist. */
function List({
    setting,
    value,
    live,
    found,
    put,
    kept
}: Nested & { found: (path: Path) => Located[]; put: PutAt; kept: Kept }) {
    const { t } = useTranslation('build')
    const { key, label, help, fields = [] } = setting
    const list = useRef<HTMLOListElement>(null)
    const add = useRef<HTMLDivElement>(null)
    const order = useOrder(list)
    const own = found([key])
    if (value !== undefined && !isItemList(value)) {
        return <Elsewhere words={otherwise(label, t)} found={own} />
    }
    const entries: readonly Item[] = value ?? []
    const nameOf = (at: number) => t('executor.entryName', { label, number: at + 1 })
    /** The published entry that is this one: of its name, or in its place where entries have none. */
    const published = (entry: Item, at: number) => {
        const all = Array.isArray(live) ? live : []
        if (identityOf(entry) === undefined) return all[at]

        return all.find((each) => isObject(each) && sameName(each, entry))
    }
    // Said of the list as a whole, and not of one of its entries.
    const rest = own.filter((issue) => typeof issue.at[5] !== 'object')

    const append = () => {
        order.focusNext(() =>
            list.current?.querySelector<HTMLElement>('li:last-child :is(input, textarea, select)')
        )
        put([key], [...entries, {}], 'choice')
    }
    const move = (at: number, way: -1 | 1) => {
        const next = [...entries]
        const [entry] = next.splice(at, 1) as [Item]
        next.splice(at + way, 0, entry)
        order.moved(keyOf(entry) as string, way, nameOf(at), at + way + 1)
        put([key], next, 'choice')
    }
    const remove = (at: number) => {
        order.focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove-entry]') ?? [])]
            return left[Math.min(at, left.length - 1)] ?? add.current?.querySelector('button')
        })
        if (entries.length === 1) put([key], same(live, []) ? [] : undefined, 'choice')
        else put([key, { key: keyOf(entries[at]) as string }], undefined, 'choice')
    }

    return (
        <fieldset className="control">
            <legend className="label">{label}</legend>
            <p className="help">{help}</p>
            <ol className="setlist" ref={list}>
                {entries.map((entry, at) => {
                    const id = keyOf(entry) as string
                    const step: Step = { key: id }

                    return (
                        <li key={id} data-key={id} className="setlist__entry">
                            <OrderButtons
                                name={nameOf(at)}
                                first={at === 0}
                                last={at === entries.length - 1}
                                onMove={(way) => move(at, way)}
                            />
                            <fieldset className="setgroup">
                                <legend className="sr-only">{nameOf(at)}</legend>
                                <div className="setlist__head">
                                    <span className="soft" aria-hidden="true">
                                        {t('executor.entry', { number: at + 1 })}
                                    </span>
                                    <Button
                                        variant="quiet"
                                        size="s"
                                        className="edits"
                                        data-remove-entry
                                        aria-label={t('executor.removeEntry', { name: nameOf(at) })}
                                        onClick={() => remove(at)}
                                    >
                                        {t('executor.remove')}
                                    </Button>
                                </div>
                                <Entry
                                    fields={fields}
                                    values={entry}
                                    live={published(entry, at)}
                                    found={found([key, step])}
                                    depth={6}
                                    put={(field, next, kind) => {
                                        const changed = written(
                                            fields,
                                            entry,
                                            field,
                                            next,
                                            kept(`${key}/${id}`)
                                        )
                                        if (changed.more) put([key, step], changed.next, kind)
                                        else put([key, step, field], next, kind)
                                    }}
                                />
                            </fieldset>
                        </li>
                    )
                })}
            </ol>
            {order.status}
            <div ref={add} className="edits">
                <Button size="s" aria-label={t('executor.addTo', { label })} onClick={append}>
                    {t('executor.add')}
                </Button>
            </div>
            {rest.length > 0 && <Problems found={rest} />}
        </fieldset>
    )
}

interface OneSetting {
    setting: ExecutorSettingView
    value: unknown
    /** What the published config holds beside it, its own value among them. */
    live: unknown
    /** What the sources give where it is left out. */
    from?: string
    /** The list that suggests values for it. */
    ask?: Ask
    found: readonly Located[]
    put: Put
}

/** What a setting's help says, with what an empty box stands for, or that something has to be in it. */
function helpOf(
    { type, help, required, default: unwritten }: ExecutorSettingView,
    value: unknown,
    from: string | undefined,
    t: TFunction<'build'>
) {
    if (type === 'boolean') return help
    if (from) {
        return t('executor.fromSource', { help: help ?? '', value: from })
    }
    if (unwritten !== undefined) {
        const said = (type === 'text' && unwritten !== '') || type === 'number'

        return said ? t('executor.fromDefault', { help: help ?? '', value: String(unwritten) }) : help
    }
    const empty = value === undefined || value === null || value === ''

    // A hint only: what a run cannot do without is for the server's check to say.
    return required && empty ? t('executor.stillToFill', { help: help ?? '' }) : help
}

function Setting({ setting, value, live, from, ask, found, put }: OneSetting) {
    const { t } = useTranslation('build')
    const { key, label, type } = setting
    const list = useId()
    const text = typeof value === 'string' ? value : ''
    const suggested = useSuggestions(type === 'text' && !setting.multiline ? ask : undefined, text)
    const said = helpOf(setting, value, from, t)
    const help = suggested.note ? `${said} ${suggested.note}` : said
    const none = () => emptied(live, key)

    if (type === 'map') {
        const texts = isObject(value) && Object.values(value).every((each) => typeof each === 'string')
        if (value !== undefined && !texts) {
            return <Elsewhere words={otherwise(label, t)} found={found} />
        }

        return (
            <MapSetting
                label={label}
                help={help}
                value={(value ?? {}) as Record<string, string>}
                found={found}
                onWrite={(next, kind) => {
                    const none = same(member(live, key), {}) ? {} : undefined
                    put(Object.keys(next).length ? next : none, kind)
                }}
            />
        )
    }
    if (type !== 'text' && type !== 'number' && type !== 'boolean' && type !== 'choice') {
        return <Elsewhere words={t('executor.changedInJson', { label })} found={found} />
    }
    const fits = type === 'number' ? 'number' : type === 'boolean' ? 'boolean' : 'string'
    if (value !== undefined && value !== null && typeof value !== fits) {
        return <Elsewhere words={otherwise(label, t)} found={found} />
    }

    if (type === 'number') {
        return (
            <TypedBox
                label={label}
                kind="whole"
                value={value}
                help={help}
                found={found}
                onWrite={(next) => put(next === undefined ? none() : next)}
            />
        )
    }
    if (type === 'boolean') {
        const left = setting.default === true

        return (
            <div>
                <label className="check">
                    <input
                        type="checkbox"
                        checked={(value ?? left) === true}
                        onChange={(event) => {
                            const next = event.target.checked
                            // What leaving it out means is not written, unless the published action does.
                            const same = next === left && member(live, key) === undefined
                            put(same ? undefined : next, 'choice')
                        }}
                    />
                    {label}
                </label>
                <p className="help">{help}</p>
                {found.length > 0 && <Problems found={found} />}
            </div>
        )
    }

    return (
        <Labelled label={label} help={help} found={found}>
            {(tied) => {
                const common = {
                    ...tied,
                    className: 'input input--code',
                    value: text,
                    spellCheck: false,
                    placeholder: from ?? (typeof setting.example === 'string' ? setting.example : undefined)
                }
                if (type === 'choice') {
                    const options = setting.options ?? []
                    const unwritten =
                        typeof setting.default === 'string'
                            ? t('executor.leftAt', { value: setting.default })
                            : t('executor.chooseOne')

                    return (
                        <select
                            {...tied}
                            className="input"
                            value={text}
                            onChange={(event) => put(event.target.value || none(), 'choice')}
                        >
                            <option value="">{unwritten}</option>
                            {options.map((option) => (
                                <option key={option}>{option}</option>
                            ))}
                            {text && !options.includes(text) && (
                                <option value={text}>{t('actions.missing', { id: text })}</option>
                            )}
                        </select>
                    )
                }
                const write = (next: string) => put(next || none())

                if (setting.multiline) {
                    return <textarea {...common} rows={3} onChange={(event) => write(event.target.value)} />
                }

                return (
                    <>
                        <input
                            {...common}
                            list={ask ? list : undefined}
                            onFocus={suggested.focus}
                            onBlur={suggested.blur}
                            onChange={(event) => write(event.target.value)}
                        />
                        {ask && (
                            <datalist id={list}>
                                {suggested.items.map((item) => (
                                    // Some browsers show the text alone: it says what is stored.
                                    <option key={item.value} value={item.value}>
                                        {item.label === item.value
                                            ? item.label
                                            : `${item.value} (${item.label})`}
                                    </option>
                                ))}
                            </datalist>
                        )}
                    </>
                )
            }}
        </Labelled>
    )
}
