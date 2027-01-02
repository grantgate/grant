// SPDX-License-Identifier: Apache-2.0
// Test support for the project pages: the real router and queries against a scripted server that keeps
// the API's ETag and approval rules (09 D-09.26, 12 §17). Imported by tests only.

import { AUDIT_ACTIONS, parseConfig } from '@grantgate/config-model'
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    RouterProvider
} from '@tanstack/react-router'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, vi } from 'vitest'
import { readActionSearch } from '../action-sections.ts'
import type {
    AuditItem,
    ConnectionView,
    ConnectorKindView,
    CreatedRelease,
    ExecutorKindView,
    ListedRelease,
    MemberView,
    NewRelease,
    ProjectAccessView,
    ProjectSecretsView,
    ReleaseChangeView,
    ReleaseEventView,
    ReleaseView,
    SetupChecklistAnswer,
    TemplateExport,
    TemplateSummary
} from '../api.ts'
import { valueAt } from '../draft-document.ts'
import { Home, Organizations } from '../home.tsx'
import { OrgGate } from '../org-gate.tsx'
import { createQueryClient } from '../query-client.ts'
import { parsePlainSearch, stringifyPlainSearch } from '../search-params.ts'
import { Frame } from '../shell.tsx'
import { ProjectAccess } from './access.tsx'
import { ProjectAction } from './action.tsx'
import { ProjectActions } from './actions.tsx'
import { readAuditSearch, readProjectAuditSearch } from './audit-search.ts'
import { ProjectCards } from './cards.tsx'
import { ProjectChannels } from './channels.tsx'
import { type Builder, ConfigureIndex, ConfigureLayout, useBuilder } from './configure.tsx'
import { ConnectionPage, Connections, NewConnection } from './connections.tsx'
import { ProjectEnvironments } from './environments.tsx'
import { ExportProject } from './export.tsx'
import { readAt, readCardsAt } from './follow.ts'
import { ImportProject, readImportSearch } from './import.tsx'
import { AuditOrganizationPage, AuditProjectPage, actionRulesChunk, auditChunk } from './lazy-page.tsx'
import { Members } from './members.tsx'
import { Passkeys } from './passkeys.tsx'
import { ProjectConfig } from './project-config.tsx'
import { Projects } from './projects.tsx'
import { readReleasePress } from './release-actions.tsx'
import { CreateRelease } from './release-create.tsx'
import { ProjectReleaseType } from './release-type.tsx'
import { ProjectReleaseTypes } from './release-types.tsx'
import { Release, Releases, readReleaseSearch } from './releases.tsx'
import { ProjectRule } from './rule.tsx'
import { ProjectRules } from './rules.tsx'
import { Run } from './run.tsx'
import { readRunPageSearch } from './run-intent.ts'
import { Runs, readRunSearch } from './runs.tsx'
import { Tokens } from './tokens.tsx'
import { ProjectVariables } from './variables.tsx'

export type Problem = { status: number; body: Record<string, unknown> }

type Answer = { status: number; body: unknown }

export interface OpenRevision {
    id: string
    status: 'draft' | 'pending_approval'
    draftVersion: number
    document: unknown
    editors: string[]
    rejection: { reason: string; by: string; at: string } | null
    changeSummary: null | { added: number; removed: number; changed: number; touchesProtected: boolean }
    baseRevisionId: string | null
}

/**
 * The problem set for the next read of the history or of a document, if there is one. It runs out: the
 * last time it is answered, it is forgotten.
 */
function problemToAnswer(
    of:
        | 'historyProblem'
        | 'documentProblem'
        | 'accessProblem'
        | 'projectAccessProblem'
        | 'projectAccessWriteProblem'
        | 'projectPersonProblem'
) {
    const problem = server[of]

    if (!problem) return null
    problem.times = (problem.times ?? 1) - 1
    if (problem.times <= 0) server[of] = null
    return problem
}

/** Publishing the pending revision: it is the published one now, and the one before it is superseded. */
function publishedNow(draft: OpenRevision) {
    const published = {
        revisionId: draft.id,
        number: (server.published?.number ?? 0) + 1,
        publishedAt: '2026-12-10T10:00:00.000Z',
        document: draft.document
    }

    server.revisions = [
        { ...published, status: 'published' as const },
        ...server.revisions.map((item) =>
            item.revisionId === server.published?.revisionId && item.status === 'published'
                ? { ...item, status: 'superseded' as const }
                : item
        )
    ]
    server.published = published
    server.draft = null
    return json(200, { status: 'published', revisionId: published.revisionId, number: published.number })
}

/** A test that finds the connection working. */
function testedOk(connection: ConnectionView): Record<string, unknown> {
    return {
        status: 'ok',
        checks: [{ id: 'sign_in', status: 'ok', message: 'Signs in.' }],
        checkedAt: '2026-12-11T10:00:00.000Z',
        recorded: true,
        connection: { ...connection, status: 'ok' }
    }
}

const doneChecklist = (): SetupChecklistAnswer => ({
    configuration: { from: null, unreadable: [], checked: true },
    items: (
        [
            'source',
            'environments',
            'release_types',
            'first_action',
            'workflow',
            'channels',
            'access',
            'publish',
            'first_release'
        ] as const
    ).map((key) => ({ key, state: 'done' as const, skippable: false })) as SetupChecklistAnswer['items']
})

const defaultGuardrails = () => ({
    minApprovalsOnProtected: 1,
    preventSelfApprovalOnProtected: true,
    requireApprovalForProtectedScope: true
})

