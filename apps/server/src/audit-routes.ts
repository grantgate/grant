// SPDX-License-Identifier: Apache-2.0
// Reading the audit log (.plan 12 §19): what people did, newest first, whoever may see it. Someone with
// audit.read in the organization sees all of it; someone whose only audit.read comes from a project role
// names that project and sees it alone. Names are looked up for a page at once, never a row at a time.

import { AUDIT_ACTIONS, rfc3339 } from '@grantgate/config-model'
import type { Clock } from '@grantgate/core'
import {
    AUDIT_ACTOR_TYPES,
    type AuditActorType,
    type AuditEventRow,
    type AuditNameKind,
    type AuditNameQuery,
    type AuditNameRow,
    type AuditStore,
    type ConfigStore
} from '@grantgate/db'
import { type ParamsOf, said, type Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import * as api from './audit-routes.docs.ts'
import { forbidden, inProject, type OrgAuth, orgAccess, type ProjectRoles } from './org-access.ts'
import { cursorTime, cursorUuid, writeCursor } from './paging.ts'
import { problem } from './problem.ts'
import { UNSTORABLE } from './unstorable.ts'

export interface AuditRouteOptions {
    auth: OrgAuth
    store: Pick<AuditStore, 'listAuditEvents' | 'listAuditNames'> &
        Pick<ConfigStore, 'findProject'> &
        ProjectRoles
    clock: Clock
}

/** At most this many an answer holds, unlike the other lists. */
export const AUDIT_LIMIT = 100
const DEFAULT_LIMIT = 50
const MAX_ID = 200

type FilterError = { pointer: string; code: string; message: string }

/** What the dashboard calls each filter, so the person reads which one to change. */
const FILTER_NAMES: Record<string, string> = {
    '/project': 'Project',
    '/actor': 'Actor',
    '/action': 'Action',
    '/from': 'From',
    '/to': 'To',
    '/limit': 'limit',
    '/cursor': 'cursor'
}

const FILTERS = ['project', 'actor', 'action', 'from', 'to', 'limit', 'cursor'] as const

type Why =
    | { of: 'repeated'; filter: string }
    | { of: 'actor' | 'project' | 'limit'; max: number }
    | { of: 'actor_kind'; kinds: string[] }
    | { of: 'time'; filter: 'From' | 'To' }
    | { of: 'action' | 'order' | 'cursor' }

/** What is wrong with each filter, for several at once: the first reason where one has two. */
function eachWrong(why: readonly Why[]) {
    const wrong = Object.fromEntries(FILTERS.map((name) => [name as string, 'none']))

    for (const one of why) {
        const filter =
            one.of === 'repeated' || one.of === 'time'
                ? one.filter.toLowerCase()
                : one.of === 'order'
                  ? 'from'
                  : one.of === 'actor_kind'
                    ? 'actor'
                    : one.of
        if (wrong[filter] === 'none') wrong[filter] = one.of
    }

    // Each filter is given only reasons of its own, which the registry lists.
    return wrong as ParamsOf<'validation.failed.audit_filters'>
}

/** What names the refusal: one filter's own reason, or that several cannot be used. */
function filterWords(why: readonly Why[], detail: string): Words {
    const answer = { title: 'Invalid filter', detail }
    const [one, second] = why
    if (!one || second) {
        return said('validation.failed.audit_filters', { params: eachWrong(why), ...answer }).words
    }

    switch (one.of) {
        case 'repeated': {
            const params = { filter: one.filter as 'Project' }
            return said('validation.failed.audit_repeated', { params, ...answer }).words
        }
        case 'actor':
            return said('validation.failed.audit_actor', { params: { max: one.max }, ...answer }).words
        case 'project':
            return said('validation.failed.audit_project', { params: { max: one.max }, ...answer }).words
        case 'limit':
            return said('validation.failed.audit_limit', { params: { max: one.max }, ...answer }).words
        case 'actor_kind':
            return said('validation.failed.audit_actor_kind', { params: { kinds: one.kinds }, ...answer })
                .words
        case 'time':
            return said('validation.failed.audit_time', { params: { filter: one.filter }, ...answer }).words
        default:
            return said(`validation.failed.audit_${one.of}`, answer).words
    }
}

/**
 * An actor id given as `user:<id>`, `token:<id>` or by itself (a person). A UUID is lowered as it enters,
 * so it matches what is stored. The kind, when given, is kept: it filters too.
 */
function readActor(value: string): { id: string; type?: AuditActorType } | { error: string; why: Why } {
    if (!value || value.length > MAX_ID || UNSTORABLE.test(value))
        return { error: `An actor id of 1 to ${MAX_ID} characters.`, why: { of: 'actor', max: MAX_ID } }

    const colon = value.indexOf(':')

    if (colon === -1) return { id: cursorUuid(value) ?? value }

    const kind = value.slice(0, colon)
    const id = value.slice(colon + 1)
    if (!(AUDIT_ACTOR_TYPES as readonly string[]).includes(kind) || !id) {
        return {
            error: `A kind from ${AUDIT_ACTOR_TYPES.join(', ')}, or an id.`,
            why: { of: 'actor_kind', kinds: [...AUDIT_ACTOR_TYPES] }
        }
    }

    return { id: cursorUuid(id) ?? id, type: kind as AuditActorType }
}

const readTime = (value: string) => {
    if (!rfc3339.safeParse(value).success) return null
    const at = new Date(value)

    return Number.isNaN(at.getTime()) ? null : cursorTime(at.toISOString())
}

const notFound = (c: Context, project: string) =>
    problem(c, {
        status: 404,
        code: 'not_found',
        ...said('not_found.audit_project', {
            params: { project },
            title: 'Not found',
            detail: `There is no project ${project} in this organization.`
        })
    })

const hidden = (c: Context) => {
    const { detail, words } = said('auth.forbidden.audit', {
        title: 'Needs audit.read',
        detail: 'Name a project where you have audit.read, with ?project=, or ask an owner or admin of the organization to give you audit.read in it.'
    })

    return forbidden(c, 'audit.read', detail, words)
}

export function auditRoutes({ auth, store, clock }: AuditRouteOptions): Hono {
    const app = new Hono()

    app.get('/audit', describe(api.listAudit))
    app.get('/audit', async (c) => {
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response

        const errors: FilterError[] = []
        const why: Why[] = []
        const refuse = (pointer: string, message: string, reason: Why) => {
            errors.push({ pointer, code: 'invalid', message })
            why.push(reason)
        }

        for (const name of FILTERS) {
            if ((c.req.queries(name)?.length ?? 0) < 2) continue
            const filter = FILTER_NAMES[`/${name}`] as string
            refuse(`/${name}`, 'Given more than once: send it once.', { of: 'repeated', filter })
        }

        const project = c.req.query('project')
        const actor = c.req.query('actor')
        const chosen = c.req.query('action')
        const fromValue = c.req.query('from')
        const toValue = c.req.query('to')
        let actorId: string | undefined
        let actorType: AuditActorType | undefined
        const action =
            chosen !== undefined && (AUDIT_ACTIONS as readonly string[]).includes(chosen) ? chosen : undefined
        if (chosen !== undefined && action === undefined)
            refuse('/action', `One of ${AUDIT_ACTIONS.join(', ')}.`, { of: 'action' })
        if (actor !== undefined) {
            const read = readActor(actor)
            if ('error' in read) refuse('/actor', read.error, read.why)
            else {
                actorId = read.id
                actorType = read.type
            }
        }
        if (project !== undefined && (!project || project.length > MAX_ID || UNSTORABLE.test(project)))
            refuse('/project', `An id or slug of 1 to ${MAX_ID} characters.`, { of: 'project', max: MAX_ID })

        const from = fromValue === undefined ? undefined : readTime(fromValue)
        const to = toValue === undefined ? undefined : readTime(toValue)
        if (fromValue !== undefined && from === null)
            refuse('/from', 'An ISO 8601 time with seconds and a zone, as 2026-12-01T10:00:00Z.', {
                of: 'time',
                filter: 'From'
            })
        if (toValue !== undefined && to === null)
            refuse('/to', 'An ISO 8601 time with seconds and a zone, as 2026-12-01T10:00:00Z.', {
                of: 'time',
                filter: 'To'
            })
        if (from && to && from > to) refuse('/from', 'Must not be later than to.', { of: 'order' })

        const limit = Number(c.req.query('limit') ?? DEFAULT_LIMIT)
        if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_LIMIT)
            refuse('/limit', `From 1 to ${AUDIT_LIMIT}.`, { of: 'limit', max: AUDIT_LIMIT })

        const after = readCursor(c)
        if (after === null) refuse('/cursor', 'Not a cursor Grant gave.', { of: 'cursor' })

        if (errors.length) {
            const detail = `Change ${errors
                .map(({ pointer, message }) => `${FILTER_NAMES[pointer]} (${message.replace(/\.$/, '')})`)
                .join(' and ')}, then list again.`

            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'Invalid filter',
                detail,
                words: filterWords(why, detail),
                errors
            })
        }

        const orgId = allowed.access.orgId
        let projectId: string | undefined
        const orgWide = allowed.access.permissions.has('audit.read')

        if (project !== undefined) {
            const found = await store.findProject(orgId, project)
            if (!found) return notFound(c, project)
            const access = await inProject(allowed.access, store, found.id, clock.now())
            if (!access.permissions.has('audit.read')) {
                const { detail, words } = said('auth.forbidden.audit_project', {
                    title: 'Needs audit.read',
                    detail: 'You have no audit.read in that project. Ask a project admin to give you a project role that has it.'
                })

                return forbidden(c, 'audit.read', detail, words)
            }
            projectId = found.id
        } else if (!orgWide) {
            return hidden(c)
        }

        const rows = await store.listAuditEvents({
            orgId,
            ...(projectId !== undefined && { projectId }),
            ...(actorType !== undefined && { actorType }),
            ...(actorId !== undefined && { actorId }),
            ...(action !== undefined && { action }),
            ...(from && { from }),
            ...(to && { to }),
            limit: limit + 1,
            ...(after != null && { after })
        })
        const items = rows.slice(0, limit)
        const last = items.at(-1)
        const names = new Map(
            (await store.listAuditNames({ orgId }, wantedOf(items))).map((each) => [
                `${each.kind}:${cursorUuid(each.id) ?? each.id}`,
                each
            ])
        )
        const page = items.map((row) => view(row, names, orgWide))

        return c.json({
            items: page,
            nextCursor:
                last && rows.length > limit ? writeCursor([last.occurredAt.toISOString(), last.id]) : null
        } satisfies z.infer<typeof api.auditPage>)
    })

    return app
}

