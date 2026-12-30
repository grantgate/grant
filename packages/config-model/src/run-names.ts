// SPDX-License-Identifier: Apache-2.0
// Every name a run's templates can read: what `activationOf` in the server renders `executor.config`,
// `mapping` and a checklist's words with. Publishing judges the names of a template by this list, so a test
// renders each namespace and fails when the two differ.

import type { Action, ProjectConfig } from './schema.ts'

/**
 * What a name holds when a run renders it. `value` is a value, or null, which renders as empty. An
 * `unrecorded` fact is one Grant does not record yet: a run has no such name. One `after_sending` is null in
 * what is sent. The names under `fields`, `vars`, `deployments` and `inputs` are the project's own
 * (`deployments` by its environments), and `open` takes any.
 */
export type RunName =
    | 'value'
    | 'unrecorded'
    | 'after_sending'
    | 'fields'
    | 'vars'
    | 'deployments'
    | 'inputs'
    | 'open'
    | { keys: Readonly<Record<string, RunName>> }
    | { list: RunName }

const all = (names: string, name: RunName) => Object.fromEntries(names.split(' ').map((each) => [each, name]))
/** A map of these names, each a value unless `more` says otherwise. */
const of = (names: string, more: Record<string, RunName> = {}) => ({
    keys: { ...all(names, 'value'), ...more }
})

const person = of('email name')

/** What stands under `release.deployments` of a project with these environments. */
export const deploymentNames = (environmentIds: Iterable<string>) => ({
    keys: Object.fromEntries([...environmentIds].map((id) => [id, of('status runNumber finishedAt')]))
})

/** By namespace: those a `mapping` may read. */
export const RUN_NAMES = {
    release: of('id tag type typeName status revision source url buildUrl createdAt changesTruncated', {
        version: of('raw scheme major minor patch prerelease build'),
        commit: of('sha shortSha branch', all('message', 'unrecorded')),
        fields: 'fields',
        authors: { list: of('name login commits') },
        changes: { list: of('sha shortSha message author pr', { issues: { list: 'value' } }) },
        ...all('changedPaths pullRequests', 'unrecorded'),
        deployments: 'deployments',
        succeededEnvironments: { list: 'value' }
    }),
    project: of('id slug name timezone', { vars: 'vars' }),
    environment: of('id name order protected frozen freezeReason locked lockReason withinBusinessHours'),
    action: of('id label style executorKind'),
    inputs: 'inputs',
    // No identity provider groups are kept yet, so the list is always empty.
    actor: of('id email name orgRole source', { roles: { list: 'value' }, groups: { list: 'unrecorded' } }),
    run: of('id number url status attempt reason', {
        requestedBy: person,
        approvedBy: { list: person },
        ...all('startedAt finishedAt durationSeconds externalUrl', 'after_sending')
    }),
    now: 'value'
} satisfies Record<string, RunName>

const { inputs: _, ...sent } = RUN_NAMES

/**
 * What a result text can read (08 §6.2): what the card of an ended run holds, which is not all of what is sent
 * with it. The run's times and its link at the provider are there by then; its attempt, the actor's roles and
 * why an environment is locked are not; and a card shows no input. Core holds this to what a card reads.
 */
export const RESULT_NAMES = {
    ...sent,
    environment: { keys: { ...RUN_NAMES.environment.keys, lockReason: 'unrecorded' } },
    actor: { keys: { ...RUN_NAMES.actor.keys, orgRole: 'unrecorded', roles: { list: 'unrecorded' } } },
    run: {
        keys: {
            ...RUN_NAMES.run.keys,
            attempt: 'unrecorded',
            ...all('startedAt finishedAt durationSeconds externalUrl', 'value')
        }
    }
} satisfies Record<string, RunName>

/** What a template finds in an input of each type: null for a secret, which no run keeps. */
export const RUN_INPUT_NAMES: Record<Action['inputs'][number]['type'], RunName | null> = {
    text: 'value',
    textarea: 'value',
    number: 'value',
    boolean: 'value',
    select: 'value',
    datetime: 'value',
    multiselect: { list: 'value' },
    // These three are not among RUNNABLE_INPUT_TYPES yet: as they are to be.
    release: of('id tag', all('version commit fields', 'open')),
    environment: of('id name'),
    user: of('id email name'),
    secret: null
}

