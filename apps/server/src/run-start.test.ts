// SPDX-License-Identifier: Apache-2.0

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    diffConfig,
    documentHash,
    parseConfig,
    projectConfig,
    RUN_NAMES,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { parseVersion, uuidv7Generator, versionSortKey } from '@grantgate/core'
import { openSqlite } from '@grantgate/db'
import type { Words } from '@grantgate/words'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeAuth, heldBack, type Person } from './auth.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import { asIfSent } from './rate-limit.fixtures.ts'
import { readRunDispatchSnapshot } from './run-dispatch-snapshot.ts'
import { budget, COSTLY } from './work-budget.fixtures.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

vi.mock('@grantgate/core', async (original) =>
    (await import('./work-budget.fixtures.ts')).budgetedCore(original)
)

type Store = ReturnType<typeof openSqlite>

const BASE = 'https://grant.test'
// The write judges sessions and approval deadlines by the database's clock, so the app's starts beside it.
const wholeSecond = () => new Date(Math.floor(Date.now() / 1000) * 1000)
let now = wholeSecond()
const later = (ms: number) => new Date(now.getTime() + ms).toISOString()
let requestTime = now
const clock = { now: () => requestTime }
const ids = uuidv7Generator(clock)
const orgId = ids.next()
const scope = { orgId }

const action = {
    id: 'ship',
    label: 'Ship',
    availability: { releaseTypes: ['web'], environments: ['staging'] },
    executor: { kind: 'manual.checklist' }
}
const env = { id: 'staging', name: 'Staging' }
const operation = (outcomes: Record<string, unknown>, when = 'true') => ({
    id: 'gate',
    name: 'Gate',
    when,
    // biome-ignore lint/suspicious/noThenProperty: Canonical config field; a rule is not a promise.
    then: outcomes,
    reason: 'Release rule'
})

let dir: string
let store: Store
let app: ReturnType<typeof createApp>
let people: Map<string, Person>
let sessionIds: Map<string, string>
let projectId: string
let releaseId: string
let rev: string
let sessionAt: Date
let sessionExpiry: Date

function authTable(name: string) {
    return store.authDatabase.schema[name] as never
}

// biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect-specific auth database as unknown.
const authDb = () => store.authDatabase.db as any

// Anchor only replay-expiry fixtures to the DB clock. Advancing the route clock never advances SQLite.
function pastApprovalDeadline() {
    const dbNow = Date.parse(
        authDb().$client.prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS at").get().at
    )
    requestTime = new Date(dbNow - 120_000)
    sessionAt = requestTime
    sessionExpiry = new Date(dbNow + 3_600_000)
    return new Date(requestTime.getTime() + 60_000)
}

/** Puts the approval deadline of a waiting run behind the database's clock, which no sweep has met. */
function overdue(runId: string) {
    authDb()
        .$client.prepare('UPDATE run SET expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1000).toISOString(), runId)
}

function person(role: string, org = orgId) {
    const id = ids.next()
    const db = authDb()
    const sessionId = ids.next()
    db.insert(authTable('auth_organization'))
        .values({ id: org, name: 'Acme', slug: org, createdAt: now })
        .onConflictDoNothing()
        .run()
    db.insert(authTable('auth_user'))
        .values({ id, name: 'A', email: `${id}@acme.test`, createdAt: now, updatedAt: now })
        .run()
    db.insert(authTable('auth_member'))
        .values({ id: ids.next(), organizationId: org, userId: id, role, createdAt: now })
        .run()
    db.insert(authTable('auth_session'))
        .values({
            id: sessionId,
            userId: id,
            token: `session-${sessionId}`,
            activeOrganizationId: org,
            createdAt: sessionAt,
            updatedAt: sessionAt,
            expiresAt: sessionExpiry
        })
        .run()
    sessionIds.set(id, sessionId)
    people.set(id, { id, active: org, roles: { [org]: role } })
    return id
}

function build(overrides: Partial<Store> = {}, log?: { error(message: string): void }) {
    const auth = fakeAuth(
        people,
        () => sessionAt,
        () => sessionExpiry
    )
    return createApp({
        version: 'test',
        baseUrl: BASE,
        identity: {
            auth: {
                ...auth,
                async getSession(headers) {
                    const read = await auth.getSession(headers)
                    if (read.session)
                        read.session.session.id = sessionIds.get(read.session.user.id) ?? 'unknown'
                    return read
                }
            },
            providers: [],
            passkey: false,
            setup: {
                setup: store,
                tokens: {
                    issue: async () => ({ token: '', hash: '' }),
                    isWellFormed: () => false,
                    hash: async () => '',
                    verify: async () => false
                },
                clock,
                ids
            },
            runStart: { store: { ...store, ...overrides }, clock, ids, log }
        }
    })
}

async function publish(
    options: {
        slug?: string
        action?: object
        environment?: object
        rules?: unknown[]
        extraReleaseTypes?: object[]
        extraEnvironments?: object[]
    } = {}
) {
    const result = parseConfig({
        schemaVersion: SCHEMA_VERSION,
        project: { slug: options.slug ?? 'web', name: 'Web' },
        environments: [{ ...env, ...options.environment }, ...(options.extraEnvironments ?? [])],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } }
            },
            ...(options.extraReleaseTypes ?? [])
        ],
        actions: [{ ...action, ...options.action }],
        rules: options.rules ?? []
    })
    const config = result.config
    if (!config) throw new Error(JSON.stringify(result.issues))
    const id = ids.next()
    const draft = await store.openDraft({
        id,
        orgId,
        projectId,
        baseRevisionId: rev || null,
        document: config,
        schemaVersion: SCHEMA_VERSION,
        authorId: 'publisher',
        now
    })
    expect(draft.created).toBe(true)
    expect(
        await store.publish({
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
    ).toMatchObject({ published: true })
    rev = id
}

/**
 * The refusals without an id: those the run form words itself (a lock, the rerun policy, confirming and the
 * passkey), those only a program can meet, and what every route refuses a session or a role with.
 */
const WITHOUT_WORDS = [
    'auth.passkey_required',
    'auth.step_up_required',
    'auth.unauthenticated',
    'idempotency.mismatch',
    'run.confirm_required',
    'run.lock_conflict',
    'run.rerun_not_allowed',
    // Only of a body that no page sends: a reason and inputs are named.
    'validation.failed'
]

function start(
    user?: string,
    patch: object = {},
    headers: Record<string, string> = {},
    signal?: AbortSignal
) {
    const answered = app.request(`${BASE}/api/v1/runs`, {
        method: 'POST',
        signal,
        headers: {
            origin: BASE,
            'content-type': 'application/json',
            'idempotency-key': ids.next(),
            ...(user && { cookie: `__Host-grant_session=${user}` }),
            ...headers
        },
        body: JSON.stringify({
            releaseId,
            releaseRevision: 1,
            rev,
            actionId: 'ship',
            environmentId: 'staging',
            ...patch
        })
    })

    // Every refusal of these tests: a person reads it in their language, and it says no more than the English.
    return Promise.resolve(answered).then(async (response) => {
        if (!response.ok) {
            const problem = (await response.clone().json()) as { code: string; words?: Words }
            if (problem.words) expect(untold(problem)).toEqual([])
            else expect(WITHOUT_WORDS).toContain(problem.code)
        }

        return response
    })
}

const json = (response: Response) =>
    response.json() as Promise<{ code?: string; run: { id: string; status: string } }>

beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'grant-start-'))
    store = openSqlite(join(dir, 'grant.db'))
    now = wholeSecond()
    requestTime = now
    sessionAt = now
    sessionExpiry = new Date(now.getTime() + 86_400_000)
    people = new Map()
    sessionIds = new Map()
    app = build()
    projectId = ids.next()
    rev = ''
    await store.createProject({ id: projectId, orgId, slug: 'web', name: 'Web', now })
    await publish()
    releaseId = ids.next()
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
})

afterEach(async () => {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
})

describe('what a run keeps of its release', () => {
    it('keeps what a card shows: the commit, the ref, no link with a password, and no hidden field', async () => {
        await publish({
            action: { availability: { releaseTypes: ['web', 'app'], environments: ['staging'] } },
            extraReleaseTypes: [
                {
                    id: 'app',
                    name: 'App',
                    detection: { sources: [{ kind: 'api' }] },
                    matching: { tagPattern: { value: 'app-*' } },
                    fields: [
                        { key: 'image', label: 'Image', type: 'text' },
                        { key: 'internal', label: 'Internal', type: 'text', showOnCard: false }
                    ]
                }
            ]
        })
        const id = ids.next()
        const version = parseVersion('v1.3.0', { scheme: 'semver' })
        if (!version) throw new Error('test tag is not valid semver')
        await store.createRelease(
            {
                id,
                orgId,
                projectId,
                releaseTypeId: 'app',
                tag: 'app-1.3.0',
                version,
                versionSort: versionSortKey(version, now),
                commitSha: 'a'.repeat(40),
                ref: 'refs/heads/main',
                url: 'https://ci:hunter2@acme.test/builds/1',
                status: 'ready',
                source: 'api',
                fields: { image: 'web:1', internal: 'for the build only' },
                authors: [{ name: 'Ann', login: 'ann', commits: 2 }],
                buildUrl: 'https://ci.acme.test/builds/1',
                changes: [
                    {
                        sha: 'b'.repeat(40),
                        message: 'Fix checkout',
                        authorName: 'Ann',
                        authorLogin: 'ann',
                        prNumber: 7,
                        prUrl: 'https://git.acme.test/pull/7',
                        issueKeys: ['WEB-1'],
                        committedAt: now
                    }
                ],
                changesCount: 3,
                revision: 1,
                configRevisionId: rev,
                announcedBy: 'token:ci',
                readyAt: now,
                createdAt: now
            },
            { events: [], jobs: [] }
        )

        const response = await start(person('owner'), { releaseId: id })

        expect(response.status).toBe(201)
        const { run } = await json(response)
        expect((await store.getRunAdmission(scope, run.id))?.releaseSnapshot).toEqual({
            v: 1,
            commitSha: 'a'.repeat(40),
            ref: 'refs/heads/main',
            url: null,
            fields: { image: 'web:1' },
            authors: [{ name: 'Ann', login: 'ann', commits: 2 }],
            buildUrl: 'https://ci.acme.test/builds/1',
            changes: [
                {
                    sha: 'b'.repeat(40),
                    message: 'Fix checkout',
                    authorName: 'Ann',
                    prNumber: 7,
                    issueKeys: ['WEB-1']
                }
            ],
            changesCount: 3,
            linksWithheld: ['url']
        })
    })
})

