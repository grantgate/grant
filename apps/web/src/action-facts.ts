// SPDX-License-Identifier: Apache-2.0
// What the builder says of the actions of a document (04 §9), and the changes it makes to their list. The
// document is a draft: any part of it may be missing, or of the wrong shape.

import {
    type ColorToken,
    canonicalJson,
    confirmationAsked,
    ENVIRONMENT_COLORS,
    needsStepUp,
    RULE_OUTCOMES,
    runApprovalRequirement
} from '@grantgate/config-model'
import { isItemList, isObject, keyOf, member, strings } from './draft-document.ts'
import { environmentOf, guardedAction } from './guard-facts.ts'

type Item = Record<string, unknown>

const itemsAt = (value: unknown, name: string): Item[] => {
    const list = member(value, name)

    return isItemList(list) ? list : []
}

export { strings }

const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined)
const nameOf = (item: Item) => text(item.name) ?? text(item.id) ?? 'without a name'

export const actionsOf = (document: unknown) => itemsAt(document, 'actions')

/** "A", "A and B", "A, B and C". */
export const listed = (names: readonly string[]) =>
    names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('')

/** As a sentence starts. */
export const capital = (text: string) => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`

/** "a confirm on A, and after a passkey on B": what runs start after, for a sentence to hold. */
export const afterSaid = (before: ReadonlyArray<{ what: string; on: readonly string[] | null }>) =>
    before.map(({ what, on }) => (on ? `${what} on ${listed(on)}` : what)).join(', and after ')

/** The kinds of release of the document, as they are written. */
export const releaseTypesOf = (document: unknown) =>
    itemsAt(document, 'releaseTypes').map((type) => ({ id: text(type.id) ?? '', name: nameOf(type) }))

/** As publishing orders them: by `order`, and by the place in the list where that says nothing (03). */
export function inShownOrder(actions: readonly Item[]) {
    const at = new Map(
        actions.map((item, place) => [item, typeof item.order === 'number' ? item.order : place])
    )

    return actions.toSorted((a, b) => (at.get(a) as number) - (at.get(b) as number))
}

/** `item` with the `order` of `other`, or with none where that has none. */
function ordered(item: Item, other: Item) {
    const { order: _, ...rest } = item

    return 'order' in other ? { ...rest, order: other.order } : rest
}

/**
 * The list with one action a place further up or down as shown, or null where there is no further. The two
 * trade all that says where they are, their places in the list and their `order`s: the move back is the list
 * as it was.
 */
export function moved(actions: readonly Item[], key: string, by: -1 | 1) {
    const shown = inShownOrder(actions)
    const from = shown.findIndex((each) => keyOf(each) === key)
    const item = shown[from]
    const other = shown[from + by]
    if (!item || !other) return null

    return actions.map((each) => {
        if (each === item) return ordered(other, item)

        return each === other ? ordered(item, other) : each
    })
}

const ID_LENGTH = 40
const LABEL_LENGTH = 60

/** As much of `label` as fits in `length` UTF-16 units, which is what is counted, with no character split. */
function cut(label: string, length: number) {
    let kept = ''
    for (const character of label) {
        if (kept.length + character.length > length) break
        kept += character
    }

    return kept.trimEnd()
}

/** `base` with `suffix`, or with a number after it while another has that id. */
export function freeId(base: string, suffix: string, taken: ReadonlySet<unknown>) {
    for (let n = 1; ; n += 1) {
        const end = n === 1 ? suffix : `${suffix}-${n}`
        const id = `${base.slice(0, ID_LENGTH - end.length)}${end}`
        if (!taken.has(id)) return id
    }
}

/**
 * The list with a copy of one action behind it, under an id and a label of its own. `others`: actions whose
 * ids are not to be taken again, such as the published ones, whose runs go by their id.
 */
export function duplicated(actions: readonly Item[], key: string, others: readonly Item[] = []) {
    const at = actions.findIndex((each) => keyOf(each) === key)
    const item = actions[at]
    if (!item) return null

    // Through JSON, so that nothing in the copy has the key of what it was copied from.
    const copy = JSON.parse(JSON.stringify(item)) as Item
    const taken = new Set([...actions, ...others].map((each) => each.id))
    copy.id = freeId(text(item.id) ?? 'action', '-copy', taken)
    copy.label = `${cut(text(item.label) ?? 'Action', LABEL_LENGTH - ' copy'.length)} copy`

    return [...actions.slice(0, at + 1), copy, ...actions.slice(at + 1)]
}

export interface Referrer {
    kind: 'rule' | 'card' | 'route'
    name: string
}

/** The outcomes of a rule that each name any number of actions. */
const OUTCOME_LISTS = RULE_OUTCOMES.filter((outcome) => outcome !== 'recommend')

const ruleNames = (then: unknown, id: string) =>
    member(then, 'recommend') === id || OUTCOME_LISTS.some((list) => strings(member(then, list)).includes(id))

/** Whether what a rule does is written as something its actions can be read from. */
const outcomesRead = (then: unknown) =>
    then === undefined ||
    (isObject(then) &&
        ['string', 'undefined'].includes(typeof member(then, 'recommend')) &&
        OUTCOME_LISTS.every((list) => {
            const ids = member(then, list)

            return ids === undefined || (Array.isArray(ids) && ids.every((id) => typeof id === 'string'))
        }))

/** The rules whose outcome names the action, in the order they are read. */
export const rulesNaming = (document: unknown, id: string) =>
    itemsAt(document, 'rules').filter((rule) => ruleNames(rule.then, id))

/** Those, and how many others may name it for all that can be read of what they do. */
export function rulesOfAction(document: unknown, id: string) {
    const naming = rulesNaming(document, id)
    const unread = itemsAt(document, 'rules').filter((rule) => !outcomesRead(rule.then))

    return { naming, unread: unread.filter((rule) => !naming.includes(rule)).length }
}

/** What may name an action and cannot all be read for whether it does, in words (D-04.7). */
export function namersUnread(document: unknown) {
    const unread = (name: string, read: (item: Item) => boolean = () => true) => {
        const list = member(document, name)

        return list !== undefined && !(isItemList(list) && list.every(read))
    }

    return [
        ...(unread('rules', (rule) => outcomesRead(rule.then)) ? ['the rules'] : []),
        ...(unread('cards') ? ['the cards'] : []),
        ...(unread('routing', (route) => route.when === undefined || typeof route.when === 'string')
            ? ['the notification routes']
            : [])
    ]
}

/** Said of those, which `namersUnread` gave. */
export const mayName = (lists: readonly string[]) =>
    `${capital(listed(lists))} cannot all be read, so something there may name it`

/** Whether anything in a card's blocks, however deep, is a button for this action. */
const hasButton = (value: unknown, id: string): boolean => {
    if (Array.isArray(value)) return value.some((each) => hasButton(each, id))
    if (!isObject(value)) return false

    return value.actionId === id || Object.values(value).some((each) => hasButton(each, id))
}

/** A route's condition that compares the action's id with this one: an event's `action` is a map. */
function routesBy(when: unknown, id: string) {
    const quoted = `["']${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`
    const read = `event\\.action(?:\\.id|\\[\\s*["']id["']\\s*\\])`

    return (
        typeof when === 'string' &&
        [
            `${read}\\s*[=!]=\\s*${quoted}`,
            `${quoted}\\s*[=!]=\\s*${read}`,
            `${read}\\s+in\\s*\\[[^\\]]*${quoted}`
        ].some((pattern) => new RegExp(pattern).test(when))
    )
}

