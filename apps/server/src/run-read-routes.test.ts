// SPDX-License-Identifier: Apache-2.0
// Reading runs over the API end to end. What the queries themselves select is in the store contract tests.
import { documentHash, RUN_EVENT_TYPES } from '@grantgate/config-model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    answer,
    appFor,
    approver,
    BASE,
    clock,
    exec,
    grant,
    ids,
    orgId,
    people,
    person,
    post,
    projectId,
    publish,
    releaseId,
    requester,
    rev,
    rows,
    setUp,
    start,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'
import { REQUESTERS_SHOWN, RUN_EVENTS_SHOWN, RUNS_READ_FOR_REQUESTERS } from './run-read-routes.ts'

let app: ReturnType<typeof appFor>
let logs: object[]

// biome-ignore lint/suspicious/noExplicitAny: read loosely, the tests say which fields they expect.
type Answer = Record<string, any>

const read = async (user: string | undefined, path: string): Promise<Answer> => {
    const response = await app.request(`${BASE}/api/v1${path}`, {
        headers: user ? { cookie: `__Host-grant_session=${user}` } : {}
    })
    const body = (await response.json()) as Answer
    return { ...body, http: response.status }
}

const get = (user: string | undefined, query: string) => read(user, `/runs${query}`)
const list = (query = `?projectId=${projectId}`, user = approver) => get(user, query)
const view = (runId: string, user = approver) => read(user, `/runs/${runId}`)
const idsOf = (body: { items?: { id: string }[] }) => body.items?.map(({ id }) => id)
const refusedOf = (body: Answer) => body.errors?.map(({ pointer }: { pointer: string }) => pointer)

/** As a run that has ended and freed its lock. */
const end = (runId: string) =>
    exec("UPDATE run SET status = 'failed', lock_key = NULL, env_key = NULL WHERE id = ?", runId)

beforeEach(async () => {
    await setUp()
    logs = []
    const log = { error: (fields: object, message: string) => logs.push({ ...fields, message }) }
    // The run callbacks check a run token on their paths, which must not answer for a read.
    app = appFor(
        { runReads: { store, clock, ids, log }, runDecisions: { store, clock, ids, log } },
        { runs: {} as never }
    )
})

afterEach(tearDown)

