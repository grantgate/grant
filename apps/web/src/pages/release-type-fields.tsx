// SPDX-License-Identifier: Apache-2.0
// What a release of a type carries besides its tag (04 §8.3, 03 §7.5): each field with its key, type, where
// its value comes from and where it is shown, in the order cards and forms have them.

import { canonicalJson, inputKey, LIMITS } from '@grantgate/config-model'
import { Button, PlusIcon } from '@grantgate/ui'
import type { TFunction } from 'i18next'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { capital, emptied } from '../action-facts.ts'
import { joinAnd } from '../builder-words.ts'
import { isItemList, keyOf, member, type Path, strings } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { type FieldUse, fieldKeyFor, fieldsOf, fieldUses, said, typeItems } from '../release-type-facts.ts'
import { useBuilder } from './configure.tsx'
import { Labelled } from './labelled.tsx'
import { OrderButtons, useOrder } from './order-buttons.tsx'
import { Problems } from './problems.tsx'
import { Unwritable } from './release-type.tsx'
import type { TypeForm } from './release-type-tags.tsx'
import { TemplateField } from './template-field.tsx'

type Item = Record<string, unknown>

const TYPES = {
    text: 'releaseTypes.fieldText',
    url: 'releaseTypes.fieldUrl',
    number: 'releaseTypes.fieldNumber',
    enum: 'releaseTypes.fieldEnum',
    image_ref: 'releaseTypes.fieldImage',
    json: 'releaseTypes.fieldJson',
    datetime: 'releaseTypes.fieldDatetime'
} as const
type FieldType = keyof typeof TYPES
const isType = (value: unknown): value is FieldType =>
    typeof value === 'string' && Object.hasOwn(TYPES, value)

/** What a default may be made of: what every announcement has, and what one may bring (07 §5.1). */
const DEFAULT_NAMES = [
    {
        namespace: 'release',
        names: [
            'release.tag',
            'release.type',
            'release.version.raw',
            'release.version.major',
            'release.version.minor',
            'release.version.patch',
            'release.version.prerelease',
            'release.version.build',
            'release.commit.sha',
            'release.ref',
            'release.url'
        ]
    }
]

const USES = {
    action: 'releaseTypes.readAction',
    rule: 'releaseTypes.readRule',
    card: 'releaseTypes.readCard',
    route: 'releaseTypes.readRoute',
    other: 'releaseTypes.readOther'
} as const

const usedBy = (uses: readonly FieldUse[], t: TFunction<'build'>) =>
    capital(
        joinAnd(
            uses.map((use) => t(USES[use.kind], { name: use.name || t('releaseTypes.unnamed') })),
            t
        )
    )

const typeOptions = (t: TFunction<'build'>) =>
    Object.entries(TYPES).map(([value, words]) => (
        <option key={value} value={value}>
            {t(words)}
        </option>
    ))