function readCursor(c: Context): { occurredAt: Date; id: string } | null | undefined {
    const value = c.req.query('cursor')
    if (value === undefined) return undefined

    try {
        const parts = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown
        if (!Array.isArray(parts) || parts.length !== 2) return null
        const occurredAt = typeof parts[0] === 'string' ? cursorTime(parts[0]) : null
        const id = cursorUuid(parts[1])

        return occurredAt && id ? { occurredAt, id } : null
    } catch {
        return null
    }
}

/** The kinds that can be named, by the actor type and subject type the rows spell. */
const ACTOR_NAMES: Partial<Record<AuditActorType, AuditNameKind>> = {
    user: 'user',
    token: 'token',
    connection: 'connection'
}

const SUBJECT_NAMES: Record<string, AuditNameKind> = {
    user: 'user',
    token: 'token',
    connection: 'connection',
    project: 'project',
    run: 'run',
    release: 'release',
    config_revision: 'config_revision',
    organization: 'organization'
}

function wantedOf(rows: readonly AuditEventRow[]): AuditNameQuery {
    const wanted: Record<AuditNameKind, Set<string>> = {
        user: new Set(),
        token: new Set(),
        connection: new Set(),
        project: new Set(),
        run: new Set(),
        release: new Set(),
        config_revision: new Set(),
        organization: new Set()
    }
    const add = (kind: AuditNameKind, id: string) => wanted[kind]!.add(id)

    for (const row of rows) {
        const actor = ACTOR_NAMES[row.actorType]
        if (actor) add(actor, row.actorId)
        const subject = SUBJECT_NAMES[row.subjectType]
        if (subject) add(subject, row.subjectId)
        if (row.projectId !== null) add('project', row.projectId)
    }

    return Object.fromEntries(
        Object.entries(wanted)
            .filter(([, ids]) => ids.size > 0)
            .map(([kind, ids]) => [kind, [...ids]])
    ) as AuditNameQuery
}