describe('run dispatch snapshot', () => {
    it('resolves the stored target, inputs, and revision after another config is published', async () => {
        await publish({ action: { inputs: [{ key: 'notes', label: 'Notes', type: 'text' }] } })
        const admittedRevision = rev
        const response = await start(person('owner'), { inputs: { notes: 'Original request' } })
        expect(response.status).toBe(201)
        const { run } = await json(response)
        await publish({ action: { label: 'New caption' }, environment: { name: 'New staging' } })
        expect(rev).not.toBe(admittedRevision)
        expect(await store.getRevision(admittedRevision)).toMatchObject({ status: 'superseded' })
        expect(await readRunDispatchSnapshot(store, scope, run.id)).toMatchObject({
            admission: {
                projectId,
                releaseId,
                configRevisionId: admittedRevision,
                releaseRevision: 1,
                inputs: { notes: 'Original request' },
                dispatchAt: new Date(now.getTime() + 5000)
            },
            action: { id: 'ship', label: 'Ship' },
            environment: { id: 'staging', name: 'Staging' }
        })
        expect(await readRunDispatchSnapshot(store, { orgId: ids.next() }, run.id)).toBeUndefined()
    })

    // Publishing refuses a name these lack (core condition-names.ts), so they must hold no other.
    it('gives the visibleWhen of an input no name of actor, action or inputs that publishing lacks', async () => {
        const namespaces = {
            actor: Object.keys((RUN_NAMES.actor as { keys: object }).keys),
            action: Object.keys((RUN_NAMES.action as { keys: object }).keys),
            inputs: ['actor', 'not_actor', 'action', 'not_action', 'inputs', 'not_inputs']
        }
        // Each is shown where it holds or where it does not: one that fails shows both.
        const inputs = Object.entries(namespaces).flatMap(([name, keys]) => {
            const closed = `${name}.all(k, k in ${JSON.stringify(keys)})`

            return [
                { key: name, label: name, type: 'text', visibleWhen: closed },
                { key: `not_${name}`, label: name, type: 'text', visibleWhen: `!${closed}` }
            ]
        })
        await publish({ action: { inputs } })

        const response = await start(person('owner'), {
            inputs: Object.fromEntries(inputs.map(({ key }) => [key, 'x']))
        })

        expect(response.status).toBe(422)
        const { errors } = (await response.json()) as { errors: Array<{ pointer: string }> }
        expect(errors.map(({ pointer }) => pointer)).toEqual(
            Object.keys(namespaces).map((name) => `/inputs/not_${name}`)
        )
    })

    it('does not store secret input keys in the admitted run', async () => {
        await publish({
            action: {
                inputs: [
                    { key: 'credential', label: 'Credential', type: 'secret', visibleWhen: 'false' },
                    { key: 'note', label: 'Note', type: 'text' },
                    { key: 'context', label: 'Context', type: 'text' }
                ]
            }
        })
        const owner = person('owner')
        expect((await start(owner, { inputs: { credential: 'not-accepted' } })).status).toBe(422)
        expect(await store.listJobs()).toEqual([])

        const response = await start(owner, { inputs: { note: 'Deploy' } })
        expect(response.status).toBe(201)
        const { run } = await json(response)
        const admission = await store.getRunAdmission(scope, run.id)
        expect(admission?.inputs).toEqual({ note: 'Deploy', context: null })
    })

    it('omits legacy secret keys using the admitted revision without changing stored inputs', async () => {
        await publish({
            action: {
                inputs: [
                    { key: 'credential', label: 'Credential', type: 'secret', visibleWhen: 'false' },
                    { key: 'note', label: 'Note', type: 'text' }
                ]
            }
        })
        const response = await start(person('owner'), { inputs: { note: 'Deploy' } })
        expect(response.status).toBe(201)
        const { run } = await json(response)
        const admission = await store.getRunAdmission(scope, run.id)
        if (!admission) throw new Error('test run has no admitted inputs')
        const legacy = { ...admission, inputs: { credential: null, note: 'Deploy' } }
        await publish({ action: { inputs: [{ key: 'credential', label: 'Credential', type: 'text' }] } })
        const snapshot = await readRunDispatchSnapshot(
            { getRunAdmission: async () => legacy, getRevision: store.getRevision },
            scope,
            run.id
        )
        expect(snapshot?.admission.inputs).toEqual({ note: 'Deploy' })
        expect(legacy.inputs).toEqual({ credential: null, note: 'Deploy' })
    })

    it('preserves a run with no environment rather than picking a configured one', async () => {
        await publish({ action: { availability: { releaseTypes: ['web'], environments: [] } } })
        const response = await start(person('owner'), { environmentId: null })
        expect(response.status).toBe(201)
        const { run } = await json(response)
        expect(await readRunDispatchSnapshot(store, scope, run.id)).toMatchObject({
            admission: { environmentId: null },
            environment: null
        })
    })

    it.each([
        ['missing', 409, 'run.invalid_config'],
        ['other_project', 409, 'run.invalid_config'],
        ['superseded', 409, 'run.stale_revision'],
        ['invalid_pointer', 409, 'run.invalid_config'],
        ['pointer_unavailable', 503, 'run.snapshot_unavailable'],
        ['missing_pointer_unavailable', 503, 'run.snapshot_unavailable'],
        ['unavailable', 503, 'run.snapshot_unavailable'],
        ['initial_publish_read_fails', 409, 'run.stale_revision']
    ])('does not queue a run if its scoped revision is %s', async (failure, status, code) => {
        const owner = person('owner')
        const key = ids.next()
        const revision = await store.getRevision(rev)
        if (!revision) throw new Error('test project has no published revision')
        const reads: Parameters<Store['getRevision']>[] = []
        let projectReads = 0
        app = build({
            getProject: async (id) => {
                if (
                    ++projectReads === 2 &&
                    ['pointer_unavailable', 'missing_pointer_unavailable'].includes(failure)
                )
                    throw new Error('test project read failure')
                return store.getProject(id)
            },
            getRevision: async (...args) => {
                reads.push(args)
                if (failure === 'unavailable') throw new Error('test revision read failure')
                if (failure === 'initial_publish_read_fails') {
                    await publish()
                    throw new Error('test revision read failure after publish')
                }
                if (failure === 'superseded') await publish()
                if (
                    failure === 'superseded' ||
                    failure === 'invalid_pointer' ||
                    failure === 'pointer_unavailable'
                )
                    return { ...revision, status: 'superseded' }
                if (failure === 'other_project') return { ...revision, projectId: ids.next() }
                return undefined
            }
        })
        const response = await start(owner, {}, { 'idempotency-key': key })
        expect(response.status).toBe(status)
        expect(await json(response)).toMatchObject({ code })
        expect(reads).toEqual([[revision.id, { orgId, projectId, exactId: true }]])
        expect(await store.findRunRequest(scope, `user:${owner}:${key}`)).toBeUndefined()
        expect(await store.listJobs()).toEqual([])
    })

    it.each([null, '0'.repeat(64)])(
        'does not queue a run with an invalid revision hash: %s',
        async (hash) => {
            const owner = person('owner')
            const key = ids.next()
            const revision = await store.getRevision(rev)
            if (!revision) throw new Error('test project has no published revision')
            app = build({ getRevision: async () => ({ ...revision, documentHash: hash }) })
            const response = await start(owner, {}, { 'idempotency-key': key })
            expect(response.status).toBe(409)
            expect(await json(response)).toMatchObject({
                code: 'run.invalid_config',
                title: 'Published configuration integrity could not be verified'
            })
            expect(await store.findRunRequest(scope, `user:${owner}:${key}`)).toBeUndefined()
            expect(await store.listJobs()).toEqual([])
        }
    )

    it('does not use an unscoped config lookup to admit a queued run', async () => {
        let unscopedReads = 0
        app = build({
            getPublished: async (id) => {
                unscopedReads++
                return store.getPublished(id)
            }
        })
        const response = await start(person('owner'))
        expect(response.status).toBe(201)
        expect(await json(response)).toMatchObject({ run: { status: 'queued' } })
        expect(unscopedReads).toBe(0)
    })

    it.each([
        'admit',
        'revision_missing',
        'revision_modified',
        'hash_modified',
        'new_revision',
        'publish_during_read',
        'publish_and_read_fails',
        'read_fails',
        'release_changes'
    ])('uses only scoped revision reads before and after the approval check: %s', async (outcome) => {
        await publish({ action: { guards: { approvals: { required: 1 } } } })
        const owner = person('owner')
        person('admin')
        const reads: Parameters<Store['getRevision']>[] = []
        const selectedRevision = rev
        const key = ids.next()
        let releaseChanged = false
        let unscopedReads = 0
        app = build({
            getReleaseSummary: async (...args) => {
                const release = await store.getReleaseSummary(...args)
                return release && releaseChanged
                    ? { ...release, rowVersion: release.rowVersion + 1 }
                    : release
            },
            listApprovalCandidates: async (...args) => {
                if (args[3] === undefined && outcome === 'new_revision') await publish()
                return store.listApprovalCandidates(...args)
            },
            getPublished: async (id) => {
                unscopedReads++
                return store.getPublished(id)
            },
            getRevision: async (...args) => {
                reads.push(args)
                if (reads.length === 2 && outcome === 'publish_during_read') await publish()
                if (reads.length === 2 && outcome === 'publish_and_read_fails') {
                    await publish()
                    throw new Error('test scoped revision read failure')
                }
                const revision = await store.getRevision(...args)
                if (reads.length === 2 && outcome === 'new_revision')
                    throw new Error('obsolete revision read')
                if (reads.length === 2 && outcome === 'read_fails')
                    throw new Error('test scoped read failure')
                if (reads.length === 2 && outcome === 'release_changes') releaseChanged = true
                if (reads.length === 2 && outcome === 'revision_missing') return undefined
                if (
                    reads.length === 2 &&
                    ['revision_modified', 'hash_modified'].includes(outcome) &&
                    revision
                ) {
                    const { config } = parseConfig(revision.document)
                    if (!config) throw new Error('test config must be valid')
                    const document = { ...config, project: { ...config.project, name: 'Changed name' } }
                    return {
                        ...revision,
                        document,
                        documentHash:
                            outcome === 'hash_modified' ? await documentHash(document) : revision.documentHash
                    }
                }
                return revision
            }
        })
        const response = await start(owner, { rev: selectedRevision }, { 'idempotency-key': key })
        expect(response.status).toBe(outcome === 'admit' ? 201 : outcome === 'read_fails' ? 503 : 409)
        expect(await json(response)).toMatchObject(
            outcome === 'admit'
                ? { run: { status: 'awaiting_approval' } }
                : {
                      code:
                          outcome === 'read_fails'
                              ? 'run.snapshot_unavailable'
                              : [
                                      'new_revision',
                                      'publish_during_read',
                                      'publish_and_read_fails',
                                      'release_changes'
                                  ].includes(outcome)
                                ? 'run.stale_revision'
                                : 'run.invalid_config'
                  }
        )
        expect(reads).toEqual(
            Array.from({ length: outcome === 'new_revision' ? 1 : 2 }, () => [
                selectedRevision,
                { orgId, projectId, exactId: true }
            ])
        )
        expect(unscopedReads).toBe(0)
        if (outcome !== 'admit')
            expect(await store.findRunRequest(scope, `user:${owner}:${key}`)).toBeUndefined()
        expect(await store.listJobs()).toEqual([])
    })

    it('looks up the exact admitted revision within the run organization and project', async () => {
        const response = await start(person('owner'))
        expect(response.status).toBe(201)
        const { run } = await json(response)
        const admission = await store.getRunAdmission(scope, run.id)
        if (!admission) throw new Error('test run has no admitted revision')
        const exactId = admission.configRevisionId.toUpperCase()
        const snapshot = await readRunDispatchSnapshot(
            {
                getRunAdmission: async () => ({ ...admission, configRevisionId: exactId }),
                getRevision: async (id, lookupScope) => {
                    expect(id).toBe(exactId)
                    expect(lookupScope).toEqual({ orgId, projectId, exactId: true })
                    // A revision not owned by that organization is not visible to a scoped lookup.
                    return undefined
                }
            },
            scope,
            run.id
        )
        expect(snapshot).toBeUndefined()
    })

    it('checks the hash before applying config defaults', async () => {
        const response = await start(person('owner'))
        expect(response.status).toBe(201)
        const { run } = await json(response)
        const revision = await store.getRevision(rev)
        const { config } = parseConfig(revision?.document)
        if (!revision || !config) throw new Error('test revision has no valid config')
        const document = { ...config, actions: [action] }
        const hash = await documentHash(document)
        expect(hash).not.toBe(revision.documentHash)
        expect(
            await readRunDispatchSnapshot(
                { ...store, getRevision: async () => ({ ...revision, document, documentHash: hash }) },
                scope,
                run.id
            )
        ).toMatchObject({ action: { id: 'ship', description: '' } })
    })

    it.each([
        'missing_revision',
        'wrong_revision',
        'other_project',
        'draft',
        'invalid_document',
        'non_finite_document',
        'changed_document',
        'missing_hash',
        'missing_action',
        'missing_environment'
    ] as const)('refuses a stored target that cannot be resolved: %s', async (problem) => {
        const response = await start(person('owner'))
        expect(response.status).toBe(201)
        const { run } = await json(response)
        const revision = await store.getRevision(rev)
        const admission = await store.getRunAdmission(scope, run.id)
        if (!revision || !admission) throw new Error('test run has no admitted revision')
        const { config } = parseConfig(revision.document)
        if (!config) throw new Error('test revision has no valid config')
        expect(
            await readRunDispatchSnapshot(
                {
                    getRunAdmission: async () => ({
                        ...admission,
                        ...(problem === 'missing_action' && { actionId: 'absent' }),
                        ...(problem === 'missing_environment' && { environmentId: 'absent' })
                    }),
                    getRevision: async () =>
                        problem === 'missing_revision'
                            ? undefined
                            : {
                                  ...revision,
                                  ...(problem === 'wrong_revision' && { id: ids.next() }),
                                  ...(problem === 'other_project' && { projectId: ids.next() }),
                                  ...(problem === 'draft' && { status: 'draft' }),
                                  ...(problem === 'invalid_document' && { document: null }),
                                  ...(problem === 'missing_hash' && { documentHash: null }),
                                  ...(problem === 'non_finite_document' && {
                                      document: {
                                          ...config,
                                          actions: [
                                              {
                                                  ...action,
                                                  executor: { ...action.executor, config: { n: Infinity } }
                                              }
                                          ]
                                      }
                                  }),
                                  ...(problem === 'changed_document' && {
                                      document: { ...config, project: { ...config.project, name: 'Changed' } }
                                  })
                              }
                },
                scope,
                run.id
            )
        ).toBeUndefined()
    })
})

