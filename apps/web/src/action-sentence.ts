// SPDX-License-Identifier: Apache-2.0
// An action said as one sentence (04 §10.1): whom it is for, what it presses, where, what is asked and what
// runs, each piece knowing the section of the builder that holds it and whether it is live yet.

import { canonicalJson, type ProjectRole } from '@grantgate/config-model'
import {
    type AlsoKey,
    actionsOf,
    type Executor,
    type GuardAsk,
    type Place,
    releaseTypesOf,
    strings,
    summaryOf
} from './action-facts.ts'
import { member } from './draft-document.ts'
import { GUARD_DEFAULTS } from './guard-facts.ts'

export type SectionName =
    | 'basics'
    | 'availability'
    | 'inputs'
    | 'executor'
    | 'mapping'
    | 'guards'
    | 'lock'
    | 'rules'
    | 'result'
    | 'notify'

type Action = Record<string, unknown>

export const ROLES: Record<ProjectRole, string> = {
    project_admin: 'Project admin',
    builder: 'Builder',
    deployer: 'Deployer',
    approver: 'Approver',
    viewer: 'Viewer'
}
const names = (principals: unknown, list: string) => strings(member(principals, list)).length > 0
/** A list with nobody on it is as one left out (12 §13.3): the default's roles may run. */
const unnamed = (run: unknown) => !['roles', 'users', 'groups'].some((list) => names(run, list))
/** Groups do not count yet, so one that names nothing else lets nobody run. */
const stuck = (run: unknown) => names(run, 'groups') && !names(run, 'roles') && !names(run, 'users')

/** The whole sentence has two shapes: who presses it, or that nobody can press it yet. */
export type SentenceKey = 'main' | 'mainNoRole' | 'stuck'
export const sentenceKeyOf = ({ nobody, roles }: { nobody: boolean; roles: boolean }): SentenceKey =>
    nobody ? 'stuck' : roles ? 'main' : 'mainNoRole'

/** Who a run is for: its roles, and how many people are named beside them. */
export interface Who {
    roles: readonly string[]
    named: number
    changed: boolean
}

/** An action as a sentence, as data: the drawing side puts the words to it. */
export interface SentenceFacts {
    key: SentenceKey
    who: Who
    label: string
    labelChanged: boolean
    release: { kinds: readonly string[]; changed: boolean }
    places: ReadonlyArray<Place & { changed: boolean }>
    missing: ReadonlyArray<{ id: string; changed: boolean }>
    asks: ReadonlyArray<GuardAsk & { changed: boolean }>
    runs: { name?: string; value?: string; changed: boolean }
    inputs: number
    inputsChanged: boolean
    also: readonly AlsoKey[]
}

/** What a word of the sentence marks as not live yet. */
export const sentenceHasChanged = (facts: SentenceFacts) =>
    facts.who.changed ||
    facts.labelChanged ||
    (facts.release.changed && facts.release.kinds.length > 0) ||
    facts.places.some((place) => place.changed) ||
    facts.missing.some((place) => place.changed) ||
    facts.asks.some((ask) => ask.changed) ||
    facts.runs.changed ||
    (facts.inputsChanged && facts.inputs > 0)

/** The key of an ask, as it stands in the places it is asked in, to see whether it is live. */
const askKey = (ask: GuardAsk, places: readonly Place[]) =>
    canonicalJson([ask.confirm, ask.passkey, ask.approvals, ask.on ?? places.map((place) => place.name)])

export function sentenceOf(
    action: Action,
    document: unknown,
    published: unknown,
    executors: ReadonlyMap<string, Executor>
): SentenceFacts {
    const was =
        published === undefined ? undefined : actionsOf(published).find((each) => each.id === action.id)
    /** Whether what `read` finds is not what is live. Before the first publish, nothing is marked. */
    const differs = (read: (from: Action) => unknown) =>
        published !== undefined &&
        (!was || canonicalJson(read(action) ?? null) !== canonicalJson(read(was) ?? null))

    const { places, missing, runs, beforeAsks, alsoKeys } = summaryOf(action, document, executors)
    const runners = (from: Action) => {
        const run = member(from.guards, 'run')
        return unnamed(run) ? GUARD_DEFAULTS.run : run
    }
    const run = runners(action)
    const roles = strings(member(run, 'roles')).map(
        // Of the table's own: a draft may hold any word.
        (role) => (member(ROLES, role) as string | undefined) ?? role
    )

    const types = releaseTypesOf(document)
    const chosen = strings(member(action.availability, 'releaseTypes')).map(
        (id) => types.find((type) => type.id === id)?.name ?? id
    )

    const lived = strings(member(was?.availability, 'environments'))
    const unlived = (id: string) => published !== undefined && !lived.includes(id)

    // What was asked before, each with the places it was asked in.
    const then = was && summaryOf(was, published, executors)
    const lively = then?.beforeAsks.map((ask) => askKey(ask, then.places)) ?? []

    return {
        key: sentenceKeyOf({ nobody: stuck(run), roles: roles.length > 0 }),
        who: { roles, named: strings(member(run, 'users')).length, changed: differs(runners) },
        label: String(action.label || action.id || ''),
        labelChanged: differs((from) => from.label),
        release: { kinds: chosen, changed: differs((from) => member(from.availability, 'releaseTypes')) },
        places: places.map((place) => ({ ...place, changed: unlived(place.id) })),
        missing: missing.map((id) => ({ id, changed: unlived(id) })),
        asks: beforeAsks.map((ask) => ({
            ...ask,
            changed: published !== undefined && !lively.includes(askKey(ask, places))
        })),
        runs: {
            name: runs.name,
            ...(runs.value !== undefined && { value: runs.value }),
            changed: differs((from) => from.executor)
        },
        inputs: Array.isArray(action.inputs) ? action.inputs.length : 0,
        inputsChanged: differs((from) => from.inputs),
        also: alsoKeys
    }
}
