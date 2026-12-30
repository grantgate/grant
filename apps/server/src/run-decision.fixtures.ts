// SPDX-License-Identifier: Apache-2.0
// For tests of decisions on waiting runs: a real SQLite store with one project, an approval-gated action and
// a ready release. Runs are started through POST /api/v1/runs, as in production.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    diffConfig,
    documentHash,
    type ProjectConfig,
    type ProjectRole,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { parseVersion, type RunApprovalDecision, uuidv7Generator, versionSortKey } from '@grantgate/core'
import { openSqlite, type RunCompletion } from '@grantgate/db'
import type { Words } from '@grantgate/words'
import { untold } from '@grantgate/words/testing'
import { expect } from 'vitest'
import type { AppOptions } from './app.ts'
import { fakeAuth, type Person } from './auth.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import { evaluateRunDecision } from './run-decision.ts'

export type Store = ReturnType<typeof openSqlite>

export const BASE = 'https://grant.test'
export const COMMENT = 'Private: checks failed'
export const ids = uuidv7Generator({ now: () => new Date() })
export const orgId = ids.next()
export const scope = { orgId }
export const oneApproval = { approvals: { required: 1 } }
const action = {
    id: 'ship',
    label: 'Ship',
    availability: { releaseTypes: ['web'], environments: ['staging'] },
    executor: { kind: 'manual.checklist' }
}

export let store: Store
/** The app's clock. Decision writes judge time by the database's own, so it starts beside that one. */
export let requestTime: Date
export const clock = { now: () => requestTime }
export let people: Map<string, Person>
export let sessions: Map<string, { id: string; at: Date }>
export let projectId: string
export let releaseId: string
export let rev: string
export let requester: string
export let approver: string
let dir: string
let starter: ReturnType<typeof createApp>

// biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect-specific auth database as unknown.
const authDb = () => store.authDatabase.db as any
export const exec = (text: string, ...args: unknown[]) =>
    authDb()
        .$client.prepare(text)
        .run(...args)
export const rows = (text: string) => authDb().$client.prepare(text).all() as Record<string, unknown>[]
export const votes = () => rows('SELECT * FROM approval ORDER BY rowid')
const table = (name: string) => store.authDatabase.schema[name] as never
const expiry = (at: Date) => new Date(at.getTime() + 3_600_000)

/** A signed-in member whose session began at `at` and lasts an hour. */
export function person(role: string, { org = orgId, at = requestTime, id = ids.next() } = {}) {
    const session = ids.next()
    const stamps = { createdAt: at, updatedAt: at }
    const insert = (name: string, values: object) =>
        authDb().insert(table(name)).values(values).onConflictDoNothing().run()
    insert('auth_organization', { id: org, name: 'Acme', slug: org, createdAt: at })
    insert('auth_user', { id, name: 'A', email: `${id}@acme.test`, ...stamps })
    insert('auth_member', { id: ids.next(), organizationId: org, userId: id, role, createdAt: at })
    insert('auth_session', {
        id: session,
        userId: id,
        token: session,
        activeOrganizationId: org,
        expiresAt: expiry(at),
        ...stamps
    })
    sessions.set(id, { id: session, at })
    people.set(id, { id, active: org, roles: { [org]: role } })
    return id
}

export const grant = (userId: string, roles: ProjectRole[], expiresAt: Date | null = null) =>
    store.setProjectRoles(scope, {
        projectId,
        userId,
        roles,
        expiresAt,
        ids: roles.map(() => ids.next()),
        by: 'admin',
        now: requestTime
    })

function auth() {
    const fake = fakeAuth(people)
    return {
        ...fake,
        async getSession(headers: Headers) {
            const read = await fake.getSession(headers)
            const held = read.session && sessions.get(read.session.user.id)
            if (read.session && held) {
                // A passkey sign-in, unless the person's was with a provider.
                const passkeyAt = read.session.session.passkeyAt && held.at
                Object.assign(read.session.session, { id: held.id, createdAt: held.at, passkeyAt })
                read.session.session.expiresAt = expiry(held.at)
            }
            return read
        }
    }
}

