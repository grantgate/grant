// SPDX-License-Identifier: Apache-2.0
// The sections of an action's page (04 §10.1): their order, what each holds in one line, and which of them a
// problem belongs to.

import {
    EXECUTOR_CAPABILITIES,
    type LockScope,
    projectConfigSchema,
    type ResultMode
} from '@grantgate/config-model'
import {
    afterSaid,
    capital,
    type Executor,
    listed,
    releaseTypesOf,
    rulesOfAction,
    strings,
    summaryOf
} from './action-facts.ts'
import type { SectionName } from './action-sentence.ts'
import { isItemList, isObject, member } from './draft-document.ts'
import type { Located } from './draft-issues.ts'
import { isEntry } from './notify-entries.ts'

type Action = Record<string, unknown>

export const SECTIONS: ReadonlyArray<{ name: SectionName; title: string }> = [
    { name: 'basics', title: 'Basics' },
    { name: 'availability', title: 'Availability' },
    { name: 'inputs', title: 'Inputs' },
    { name: 'executor', title: 'Executor' },
    { name: 'mapping', title: 'Mapping' },
    { name: 'guards', title: 'Guards' },
    { name: 'lock', title: 'Lock' },
    { name: 'rules', title: 'Rules' },
    { name: 'result', title: 'Result' },
    { name: 'notify', title: 'Notify' }
]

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

const STYLES: Record<string, string> = { primary: 'a main button', danger: 'a danger button' }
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

const many = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`
/** The words for `key`, a text of the draft: of what the table itself holds, not what every object has. */
const worded = (table: Record<string, string>, key: unknown) =>
    // A list of one word would else be read as the word.
    typeof key === 'string' ? (member(table, key) as string | undefined) : undefined
const items = (value: unknown) => (Array.isArray(value) ? value : [])

/** The channels the action adds to the project's routing, and those it names that the project has not. */
function notifyLine(document: unknown, notify: unknown) {
    if (notify !== undefined && !Array.isArray(notify)) return 'Not written as it can be shown'
    const entries: readonly unknown[] = notify ?? []
    if (!entries.every(isEntry)) return 'Partly not written as it can be shown'
    const named = [...new Set(entries.flatMap((entry) => entry.channels))]
    const list = member(document, 'channels')
    // No channels written is none; channels written as something else are not known to be missing.
    const known = list === undefined ? [] : isItemList(list) ? list : undefined
    const missing = known ? named.filter((id) => !known.some((channel) => channel.id === id)) : []
    const there = named.length - missing.length
    const parts = [
        ...(there ? [`Also to ${many(there, 'channel')}`] : []),
        ...missing.map((id) => `missing: ${id}`)
    ]

    return parts.join(', ') || 'As the project routes it'
}

/** How many rules name the action, and how many cannot be read for whether they do. */
function rulesLine(document: unknown, id: string) {
    const list = member(document, 'rules')
    // Written as something else, on the JSON page: none of them is known to leave the action alone.
    if (list !== undefined && !isItemList(list)) return 'The rules cannot be read'

    const { naming, unread } = rulesOfAction(document, id)
    const names = naming.length
        ? `${many(naming.length, 'rule')} ${naming.length === 1 ? 'names' : 'name'} it`
        : ''

    if (!unread) return names || 'No rule names it'

    return names ? `${names}, ${unread} cannot be read` : `${many(unread, 'rule')} cannot be read`
}

export function sectionLines(
    action: Action,
    document: unknown,
    executors: ReadonlyMap<string, Executor>
): Record<SectionName, string> {
    const { places, missing, runs, before, also } = summaryOf(action, document, executors)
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
    const locked = worded(LOCKS, scope) ?? asWritten(scope)
    // A lock of a whole environment, or none, takes no group's.
    const group = scope === 'environment' || scope === 'none' ? undefined : member(lock, 'group')
    const mode = member(result, 'mode')
    const timeout = member(result, 'timeout')
    const inputs = items(action.inputs).length

    const others = also.join(' or ')
    const asked = before.length
        ? capital(afterSaid(before))
        : others
          ? 'Nothing by itself'
          : 'Nothing is asked'
    // Where no place chosen is there, what it would ask is not known.
    const guards =
        !places.length && missing.length
            ? 'Not known until its environments exist'
            : `${asked}${others && `; ${others} may ask for more`}`
    // Said nothing of, it is the first way its kind can be followed, where the kind is known here.
    const how =
        mode !== undefined
            ? mode
            : (member(EXECUTOR_CAPABILITIES, String(member(action.executor, 'kind'))) as Capability)?.modes[0]
    const followed =
        how === undefined ? 'As the executor reports it' : (worded(RESULTS, how) ?? asWritten(how))

    return {
        basics: `${action.id ?? 'No id'}, ${worded(STYLES, action.style) ?? 'a button'}`,
        availability: [
            types.length ? listed(types) : 'No kind of release',
            where.length ? `on ${listed(where)}` : 'without an environment',
            ...(member(availability, 'visibleWhen') ? ['with a condition'] : [])
        ].join(', '),
        inputs: inputs ? many(inputs, 'input') : 'None: one press',
        executor:
            member(action.executor, 'kind') === undefined
                ? 'Nothing yet'
                : [runs.name, ...(runs.value === undefined ? [] : [runs.value])].join(', '),
        mapping: mapped ? `${many(mapped, 'value')} mapped` : 'No values mapped',
        guards,
        lock:
            lock !== undefined && !isObject(lock)
                ? 'Not written as it can be shown'
                : typeof group === 'string' && group
                  ? `${group}, ${locked}`
                  : capital(locked),
        rules: rulesLine(document, String(action.id)),
        // What is not followed has no time it is followed for.
        result:
            result !== undefined && !isObject(result)
                ? 'Not written as it can be shown'
                : how === 'fire_and_forget'
                  ? String(followed)
                  : `${followed}, up to ${timeout === undefined ? RESULT_DEFAULTS.timeout : inBox(timeout)}`,
        notify: notifyLine(document, action.notify)
    }
}