describe('GET /api/v1/runs', () => {
    it('lists a project’s runs by the names of the revision each was admitted with', async () => {
        const first = await waiting()
        end(first)
        const admitted = rev
        await publish({ action: { label: 'Deploy' }, environment: { name: 'Pre-production' } })
        expect(rev).not.toBe(admitted)
        const second = await waiting()

        const body = await list()

        expect(body).toMatchObject({ http: 200, nextCursor: null })
        expect(idsOf(body)).toEqual([second, first])
        expect(body.items[1]).toEqual({
            id: first,
            number: 1,
            status: 'failed',
            project: { id: projectId, slug: 'web', name: 'Web' },
            action: { id: 'ship', label: 'Ship' },
            environment: { id: 'staging', name: 'Staging' },
            release: { id: releaseId, tag: 'v1.2.0', version: expect.stringContaining('1.2.0') },
            releaseRevision: 1,
            requester: { id: requester, name: 'A' },
            source: 'web',
            createdAt: expect.any(String),
            startedAt: null,
            // No server path ends a run `failed` with no start; of one that reads so, nothing is claimed.
            unstarted: 'not_known',
            finishedAt: null,
            updatedAt: expect.any(String),
            expiresAt: expect.any(String),
            approvals: { required: 1, recorded: 0 },
            dispatchUncertain: false,
            external: null
        })
        expect(body.items[0]).toMatchObject({
            action: { label: 'Deploy' },
            environment: { name: 'Pre-production' }
        })
        expect(JSON.stringify(body)).not.toContain('@acme.test')
        expect(logs).toEqual([])
    })

    it('gives where each run is at its provider, as its own page does', async () => {
        const id = await waiting()
        const token = `grant_ci_${'a1'.repeat(16)}`
        setRun(id, {
            external_ref: JSON.stringify({
                id: 42,
                url: `https://ci.acme.test/42?token=${token}`,
                data: { repo: 'zz-ref-data' },
                token: 'zz-ref-token'
            })
        })

        const body = await list()

        const external = { id: 42, url: 'https://ci.acme.test/42?token=[REDACTED:grant-token]' }
        expect(body.items).toMatchObject([{ id, external }])
        expect(JSON.stringify(body)).not.toContain('zz-')
        expect(await view(id)).toMatchObject({ run: { external } })
    })

    it.each([
        ['its hash', "UPDATE config_revision SET document_hash = 'x' || document_hash WHERE id = ?"],
        [
            'its text',
            'UPDATE config_revision SET document = replace(document, \'"Ship"\', \'"Sh1p"\') WHERE id = ?'
        ]
    ])('shows ids, and logs it, when a revision no longer matches %s', async (_what, tamper) => {
        const id = await waiting()
        exec(tamper, rev)

        const body = await list()

        expect(body.items).toMatchObject([
            { id, action: { id: 'ship', label: 'ship' }, environment: { id: 'staging', name: 'staging' } }
        ])
        expect(logs).toEqual([
            {
                runId: id,
                projectId,
                revisionId: rev,
                message: 'a revision a run is read with could not be verified, so nothing is taken from it'
            }
        ])
    })

    it.each([
        ['nothing but blanks', '  '],
        ['an address', 'alice@acme.test'],
        ['one that holds an address', 'Alice (alice@acme.test)']
    ])('gives no name for one that is %s', async (_what, name) => {
        await waiting()
        exec('UPDATE auth_user SET name = ? WHERE id = ?', name, requester)

        const body = await list()

        expect(body.items[0].requester).toEqual({ id: requester, name: null })
        expect(JSON.stringify(body)).not.toContain('@acme.test')
    })

    it('gives no name for one that is the account’s address, and keeps one with a lone @', async () => {
        await waiting()
        const nameOf = async () => (await list()).items[0].requester.name
        exec('UPDATE auth_user SET name = email WHERE id = ?', requester)
        expect(await nameOf()).toBeNull()

        exec('UPDATE auth_user SET name = ? WHERE id = ?', ' Alice @ Acme ', requester)
        expect(await nameOf()).toBe('Alice @ Acme')
    })

    it('leaves out the names of one revision that is no JSON, and lists the rest', async () => {
        const first = await waiting()
        end(first)
        const damaged = rev
        await publish({ action: { label: 'Deploy' } })
        const second = await waiting()
        // Only a damaged database holds such a row: the table refuses it.
        exec('PRAGMA ignore_check_constraints = 1')
        exec("UPDATE config_revision SET document = '{' WHERE id = ?", damaged)
        exec('PRAGMA ignore_check_constraints = 0')

        const body = await list()

        expect(body.http).toBe(200)
        expect(body.items).toMatchObject([
            { id: second, action: { label: 'Deploy' } },
            { id: first, action: { label: 'ship' } }
        ])
        expect(logs).toEqual([expect.objectContaining({ runId: first, revisionId: damaged })])
    })

    it('lists every project’s waiting runs without a project, and nothing else without one', async () => {
        const id = await waiting()

        const body = await list('?status=awaiting_approval')
        expect(idsOf(body)).toEqual([id])

        for (const [query, pointers] of [
            ['', ['/projectId']],
            ['?status=failed', ['/projectId']],
            ['?status=awaiting_approval,failed', ['/projectId']],
            ['?status=awaiting_approval&actionId=ship', ['/actionId']],
            ['?status=awaiting_approval&environmentId=staging', ['/environmentId']],
            ['?status=awaiting_approval&releaseId=1', ['/releaseId']]
        ] as const) {
            const refused = await list(query)
            expect(refused).toMatchObject({ http: 422, code: 'validation.failed' })
            expect(refused.errors.map(({ pointer }: { pointer: string }) => pointer)).toEqual(pointers)
            expect(refused.words.detail.at(-1)).toMatchObject({
                id: pointers[0] === '/projectId' ? 'run.filter.project_required' : 'run.filter.needs_project'
            })
        }
        expect((await list('?status=failed')).detail).toBe(
            "Change Project (Required, except to list every project's runs with status=awaiting_approval), then list again."
        )
    })

    it('filters a project’s runs, and takes the project by its slug', async () => {
        const failed = await waiting()
        end(failed)
        const id = await waiting()

        expect(idsOf(await list('?projectId=web'))).toEqual([id, failed])
        expect(idsOf(await list('?projectId=web&status=failed,queued'))).toEqual([failed])
        expect(idsOf(await list('?projectId=web&actionId=ship&environmentId=staging'))).toEqual([id, failed])
        expect(idsOf(await list('?projectId=web&actionId=other'))).toEqual([])
        expect(idsOf(await list('?projectId=web&environmentId=other'))).toEqual([])
    })

    it('lists the runs of one release of the project', async () => {
        const id = await waiting()

        expect(idsOf(await list(`?projectId=web&releaseId=${releaseId}`))).toEqual([id])
        expect(idsOf(await list(`?projectId=web&releaseId=${releaseId.toUpperCase()}`))).toEqual([id])
        expect(idsOf(await list(`?projectId=web&releaseId=${releaseId}&status=failed`))).toEqual([])
        for (const none of [ids.next(), 'v1.2.0']) {
            expect(await list(`?projectId=web&releaseId=${none}`)).toMatchObject({ http: 200, items: [] })
        }
    })

    it('pages newest first', async () => {
        const older = await waiting()
        end(older)
        const newer = await waiting()

        const first = await list(`?projectId=web&limit=1`)
        expect(idsOf(first)).toEqual([newer])
        const second = await list(`?projectId=web&limit=1&cursor=${first.nextCursor}`)
        expect(second).toMatchObject({ http: 200, nextCursor: null })
        expect(idsOf(second)).toEqual([older])
    })

    it('filters by where a run was asked from, and by who asked as a run gives them', async () => {
        const mine = await waiting()
        end(mine)
        const theirs = await waiting(approver)
        end(theirs)
        const token = await waiting()
        setRun(token, { source: 'api', actor_id: 'token:ci' })
        const of = async (filter: string) => idsOf(await list(`?projectId=web&${filter}`))

        expect(await of('source=api')).toEqual([token])
        expect(await of('source=web,chat')).toEqual([theirs, mine])
        expect(await of('source=agent')).toEqual([])
        for (const run of (await list('?projectId=web')).items) {
            expect(await of(`requester=${run.requester.id}`)).toEqual([run.id])
        }
        expect(await of(`requester=${requester}&source=api`)).toEqual([])
        // Someone of another organization is answered as an id nobody has.
        const stranger = person('owner', { org: ids.next() })
        for (const nobody of [ids.next(), stranger, 'token:other', 'user:']) {
            const none = { http: 200, items: [], nextCursor: null }
            expect(await list(`?projectId=web&requester=${nobody}`)).toEqual(none)
        }
    })

    it('keeps the runs created from `since` and before `until`', async () => {
        const older = await waiting()
        end(older)
        const newer = await waiting()
        setRun(older, { created_at: '2026-12-01T10:00:00.000Z' })
        setRun(newer, { created_at: '2026-12-02T10:00:00.000Z' })
        const of = async (filter: string) => idsOf(await list(`?projectId=web&${filter}`))

        expect(await of('since=2026-12-01T10:00:00Z')).toEqual([newer, older])
        expect(await of('since=2026-12-01T10:00:00.001Z')).toEqual([newer])
        expect(await of('until=2026-12-02T10:00:00Z')).toEqual([older])
        expect(await of('since=2026-12-02T10:00:00Z&until=2026-12-02T10:00:00Z')).toEqual([])
        // With an offset, its + as a URL has to write it.
        expect(await of('since=2026-12-02T17:00:00%2B07:00&until=2026-12-02T17:00:01%2B07:00')).toEqual([
            newer
        ])
    })

    it('pages with these filters on, losing and repeating none', async () => {
        const runs: string[] = []
        for (const day of [1, 2, 3, 4]) {
            const id = await waiting()
            end(id)
            setRun(id, { created_at: `2026-12-0${day}T10:00:00.000Z` })
            runs.push(id)
        }
        const span = 'since=2026-12-02T00:00:00Z&until=2026-12-05T00:00:00Z'
        const filter = `?projectId=web&limit=1&source=web&requester=${requester}&${span}`
        const seen: string[] = []
        let page = await list(filter)
        while (seen.length < runs.length) {
            seen.push(...(idsOf(page) ?? []))
            if (!page.nextCursor) break
            page = await list(`${filter}&cursor=${page.nextCursor}`)
        }

        expect(seen).toEqual(runs.slice(1).reverse())
    })

    it('refuses a source, a requester or a time it cannot read, naming each', async () => {
        const all = await list(
            '?projectId=web&source=web,ci&requester=&since=yesterday&until=2026-02-30T00:00:00Z'
        )
        expect(all).toMatchObject({ http: 422, code: 'validation.failed' })
        expect(refusedOf(all)).toEqual(['/source', '/requester', '/since', '/until'])
        const named = (answer: Awaited<ReturnType<typeof list>>) =>
            (answer.words as { detail: Array<{ id: string }> }).detail
                .map(({ id }) => id)
                .filter((id) => id.startsWith('run.filter.'))
        expect(named(all)).toEqual([
            'run.filter.source',
            'run.filter.id',
            'run.filter.time',
            'run.filter.time'
        ])
        for (const requester of ['a'.repeat(201), '%00']) {
            expect(refusedOf(await list(`?projectId=web&requester=${requester}`))).toEqual(['/requester'])
        }
        // No zone, an offset whose + the URL turned into a space, and years a database cannot compare.
        for (const time of [
            '',
            '2026-12-01',
            '2026-12-01T10:00:00',
            '2026-12-01T10:00:00+07:00',
            '0000-01-01T00:00:00Z',
            '9999-12-31T23:00:00-05:00'
        ]) {
            expect(refusedOf(await list(`?projectId=web&since=${time}`))).toEqual(['/since'])
        }
        const late = await list('?projectId=web&since=2026-12-02T00:00:00Z&until=2026-12-01T00:00:00Z')
        expect(late).toMatchObject({
            http: 422,
            detail: 'Change Since (Must not be later than until), then list again.',
            words: {
                title: [{ id: 'filter.heading' }],
                detail: [
                    { id: 'filter.change' },
                    { id: 'filter.named', params: { filter: 'since' } },
                    { id: 'run.filter.order' }
                ]
            }
        })
        // Each is of one project's runs.
        const without = await list(
            '?status=awaiting_approval&source=web&requester=x&since=2026-12-01T00:00:00Z&until=2026-12-02T00:00:00Z'
        )
        expect(refusedOf(without)).toEqual(['/source', '/requester', '/since', '/until'])
        expect(named(without)).toEqual(Array(4).fill('run.filter.needs_project'))
    })

    it('says what it needs of a time that ISO 8601 allows and it does not take', async () => {
        // No seconds, and an offset with no colon.
        for (const time of ['2026-12-01T10:00Z', '2026-12-01T17:00:00%2B0700']) {
            const refused = await list(`?projectId=web&until=${time}`)

            expect(refused).toMatchObject({ http: 422, errors: [{ pointer: '/until' }] })
            expect(refused.detail).toContain('with seconds and a zone')
            expect(refused.detail).toContain('Write an offset as +07:00, its + as %2B')
        }
    })

    it('refuses a filter given more than once, naming it', async () => {
        for (const filter of [
            'status=failed',
            'actionId=ship',
            'environmentId=staging',
            `releaseId=${releaseId}`,
            'source=web',
            `requester=${requester}`,
            'since=2026-12-01T00:00:00Z',
            'until=2030-01-01T00:00:00Z'
        ]) {
            const refused = await list(`?projectId=web&${filter}&${filter}`)

            expect(refused).toMatchObject({ http: 422, code: 'validation.failed' })
            expect(refusedOf(refused)).toEqual([`/${filter.split('=')[0]}`])
        }
        expect(refusedOf(await list('?projectId=web&projectId=web'))).toEqual(['/projectId'])
        // Two values that each alone would be taken.
        expect((await list('?projectId=web&source=web&source=api')).detail).toBe(
            'Change Source (Given more than once: send it once, its values separated by commas), then list again.'
        )
        expect((await list('?projectId=web&source=web&source=api')).words.detail.at(-1)).toEqual({
            id: 'run.filter.repeated',
            params: { list: 'yes' }
        })
        const waits = 'status=awaiting_approval'
        expect(refusedOf(await list(`?${waits}&${waits}`))).toEqual(['/status'])
    })

    it('names everything wrong with a request at once', async () => {
        const body = await list(
            `?projectId=&status=done&actionId=${'a'.repeat(201)}&environmentId=%00&releaseId=&limit=0&cursor=nope`
        )

        expect(body).toMatchObject({ http: 422, code: 'validation.failed' })
        expect(body.errors.map(({ pointer }: { pointer: string }) => pointer)).toEqual([
            '/cursor',
            '/limit',
            '/status',
            '/projectId',
            '/actionId',
            '/environmentId',
            '/releaseId'
        ])
    })

    it('answers members of the organization only', async () => {
        await waiting()
        const viewer = person('member')
        const stranger = person('owner', { org: ids.next() })

        expect((await list('?projectId=web', viewer)).items).toHaveLength(1)
        expect(await get(undefined, '?projectId=web')).toMatchObject({ http: 401 })
        expect(await list(`?projectId=${projectId}`, stranger)).toMatchObject({
            http: 404,
            code: 'not_found'
        })
        expect(idsOf(await list('?status=awaiting_approval', stranger))).toEqual([])
    })
})