export const appFor = (
    routes: Partial<NonNullable<AppOptions['identity']>>,
    options: Partial<AppOptions> = {}
) =>
    createApp({
        version: 'test',
        baseUrl: BASE,
        ...options,
        identity: {
            auth: auth(),
            providers: [],
            passkey: false,
            setup: { setup: store, tokens: {} as never, clock, ids },
            ...routes
        }
    })

export async function publish(
    patch: {
        action?: object
        environment?: object
        project?: object
        rules?: object[]
        channels?: object[]
        routing?: object[]
        cards?: object[]
        /** More of them beside the one there always is. */
        environments?: object[]
        actions?: object[]
    } = {}
) {
    const { config, issues } = parseConfig({
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web', ...patch.project },
        environments: [
            { id: 'staging', name: 'Staging', ...patch.environment },
            ...(patch.environments ?? [])
        ],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ],
        actions: [{ ...action, guards: oneApproval, ...patch.action }, ...(patch.actions ?? [])],
        rules: patch.rules ?? [],
        channels: patch.channels ?? [],
        routing: patch.routing ?? [],
        cards: patch.cards ?? []
    })
    if (!config) throw new Error(JSON.stringify(issues))
    const id = ids.next()
    const now = requestTime
    await store.openDraft({
        id,
        orgId,
        projectId,
        baseRevisionId: rev || null,
        document: config,
        schemaVersion: SCHEMA_VERSION,
        authorId: 'publisher',
        now
    })
    await publishDraft(id, config)
}

/** Publishes the draft `id`, saved once, whose document is `config`. */
export async function publishDraft(id: string, config: ProjectConfig) {
    const now = requestTime
    const published = await store.publish({
        id,
        expectedStatus: 'draft',
        expectedVersion: 1,
        document: config,
        documentHash: await documentHash(config),
        schemaVersion: SCHEMA_VERSION,
        changeSummary: summarizeChanges(diffConfig({}, config), undefined, config),
        projections: projectConfig(config),
        project: config.project,
        publishedBy: 'reviewer',
        now
    })
    expect(published).toMatchObject({ published: true })
    rev = id
}

/** Refusals that stay in English, each with its reason. */
const WITHOUT_WORDS = [
    // Before anyone is known to read it.
    'auth.unauthenticated',
    // What every route of an organization answers, not only these: another site, or no membership.
    'auth.forbidden',
    'auth.no_organization',
    // Says why in the server's own words.
    'auth.passkey_unavailable',
    // Only of a request that no page sends.
    'validation.failed',
    'request.too_large'
]

export const post = (
    app: ReturnType<typeof createApp>,
    user: string | undefined,
    path: string,
    body: unknown,
    headers: Record<string, string> = {}
) => {
    const answered = app.request(`${BASE}/api/v1/runs${path}`, {
        method: 'POST',
        headers: {
            origin: BASE,
            'content-type': 'application/json',
            ...(user && { cookie: `__Host-grant_session=${user}` }),
            ...headers
        },
        body: typeof body === 'string' || body instanceof ReadableStream ? body : JSON.stringify(body),
        // Node asks for it with a body that is a stream.
        ...(body instanceof ReadableStream && { duplex: 'half' })
    } as RequestInit)

    // A refusal to approve, reject or cancel is read by a person in their language, and says no more there.
    return Promise.resolve(answered).then(async (response) => {
        if (/\/(approve|reject|cancel)$/.test(path) && !response.ok) {
            const problem = (await response.clone().json()) as { code: string; words?: Words }
            if (problem.words) expect(untold(problem)).toEqual([])
            else expect(WITHOUT_WORDS).toContain(problem.code)
        }

        return response
    })
}

