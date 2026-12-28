// SPDX-License-Identifier: Apache-2.0
// The sections of an action's page (04 §10.1): their order, what each holds in one line, and which of them a
// problem belongs to. A line is a key and the data the words put to it: the drawing side says them.

import {
    EXECUTOR_CAPABILITIES,
    type LockScope,
    projectConfigSchema,
    type ResultMode
} from '@grantgate/config-model'
import { type Executor, releaseTypesOf, rulesOfAction, strings, summaryOf } from './action-facts.ts'
import type { SectionName } from './action-sentence.ts'
import { isItemList, isObject, member } from './draft-document.ts'
import type { Located } from './draft-issues.ts'
import { isEntry } from './notify-entries.ts'

type Action = Record<string, unknown>

/** The key of the heading of each section, and where it stands in the page. */
export const SECTION_TITLES = {
    basics: 'basics',
    availability: 'availability',
    inputs: 'inputs',
    executor: 'executor',
    mapping: 'mapping',
    guards: 'guards',
    lock: 'lock',
    rules: 'rules',
    result: 'result',
    notify: 'notify'
} as const

export const SECTIONS: ReadonlyArray<{ name: SectionName; titleKey: string }> = (
    Object.keys(SECTION_TITLES) as SectionName[]
).map((name) => ({ name, titleKey: `action.section.${SECTION_TITLES[name]}` }))

const isSection = (value: unknown): value is SectionName => SECTIONS.some((each) => each.name === value)

/** `?section=` opens that one; `?at=` is the key of the item pressed, where two have one id. */
export const readActionSearch = (
    search: Record<string, unknown>
): { section?: SectionName; at?: string } => ({
    ...(isSection(search.section) && { section: search.section }),
    ...(typeof search.at === 'string' && { at: search.at })
})

/** Of the fields of an action, those with a section not named after them; any other is under Basics. */
const HELD: Record<string, SectionName> = { rerun: 'lock' }

export function sectionOf({ at }: Pick<Located, 'at'>): SectionName {
    const field = String(at[2])

    return (member(HELD, field) as SectionName | undefined) ?? (isSection(field) ? field : 'basics')
}

type Capability = (typeof EXECUTOR_CAPABILITIES)[keyof typeof EXECUTOR_CAPABILITIES] | undefined

export const LOCKS: Record<LockScope, string> = {
    release: 'one at a time per release',
    release_environment: 'one at a time per release and environment',
    environment: 'one at a time per environment',
    none: 'no lock'
}
/** What a result is where nothing of it is written. */
export const RESULT_DEFAULTS = projectConfigSchema.shape.actions
    .unwrap()
    .element.shape.result.parse(undefined)

export const RESULTS: Record<ResultMode, string> = {
    provider_status: 'From the provider',
    callback: 'Reported back by a callback',
    manual: 'Said by a person',
    fire_and_forget: 'Not followed'
}

/** What the draft holds, as a box shows it: what is no text as it is written. */
export const asWritten = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value))
/**
 * What a box holds of a setting that is left out where its box is emptied: an empty text in its quotes, as an
 * empty box would read as none written, and could not be emptied.
 */
export const inBox = (value: unknown) =>
    typeof value === 'string' && value !== '' ? value : (JSON.stringify(value) ?? '')

const items = (value: unknown) => (Array.isArray(value) ? value : [])
const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined)

/** The key of one line, and the data the words put to it. */
export interface SectionLine {
    key: SectionLineKey
    values?: Record<string, unknown>
}

export type SectionLineKey =
    | 'basicsHasId'
    | 'basicsNoId'
    | 'availabilityAll'
    | 'availabilityKinds'
    | 'availabilityPlaces'
    | 'availabilityNone'
    | 'inputsSome'
    | 'inputsNone'
    | 'executor'
    | 'executorNone'
    | 'mappingSome'
    | 'mappingNone'
    | 'guardsUnknown'
    | 'guardsNothing'
    | 'guardsNothingMore'
    | 'guardsAsks'
    | 'guardsAsksMore'
    | 'lockUnreadable'
    | 'lockGroup'
    | 'lock'
    | 'rulesUnreadable'
    | 'rulesNone'
    | 'rulesNames'
    | 'rulesUnread'
    | 'rulesBoth'
    | 'resultUnreadable'
    | 'resultUnfollowed'
    | 'result'
    | 'notifyUnreadable'
    | 'notifyPartly'
    | 'notifyRoutes'
    | 'notifyAlso'
    | 'notifyMissing'
    | 'notifyBoth'