export const server = {
    guardrails: defaultGuardrails() as Record<string, unknown> | null,
    userId: 'u-owner',
    signOut: 200,
    permissions: [] as string[],
    projectPermissions: [] as string[],
    /** The organization's members, for the filter that names an actor. */
    members: [] as MemberView[],
    /** What reading the members answers: 200, or a problem's status while it stays. */
    membersStatus: 200,
    projects: [{ id: 'p-1', slug: 'web', name: 'Web' }] as Array<{
        id: string
        slug: string
        name: string
        archived?: boolean
    }>,
    overviewNeeds: { status: 200, body: { items: [], more: false } } as Answer,
    overviewRunning: { status: 200, body: { items: [], more: false } } as Answer,
    overviewEnvironments: { status: 200, body: { items: [], nextCursor: null } } as
        | Answer
        | ((cursor: string | null) => Answer),
    published: null as null | { revisionId: string; number: number; publishedAt: string; document: unknown },
    revisions: [] as Array<{
        revisionId: string
        number: number
        status: 'published' | 'superseded'
        publishedAt: string
        document: unknown
    }>,
    /** Answered to the next `times` reads of the revision history (once by default). */
    historyProblem: null as (Problem & { times?: number }) | null,
    /** Answered to the next `times` reads of a revision document (once by default). */
    documentProblem: null as (Problem & { times?: number }) | null,
    accessProblem: null as (Problem & { times?: number }) | null,
    draft: null as OpenRevision | null,
    check: { valid: true, errors: [], warnings: [] } as Record<string, unknown>,
    /** What the rule tester answers next to each document sent, which is kept; nothing wrong by default. */
    ruleTest: null as null | ((document: { rules?: { id: string }[] }) => Response | Promise<Response>),
    /** What the tag tester answers next to the tags sent; that no type takes them by default. */
    tagTest: null as null | ((body: { tags: string[] }) => Response | Promise<Response>),
    /** What trying the routes answers; that nothing gets the event by default. */
    routeTest: null as null | ((body: Record<string, unknown>) => Response | Promise<Response>),
    channelTest: null as null | ((channel: string) => Response | Promise<Response>),
    /** What publishing answers next: published, sent for approval, or a problem. */
    publish: 'published' as 'published' | 'pending' | Problem,
    /** A proxy that drops the ETag header. */
    stripEtag: false,
    /** A proxy that rewrites the ETag, as compression can (`W/` from nginx, `-gzip` from Apache). */
    proxyEtag: null as ((etag: string) => string) | null,
    /** What approving answers next. */
    approve: 'published' as 'published' | 'pending' | Problem,
    /** What creating a project answers, when not created. */
    createProblem: null as Problem | null,
    /** What checking an export answers. */
    importCheck: null as Record<string, unknown> | null,
    /** What the next import checks wait for, one promise per request in order. */
    holdImportChecks: [] as Promise<void>[],
    /** The built-in templates, and the export envelope of each. */
    templates: [] as TemplateSummary[],
    templateExports: {} as Record<string, TemplateExport>,
    /** What listing the templates answers instead, while set. */
    templateListProblem: null as Problem | null,

    /** What reading one template answers instead, while set. */
    templateProblem: null as Problem | null,

    /** What the setup checklist answers, and what its explicit workflow check answers. */
    setupChecklist: doneChecklist(),
    setupChecklistWorkflow: null as SetupChecklistAnswer | null,
    setupChecklistProblem: null as Problem | null,

    /** The organization's connections. */
    connections: [] as ConnectionView[],
    /** The kinds of connection the server offers. */
    connectorKinds: [] as ConnectorKindView[],
    /** The kinds of executor that need no connection. */
    localExecutors: [] as ExecutorKindView[],
    /** What each lookup of a connection answers, by resource; one with a `code` is refused (403). */
    lookups: {} as Record<string, Record<string, unknown>>,
    /** What the next write to a connection answers instead, once. */
    connectionProblem: null as Problem | null,
    /** The project's secrets as the server lists them; null refuses the list, as to one who may not write. */
    projectSecrets: null as ProjectSecretsView | null,
    /** Reading the list fails (503), as after a change that was saved. */
    projectSecretsDown: false,
    holdProjectSecrets: null as Promise<void> | null,
    /** What the next change of a project's secret answers instead, once. */
    projectSecretProblem: null as Problem | null,
    /** Reads of the connections, of one of them, or of the connector kinds, fail (503). */
    connectionsDown: false,
    connectionReadDown: false,
    kindsDown: false,
    /** What testing a connection finds. */
    connectionTest: testedOk as (connection: ConnectionView) => Record<string, unknown>,
    /** Holds the answer to a change of a connection until released. */
    holdConnectionWrite: null as Promise<void> | null,
    /** Holds a read of one connection, answered as the server had it when asked, until released. */
    holdConnectionGet: null as Promise<void> | null,
    /** What importing answers when it does not create the project. */
    importProblem: null as Problem | null,
    /** What the import answers of the draft it made: nothing, unless a test says. */
    importFindings: null as { errors: unknown[]; warnings: unknown[] } | null,
    projectsStatus: 200,
    /** The project was renamed away: its old URL answers not found. */
    gone: false,
    /** Another slug the project answers to, as after a publish renamed it. */
    renamedTo: null as string | null,
    /** Holds a read of the published configuration, answered as it stood when asked, until released. */
    holdConfigGet: null as Promise<void> | null,
    /** Holds a read of one revision document, answered as it stood when asked, until released. */
    holdDocumentGet: null as Promise<void> | null,
    holdHistoryGet: null as Promise<void> | null,
    /** Runs once, after the next publish went through (another tab acting, say). */
    afterPublish: null as (() => void) | null,
    /** How many reads of the published configuration fail (503) before one is answered. */
    configFailures: 0,
    /** Holds a check of the document, answered when released. */
    holdCheck: null as Promise<void> | null,
    /** Holds the answer to discarding the draft, which is gone already, until released. */
    holdDiscard: null as Promise<void> | null,
    /** Holds the answer to a write of the draft, which is made already, until released. */
    holdSave: null as Promise<void> | null,
    /** What the next change (not a read) answers instead, once. */
    once: null as Problem | null,
    /** Someone is writing all the while: every save of the draft is refused with this code. */
    draftMoving: null as string | null,
    /** Whether the signed-in person belongs to any organization. */
    inOrganization: true,
    /** What archiving or restoring answers instead, once. */
    archiveProblem: null as Problem | null,
    /** Holds the answer to archiving or restoring until released. */
    holdArchive: null as Promise<void> | null,
    /** What creating a release answers instead, once. */
    releaseProblem: null as Problem | null,
    /** What creating a release makes of what was sent: an outcome, the release as it is, and warnings. */
    releaseMade: null as null | Partial<CreatedRelease>,
    /** Holds the answer to creating a release until released. */
    holdRelease: null as Promise<void> | null,
    /** Holds a read of one release, answered as the server has it when released. */
    holdReleaseGet: null as Promise<void> | null,
    /** How `/me` answers: as usual, down, or with the session ended. */
    me: 'ok' as 'ok' | 'down' | 'ended',
    /** The organization the session works in, shared by every tab, or none. */
    working: 'o-1' as string | null,
    /** The organizations the person is a member of. */
    memberOf: ['o-1', 'o-2'],
    /** Whether the server offers passkeys. */
    passkey: false,
    /** Holds a GET of the draft, answered as the server had it when asked, until released. */
    holdDraftGet: null as Promise<void> | null,
    /** What exporting project web answers: the envelope, or a problem. */
    exportAnswer: null as Record<string, unknown> | Problem | null,
    /** Holds the next export's answer, as the server had it when asked, until released. */
    holdExport: null as Promise<void> | null,
    /** Holds the next read of the roles in the project, until released. */
    holdAccessGet: null as Promise<void> | null,
    /** Who holds which roles in project web. */
    projectAccess: [] as ProjectAccessView[],
    /** What the next read of the roles answers instead. */
    projectAccessProblem: null as (Problem & { times?: number }) | null,
    /** What the next write of one person's roles answers instead. */
    projectAccessWriteProblem: null as (Problem & { times?: number }) | null,
    /** Holds the next write of one person's roles, answered as the server has it when released. */
    holdProjectAccessWrite: null as Promise<void> | null,
    /** What the next lookup of a member by email answers instead. */
    projectPersonProblem: null as (Problem & { times?: number }) | null,
    /** The audit log, newest first. */
    audit: [] as AuditItem[],
    /** How many the audit list answers to a page; null: as many as asked. */
    auditPageSize: null as number | null,
    /** How many reads of the audit log fail (503) before one is answered. */
    auditFailures: 0,
    /** What the next read of the audit log answers instead, once. */
    auditProblem: null as (Problem & { times?: number }) | null,
    /** Holds the next read of the audit log, answered as the server has it when released. */
    holdAudit: null as Promise<void> | null,
    /** Project web's releases, newest first. */
    releases: [] as ReleaseView[],
    /** Fewer releases to a page than asked for, so that a test of several needs few. */
    pageSize: null as number | null,
    /** Each release's events, by release id. */
    releaseEvents: {} as Record<string, ReleaseEventView[]>,
    /** Each release's changes, by release id. */
    releaseChanges: {} as Record<string, ReleaseChangeView[]>,
    requests: [] as Array<{
        method: string
        url: string
        body: unknown
        ifMatch: string | null
        viewer: string | null
        organization: string | null
    }>
}

/** Where a release ran that has had no run. */
export const NEVER_RAN: ListedRelease['ran'] = {
    runs: [],
    onlyWithoutEnvironment: false,
    unfinished: false,
    olderRunsNotRead: false
}

/** A release of project web, as the server shows it. */
export const releaseAt = (tag: string, overrides: Partial<ListedRelease> = {}): ReleaseView => ({
    id: `rel-${tag}`,
    projectId: 'p-1',
    type: 'web',
    tag,
    version: tag.replace(/^v/, ''),
    commitSha: '9f2c1ab4e7d1',
    ref: `refs/tags/${tag}`,
    url: null,
    status: 'ready',
    revision: 1,
    fields: {},
    authors: [],
    readyAt: '2026-12-10T09:00:00.000Z',
    createdAt: '2026-12-10T09:00:00.000Z',
    updatedAt: '2026-12-10T09:00:00.000Z',
    source: 'api',
    announcedBy: 'token:t-1',
    supersededBy: null,
    buildUrl: null,
    changesCount: 0,
    ...overrides
})

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    const { etag, ...rest } = headers

    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'content-type': 'application/json',
            ...rest,
            ...(etag && !server.stripEtag && { etag: server.proxyEtag ? server.proxyEtag(etag) : etag })
        }
    })
}

