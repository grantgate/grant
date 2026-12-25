// SPDX-License-Identifier: Apache-2.0
// What the API shows of a run (.plan/09 §13.4). Every view is built field by field, never by spreading a row,
// and people are given by id and name: no answer carries an address.

import { type ProjectConfig, parseConfig } from '@grantgate/config-model'
import type { ConfigStore, ListedRun } from '@grantgate/db'
import { matchesRevisionHash } from './revision-hash.ts'

export interface RunViewPorts {
    store: Pick<ConfigStore, 'getRevision'>
    log: { error(fields: object, message: string): void }
}

/** The run, as far as naming it goes. */
type Admitted = Pick<ListedRun, 'id' | 'project' | 'configRevisionId'>

/**
 * The configurations runs were admitted with, which say what their ids are called, each read once. Undefined
 * for a run with no revision, and for one whose revision cannot be read or verified against its hash, which
 * is logged: nothing then says what an id stands for.
 */
export function admittedConfigs({ store, log }: RunViewPorts, orgId: string) {
    const read = new Map<string, Promise<ProjectConfig | undefined>>()

    const load = async ({ id: runId, project }: Admitted, revisionId: string) => {
        const scope = { orgId, projectId: project.id, exactId: true }
        try {
            const revision = await store.getRevision(revisionId, scope)
            if (revision && matchesRevisionHash(revision)) {
                const { config } = parseConfig(revision.document)
                if (config) return config
            }
        } catch (error) {
            // A damaged row: its stored text is no JSON. Any other failure is the request's.
            if (!(error instanceof SyntaxError)) throw error
        }
        log.error(
            { runId, projectId: project.id, revisionId },
            'the revision a run was admitted with could not be verified, so its names are left out'
        )
        return undefined
    }

    return (run: Admitted) => {
        const { configRevisionId: revisionId, project } = run
        if (revisionId === null) return Promise.resolve(undefined)
        const key = `${project.id} ${revisionId}`
        const known = read.get(key) ?? load(run, revisionId)
        read.set(key, known)
        return known
    }
}

/** The id of the account an actor such as `user:<id>` names. */
export const accountOf = (actor: string) =>
    actor.startsWith('user:') ? actor.slice('user:'.length) : undefined

export type Names = ReadonlyMap<string, string>

/** Something at something. Every e-mail address holds one, and some accounts have theirs as their name. */
const ADDRESS = /[^\s@]@[^\s@]/

/** A person, or another actor. `name` is null when Grant has none it may show: show the id then. */
export const personView = (id: string, names: Names) => {
    const name = names.get(id)?.trim()

    return { id, name: name && !ADDRESS.test(name) ? name : null }
}

export const time = (value: Date | null) => value?.toISOString() ?? null

/** What a list shows of a run, and what its page starts with. */
export function runView(run: ListedRun, config: ProjectConfig | undefined, names: Names) {
    const action = config?.actions.find(({ id }) => id === run.actionId)
    const environment = config?.environments.find(({ id }) => id === run.environmentId)

    return {
        id: run.id,
        number: run.number,
        status: run.status,
        project: { id: run.project.id, slug: run.project.slug, name: run.project.name },
        action: { id: run.actionId, label: action?.label ?? run.actionId },
        environment:
            run.environmentId === null
                ? null
                : { id: run.environmentId, name: environment?.name ?? run.environmentId },
        release: { id: run.release.id, tag: run.release.tag, version: run.release.version },
        requester: personView(accountOf(run.actorId) ?? run.actorId, names),
        source: run.source,
        createdAt: run.createdAt.toISOString(),
        startedAt: time(run.startedAt),
        finishedAt: time(run.finishedAt),
        updatedAt: run.updatedAt.toISOString(),
        expiresAt: time(run.expiresAt),
        // Every approval on record, also one whose approver may no longer give it.
        approvals: { required: run.approvalsRequired, recorded: run.approvalsGiven },
        dispatchUncertain: run.dispatchUncertain
    }
}