export function Fields({ type, live, found, put }: TypeForm) {
    const { t } = useTranslation('build')
    const { document, canEdit, drops } = useBuilder()
    const list = useRef<HTMLOListElement>(null)
    const adder = useRef<HTMLInputElement>(null)
    const order = useOrder(list)
    const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
    // The row whose Remove waits, with what reads the field said under it.
    const [asked, setAsked] = useState<string>()
    const [label, setLabel] = useState('')
    const [kind, setKind] = useState<FieldType>('text')
    const id = useId()
    // The keys given here, by adding a field or renaming one, each with what was published under it then. Such
    // a field is free while that is still what is published: once it is published itself, its key is held.
    const made = useRef(new Map<unknown, string | undefined>())
    // Which of two fields with one key was first taken for the published one: editing it changes no owner.
    const owners = useRef(new Map<unknown, string>())
    // The choices a field had when it was made something else than a list, to come back with the list.
    const choices = useRef(new Map<string, unknown>())

    const written = type.fields ?? []
    if (!isItemList(written)) return <Unwritable what={t('releaseTypes.fields')} />
    const fields = fieldsOf(type)
    const nameOf = (field: Item) => said(field.label) ?? said(field.key) ?? t('releaseTypes.unnamed')
    const usesOf = (field: Item) => fieldUses(document, said(field.key) ?? '')
    /** Whether a field of another type has this key: what reads the key still finds it there. */
    const elsewhere = (key: unknown) =>
        typeItems(document).some(
            (other) => keyOf(other) !== keyOf(type) && fieldsOf(other).some((field) => field.key === key)
        )

    const give = (key: unknown) => {
        const was = publishedField(live, { key })
        made.current.set(key, was && canonicalJson(was))
    }

    const add = () => {
        const name = label.trim()
        if (!name) {
            adder.current?.focus()
            return
        }
        const key = fieldKeyFor(name, fields)
        give(key)
        put(['fields'], [...fields, { key, label: name, type: kind }], 'choice')
        setLabel('')
    }
    /**
     * Whether the key stays: the published field has it, or something reads it that no other type explains.
     * Of two with one key, as a merge may leave, the published one keeps it and the other is given another.
     */
    const keeps = (field: Item) => {
        const was = publishedField(live, field)
        const read = usesOf(field).length > 0 && !elsewhere(field.key)
        const same = fields.filter((each) => each.key === field.key)

        if (same.length < 2) {
            return (was !== undefined && canonicalJson(was) !== made.current.get(field.key)) || read
        }
        const owner =
            same.find((each) => keyOf(each) === owners.current.get(field.key)) ??
            (was &&
                (same.find((each) => canonicalJson(each) === canonicalJson(was)) ??
                    same.find((each) => each.label === was.label && each.type === was.type))) ??
            same[0]
        if (was) owners.current.set(field.key, keyOf(owner) as string)

        return keyOf(owner) === keyOf(field) && (was !== undefined || read)
    }
    const move = (at: number, way: -1 | 1) => {
        const next = [...fields]
        const [field] = next.splice(at, 1) as [Item]
        next.splice(at + way, 0, field)
        order.moved(keyOf(field) as string, way, nameOf(field), at + way + 1)
        put(['fields'], next, 'choice')
    }
    const remove = (at: number, meant: boolean) => {
        const field = fields[at] as Item
        const key = keyOf(field) as string
        const uses = usesOf(field)
        // Two of one key, as a merge may leave: the other stays for what reads it.
        const twin = fields.some((each) => keyOf(each) !== key && each.key === field.key)
        if (uses.length && !twin && !meant) {
            setAsked(key)
            return
        }
        setAsked(undefined)
        // The button that is in its place then, or in the last one's; the way to add one where none is left.
        order.focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove="field"]') ?? [])]
            return left[Math.min(at, left.length - 1)] ?? adder.current
        })
        // The last one gone leaves no list where the published type has none.
        if (fields.length === 1 && member(live, 'fields') === undefined) put(['fields'], undefined, 'choice')
        else put(['fields', { key }], undefined, 'choice')
    }

    return (
        <div className="inputs">
            {!fields.length && <p className="soft">{t('releaseTypes.noFields')}</p>}
            {/* What is wrong with the list itself; each row says its own. */}
            {wrong(found('fields').filter((issue) => issue.at.length < 4))}
            <ol className="inputrows" ref={list} hidden={!fields.length}>
                {fields.map((field, at) => {
                    const key = keyOf(field) as string
                    const opened = open.has(key)
                    const own = found('fields').filter(
                        (issue) => (issue.at[3] as { key?: string } | undefined)?.key === key
                    )
                    const uses = asked === key ? usesOf(field) : []
                    const facts = [
                        isType(field.type) ? t(TYPES[field.type]) : (said(field.type) ?? ''),
                        ...(field.required === true ? [t('releaseTypes.required')] : []),
                        ...(field.showOnCard !== false ? [t('releaseTypes.onCards')] : []),
                        ...(field.showOnList === true ? [t('releaseTypes.onList')] : [])
                    ].filter(Boolean)

                    return (
                        <li key={key} data-key={key} className="inputrow">
                            {canEdit && (
                                <OrderButtons
                                    name={nameOf(field)}
                                    first={at === 0}
                                    last={at === fields.length - 1}
                                    onMove={(way) => move(at, way)}
                                />
                            )}
                            <div className="inputrow__what">
                                <div className="inputrow__head">
                                    <span className="inputrow__name phone-only">{nameOf(field)}</span>
                                    <button
                                        type="button"
                                        className="inputrow__name edits"
                                        aria-expanded={opened}
                                        onClick={() =>
                                            setOpen((now) => {
                                                const next = new Set(now)
                                                if (!next.delete(key)) next.add(key)
                                                return next
                                            })
                                        }
                                    >
                                        {nameOf(field)}
                                    </button>
                                    <span className="soft">{facts.join(' · ')}</span>
                                    {canEdit && (
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            className="edits"
                                            data-remove="field"
                                            aria-label={t('releaseTypes.removeLabel', {
                                                name: nameOf(field)
                                            })}
                                            onClick={() => remove(at, false)}
                                        >
                                            {t('releaseTypes.remove')}
                                        </Button>
                                    )}
                                </div>
                                {uses.length > 0 && (
                                    <div role="alert" className="help">
                                        <p>
                                            {elsewhere(field.key)
                                                ? t('releaseTypes.readElsewhere', {
                                                      count: uses.length,
                                                      names: usedBy(uses, t)
                                                  })
                                                : t('releaseTypes.readOnly', {
                                                      count: uses.length,
                                                      names: usedBy(uses, t)
                                                  })}
                                        </p>
                                        {elsewhere(field.key) && canEdit && (
                                            <Button
                                                size="s"
                                                variant="danger"
                                                onClick={() => remove(at, true)}
                                            >
                                                {t('releaseTypes.removeAnyway', { name: nameOf(field) })}
                                            </Button>
                                        )}
                                    </div>
                                )}
                                {opened && (
                                    <FieldForm
                                        key={drops}
                                        field={field}
                                        fields={fields}
                                        held={keeps(field)}
                                        choices={{
                                            had: () => choices.current.get(key),
                                            keep: (value) => choices.current.set(key, value)
                                        }}
                                        live={publishedField(live, field)}
                                        found={own}
                                        put={(path, value, how) => {
                                            if (path[0] === 'key') give(value)
                                            put(['fields', { key }, ...path], value, how)
                                        }}
                                    />
                                )}
                                {own.length > 0 && (
                                    // Opened, the boxes say them; they are left out on a narrow screen.
                                    <div className={opened ? 'phone-only' : undefined}>
                                        <Problems found={own} />
                                    </div>
                                )}
                            </div>
                        </li>
                    )
                })}
            </ol>
            {order.status}
            {canEdit && fields.length >= LIMITS.fields && (
                <p className="soft edits">{t('releaseTypes.maxFields', { count: LIMITS.fields })}</p>
            )}
            {canEdit && fields.length < LIMITS.fields && (
                <div className="inputs__add edits">
                    <label htmlFor={`${id}-label`}>{t('releaseTypes.newFieldLabel')}</label>
                    <input
                        ref={adder}
                        id={`${id}-label`}
                        className="input"
                        value={label}
                        maxLength={60}
                        onChange={(event) => setLabel(event.target.value)}
                        onKeyDown={(event) => event.key === 'Enter' && add()}
                    />
                    <label htmlFor={`${id}-type`}>{t('releaseTypes.newFieldType')}</label>
                    <select
                        id={`${id}-type`}
                        className="input"
                        value={kind}
                        onChange={(event) => setKind(event.target.value as FieldType)}
                    >
                        {typeOptions(t)}
                    </select>
                    <Button onClick={add}>
                        <PlusIcon />
                        {t('releaseTypes.addField')}
                    </Button>
                </div>
            )}
        </div>
    )
}

