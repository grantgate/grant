// SPDX-License-Identifier: Apache-2.0
// The release fields a project declares, as condition rows can ask about them.

import type { DeclaredFields, DeclaredKind } from '@grantgate/expression/rows'
import { isItemList, member } from './draft-document.ts'

export interface ReleaseField {
    field: `release.fields.${string}`
    key: string
    label: string
    kind: DeclaredKind
    options: string[]
}

const KINDS: Record<string, DeclaredKind> = {
    text: 'text',
    url: 'text',
    image_ref: 'text',
    number: 'number',
    enum: 'choice',
    datetime: 'text'
}
const KEY = /^[a-z][a-z0-9_]{0,39}$/
const CEL_WORD = new Set(['in', 'true', 'false', 'null'])

const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : []

/** Every release field the project declares, once by key, with labels shared by two keys told apart. */
export function releaseFieldsOf(document: unknown): ReleaseField[] {
    const types = member(document, 'releaseTypes')
    const list = isItemList(types) ? types : []
    const found = new Map<
        string,
        { key: string; label: string; kind: DeclaredKind | null; options: string[] }
    >()

    for (const type of list) {
        const fields = member(type, 'fields')

        for (const field of isItemList(fields) ? fields : []) {
            const key = typeof field.key === 'string' ? field.key : undefined
            const typeKind =
                typeof field.type === 'string' && Object.hasOwn(KINDS, field.type)
                    ? KINDS[field.type]
                    : undefined
            if (!key || !KEY.test(key) || CEL_WORD.has(key)) continue
            const current = found.get(key)
            const label = typeof field.label === 'string' && field.label ? field.label : key
            const options = strings(field.options)
            // JSON on one kind of release and text on another is neither: what a row asks could fail on it.
            const kind = (!current || current.kind === typeKind ? typeKind : null) ?? null

            found.set(key, {
                key,
                label: current?.label ?? label,
                kind,
                options: [...new Set([...(current?.options ?? []), ...options])]
            })
        }
    }

    const kept = [...found.values()].filter(
        (each): each is typeof each & { kind: DeclaredKind } => each.kind !== null
    )
    const shared = new Map<string, number>()
    for (const { label } of kept) shared.set(label, (shared.get(label) ?? 0) + 1)
    const names = new Map(
        kept.map(({ key, label }) => [key, (shared.get(label) ?? 0) > 1 ? `${label} (${key})` : label])
    )
    // A suffixed label can itself collide with another field's raw or suffixed label: go until none is shared.
    for (;;) {
        const counts = new Map<string, number>()
        for (const name of names.values()) counts.set(name, (counts.get(name) ?? 0) + 1)
        const sharedNames = [...names].filter(([, name]) => (counts.get(name) ?? 0) > 1)
        if (!sharedNames.length) break
        for (const [key, name] of sharedNames) names.set(key, `${name} (${key})`)
    }

    return kept.map(({ key, kind, options }) => ({
        field: `release.fields.${key}` as const,
        key,
        label: names.get(key) ?? key,
        kind,
        options
    }))
}

/** What the rows need to read, write and test a release field. */
export const declaredFieldsOf = (document: unknown): DeclaredFields =>
    Object.fromEntries(releaseFieldsOf(document).map(({ field, kind }) => [field, kind]))

/** What a release field is called, by its full row name; its key where the project no longer declares it. */
export function releaseFieldLabel(fields: readonly ReleaseField[], field: string) {
    return fields.find((each) => each.field === field)?.label ?? field.replace(/^release\.fields\./, '')
}