describe('GET /api/v1/projects/{project}/runs/filters', () => {
    const filters = (user: string | undefined, project = 'web') =>
        read(user, `/projects/${project}/runs/filters`)

    it('gives who asked for the project’s runs, the last to ask first, as the list names them', async () => {
        expect(await filters(approver)).toEqual({ http: 200, requesters: { items: [], more: false } })
        const mine = await waiting()
        end(mine)
        const theirs = await waiting(approver)
        end(theirs)
        const token = await waiting()
        setRun(token, { actor_id: 'token:ci', source: 'api' })
        // An account whose name is its address is given by its id alone, as in the list.
        exec('UPDATE auth_user SET name = email WHERE id = ?', requester)

        const body = await filters(person('member'))

        const items = [
            { id: 'token:ci', name: null },
            { id: approver, name: 'A' },
            { id: requester, name: null }
        ]
        expect(body).toEqual({ http: 200, requesters: { items, more: false } })
        expect((await filters(approver, projectId)).requesters).toEqual(body.requesters)
    })

    it('gives only so many, of only so many runs, and says when some may be missing', async () => {
        const id = await waiting()
        end(id)
        /** Copies of the run, each asked a second after the one before, from the number `first` on. */
        const add = (first: number, count: number, actor: string | null) =>
            exec(
                `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
                INSERT INTO run (id, org_id, project_id, number, action_id, release_id, status, actor_id,
                    source, created_at, updated_at)
                SELECT printf('0f000000-0000-7000-8000-%012d', ? + i), org_id, project_id, ? + i, action_id,
                    release_id, 'failed', coalesce(?, 'token:' || i), 'api',
                    strftime('%Y-%m-%dT%H:%M:%fZ', '2030-01-01', (? + i) || ' seconds'), updated_at
                FROM run, n WHERE run.id = ?`,
                count,
                first,
                first,
                actor,
                first,
                id
            )
        const asked = async () => {
            const { items, more } = (await filters(approver)).requesters
            return { ids: items.map((each: { id: string }) => each.id), more }
        }

        add(100, REQUESTERS_SHOWN - 1, null)
        expect((await asked()).ids).toHaveLength(REQUESTERS_SHOWN)
        expect((await asked()).more).toBe(false)

        add(200, 1, 'token:last')
        const full = await asked()
        expect(full).toMatchObject({ more: true })
        expect(full.ids).toHaveLength(REQUESTERS_SHOWN)
        expect(full.ids[0]).toBe('token:last')
        expect(full.ids).not.toContain(requester)

        add(1_000, RUNS_READ_FOR_REQUESTERS, 'token:ci')
        expect(await asked()).toEqual({ ids: ['token:ci'], more: true })
    })

    it('answers members of the project’s organization only', async () => {
        await waiting()
        const stranger = person('owner', { org: ids.next() })

        expect(await filters(undefined)).toMatchObject({ http: 401 })
        for (const project of ['web', projectId]) {
            expect(await filters(stranger, project)).toMatchObject({ http: 404, code: 'not_found' })
        }
        expect(await filters(approver, 'nothing')).toMatchObject({
            http: 404,
            code: 'not_found',
            words: { id: 'not_found.config_project', params: { ref: 'nothing' } }
        })
    })
})