/** A project's secrets, as the server answers them: a value is taken, and never kept or sent back. */
function projectSecrets(url: string, method: string) {
    const view = server.projectSecrets

    if (!view) {
        return json(403, { code: 'auth.forbidden', detail: 'Only those who may write secrets see them.' })
    }
    if (method === 'GET') {
        const answer = () =>
            server.projectSecretsDown
                ? json(503, { code: 'unavailable', detail: 'The secrets could not be read.' })
                : json(200, view)

        return server.holdProjectSecrets ? server.holdProjectSecrets.then(answer) : answer()
    }

    const problem = server.projectSecretProblem

    if (problem) {
        server.projectSecretProblem = null
        return json(problem.status, problem.body)
    }

    const [, connectionId = '', name = ''] = /secrets\/([^/]+)\/([^/?]+)/.exec(url) ?? []
    const at = view.items.findIndex((each) => each.connectionId === connectionId && each.name === name)
    const previous = view.items[at]
    const items = view.items.filter((each) => each !== previous)

    if (method === 'DELETE') {
        server.projectSecrets = { ...view, items }
        return new Response(null, { status: 204 })
    }

    const value = {
        id: previous?.id ?? `v-${view.items.length + 1}`,
        connectionId,
        name,
        version: (previous?.version ?? 0) + 1,
        fingerprint: '0a1b2c3d',
        updatedAt: '2026-12-11T10:00:00.000Z',
        updatedBy: server.userId,
        updatedByName: 'Kim',
        updatedByEmail: null
    }

    server.projectSecrets = { ...view, items: [...items, value] }
    return json(200, value)
}

/** A connection as the server keeps it, with what may be shown of its secrets. */
export const connectionAt = (overrides: Partial<ConnectionView> = {}): ConnectionView => ({
    id: 'c-1',
    kind: 'github',
    kindName: 'GitHub',
    name: 'GitHub (acme)',
    status: 'pending',
    config: { clientId: 'Iv23liAcme' },
    statusDetail: null,
    connectorVersion: '0.0.0',
    lastCheckedAt: null,
    rowVersion: 1,
    createdAt: '2026-12-11T09:00:00.000Z',
    updatedAt: '2026-12-11T09:00:00.000Z',
    hookUrl: null,
    everyProject: true,
    protectedOnly: false,
    secrets: [
        { name: 'PRIVATE_KEY', version: 1, fingerprint: 'a1b2c3d4', updatedAt: '2026-12-11T09:00:00.000Z' }
    ],
    ...overrides
})

/** The connections API, as the server answers it (09 D-09.31): no value of a secret ever comes back. */
async function connections(url: string, method: string, body: Record<string, any> | undefined) {
    const looked = /\/connections\/[^/]+\/lookup\/([^?]+)/.exec(url)

    if (looked) {
        // A promise there is a list that is still on its way.
        const answer = await (server.lookups[looked[1] as string] ?? { items: [], incomplete: false })
        return json('code' in answer ? 403 : 200, answer)
    }
    if (method !== 'GET') await server.holdConnectionWrite
    if (method !== 'GET' && server.connectionProblem) {
        const { status, body: problem } = server.connectionProblem

        server.connectionProblem = null
        return json(status, problem)
    }

    const at = '2026-12-11T10:00:00.000Z'
    const meta = (name: string, version = 1) => ({
        name,
        version,
        fingerprint: `f${version}${name.length}`.padEnd(8, '0'),
        updatedAt: at
    })

    if (url.split('?')[0] === '/api/v1/connections' && method === 'GET') {
        return server.connectionsDown
            ? json(503, { code: 'unavailable', detail: 'The connections could not be read.' })
            : json(200, { items: server.connections })
    }

    if (url === '/api/v1/connections/kinds') {
        return server.kindsDown
            ? json(503, { code: 'unavailable', detail: 'The connector kinds could not be read.' })
            : json(200, { items: server.connectorKinds, localExecutors: server.localExecutors })
    }

    if (url === '/api/v1/connections' && method === 'POST') {
        const kind = server.connectorKinds.find((each) => each.kind === body?.kind)
        const created = connectionAt({
            id: `c-${server.connections.length + 1}`,
            kind: body?.kind,
            kindName: kind?.name ?? body?.kind,
            name: body?.name,
            config: body?.config ?? {},
            secrets: Object.keys(body?.secrets ?? {})
                .sort()
                .map((name) => meta(name)),
            createdAt: at,
            updatedAt: at
        })

        server.connections.push(created)
        return json(201, created)
    }

    const id = decodeURIComponent(url.slice('/api/v1/connections/'.length).replace(/\/test$/, ''))
    // Ids in any case, as the server matches them.
    const index = server.connections.findIndex((each) => each.id === id.toLowerCase())
    const found = server.connections[index]

    if (!found) {
        return json(404, {
            code: 'not_found',
            title: 'Connection not found',
            detail: 'There is no such connection in this organization.'
        })
    }

    if (method === 'GET' && server.holdConnectionGet) {
        const asked = structuredClone(found)

        await server.holdConnectionGet
        return json(200, asked)
    }

    if (method === 'GET') {
        return server.connectionReadDown
            ? json(503, { code: 'unavailable', detail: 'The connection could not be read.' })
            : json(200, found)
    }

    if (method === 'POST' && url.endsWith('/test')) {
        return json(200, server.connectionTest(found))
    }

    if (method === 'DELETE') {
        server.connections.splice(index, 1)
        return new Response(null, { status: 204 })
    }

    if (body?.rowVersion !== found.rowVersion) {
        return json(409, {
            code: 'connection.changed',
            title: 'Changed since you read it',
            detail: 'Someone changed this connection after you opened it, so nothing was saved.',
            rowVersion: found.rowVersion
        })
    }

    const secrets = new Map(found.secrets.map((secret) => [secret.name, secret]))

    for (const [name, value] of Object.entries((body?.secrets ?? {}) as Record<string, string | null>)) {
        if (value === null) {
            secrets.delete(name)
        } else {
            secrets.set(name, meta(name, (secrets.get(name)?.version ?? 0) + 1))
        }
    }

    const updated: ConnectionView = {
        ...found,
        ...(body?.name !== undefined && { name: body.name }),
        ...(body?.config !== undefined && { config: body.config }),
        ...(body?.projectIds !== undefined && {
            projectIds: body.projectIds,
            everyProject: body.projectIds === null
        }),
        ...(body?.protectedOnly !== undefined && { protectedOnly: body.protectedOnly }),
        secrets: [...secrets.values()].sort((a, b) => a.name.localeCompare(b.name)),
        rowVersion: found.rowVersion + 1,
        updatedAt: at
    }

    server.connections[index] = updated
    return json(200, updated)
}

const etagOf = (draft: OpenRevision) => `"${draft.id}.${draft.draftVersion}"`