/**
 * What names the action outside itself: it is not removed while something does (D-04.7). Its own
 * notifications go with it.
 */
export function referrers(document: unknown, id: string): Referrer[] {
    const rules = rulesNaming(document, id)
    const cards = itemsAt(document, 'cards').filter((card) => hasButton(card.blocks, id))
    const routes = itemsAt(document, 'routing').filter((route) => routesBy(route.when, id))

    return [
        ...rules.map((rule) => ({ kind: 'rule' as const, name: nameOf(rule) })),
        ...cards.map((card) => {
            const channel = text(card.channel)
            const types = strings(card.releaseTypes)
            const name = [
                text(card.event) ?? 'a card',
                channel && `in ${channel}`,
                types.length > 0 && `for ${listed(types)}`
            ]

            return { kind: 'card' as const, name: name.filter(Boolean).join(' ') }
        }),
        ...routes.map((route) => ({ kind: 'route' as const, name: nameOf(route) }))
    ]
}

/** What a summary needs of a kind of executor, as the server declares it. */
export interface Executor {
    name: string
    settings?: ReadonlyArray<{
        key: string
        type: string
        required?: boolean
        multiline?: boolean
        fromSource?: unknown
        when?: unknown
    }>
}

export interface Place {
    id: string
    name: string
    color: ColorToken
    protected: boolean
    policies?: unknown
}

/** The environments of the document in their order, each with the colour publishing would give it. */
export function environmentsOf(document: unknown): Place[] {
    return itemsAt(document, 'environments')
        .map((environment, index) => ({
            order: typeof environment.order === 'number' ? environment.order : index,
            id: text(environment.id) ?? '',
            name: text(environment.name) ?? text(environment.id) ?? 'without a name',
            color: (text(environment.color) ??
                ENVIRONMENT_COLORS[Math.min(index, ENVIRONMENT_COLORS.length - 1)]) as ColorToken,
            protected: environment.protected === true,
            policies: environment.policies
        }))
        .toSorted((a, b) => a.order - b.order)
        .map(({ order: _, ...place }) => place)
}

