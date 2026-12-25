// SPDX-License-Identifier: Apache-2.0
// Listing runs over the API end to end. What the queries themselves select is in the store contract tests.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    appFor,
    approver,
    BASE,
    exec,
    ids,
    person,
    projectId,
    publish,
    releaseId,
    requester,
    rev,
    setUp,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'

let app: ReturnType<typeof appFor>
let logs: object[]

// biome-ignore lint/suspicious/noExplicitAny: read loosely, the tests say which fields they expect.
type Answer = Record<string, any>

const get = async (user: string | undefined, query: string): Promise<Answer> => {
    const response = await app.request(`${BASE}/api/v1/runs${query}`, {
        headers: user ? { cookie: `__Host-grant_session=${user}` } : {}
    })
    const body = (await response.json()) as Answer
    return { ...body, http: response.status }
}

const list = (query = `?projectId=${projectId}`, user = approver) => get(user, query)
const idsOf = (body: { items?: { id: string }[] }) => body.items?.map(({ id }) => id)

/** As a run that has ended and freed its lock. */
const end = (runId: string) =>
    exec("UPDATE run SET status = 'failed', lock_key = NULL, env_key = NULL WHERE id = ?", runId)

beforeEach(async () => {
    await setUp()
    logs = []
    const log = { error: (fields: object, message: string) => logs.push({ ...fields, message }) }
    // The run callbacks check a run token on their paths, which must not answer for a read.
    app = appFor({ runReads: { store, log } }, { runs: {} as never })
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
            requester: { id: requester, name: 'A' },
            source: 'web',
            createdAt: expect.any(String),
            startedAt: null,
            finishedAt: null,
            updatedAt: expect.any(String),
            expiresAt: expect.any(String),
            approvals: { required: 1, recorded: 0 },
            dispatchUncertain: false
        })
        expect(body.items[0]).toMatchObject({
            action: { label: 'Deploy' },
            environment: { name: 'Pre-production' }
        })
        expect(JSON.stringify(body)).not.toContain('@acme.test')
        expect(logs).toEqual([])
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
                message:
                    'the revision a run was admitted with could not be verified, so its names are left out'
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
            ['?status=awaiting_approval&environmentId=staging', ['/environmentId']]
        ] as const) {
            const refused = await list(query)
            expect(refused).toMatchObject({ http: 422, code: 'validation.failed' })
            expect(refused.errors.map(({ pointer }: { pointer: string }) => pointer)).toEqual(pointers)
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

    it('names everything wrong with a request at once', async () => {
        const body = await list(
            `?projectId=&status=done&actionId=${'a'.repeat(201)}&environmentId=%00&limit=0&cursor=nope`
        )

        expect(body).toMatchObject({ http: 422, code: 'validation.failed' })
        expect(body.errors.map(({ pointer }: { pointer: string }) => pointer)).toEqual([
            '/cursor',
            '/limit',
            '/status',
            '/projectId',
            '/actionId',
            '/environmentId'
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