function respond(given: string, init: RequestInit = {}): Response | Promise<Response> {
    // The project's id names it as its slug does, in any case, and so does the slug a publish gave it.
    const url = given.replace(
        new RegExp(`/api/v1/projects/(p-1|${server.renamedTo ?? 'p-1'})/`, 'i'),
        '/api/v1/projects/web/'
    )
    const method = init.method ?? 'GET'
    const headers = new Headers(init.headers)
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body))
    const ifMatch = headers.get('if-match')
    const config = '/api/v1/projects/web/config'
    const draft = server.draft

    server.requests.push({
        method,
        url,
        body,
        ifMatch,
        viewer: headers.get('x-grant-viewer'),
        organization: headers.get('x-grant-organization')
    })

    // In the server's order: who is signed in, then the organization they work in.
    const viewer = headers.get('x-grant-viewer')
    if (viewer !== null && viewer !== server.userId) {
        return json(409, { code: 'auth.session_changed', detail: 'Open the project again.' })
    }

    // A page that says which organization it is for is refused once the session works in another.
    const pinned = headers.get('x-grant-organization')

    if (pinned && pinned !== server.working) {
        return json(409, {
            code: 'auth.organization_changed',
            detail: 'This session no longer works in the organization the request was made for.',
            organizationId: server.working
        })
    }

    if (server.gone && url.startsWith('/api/v1/projects/web/')) {
        return json(404, {
            code: 'not_found',
            title: 'Project not found',
            detail: 'There is no project web in this organization.'
        })
    }

    if (server.once && method !== 'GET' && url.startsWith(config)) {
        const { status, body: problem } = server.once

        server.once = null
        return json(status, problem)
    }

    if (url === `${config}/validate` && server.holdCheck) {
        const held = server.holdCheck
        const answer = json(200, server.check)

        server.holdCheck = null
        return held.then(() => answer)
    }

    if (url === `${config}/draft` && method === 'GET' && server.holdDraftGet) {
        const held = server.holdDraftGet
        // Answered as things stood when it was asked, however late it arrives.
        const answer = draft
            ? json(200, draft, { etag: etagOf(draft) })
            : json(404, { code: 'config.no_draft', detail: 'No draft.' })

        server.holdDraftGet = null
        return held.then(() => answer)
    }

    const stale = () =>
        draft?.status === 'pending_approval'
            ? json(409, { code: 'config.pending_approval', detail: 'The revision is waiting for approval.' })
            : draft && !ifMatch
              ? json(428, {
                    code: 'config.draft_conflict',
                    detail: 'Send If-Match with the ETag you read.',
                    draftVersion: draft.draftVersion
                })
              : draft && ifMatch !== etagOf(draft)
                ? json(412, {
                      code: 'config.draft_conflict',
                      detail: 'The draft changed: load it again.',
                      draftVersion: draft.draftVersion
                  })
                : null

    const noDraft = () =>
        json(404, {
            code: 'config.no_draft',
            detail: 'Project web has no draft configuration.',
            hint: 'Write one with PUT …/config/draft.'
        })

    // As the server answers with no draft open: a request that names one is told what became of it.
    const noOpenDraft = () =>
        ifMatch
            ? json(412, { code: 'config.draft_discarded', detail: 'The draft you read was discarded.' })
            : noDraft()

    if (url === '/api/auth/sign-out') {
        if (server.signOut !== 200) {
            return json(server.signOut, { code: 'rate_limited', detail: 'Too many requests.' })
        }

        server.me = 'ended'
        return json(200, {})
    }

    if (url === '/api/v1/meta') {
        const auth = server.passkey ? { providers: [], passkey: true } : undefined

        return json(200, {
            version: 't',
            edition: 'node',
            setupRequired: false,
            configSchemaVersion: 1,
            auth
        })
    }

    // With the session ended every request says so.
    if (server.me === 'ended') return json(401, { code: 'unauthenticated', detail: 'Sign in.' })

    if (url === '/api/v1/me' && server.me === 'down') {
        return json(503, { code: 'unavailable', detail: 'Down.' })
    }

    if (url === '/api/v1/me') {
        return json(200, {
            user: { id: server.userId, email: `${server.userId}@acme.test` },
            organizations: server.inOrganization
                ? [
                      { id: 'o-1', name: 'Acme', slug: 'acme' },
                      { id: 'o-2', name: 'Beta', slug: 'beta' }
                  ].filter((each) => server.memberOf.includes(each.id))
                : [],
            activeOrganizationId: server.inOrganization ? server.working : null,
            workingOrganizationId: server.inOrganization ? server.working : null,
            permissions: server.permissions
        })
    }

    const accessPath = url.match(/^\/api\/v1\/projects\/[^/]+\/access$/)

    if (accessPath && method === 'GET') {
        const problem = problemToAnswer('projectAccessProblem')

        if (problem) return json(problem.status, problem.body)
        return json(200, { items: server.projectAccess })
    }

    const peoplePath = url.match(/^\/api\/v1\/projects\/[^/]+\/access\/people(?:\?(.*))?$/)

    if (peoplePath && method === 'GET') {
        const problem = problemToAnswer('projectPersonProblem')

        if (problem) return json(problem.status, problem.body)
        const email = new URLSearchParams(peoplePath[1] ?? '').get('email') ?? ''
        const refuseEmail = (message: string) =>
            json(422, {
                code: 'validation.failed',
                title: 'Invalid email',
                detail: 'Send ?email=<address> once, with one email address.',
                errors: [{ pointer: '/email', code: 'invalid', message }]
            })

        if (!email) return refuseEmail('An email address is required.')
        if (email.length > 320) {
            return refuseEmail('Too long: an email address has at most 320 characters.')
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return refuseEmail('Not an email address: write it whole, such as name@example.com.')
        }
        const member = server.members.find((each) => each.email.toLowerCase() === email.toLowerCase())

        if (!member) {
            return json(404, {
                code: 'access.not_a_member',
                title: 'Not a member',
                detail: 'No member of this organization has that email address.',
                hint: 'Ask an owner or admin of the organization to invite them.'
            })
        }
        return json(200, { userId: member.userId, name: member.name, email: member.email })
    }

    const accessUser = url.match(/^\/api\/v1\/projects\/[^/]+\/access\/([^/?]+)$/)?.[1]

    if (accessUser && method === 'PUT') {
        const problem = problemToAnswer('projectAccessWriteProblem')

        if (problem) return json(problem.status, problem.body)
        const asked = body as { roles: ProjectAccessView['roles']; expiresAt?: string | null }
        const userId = decodeURIComponent(accessUser).toLowerCase()
        const held = server.projectAccess.find((each) => each.userId === userId)
        const member = server.members.find((each) => each.userId === userId)
        const actor = server.members.find((each) => each.userId === server.userId)
        const row: ProjectAccessView = {
            userId,
            name: member?.name ?? held?.name ?? null,
            email: member?.email ?? held?.email ?? null,
            roles: asked.roles,
            expiresAt: asked.expiresAt ?? null,
            grantedBy: server.userId,
            grantedByName: actor?.name ?? null,
            grantedAt: new Date().toISOString()
        }
        server.projectAccess = [...server.projectAccess.filter((each) => each.userId !== userId), row]
        const answer = json(200, {
            ...row,
            permissions: [...server.permissions, ...server.projectPermissions]
        })
        const heldWrite = server.holdProjectAccessWrite
        server.holdProjectAccessWrite = null
        return heldWrite ? heldWrite.then(() => answer) : answer
    }

    if (accessUser && method === 'DELETE') {
        const problem = problemToAnswer('projectAccessWriteProblem')

        if (problem) return json(problem.status, problem.body)
        const written = decodeURIComponent(accessUser)
        const held =
            server.projectAccess.find((each) => each.userId === written) ??
            server.projectAccess.find((each) => each.userId === written.toLowerCase())

        if (!held) {
            return json(404, {
                code: 'not_found',
                title: 'No roles to take back',
                detail: `User ${written} holds no roles in project web, so nothing was changed.`
            })
        }
        server.projectAccess = server.projectAccess.filter((each) => each !== held)
        const answer = new Response(null, { status: 204 })
        const heldWrite = server.holdProjectAccessWrite
        server.holdProjectAccessWrite = null
        return heldWrite ? heldWrite.then(() => answer) : answer
    }

    if (url === '/api/v1/org/members' && method === 'GET') {
        if (!server.permissions.includes('org.manage')) {
            return json(403, { code: 'auth.forbidden', detail: 'Owners and admins read the members.' })
        }

        return server.membersStatus === 200
            ? json(200, { items: server.members })
            : json(server.membersStatus, {
                  code: 'internal',
                  detail: 'The member list could not be read.'
              })
    }

    if (url.startsWith('/api/v1/audit') && method === 'GET') {
        if (server.auditFailures > 0) {
            server.auditFailures -= 1
            return json(503, { code: 'unavailable', detail: 'The audit log cannot be read just now.' })
        }
        if (server.auditProblem) {
            const problem = server.auditProblem
            const times = problem.times ?? 1
            if (times <= 1) server.auditProblem = null
            else problem.times = times - 1
            return json(problem.status, problem.body)
        }
        const query = new URL(url, 'https://grant.test').searchParams
        const orgWide = server.permissions.includes('audit.read')
        const projectQuery = query.get('project')
        const project = projectQuery
            ? server.projects.find(
                  (each) => each.slug === projectQuery || each.id === projectQuery.toLowerCase()
              )
            : undefined
        if (projectQuery && !project) {
            return json(404, {
                code: 'not_found',
                title: 'Not found',
                detail: `There is no project ${projectQuery} in this organization.`
            })
        }
        if (!orgWide && !projectQuery) {
            return json(403, {
                code: 'auth.forbidden',
                title: 'Forbidden',
                permission: 'audit.read',
                detail: 'Name a project where you have audit.read, with ?project=, or ask an owner or admin of the organization to give you audit.read in it.'
            })
        }
        if (project && !orgWide && !server.projectPermissions.includes('audit.read')) {
            return json(403, {
                code: 'auth.forbidden',
                title: 'Forbidden',
                permission: 'audit.read',
                detail: 'You have no audit.read in that project. Ask a project admin to give you a project role that has it.'
            })
        }
        const action = query.get('action')
        if (action && !(AUDIT_ACTIONS as readonly string[]).includes(action)) {
            return json(422, {
                code: 'validation.failed',
                title: 'Invalid filter',
                detail: `Change Action (One of ${AUDIT_ACTIONS.join(', ')}), then list again.`,
                errors: [{ pointer: '/action', code: 'invalid', message: 'Not an action.' }]
            })
        }
        const actor = query.get('actor')
        const from = query.get('from') ? Date.parse(query.get('from') as string) : undefined
        const to = query.get('to') ? Date.parse(query.get('to') as string) : undefined
        if ((from !== undefined && Number.isNaN(from)) || (to !== undefined && Number.isNaN(to))) {
            return json(422, {
                code: 'validation.failed',
                title: 'Invalid filter',
                detail: 'Change From and To (An ISO 8601 time with seconds and a zone), then list again.',
                errors: [{ pointer: '/from', code: 'invalid', message: 'Not a time.' }]
            })
        }
        const narrowed = server.audit.filter((item) => {
            if (project && item.project?.id !== project.id) return false
            if (action && item.action !== action) return false
            if (actor) {
                const colon = actor.indexOf(':')
                const kind = colon === -1 ? undefined : actor.slice(0, colon)
                const id = colon === -1 ? actor : actor.slice(colon + 1)
                if (item.actor.id !== id || (kind && item.actor.type !== kind)) return false
            }
            if (from !== undefined && Date.parse(item.at) < from) return false
            if (to !== undefined && Date.parse(item.at) > to) return false

            return true
        })
        const asked = Number(query.get('limit') ?? 50)
        const limit = Math.min(Number.isInteger(asked) && asked > 0 ? asked : 50, server.auditPageSize ?? 100)
        const after = Number(query.get('cursor') ?? 0)
        const start = Number.isInteger(after) && after > 0 ? after : 0
        const page = narrowed.slice(start, start + limit)
        const items = orgWide
            ? page
            : page.map((item) => {
                  const { ip: _ip, userAgent: _userAgent, ...rest } = item

                  return rest
              })
        const answer = json(200, {
            items,
            nextCursor: start + limit < narrowed.length ? String(start + limit) : null
        })
        const held = server.holdAudit
        server.holdAudit = null
        return held ? held.then(() => answer) : answer
    }

    if (url === '/api/v1/overview/needs-you') {
        return json(server.overviewNeeds.status, server.overviewNeeds.body)
    }

    if (url === '/api/v1/overview/running') {
        return json(server.overviewRunning.status, server.overviewRunning.body)
    }

    if (url.startsWith('/api/v1/overview/environments')) {
        const cursor = new URL(url, 'https://grant.test').searchParams.get('cursor')
        const answer =
            typeof server.overviewEnvironments === 'function'
                ? server.overviewEnvironments(cursor)
                : server.overviewEnvironments

        return json(answer.status, answer.body)
    }

    if (url.startsWith('/api/v1/projects?')) {
        return server.projectsStatus === 200
            ? json(200, { items: server.projects, nextCursor: null })
            : json(server.projectsStatus, { code: 'internal', detail: 'The project list could not be read.' })
    }

    if (url.startsWith('/api/v1/projects/web/secrets')) {
        return projectSecrets(url, method)
    }

    if (url.startsWith('/api/v1/connections')) {
        return connections(url, method, body as Record<string, any> | undefined)
    }

    if (url === '/api/v1/templates' && method === 'GET') {
        return server.templateListProblem
            ? json(server.templateListProblem.status, server.templateListProblem.body)
            : json(200, { items: server.templates })
    }

    const templateAt = /^\/api\/v1\/templates\/([^/]+)$/.exec(url)

    if (templateAt && method === 'GET') {
        if (server.templateProblem) {
            return json(server.templateProblem.status, server.templateProblem.body)
        }
        const found = server.templateExports[decodeURIComponent(templateAt[1] as string)]

        return found
            ? json(200, found)
            : json(404, {
                  code: 'template.not_found',
                  title: 'No such template',
                  detail: 'Grant ships no template of this id. List them with GET /api/v1/templates.'
              })
    }

    if (url.startsWith('/api/v1/projects/web/setup-checklist') && method === 'GET') {
        if (server.setupChecklistProblem) {
            return json(server.setupChecklistProblem.status, server.setupChecklistProblem.body)
        }
        const checked = url.includes('check=workflow')
        return json(
            200,
            checked && server.setupChecklistWorkflow ? server.setupChecklistWorkflow : server.setupChecklist
        )
    }

    if (url === '/api/v1/projects/import/check' && method === 'POST') {
        const result = server.importCheck
        const held = server.holdImportChecks.shift()
        return held ? held.then(() => json(200, result)) : json(200, result)
    }

    if (url === '/api/v1/projects/import' && method === 'POST') {
        if (server.importProblem) {
            return json(server.importProblem.status, server.importProblem.body)
        }

        const { project } = body as { project: { slug: string; name: string } }
        const created = { id: `p-${server.projects.length + 1}`, ...project }

        server.projects.push(created)
        return json(201, {
            project: created,
            draft: { id: 'r-1', draftVersion: 1 },
            unboundConnections: ['CONNECTION_GITHUB'],
            secrets: ['DEPLOY_TOKEN'],
            ...(server.importFindings ?? { errors: [], warnings: [] })
        })
    }

    if (url === '/api/v1/projects' && method === 'POST' && server.createProblem) {
        return json(server.createProblem.status, server.createProblem.body)
    }

    if (url.match(/^\/api\/v1\/projects\/[^/]+$/) && method === 'PATCH') {
        const ref = url.slice('/api/v1/projects/'.length)
        const refused = server.archiveProblem

        server.archiveProblem = null
        if (refused) return json(refused.status, refused.body)
        // By id or by slug, as the server finds it.
        const project = server.projects.find((each) => each.id === ref || each.slug === ref)

        if (!project) return json(404, { code: 'not_found', detail: `There is no project ${ref}.` })
        const answer = () => {
            project.archived = (body as { archived: boolean }).archived
            return json(200, { ...project, publishedRevisionId: null })
        }

        return server.holdArchive ? server.holdArchive.then(answer) : answer()
    }

    // By id or by slug, as the server finds it.
    const postedTo = url.match(/^\/api\/v1\/projects\/([^/]+)\/releases$/)?.[1]

    if (method === 'POST' && server.projects.some(({ id, slug }) => postedTo === id || postedTo === slug)) {
        const refused = server.releaseProblem

        server.releaseProblem = null
        const answer = () => {
            if (refused) return json(refused.status, refused.body)
            const { tag, type, fields } = body as NewRelease
            const outcome = server.releaseMade?.outcome ?? 'created'
            const release =
                server.releaseMade?.release ??
                releaseAt(tag, { type, fields: fields ?? {}, source: 'manual', announcedBy: 'user:u-owner' })

            server.releases = [release, ...server.releases.filter(({ id }) => id !== release.id)]
            return json(outcome === 'created' ? 201 : 200, {
                outcome,
                release,
                warnings: server.releaseMade?.warnings ?? []
            })
        }

        return server.holdRelease ? server.holdRelease.then(answer) : answer()
    }

    if (url === '/api/v1/projects' && method === 'POST') {
        const created = { id: `p-${server.projects.length + 1}`, ...(body as { slug: string; name: string }) }

        server.projects.push(created)
        return json(201, created)
    }

    if (
        method === 'GET' &&
        (url === `${config}/revisions` || url === `${config}/revisions?cursor=older%2B1`)
    ) {
        const problem = problemToAnswer('historyProblem')

        if (problem) return json(problem.status, problem.body)
        const offset = url.includes('?') ? 1 : 0
        const answer = json(200, {
            items: server.revisions.slice(offset, offset + 1).map(({ document: _document, ...item }) => item),
            nextCursor: offset === 0 && server.revisions.length > 1 ? 'older+1' : null
        })
        const held = server.holdHistoryGet
        server.holdHistoryGet = null
        return held ? held.then(() => answer) : answer
    }
    const mine = url.match(/^\/api\/v1\/projects\/([^/]+)\/me$/)?.[1]

    // For 'web' whether the list has it or not: a list read before the project was made leaves it out.
    const known = mine === 'web' || server.projects.some(({ id, slug }) => mine === id || mine === slug)

    if (method === 'GET' && known) {
        const problem = problemToAnswer('accessProblem')
        const answer = problem
            ? json(problem.status, problem.body)
            : json(200, { permissions: [...server.permissions, ...server.projectPermissions] })
        const held = server.holdAccessGet
        server.holdAccessGet = null
        return held ? held.then(() => answer) : answer
    }
    if (method === 'GET' && url.startsWith(`${config}/revisions/`)) {
        const problem = problemToAnswer('documentProblem')

        if (problem) return json(problem.status, problem.body)
        if (![...server.permissions, ...server.projectPermissions].includes('project.configure'))
            return json(403, { code: 'auth.forbidden', detail: 'Ask a project admin for the builder role.' })
        const revision = server.revisions.find((item) => url === `${config}/revisions/${item.revisionId}`)
        const answer = revision
            ? json(200, revision)
            : json(404, { code: 'not_found', detail: 'No revision.' })

        if (server.holdDocumentGet) {
            const held = server.holdDocumentGet
            server.holdDocumentGet = null
            return held.then(() => answer)
        }
        return answer
    }

    if (url === `${config}/guardrails`) {
        return server.guardrails
            ? json(200, server.guardrails)
            : json(500, { code: 'internal', detail: 'Something went wrong.' })
    }

    if (url === config && server.configFailures > 0) {
        server.configFailures -= 1
        return json(503, { code: 'unavailable', detail: 'Down for a moment.' })
    }

    if (url === config && server.holdConfigGet) {
        const held = server.holdConfigGet
        const answer = server.published
            ? json(200, { publishedBy: 'u-owner', ...server.published })
            : json(404, { code: 'project.not_published', detail: 'Nothing is published.' })

        server.holdConfigGet = null
        return held.then(() => answer)
    }

    if (url === config) {
        return server.published
            ? json(200, { publishedBy: 'u-owner', ...server.published })
            : json(404, { code: 'project.not_published', detail: 'Nothing is published.' })
    }

    if (url === `${config}/draft` && method === 'GET') {
        return draft
            ? json(200, draft, { etag: etagOf(draft) })
            : json(404, { code: 'config.no_draft', detail: 'No draft.' })
    }

    if (url === `${config}/draft` && method === 'PUT') {
        if (server.draftMoving) {
            const detail = 'The draft changed: load it again.'
            return json(412, {
                code: server.draftMoving,
                detail,
                draftVersion: draft?.draftVersion ?? 1
            })
        }

        const { document, baseRevisionId } = body as { document: unknown; baseRevisionId?: string | null }

        // A write over a version of a draft that is not open any more.
        if (!draft && ifMatch) {
            return json(412, { code: 'config.draft_discarded', detail: 'The draft you read was discarded.' })
        }

        if (!draft) {
            server.draft = {
                id: 'r-1',
                status: 'draft',
                draftVersion: 1,
                document,
                editors: [server.userId],
                rejection: null,
                changeSummary: null,
                baseRevisionId: baseRevisionId ?? null
            }
        } else {
            const refused = stale()

            if (refused) {
                return refused
            }

            server.draft = { ...draft, document, draftVersion: draft.draftVersion + 1 }
        }

        const written = json(200, server.draft, { etag: etagOf(server.draft as OpenRevision) })
        const waits = server.holdSave

        server.holdSave = null
        return waits ? waits.then(() => written) : written
    }

    if (url === `${config}/draft` && method === 'DELETE') {
        const refused = draft ? stale() : noOpenDraft()

        if (refused) {
            return refused
        }

        server.draft = null
        const gone = new Response(null, { status: 204 })
        const held = server.holdDiscard

        server.holdDiscard = null
        return held ? held.then(() => gone) : gone
    }

    if (url === `${config}/validate`) {
        if (ifMatch && !draft) return noOpenDraft()
        if (ifMatch && draft && ifMatch !== etagOf(draft))
            return json(412, { code: 'config.draft_conflict', detail: 'The draft changed.' })
        return json(200, server.check)
    }

    if (url === '/api/v1/projects/web/rules/test') {
        const { document } = body as { document: { rules?: { id: string }[] } }
        const tested = (document.rules ?? []).map(({ id }) => ({ ruleId: id, problems: [] }))
        return server.ruleTest?.(document) ?? json(200, { releases: [], rules: tested, warnings: [] })
    }

    const tested = /^\/api\/v1\/projects\/web\/channels\/([^/]+)\/test$/.exec(url)

    if (tested) {
        const sent = json(200, { outcome: 'sent', message: 'The card was sent. Look for it in the chat.' })
        return server.channelTest?.(tested[1] as string) ?? sent
    }

    if (url === '/api/v1/projects/web/routes/test') {
        const nothing = json(200, { routes: [], channels: [] })
        return server.routeTest?.(body as Record<string, unknown>) ?? nothing
    }

    if (url === '/api/v1/projects/web/release-types/test') {
        const sent = body as { tags: string[] }
        const results = sent.tags.map((tag) => ({ tag, type: null, version: null, refusal: null, types: [] }))
        return server.tagTest?.(sent) ?? json(200, { config: 'draft', revisionId: 'r-1', results })
    }

    if (url === `${config}/publish` && !draft) {
        return noDraft()
    }

    // Approving and sending back act on the pending revision at the version read.
    if (url.startsWith(`${config}/revisions/r-1/`)) {
        const refused =
            draft?.status !== 'pending_approval'
                ? json(404, {
                      code: 'not_found',
                      detail: 'This project has no revision with that id waiting for approval.'
                  })
                : ifMatch !== etagOf(draft)
                  ? json(412, {
                        code: 'config.draft_conflict',
                        detail: 'The revision changed.',
                        draftVersion: draft.draftVersion
                    })
                  : null

        if (refused) {
            return refused
        }
    }

    if (url === `${config}/publish`) {
        const refused = stale()

        if (refused) {
            return refused
        }

        if (typeof server.publish === 'object') {
            return json(server.publish.status, server.publish.body)
        }

        if (server.publish === 'pending') {
            server.draft = { ...(draft as OpenRevision), status: 'pending_approval' }
            server.afterPublish?.()
            server.afterPublish = null
            return json(202, {
                status: 'pending_approval',
                revisionId: 'r-1',
                detail: 'Someone else approves it.'
            })
        }

        return publishedNow(draft as OpenRevision)
    }

    if (url === `${config}/revisions/r-1/approve` && typeof server.approve === 'object') {
        return json(server.approve.status, server.approve.body)
    }

    if (url === `${config}/revisions/r-1/approve` && server.approve === 'pending') {
        return json(202, {
            status: 'pending_approval',
            revisionId: 'r-1',
            detail: 'A second approval is needed.'
        })
    }

    if (url === `${config}/revisions/r-1/approve`) {
        return publishedNow(draft as OpenRevision)
    }

    if (url === `${config}/revisions/r-1/reject`) {
        const { reason } = body as { reason?: string }

        server.draft = {
            ...(draft as OpenRevision),
            status: 'draft',
            draftVersion: (draft as OpenRevision).draftVersion + 1,
            rejection: reason ? { reason, by: server.userId, at: '2026-12-10T10:00:00.000Z' } : null
        }
        return json(200, { status: 'draft', withdrawn: reason === undefined })
    }

    if (url === '/api/v1/projects/web/export' && method === 'POST') {
        const answer = server.exportAnswer
        const held = server.holdExport

        if (held) {
            server.holdExport = null
            return held.then(() => json(200, answer ?? {}, { 'x-grant-revision': '3' }))
        }

        return answer && 'status' in answer && typeof answer.status === 'number'
            ? json(answer.status, (answer as Problem).body)
            : json(200, answer ?? {}, { 'x-grant-revision': String(server.published?.number ?? 1) })
    }

    if (url.startsWith('/api/v1/projects/web/releases?') && method === 'GET') {
        // As the server filters and pages them: a cursor here is the index of the next release.
        const query = new URL(url, 'https://grant.test').searchParams
        const statuses = query.get('status')?.split(',')
        const known = ['building', 'ready', 'failed', 'superseded', 'withdrawn']

        if (statuses?.some((status) => !known.includes(status))) {
            return json(422, {
                code: 'validation.failed',
                detail: `Change Status (One or more of ${known.join(', ')}, separated by commas), then list again.`
            })
        }

        const search = query.get('q')?.toLowerCase()
        const matching = server.releases.filter(
            (release) =>
                (!query.has('type') || release.type === query.get('type')) &&
                (!statuses || statuses.includes(release.status)) &&
                (!search || release.tag.toLowerCase().includes(search))
        )
        const from = Number(query.get('cursor') ?? 0)
        const limit = Math.min(Number(query.get('limit')), server.pageSize ?? Number.POSITIVE_INFINITY)
        const next = from + limit

        return json(200, {
            // A release says nowhere unless a test says where it ran.
            items: matching.slice(from, next).map((release) => ({ ran: NEVER_RAN, ...release })),
            nextCursor: next < matching.length ? String(next) : null
        })
    }

    // A release with nothing to press and no run yet; the tests of those parts answer these themselves.
    if (url.startsWith('/api/v1/releases/') && url.endsWith('/actions')) {
        return json(200, { releaseRevision: 1, configRevisionId: 'r-0', places: [], incomplete: null })
    }

    if (url.startsWith('/api/v1/runs?')) return json(200, { items: [], nextCursor: null })
    if (url.endsWith('/runs/filters')) return json(200, { requesters: { items: [], more: false } })

    if (url.startsWith('/api/v1/releases/') && method === 'GET') {
        const id = decodeURIComponent(url.slice('/api/v1/releases/'.length))
        const answer = () => {
            const release = server.releases.find((each) => each.id === id)

            return release
                ? json(200, {
                      release,
                      changes: server.releaseChanges[id] ?? [],
                      project: server.projects.find((project) => project.id === release.projectId),
                      events: (server.releaseEvents[id] ?? []).slice(-50),
                      olderEvents: (server.releaseEvents[id] ?? []).length > 50
                  })
                : json(404, { code: 'not_found', detail: 'There is no such release in this organization.' })
        }

        return server.holdReleaseGet ? server.holdReleaseGet.then(answer) : answer()
    }

    if (url.startsWith('/api/v1/projects/typo/')) {
        return json(404, { code: 'not_found', detail: 'There is no project typo in this organization.' })
    }

    return json(404, {})
}