function view(row: AuditEventRow, named: ReadonlyMap<string, AuditNameRow>, orgWide: boolean) {
    const nameOf = (kind: AuditNameKind | undefined, id: string) =>
        kind === undefined ? undefined : (named.get(`${kind}:${cursorUuid(id) ?? id}`)?.name ?? undefined)

    const actorKind = ACTOR_NAMES[row.actorType]
    const subjectKind = SUBJECT_NAMES[row.subjectType]
    const subjectName = nameOf(subjectKind, row.subjectId)
    const project =
        row.projectId === null
            ? undefined
            : named.get(`project:${cursorUuid(row.projectId) ?? row.projectId}`)

    return {
        id: row.id,
        at: row.occurredAt.toISOString(),
        action: row.action as z.infer<typeof api.auditItem>['action'],
        actor: {
            type: row.actorType,
            id: row.actorId,
            name: nameOf(actorKind, row.actorId) ?? null
        },
        subject: {
            type: row.subjectType,
            id: row.subjectId,
            ...(subjectName !== undefined && { name: subjectName })
        },
        project: project
            ? { id: project.id, slug: project.slug as string, name: project.name as string }
            : null,
        ...(orgWide && { ip: row.ip, userAgent: row.userAgent }),
        payload: row.payload
    }
}