const publishedField = (type: Item | undefined, field: Item) =>
    type ? fieldsOf(type).find((each) => each.key === field.key) : undefined

const wrong = (found: readonly Located[]) => found.length > 0 && <Problems found={found} />

interface FieldProps {
    field: Item
    fields: readonly Item[]
    /** The key stays as it is. */
    held: boolean
    /** The choices the field had when it was last a list. */
    choices: { had: () => unknown; keep: (value: unknown) => void }
    /** The published field of the same key. */
    live: Item | undefined
    found: readonly Located[]
    put: (path: Path, value: unknown, kind?: 'typing' | 'choice') => void
}

/** Where a problem stands in the field: what follows `releaseTypes`, the type, `fields` and the field. */
const at = (found: readonly Located[], name: string) => found.filter((issue) => issue.at[4] === name)

function FieldForm({ field, fields, held, choices, live, found, put }: FieldProps) {
    const { t } = useTranslation('build')
    const { document, canEdit } = useBuilder()
    const key = said(field.key) ?? ''
    const uses = fieldUses(document, key)
    const text = (name: string) => {
        const value = field[name]
        return value === undefined || value === null || typeof value === 'string' ? (value ?? '') : undefined
    }
    /** Ticked or not; written only where that is not what goes without saying, or the published field says so. */
    const tick = (name: 'required' | 'showOnCard' | 'showOnList', byDefault: boolean, words: string) => (
        <>
            <label className="check">
                <input
                    type="checkbox"
                    checked={byDefault ? field[name] !== false : field[name] === true}
                    onChange={(event) => {
                        const value = event.target.checked
                        const unsaid = value === byDefault && member(live, name) === undefined
                        put([name], unsaid ? undefined : value, 'choice')
                    }}
                />
                {words}
            </label>
            {wrong(at(found, name))}
        </>
    )
    const box = (name: 'label' | 'from', label: string, help?: string, code?: boolean, place?: string) => {
        const value = text(name)

        if (value === undefined) return <Unwritable what={label} />

        return (
            <Labelled label={label} help={help} found={at(found, name)}>
                {(tied) => (
                    <input
                        {...tied}
                        className={code ? 'input input--code' : 'input'}
                        value={value}
                        placeholder={place}
                        maxLength={name === 'label' ? 60 : 200}
                        spellCheck={name === 'label'}
                        onChange={(event) =>
                            put(
                                [name],
                                name === 'label'
                                    ? event.target.value
                                    : event.target.value || emptied(live, name)
                            )
                        }
                    />
                )}
            </Labelled>
        )
    }
    const fallback = text('default')
    const reading = uses.length > 0 ? t('releaseTypes.readBy', { names: usedBy(uses, t) }) : undefined

    return (
        // Opened by who only reads as well: the form, and not the row, is what cannot be changed.
        <fieldset className="actform ruleform__part edits" disabled={!canEdit}>
            {box('label', t('releaseTypes.fieldLabel'))}
            <KeyField field={field} fields={fields} held={held} found={found} put={put} />
            {reading && <p className="help">{reading}</p>}
            <Labelled label={t('releaseTypes.fieldType')} found={at(found, 'type')}>
                {(tied) => (
                    <select
                        {...tied}
                        className="input"
                        value={isType(field.type) ? field.type : ''}
                        onChange={(event) => {
                            const next = event.target.value
                            // Options are of a list alone, and come back with it.
                            if (next !== 'enum' && field.options !== undefined && !member(live, 'options')) {
                                choices.keep(field.options)
                                put(['options'], undefined, 'choice')
                            }
                            if (
                                next === 'enum' &&
                                field.options === undefined &&
                                choices.had() !== undefined
                            ) {
                                put(['options'], choices.had(), 'choice')
                            }
                            put(['type'], next, 'choice')
                        }}
                    >
                        {!isType(field.type) && <option value="" disabled />}
                        {typeOptions(t)}
                    </select>
                )}
            </Labelled>
            {field.type === 'enum' && <Options field={field} found={at(found, 'options')} put={put} />}
            {tick('required', false, t('releaseTypes.requiredTick'))}
            {box(
                'from',
                t('releaseTypes.from'),
                t('releaseTypes.fromHelp', { path: `fields.${key}` }),
                true,
                `fields.${key}`
            )}
            {fallback === undefined ? (
                <Unwritable what={t('releaseTypes.fieldDefault')} />
            ) : (
                <TemplateField
                    label={t('releaseTypes.fieldDefault')}
                    context="field.default"
                    names={DEFAULT_NAMES}
                    into={said(field.label) ?? key}
                    value={fallback}
                    help={t('releaseTypes.fieldDefaultHelp')}
                    problems={at(found, 'default')}
                    onChange={(value) => put(['default'], value || emptied(live, 'default'))}
                />
            )}
            {tick('showOnCard', true, t('releaseTypes.showOnCard'))}
            {tick('showOnList', false, t('releaseTypes.showOnList'))}
            <p className="help">{t('releaseTypes.showOnListHelp')}</p>
            {wrong(
                found.filter(
                    (issue) =>
                        !['label', 'key', 'type', 'options', 'required', 'from', 'default'].includes(
                            String(issue.at[4])
                        ) && !String(issue.at[4]).startsWith('showOn')
                )
            )}
        </fieldset>
    )
}