/** An event of the run, as whatever wrote it left it. */
const record = (runId: string, type: string, payload: object, actor = 'system') =>
    exec(
        'INSERT INTO run_event (org_id, run_id, type, payload, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        orgId,
        runId,
        type,
        JSON.stringify(payload),
        actor,
        new Date().toISOString()
    )

/** Free text holding a credential, as a mistake leaves it. */
const PASTED = 'Use xoxb-0123456789 once'
const HIDDEN = 'Use [REDACTED:slack-token] once'

/**
 * A waiting run of an action with a text input and a secret one. Runs cannot be started with a secret input
 * yet, so the admitted revision is rewritten, hash and all.
 */
async function waitingWithSecret() {
    const inputs = ['region', 'key'].map((key) => ({ key, label: key.toUpperCase(), type: 'text' }))
    await publish({ action: { inputs } })
    const id = await waiting()
    const [stored] = rows(`SELECT document FROM config_revision WHERE id = '${rev}'`)
    const document = JSON.parse(stored?.document as string)
    document.actions[0].inputs[1].type = 'secret'
    exec(
        'UPDATE config_revision SET document = ?, document_hash = ? WHERE id = ?',
        JSON.stringify(document),
        await documentHash(document),
        rev
    )
    return id
}

const setRun = (runId: string, columns: Record<string, unknown>) =>
    exec(
        `UPDATE run SET ${Object.keys(columns)
            .map((name) => `${name} = ?`)
            .join(', ')} WHERE id = ?`,
        ...Object.values(columns),
        runId
    )

