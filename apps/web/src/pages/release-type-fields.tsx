// SPDX-License-Identifier: Apache-2.0
// What a release of a type carries besides its tag (04 §8.3, 03 §7.5): its fields, in the order cards and
// forms have them, each added, moved and removed here.

import { LIMITS } from '@grantgate/config-model'
import { Button, PlusIcon } from '@grantgate/ui'
import type { TFunction } from 'i18next'
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { capital } from '../action-facts.ts'
import { joinAnd } from '../builder-words.ts'
import { isItemList, keyOf, member } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { type FieldUse, fieldKeyFor, fieldsOf, fieldUses, said, typeItems } from '../release-type-facts.ts'
import { useBuilder } from './configure.tsx'
import { OrderButtons, useOrder } from './order-buttons.tsx'
import { Problems } from './problems.tsx'
import { Unwritable } from './release-type.tsx'
import type { TypeForm } from './release-type-tags.tsx'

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

/** A list of choices is not offered until there is a box to write them in: publishing refuses one without. */
const typeOptions = (t: TFunction<'build'>) =>
    Object.entries(TYPES)
        .filter(([value]) => value !== 'enum')
        .map(([value, words]) => (
            <option key={value} value={value}>
                {t(words)}
            </option>
        ))

export function Fields({ type, live, found, put }: TypeForm) {
    const { t } = useTranslation('build')
    const { document, canEdit } = useBuilder()
    const list = useRef<HTMLOListElement>(null)
    const adder = useRef<HTMLInputElement>(null)
    const order = useOrder(list)
    // The row whose Remove waits, with what reads the field said under it.
    const [asked, setAsked] = useState<string>()
    const [label, setLabel] = useState('')
    const [kind, setKind] = useState<FieldType>('text')
    const id = useId()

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

    const add = () => {
        const name = label.trim()
        if (!name) {
            adder.current?.focus()
            return
        }
        put(['fields'], [...fields, { key: fieldKeyFor(name, fields), label: name, type: kind }], 'choice')
        setLabel('')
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
                                    <span className="inputrow__name">{nameOf(field)}</span>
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
                                {wrong(own)}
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

const wrong = (found: readonly Located[]) => found.length > 0 && <Problems found={found} />
