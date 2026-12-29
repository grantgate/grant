// SPDX-License-Identifier: Apache-2.0
// What the builder says of the release types of a document, and the changes it makes to their list. The
// document is a draft: any part of it may be missing, or of the wrong shape.

import { canonicalJson, takesSent, type WrittenSource } from '@grantgate/config-model'
import { cut, freeId } from './action-facts.ts'
import { isItemList, isObject, member } from './draft-document.ts'

type Item = Record<string, unknown>

const itemsAt = (value: unknown, name: string): Item[] => {
    const list = member(value, name)

    return isItemList(list) ? list : []
}

export const typeItems = (document: unknown) => itemsAt(document, 'releaseTypes')

/** A value to show as a name: a text that says something. Anything else is no name, and is not printed. */
export const said = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined)

export const typeName = (type: Item, unnamed: string) => said(type.name) ?? said(type.id) ?? unnamed

/** The tag pattern as written, or null where there is none to read a tag by. */
export function tagPatternOf(type: Item): { syntax: 'glob' | 'regex'; value: string } | null {
    const written = member(member(type, 'matching'), 'tagPattern')
    const value = member(written, 'value')
    const syntax = member(written, 'syntax') ?? 'glob'

    return typeof value === 'string' && value !== '' && (syntax === 'glob' || syntax === 'regex')
        ? { syntax, value }
        : null
}

export const sourcesOf = (type: Item) => itemsAt(member(type, 'detection'), 'sources')

/** How a release of the type comes in today: by the sources something sends (03 §7.2). */
export function arrivalsOf(type: Item): 'both' | 'api' | 'manual' | 'none' {
    const sources = sourcesOf(type) as WrittenSource[]
    const [api, manual] = (['api', 'manual'] as const).map((kind) =>
        sources.some((source) => takesSent(source, kind))
    )

    return api && manual ? 'both' : api ? 'api' : manual ? 'manual' : 'none'
}

/** Where the configuration names a release type, as far as its references go. */
export type TypeUse =
    | { kind: 'action'; action: string; id: unknown }
    | { kind: 'input'; action: string; input: string; id: unknown }
    | { kind: 'rule'; name: string; id: unknown }
    | { kind: 'card'; event: string | undefined }

const names = (value: unknown, id: string) => Array.isArray(value) && value.includes(id)
const called = (item: Item, ...of: string[]) =>
    String(of.map((key) => item[key]).find((each) => typeof each === 'string' && each) ?? '')

export function typeUses(document: unknown, id: string): TypeUse[] {
    const uses: TypeUse[] = []

    for (const action of itemsAt(document, 'actions')) {
        const name = called(action, 'label', 'id')
        if (names(member(action.availability, 'releaseTypes'), id)) {
            uses.push({ kind: 'action', action: name, id: action.id })
        }
        for (const input of itemsAt(action, 'inputs')) {
            if (names(member(input.filter, 'releaseTypes'), id)) {
                uses.push({
                    kind: 'input',
                    action: name,
                    input: called(input, 'label', 'key'),
                    id: action.id
                })
            }
        }
    }
    for (const rule of itemsAt(document, 'rules')) {
        if (names(member(rule.appliesTo, 'releaseTypes'), id)) {
            uses.push({ kind: 'rule', name: called(rule, 'name', 'id'), id: rule.id })
        }
    }
    for (const card of itemsAt(document, 'cards')) {
        if (names(card.releaseTypes, id))
            uses.push({ kind: 'card', event: called(card, 'event') || undefined })
    }

    return uses
}

const namesList = (value: unknown) =>
    value === undefined || (Array.isArray(value) && value.every((each) => typeof each === 'string'))
/** A member that may name release types, or one that holds such a member: an object, or nothing. */
const holder = (value: unknown) => value === undefined || (isObject(value) && namesList(value.releaseTypes))

/** Whether some part that may name a release type is written as something it cannot be read from. */
export function typeUsesUnread(document: unknown): boolean {
    const list = (from: unknown, name: string, read: (item: Item) => boolean) => {
        const value = member(from, name)

        return value === undefined || (isItemList(value) && value.every(read))
    }

    return !(
        list(document, 'actions', (action) => {
            return holder(action.availability) && list(action, 'inputs', (input) => holder(input.filter))
        }) &&
        list(document, 'rules', (rule) => holder(rule.appliesTo)) &&
        list(document, 'cards', (card) => namesList(card.releaseTypes))
    )
}

/** New or changed beside what is published; null where it is as published or nothing is. */
export function typeChange(type: Item, published: unknown): 'new' | 'changed' | null {
    if (published === undefined) return null

    const was = typeItems(published).find((each) => each.id === type.id)
    if (!was) return 'new'

    return canonicalJson(was) === canonicalJson(type) ? null : 'changed'
}

/** The longest name the configuration takes. */
export const NAME_LENGTH = 60

/** The list with a copy of one type behind it, under an id and a name of its own. */
export function duplicatedType(types: readonly Item[], at: number, others: readonly Item[]) {
    const type = types[at]
    if (!type) return null

    // Through JSON, so that nothing in the copy has the key of what it was copied from.
    const copy = JSON.parse(JSON.stringify(type)) as Item
    const taken = new Set([...types, ...others].map((each) => each.id))
    copy.id = freeId(typeof type.id === 'string' && type.id ? type.id : 'release-type', '-copy', taken)
    copy.name = `${cut(typeName(type, 'Release type'), NAME_LENGTH - ' copy'.length)} copy`

    return [...types.slice(0, at + 1), copy, ...types.slice(at + 1)]
}