describe('GET /api/v1/runs/{runId}', () => {
    it('shows a waiting run, its inputs and its events', async () => {
        const id = await waitingWithSecret()
        setRun(id, { inputs: JSON.stringify({ region: 'eu', key: 'never' }), reason: 'Ship it' })

        expect(await view(id)).toEqual({
            http: 200,
            run: {
                id,
                number: 1,
                status: 'awaiting_approval',
                project: { id: projectId, slug: 'web', name: 'Web' },
                action: { id: 'ship', label: 'Ship' },
                environment: { id: 'staging', name: 'Staging', protected: false },
                release: { id: releaseId, tag: 'v1.2.0', version: expect.any(String), commitSha: null },
                requester: { id: requester, name: 'A' },
                source: 'web',
                createdAt: expect.any(String),
                startedAt: null,
                unstarted: 'not_yet',
                finishedAt: null,
                updatedAt: expect.any(String),
                expiresAt: expect.any(String),
                approvals: { required: 1, recorded: 0 },
                dispatchUncertain: false,
                reason: 'Ship it',
                inputs: [{ key: 'region', label: 'REGION', value: 'eu' }],
                releaseRevision: 1,
                releaseChanged: false,
                executor: 'manual.checklist',
                resultMode: 'manual',
                timeoutAt: null,
                external: null,
                result: null,
                approval: {
                    required: 1,
                    counting: 0,
                    expiresAt: expect.any(String),
                    decisions: [],
                    approvers: { roles: ['approver'], named: 0, unsupportedGroups: 0 },
                    mine: { canApprove: true, canReject: true, blocked: null, rejectBlocked: null }
                },
                // No words before the run starts.
                checklist: {
                    instructions: '',
                    items: [],
                    completedBy: 'runners',
                    requireAllRequired: true,
                    mine: null
                }
            },
            events: [
                {
                    id: expect.any(Number),
                    type: 'status_changed',
                    fromStatus: null,
                    toStatus: 'awaiting_approval',
                    actor: `user:${requester}`,
                    by: { id: requester, name: 'A' },
                    payload: {},
                    createdAt: expect.any(String)
                }
            ],
            olderEvents: false
        })
    })

    it('is the same run by its number in its project', async () => {
        const id = await waiting()
        const byId = await view(id)

        expect(await read(approver, '/projects/web/runs/1')).toEqual(byId)
        expect(await read(approver, `/projects/${projectId}/runs/1`)).toEqual(byId)
        expect(await view(id.toUpperCase())).toEqual(byId)
    })

    it('answers 404 alike for every run the person may not know of', async () => {
        const id = await waiting()
        const stranger = person('owner', { org: ids.next() })
        const missing = {
            http: 404,
            type: expect.any(String),
            title: 'Not found',
            status: 404,
            code: 'not_found',
            detail: 'There is no such run in this organization.',
            words: { id: 'not_found.run_read' }
        }

        for (const path of [
            `/runs/${ids.next()}`,
            '/runs/nope',
            '/projects/web/runs/2',
            '/projects/web/runs/0',
            '/projects/web/runs/01',
            '/projects/web/runs/one',
            '/projects/web/runs/99999999999',
            '/projects/other/runs/1'
        ])
            expect(await read(approver, path), path).toMatchObject(missing)
        expect(await view(id, stranger)).toMatchObject(missing)
        expect(await read(stranger, '/projects/web/runs/1')).toMatchObject(missing)
        expect(await read(stranger, `/projects/${projectId}/runs/1`)).toMatchObject(missing)
        expect(await read(undefined, `/runs/${id}`)).toMatchObject({ http: 401 })
        expect(await read(undefined, '/projects/web/runs/1')).toMatchObject({ http: 401 })
    })

    it('gives out nothing of a row, its events or its executor state that it was not made to', async () => {
        const id = await waitingWithSecret()
        // Every column of the row that can hold a marker holds one of its own, one added later too.
        const kept = [
            ...['id', 'org_id', 'project_id', 'release_id', 'action_id', 'environment_id', 'actor_id'],
            ...['config_revision_id', 'status', 'source', 'created_at', 'updated_at'],
            ...['inputs', 'external_ref', 'executor_state', 'result']
        ]
        const marked: Record<string, string> = {}
        let year = 2100
        for (const { name, type } of rows('PRAGMA table_info(run)') as { name: string; type: string }[]) {
            if (type.toUpperCase() !== 'TEXT' || kept.includes(name)) continue
            marked[name] = name.endsWith('_at') ? `${++year}-01-01T00:00:00.000Z` : `zz-column-${name}`
        }
        setRun(id, {
            ...marked,
            inputs: JSON.stringify({ region: 'zz-ok-input', key: 'zz-secret', other: 'zz-undeclared' }),
            external_ref: JSON.stringify({
                id: 'zz-ok-ref',
                url: 'https://zz-ok-url.acme.test',
                data: { repo: 'zz-ref-data' },
                token: 'zz-ref-token'
            }),
            executor_state: JSON.stringify({
                renderedText: { items: { a: 'zz-state-text' } },
                ticks: { a: { by: 'zz-state-tick' } },
                unexpected: 'zz-state-other'
            }),
            result: JSON.stringify({
                conclusion: 'zz-ok-conclusion',
                providerStatus: 'zz-ok-provider',
                note: 'zz-ok-note',
                links: [{ label: 'zz-ok-label', url: 'https://zz-ok-link.acme.test', extra: 'zz-link' }],
                error: {
                    code: 'zz-ok-code',
                    message: 'zz-ok-message',
                    hint: 'zz-ok-hint',
                    providerStatus: 500,
                    body: 'zz-error-body'
                },
                extra: 'zz-result'
            })
        })
        for (const type of RUN_EVENT_TYPES)
            record(id, type, {
                extra: 'zz-payload',
                errorName: 'zz-error-name',
                lookup: { repo: 'zz-lookup' },
                approvalId: 'zz-approval-id',
                error: { body: 'zz-event-error' },
                links: [{ label: 'x', url: 'x', extra: 'zz-event-link' }]
            })

        const body = JSON.stringify(await view(id))

        expect([...new Set(body.match(/zz-[A-Za-z0-9_-]+/g))].toSorted()).toEqual(
            [
                'zz-column-reason',
                'zz-ok-code',
                'zz-ok-conclusion',
                'zz-ok-hint',
                'zz-ok-input',
                'zz-ok-label',
                'zz-ok-link',
                'zz-ok-message',
                'zz-ok-note',
                'zz-ok-provider',
                'zz-ok-ref',
                'zz-ok-url'
            ].toSorted()
        )
        // Of the row's times, only those a page shows.
        const shown = ['expires_at', 'finished_at', 'started_at', 'timeout_at']
        expect([...new Set(body.match(/21\d\d-01-01/g))].toSorted()).toEqual(
            shown.map((name) => marked[name]?.slice(0, 10)).toSorted()
        )
        // The row did hold them.
        expect(Object.keys(marked)).toEqual(
            expect.arrayContaining(['callback_token_hash', 'lock_key', 'idempotency_key', 'request_hash'])
        )
    })

    it('shows the vote that completes the quorum as the last of those required', async () => {
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        const second = person('admin')
        const runId = await waiting()
        const deciding = appFor({ runDecisions: { store, clock, ids } })
        for (const user of [approver, second])
            expect(await answer(post(deciding, user, `/${runId}/approve`, {}))).toMatchObject({ http: 200 })

        const { events } = await view(runId)

        expect(events.slice(1)).toMatchObject([
            { type: 'approval', payload: { approvals: 1, required: 2 } },
            { type: 'status_changed', toStatus: 'queued', payload: { approvals: 2, required: 2 } }
        ])
    })

    it('says what each kind of event says', async () => {
        const id = await waiting()
        const error = { code: 'timeout', message: PASTED, hint: PASTED, providerStatus: 500 }
        const links = [{ label: PASTED, url: 'https://ci.acme.test/1' }]
        const written: [string, Record<string, unknown>][] = [
            ['status_changed', { decision: 'rejected' }],
            ['status_changed', { cancelReason: 'admin', confirmedMayStillBeRunning: true, comment: PASTED }],
            ['status_changed', { source: 'callback', note: PASTED, links }],
            ['status_changed', { error }],
            ['status_changed', { providerStatus: 'success', reason: 'approval_expired' }],
            ['dispatch_attempt', { attempt: 2 }],
            ['dispatch_result', { externalRef: '42', afterResult: true }],
            ['dispatch_result', { retry: true, code: 'rate_limited', stopped: true }],
            ['dispatch_result', { uncertain: true, reason: 'timeout' }],
            ['provider_update', { providerStatus: 'in_progress', note: PASTED }],
            ['callback_event', { status: 'succeeded', note: PASTED, links }],
            ['approval', { decision: 'approved', approvals: 1, required: 2 }],
            ['checklist_item', { itemId: 'smoke', checked: true }],
            ['late_update', { source: 'callback', detailsOmitted: true }],
            ['error', { during: 'callback', code: 'CALLBACK_MISMATCH', reported: 'failed', provider: 'ok' }],
            ['error', { during: 'status', code: 'network', message: PASTED, hint: PASTED }],
            ['error', { during: 'dispatch', code: 'conflict', providerStatus: 409 }]
        ]
        for (const [type, payload] of written) record(id, type, payload, 'run_token')

        const { events } = await view(id)

        const expected = JSON.parse(JSON.stringify(written).replaceAll(PASTED, HIDDEN)) as typeof written
        expect(
            events.slice(1).map(({ type, payload }: { type: string; payload: object }) => [type, payload])
        ).toEqual(expected)
        expect(events[1]).toMatchObject({ actor: 'run_token', by: null })
    })

    it('says who reported a result by the older release route, and not which report it was', async () => {
        const id = await waiting()
        const reported = { source: 'legacy_shim', title: PASTED, requestedBy: 'sam' }
        const types = ['status_changed', 'callback_event', 'late_update']
        for (const type of types) record(id, type, { ...reported, report: 'r-1' }, 'system:legacy_shim')

        const { events } = await view(id)

        expect(events.slice(1).map(({ payload }: { payload: object }) => payload)).toEqual(
            types.map(() => ({ ...reported, title: HIDDEN }))
        )
    })

    it('redacts free text again as it reads it', async () => {
        const id = await waitingWithSecret()
        setRun(id, {
            inputs: JSON.stringify({ region: PASTED }),
            reason: PASTED,
            result: JSON.stringify({ note: PASTED })
        })

        expect((await view(id)).run).toMatchObject({
            reason: HIDDEN,
            inputs: [{ key: 'region', value: HIDDEN }],
            result: { note: HIDDEN }
        })
    })

    it('names what Grant wrote of a failure, unless reading it hides a part of the sentence', async () => {
        const id = await waitingWithSecret()
        const words = { id: 'failure.checklist_invalid', params: { action: 'ship', problem: 'no steps' } }
        const failed = (message: string) =>
            setRun(id, { result: JSON.stringify({ error: { code: 'x', message, words } }) })
        const error = async () => ((await view(id)).run.result as { error: object }).error

        failed('It has no steps.')
        expect(await error()).toEqual({ code: 'x', message: 'It has no steps.', words })

        failed(PASTED)
        expect(await error()).toEqual({ code: 'x', message: HIDDEN })
    })

    it('quotes a sentence of somebody else’s only as far as the string beside it says it', async () => {
        const id = await waitingWithSecret()
        const lead = { id: 'failure.search_failed_as' }
        const read = async (message: string, english: string) => {
            const words = { message: [lead, { english }] }
            setRun(id, { result: JSON.stringify({ error: { code: 'x', message, words } }) })

            return ((await view(id)).run.result as { error: object }).error
        }

        expect(await read('Failed: it said no.', 'it said no.')).toMatchObject({
            words: { message: [lead, { english: 'it said no.' }] }
        })
        // A credential gets out through neither: the words go with the message, or the list does.
        expect(await read(`Failed: ${PASTED}`, PASTED)).toEqual({ code: 'x', message: `Failed: ${HIDDEN}` })
        expect(await read('Failed: it said no.', PASTED)).toEqual({
            code: 'x',
            message: 'Failed: it said no.'
        })
    })

    it('names each sentence of a string that joins several, and nothing else kept beside them', async () => {
        const id = await waitingWithSecret()
        const first = { id: 'failure.status_unread_as' }
        const kept = {
            message: [{ ...first, note: PASTED }],
            hint: [{ id: 'failure.check_run' }],
            note: PASTED
        }
        const error = { code: 'x', message: 'It passed its limit.', hint: 'Look.', words: kept }
        setRun(id, { result: JSON.stringify({ error }) })

        expect(((await view(id)).run.result as { error: object }).error).toEqual({
            ...error,
            words: { message: [first], hint: [{ id: 'failure.check_run' }] }
        })
    })

    it('shows no inputs when nothing says which were secret, and logs why', async () => {
        const id = await waitingWithSecret()
        setRun(id, { inputs: JSON.stringify({ region: 'eu', key: 'never' }) })
        exec("UPDATE config_revision SET document_hash = 'x' || document_hash WHERE id = ?", rev)

        const { run } = await view(id)

        expect(run).toMatchObject({
            action: { id: 'ship', label: 'ship' },
            environment: { id: 'staging', name: 'staging', protected: null },
            inputs: null,
            executor: null,
            resultMode: null
        })
        expect(logs).toHaveLength(1)
    })

    it('says when the release is no longer the one the run was asked for', async () => {
        const id = await waiting()
        exec('UPDATE release SET revision = 2 WHERE id = ?', releaseId)

        expect((await view(id)).run).toMatchObject({ releaseRevision: 1, releaseChanged: true })
    })

    it('shows the latest events, and says that there are older ones', async () => {
        const id = await waiting()
        for (let i = 0; i < RUN_EVENTS_SHOWN; i++) record(id, 'checklist_item', { itemId: `${i}` })

        const { events, olderEvents } = await view(id)

        expect(olderEvents).toBe(true)
        expect(events).toHaveLength(RUN_EVENTS_SHOWN)
        expect(events.at(0).payload).toEqual({ itemId: '0' })
        expect(events.at(-1).payload).toEqual({ itemId: `${RUN_EVENTS_SHOWN - 1}` })
    })
})