describe('POST /api/v1/runs', () => {
    it('says by id that a request is too large, as a long text typed into the run form makes it', async () => {
        const answered = await start(person('owner'), { inputs: { notes: 'x'.repeat(64 * 1024) } })

        expect(answered.status).toBe(413)
        expect(await json(answered)).toMatchObject({ words: { id: 'request.too_large.run' } })
    })

    it('authenticates before parsing, scopes the release to the organization, and requires action.run', async () => {
        expect((await app.request(`${BASE}/api/v1/runs`, { method: 'POST', body: 'bad JSON' })).status).toBe(
            401
        )
        expect((await start(person('owner', ids.next()))).status).toBe(404)
        // A verified email on the action allowlist does not give the member action.run.
        await publish({ action: { guards: { run: { users: ['a@acme.test'] } } } })
        const denied = await start(person('member'))
        expect(denied.status).toBe(403)
        expect(await json(denied)).toMatchObject({ permission: 'action.run' })
        expect(await store.listJobs()).toEqual([])
    })

    it('starts nothing in an archived project, and still answers a repeat of an accepted request', async () => {
        const user = person('owner')
        const accepted = { 'idempotency-key': ids.next() }
        expect((await start(user, {}, accepted)).status).toBe(201)
        await store.setProjectArchived(orgId, projectId, true, now)

        const refused = await start(user, { environmentId: null })
        expect(refused.status).toBe(409)
        expect(await json(refused)).toMatchObject({
            code: 'project.archived',
            detail: expect.stringMatching(/is archived, so nothing can be run in it\. Restore it first\./)
        })
        // A release that changed since is not the answer to give: nothing about it would help.
        expect(await json(await start(user, { releaseRevision: 2 }))).toMatchObject({
            code: 'project.archived'
        })
        expect((await start(user, {}, accepted)).status).toBe(200)
        expect(await store.listJobs()).toHaveLength(1)
    })

    it('uses the scoped live membership instead of an earlier organization role', async () => {
        await publish({
            action: {
                inputs: [
                    {
                        key: 'ticket',
                        label: 'Ticket',
                        type: 'text',
                        required: true,
                        visibleWhen: 'actor.orgRole == "owner"'
                    }
                ]
            }
        })
        const userId = person('member')
        const personInAuth = people.get(userId)
        if (!personInAuth) throw new Error('test user must have a session')
        personInAuth.roles[orgId] = 'owner'
        const key = ids.next()
        const headers = { 'idempotency-key': key }
        const denied = await start(userId, {}, headers)
        expect(denied.status).toBe(403)
        expect(await denied.json()).toMatchObject({ permission: 'action.run' })
        expect(await store.findRunRequest(scope, `user:${userId}:${key}`)).toBeUndefined()
        expect(await store.listJobs()).toEqual([])

        await store.setProjectRoles(scope, {
            projectId,
            userId,
            roles: ['deployer'],
            expiresAt: null,
            ids: [ids.next()],
            by: 'admin',
            now
        })
        expect((await start(userId, {}, headers)).status).toBe(201)
        expect(await store.listJobs()).toHaveLength(1)
    })

    it('uses the verified account email for the run list and CEL, not the session email', async () => {
        const userId = person('owner')
        const email = `${userId}@acme.test`
        await publish({
            action: {
                guards: { run: { users: ['a@acme.test', email] } },
                inputs: [
                    {
                        key: 'ticket',
                        label: 'Ticket',
                        type: 'text',
                        required: true,
                        visibleWhen: `actor.email == "${email}"`
                    }
                ]
            }
        })
        const key = ids.next()
        const headers = { 'idempotency-key': key }
        // The fake session still claims a verified allowlisted email, but the account has none.
        const denied = await start(userId, {}, headers)
        expect(denied.status).toBe(403)
        expect(await json(denied)).toMatchObject({ code: 'run.not_in_run_list' })
        expect(await store.findRunRequest(scope, `user:${userId}:${key}`)).toBeUndefined()
        authDb().update(authTable('auth_user')).set({ emailVerified: true }).run()
        await publish({
            action: {
                guards: { run: { users: [email] } },
                inputs: [
                    {
                        key: 'ticket',
                        label: 'Ticket',
                        type: 'text',
                        required: true,
                        visibleWhen: `actor.email == "${email}"`
                    }
                ]
            }
        })
        expect((await start(userId, {}, headers)).status).toBe(422)
        expect(await store.listJobs()).toEqual([])

        let attempted = ''
        app = build({
            createRun: (run, jobs) => {
                attempted = run.id
                authDb().update(authTable('auth_user')).set({ emailVerified: false }).run()
                return store.createRun(run, jobs)
            }
        })
        const revoked = await start(userId, { inputs: { ticket: 'release verification' } }, headers)
        expect(revoked.status).toBe(403)
        expect(await json(revoked)).toMatchObject({ code: 'run.access_changed' })
        expect(attempted).not.toBe('')
        expect(await store.getRun(attempted)).toBeUndefined()
        expect(await store.listRunEvents(attempted)).toEqual([])
        expect(await store.listJobs()).toEqual([])

        authDb().update(authTable('auth_user')).set({ emailVerified: true }).run()
        app = build()
        expect((await start(userId, { inputs: { ticket: 'release verification' } }, headers)).status).toBe(
            201
        )
    })

    it('queues a project deployer’s run with an event and one delayed job; concurrent presses share a lock', async () => {
        const user = person('member')
        await store.setProjectRoles(scope, {
            projectId,
            userId: user,
            roles: ['deployer'],
            expiresAt: null,
            ids: [ids.next()],
            by: 'admin',
            now
        })
        const results = await Promise.all([start(user), start(user)])
        const success = results.find((result) => result.status === 201)
        const conflict = results.find((result) => result.status === 409)
        if (!success || !conflict) throw new Error(results.map((result) => result.status).join(','))
        const { run } = await json(success)
        expect(run.status).toBe('queued')
        expect(await json(conflict)).toMatchObject({ code: 'run.lock_conflict', holder: { id: run.id } })
        expect(await store.listJobs()).toMatchObject([
            { type: 'run.dispatch', payload: { runId: run.id }, runAt: new Date(now.getTime() + 5000) }
        ])
        expect(await store.listRunEvents(run.id)).toMatchObject([
            { type: 'status_changed', fromStatus: null, toStatus: 'queued', actor: `user:${user}` }
        ])
    })

    it('replays the same request without extra events or jobs and rejects reuse for different data', async () => {
        const owner = person('owner')
        const headers = { 'idempotency-key': ids.next() }
        const one = await start(owner, {}, headers)
        expect(one.status).toBe(201)
        const original = await json(one)
        const two = await start(owner, {}, headers)
        expect(two.status).toBe(200)
        expect(await json(two)).toEqual(original)
        expect(await json(await start(owner, { reason: 'Different request' }, headers))).toMatchObject({
            code: 'idempotency.mismatch'
        })
        expect(await json(await start(owner, { releaseId: ids.next() }, headers))).toMatchObject({
            code: 'idempotency.mismatch'
        })
        expect(await json(await start(person('owner'), {}, headers))).toMatchObject({
            code: 'run.lock_conflict'
        })
        expect(await store.listJobs()).toHaveLength(1)
        expect(await store.listRunEvents(original.run.id)).toHaveLength(1)
    })

    it.each([
        ['locked', 'same', 200],
        ['rerun', 'same', 200],
        ['stale', 'same', 200],
        ['locked', 'different', 422],
        ['rerun', 'missing', 409]
    ] as const)('handles a %s conflict with a %s stored request', async (reason, request, status) => {
        await publish()
        const owner = person('owner')
        const key = ids.next()
        const headers = { 'idempotency-key': key }
        const winnerId = ids.next()
        let attemptedId: string | undefined
        app = build({
            createRun: async (run, jobs) => {
                attemptedId = run.id
                if (request === 'missing') {
                    const at = { id: ids.next(), number: 1, version: 0, lockKey: null, actorId: owner }

                    return {
                        created: false,
                        reason: 'rerun',
                        blocker: { ...at, status: 'succeeded' as const }
                    }
                }
                const admission =
                    request === 'different' && run.admission
                        ? { ...run.admission, requestHash: '0'.repeat(64) }
                        : run.admission
                const winner = await store.createRun(
                    { ...run, id: winnerId, admission },
                    jobs?.map((job) => ({
                        ...job,
                        id: ids.next(),
                        payload: { runId: winnerId },
                        dedupeKey: `run:${winnerId}:dispatch`
                    }))
                )
                if (!winner.created) throw new Error('test expected a committed concurrent winner')
                if (reason === 'locked') return { created: false, reason, holder: winner.run }

                return reason === 'rerun'
                    ? { created: false, reason, blocker: winner.run }
                    : { created: false, reason }
            }
        })
        const response = await start(owner, {}, headers)
        expect(response.status).toBe(status)
        const body = await json(response)
        const saved = await store.findRunRequest(scope, `user:${owner}:${key}`)
        if (request === 'same') {
            expect(body.run.id).toBe(winnerId)
            expect(body.run.id).toBe(saved?.run.id)
            expect(await store.listRunEvents(body.run.id)).toHaveLength(1)
        } else {
            expect(body).toMatchObject({
                code: request === 'missing' ? 'run.rerun_not_allowed' : 'idempotency.mismatch'
            })
            expect(body).not.toHaveProperty('run')
        }
        expect(attemptedId).toBeDefined()
        expect(attemptedId).not.toBe(winnerId)
        expect(await store.listRunEvents(attemptedId as string)).toEqual([])
        expect(await store.listJobs()).toMatchObject(
            request === 'missing' ? [] : [{ payload: { runId: winnerId } }]
        )
    })

    it('replays a run admitted concurrently before the configuration changed', async () => {
        const owner = person('owner')
        const headers = { 'idempotency-key': ids.next() }
        const previous = rev
        let original: Awaited<ReturnType<typeof json>> | undefined
        app = build({
            getRevision: async (...args) => {
                // A concurrent request won after the first replay lookup, then the project published.
                app = build()
                const accepted = await start(owner, { rev: previous }, headers)
                expect(accepted.status).toBe(201)
                original = await json(accepted)
                await publish()
                return store.getRevision(...args)
            }
        })
        const replay = await start(owner, { rev: previous }, headers)
        expect(replay.status).toBe(200)
        expect(await json(replay)).toEqual(original)
        expect(await store.listJobs()).toHaveLength(1)
    })

    it('replays a concurrent winner even when the time-dependent rule now blocks a fresh press', async () => {
        await publish({
            rules: [operation({ disable: ['ship'] }, `now >= timestamp("${later(60_000)}")`)]
        })
        const owner = person('owner')
        const key = ids.next()
        const headers = { 'idempotency-key': key }
        let original: Awaited<ReturnType<typeof json>> | undefined
        let replayScope: Parameters<Store['findRunRequest']>[2]
        app = build({
            findRunRequest: async (...args) => {
                const before = await store.findRunRequest(...args)
                if (args[2]) replayScope = args[2]
                if (!original) {
                    app = build()
                    const winner = await start(owner, {}, headers)
                    expect(winner.status).toBe(201)
                    original = await json(winner)
                    requestTime = new Date(now.getTime() + 60_000)
                }
                return before
            }
        })
        const replay = await start(owner, {}, headers)
        expect(replay.status).toBe(200)
        expect(await json(replay)).toEqual(original)
        expect(replayScope).toMatchObject({ projectId, releaseId, access: { userId: owner } })
        expect(await json(await start(owner))).toMatchObject({ code: 'run.rule_blocked' })
        expect(await store.listJobs()).toHaveLength(1)
    })

    it('rejects an unreachable approval quorum without reserving the request or lock', async () => {
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        const owner = person('owner')
        const reviewer = person('member')
        person('owner', ids.next())
        const roles = ['approver', 'project_admin'] as const
        await store.setProjectRoles(scope, {
            projectId,
            userId: reviewer,
            roles,
            expiresAt: null,
            ids: roles.map(() => ids.next()),
            by: owner,
            now
        })
        const headers = { 'idempotency-key': ids.next() }
        const refused = await start(owner, {}, headers)
        expect(refused.status).toBe(409)
        expect(await json(refused)).toMatchObject({ code: 'run.no_eligible_approver' })
        expect(await store.listJobs()).toEqual([])

        person('admin')
        const accepted = await start(owner, {}, headers)
        expect(accepted.status).toBe(201)
        expect(await json(accepted)).toMatchObject({ run: { status: 'awaiting_approval' } })
        expect(await store.listJobs()).toEqual([])
    })

    it.each(['unavailable', 'insufficient'])(
        'replays a concurrent winner when quorum is %s',
        async (failure) => {
            await publish({ action: { guards: { approvals: { required: 1 } } } })
            const owner = person('owner')
            person('admin')
            const headers = { 'idempotency-key': ids.next() }
            let winner: Awaited<ReturnType<typeof json>> | undefined
            app = build({
                listApprovalCandidates: async (...args) => {
                    if (args[3] !== undefined) return store.listApprovalCandidates(...args)
                    app = build()
                    const accepted = await start(owner, {}, headers)
                    if (accepted.status !== 201) throw new Error('test winner did not admit')
                    winner = await json(accepted)
                    if (failure === 'unavailable') throw new Error('candidate lookup unavailable')
                    return []
                }
            })
            const replay = await start(owner, {}, headers)
            expect(winner).toBeDefined()
            expect(replay.status).toBe(200)
            expect(await json(replay)).toEqual(winner)
        }
    )

    it('does not return a concurrent winner after the requester loses run permission', async () => {
        await publish({ action: { guards: { approvals: { required: 1 } } } })
        const owner = person('member')
        const binding = { projectId, userId: owner, expiresAt: null, by: owner, now }
        await store.setProjectRoles(scope, { ...binding, roles: ['deployer'], ids: [ids.next()] })
        person('admin')
        const headers = { 'idempotency-key': ids.next() }
        app = build({
            listApprovalCandidates: async (...args) => {
                if (args[3] !== undefined) return store.listApprovalCandidates(...args)
                app = build()
                expect((await start(owner, {}, headers)).status).toBe(201)
                await store.setProjectRoles(scope, { ...binding, roles: [], ids: [] })
                return []
            }
        })
        const denied = await start(owner, {}, headers)
        expect(denied.status).toBe(403)
        expect(await json(denied)).not.toHaveProperty('run')
    })

    it('rechecks the approval requirement even if candidate lookup failed', async () => {
        await publish({
            rules: [operation({ requireApproval: ['ship'] }, `now < timestamp("${later(60_000)}")`)]
        })
        const owner = person('owner')
        app = build({
            listApprovalCandidates: async (...args) => {
                if (args[3] !== undefined) return store.listApprovalCandidates(...args)
                requestTime = new Date(now.getTime() + 60_000)
                throw new Error('test lookup failure')
            }
        })
        const response = await start(owner)
        expect(response.status).toBe(201)
        expect(await json(response)).toMatchObject({ run: { status: 'queued' } })
    })

    it('does not spend the approval window waiting for the candidate query', async () => {
        await publish({ action: { guards: { approvals: { required: 1, expiresAfter: '1m' } } } })
        const owner = person('owner')
        person('admin')
        app = build({
            listApprovalCandidates: async (...args) => {
                if (args[3] !== undefined) return store.listApprovalCandidates(...args)
                requestTime = new Date(now.getTime() + 61_000)
                return store.listApprovalCandidates(...args)
            }
        })
        const response = await start(owner)
        expect(response.status).toBe(201)
        const { run } = await json(response)
        expect(await store.getRunAdmission(scope, run.id)).toMatchObject({
            expiresAt: new Date(requestTime.getTime() + 60_000)
        })
    })

    it('rechecks time-dependent rules after fetching approvers', async () => {
        await publish({
            rules: [
                operation({ requireApproval: ['ship'] }),
                {
                    ...operation({ disable: ['ship'] }, `now >= timestamp("${later(60_000)}")`),
                    id: 'later'
                }
            ]
        })
        const owner = person('owner')
        person('admin')
        app = build({
            listApprovalCandidates: async (...args) => {
                if (args[3] !== undefined) return store.listApprovalCandidates(...args)
                requestTime = new Date(now.getTime() + 60_000)
                return store.listApprovalCandidates(...args)
            }
        })
        const response = await start(owner)
        expect(response.status).toBe(409)
        expect(await json(response)).toMatchObject({ code: 'run.rule_blocked' })
    })

    it.each([false, true])(
        'refreshes an expiring grant once (replacement available: %s)',
        async (replacement) => {
            await publish({ action: { guards: { approvals: { required: 1 } } } })
            const owner = person('owner')
            const reviewer = person('member')
            const until = new Date(now.getTime() + 1000)
            await store.setProjectRoles(scope, {
                projectId,
                userId: reviewer,
                roles: ['approver'],
                expiresAt: until,
                ids: [ids.next()],
                by: owner,
                now
            })
            let lookups = 0
            app = build({
                listApprovalCandidates: async (...args) => {
                    const candidates = await store.listApprovalCandidates(...args)
                    if (args[3] === undefined && ++lookups === 1) {
                        if (replacement) person('admin')
                        requestTime = until
                    }
                    return candidates
                }
            })
            const response = await start(owner)
            expect(lookups).toBe(2)
            if (replacement) {
                expect(response.status).toBe(201)
                expect(await json(response)).toMatchObject({ run: { status: 'awaiting_approval' } })
            } else {
                expect(response.status).toBe(409)
                expect(await json(response)).toMatchObject({ code: 'run.no_eligible_approver' })
            }
        }
    )

    it('returns a retryable failure if candidates are unavailable and there is no replay', async () => {
        await publish({ action: { guards: { approvals: { required: 1 } } } })
        const owner = person('owner')
        person('admin')
        const headers = { 'idempotency-key': ids.next() }
        app = build({
            listApprovalCandidates: async (...args) => {
                if (args[3] !== undefined) return store.listApprovalCandidates(...args)
                throw new Error('test lookup failure')
            }
        })
        const failed = await start(owner, {}, headers)
        expect(failed.status).toBe(503)
        expect(await json(failed)).toMatchObject({ code: 'run.approvers_unavailable' })
        app = build()
        expect((await start(owner, {}, headers)).status).toBe(201)
    })

    it('does not re-evaluate quorum for an accepted request replay', async () => {
        await publish({ action: { guards: { approvals: { required: 1 } } } })
        const owner = person('owner')
        person('admin')
        const headers = { 'idempotency-key': ids.next() }
        const response = await start(owner, {}, headers)
        expect(response.status).toBe(201)
        const accepted = await json(response)
        let lookups = 0
        app = build({
            listApprovalCandidates: async (...args) => {
                if (args[3] === undefined) lookups++
                return store.listApprovalCandidates(...args)
            }
        })
        const replay = await start(owner, {}, headers)
        expect(replay.status).toBe(200)
        expect(await json(replay)).toEqual(accepted)
        expect(lookups).toBe(0)
    })

    it.each(['session', 'role', 'release'] as const)(
        'does not expire a replay if the %s changes after the authorized read',
        async (change) => {
            await publish({ action: { guards: { approvals: { required: 1, expiresAfter: '1m' } } } })
            const due = pastApprovalDeadline()
            const requester = person('member')
            person('admin')
            const binding = { projectId, userId: requester, expiresAt: null, by: requester, now: sessionAt }
            await store.setProjectRoles(scope, { ...binding, roles: ['deployer'], ids: [ids.next()] })
            const headers = { 'idempotency-key': ids.next() }
            const admitted = await start(requester, {}, headers)
            expect(admitted.status).toBe(201)
            const { run } = await json(admitted)
            requestTime = due
            let writes = 0
            app = build({
                expireRunApprovalForReplay: async (...args) => {
                    writes++
                    if (change === 'session') authDb().delete(authTable('auth_session')).run()
                    if (change === 'role')
                        await store.setProjectRoles(scope, { ...binding, roles: [], ids: [] })
                    if (change === 'release') {
                        const other = ids.next()
                        person('owner', other)
                        authDb()
                            .$client.prepare('UPDATE release SET org_id = ? WHERE id = ?')
                            .run(other, releaseId)
                    }
                    return store.expireRunApprovalForReplay(...args)
                }
            })
            const denied = await start(requester, {}, headers)
            expect(denied.status).toBe(change === 'role' ? 403 : 503)
            expect(await json(denied)).not.toHaveProperty('run')
            expect(writes).toBe(1)
            expect(await store.getRun(run.id)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            expect(await store.listRunEvents(run.id)).toHaveLength(1)
            expect(await store.listJobs()).toEqual([])
        }
    )

    it('does not disclose the refreshed run status if access was revoked during expiry', async () => {
        await publish({ action: { guards: { approvals: { required: 1, expiresAfter: '1m' } } } })
        const due = pastApprovalDeadline()
        const requester = person('member')
        person('admin')
        const binding = { projectId, userId: requester, expiresAt: null, by: requester, now }
        await store.setProjectRoles(scope, { ...binding, roles: ['deployer'], ids: [ids.next()] })
        const headers = { 'idempotency-key': ids.next() }
        const accepted = await start(requester, {}, headers)
        expect(accepted.status).toBe(201)
        const { run } = await json(accepted)
        requestTime = due
        app = build({
            expireRunApprovalForReplay: async (...args) => {
                const expired = await store.expireRunApprovalForReplay(...args)
                await store.setProjectRoles(scope, { ...binding, roles: [], ids: [] })
                return expired
            }
        })
        const denied = await start(requester, {}, headers)
        expect(denied.status).toBe(403)
        expect(await json(denied)).not.toHaveProperty('run')
        expect(await store.getRun(run.id)).toMatchObject({ status: 'expired', version: 2 })
        expect(await store.listRunEvents(run.id)).toHaveLength(2)
    })

    it.each(['revoked', 'switched', 'expired', 'replaced'] as const)(
        'refuses a replay if the session is %s while reading the request',
        async (change) => {
            await publish({ action: { guards: { approvals: { required: 1, expiresAfter: '1m' } } } })
            const owner = person('owner')
            person('admin')
            const headers = { 'idempotency-key': ids.next() }
            const admitted = await start(owner, {}, headers)
            expect(admitted.status).toBe(201)
            const { run } = await json(admitted)
            requestTime = new Date(now.getTime() + 60_000)
            app = build({
                findRunRequest: async (...args) => {
                    const stored = await store.findRunRequest(...args)
                    if (change === 'revoked') people.delete(owner)
                    else if (change === 'expired') sessionExpiry = requestTime
                    else if (change === 'replaced') sessionAt = requestTime
                    else {
                        const other = ids.next()
                        people.set(owner, {
                            id: owner,
                            active: other,
                            roles: { [orgId]: 'owner', [other]: 'owner' }
                        })
                    }
                    return stored
                }
            })
            const denied = await start(owner, {}, headers)
            expect(denied.status).toBe(change === 'revoked' ? 401 : 409)
            expect(await json(denied)).not.toHaveProperty('run')
            expect(await store.getRun(run.id)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            expect(await store.listRunEvents(run.id)).toHaveLength(1)
            expect(await store.listJobs()).toEqual([])
        }
    )

    it.each(['missing', 'different run', 'different hash'] as const)(
        'does not fall back to the original row if the post-expiry read is %s',
        async (change) => {
            await publish({ action: { guards: { approvals: { required: 1, expiresAfter: '1m' } } } })
            const due = pastApprovalDeadline()
            const owner = person('owner')
            person('admin')
            const headers = { 'idempotency-key': ids.next() }
            const accepted = await start(owner, {}, headers)
            expect(accepted.status).toBe(201)
            const { run } = await json(accepted)
            requestTime = due
            let refreshedScope: Parameters<Store['findRunRequest']>[2]
            app = build({
                findRunRequest: async (...args) => {
                    const stored = await store.findRunRequest(...args)
                    if (stored?.run.status !== 'expired') return stored
                    refreshedScope = args[2]
                    if (change === 'missing') return undefined
                    if (change === 'different run')
                        return { ...stored, run: { ...stored.run, id: ids.next() } }
                    return { ...stored, requestHash: '0'.repeat(64) }
                }
            })
            const unavailable = await start(owner, {}, headers)
            expect(unavailable.status).toBe(503)
            expect(refreshedScope).toMatchObject({ projectId, releaseId })
            const body = await json(unavailable)
            expect(body).toMatchObject({ code: 'run.replay_unavailable' })
            expect(body).not.toHaveProperty('run')
            expect(await store.getRun(run.id)).toMatchObject({ status: 'expired', version: 2 })
            expect(await store.listRunEvents(run.id)).toHaveLength(2)
            expect(await store.listJobs()).toEqual([])
        }
    )

    it('does not disclose a replay when the role is removed before the scoped row read', async () => {
        const requester = person('member')
        const binding = { projectId, userId: requester, expiresAt: null, by: requester, now }
        await store.setProjectRoles(scope, { ...binding, roles: ['deployer'], ids: [ids.next()] })
        const headers = { 'idempotency-key': ids.next() }
        const accepted = await start(requester, {}, headers)
        expect(accepted.status).toBe(201)
        const { run } = await json(accepted)
        app = build({
            findRunRequest: async (...args) => {
                if (args[2]?.access) await store.setProjectRoles(scope, { ...binding, roles: [], ids: [] })
                return store.findRunRequest(...args)
            }
        })
        const denied = await start(requester, {}, headers)
        expect(denied.status).toBe(503)
        const body = await json(denied)
        expect(body).toMatchObject({ code: 'run.replay_unavailable' })
        expect(body).not.toHaveProperty('run')
        expect(await store.listRunEvents(run.id)).toHaveLength(1)
        expect(await store.listJobs()).toHaveLength(1)
    })

    it.each(['removed', 'renewed'] as const)(
        'uses the current binding if it was %s during a replay read',
        async (change) => {
            const requester = person('member')
            const deadline = new Date(now.getTime() + 60_000)
            const binding = { projectId, userId: requester, by: requester, now }
            await store.setProjectRoles(scope, {
                ...binding,
                expiresAt: deadline,
                roles: ['deployer'],
                ids: [ids.next()]
            })
            const headers = { 'idempotency-key': ids.next() }
            const accepted = await start(requester, {}, headers)
            expect(accepted.status).toBe(201)
            const original = await json(accepted)
            app = build({
                findRunRequest: async (...args) => {
                    const result = await store.findRunRequest(...args)
                    if (args[2]?.access) {
                        await store.setProjectRoles(
                            scope,
                            change === 'removed'
                                ? { ...binding, expiresAt: null, roles: [], ids: [] }
                                : {
                                      ...binding,
                                      expiresAt: new Date(deadline.getTime() + 60_000),
                                      roles: ['deployer'],
                                      ids: [ids.next()]
                                  }
                        )
                        requestTime = deadline
                    }
                    return result
                }
            })
            const response = await start(requester, {}, headers)
            const body = await json(response)
            if (change === 'removed') {
                expect(response.status).toBe(403)
                expect(body).not.toHaveProperty('run')
            } else {
                expect(response.status).toBe(200)
                expect(body).toEqual(original)
            }
            expect(await store.listRunEvents(original.run.id)).toHaveLength(1)
            expect(await store.listJobs()).toHaveLength(1)
        }
    )

    it.each(['clock crosses', 'write cannot confirm', 'write throws'] as const)(
        'does not serve a due approval as awaiting approval (%s)',
        async (race) => {
            await publish({ action: { guards: { approvals: { required: 1, expiresAfter: '1m' } } } })
            const due = pastApprovalDeadline()
            const owner = person('owner')
            person('admin')
            const headers = { 'idempotency-key': ids.next() }
            const accepted = await start(owner, {}, headers)
            expect(accepted.status).toBe(201)
            const { run } = await json(accepted)
            requestTime = new Date(due.getTime() - 1)
            const writes: Parameters<Store['expireRunApprovalForReplay']>[1][] = []
            const cutoffs: (Date | null | undefined)[] = []
            let reads = 0
            let finalReadAt: Date | undefined
            const errors: string[] = []
            app = build(
                {
                    findRunRequest: async (...args) => {
                        const stored = await store.findRunRequest(...args)
                        if (args[2]?.access && ++reads === 2) {
                            finalReadAt = args[2].access.at
                            requestTime = due
                        }
                        return stored
                    },
                    expireRunApprovalForReplay: (...args) => {
                        writes.push(args[1])
                        cutoffs.push(args[2])
                        if (race === 'write throws') throw new Error('test expiry write failure')
                        return race === 'clock crosses'
                            ? store.expireRunApprovalForReplay(...args)
                            : Promise.resolve(false)
                    }
                },
                { error: (message) => errors.push(message) }
            )
            const response = await start(owner, {}, headers)
            const body = await json(response)
            expect(finalReadAt).toEqual(new Date(due.getTime() - 1))
            if (race === 'clock crosses') {
                expect(response.status).toBe(200)
                expect(body).toMatchObject({ run: { id: run.id, status: 'expired', version: 2 } })
                expect(writes).toMatchObject([
                    {
                        runId: run.id,
                        runVersion: 1,
                        projectId,
                        releaseId,
                        requestKey: `user:${owner}:${headers['idempotency-key']}`,
                        session: {
                            sessionId: sessionIds.get(owner),
                            userId: owner,
                            createdAt: sessionAt,
                            validUntil: sessionExpiry.getTime()
                        },
                        qualifyingRoles: null,
                        access: { userId: owner, orgRole: 'owner', roles: [], verifiedEmail: null }
                    }
                ])
                expect(cutoffs).toEqual([due])
                expect(writes[0]?.requestHash).toMatch(/^[a-f0-9]{64}$/)
                expect(await store.listRunEvents(run.id)).toHaveLength(2)
            } else {
                expect(response.status).toBe(503)
                expect(body).toMatchObject({ code: 'run.replay_unavailable' })
                expect(body).not.toHaveProperty('run')
                const threw = race === 'write throws'
                expect(writes).toHaveLength(threw ? 1 : 2)
                expect(cutoffs).toEqual(threw ? [due] : [due, due])
                if (!threw) expect(writes[0]).toEqual(writes[1])
                expect(errors).toEqual(threw ? ['could not confirm replay approval expiry'] : [])
                expect(await store.listRunEvents(run.id)).toHaveLength(1)
                app = build()
                const retry = await start(owner, {}, headers)
                expect(retry.status).toBe(200)
                expect(await json(retry)).toMatchObject({
                    run: { id: run.id, status: 'expired', version: 2 }
                })
            }
            expect(await store.listJobs()).toEqual([])
        }
    )

    it('returns a confirmed expiry if another writer won before the guarded write failed', async () => {
        await publish({ action: { guards: { approvals: { required: 1, expiresAfter: '1m' } } } })
        const due = pastApprovalDeadline()
        const owner = person('owner')
        person('admin')
        const headers = { 'idempotency-key': ids.next() }
        const admitted = await start(owner, {}, headers)
        expect(admitted.status).toBe(201)
        const { run } = await json(admitted)
        requestTime = due
        let writes = 0
        app = build({
            expireRunApprovalForReplay: async () => {
                writes++
                await store.expireDueApprovals(due, 10)
                throw new Error('test expiry write failure')
            }
        })
        const replayed = await start(owner, {}, headers)
        expect(replayed.status).toBe(200)
        expect(await json(replayed)).toMatchObject({ run: { id: run.id, status: 'expired', version: 2 } })
        expect(writes).toBe(1)
        expect(await store.listRunEvents(run.id)).toHaveLength(2)
        expect(await store.listJobs()).toEqual([])
    })

    it('leaves a due approval with a legacy timestamp to the background sweep', async () => {
        await publish({ action: { guards: { approvals: { required: 1, expiresAfter: '1m' } } } })
        const due = pastApprovalDeadline()
        const owner = person('owner')
        person('admin')
        const headers = { 'idempotency-key': ids.next() }
        const admitted = await start(owner, {}, headers)
        expect(admitted.status).toBe(201)
        const { run } = await json(admitted)
        authDb()
            .$client.prepare('UPDATE run SET updated_at = ? WHERE id = ?')
            .run(sessionAt.toISOString().replace(/Z$/, '+00:00'), run.id)
        requestTime = due
        const unavailable = await start(owner, {}, headers)
        expect(unavailable.status).toBe(503)
        expect(await json(unavailable)).toMatchObject({ code: 'run.replay_unavailable' })
        expect(await store.getRun(run.id)).toMatchObject({ status: 'awaiting_approval', version: 1 })
        expect(await store.listRunEvents(run.id)).toHaveLength(1)
        expect(await store.expireDueApprovals(null, 10)).toHaveLength(1)
        const replayed = await start(owner, {}, headers)
        expect(replayed.status).toBe(200)
        expect(await json(replayed)).toMatchObject({ run: { id: run.id, status: 'expired', version: 2 } })
        expect(await store.listRunEvents(run.id)).toHaveLength(2)
    })

    it('does not disclose a queued run if the stored session disappears before the final query', async () => {
        const owner = person('owner')
        const headers = { 'idempotency-key': ids.next() }
        const accepted = await start(owner, {}, headers)
        expect(accepted.status).toBe(201)
        let reads = 0
        app = build({
            findRunRequest: async (...args) => {
                if (args[2]?.access && ++reads === 2) authDb().delete(authTable('auth_session')).run()
                return store.findRunRequest(...args)
            }
        })
        const response = await start(owner, {}, headers)
        expect(response.status).toBe(503)
        expect(await json(response)).not.toHaveProperty('run')
        expect(reads).toBe(2)
        expect(await store.listJobs()).toHaveLength(1)
    })

    it('can replay a queued run when the local clock is behind the session clock', async () => {
        // Ahead of the local clock and, for a moment, of the database's: the write waits for that one.
        sessionAt = new Date(Date.now() + 1_500)
        const owner = person('owner')
        const headers = { 'idempotency-key': ids.next() }
        const early = await start(owner, {}, headers)
        expect(early.status).toBe(503)
        expect(early.headers.get('retry-after')).toBe('5')
        expect(await json(early)).toMatchObject({ code: 'auth.clock_skew' })
        expect(await store.listJobs()).toEqual([])
        await new Promise((resolve) => setTimeout(resolve, 1_600))
        const accepted = await start(owner, {}, headers)
        expect(accepted.status).toBe(201)
        const replayed = await start(owner, {}, headers)
        expect(replayed.status).toBe(200)
        expect(await json(replayed)).toEqual(await json(accepted))
        expect(await store.listJobs()).toHaveLength(1)
    })

    it('does not disclose a queued replay when session expiry passes during the final read', async () => {
        const owner = person('owner')
        const headers = { 'idempotency-key': ids.next() }
        const accepted = await start(owner, {}, headers)
        expect(accepted.status).toBe(201)
        const { run } = await json(accepted)
        app = build({
            findRunRequest: async (...args) => {
                const result = await store.findRunRequest(...args)
                if (args[2]) requestTime = sessionExpiry
                return result
            }
        })
        const denied = await start(owner, {}, headers)
        expect(denied.status).toBe(409)
        const body = await json(denied)
        expect(body).toMatchObject({ code: 'auth.session_changed' })
        expect(body).not.toHaveProperty('run')
        expect(await store.listRunEvents(run.id)).toHaveLength(1)
        expect(await store.listJobs()).toHaveLength(1)
    })

    it.each([
        ['getRelease', 'run.snapshot_unavailable'],
        ['getProject', 'run.snapshot_unavailable'],
        ['listApprovalCandidates', 'run.access_unavailable']
    ] as const)('does not disclose a stored run when %s fails', async (method, code) => {
        await publish()
        const owner = person('owner')
        const headers = { 'idempotency-key': ids.next() }
        const newKey = ids.next()
        const newHeaders = { 'idempotency-key': newKey }
        const accepted = await start(owner, {}, headers)
        expect(accepted.status).toBe(201)
        const original = await json(accepted)
        const jobs = await store.listJobs()
        const events = await store.listRunEvents(original.run.id)
        const errors: string[] = []
        app = build(
            {
                [method]: async () => {
                    throw new Error('test repository unavailable')
                }
            },
            { error: (message) => errors.push(message) }
        )

        for (const attempt of [headers, newHeaders]) {
            const unavailable = await start(owner, {}, attempt)
            expect(unavailable.status).toBe(503)
            const body = await json(unavailable)
            expect(body).toMatchObject({
                code,
                detail: 'Try again with the same idempotency key and request body.'
            })
            expect(body).not.toHaveProperty('run')
        }
        const message =
            method === 'listApprovalCandidates'
                ? 'live project access read for run admission failed'
                : 'initial release or project read for run admission failed'
        expect(errors).toEqual([message, message])
        expect(await store.findRunRequest(scope, `user:${owner}:${newKey}`)).toBeUndefined()
        app = build()
        const replay = await start(owner, {}, headers)
        expect(replay.status).toBe(200)
        expect(await json(replay)).toEqual(original)
        expect(await store.listJobs()).toEqual(jobs)
        expect(await store.listRunEvents(original.run.id)).toEqual(events)
    })

    it('returns a retryable problem when the first config read fails', async () => {
        await publish()
        const owner = person('owner')
        const key = ids.next()
        const headers = { 'idempotency-key': key }
        const errors: string[] = []
        let reads = 0
        app = build(
            {
                getRevision: async (...args) => {
                    if (++reads === 1) throw new Error('test configuration data unavailable')
                    return store.getRevision(...args)
                }
            },
            { error: (message) => errors.push(message) }
        )
        const response = await start(owner, {}, headers)
        expect(response.status).toBe(503)
        expect(await json(response)).toMatchObject({
            code: 'run.snapshot_unavailable',
            detail: 'Try again with the same idempotency key and request body.'
        })
        expect(errors).toEqual(['scoped published configuration read for run admission failed'])
        expect(await store.findRunRequest(scope, `user:${owner}:${key}`)).toBeUndefined()
        expect(await store.listJobs()).toEqual([])

        expect((await start(owner, {}, headers)).status).toBe(201)
        expect(await store.listJobs()).toHaveLength(1)
    })

    it('replays a winner when the post-quorum revision read fails', async () => {
        await publish({ action: { guards: { approvals: { required: 1 } } } })
        const owner = person('owner')
        person('admin')
        const headers = { 'idempotency-key': ids.next() }
        let reads = 0
        app = build({
            getRevision: async (...args) => {
                if (++reads > 1) throw new Error('test configuration data unavailable')
                return store.getRevision(...args)
            },
            listApprovalCandidates: async (...args) => {
                if (args[3] !== undefined) return store.listApprovalCandidates(...args)
                app = build()
                expect((await start(owner, {}, headers)).status).toBe(201)
                throw new Error('test candidate data unavailable')
            }
        })
        expect((await start(owner, {}, headers)).status).toBe(200)
        expect(reads).toBe(2)
    })

    it.each([
        ['initial', 1],
        ['concurrent', 2]
    ] as const)(
        'returns a retryable problem when the %s replay lookup is unavailable',
        async (_phase, failingRead) => {
            await publish({ action: { guards: { approvals: { required: 1 } } } })
            const owner = person('owner')
            person('admin')
            const headers = { 'idempotency-key': ids.next() }
            let reads = 0
            let candidateFailed = false
            const errors: string[] = []
            app = build(
                {
                    findRunRequest: async (...args) => {
                        if (++reads === failingRead) throw new Error('test replay lookup failure')
                        return store.findRunRequest(...args)
                    },
                    listApprovalCandidates: async (...args) => {
                        if (failingRead === 2 && !candidateFailed && args[3] === undefined) {
                            candidateFailed = true
                            throw new Error('test candidate lookup failure')
                        }
                        return store.listApprovalCandidates(...args)
                    }
                },
                { error: (message) => errors.push(message) }
            )
            const response = await start(owner, {}, headers)
            expect(response.status).toBe(503)
            expect(await json(response)).toMatchObject({
                code: 'run.replay_unavailable',
                detail: 'Try again with the same idempotency key and request body.'
            })
            expect(reads).toBe(failingRead)
            expect(
                await store.findRunRequest(scope, `user:${owner}:${headers['idempotency-key']}`)
            ).toBeUndefined()
            expect(await store.listJobs()).toEqual([])

            expect(errors).toEqual(failingRead === 1 ? ['initial run idempotency lookup failed'] : [])
            expect((await start(owner, {}, headers)).status).toBe(201)
        }
    )

    it('returns the original run on retry after a failed lookup of a committed request', async () => {
        await publish()
        const owner = person('owner')
        const headers = { 'idempotency-key': ids.next() }
        const original = await start(owner, {}, headers)
        expect(original.status).toBe(201)
        const { run } = await json(original)
        const jobs = await store.listJobs()
        expect(jobs).toHaveLength(1)

        let first = true
        app = build({
            findRunRequest: async (...args) => {
                if (first) {
                    first = false
                    throw new Error('test replay lookup failure')
                }
                return store.findRunRequest(...args)
            }
        })
        const unavailable = await start(owner, {}, headers)
        expect(unavailable.status).toBe(503)
        const replayed = await start(owner, {}, headers)
        expect(replayed.status).toBe(200)
        expect(await json(replayed)).toMatchObject({ run: { id: run.id } })
        expect(await store.listJobs()).toEqual(jobs)
    })

    it.each([false, true])('recovers after a write error (committed: %s)', async (committed) => {
        await publish()
        const owner = person('owner')
        const key = ids.next()
        const headers = { 'idempotency-key': key }
        let writes = 0
        app = build({
            createRun: async (...args) => {
                if (++writes === 1) {
                    if (committed) expect(await store.createRun(...args)).toMatchObject({ created: true })
                    throw new Error('test admission write outcome unavailable')
                }
                return store.createRun(...args)
            }
        })
        const unconfirmed = await start(owner, {}, headers)
        expect(unconfirmed.status).toBe(503)
        expect(await json(unconfirmed)).toMatchObject({
            code: 'run.write_unconfirmed',
            detail: 'The run may already exist. Try again with the same idempotency key and request body.'
        })
        const original = await store.findRunRequest(scope, `user:${owner}:${key}`)
        expect(Boolean(original)).toBe(committed)
        expect(await store.listJobs()).toHaveLength(committed ? 1 : 0)

        const retry = await start(owner, {}, headers)
        expect(retry.status).toBe(committed ? 200 : 201)
        const { run } = await json(retry)
        if (original) expect(run.id).toBe(original.run.id)
        expect(writes).toBe(committed ? 1 : 2)
        expect(await store.listJobs()).toMatchObject([{ type: 'run.dispatch', payload: { runId: run.id } }])
    })

    it('hides a token typed into the reason, and still replays the same request', async () => {
        const owner = person('owner')
        const token = `ghp_${'a'.repeat(36)}`
        const headers = { 'idempotency-key': ids.next() }
        const patch = { reason: `Fixing the build with ${token}` }
        const response = await start(owner, patch, headers)
        expect(response.status).toBe(201)
        const { run } = await json(response)

        expect(await store.getRunAdmission(scope, run.id)).toMatchObject({
            reason: 'Fixing the build with [REDACTED:github-token]'
        })
        const replayed = await start(owner, patch, headers)
        expect(replayed.status).toBe(200)
        expect((await json(replayed)).run.id).toBe(run.id)
        // Another token in the same place is another request, though both are stored alike.
        const other = await start(owner, { reason: `Fixing the build with ghp_${'b'.repeat(36)}` }, headers)
        expect(await json(other)).toMatchObject({ code: 'idempotency.mismatch' })
    })

    it('holds rule-gated runs for approval without adding a dispatch job', async () => {
        person('admin')
        await publish({ rules: [operation({ requireApproval: ['ship'] })] })
        const response = await start(person('owner'))
        expect(response.status).toBe(201)
        const { run } = await json(response)
        expect(run.status).toBe('awaiting_approval')
        expect(await store.getRunAdmission(scope, run.id)).toMatchObject({
            configRevisionId: rev,
            releaseRevision: 1,
            approvalsRequired: 1,
            queuedAt: null,
            dispatchAt: null,
            expiresAt: new Date(now.getTime() + 86_400_000)
        })
        expect(await store.listRunEvents(run.id)).toMatchObject([{ toStatus: 'awaiting_approval' }])
        expect(await store.listJobs()).toEqual([])
    })

    const elsewhere =
        'Refresh the release, or choose an action available for its current status and environment.'
    const brokenWords = (code: string) =>
        `The condition of this action is broken: for this release it could not be evaluated, or did not give true or false (${code}). A project builder has to correct it and publish.`

    it.each([
        ['gives text, not true or false', 'release.tag', brokenWords('EXP-122')],
        ['reads a value the release does not have', 'release.fields.ticket == "a"', brokenWords('EXP-200')],
        ['divides by zero', '1 / (environment.order - environment.order) == 1', brokenWords('EXP-201')],
        ['reads what Grant does not record', 'release.commit.message == "a"', brokenWords('EXP-200')],
        ['is false', 'release.tag == "v9.9.9"', elsewhere]
    ])('words the refusal of a condition that %s', async (_what, visibleWhen, detail) => {
        await publish({ action: { availability: { ...action.availability, visibleWhen } } })

        const response = await start(person('owner'))

        expect(response.status).toBe(409)
        const answer = await json(response)
        expect(answer).toMatchObject({ code: 'run.unavailable', reason: 'VISIBLE_WHEN', detail })
        // Neither the condition nor what it read is for the person who pressed.
        expect(JSON.stringify(answer)).not.toContain(visibleWhen)
        expect(JSON.stringify(answer)).not.toContain('v1.2.0')
        expect(await store.listJobs()).toEqual([])
    })

    it.each([
        [
            'the action’s condition',
            { action: { availability: { ...action.availability, visibleWhen: 'release.tag != ""' } } },
            { code: 'run.unavailable', reason: 'VISIBLE_WHEN' }
        ],
        [
            'a rule',
            { rules: [operation({ disable: ['ship'] }, 'release.tag == "x"')] },
            { code: 'run.rule_blocked' }
        ]
    ])('lays it on the release where a value is too large for %s to be read', async (_what, setup, as) => {
        await publish(setup)
        const fields = { payload: { 'someone@acme.test': 'x'.repeat(64 * 1024 + 1) } }
        authDb()
            .$client.prepare('UPDATE release SET fields = ? WHERE id = ?')
            .run(JSON.stringify(fields), releaseId)

        const answer = await json(await start(person('owner')))

        expect(answer).toMatchObject({
            ...as,
            detail: 'Something in this release is too large for the conditions to be read: `release.fields.payload`. Send less in it when the release is announced.'
        })
        expect(JSON.stringify(answer)).not.toContain('someone@acme.test')
        expect(await store.listJobs()).toEqual([])
    })

    const unreadable = async (required: boolean) => {
        const why = { key: 'why', label: 'Why', type: 'text', required, visibleWhen: 'release.tag == "x"' }
        await publish({ action: { inputs: [why] } })
        authDb()
            .$client.prepare('UPDATE release SET fields = ? WHERE id = ?')
            .run(JSON.stringify({ images: Array(1001).fill('x') }), releaseId)
    }

    it('refuses an input whose condition cannot be read where the answer matters', async () => {
        await unreadable(true)

        const response = await start(person('owner'))

        expect(response.status).toBe(422)
        expect(await json(response)).toMatchObject({
            code: 'validation.failed',
            detail: 'Whether a listed input is shown cannot be told for this run. Each one says why.',
            errors: [
                {
                    pointer: '/inputs/why',
                    message:
                        'Something in this release is too large for the conditions to be read: `release.fields.images`. So whether this input is shown cannot be told. Send less in it when the release is announced.'
                }
            ]
        })
        expect(await store.listJobs()).toEqual([])
    })

    it('starts without an optional input that is left empty, whose condition cannot be read', async () => {
        await unreadable(false)

        expect((await start(person('owner'))).status).toBe(201)
    })

    it('refuses a start whose conditions together take more than one may, and says so', async () => {
        const owner = person('owner')
        const together = expect.stringContaining('together take too much')
        const availability = { ...action.availability, visibleWhen: COSTLY }
        const refused = async () => json(await start(owner))

        budget.units = 100
        await publish({ action: { availability } })
        expect(await refused()).toMatchObject({ code: 'run.unavailable', detail: together })
        budget.units = 1500
        await publish({ action: { availability }, rules: [operation({ disable: ['ship'] }, `!(${COSTLY})`)] })
        expect(await refused()).toMatchObject({ code: 'run.rule_blocked', reasons: [{ reason: together }] })
        const inputs = [{ key: 'why', label: 'Why', type: 'text', visibleWhen: COSTLY }]
        await publish({ action: { availability, inputs } })
        expect(await refused()).toMatchObject({
            code: 'validation.failed',
            errors: [{ pointer: '/inputs/why', message: together }]
        })
        expect(await store.listJobs()).toEqual([])
    })

    it.each([
        ['room for all four', 'action', 2100, 201],
        ['none for the third, in the action’s condition', 'action', 1500, 503],
        ['none for the third, in a rule', 'rule', 1500, 503],
        ['none for the third, in an input’s condition', 'input', 1500, 503]
    ])('has two budgets for the passes of a start: %s', async (_room, where, units, status) => {
        const condition = { visibleWhen: where === 'action' ? COSTLY : 'true' }
        const inputs =
            where === 'input' ? [{ key: 'why', label: 'Why', type: 'text', visibleWhen: COSTLY }] : []
        const availability = { ...action.availability, ...condition }
        await publish({
            action: { availability, inputs, guards: { approvals: { required: 1 } } },
            rules: where === 'rule' ? [operation({ disable: ['ship'] }, `!(${COSTLY})`)] : []
        })
        const owner = person('owner')
        const reviewer = person('member')
        const until = new Date(now.getTime() + 1000)
        await store.setProjectRoles(scope, {
            projectId,
            userId: reviewer,
            roles: ['approver'],
            expiresAt: until,
            ids: [ids.next()],
            by: owner,
            now
        })
        let lookups = 0
        app = build({
            listApprovalCandidates: async (...args) => {
                const candidates = await store.listApprovalCandidates(...args)
                // The reviewer’s grant ends as they are looked up, so they are looked up once more.
                if (args[3] === undefined && ++lookups === 1) {
                    person('admin')
                    requestTime = until
                }
                return candidates
            }
        })
        budget.units = units
        const headers = { 'idempotency-key': ids.next() }

        const response = await start(owner, {}, headers)

        expect(response.status).toBe(status)
        if (status === 503) {
            expect(await json(response)).toMatchObject({ code: 'run.snapshot_unavailable' })
            // Sent again, the grant that ended is not looked up at all, and two passes are room enough.
            expect((await start(owner, {}, headers)).status).toBe(201)
        }
    })

    it('refuses unavailable actions and fails closed on restrictive rules with missing release facts', async () => {
        const owner = person('owner')
        expect(await json(await start(owner, { environmentId: null }))).toMatchObject({
            code: 'run.unavailable'
        })
        await publish({
            rules: [operation({ hide: ['ship'] }, 'release.commit.message.startsWith("ship")')]
        })
        expect(await json(await start(owner))).toMatchObject({
            code: 'run.rule_blocked',
            reasons: [{ reason: 'Rule could not be evaluated: Gate' }]
        })
        expect(await store.listJobs()).toEqual([])
    })

    it('preserves restrictive rules that test for the presence of unavailable facts', async () => {
        person('admin')
        await publish({ rules: [operation({ requireApproval: ['ship'] }, 'has(release.commit.message)')] })
        const response = await start(person('owner'))
        expect(response.status).toBe(201)
        expect(await json(response)).toMatchObject({ run: { status: 'awaiting_approval' } })
        expect(await store.listJobs()).toEqual([])
    })

    it('does not interpret an unavailable commit message as an absent message', async () => {
        person('admin')
        await publish({ rules: [operation({ requireApproval: ['ship'] }, 'has(release.commit.message)')] })
        const response = await start(person('owner'))
        expect(response.status).toBe(201)
        expect(await json(response)).toMatchObject({ run: { status: 'awaiting_approval' } })
    })

    it('supplies CEL integers and the current organization role to input visibility', async () => {
        await publish({
            action: {
                availability: {
                    ...action.availability,
                    visibleWhen:
                        'release.revision % 2 == 1 && environment.order + release.version.major == 1 && release.version.patch == 0'
                },
                inputs: [
                    {
                        key: 'ticket',
                        label: 'Ticket',
                        type: 'text',
                        required: true,
                        visibleWhen: 'actor.orgRole == "owner"'
                    }
                ]
            }
        })
        const owner = person('owner')
        expect((await start(owner)).status).toBe(422)
        const member = person('member')
        await store.setProjectRoles(scope, {
            projectId,
            userId: member,
            roles: ['deployer'],
            ids: [ids.next()],
            expiresAt: null,
            by: 'admin',
            now
        })
        expect((await start(member)).status).toBe(201)
    })

    it.each([false, true])('refreshes an older project pointer (read fails: %s)', async (unavailable) => {
        const original = await store.getProject(projectId)
        await publish()
        let reads = 0
        app = build({
            getProject: async (id) => {
                if (++reads === 1) return original
                if (unavailable) throw new Error('test project pointer read failure')
                return store.getProject(id)
            }
        })
        const owner = person('owner')
        const key = ids.next()
        const response = await start(owner, {}, { 'idempotency-key': key })
        expect(response.status).toBe(unavailable ? 503 : 201)
        expect(reads).toBe(2)
        if (unavailable) {
            expect(await json(response)).toMatchObject({ code: 'run.snapshot_unavailable' })
            expect(await store.findRunRequest(scope, `user:${owner}:${key}`)).toBeUndefined()
            expect(await store.listJobs()).toEqual([])
        }
    })

    it('evaluates the project slug from the same revision as the rules', async () => {
        const original = await store.getProject(projectId)
        await publish({
            slug: 'renamed',
            rules: [operation({ disable: ['ship'] }, "project.slug == 'renamed'")]
        })
        app = build({
            getProject: async () => original && { ...original, publishedRevisionId: rev }
        })
        expect(await json(await start(person('owner')))).toMatchObject({ code: 'run.rule_blocked' })
    })

    it('expires the overdue holder and admits a new approval request by the database clock', async () => {
        person('admin')
        await publish({ action: { guards: { approvals: { required: 1, expiresAfter: '1m' } } } })
        const owner = person('owner')
        const headers = { 'idempotency-key': ids.next() }
        const accepted = await start(owner, {}, headers)
        expect(accepted.status).toBe(201)
        const { run: first } = await json(accepted)
        // Past the deadline for the app's clock only.
        requestTime = new Date(now.getTime() + 60_000)
        expect(await json(await start(owner))).toMatchObject({ code: 'run.lock_conflict' })
        expect((await store.getRun(first.id))?.status).toBe('awaiting_approval')
        overdue(first.id)
        const next = await start(owner)
        expect(next.status).toBe(201)
        expect(await json(next)).toMatchObject({ run: { status: 'awaiting_approval' } })
        const replay = await start(owner, {}, headers)
        expect(replay.status).toBe(200)
        expect(await json(replay)).toMatchObject({ run: { id: first.id, status: 'expired' } })
        expect(await store.listRunEvents(first.id)).toMatchObject([
            { toStatus: 'awaiting_approval' },
            { toStatus: 'expired', payload: { reason: 'approval_expired' } }
        ])
        expect(await store.listJobs()).toEqual([])
    })

    it('returns an expired approval on a replay even before a sweep or another press', async () => {
        await publish({ action: { guards: { approvals: { required: 1, expiresAfter: '1m' } } } })
        const due = pastApprovalDeadline()
        person('admin')
        const owner = person('owner')
        const headers = { 'idempotency-key': ids.next() }
        const { run } = await json(await start(owner, {}, headers))
        requestTime = due
        const wrongBody = await start(owner, { reason: 'Different request' }, headers)
        expect(wrongBody.status).toBe(422)
        expect(await json(wrongBody)).toMatchObject({ code: 'idempotency.mismatch' })
        expect((await store.getRun(run.id))?.status).toBe('awaiting_approval')
        const replays = await Promise.all([start(owner, {}, headers), start(owner, {}, headers)])
        for (const replay of replays) {
            expect(replay.status).toBe(200)
            expect(await json(replay)).toMatchObject({ run: { id: run.id, status: 'expired', version: 2 } })
        }
        expect(await store.listRunEvents(run.id)).toHaveLength(2)
        expect(await store.listJobs()).toEqual([])
    })

    it('throttles by signed-in user and preserves the key for retry', async () => {
        const owner = person('owner')
        const stale = () => start(owner, { releaseRevision: 0 })
        expect((await asIfSent(29, stale)).status).toBe(422)
        expect((await stale()).status).toBe(422)
        const headers = { 'idempotency-key': ids.next() }
        const refused = await start(owner, {}, headers)
        expect(refused.status).toBe(429)
        expect(refused.headers.get('retry-after')).toBe('60')
        expect(await store.listJobs()).toEqual([])
        expect((await start(person('owner'), { releaseRevision: 0 })).status).toBe(422)
        requestTime = new Date(now.getTime() + 60_000)
        expect((await start(owner, {}, headers)).status).toBe(201)
    })

    it('releases the approval lock when its action changes but not for unrelated publishes', async () => {
        const initial = { guards: { approvals: { required: 1 } } }
        person('admin')
        person('admin')
        await publish({ action: initial })
        const owner = person('owner')
        const headers = { 'idempotency-key': ids.next() }
        const old = rev
        const accepted = await start(owner, {}, headers)
        expect(accepted.status).toBe(201)
        const { run } = await json(accepted)
        await publish({ slug: 'renamed', action: { ...initial, label: 'New caption' } })
        expect(await json(await start(owner))).toMatchObject({ code: 'run.lock_conflict' })
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        expect(await json(await start(owner, { rev: old }, headers))).toMatchObject({
            run: { id: run.id, status: 'expired', version: 2 }
        })
        expect(await store.listRunEvents(run.id)).toMatchObject([
            { toStatus: 'awaiting_approval' },
            { fromStatus: 'awaiting_approval', toStatus: 'expired', payload: { reason: 'config_changed' } }
        ])
        expect((await start(owner)).status).toBe(201)
    })

    it.each([
        ['protection', { protected: true }],
        ['step-up', { policies: { approvals: { required: 1 }, stepUp: true } }],
        ['quorum', { policies: { approvals: { required: 2 } } }],
        ['deadline', { policies: { approvals: { required: 1, expiresAfter: '2h' } } }],
        ['self-approval', { policies: { approvals: { required: 1, preventSelfApproval: false } } }],
        [
            'approver allowlist',
            { policies: { approvals: { required: 1, approvers: { roles: ['project_admin'] } } } }
        ]
    ] as const)(
        'expires only waiting approvals for the environment with changed %s',
        async (change, update) => {
            const initial = {
                policies: {
                    approvals: {
                        required: 1,
                        expiresAfter: '24h',
                        approvers: {
                            roles: ['approver', 'project_admin'],
                            users: ['Build@acme.test']
                        }
                    }
                }
            }
            const targets = {
                action: {
                    availability: { ...action.availability, environments: ['staging', 'qa'] },
                    lock: { scope: 'environment' }
                },
                extraEnvironments: [{ id: 'qa', name: 'QA', ...initial }]
            }
            person('admin')
            person('admin')
            await publish({ ...targets, environment: initial })
            const owner = person('owner')
            const headers = { 'idempotency-key': ids.next() }
            const revision = rev
            const accepted = await start(owner, {}, headers)
            expect(accepted.status).toBe(201)
            const { run } = await json(accepted)
            expect(run.status).toBe('awaiting_approval')
            const qa = await start(owner, { environmentId: 'qa' })
            expect(qa.status).toBe(201)
            const { run: qaRun } = await json(qa)
            const queued = ids.next()
            expect(
                await store.createRun({
                    id: queued,
                    orgId,
                    projectId,
                    releaseId,
                    actionId: action.id,
                    environmentId: 'staging',
                    status: 'queued',
                    lockKey: null,
                    envKey: null,
                    envExclusive: false,
                    actorId: `user:${owner}`,
                    source: 'web',
                    now
                })
            ).toMatchObject({ created: true })

            await publish({
                ...targets,
                environment: {
                    color: 'amber',
                    policies: {
                        approvals: {
                            ...initial.policies.approvals,
                            expiresAfter: '1d',
                            approvers: {
                                roles: ['project_admin', 'approver'],
                                users: ['build@acme.test']
                            }
                        }
                    }
                }
            })
            expect(await store.getRun(run.id)).toMatchObject({ status: 'awaiting_approval' })
            const approvals =
                'policies' in update
                    ? { ...initial.policies.approvals, ...update.policies.approvals }
                    : initial.policies.approvals
            await publish({
                ...targets,
                environment: {
                    ...update,
                    policies: { ...('policies' in update ? update.policies : {}), approvals }
                }
            })
            expect(await json(await start(owner, { rev: revision }, headers))).toMatchObject({
                run: { id: run.id, status: 'expired', version: 2 }
            })
            expect(await store.listRunEvents(run.id)).toMatchObject([
                { toStatus: 'awaiting_approval' },
                { toStatus: 'expired', payload: { reason: 'config_changed' } }
            ])
            expect(await store.getRun(qaRun.id)).toMatchObject({ status: 'awaiting_approval' })
            expect(await store.getRun(queued)).toMatchObject({ status: 'queued', version: 1 })
            expect(await store.listRunEvents(queued)).toEqual([])
            expect(await store.listJobs()).toEqual([])
            if (change === 'step-up') {
                sessionAt = new Date(now.getTime() - 301_000)
                const denied = await start(owner)
                expect(denied.status).toBe(403)
                expect(await json(denied)).toMatchObject({ code: 'auth.step_up_required' })
                sessionAt = now
            }
            expect((await start(owner, {}, { 'X-Grant-Confirm': 'yes' })).status).toBe(201)
        }
    )

    it('requires typed confirmation and a reason when a rule warns', async () => {
        await publish({ rules: [operation({ warn: ['ship'] })] })
        const owner = person('owner')
        const unconfirmed = await start(owner, {}, { 'X-Grant-Confirm': 'yes' })
        expect(unconfirmed.status).toBe(428)
        expect(await json(unconfirmed)).toMatchObject({
            warnings: [{ ruleId: 'gate', reason: 'Release rule' }]
        })
        expect((await start(owner, {}, { 'X-Grant-Confirm': 'Staging' })).status).toBe(422)
        expect(
            (await start(owner, { reason: 'This is intentional.' }, { 'X-Grant-Confirm': 'Staging' })).status
        ).toBe(201)
    })

    it('enforces protected confirmation, fresh sign-in and the approval floor', async () => {
        person('admin')
        await publish({
            environment: { protected: true, policies: { approvals: { required: 0 }, stepUp: false } },
            action: { guards: { confirm: 'none', stepUp: false } }
        })
        const owner = person('owner')
        expect((await start(owner)).status).toBe(428)
        sessionAt = new Date(now.getTime() - 301_000)
        expect(await json(await start(owner, {}, { 'X-Grant-Confirm': 'yes' }))).toMatchObject({
            code: 'auth.step_up_required'
        })
        sessionAt = now
        sessionExpiry = now
        const expiredKey = ids.next()
        const expired = await start(owner, {}, { 'X-Grant-Confirm': 'yes', 'idempotency-key': expiredKey })
        expect(expired.status).toBe(403)
        expect(await json(expired)).toMatchObject({ code: 'auth.step_up_required' })
        expect(await store.findRunRequest({ orgId }, `user:${owner}:${expiredKey}`)).toBeUndefined()
        expect(await store.listJobs()).toEqual([])
        sessionExpiry = new Date(now.getTime() + 60_000)
        const admitted = await start(owner, {}, { 'X-Grant-Confirm': 'yes' })
        expect(admitted.status).toBe(201)
        expect(await json(admitted)).toMatchObject({ run: { status: 'awaiting_approval' } })
        expect(await store.listJobs()).toEqual([])
    })

    it('refuses a provider sign-in, then runs once under the same key after a passkey proof', async () => {
        person('admin')
        await publish({ environment: { protected: true } })
        const owner = person('owner')
        const signedIn = people.get(owner) as Person
        const key = ids.next()
        const headers = { 'X-Grant-Confirm': 'yes', 'idempotency-key': key }
        Object.assign(signedIn, { passkeyAt: null, lacks: 'passkey' })
        const none = await start(owner, {}, headers)
        expect(none.status).toBe(403)
        expect(await json(none)).toMatchObject({ code: 'auth.passkey_required' })
        signedIn.lacks = undefined
        expect(await json(await start(owner, {}, headers))).toMatchObject({ code: 'auth.step_up_required' })
        expect(await store.findRunRequest({ orgId }, `user:${owner}:${key}`)).toBeUndefined()

        signedIn.passkeyAt = now
        const admitted = await start(owner, {}, headers)
        expect(admitted.status).toBe(201)
        const { run } = await json(admitted)
        expect(await json(await start(owner, {}, headers))).toMatchObject({ run: { id: run.id } })
    })

    it('refuses no step-up for a run that a request with the same key had accepted meanwhile', async () => {
        await publish({ action: { guards: { stepUp: true } } })
        const owner = person('owner')
        const signedIn = people.get(owner) as Person
        const headers = { 'idempotency-key': ids.next() }
        const { run } = await json(await start(owner, {}, headers))
        // The retry finds no proof, and its first lookup runs before the other request's write.
        signedIn.passkeyAt = null
        Object.defineProperty(signedIn, 'lacks', {
            get: () => {
                throw new Error('asked what a run already accepted lacks')
            }
        })
        const find = store.findRunRequest.bind(store)
        let lookups = 0
        app = build({
            findRunRequest: async (...query) => (lookups++ === 0 ? undefined : find(...query))
        })

        expect(await json(await start(owner, {}, headers))).toMatchObject({ run: { id: run.id } })
    })

    it('judges the proof the session has once the body is in, however long it is held back', async () => {
        await publish({ action: { guards: { stepUp: true } } })
        const owner = person('owner')
        const signedIn = people.get(owner) as Person
        const body = heldBack(
            { releaseId, releaseRevision: 1, rev, actionId: 'ship', environmentId: 'staging' },
            () => {
                signedIn.passkeyAt = null
            }
        )
        const headers = {
            origin: BASE,
            'content-type': 'application/json',
            'idempotency-key': ids.next(),
            cookie: `__Host-grant_session=${owner}`
        }

        const answered = await app.request(`${BASE}/api/v1/runs`, {
            method: 'POST',
            headers,
            body,
            duplex: 'half'
        } as RequestInit)

        expect(await json(answered)).toMatchObject({ code: 'auth.step_up_required' })
        expect(await store.listJobs()).toEqual([])
    })

    it('answers 503, running nothing, when what a step-up lacks cannot be read', async () => {
        await publish({ action: { guards: { stepUp: true } } })
        const owner = person('owner')
        const signedIn = people.get(owner) as Person
        signedIn.passkeyAt = null
        Object.defineProperty(signedIn, 'lacks', {
            get: () => {
                throw new Error('database is down')
            }
        })
        const key = ids.next()

        const answered = await start(owner, {}, { 'idempotency-key': key })

        expect(answered.status).toBe(503)
        expect(answered.headers.get('retry-after')).toBe('1')
        expect(await json(answered)).toMatchObject({ code: 'run.snapshot_unavailable' })
        expect(await store.findRunRequest({ orgId }, `user:${owner}:${key}`)).toBeUndefined()
    })

    it('intersects the allowlist with role permission, and then looks at the freeze of the environment', async () => {
        const owner = person('owner')
        await publish({ action: { guards: { run: { groups: ['release-team'] } } } })
        expect(await json(await start(owner))).toMatchObject({ code: 'run.not_in_run_list', teamsOnly: true })
        // With an address named beside the team, it is not the team that keeps this person out.
        await publish({
            action: { guards: { run: { groups: ['release-team'], users: ['else@acme.test'] } } }
        })
        const named = await json(await start(owner))
        expect(named).toMatchObject({ code: 'run.not_in_run_list' })
        expect(named).not.toHaveProperty('teamsOnly')
        await publish({
            environment: {
                policies: {
                    freezeDates: [
                        {
                            id: 'freeze',
                            start: later(-3_600_000),
                            end: later(3_600_000),
                            reason: 'Maintenance'
                        }
                    ]
                }
            }
        })
        // The calendar is judged at the database's time, which these fixtures do not otherwise set.
        app = build({ databaseTime: async () => requestTime })
        const window = await start(owner)
        expect(window.status).toBe(423)
        expect(await json(window)).toMatchObject({
            code: 'run.freeze_active',
            freezeReason: 'Maintenance',
            freezeEndsAt: later(3_600_000)
        })
        expect(await store.listJobs()).toEqual([])
    })

    it.each([
        ['block', 'break_glass'],
        ['break_glass', 'block'],
        ['break_glass', 'break_glass']
    ] as const)(
        'holds a freeze while there is no break-glass (%s action, %s environment)',
        async (actionPolicy, environmentPolicy) => {
            await publish({
                action: { guards: { freeze: actionPolicy } },
                environment: {
                    policies: {
                        freezeBehavior: environmentPolicy,
                        freezeDates: [
                            {
                                id: 'maintenance',
                                start: later(-3_600_000),
                                end: later(3_600_000),
                                reason: 'Maintenance'
                            }
                        ]
                    }
                }
            })
            app = build({ databaseTime: async () => requestTime })
            const owner = person('owner')
            const key = ids.next()
            const response = await start(owner, {}, { 'idempotency-key': key })
            expect(response.status).toBe(423)
            expect(await json(response)).toMatchObject({ code: 'run.freeze_active' })
            expect(await store.findRunRequest(scope, `user:${owner}:${key}`)).toBeUndefined()
            expect(await store.listJobs()).toEqual([])
        }
    )

    it.each(['environment', 'status', 'release type', 'expression'] as const)(
        'checks %s availability before the freeze of the environment',
        async (criterion) => {
            await publish({
                ...(criterion === 'release type' && {
                    extraReleaseTypes: [
                        {
                            id: 'ops',
                            name: 'Ops',
                            detection: { sources: [{ kind: 'api' }] },
                            matching: { tagPattern: { value: 'ops-*' } }
                        }
                    ]
                }),
                action: {
                    availability: {
                        ...action.availability,
                        ...(criterion === 'environment' && { environments: [] }),
                        ...(criterion === 'status' && { releaseStatuses: ['failed'] }),
                        ...(criterion === 'release type' && { releaseTypes: ['ops'] }),
                        ...(criterion === 'expression' && {
                            visibleWhen: 'environment.withinBusinessHours == false'
                        })
                    }
                },
                environment: {
                    policies: {
                        freezeDates: [
                            {
                                id: 'maintenance',
                                start: later(-3_600_000),
                                end: later(3_600_000),
                                reason: 'Maintenance'
                            }
                        ]
                    }
                }
            })
            app = build({ databaseTime: async () => requestTime })
            const owner = person('owner')
            const key = ids.next()
            const response = await start(owner, {}, { 'idempotency-key': key })
            expect(response.status).toBe(409)
            expect(await json(response)).toMatchObject({
                code: 'run.unavailable',
                reason: criterion === 'expression' ? 'VISIBLE_WHEN' : 'AVAILABILITY'
            })
            expect(await store.findRunRequest(scope, `user:${owner}:${key}`)).toBeUndefined()
            expect(await store.listJobs()).toEqual([])
        }
    )

    it('rejects invalid form values and an obsolete published revision', async () => {
        const owner = person('owner')
        const old = rev
        await publish({
            action: {
                inputs: [
                    {
                        key: 'ticket',
                        label: 'Ticket',
                        type: 'text',
                        required: true,
                        validation: { pattern: 'OPS-[0-9]+' }
                    }
                ]
            }
        })
        expect(await json(await start(owner, { rev: old }))).toMatchObject({ code: 'run.stale_revision' })
        expect((await start(owner)).status).toBe(422)
        expect((await start(owner, { inputs: { ticket: 'bad' } })).status).toBe(422)
        expect((await start(owner, { inputs: { ticket: 'OPS-1', unknown: 'x' } })).status).toBe(422)
        expect((await start(owner, { inputs: { ticket: 'OPS-1' } })).status).toBe(201)
    })

    it('rejects a press from before a rebuild unless the exact request was already admitted', async () => {
        const owner = person('owner')
        const headers = { 'idempotency-key': ids.next() }
        expect((await start(owner, { releaseRevision: undefined })).status).toBe(422)
        const admitted = await start(owner, {}, headers)
        expect(admitted.status).toBe(201)
        const original = await json(admitted)
        const release = await store.getRelease(scope, releaseId)
        if (!release) throw new Error('test release missing')
        expect(
            await store.updateRelease(
                scope,
                {
                    id: releaseId,
                    expected: { rowVersion: release.rowVersion },
                    set: { revision: 2 },
                    now
                },
                { events: [], jobs: [] }
            )
        ).toMatchObject({ revision: 2 })
        expect(await json(await start(owner))).toMatchObject({ code: 'run.stale_revision' })
        const replay = await start(owner, {}, headers)
        expect(replay.status).toBe(200)
        expect(await json(replay)).toEqual(original)
        expect(await store.listJobs()).toHaveLength(1)
    })

    it('leaves no run, event or job if a project role is revoked after evaluation', async () => {
        const userId = person('member')
        const binding = { projectId, userId, expiresAt: null, by: 'admin', now }
        await store.setProjectRoles(scope, { ...binding, roles: ['deployer'], ids: [ids.next()] })
        let attempted = ''
        app = build({
            createRun: async (run, jobs) => {
                attempted = run.id
                await store.setProjectRoles(scope, { ...binding, roles: [], ids: [] })
                return store.createRun(run, jobs)
            }
        })
        const response = await start(userId)
        expect(response.status).toBe(403)
        expect(await json(response)).toMatchObject({ code: 'run.access_changed' })
        expect(attempted).not.toBe('')
        expect(await store.getRun(attempted)).toBeUndefined()
        expect(await store.listRunEvents(attempted)).toEqual([])
        expect(await store.listJobs()).toEqual([])
    })

    it('returns an authorized concurrent replay after a write reports changed project access', async () => {
        const owner = person('owner')
        let winner = ''
        app = build({
            createRun: async (run, jobs) => {
                const accepted = await store.createRun(run, jobs)
                if (!accepted.created) throw new Error('test run was not admitted')
                winner = accepted.run.id
                return { created: false, reason: 'access_changed' }
            }
        })
        const response = await start(owner)
        expect(response.status).toBe(200)
        expect(await json(response)).toMatchObject({ run: { id: winner } })
        expect(await store.listJobs()).toHaveLength(1)
    })

    it('refuses a project role that expires between evaluation and admission', async () => {
        const userId = person('member')
        // Still ahead for the app's clock, which is not the one the write asks.
        const deadline = new Date(Date.now() + 200)
        await store.setProjectRoles(scope, {
            projectId,
            userId,
            roles: ['deployer'],
            ids: [ids.next()],
            expiresAt: deadline,
            by: 'admin',
            now
        })
        app = build({
            createRun: async (run, jobs) => {
                await new Promise((resolve) => setTimeout(resolve, 300))
                return store.createRun(run, jobs)
            }
        })
        expect(await json(await start(userId))).toMatchObject({ code: 'run.access_changed' })
        expect(await store.listJobs()).toEqual([])
    })

    it.each([
        ['stale', 409, 'run.stale_revision'],
        ['revision_busy', 503, 'run.snapshot_unavailable'],
        ['access_busy', 503, 'run.access_unavailable'],
        ['session_changed', 409, 'auth.session_changed'],
        ['key_conflict', 422, 'idempotency.mismatch'],
        ['lock_conflict', 409, 'run.lock_conflict'],
        ['outside_window', 503, 'run.outside_window']
    ] as const)(
        'supplies the verified hash and handles %s at the write boundary',
        async (reason, status, code) => {
            const revision = await store.getRevision(rev)
            if (!revision?.documentHash) throw new Error('test configuration must have a stored hash')
            let attempted: Parameters<Store['createRun']>[0] | undefined
            app = build({
                createRun: async (run) => {
                    attempted = run
                    return { created: false, reason }
                }
            })
            const response = await start(person('owner'))
            expect(response.status).toBe(status)
            expect(await json(response)).toMatchObject({ code })
            expect(attempted).toMatchObject({
                admission: { configRevisionId: rev, configDocumentHash: revision.documentHash }
            })
            expect(await store.listJobs()).toEqual([])
        }
    )

    it('leaves no run, event or job if the release changes after evaluation', async () => {
        let attempted = ''
        app = build({
            createRun: async (run, jobs) => {
                attempted = run.id
                const release = await store.getRelease(scope, releaseId)
                if (!release) throw new Error('test release missing')
                expect(
                    await store.updateRelease(
                        scope,
                        {
                            id: releaseId,
                            expected: { rowVersion: release.rowVersion },
                            set: { status: 'building' },
                            now
                        },
                        { events: [], jobs: [] }
                    )
                ).toBeDefined()
                return store.createRun(run, jobs)
            }
        })
        expect(await json(await start(person('owner')))).toMatchObject({ code: 'run.stale_revision' })
        expect(await store.getRun(attempted)).toBeUndefined()
        expect(await store.listRunEvents(attempted)).toEqual([])
        expect(await store.listJobs()).toEqual([])
    })
})

describe('POST /api/v1/runs holds the write to the session', () => {
    const sql = (text: string, ...args: unknown[]) =>
        authDb()
            .$client.prepare(text)
            .run(...args)
    const written = () =>
        authDb()
            .$client.prepare(
                'SELECT (SELECT count(*) FROM run) AS runs, (SELECT count(*) FROM run_event) AS events, (SELECT count(*) FROM job) AS jobs'
            )
            .get()

    it.each([
        ['without step-up', false, 86_400_000],
        ['for a run that needed step-up', true, 300_001]
    ])('sends the session it judged, %s', async (_what, stepUp, lasts) => {
        await publish({ action: { guards: { stepUp } } })
        const createRun = vi.fn(store.createRun)
        app = build({ createRun })
        const owner = person('owner')
        expect((await start(owner)).status).toBe(201)
        expect(createRun.mock.calls[0]?.[0].admission?.session).toEqual({
            sessionId: sessionIds.get(owner),
            userId: owner,
            createdAt: sessionAt,
            validUntil: now.getTime() + lasts
        })
    })

    const signOut = (user: string) => sql('DELETE FROM auth_session WHERE user_id = ?', user)
    const switchOrganization = (user: string) => {
        const other = ids.next()
        person('owner', other)
        sql(
            'INSERT INTO auth_member (id, organization_id, user_id, role, created_at) SELECT ?, ?, id, ?, created_at FROM auth_user WHERE id = ?',
            ids.next(),
            other,
            'member',
            user
        )
        sql('UPDATE auth_session SET active_organization_id = ? WHERE user_id = ?', other, user)
    }
    const leave = (user: string) => sql('DELETE FROM auth_member WHERE user_id = ?', user)

    it.each([
        ['the session is deleted', signOut],
        ['the session switches organization', switchOrganization],
        ['the membership is removed', leave]
    ])('stores and expires nothing when %s between the checks and the write', async (_what, revoke) => {
        await publish({ action: { guards: { approvals: { required: 1 } } } })
        const admin = person('admin')
        const owner = person('owner')
        const holder = (await json(await start(admin))).run
        overdue(holder.id)
        const before = written()
        app = build({
            createRun: (run, jobs) => {
                revoke(owner)
                return store.createRun(run, jobs)
            }
        })
        const response = await start(owner)
        expect(response.status).toBe(409)
        const body = await json(response)
        expect(body).toMatchObject({ code: 'auth.session_changed' })
        expect(body).not.toHaveProperty('run')
        expect(written()).toEqual(before)
        expect((await store.getRun(holder.id))?.status).toBe('awaiting_approval')
    })

    it('does not hand a concurrent winner to a session revoked before the write', async () => {
        const owner = person('owner')
        app = build({
            createRun: async (run, jobs) => {
                expect(await store.createRun(run, jobs)).toMatchObject({ created: true })
                signOut(owner)
                return store.createRun({ ...run, id: ids.next() })
            }
        })
        const response = await start(owner)
        expect(response.status).toBe(409)
        const body = await json(response)
        expect(body).toMatchObject({ code: 'auth.session_changed' })
        expect(body).not.toHaveProperty('run')
    })

    it('refuses before the write a session already over by the database clock', async () => {
        // A calendar, so that the route has the database's time at hand.
        const past = { id: 'past', reason: 'Past', start: later(-7_200_000), end: later(-3_600_000) }
        await publish({ environment: { policies: { freezeDates: [past] } } })
        const createRun = vi.fn(store.createRun)
        app = build({ createRun, databaseTime: async () => sessionExpiry })
        const response = await start(person('owner'))
        expect(response.status).toBe(409)
        expect(await json(response)).toMatchObject({ code: 'auth.session_changed' })
        expect(createRun).not.toHaveBeenCalled()
    })

    it('asks to sign in again when step-up freshness is over by the database clock', async () => {
        await publish({ action: { guards: { stepUp: true } } })
        // Ten minutes old for the database, while the app's clock, far behind, still calls it fresh.
        sessionAt = new Date(now.getTime() - 600_000)
        requestTime = new Date(sessionAt.getTime() + 1_000)
        const createRun = vi.fn(store.createRun)
        app = build({ createRun })
        const response = await start(person('owner'))
        expect(response.status).toBe(403)
        expect(await json(response)).toMatchObject({ code: 'auth.step_up_required' })
        expect(createRun).not.toHaveBeenCalled()
    })

    it('refuses at the write a step-up that stopped being fresh after the checks', async () => {
        await publish({ action: { guards: { stepUp: true } } })
        // Two seconds of freshness left.
        sessionAt = new Date(Date.now() - 298_000)
        app = build({
            createRun: async (run, jobs) => {
                await new Promise((resolve) => setTimeout(resolve, 2_100))
                return store.createRun(run, jobs)
            }
        })
        const response = await start(person('owner'))
        expect(response.status).toBe(409)
        expect(await json(response)).toMatchObject({ code: 'auth.session_changed' })
        expect(written()).toEqual({ runs: 0, events: 0, jobs: 0 })
    })

    it('sends the session read last when it judges a run again', async () => {
        const bounds: (number | undefined)[] = []
        app = build({
            createRun: async (run, jobs) => {
                bounds.push(run.admission?.session?.validUntil)
                if (bounds.length > 1) return store.createRun(run, jobs)
                // The session was renewed while the first attempt ran.
                sessionExpiry = new Date(now.getTime() + 3_600_000)
                return { created: false, reason: 'outside_window' }
            }
        })
        expect((await start(person('owner'))).status).toBe(201)
        expect(bounds).toEqual([now.getTime() + 86_400_000, now.getTime() + 3_600_000])
    })

    type Write = Parameters<Store['createRun']>[0]
    const other = (run: Write) => ({ ...run, id: ids.next(), idempotencyKey: ids.next() })
    it.each([
        ['a duplicate', 200, {}, (run: Write) => store.createRun({ ...run, id: ids.next() })],
        [
            'a key used in another project',
            422,
            { code: 'idempotency.mismatch', title: 'Idempotency key already used' },
            (run: Write) =>
                store.createRun({ ...run, id: ids.next(), projectId: ids.next(), admission: undefined })
        ],
        ['a lock', 409, { code: 'run.lock_conflict' }, (run: Write) => store.createRun(other(run))],
        [
            'a refused rerun',
            409,
            {
                code: 'run.rerun_not_allowed',
                detail: expect.stringContaining(
                    'Runs that ended without being sent to a provider do not count.'
                ),
                blockedBy: { number: 1, status: 'succeeded' }
            },
            async (run: Write) => {
                await store.createRun(other(run))
                sql("UPDATE run SET status = 'succeeded'")
            }
        ]
    ] as const)(
        'answers a live session as before when the write meets %s',
        async (_what, status, body, first) => {
            app = build({
                createRun: async (run, jobs) => {
                    await first(run)
                    return store.createRun(run, jobs)
                }
            })
            const response = await start(person('owner'))
            expect(response.status).toBe(status)
            expect(await json(response)).toMatchObject(body)
            expect(written()).toMatchObject({ runs: 1, jobs: 0 })
        }
    )

    const busy = async () => ({ created: false, reason: 'access_busy' }) as const

    it('tries a busy write three times in all, then says it created no run', async () => {
        const createRun = vi.fn(busy)
        app = build({ createRun })
        const response = await start(person('owner'))
        expect(response.status).toBe(503)
        expect(response.headers.get('retry-after')).toBe('1')
        expect(await response.json()).toMatchObject({
            code: 'run.access_unavailable',
            detail: expect.stringMatching(/^This attempt created no run.*same idempotency key again\.$/)
        })
        expect(createRun).toHaveBeenCalledTimes(3)
    })

    it('sends the very same write again after a pause, and stores one run', async () => {
        const sent: { input: string; at: number }[] = []
        app = build({
            createRun: async (run, jobs) => {
                sent.push({ input: JSON.stringify([run, jobs]), at: performance.now() })
                return sent.length < 3 ? busy() : store.createRun(run, jobs)
            }
        })
        expect((await start(person('owner'))).status).toBe(201)
        expect(sent).toHaveLength(3)
        expect(new Set(sent.map(({ input }) => input)).size).toBe(1)
        // Timers may fire a moment early; the pause is 50 ms or more.
        const pauses = sent.slice(1).map(({ at }, i) => at - (sent[i]?.at ?? at))
        expect(Math.min(...pauses)).toBeGreaterThanOrEqual(45)
        expect(written()).toEqual({ runs: 1, events: 1, jobs: 1 })
    })

    it('never repeats a write that may have been saved', async () => {
        const createRun = vi.fn(store.createRun).mockImplementationOnce(busy)
        createRun.mockImplementationOnce(async (run, jobs) => {
            await store.createRun(run, jobs)
            throw new Error('connection lost')
        })
        app = build({ createRun })
        const response = await start(person('owner'))
        expect(response.status).toBe(503)
        expect(await json(response)).toMatchObject({ code: 'run.write_unconfirmed' })
        expect(createRun).toHaveBeenCalledTimes(2)
    })

    it('stops trying once the request is aborted', async () => {
        const request = new AbortController()
        const createRun = vi.fn(async () => {
            request.abort()
            return busy()
        })
        app = build({ createRun })
        const response = await start(person('owner'), {}, {}, request.signal)
        expect(response.status).toBe(503)
        expect(createRun).toHaveBeenCalledTimes(1)
    })

    const unread = async () => Promise.reject(new Error('down'))
    it.each([
        ['for a step-up sign-in', true, {}, 503, 'auth.clock_skew'],
        [
            'unless the database time cannot be read',
            false,
            { databaseTime: unread },
            409,
            'auth.session_changed'
        ]
    ])('says the clocks differ, %s', async (_what, stepUp, reads, status, code) => {
        await publish({ action: { guards: { stepUp } } })
        // Signed in a minute ahead of the database's clock.
        sessionAt = new Date(Date.now() + 60_000)
        app = build(reads)
        const response = await start(person('owner'))
        expect(response.status).toBe(status)
        expect(await json(response)).toMatchObject({ code })
        expect(written()).toEqual({ runs: 0, events: 0, jobs: 0 })
    })
})