export let container: HTMLDivElement
let root: Root
export let queries: QueryClient
/** Resolves once the running test is over, and what resolves it. */
let testOver: Promise<void>
let endTest: () => void
/** The wait whose `act` scope may still be open. */
let waiting: Promise<void> = Promise.resolve()

/** What the pages of the builder are given, for a test to change the draft as they do. */
export const builder = { current: null as Builder | null }

/** Stands for a page of the builder: one field of the draft, changed as those pages change it. */
function BuilderProbe() {
    builder.current = useBuilder()
    const { document: draft, canEdit, edit } = builder.current
    const at = ['project', 'name']

    return (
        <input
            aria-label="Project name"
            value={String(valueAt(draft, at) ?? '')}
            disabled={!canEdit}
            onChange={(event) => edit(at, event.target.value)}
        />
    )
}

/** `framed`: inside the menu of the app, for a test that moves about by it. */
export async function render(path: string, framed = false, prime?: (client: QueryClient) => void) {
    const page = container
    // Had before it is drawn, so that no test depends on how soon the chunk comes.
    await actionRulesChunk.ask()
    await auditChunk.ask()
    const rootRoute = createRootRoute(framed ? { component: Frame } : {})
    const configure = createRoute({
        getParentRoute: () => rootRoute,
        path: '/projects/$project/configure',
        component: ConfigureLayout
    })
    const router = createRouter({
        parseSearch: parsePlainSearch,
        stringifySearch: stringifyPlainSearch,
        routeTree: rootRoute.addChildren([
            createRoute({ getParentRoute: () => rootRoute, path: '/', component: Home }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/organizations',
                component: Organizations
            }),
            createRoute({ getParentRoute: () => rootRoute, path: '/login', component: () => 'login' }),
            createRoute({ getParentRoute: () => rootRoute, path: '/projects', component: Projects }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/import',
                validateSearch: readImportSearch,
                component: ImportProject
            }),
            createRoute({ getParentRoute: () => rootRoute, path: '/connections', component: Connections }),
            createRoute({ getParentRoute: () => rootRoute, path: '/members', component: Members }),
            createRoute({ getParentRoute: () => rootRoute, path: '/tokens', component: Tokens }),
            createRoute({ getParentRoute: () => rootRoute, path: '/account/passkeys', component: Passkeys }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/connections/new',
                component: NewConnection
            }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/connections/$connection',
                component: ConnectionPage
            }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/gate',
                component: () => (
                    <OrgGate title="Gate" permission="project.publish">
                        {() => 'inside'}
                    </OrgGate>
                )
            }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/projects/$project',
                component: ProjectConfig
            }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/projects/$project/releases',
                validateSearch: readReleaseSearch,
                component: Releases
            }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/projects/$project/releases/new',
                component: CreateRelease
            }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/projects/$project/releases/$releaseId',
                validateSearch: readReleasePress,
                component: Release
            }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/projects/$project/runs',
                validateSearch: readRunSearch,
                component: Runs
            }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/projects/$project/runs/$number',
                validateSearch: readRunPageSearch,
                component: Run
            }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/projects/$project/export',
                component: ExportProject
            }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/audit',
                validateSearch: readAuditSearch,
                component: AuditOrganizationPage
            }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/projects/$project/audit',
                validateSearch: readProjectAuditSearch,
                component: AuditProjectPage
            }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/projects/$project/access',
                component: ProjectAccess
            }),
            configure.addChildren([
                createRoute({ getParentRoute: () => configure, path: '/', component: ConfigureIndex }),
                createRoute({ getParentRoute: () => configure, path: 'probe', component: BuilderProbe }),
                createRoute({
                    getParentRoute: () => configure,
                    path: 'environments',
                    component: ProjectEnvironments
                }),
                createRoute({ getParentRoute: () => configure, path: 'actions', component: ProjectActions }),
                createRoute({
                    getParentRoute: () => configure,
                    path: 'actions/$action',
                    validateSearch: readActionSearch,
                    component: ProjectAction
                }),
                createRoute({
                    getParentRoute: () => configure,
                    path: 'release-types',
                    component: ProjectReleaseTypes
                }),
                createRoute({
                    getParentRoute: () => configure,
                    path: 'release-types/$type',
                    validateSearch: readAt,
                    component: ProjectReleaseType
                }),
                createRoute({
                    getParentRoute: () => configure,
                    path: 'cards',
                    validateSearch: readCardsAt,
                    component: ProjectCards
                }),
                createRoute({ getParentRoute: () => configure, path: 'rules', component: ProjectRules }),
                createRoute({
                    getParentRoute: () => configure,
                    path: 'variables',
                    component: ProjectVariables
                }),
                createRoute({
                    getParentRoute: () => configure,
                    path: 'rules/$rule',
                    validateSearch: readAt,
                    component: ProjectRule
                }),
                createRoute({ getParentRoute: () => configure, path: 'channels', component: ProjectChannels })
            ])
        ]),
        history: createMemoryHistory({ initialEntries: [path] })
    })
    // As the app runs them, without waiting between tries.
    queries = createQueryClient({ retryDelay: 0 })
    prime?.(queries)

    await act(async () => {
        root.render(
            <QueryClientProvider client={queries}>
                <RouterProvider router={router} />
            </QueryClientProvider>
        )
    })
    await settle(page)

    return router
}