const approvalOf = async (runId: string, user = approver) => (await view(runId, user)).run.approval

/** A waiting run whose environment has been given a calendar since it was admitted. */
async function governed(calendar: object) {
    const environment = { protected: false, policies: {} }
    await publish({ environment })
    const runId = await waiting()
    await publish({ environment: { ...environment, policies: calendar } })
    return runId
}

const since = (ms: number) => new Date(Date.now() - ms)
const closed = { businessHours: { days: {}, outside: 'block' } }
const freeze = () => ({
    freezeDates: [
        {
            id: 'now',
            reason: 'Release freeze',
            start: since(30_000).toISOString(),
            end: since(-3_600_000).toISOString()
        }
    ]
})

type Refusals = { approve: string | null; reject: string | null }
type Case = [what: string, refused: Refusals, arrange: () => Promise<{ runId: string; user: string }>]

const open = { approve: null, reject: null }
const neither = (code: string) => ({ approve: code, reject: code })
const notNow = (code: string) => ({ approve: code, reject: null })
const asApprover = async (runId: Promise<string>) => ({ runId: await runId, user: approver })

const cases: Case[] = [
    ['an approver', open, () => asApprover(waiting())],
    [
        'the person who asked',
        neither('approval.self_approval'),
        async () => ({ runId: await waiting(), user: requester })
    ],
    [
        'a member who may approve nothing',
        neither('auth.forbidden'),
        async () => ({ runId: await waiting(), user: person('member') })
    ],
    [
        'an approver the action does not ask',
        neither('approval.not_eligible'),
        async () => {
            const user = person('member')
            await grant(user, ['approver'])
            const approvals = { required: 1 }
            await publish({ action: { guards: { approvals, approve: { roles: ['deployer'] } } } })
            return { runId: await waiting(), user }
        }
    ],
    ['a freeze', notNow('run.freeze_active'), () => asApprover(governed(freeze()))],
    [
        'a freeze, read with a sign-in too old to reject',
        { approve: 'run.freeze_active', reject: 'auth.step_up_required' },
        async () => {
            const environment = { protected: true, policies: {} }
            await publish({ environment })
            const runId = await waiting()
            await publish({ environment: { ...environment, policies: freeze() } })
            return { runId, user: person('admin', { at: since(400_000) }) }
        }
    ],
    ['closed business hours', notNow('run.freeze_active'), () => asApprover(governed(closed))],
    [
        'a sign-in too old for a protected environment',
        neither('auth.step_up_required'),
        async () => {
            await publish({ environment: { protected: true } })
            return { runId: await waiting(), user: person('admin', { at: since(400_000) }) }
        }
    ],
    [
        'a provider sign-in of someone with no passkey, for a protected environment',
        neither('auth.passkey_required'),
        async () => {
            await publish({ environment: { protected: true } })
            const runId = await waiting()
            const user = person('admin')
            const signedIn = people.get(user)
            if (signedIn) Object.assign(signedIn, { passkeyAt: null, lacks: 'passkey' })
            return { runId, user }
        }
    ],
    [
        'a protected environment on a server that takes no passkey',
        neither('auth.passkey_unavailable'),
        async () => {
            await publish({ environment: { protected: true } })
            const runId = await waiting()
            const user = person('admin')
            const signedIn = people.get(user)
            if (signedIn) Object.assign(signedIn, { passkeyAt: null, lacks: { unavailable: 'no https' } })
            return { runId, user }
        }
    ],
    [
        'a release that was rebuilt',
        neither('run.stale_revision'),
        async () => {
            const found = await asApprover(waiting())
            exec('UPDATE release SET revision = 2 WHERE id = ?', releaseId)
            return found
        }
    ],
    [
        'a deadline that has passed',
        neither('approval.expired'),
        async () => {
            const found = await asApprover(waiting())
            setRun(found.runId, { expires_at: since(1_000).toISOString() })
            return found
        }
    ]
]