/** Which shape a line takes, by what it has to say. */
export const lineKeyOf = {
    basics: (hasId: boolean): SectionLineKey => (hasId ? 'basicsHasId' : 'basicsNoId'),
    availability: (kinds: boolean, places: boolean): SectionLineKey =>
        kinds
            ? places
                ? 'availabilityAll'
                : 'availabilityKinds'
            : places
              ? 'availabilityPlaces'
              : 'availabilityNone',
    inputs: (count: number): SectionLineKey => (count ? 'inputsSome' : 'inputsNone'),
    executor: (kind: boolean): SectionLineKey => (kind ? 'executor' : 'executorNone'),
    mapping: (count: number): SectionLineKey => (count ? 'mappingSome' : 'mappingNone'),
    guards: (unknown: boolean, asks: boolean, others: boolean): SectionLineKey =>
        unknown
            ? 'guardsUnknown'
            : asks
              ? others
                  ? 'guardsAsksMore'
                  : 'guardsAsks'
              : others
                ? 'guardsNothingMore'
                : 'guardsNothing',
    lock: (readable: boolean, group: boolean): SectionLineKey =>
        !readable ? 'lockUnreadable' : group ? 'lockGroup' : 'lock',
    rules: (readable: boolean, naming: number, unread: number): SectionLineKey =>
        !readable
            ? 'rulesUnreadable'
            : unread
              ? naming
                  ? 'rulesBoth'
                  : 'rulesUnread'
              : naming
                ? 'rulesNames'
                : 'rulesNone',
    result: (readable: boolean, unfollowed: boolean): SectionLineKey =>
        !readable ? 'resultUnreadable' : unfollowed ? 'resultUnfollowed' : 'result',
    notify: (readable: 'yes' | 'partly' | 'no', there: number, missing: number): SectionLineKey =>
        readable === 'no'
            ? 'notifyUnreadable'
            : readable === 'partly'
              ? 'notifyPartly'
              : !there && !missing
                ? 'notifyRoutes'
                : there
                  ? missing
                      ? 'notifyBoth'
                      : 'notifyAlso'
                  : 'notifyMissing'
} as const

/** The channels the action adds to the project's routing, and those it names that the project has not. */
function notifyLine(document: unknown, notify: unknown) {
    if (notify !== undefined && !Array.isArray(notify)) {
        return { readable: 'no' as const, there: 0, missing: [] as string[] }
    }
    const entries: readonly unknown[] = notify ?? []
    if (!entries.every(isEntry)) {
        return { readable: 'partly' as const, there: 0, missing: [] as string[] }
    }
    const named = [...new Set(entries.flatMap((entry) => entry.channels))]
    const list = member(document, 'channels')
    // No channels written is none; channels written as something else are not known to be missing.
    const known = list === undefined ? [] : isItemList(list) ? list : undefined
    const missing = known ? named.filter((id) => !known.some((channel) => channel.id === id)) : []
    const there = named.length - missing.length

    return { readable: 'yes' as const, there, missing }
}

export function sectionLines(
    action: Action,
    document: unknown,
    executors: ReadonlyMap<string, Executor>
): Record<SectionName, SectionLine> {
    const { places, missing, runs, beforeAsks, alsoKeys } = summaryOf(action, document, executors)
    const { availability, lock, result, mapping } = action

    const releaseTypes = releaseTypesOf(document)
    const types = strings(member(availability, 'releaseTypes')).map(
        (id) => releaseTypes.find((type) => type.id === id)?.name ?? id
    )
    const where = [...places.map((place) => place.name), ...missing.map((id) => `missing: ${id}`)]

    // What the configuration maps; a kind may send more of its own, such as grant_context.
    const mapped = isObject(mapping) ? Object.keys(mapping).length : 0
    // A null that is written is no default: it is said as it is written.
    const written = member(lock, 'scope')
    const scope = written === undefined ? 'release_environment' : written
    // A lock of a whole environment, or none, takes no group's.
    const group = scope === 'environment' || scope === 'none' ? undefined : member(lock, 'group')
    const mode = member(result, 'mode')
    const timeout = member(result, 'timeout')
    const inputs = items(action.inputs).length

    // Said nothing of, it is the first way its kind can be followed, where the kind is known here.
    const how =
        mode !== undefined
            ? mode
            : (member(EXECUTOR_CAPABILITIES, String(member(action.executor, 'kind'))) as Capability)?.modes[0]

    const unknownGuards = !places.length && missing.length > 0
    const lockReadable = !(lock !== undefined && !isObject(lock))
    const groupWritten = typeof group === 'string' && group !== ''
    const rulesList = member(document, 'rules')
    const rulesReadable = !(rulesList !== undefined && !isItemList(rulesList))
    const { naming, unread } = rulesReadable
        ? rulesOfAction(document, String(action.id))
        : { naming: [], unread: 0 }
    const resultReadable = !(result !== undefined && !isObject(result))
    const notify = notifyLine(document, action.notify)

    return {
        basics: {
            key: lineKeyOf.basics(text(action.id) !== undefined),
            values: { id: action.id, style: String(action.style ?? 'default') }
        },
        availability: {
            key: lineKeyOf.availability(types.length > 0, where.length > 0),
            values: {
                types,
                where,
                condition: member(availability, 'visibleWhen') !== undefined
            }
        },
        inputs: { key: lineKeyOf.inputs(inputs), values: { count: inputs } },
        executor: {
            key: lineKeyOf.executor(member(action.executor, 'kind') !== undefined),
            values: { name: runs.name, value: runs.value }
        },
        mapping: { key: lineKeyOf.mapping(mapped), values: { count: mapped } },
        guards: {
            key: lineKeyOf.guards(unknownGuards, beforeAsks.length > 0, alsoKeys.length > 0),
            values: { asks: beforeAsks, others: alsoKeys, unknown: unknownGuards }
        },
        lock: {
            key: lineKeyOf.lock(lockReadable, groupWritten),
            values: { group, scope }
        },
        rules: {
            key: lineKeyOf.rules(rulesReadable, naming.length, unread),
            values: { naming: naming.length, unread }
        },
        result: {
            key: lineKeyOf.result(resultReadable, how === 'fire_and_forget'),
            values: { mode: how, timeout: inBox(timeout === undefined ? RESULT_DEFAULTS.timeout : timeout) }
        },
        notify: {
            key: lineKeyOf.notify(notify.readable, notify.there, notify.missing.length),
            values: { there: notify.there, missing: notify.missing }
        }
    }
}