export const answer = async (response: Response | Promise<Response>) => {
    const read = await response
    return { http: read.status, ...((await read.json()) as { code?: string; run?: { id: string } }) }
}

export const start = (by = requester, body: object = {}) =>
    post(
        starter,
        by,
        '',
        { releaseId, releaseRevision: 1, rev, actionId: 'ship', environmentId: 'staging', ...body },
        { 'idempotency-key': ids.next(), 'x-grant-confirm': 'yes' }
    )

export async function waiting(by = requester) {
    const started = await answer(start(by))
    expect(started).toMatchObject({ http: 201, run: { status: 'awaiting_approval' } })
    return started.run?.id as string
}

/** Judge as the routes do, with the reads in `override` in place of the store's. */
export async function evaluate(
    user: string,
    runId: string,
    decision: RunApprovalDecision = 'rejected',
    override: Partial<Store> = {}
) {
    const { session } = await auth().getSession(new Headers({ cookie: `__Host-grant_session=${user}` }))
    if (!session) throw new Error('test user must have a session')
    const orgId = people.get(user)?.active as string
    return evaluateRunDecision(
        { store: { ...store, ...override }, clock, ids },
        { orgId, session, orgRole: '', permissions: new Set<never>() },
        runId,
        { decision, comment: decision === 'rejected' ? COMMENT : null }
    )
}

/** An approval short of the quorum, recorded from the same evaluation. */
export async function approve(user: string, runId: string) {
    const judged = await evaluate(user, runId, 'approved')
    if (judged.kind !== 'ready' || judged.status !== 'awaiting_approval') throw new Error(judged.kind)
    const { evidence, approvals } = judged
    expect(await store.commitRunApproval(scope, { ...evidence, approvals })).toBe(true)
}

/** `write` in place of whichever store write the route calls, with true standing for "recorded". */
export const intercept = (write: (real: () => Promise<boolean>) => Promise<boolean>): Partial<Store> => ({
    commitRunRejection: (org, input) => write(() => store.commitRunRejection(org, input)),
    commitRunApproval: (org, input) => write(() => store.commitRunApproval(org, input)),
    completeRunApproval: async (org, input) => {
        // The evaluated window ends with its minute. Widened, so that a write counted here cannot miss it.
        const timeWindow = { ...input.timeWindow, until: input.timeWindow.until + 60_000 }
        let unrecorded: RunCompletion = 'stale'
        const real = async () => {
            const completion = await store.completeRunApproval(org, { ...input, timeWindow })
            if (completion !== 'recorded') unrecorded = completion
            return completion === 'recorded'
        }
        return (await write(real)) ? 'recorded' : unrecorded
    }
})

export async function setUp() {
    dir = mkdtempSync(join(tmpdir(), 'grant-decision-'))
    store = openSqlite(join(dir, 'grant.db'))
    requestTime = new Date(Date.now() - 1000)
    people = new Map()
    sessions = new Map()
    starter = appFor({ runStart: { store, clock, ids } })
    projectId = ids.next()
    releaseId = ids.next()
    rev = ''
    const now = requestTime
    await store.createProject({ id: projectId, orgId, slug: 'web', name: 'Web', now })
    requester = person('owner')
    approver = person('admin')
    await publish()
    const version = parseVersion('v1.2.0', { scheme: 'semver' })
    if (!version) throw new Error('test tag is not valid semver')
    await store.createRelease(
        {
            id: releaseId,
            orgId,
            projectId,
            releaseTypeId: 'web',
            tag: 'v1.2.0',
            version,
            versionSort: versionSortKey(version, now),
            commitSha: null,
            ref: null,
            url: null,
            status: 'ready',
            source: 'api',
            fields: {},
            revision: 1,
            configRevisionId: rev,
            announcedBy: 'token:ci',
            readyAt: now,
            createdAt: now
        },
        { events: [], jobs: [] }
    )
}

export async function tearDown() {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
}