/** As a reload does: what was drawn is gone with all it held, and the next `render` starts anew. */
export async function closePage() {
    await act(async () => root.unmount())
    container.remove()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
}

/** Stops a helper whose test is over: Vitest does not cancel a test that ran out of time. */
function stillOn(page: HTMLDivElement) {
    if (!page.isConnected) {
        throw new Error('This test is over: its page is gone.')
    }
}

/**
 * Waits inside `act`, so that React has done what the wait brought about by the time this returns. The wait
 * also ends with its test: a scope still held by a test that ran out of time would overlap the next test's,
 * and React would then render nothing for the rest of the file.
 */
export async function waitInAct(wait: () => unknown, page = container) {
    stillOn(page)
    const over = testOver
    waiting = (async () => {
        await act(async () => {
            await Promise.race([wait(), over])
        })
    })()
    await waiting
    stillOn(page)
}

/** Each helper passes the page it started on: a test that is over must not go on to the next one's. */
export async function settle(page = container) {
    for (let round = 0; round < 10; round += 1) {
        await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 5)), page)
    }
}

export const button = (label: string) =>
    [...container.querySelectorAll('button')].find((element) => element.textContent === label) as
        | HTMLButtonElement
        | undefined

export async function press(label: string) {
    const page = container
    const target = button(label)

    if (!target) {
        throw new Error(`No button "${label}" in: ${container.textContent}`)
    }

    await act(async () => target.click())
    await settle(page)
}