/**
 * What a person goes through before a run of the action there, by the rules the server judges it by: a rule
 * may ask for more.
 */
export function guardsAt(action: Item, place: Place) {
    const guarded = guardedAction(action)
    const environment = environmentOf(place)
    const { confirm } = confirmationAsked(guarded, environment, { visibility: 'available' }, '')

    return {
        confirm: confirm?.kind ?? null,
        passkey: needsStepUp(guarded, environment),
        approvals: runApprovalRequirement(guarded, environment, false).required
    }
}

export interface GuardAsk {
    confirm: 'dialog' | 'typed' | null
    passkey: boolean
    approvals: number
    /** The places it is asked in, where they differ; null where all ask the same. */
    on?: readonly string[] | null
}

function said({ confirm, passkey, approvals }: ReturnType<typeof guardsAt>) {
    const parts = [
        confirm && (confirm === 'typed' ? 'a typed confirm' : 'a confirm'),
        passkey && 'a passkey',
        approvals > 0 && `${approvals} ${approvals === 1 ? 'approval' : 'approvals'}`
    ].filter((part): part is string => !!part)

    return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? '')
}

/** A run without an environment: nothing of an environment applies to it. */
const NOWHERE: Place = { id: '', name: '', color: 'gray', protected: false }

/** The setting that best says what runs: a written line of text, one the kind has to have before others. */
function telling(config: unknown, settings: Executor['settings'] = []) {
    const lines = settings.filter((each) => each.type === 'text' && !each.multiline && !each.when)
    const own = lines.filter((each) => !each.fromSource)

    return [...own.filter((each) => each.required), ...own]
        .map((each) => text(member(config, each.key)))
        .find((value) => value !== undefined)
}

export type AlsoKey = 'rule' | 'hours'

/** The words those keys are, for the pages that still read `also`: to go when they read `alsoKeys`. */
const alsoSaid = (keys: readonly AlsoKey[]) =>
    keys.map((key) => (key === 'rule' ? 'a rule' : 'business hours'))

/** What may ask for more than the configuration alone says: a rule, and business hours (06, 12 §14). */
function alsoKeys(action: Item, document: unknown, places: readonly Place[]): AlsoKey[] {
    const id = text(action.id)
    const rule = itemsAt(document, 'rules').some((each) =>
        ['warn', 'requireApproval'].some((list) => strings(member(each.then, list)).includes(id ?? ''))
    )
    const hours = places.some(
        (place) =>
            member(member(place.policies, 'businessHours'), 'outside') === 'require_approval' &&
            guardsAt(action, place).approvals === 0
    )

    return [...(rule ? (['rule'] as const) : []), ...(hours ? (['hours'] as const) : [])]
}

export function summaryOf(action: Item, document: unknown, executors: ReadonlyMap<string, Executor>) {
    const chosen = strings(member(action.availability, 'environments'))
    const all = environmentsOf(document)
    const places = all.filter((place) => chosen.includes(place.id))
    const kind = text(member(action.executor, 'kind'))
    const executor = kind === undefined ? undefined : executors.get(kind)
    const value = telling(member(action.executor, 'config'), executor?.settings)

    const groups = new Map<string, { ask: ReturnType<typeof guardsAt>; names: string[] }>()
    for (const place of places.length ? places : [NOWHERE]) {
        const ask = guardsAt(action, place)
        const key = canonicalJson(ask)
        const group = groups.get(key) ?? { ask, names: [] }
        group.names.push(place.name)
        groups.set(key, group)
    }
    // Where every place asks the same, none has to be named.
    const beforeAsks = [...groups.values()]
        .filter(({ ask }) => said(ask) !== '')
        .map(({ ask, names }) => ({ ...ask, on: groups.size > 1 ? names : null }))
    const before = beforeAsks.map((ask) => ({ what: said(ask), on: ask.on ?? null }))
    const keys = alsoKeys(action, document, places)
    const also = alsoSaid(keys)

    return {
        places: places.map(({ policies: _, ...place }) => place),
        // Chosen and not among the environments: to be named, not passed over.
        missing: chosen.filter((id) => !all.some((place) => place.id === id)),
        runs: { name: executor?.name ?? kind ?? 'nothing yet', kind, ...(value !== undefined && { value }) },
        before,
        beforeAsks,
        also,
        alsoKeys: keys
    }
}

/** How an action differs from what is published, to mark it. */
export function changeOf(action: Item, published: unknown): 'new' | 'changed' | null {
    if (published === undefined) return null

    const was = actionsOf(published).find((each) => each.id === action.id)
    if (!was) return 'new'

    return canonicalJson(was) === canonicalJson(action) ? null : 'changed'
}

/** What an emptied field is written as: nothing at all, unless `published` has it there and empty. */
export function emptied(published: unknown, field: string) {
    const was = member(published, field)

    return was === '' || was === null ? was : undefined
}