describe('the approval of a run', () => {
    // What the page offers against what the route then does, each on a run of its own.
    describe.each(['approve', 'reject'] as const)('offers to %s what POST takes', (verb) => {
        it.each(cases)('for %s', async (_what, refused, arrange) => {
            const { runId, user } = await arrange()
            const blocked = refused.approve ?? refused.reject

            expect((await approvalOf(runId, user)).mine).toEqual({
                canApprove: !refused.approve,
                canReject: !refused.reject,
                blocked: blocked ? expect.objectContaining({ code: blocked }) : null,
                rejectBlocked: refused.reject ? expect.objectContaining({ code: refused.reject }) : null
            })
            // A title, and nothing of what a POST says about the vote it did not record.
            const said = JSON.stringify((await approvalOf(runId, user)).mine)
            expect(said).not.toMatch(/"detail"|not recorded|send your|Approve the run again/)

            const sent = await answer(post(app, user, `/${runId}/${verb}`, { comment: 'Checked' }))
            expect([sent.http === 200, sent.code ?? null]).toEqual([!refused[verb], refused[verb]])
        })
    })

    it('names that the server takes no passkey, where it is read and where it is refused', async () => {
        await publish({ environment: { protected: true } })
        const runId = await waiting()
        const user = person('admin')
        const signedIn = people.get(user)
        if (signedIn) Object.assign(signedIn, { passkeyAt: null, lacks: { unavailable: 'no https' } })
        const words = { id: 'auth.passkey_unavailable.decision', params: { why: 'no https' } }

        expect((await approvalOf(runId, user)).mine).toMatchObject({ blocked: { words } })
        expect(await answer(post(app, user, `/${runId}/approve`, {}))).toMatchObject({ words })
    })

    it('offers nothing more to someone who has decided, whose repeat records nothing', async () => {
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        person('admin')
        const runId = await waiting()
        const send = (verb: string) => answer(post(app, approver, `/${runId}/${verb}`, { comment: 'Fine' }))
        await send('approve')

        const decided = {
            code: 'approval.duplicate',
            title: 'You have already decided',
            words: { id: 'approval.duplicate.mine' },
            decision: 'approved'
        }
        expect((await approvalOf(runId)).mine).toEqual({
            canApprove: false,
            canReject: false,
            blocked: decided,
            rejectBlocked: decided
        })
        expect(await send('reject')).toMatchObject({ http: 409, code: 'approval.duplicate' })
        expect(await send('approve')).toMatchObject({ http: 200 })
        expect((await approvalOf(runId)).decisions).toHaveLength(1)
    })

    it('lists who decided what, with the comment redacted, and offers nothing once decided', async () => {
        const runId = await waiting()
        await answer(post(app, approver, `/${runId}/reject`, { comment: 'Not now' }))
        exec('UPDATE approval SET comment = ?', PASTED)

        expect(await approvalOf(runId)).toEqual({
            required: 1,
            counting: null,
            expiresAt: expect.any(String),
            decisions: [
                {
                    by: { id: approver, name: 'A' },
                    decision: 'rejected',
                    kind: 'standard',
                    counts: null,
                    comment: HIDDEN,
                    at: expect.any(String),
                    source: 'web'
                }
            ],
            approvers: null,
            mine: null
        })
    })

    it('tells the approvals that still count from those on record', async () => {
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        const second = person('admin')
        const runId = await waiting()
        for (const user of [approver, second])
            expect(await answer(post(app, user, `/${runId}/approve`, {}))).toMatchObject({ http: 200 })
        // Queued by now; put back to waiting, as a run whose second approval no longer counted would be.
        setRun(runId, { status: 'awaiting_approval' })
        exec("UPDATE auth_member SET role = 'member' WHERE user_id = ?", second)

        const body = await view(runId, requester)

        expect(body.run.approvals).toEqual({ required: 2, recorded: 2 })
        expect(body.run.approval).toMatchObject({
            counting: 1,
            decisions: [
                { by: { id: approver }, counts: true },
                { by: { id: second }, counts: false }
            ]
        })
    })

    it('loads what both decisions are judged on once', async () => {
        const runId = await waiting()
        const reads = [
            vi.spyOn(store, 'listApprovalCandidates'),
            vi.spyOn(store, 'getRunDecisionRevision'),
            vi.spyOn(store, 'getReleaseSummary'),
            vi.spyOn(store, 'getRunAdmission')
        ]

        expect((await approvalOf(runId)).mine).toMatchObject({ canApprove: true, canReject: true })

        expect(reads.map((read) => read.mock.calls.length)).toEqual([1, 1, 1, 1])
        vi.restoreAllMocks()
    })

    it('says when a freeze ends, for whoever reads', async () => {
        const runId = await governed(freeze())

        expect((await approvalOf(runId)).mine.blocked).toEqual({
            code: 'run.freeze_active',
            title: 'The environment is frozen',
            words: { id: 'run.freeze_active.decide_after', params: { deadlineAt: expect.any(String) } },
            freezeReason: 'Release freeze',
            freezeEndsAt: expect.any(String)
        })
    })

    it('says whom the action asks, by role and by number, never by address', async () => {
        const users = ['sam@acme.test', 'kim@acme.test', 'SAM@acme.test', 'kim@acme.test']
        const approve = { roles: ['deployer'], users, groups: ['ops'] }
        await publish({ action: { guards: { approvals: { required: 1 }, approve } } })
        const runId = await waiting()

        const body = await view(runId)

        expect(body.run.approval.approvers).toEqual({
            roles: ['deployer'],
            named: 2,
            unsupportedGroups: 1
        })
        expect(JSON.stringify(body)).not.toMatch(/@acme.test/i)
    })

    it('hides a credential in the reason of a freeze', async () => {
        const reason = 'Stop, see xoxb-0123456789'
        const freezeDates = freeze().freezeDates.map((dates) => ({ ...dates, reason }))
        const runId = await governed({ freezeDates })

        expect((await approvalOf(runId)).mine.blocked.freezeReason).toBe('Stop, see [REDACTED:slack-token]')
    })

    /** A run that needs two approvals, read by one approver while `vote` is the other's. */
    async function twoNeeded() {
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        const other = person('admin')
        const runId = await waiting()
        const deciding = appFor({ runDecisions: { store, clock, ids } })
        const vote = async () =>
            expect(await answer(post(deciding, other, `/${runId}/approve`, {}))).toMatchObject({ http: 200 })

        return { runId, vote }
    }

    const consistent = {
        run: {
            approvals: { required: 2, recorded: 1 },
            approval: {
                counting: 1,
                decisions: [{ counts: true }],
                mine: { canApprove: true, canReject: true, blocked: null }
            }
        }
    }

    it('reads the answer again when a vote lands between the row and the list of votes', async () => {
        const { runId, vote } = await twoNeeded()
        const read = store.listRunDecisions
        const spy = vi.spyOn(store, 'listRunDecisions').mockImplementationOnce(async (scope, id) => {
            await vote()
            return read.call(store, scope, id)
        })

        expect(await view(runId)).toMatchObject(consistent)
        expect(spy).toHaveBeenCalledTimes(2)
        vi.restoreAllMocks()
    })

    it('judges again when a vote lands between the two judgements', async () => {
        const { runId, vote } = await twoNeeded()
        const read = store.getRunDetail
        let reads = 0
        vi.spyOn(store, 'getRunDetail').mockImplementation(async (id) => {
            // The second read is the rejection's, after the approval was judged.
            if (++reads === 2) await vote()
            return read.call(store, id)
        })

        expect(await view(runId)).toMatchObject(consistent)
        vi.restoreAllMocks()
    })

    it('says a run kept changing, and counts nothing, when no look at it agrees', async () => {
        const runId = await waiting()
        const read = store.getRunDetail
        let version = 1_000
        vi.spyOn(store, 'getRunDetail').mockImplementation(async (id) => {
            const run = await read.call(store, id)
            return run && { ...run, version: version++ }
        })

        expect((await view(runId)).run.approval).toMatchObject({
            counting: null,
            mine: {
                canApprove: false,
                canReject: false,
                blocked: { code: 'run.busy' },
                rejectBlocked: { code: 'run.busy' }
            }
        })
        vi.restoreAllMocks()
    })

    it('has nothing to say of a run that needs no approval', async () => {
        await publish({ action: { guards: {} } })
        const started = await answer(start())

        expect(await approvalOf(started.run?.id as string)).toBeNull()
    })

    it('still shows the run when what may be decided cannot be judged, and logs it', async () => {
        const runId = await waiting()
        const broken = {
            ...store,
            getRunDecisionRevision: async () => {
                throw new TypeError('lost')
            }
        }
        const log = { error: (fields: object, message: string) => logs.push({ ...fields, message }) }
        app = appFor({ runReads: { store: broken, clock, ids, log } })

        expect((await approvalOf(runId)).mine).toMatchObject({
            canApprove: false,
            canReject: false,
            blocked: { code: 'run.snapshot_unavailable' },
            rejectBlocked: { code: 'run.snapshot_unavailable' }
        })
        expect(logs).toEqual([
            { runId, errorName: 'TypeError', message: 'could not judge what a person may decide on a run' }
        ])
    })
})

