// SPDX-License-Identifier: Apache-2.0
// Making an action from a few answers (04 §9.2): what it may run, what of that has to be asked, and the
// action written with as little as that, so that every safe default stays a default.

import { RESERVED_SLUGS } from '@grantgate/config-model'
import { freeId } from './action-facts.ts'
import type { ExecutorKindView, ExecutorSettingView } from './api.ts'
import { isObject, member } from './draft-document.ts'
import { slugify } from './setup-token.ts'

export type Setting = ExecutorSettingView

/** One thing to run: an executor, through a connection where it needs one. */
export interface Choice {
    key: string
    label: string
    connection?: string
    kind: string
    settings: readonly Setting[]
}

export function choicesOf(
    connections: ReadonlyArray<{ id: string; kind: string; name: string }>,
    kinds: ReadonlyArray<{ kind: string; executors?: readonly ExecutorKindView[] }>,
    local: readonly ExecutorKindView[]
): Choice[] {
    const through = connections.flatMap((connection) =>
        (kinds.find((each) => each.kind === connection.kind)?.executors ?? []).map((executor) => ({
            key: `${connection.id} ${executor.kind}`,
            label: `${executor.name} · ${connection.name}`,
            connection: connection.id,
            kind: executor.kind,
            settings: executor.settings ?? []
        }))
    )
    const own = local.map((executor) => ({
        key: executor.kind,
        label: executor.name,
        kind: executor.kind,
        settings: executor.settings ?? []
    }))

    return [...through, ...own]
}

/** Whether a source of the project gives what the setting would, so that it may be left out. */
function given(setting: Setting, document: unknown) {
    const from = setting.fromSource
    const sources = member(document, 'sources')
    if (!from || !Array.isArray(sources)) return false

    return sources.some((source) => member(source, 'kind') === from.kind && !!member(source, from.field))
}

/** The settings a run cannot do without and nothing else gives, as the answers so far stand. */
export function asked(settings: readonly Setting[], answers: Record<string, unknown>, document: unknown) {
    const answer = (key: string) => answers[key] ?? settings.find((each) => each.key === key)?.default

    return settings.filter(
        (setting) =>
            setting.required &&
            !given(setting, document) &&
            (!setting.when || setting.when.is.includes(String(answer(setting.when.key))))
    )
}

/** What a setting's field holds before anything is typed: what leaving it out means. */
export function initial(setting: Setting): string | boolean {
    if (setting.type === 'boolean') return setting.default === true
    if (setting.default === undefined) return ''

    return typeof setting.default === 'string' ? setting.default : JSON.stringify(setting.default)
}

const json = (typed: string): unknown => {
    try {
        return JSON.parse(typed)
    } catch {
        return undefined
    }
}

/** What is wrong with what a setting's field holds. */
export type SettingWord =
    | 'newAction.fill'
    | 'newAction.wholeNumber'
    | 'newAction.jsonList'
    | 'newAction.jsonObject'

/** What a setting's field holds, as the value the config takes, or what is wrong with it. */
export function readSetting(
    setting: Setting,
    typed: string | boolean
): { value?: unknown; error?: SettingWord } {
    if (setting.type === 'boolean') return { value: typed === true }

    const text = String(typed).trim()
    if (!text) return { error: 'newAction.fill' }
    if (setting.type === 'number') {
        const value = Number(text)
        return Number.isSafeInteger(value) ? { value } : { error: 'newAction.wholeNumber' }
    }
    if (setting.type === 'text' || setting.type === 'choice') return { value: text }

    const value = json(text)
    if (setting.type === 'list') {
        return Array.isArray(value) ? { value } : { error: 'newAction.jsonList' }
    }

    return isObject(value) ? { value } : { error: 'newAction.jsonObject' }
}

const ID_LENGTH = 40

/** An id made from what the button, or another item of a list, says: its own, and one the configuration takes. */
export function idFor(label: string, others: ReadonlyArray<{ id?: unknown }>, kind = 'action') {
    const name = slugify(label)
    const base = (name && !/^[a-z]/.test(name) ? `${kind}-${name}` : name || kind)
        .slice(0, ID_LENGTH)
        .replace(/-+$/, '')
    const taken = new Set<unknown>([...RESERVED_SLUGS, ...others.map((each) => each.id)])

    return freeId(base, '', taken)
}

/** What puts a new action last, where the others say their places; else its place in the list does. */
function lastPlace(actions: ReadonlyArray<{ order?: unknown }>) {
    if (!actions.some((each) => typeof each.order === 'number')) return undefined
    const places = actions.map((each, at) => (typeof each.order === 'number' ? each.order : at))

    // 999: the most the configuration takes.
    return Math.min(Math.max(...places) + 1, 999)
}

export function newAction(
    answers: {
        label: string
        releaseTypes: string[]
        environments: string[]
        choice: Choice
        config: Record<string, unknown>
    },
    actions: ReadonlyArray<{ id?: unknown; order?: unknown }>,
    /** Others whose ids are not to be taken either, such as the published ones. */
    others: ReadonlyArray<{ id?: unknown }> = []
) {
    const label = answers.label.trim()
    const { connection, kind } = answers.choice
    const order = lastPlace(actions)

    return {
        id: idFor(label, [...actions, ...others]),
        label,
        ...(order !== undefined && { order }),
        availability: { releaseTypes: answers.releaseTypes, environments: answers.environments },
        executor: { ...(connection && { connection }), kind, config: answers.config },
        // A lock by environment needs one.
        ...(answers.environments.length === 0 && { lock: { scope: 'release' as const } })
    }
}
