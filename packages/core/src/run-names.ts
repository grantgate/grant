// SPDX-License-Identifier: Apache-2.0
// Every name a run's templates can read: what `activationOf` in the server renders `executor.config`,
// `mapping` and a checklist's words with. Publishing judges the names of a template by this list, so a test
// renders each namespace and fails when the two differ.

import type { Action } from '@grantgate/config-model'

/**
 * What a name holds when a run renders it. `value` is a value, or null, which renders as empty. An
 * `unrecorded` fact is one Grant does not record yet: a run has no such name. One `after_sending` is null in
 * what is sent. The names under `fields`, `vars` and `inputs` are the project's own, and `open` takes any.
 */
export type RunName =
    | 'value'
    | 'unrecorded'
    | 'after_sending'
    | 'fields'
    | 'vars'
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

/** By namespace: those a `mapping` may read. */
export const RUN_NAMES = {
    release: of('id tag type typeName status revision source url createdAt', {
        version: of('raw scheme major minor patch prerelease build'),
        commit: of('sha shortSha branch', all('message', 'unrecorded')),
        fields: 'fields',
        ...all(
            'buildUrl changes changesTruncated changedPaths authors pullRequests deployments succeededEnvironments',
            'unrecorded'
        )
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

/** What a template finds in an input of each type: null for a secret, which no run keeps. */
export const RUN_INPUT_NAMES: Record<Action['inputs'][number]['type'], RunName | null> = {
    text: 'value',
    textarea: 'value',
    number: 'value',
    boolean: 'value',
    select: 'value',
    datetime: 'value',
    multiselect: { list: 'value' },
    // These three cannot be submitted yet (run-inputs.ts): as they are to be.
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

/** The release facts a run does not have, as a condition names them: `changes`, `commit.message`. */
export const UNRECORDED_RELEASE_FACTS: ReadonlySet<string> = new Set(
    unrecordedUnder(RUN_NAMES.release.keys, '')
)