/** Types into a field as a person would, so React sees the change. */
export async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const page = container
    await act(async () => {
        const prototype =
            field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype

        Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, value)
        field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    stillOn(page)
}

export const editor = () =>
    container.querySelector('textarea[aria-label="Configuration document"]') as HTMLTextAreaElement
export const sent = (method: string, suffix: string) =>
    server.requests.filter((request) => request.method === method && request.url.endsWith(suffix))

export const draftAt = (draftVersion: number, document: unknown = { v: draftVersion }): OpenRevision => ({
    id: 'r-1',
    status: 'draft',
    draftVersion,
    document,
    editors: ['u-owner'],
    rejection: null,
    changeSummary: null,
    baseRevisionId: null
})
export const alert = () => container.querySelector('[role="alert"]')?.textContent ?? ''
export const refetchDraft = async () => {
    const page = container
    await act(async () => {
        void queries.invalidateQueries({ queryKey: ['draft'] })
    })
    await settle(page)
}

export const refetchRevisions = async () => {
    const page = container
    await act(async () => {
        void queries.refetchQueries({ queryKey: ['revision-history'] })
    })
    await settle(page)
}

/**
 * A document as publishing stores it: parsed, so that every default is written out, which is what the next
 * draft starts from.
 */
export function asStored(document: unknown) {
    const { config, issues } = parseConfig(document)
    if (!config) throw new Error(`Not a configuration: ${issues.map((issue) => issue.message).join('; ')}`)

    return config
}