const unrecordedUnder = (keys: Readonly<Record<string, RunName>>, prefix: string): string[] =>
    Object.entries(keys).flatMap(([key, name]) => {
        if (name === 'unrecorded') return [`${prefix}${key}`]

        return typeof name === 'object' && 'keys' in name
            ? unrecordedUnder(name.keys, `${prefix}${key}.`)
            : []
    })

/** The release facts a run does not have, as a condition names them: `changedPaths`, `commit.message`. */
export const UNRECORDED_RELEASE_FACTS: ReadonlySet<string> = new Set(
    unrecordedUnder(RUN_NAMES.release.keys, '')
)

/**
 * What a condition finds under a name above, and under the release facts Grant does not record yet: the
 * type of its value, which is null besides where it may be unset. A name with no type here holds what the
 * project chooses (a JSON field), so nothing is said of it.
 */
export type ValueType =
    | 'string'
    | 'number'
    | 'bool'
    | 'timestamp'
    | { list: ValueType }
    /** A map; `keys` types what stands under those of its keys that are known, and `*` under any other. */
    | { keys: Readonly<Record<string, ValueType>> }

const typed = (names: string, type: ValueType) =>
    Object.fromEntries(names.split(' ').map((name) => [name, type]))
const map = (keys: Readonly<Record<string, ValueType>> = {}) => ({ keys })

const releaseType = map({
    ...typed('id tag type typeName status source url buildUrl', 'string'),
    revision: 'number',
    createdAt: 'timestamp',
    version: map({
        ...typed('raw scheme prerelease build', 'string'),
        ...typed('major minor patch', 'number')
    }),
    commit: map(typed('sha shortSha branch message', 'string')),
    // By release type: see `FIELD_VALUE_TYPES`.
    fields: map(),
    pullRequests: { list: map() },
    changes: {
        list: map({
            ...typed('sha shortSha message author', 'string'),
            pr: 'number',
            issues: { list: 'string' }
        })
    },
    authors: { list: map({ ...typed('name login', 'string'), commits: 'number' }) },
    changesTruncated: 'bool',
    ...typed('changedPaths succeededEnvironments', { list: 'string' }),
    deployments: map({ '*': map({ status: 'string', runNumber: 'number', finishedAt: 'timestamp' }) })
})

/** By namespace of a condition; `inputs` is by the action's own inputs (`RUN_INPUT_TYPES`). */
export const NAMESPACE_TYPES: Readonly<Record<string, ValueType>> = {
    release: releaseType,
    project: map({ ...typed('id slug name timezone', 'string'), vars: map({ '*': 'string' }) }),
    environment: map({
        ...typed('id name freezeReason lockReason', 'string'),
        order: 'number',
        ...typed('protected frozen locked withinBusinessHours', 'bool')
    }),
    action: map(typed('id label style executorKind', 'string')),
    actor: map({
        ...typed('id email name orgRole source', 'string'),
        ...typed('roles groups', { list: 'string' })
    }),
    now: 'timestamp',
    // A release event has no environment, action, run or actor: they are null there.
    event: map({ type: 'string', status: 'string', release: releaseType })
}

/** By input type; null where a condition never holds a value. */
export const RUN_INPUT_TYPES: Readonly<Record<Action['inputs'][number]['type'], ValueType | null>> = {
    text: 'string',
    textarea: 'string',
    number: 'number',
    boolean: 'bool',
    select: 'string',
    multiselect: { list: 'string' },
    datetime: 'timestamp',
    release: map(typed('id tag', 'string')),
    environment: map(typed('id name', 'string')),
    user: map(typed('id email name', 'string')),
    secret: null
}

/** By the type of a custom field, as `resolveFields` stores it; null where it is the project's own. */
export const FIELD_VALUE_TYPES: Readonly<
    Record<ProjectConfig['releaseTypes'][number]['fields'][number]['type'], ValueType | null>
> = {
    text: 'string',
    url: 'string',
    number: 'number',
    enum: 'string',
    image_ref: 'string',
    // Stored as text, in one form.
    datetime: 'string',
    json: null
}