/** The choices of a list, one a line, as they are typed; the draft holds those that say something. */
function Options({ field, found, put }: Pick<FieldProps, 'field' | 'found' | 'put'>) {
    const { t } = useTranslation('build')
    const value = field.options
    const list = strings(value)
    const lines = (typed: string) =>
        typed
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
    const [typed, setTyped] = useState(list.join('\n'))
    // Read the same way on both sides, or a stray space never comes to agree.
    if (lines(typed).join('\n') !== lines(list.join('\n')).join('\n')) setTyped(list.join('\n'))

    if (!(value === undefined || (Array.isArray(value) && value.length === list.length))) {
        return <Unwritable what={t('releaseTypes.options')} />
    }

    return (
        <Labelled label={t('releaseTypes.options')} help={t('releaseTypes.optionsHelp')} found={found}>
            {(tied) => (
                <textarea
                    {...tied}
                    className="input"
                    rows={3}
                    value={typed}
                    onChange={(event) => {
                        setTyped(event.target.value)
                        const next = lines(event.target.value)
                        put(['options'], next.length ? next : undefined)
                    }}
                />
            )}
        </Labelled>
    )
}

/** Written when it is left, as what is half typed is no key to read the field by. */
function KeyField({
    field,
    fields,
    held,
    found,
    put
}: Pick<FieldProps, 'field' | 'fields' | 'held' | 'found' | 'put'>) {
    const { t } = useTranslation('build')
    const key = said(field.key) ?? ''
    const [typed, setTyped] = useState(key)
    useEffect(() => setTyped(key), [key])
    if (held && typed !== key) setTyped(key)

    let problem: string | undefined
    if (typed !== key) {
        if (!inputKey.safeParse(typed).success || ['constructor', 'prototype'].includes(typed)) {
            problem = t('releaseTypes.keyBad')
        } else if (fields.some((each) => keyOf(each) !== keyOf(field) && each.key === typed)) {
            problem = t('releaseTypes.keyTaken')
        }
    }
    const write = () => {
        if (typed !== key && !problem && !held) put(['key'], typed, 'choice')
    }

    return (
        <Labelled
            label={t('releaseTypes.key')}
            help={held ? t('releaseTypes.keyHeld') : t('releaseTypes.keyHelp', { key })}
            error={problem}
            found={at(found, 'key')}
        >
            {(tied) => (
                <input
                    {...tied}
                    className="input input--code"
                    value={typed}
                    readOnly={held}
                    spellCheck={false}
                    autoCapitalize="off"
                    onChange={(event) => setTyped(event.target.value)}
                    onBlur={write}
                    onKeyDown={(event) => event.key === 'Enter' && write()}
                />
            )}
        </Labelled>
    )
}
