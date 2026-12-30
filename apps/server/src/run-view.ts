// SPDX-License-Identifier: Apache-2.0
// What the API shows of a run (.plan/09 §13.4). Every view is built field by field, never by spreading a row,
// and people are given by id and name, without their address. A checklist's texts are as the project's builder
// wrote them, so they may hold an address put in the template.

import {
    type Action,
    type ProjectConfig,
    type RunEventType,
    resultModeOf,
    runApproverPrincipals
} from '@grantgate/config-model'
import { type Checklist, readChecklist } from '@grantgate/connector-manual'
import { type ExternalRunRef, redactSecrets, runUnstarted } from '@grantgate/core'
import type { ConfigStore, ListedRun, RunDecisionRow, RunEventRow, ViewedRun } from '@grantgate/db'
import { revisionConfig } from './revision-hash.ts'
import { progressOf } from './run-work.ts'

export interface RunViewPorts {
    store: Pick<ConfigStore, 'getRevision'>
    log: { error(fields: object, message: string): void }
}

/** The run, as far as naming it goes. `id` is null where the revision is the published one, read for no run. */
type Admitted = Pick<ListedRun, 'project' | 'configRevisionId'> & { id: string | null }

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
            const config = revision && revisionConfig(revision, () => revision.document)
            if (config) return config
        } catch (error) {
            // A damaged row: its stored text is no JSON. Any other failure is the request's.
            if (!(error instanceof SyntaxError)) throw error
        }
        log.error(
            { ...(runId !== null && { runId }), projectId: project.id, revisionId },
            runId === null
                ? 'the published revision a list is named by could not be verified, so nothing is taken from it'
                : 'a revision a run is read with could not be verified, so nothing is taken from it'
        )
        return undefined
    }

    return (run: Admitted) => {
        const { configRevisionId: revisionId, project } = run
        if (revisionId === null) return Promise.resolve(undefined)
        const key = `${project.id} ${revisionId}`
        let known = read.get(key)
        if (!known) {
            known = load(run, revisionId)
            read.set(key, known)
            // A read that failed is made again for the next run that names it.
            known.catch(() => read.delete(key))
        }
        return known
    }
}

/** The id of the account an actor such as `user:<id>` names. */
export const accountOf = (actor: string) =>
    actor.startsWith('user:') ? actor.slice('user:'.length) : undefined

/** The actor behind a requester as an answer gives it: an account by its id alone, another actor whole. */
export const actorOf = (requester: string) => (requester.includes(':') ? requester : `user:${requester}`)

export type Names = ReadonlyMap<string, string>

/** Something at something. Every e-mail address holds one, and some accounts have theirs as their name. */
const ADDRESS = /[^\s@]@[^\s@]/

/** A person, or another actor. `name` is null when Grant has none it may show: show the id then. */
export const personView = (id: string, names: Names) => {
    const name = names.get(id)?.trim()

    return { id, name: name && !ADDRESS.test(name) ? name : null }
}

export const time = (value: Date | null) => value?.toISOString() ?? null

/** Where the run is at its provider. The connector's own `data` stays in. */
const externalView = (ref: ExternalRunRef | null) =>
    ref && { id: scalar(ref.id) ?? null, url: scalar(ref.url) ?? null }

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
        releaseRevision: run.releaseRevision,
        requester: personView(accountOf(run.actorId) ?? run.actorId, names),
        source: run.source,
        createdAt: run.createdAt.toISOString(),
        startedAt: time(run.startedAt),
        unstarted: runUnstarted({ ...run, foundAtProvider: run.externalRef !== null }),
        finishedAt: time(run.finishedAt),
        updatedAt: run.updatedAt.toISOString(),
        expiresAt: time(run.expiresAt),
        // Every approval on record, also one whose approver may no longer give it.
        approvals: { required: run.approvalsRequired, recorded: run.approvalsGiven },
        dispatchUncertain: run.dispatchUncertain,
        external: externalView(run.externalRef)
    }
}

/** Of an error Grant stored with a run or an event. */
const ERROR_FIELDS = ['code', 'message', 'hint', 'providerStatus', 'words']
const RESULT_FIELDS = ['conclusion', 'providerStatus', 'note', 'links', 'error']