/** Gives each test of the calling file a fresh scripted server and page. */
export function scriptedPages() {
    beforeEach(() => {
        Object.assign(server, {
            userId: 'u-owner',
            signOut: 200,
            projectPermissions: [],
            members: [],
            membersStatus: 200,
            permissions: ['project.create', 'project.configure', 'project.publish'],
            projects: [{ id: 'p-1', slug: 'web', name: 'Web' }],
            overviewNeeds: { status: 200, body: { items: [], more: false } },
            overviewRunning: { status: 200, body: { items: [], more: false } },
            overviewEnvironments: { status: 200, body: { items: [], nextCursor: null } },
            published: null,
            revisions: [],
            historyProblem: null,
            tagTest: null,
            routeTest: null,
            channelTest: null,
            documentProblem: null,
            accessProblem: null,
            draft: null,
            check: { valid: true, errors: [], warnings: [] },
            ruleTest: null,
            publish: 'published',
            stripEtag: false,
            proxyEtag: null,
            approve: 'published',
            createProblem: null,
            importCheck: null,
            holdImportChecks: [],
            templates: [],
            templateExports: {},
            templateListProblem: null,

            templateProblem: null,

            guardrails: defaultGuardrails(),
            setupChecklist: doneChecklist(),
            setupChecklistWorkflow: null,
            setupChecklistProblem: null,

            connections: [],
            connectorKinds: [],
            localExecutors: [],
            lookups: {},
            connectionProblem: null,
            holdConnectionWrite: null,
            projectSecrets: null,
            projectSecretsDown: false,
            holdProjectSecrets: null,
            projectSecretProblem: null,
            connectionsDown: false,
            connectionReadDown: false,
            kindsDown: false,
            holdConnectionGet: null,
            connectionTest: testedOk,
            importProblem: null,
            importFindings: null,
            projectsStatus: 200,
            archiveProblem: null,
            holdArchive: null,
            releaseProblem: null,
            releaseMade: null,
            holdRelease: null,
            holdReleaseGet: null,
            gone: false,
            renamedTo: null,
            holdCheck: null,
            afterPublish: null,
            configFailures: 0,
            holdConfigGet: null,
            holdDocumentGet: null,
            holdHistoryGet: null,
            once: null,
            inOrganization: true,
            me: 'ok',
            working: 'o-1',
            memberOf: ['o-1', 'o-2'],
            passkey: false,
            holdDraftGet: null,
            holdSave: null,
            draftMoving: null,
            exportAnswer: null,
            holdExport: null,
            holdAccessGet: null,
            projectAccess: [],
            projectAccessProblem: null,
            projectAccessWriteProblem: null,
            holdProjectAccessWrite: null,
            projectPersonProblem: null,
            audit: [],
            auditPageSize: null,
            auditFailures: 0,
            auditProblem: null,
            holdAudit: null,
            releases: [],
            pageSize: null,
            releaseEvents: {},
            releaseChanges: {},
            requests: []
        })
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string, init?: RequestInit) => respond(url, init))
        )
        ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
        container = document.createElement('div')
        document.body.append(container)
        root = createRoot(container)
        testOver = new Promise((resolve) => {
            endTest = resolve
        })
    })

    afterEach(async () => {
        // First the page goes, so that what is left of a test that ran out of time goes no further. Then the
        // `act` scope it may still hold is closed, before the next test opens one.
        container.remove()
        endTest()
        await waiting.catch(() => {})
        act(() => root.unmount())
        vi.unstubAllGlobals()
    })
}