describe('GET /api/v1/runs/{runId}/events', () => {
    const events = (runId: string, query = '', user = approver) => read(user, `/runs/${runId}/events${query}`)
    const itemsOf = (body: Answer) =>
        body.events?.map(({ payload }: { payload: { itemId?: string } }) => payload.itemId ?? 'admitted')

    /** A waiting run with its admission and three events more. */
    async function followed() {
        const id = await waiting()
        for (const itemId of ['one', 'two', 'three']) record(id, 'checklist_item', { itemId })
        return id
    }

    it('gives the latest page to whoever follows a run, oldest first', async () => {
        const id = await followed()

        expect(await events(id)).toMatchObject({ http: 200, olderEvents: false })
        expect(itemsOf(await events(id))).toEqual(['admitted', 'one', 'two', 'three'])
        const latest = await events(id, '?limit=2')
        expect([itemsOf(latest), latest.olderEvents, latest.newerEvents]).toEqual([
            ['two', 'three'],
            true,
            undefined
        ])
    })

    it('pages through a history after an event', async () => {
        const id = await followed()

        const first = await events(id, '?after=0&limit=3')
        expect([itemsOf(first), first.newerEvents, first.olderEvents]).toEqual([
            ['admitted', 'one', 'two'],
            true,
            undefined
        ])
        const rest = await events(id, `?after=${first.events.at(-1).id}&limit=3`)
        expect([itemsOf(rest), rest.newerEvents]).toEqual([['three'], false])
        expect(rest.events[0]).toMatchObject({ type: 'checklist_item', actor: 'system', by: null })
    })

    it('refuses what is no page, and answers for runs of the organization only', async () => {
        const id = await followed()

        for (const query of ['?after=-1', '?after=abc', '?after=01', '?limit=0', '?limit=201', '?limit=1.5'])
            expect(await events(id, query), query).toMatchObject({ http: 422, code: 'validation.failed' })
        expect(await events(ids.next())).toMatchObject({ http: 404, code: 'not_found' })
        expect(await events(id, '', person('owner', { org: ids.next() }))).toMatchObject({ http: 404 })
        expect(await read(undefined, `/runs/${id}/events`)).toMatchObject({ http: 401 })
    })
})