/** What each kind of event says, field by field. Nothing else of a payload goes out. */
const EVENT_FIELDS: Record<RunEventType, readonly string[]> = {
    status_changed: [
        'source',
        'decision',
        // Of the vote that completes the quorum, which is this kind of event and not an `approval`.
        'approvals',
        'required',
        'reason',
        'cancelReason',
        'confirmedMayStillBeRunning',
        'comment',
        'providerStatus',
        'note',
        'links',
        'detailsOmitted',
        'error',
        // Of a report by the older release route.
        'title',
        'requestedBy'
    ],
    dispatch_attempt: ['attempt'],
    dispatch_result: ['externalRef', 'afterResult', 'uncertain', 'reason', 'retry', 'code', 'stopped'],
    provider_update: ['providerStatus', 'note'],
    callback_event: ['source', 'status', 'note', 'links', 'title', 'requestedBy'],
    approval: ['decision', 'approvals', 'required'],
    checklist_item: ['itemId', 'checked'],
    note: [],
    link: [],
    card_updated: [],
    late_update: ['source', 'status', 'note', 'links', 'title', 'requestedBy', 'detailsOmitted'],
    error: ['during', 'code', 'message', 'hint', 'providerStatus', 'words', 'reported', 'provider']
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

/** Text is free to hold a token pasted by mistake, so it is redacted as it is read too. */
const scalar = (value: unknown) =>
    typeof value === 'string'
        ? redactSecrets(value)
        : typeof value === 'number' || typeof value === 'boolean'
          ? value
          : undefined

const linksView = (value: unknown) =>
    Array.isArray(value)
        ? value.filter(isRecord).map(({ label, url }) => ({ label: scalar(label), url: scalar(url) }))
        : undefined

/** The id of a sentence and its parameters, and nothing else a stored value may hold. */
function idOf(words: unknown) {
    if (!isRecord(words) || typeof words.id !== 'string') return undefined
    const params = isRecord(words.params) ? words.params : undefined

    return { id: words.id, ...(params && { params }) }
}

/** A sentence of a list: its id, or the English of somebody else's, which the string beside it says. */
function partOf(part: unknown, whole: unknown) {
    if (!isRecord(part) || typeof part.english !== 'string') return idOf(part)
    const { english } = part
    const told = typeof whole === 'string' && whole.includes(english) && redactSecrets(english) === english

    return told ? { english } : undefined
}

/**
 * The id of what Grant said, or what names the sentences a string joins. Dropped where a sentence beside it is
 * redacted as it is read: the other language would say what the English no longer does.
 */
function wordsView({ words, message, hint }: Record<string, unknown>) {
    const hidden = [message, hint].some((each) => typeof each === 'string' && redactSecrets(each) !== each)
    if (hidden || !isRecord(words)) return undefined
    if ('id' in words) return idOf(words)

    const joined = Object.fromEntries(
        (['message', 'hint'] as const).flatMap((field) => {
            const list = words[field]
            if (!Array.isArray(list)) return []
            const parts = list.map((part) => partOf(part, { message, hint }[field]))

            // With one of its sentences gone, a list would say less than the string does.
            return parts.every(Boolean) ? [[field, parts]] : []
        })
    )

    return Object.keys(joined).length ? joined : undefined
}

/** The fields of `source` named in `fields`, and no others. */
function pick(source: unknown, fields: readonly string[]): Record<string, unknown> {
    if (!isRecord(source)) return {}

    return Object.fromEntries(
        fields.flatMap((field) => {
            const value = source[field]
            const shown =
                field === 'links'
                    ? linksView(value)
                    : field === 'error'
                      ? isRecord(value)
                          ? pick(value, ERROR_FIELDS)
                          : undefined
                      : field === 'words'
                        ? wordsView(source)
                        : scalar(value)
            return shown === undefined ? [] : [[field, shown]]
        })
    )
}

/** The inputs the action declares, in its order. A secret one is left out, its key too. */
function inputsView(action: Action, stored: unknown) {
    const values = isRecord(stored) ? stored : {}

    return action.inputs.flatMap(({ key, label, type }) => {
        if (type === 'secret' || !Object.hasOwn(values, key)) return []
        const value = values[key]
        return [
            {
                key,
                label,
                value: Array.isArray(value)
                    ? value.map((item) => scalar(item) ?? null)
                    : (scalar(value) ?? null)
            }
        ]
    })
}

/** A run as its page shows it. */
export function runDetail(run: ViewedRun, config: ProjectConfig | undefined, names: Names) {
    const action = config?.actions.find(({ id }) => id === run.actionId)
    const environment = config?.environments.find(({ id }) => id === run.environmentId)
    const view = runView(run, config, names)

    return {
        ...view,
        environment: view.environment && {
            ...view.environment,
            protected: environment?.protected ?? null
        },
        release: { ...view.release, commitSha: run.commitSha },
        reason: run.reason === null ? null : redactSecrets(run.reason),
        // Null, and not empty, when nothing says which were secret.
        inputs: action ? inputsView(action, run.inputs) : null,
        // Approving is then refused.
        releaseChanged: run.releaseRevision !== null && run.releaseRevision !== run.currentReleaseRevision,
        executor: action?.executor.kind ?? null,
        resultMode: (action && resultModeOf(action)) ?? null,
        timeoutAt: time(run.timeoutAt),
        result: run.result && pick(run.result, RESULT_FIELDS)
    }
}

export function runEventView(event: RunEventRow, names: Names) {
    const account = accountOf(event.actor)

    return {
        id: event.id,
        type: event.type,
        fromStatus: event.fromStatus,
        toStatus: event.toStatus,
        actor: event.actor,
        by: account === undefined ? null : personView(account, names),
        // A type from a newer Grant says nothing but that it happened.
        payload: pick(event.payload, EVENT_FIELDS[event.type] ?? []),
        createdAt: event.createdAt.toISOString()
    }
}

/** Whom a configuration lets approve a run: roles, and how many people it names, never who. */
export function approversView(run: ListedRun, config: ProjectConfig | undefined) {
    const action = config?.actions.find(({ id }) => id === run.actionId)
    const environment = config?.environments.find(({ id }) => id === run.environmentId) ?? null
    if (!action || (run.environmentId !== null && !environment)) return null
    const principals = runApproverPrincipals(action, environment)

    if (!principals) return { roles: ['approver'], named: 0, unsupportedGroups: 0 }

    return {
        roles: principals.roles,
        // People, however often and in whatever case an address was written.
        named: new Set(principals.users.map((email) => email.toLowerCase())).size,
        // Groups that are named cannot approve yet (`isRunApproverEligible`).
        unsupportedGroups: new Set(principals.groups).size
    }
}

/**
 * What has been decided on a run that asked for approval, and what may still be. `eligible` is who may approve
 * it now, known only while it waits.
 */
export function approvalView(
    run: ViewedRun,
    decisions: readonly RunDecisionRow[],
    names: Names,
    open: {
        approvers: ReturnType<typeof approversView>
        mine: object | null
        eligible?: ReadonlySet<string>
    }
) {
    const { eligible } = open
    const counts = ({ approverId, decision, kind }: RunDecisionRow) =>
        eligible ? kind === 'standard' && decision === 'approved' && eligible.has(approverId) : null

    return {
        required: run.approvalsRequired,
        // Of the approvals recorded, those whose approvers may still give them.
        counting: eligible ? decisions.filter(counts).length : null,
        expiresAt: time(run.expiresAt),
        decisions: decisions.map((row) => ({
            by: personView(row.approverId, names),
            decision: row.decision,
            kind: row.kind,
            counts: counts(row),
            comment: row.comment === null ? null : redactSecrets(row.comment),
            at: row.createdAt.toISOString(),
            source: row.source
        })),
        approvers: open.approvers,
        mine: open.mine
    }
}

/**
 * The checklist of a run a person finishes, with the words it was started with; no items before that, and
 * none for a run that has no checklist. Null for a run nobody finishes by hand, and when its settings cannot
 * be read.
 */
export function checklistOf(run: ViewedRun, config: ProjectConfig | undefined) {
    const action = config?.actions.find(({ id }) => id === run.actionId)
    if (!action || resultModeOf(action) !== 'manual') return null

    let checklist: Checklist | undefined
    if (action.executor.kind === 'manual.checklist') {
        const read = readChecklist(action.executor.config)
        if (!read.ok) return null
        checklist = read.checklist
    }
    const kept = run.executorState?.renderedText
    const rendered = isRecord(kept) ? kept : undefined

    return {
        instructions: redactSecrets(typeof rendered?.instructions === 'string' ? rendered.instructions : ''),
        items: checklist && rendered ? progressOf(checklist, run).items : [],
        completedBy: checklist?.completedBy ?? ('runners' as const),
        requireAllRequired: checklist?.requireAllRequired ?? false
    }
}

export function checklistView(
    { items, ...checklist }: NonNullable<ReturnType<typeof checklistOf>>,
    names: Names,
    mine: object | null
) {
    return {
        ...checklist,
        items: items.map(({ id, text, required, by, at }) => ({
            id,
            text: redactSecrets(text ?? ''),
            required,
            ticked: by && at ? { by: personView(accountOf(by) ?? by, names), at } : null
        })),
        mine
    }
}
