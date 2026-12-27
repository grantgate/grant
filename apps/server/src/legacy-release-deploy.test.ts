// SPDX-License-Identifier: Apache-2.0
// `deploy-result` of the older release route, through the app and a real database: which run a report goes
// to, what it does there, and what is kept when it goes to none (.plan/15 §7.4).

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Auth, createRunTokens } from '@grantgate/auth'
import { startLocalRun } from '@grantgate/core'
import { openSqlite } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { byHand, publishConfig } from './legacy-release.fixtures.ts'
import { LEGACY_SECRET_NAME } from './legacy-release-routes.ts'
import { createDescribedApp } from './openapi.fixtures.ts'
import { asIfSent } from './rate-limit.fixtures.ts'
import { readResultMode } from './run-dispatch-snapshot.ts'
import { compareEarlierReports } from './run-mismatch.ts'
import { createSecretVault } from './secret-vault.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

const ORG = '00000000-0000-7000-8000-000000000001'
const SECRET = 'correct-horse-battery-staple-correct-horse'
const vault = createSecretVault([Buffer.alloc(32, 7).toString('base64')])
const START = new Date('2026-12-25T00:00:00.000Z')
let now = START
const clock = { now: () => now }

let next = 1000
const ids = { next: () => `00000000-0000-7000-8000-${String(++next).padStart(12, '0')}` }

let dir: string
let store: ReturnType<typeof openSqlite>
let project: string
let releaseId: string
let lines: Array<Record<string, unknown>>
let server: ReturnType<typeof app>

const releaseTypes = [
    {
        id: 'web',
        name: 'Web',
        detection: { sources: [{ kind: 'api' }] },
        matching: { tagPattern: { value: 'v*' } }
    },
    // Takes the same tags, though none from the API.
    {
        id: 'twin',
        name: 'Twin',
        detection: { sources: [{ kind: 'manual' }] },
        matching: { tagPattern: { value: 'v*' } }
    }
]
const GITHUB = '00000000-0000-7000-8000-0000000000c1'
const HTTP = '00000000-0000-7000-8000-0000000000c2'
const action = (id: string, kind: string, mode: string) => ({
    id,
    label: `The ${id} action`,
    availability: { releaseTypes: ['web'] },
    executor: {
        kind,
        ...(kind !== 'manual.checklist' && { connection: kind === 'http.request' ? HTTP : GITHUB })
    },
    result: { mode }
})
const actions = [
    action('ship', 'github.workflow_dispatch', 'callback'),
    action('post', 'http.request', 'callback'),
    action('watch', 'github.workflow_dispatch', 'provider_status'),
    action('sign', 'github.workflow_dispatch', 'manual'),
    action('check', 'manual.checklist', 'manual')
]
const environments = [
    { id: 'staging', name: 'Staging' },
    { id: 'production', name: 'Production', protected: true }
]

/** `faults` stand in for methods of the store, for the run callbacks and for the route. */
const app = (faults: Partial<ReturnType<typeof openSqlite>> = {}) => {
    const write = (fields: object, message: string) => {
        lines.push({ message, ...fields })
    }

    return createDescribedApp({
        version: 'test',
        baseUrl: 'https://grant.test',
        runs: {
            results: { ...store, ...faults },
            resultMode: ({ orgId, id }) => readResultMode(store, { orgId }, id),
            tokens: createRunTokens(),
            clock: { now: () => store.databaseTime() },
            onResultIssue() {}
        },
        identity: {
            auth: { handler: async () => new Response() } as unknown as Auth,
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
            legacyRelease: {
                organization: 'acme',
                store: { ...store, findOrganizationBySlug: async () => ORG, ...faults },
                vault,
                releases: { releases: store, clock, ids },
                log: { info: write, warn: write, error: write }
            }
        }
    })
}

beforeEach(async () => {
    now = START
    dir = mkdtempSync(join(tmpdir(), 'grant-deploy-'))
    store = openSqlite(join(dir, 'grant.db'))
    lines = []
    project = ids.next()

    await store.createProject({ id: project, orgId: ORG, slug: 'web', name: 'Web', now })
    for (const [id, kind] of [
        [GITHUB, 'github'],
        [HTTP, 'http']
    ] as const) {
        await store.createConnection({
            id,
            orgId: ORG,
            kind,
            name: kind,
            config: {},
            connectorVersion: '0.0.0',
            createdBy: ids.next(),
            now,
            secrets: []
        })
    }
    await publishConfig(
        { store, ids, now, orgId: ORG, projectId: project },
        { types: releaseTypes, environments, actions }
    )
    const hand = ids.next()
    await store.createProject({ id: hand, orgId: ORG, slug: 'hand', name: 'Hand', now })
    await publishConfig({ store, ids, now, orgId: ORG, projectId: hand }, { slug: 'hand', types: byHand })
    await store.saveLegacyShimSetting(
        { orgId: ORG },
        {
            secretName: LEGACY_SECRET_NAME,
            repositories: {
                'acme/web': { project: 'web', artifactField: {} },
                'acme/hand': { project: 'hand', artifactField: {} }
            }
        },
        now
    )
    const secretId = ids.next()
    await store.writeOrgSecret(
        { orgId: ORG },
        {
            id: secretId,
            name: LEGACY_SECRET_NAME,
            version: 1,
            ...vault.seal({ orgId: ORG, secretId, version: 1 }, SECRET)
        },
        ids.next(),
        now
    )
    server = app()
    await send({ kind: 'release-ready', status: 'success' })
    releaseId = (await store.findRelease({ orgId: ORG }, project, 'web', 'v1.2.3'))?.id as string
})

afterEach(async () => {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
})

/** The store’s own connection, for what no store method writes. */
const database = () =>
    (store.authDatabase.db as { $client: { prepare(sql: string): { run(...values: unknown[]): void } } })
        .$client

async function send(body: Record<string, unknown>) {
    const response = await server.request('/internal/release', {
        method: 'POST',
        body: JSON.stringify({
            secret: SECRET,
            kind: 'deploy-result',
            repository: 'acme/web',
            release_tag: 'v1.2.3',
            ...body
        })
    })

    return [response.status, await response.text()]
}

const ok = [200, '{"ok":true}']
const no = (error: string) => [200, JSON.stringify({ ok: false, error })]
const URL_OF = 'https://github.com/acme/web/actions/runs/7'
const success = { status: 'success', run_url: URL_OF, requested_by: 'sam' }

interface Sent {
    action?: string
    environment?: string
    status?: 'queued' | 'running' | 'timed_out' | 'succeeded' | 'cancelled' | 'dispatch_failed'
    /** What the executor answered with: null for no answer yet, `''` for one with no URL. */
    url?: string | null
    createdAt?: Date
    /** When a run that has ended did. */
    ended?: Date
}

const LONG_AGO = new Date('2026-01-01T00:00:00.000Z')

/** A run of the release as it is once dispatch has claimed it, admitted with the published revision. */
async function sentRun({
    action: of = 'ship',
    environment = 'staging',
    status = 'running',
    url = URL_OF,
    createdAt = new Date(),
    ended = new Date()
}: Sent = {}) {
    const id = await queuedRun(of, environment, createdAt)
    await store.transition({
        id,
        from: ['queued'],
        to: status,
        now,
        patch: {
            callbackTokenHash: 'a'.repeat(64),
            callbackTokenExpiresAt: new Date(Date.now() + 3600_000),
            dispatchUncertain: url === null,
            ...(url !== null && { externalRef: { id: '7', ...(url && { url }) } }),
            ...((status === 'succeeded' || status === 'cancelled') && {
                finishedAt: ended,
                result: { conclusion: status }
            }),
            // As a provider that refused the send leaves it.
            ...(status === 'dispatch_failed' && {
                finishedAt: ended,
                result: { error: { code: 'auth_failed', message: 'The provider refused.' } }
            })
        }
    })

    return id
}

/** The run ended by its own workflow, with its run token. */
async function finishedByToken(id: string) {
    const { token, hash } = await createRunTokens().issue()
    database().prepare('UPDATE run SET callback_token_hash = ? WHERE id = ?').run(hash, id)
    const response = await server.request(`/api/v1/runs/${id}/finish`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'succeeded' })
    })
    expect(response.status).toBe(200)
}

/** A checklist run as Grant starts it: nothing is sent for it, so it has no run token. */
async function checklist() {
    const id = await queuedRun('check', 'staging', new Date())
    const runs = { runs: store, clock: { now: () => store.databaseTime() } }
    await expect(startLocalRun(runs, { runId: id, executorState: {}, timeoutMs: 3600_000 })).resolves.toEqual(
        { kind: 'running' }
    )

    return id
}

/** A run of the release, admitted with the published revision. */
async function queuedRun(of: string, environment: string, createdAt: Date) {
    const id = ids.next()
    await store.createRun({
        id,
        orgId: ORG,
        projectId: project,
        releaseId,
        actionId: of,
        environmentId: environment,
        lockKey: null,
        envKey: null,
        envExclusive: false,
        status: 'queued',
        actorId: 'user:sam',
        source: 'web',
        now: createdAt
    })
    const published = await store.getPublished(project)
    database()
        .prepare(`UPDATE run SET config_revision_id = ?, release_revision = 1, inputs = '{}' WHERE id = ?`)
        .run(published?.id, id)

    return id
}

const statusOf = async (id: string) => (await store.getRun(id))?.status
/** As if everything recorded so far had been recorded this long ago. */
const age = (minutes: number) => {
    const then = new Date(Date.now() - minutes * 60_000).toISOString()

    for (const table of ['run_event', 'release_event']) {
        database().prepare(`UPDATE ${table} SET created_at = ?`).run(then)
    }
}
const eventsOf = (id: string) => store.listRunEvents(id)
/** What was reported for the release with no run to record it on. */
const external = async () =>
    (await store.listReleaseEvents({ orgId: ORG }, releaseId)).filter(
        ({ type }) => type === 'external_result'
    )
const said = (message: RegExp) => lines.filter((line) => message.test(String(line.message)))
const FALLBACK = /no URL of one run alone/

describe('a report whose run URL is the URL of a run', () => {
    it('ends that run, with what the report says kept on it', async () => {
        const id = await sentRun()
        const other = await sentRun({ url: `${URL_OF}0` })

        await expect(
            send({ ...success, result_title: 'Deployed', result_note: 'All good' })
        ).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('succeeded')
        expect(await statusOf(other)).toBe('running')
        expect((await store.getRunDetail(id))?.result).toEqual({
            conclusion: 'succeeded',
            note: 'Deployed\nAll good',
            links: [{ label: 'Deploy run', url: URL_OF }]
        })
        expect(await eventsOf(id)).toMatchObject([
            {
                type: 'status_changed',
                actor: 'system:legacy_shim',
                payload: { source: 'legacy_shim', title: 'Deployed', requestedBy: 'sam' }
            }
        ])
        expect(await external()).toEqual([])
        expect(said(FALLBACK)).toEqual([])
    })

    it('still ends a run that was sent before its project was archived', async () => {
        const id = await sentRun()
        await store.setProjectArchived(ORG, project, true, now)

        await expect(send(success)).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('succeeded')
    })

    it('takes an address of another attempt of the run for it, and no other run’s', async () => {
        const id = await sentRun()

        await send({ ...success, run_url: `${URL_OF}7` })
        expect(await statusOf(id)).toBe('running')

        await expect(send({ ...success, run_url: `${URL_OF}/attempts/2` })).resolves.toEqual(ok)
        expect(await statusOf(id)).toBe('succeeded')
    })

    it('ends a run on a protected environment', async () => {
        const id = await sentRun({ environment: 'production' })

        await send(success)

        expect(await statusOf(id)).toBe('succeeded')
    })

    it('only notes it on a run that its provider ends', async () => {
        const id = await sentRun({ action: 'watch' })

        await expect(send(success)).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('running')
        expect(await eventsOf(id)).toMatchObject([
            { type: 'callback_event', actor: 'system:legacy_shim', payload: { status: 'succeeded' } }
        ])
    })

    it('has what it noted compared with what the provider says once it ends the run', async () => {
        const id = await sentRun({ action: 'watch' })
        await send(success)
        const warned: object[] = []

        await store.transition({
            id,
            from: ['running'],
            to: 'failed',
            now,
            patch: { finishedAt: now, result: { conclusion: 'failed', providerStatus: 'failure' } }
        })
        await compareEarlierReports(
            { store, log: { warn: (fields: object) => void warned.push(fields) } },
            { id, orgId: ORG },
            'failed'
        )

        expect(await statusOf(id)).toBe('failed')
        expect(warned).toMatchObject([{ runId: id, reported: 'succeeded', provider: 'failed' }])
    })

    it('notes it on a run that has ended, and on the release once the run takes no more events', async () => {
        const id = await sentRun({ status: 'succeeded' })

        await expect(send({ ...success, status: 'failure' })).resolves.toEqual(ok)
        expect(await eventsOf(id)).toMatchObject([
            { type: 'callback_event', payload: { status: 'failed', source: 'legacy_shim' } }
        ])
        expect(await external()).toEqual([])

        database().prepare(`UPDATE run SET finished_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`).run(id)

        await expect(send({ ...success, status: 'cancelled' })).resolves.toEqual(ok)
        expect(await external()).toMatchObject([{ payload: { status: 'cancelled' } }])
    })
})

describe('the card of a run that has ended', () => {
    const redraws = async () =>
        (await store.listJobs()).filter(({ payload }) => (payload as { redraw?: unknown }).redraw === true)

    it('is asked to be drawn again by a report noted on the run', async () => {
        const id = await sentRun({ status: 'succeeded' })

        await send({ ...success, result_title: 'Deployed' })

        expect(await redraws()).toMatchObject([
            { type: 'notify.run_card', orgId: ORG, payload: { runId: id, redraw: true } }
        ])
    })

    it('is not asked for by a report that the run is still to end with', async () => {
        await sentRun({ action: 'watch' })
        await sentRun({ url: `${URL_OF}0` })

        await send({ ...success, result_title: 'Deployed' })
        await send({ ...success, run_url: `${URL_OF}0`, result_title: 'Shipped' })

        expect(await redraws()).toEqual([])
    })
})

describe('a report with no run URL', () => {
    const report = { status: 'success' }

    it('ends the only open run, and says that it took it so', async () => {
        const id = await sentRun()
        await sentRun({ status: 'succeeded', url: `${URL_OF}0`, ended: LONG_AGO })

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('succeeded')
        expect(said(FALLBACK)).toMatchObject([{ run: id, tag: 'v1.2.3', project: 'web' }])
    })

    it('ends none of two open runs, and keeps it on the release', async () => {
        const first = await sentRun()
        const second = await sentRun({ environment: 'production', url: `${URL_OF}0` })

        await expect(send(report)).resolves.toEqual(ok)

        expect([await statusOf(first), await statusOf(second)]).toEqual(['running', 'running'])
        expect(await external()).toHaveLength(1)
        expect(said(/more than one run/)).toMatchObject([{ runs: [second, first] }])
    })

    it('only notes it on a run of a protected environment', async () => {
        const id = await sentRun({ environment: 'production' })

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('running')
        expect(await eventsOf(id)).toMatchObject([{ type: 'callback_event' }])
        expect(said(FALLBACK)).toMatchObject([{ run: id }])
    })

    // It may be the late report of the run that ended.
    it('ends none while a run that just ended has had no report', async () => {
        const open = await sentRun()
        await sentRun({ status: 'succeeded', url: `${URL_OF}0` })

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(open)).toBe('running')
        expect(await external()).toHaveLength(1)
        expect(said(/more than one run/)).toHaveLength(1)
        // What was kept for the release is not told whose it was, so the next one is no surer.
        await send({ ...report, result_note: 'the next one' })
        expect(await statusOf(open)).toBe('running')
        expect(await external()).toHaveLength(2)
    })

    it('notes it on the run that just ended, and gives the next report to the next run', async () => {
        const cancelled = await sentRun({ status: 'cancelled', url: `${URL_OF}0` })

        await expect(send({ status: 'cancelled' })).resolves.toEqual(ok)

        expect(await eventsOf(cancelled)).toMatchObject([
            { type: 'callback_event', actor: 'system:legacy_shim', payload: { status: 'cancelled' } }
        ])
        expect(await external()).toEqual([])
        expect(said(FALLBACK)).toMatchObject([{ run: cancelled }])
        const next = await sentRun()
        await send(report)
        expect(await statusOf(next)).toBe('succeeded')
    })

    it('does not wait for the report of a run that its own run token ended', async () => {
        const reported = await sentRun({ url: `${URL_OF}0` })
        await finishedByToken(reported)
        const open = await sentRun()

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(open)).toBe('succeeded')
    })

    it('does not wait for the report of a run whose dispatch the provider refused', async () => {
        await sentRun({ status: 'dispatch_failed', url: null })
        const open = await sentRun()

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(open)).toBe('succeeded')
    })

    it('ends the open run where the run that just ended has had its report', async () => {
        const ended = await sentRun({ status: 'succeeded', url: `${URL_OF}0` })
        await send({ ...success, run_url: `${URL_OF}0` })
        const open = await sentRun()

        await expect(send({ ...report, result_note: 'the next one' })).resolves.toEqual(ok)

        expect([await statusOf(ended), await statusOf(open)]).toEqual(['succeeded', 'succeeded'])
    })

    it('holds it for a checklist being worked through, and says which run it might have been', async () => {
        const id = await checklist()
        const before = await eventsOf(id)

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('running')
        expect(await eventsOf(id)).toEqual(before)
        expect(await external()).toHaveLength(1)
        expect(said(/might have been/)).toMatchObject([{ run: id }])
    })

    it('ends none of an open run and a checklist being worked through', async () => {
        const open = await sentRun()
        const listed = await checklist()

        await expect(send(report)).resolves.toEqual(ok)

        expect([await statusOf(open), await statusOf(listed)]).toEqual(['running', 'running'])
        expect(await external()).toHaveLength(1)
        expect(said(/more than one run/)).toMatchObject([{ runs: [listed, open] }])
    })

    it('reads an action and an environment without the spaces around them', async () => {
        const id = await sentRun()
        await sentRun({ action: 'post', url: '' })

        await expect(send({ ...report, action: ' ship ', environment: ' Staging\n' })).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('succeeded')
    })

    it.each([{ action: ['ship'] }, { environment: 1 }, { action: { id: 'ship' } }])(
        'refuses %j, and takes it for no run',
        async (given) => {
            const id = await sentRun()

            await expect(send({ ...report, ...given })).resolves.toEqual(
                no('action and environment must be text: send the id or the name, or leave it out')
            )

            expect(await statusOf(id)).toBe('running')
            expect(await external()).toEqual([])
        }
    )

    it('goes to no run of another action or environment than it names', async () => {
        const shipped = await sentRun()
        const posted = await sentRun({ action: 'post', url: '' })

        await send({ ...report, action: 'post' })
        expect([await statusOf(shipped), await statusOf(posted)]).toEqual(['running', 'succeeded'])

        await send({ ...report, action: 'The ship action', environment: 'Production' })
        expect(await statusOf(shipped)).toBe('running')
        expect(await external()).toHaveLength(1)

        await send({ ...report, action: 'The ship action', environment: 'staging' })
        expect(await statusOf(shipped)).toBe('succeeded')
    })

    it('rules out a run its URL names, and takes no other for it', async () => {
        const id = await sentRun()
        const posted = await sentRun({ action: 'post', url: '' })

        await send({ ...success, action: 'post' })

        expect([await statusOf(id), await statusOf(posted)]).toEqual(['running', 'running'])
        expect(await external()).toHaveLength(1)
        expect(said(/another action or environment/)).toMatchObject([{ runs: [id] }])
    })
})

describe('a run whose admitted revision cannot be read', () => {
    it('only notes the report that names it, and does not answer that it is busy', async () => {
        const id = await sentRun()
        database().prepare('UPDATE run SET config_revision_id = ? WHERE id = ?').run(ids.next(), id)

        await expect(send(success)).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('running')
        expect(await eventsOf(id)).toMatchObject([{ type: 'callback_event', actor: 'system:legacy_shim' }])
    })
})

describe('a run a person finishes, not known to have started', () => {
    it('keeps the note when the report is sent again after the note could not be written', async () => {
        const id = await sentRun({ action: 'sign', status: 'queued', url: null })
        const report = { status: 'success' }
        let fail = true
        server = app({
            appendCallbackEvent: async (input) => {
                if (fail) throw new Error('the disk is full')
                return store.appendCallbackEvent(input)
            }
        })

        await expect(send(report)).resolves.toEqual([503, '{"ok":false,"error":"busy, try again"}'])
        expect(await statusOf(id)).toBe('running')
        fail = false
        await expect(send(report)).resolves.toEqual(ok)

        expect((await eventsOf(id)).map(({ type }) => type)).toEqual(['status_changed', 'callback_event'])
    })
})

describe('what a report makes Grant read', () => {
    it('reads each revision once, and the admission of no run that cannot be meant', async () => {
        await sentRun({ status: 'succeeded', url: `${URL_OF}0`, ended: LONG_AGO })
        await sentRun({ status: 'succeeded', url: `${URL_OF}1`, ended: LONG_AGO })
        const open = await sentRun()
        await sentRun({ environment: 'production', url: `${URL_OF}2` })
        const calls: string[] = []
        const counted =
            <Args extends unknown[], Result>(name: string, call: (...args: Args) => Result) =>
            (...args: Args) => {
                calls.push(name)
                return call(...args)
            }
        server = app({
            getRevision: counted('revision', store.getRevision),
            getRunAdmission: counted('admission', store.getRunAdmission),
            listReportableRuns: counted('runs', store.listReportableRuns)
        })

        await send({ status: 'success', run_url: `${URL_OF}9` })

        // Two open runs, of one revision; one release has the tag.
        expect(calls.sort()).toEqual(['admission', 'admission', 'revision', 'runs'])
        expect(await statusOf(open)).toBe('running')
    })
})

describe('a report whose run URL is no run’s', () => {
    const report = { status: 'success', run_url: 'https://ci.acme.test/jobs/9' }

    it('ends the only open run of an executor that answered with no URL', async () => {
        const id = await sentRun({ action: 'post', url: '' })

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('succeeded')
        expect(said(FALLBACK)).toMatchObject([{ run: id }])
    })

    it.each([
        ['a workflow Grant does not know the URL of yet', { url: null }],
        ['an http request with no answer yet', { action: 'post', url: null }]
    ])('holds it for %s, and says which run it might have been', async (_, run) => {
        const id = await sentRun({ ...run, status: 'queued' })

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('queued')
        expect(await eventsOf(id)).toEqual([])
        expect(await external()).toHaveLength(1)
        expect(said(/might have been/)).toMatchObject([{ run: id }])
    })

    it('ends neither of two that could be it, one of which never learns a URL', async () => {
        const id = await sentRun({ action: 'post', url: '' })
        await sentRun({ status: 'queued', url: null })

        await send(report)

        expect(await statusOf(id)).toBe('running')
        expect(said(/more than one run/)).toHaveLength(1)
    })
})

describe('a report with no run to go to', () => {
    it('is kept once on the release, its text cleaned', async () => {
        const report = {
            status: 'failure',
            requested_by: 'Sam\u202e <sam@acme.test>',
            run_url: 'http://ci.acme.test/1',
            result_title: ` Deploy\u0000 of \ud800v1 `,
            result_note: `token ghp_${'a'.repeat(36)}\nsecond line`
        }

        await expect(send(report)).resolves.toEqual(ok)
        await expect(send(report)).resolves.toEqual(ok)

        const events = await external()
        expect(events).toMatchObject([{ actor: 'system:legacy_shim' }])
        expect(events[0]?.payload).toEqual({
            report: expect.stringMatching(/^[0-9a-f]{32}$/),
            status: 'failed',
            requestedBy: 'Sam',
            runUrl: 'http://ci.acme.test/1',
            title: 'Deploy of v1',
            note: 'token [REDACTED:github-token]\nsecond line'
        })
        expect(JSON.stringify(lines)).not.toContain('ghp_')
    })

    it.each([
        ['too long for a link, which is not cut', `https://ci.acme.test/${'x'.repeat(2000)}`],
        ['with a password in it', 'https://sam:hunter2@ci.acme.test/1'],
        ['with a space in it', 'https://ci.acme.test/a b'],
        ['with an angle bracket in it', 'https://ci.acme.test/<1>'],
        ['with a double quote in it', 'https://ci.acme.test/"1'],
        ['with a bidirectional override in it', 'https://ci.acme.test/\u202Egnp.exe'],
        ['with a zero-width space in it', 'https://ci.acme\u200B.test/1'],
        ['with a line break in it', 'https://ci.acme.test/\n1'],
        ['that is no web address', 'ftp://ci.acme.test/1']
    ])('leaves out a run URL %s', async (_, url) => {
        await send({ status: 'success', run_url: url })

        expect((await external())[0]?.payload).not.toHaveProperty('runUrl')
        expect(JSON.stringify(await external())).not.toContain('hunter2')
    })

    it('keeps an http run URL, as finish does', async () => {
        const url = 'http://ci.acme.test/jobs/9'
        const id = await sentRun({ url })

        await send({ status: 'success', run_url: url })

        expect((await store.getRunDetail(id))?.result?.links).toEqual([{ label: 'Deploy run', url }])
    })

    it('keeps no more of a title and a note than a note takes', async () => {
        const id = await sentRun()

        await send({ ...success, result_title: 'T'.repeat(300), result_note: 'n'.repeat(5000) })

        expect((await store.getRunDetail(id))?.result?.note).toHaveLength(4000)
    })

    it('reads a run URL as long as a body without stopping to work on it', async () => {
        const id = await sentRun()

        await send({ status: 'success', run_url: `https://ci.acme.test/${'/'.repeat(500_000)}x` })

        // The URL of no run: a workflow's run, whose URL Grant knows, is another one.
        expect(await statusOf(id)).toBe('running')
        expect(await external()).toHaveLength(1)
    })

    it('adds nothing when a report it already took is sent again', async () => {
        const id = await sentRun()
        const report = { status: 'success' }

        await send(report)
        const before = await eventsOf(id)
        age(14)
        await expect(send(report)).resolves.toEqual(ok)

        expect(await eventsOf(id)).toMatchObject(before.map(({ type }) => ({ type })))
        expect(await external()).toEqual([])
        expect(said(/repeats one/)).toEqual([])
    })
})

describe('a report that came before Grant knew the URL of its run', () => {
    it('ends the run when it is sent again once Grant does', async () => {
        const id = await sentRun({ status: 'queued', url: null })
        await send(success)
        expect(await external()).toHaveLength(1)
        await store.transition({
            id,
            from: ['queued'],
            to: 'running',
            now,
            patch: { externalRef: { id: '7', url: URL_OF }, dispatchUncertain: false }
        })

        await expect(send(success)).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('succeeded')
    })
})

// Such as the page of a job: it names none of the runs that have it.
describe('a run URL that several runs share', () => {
    const JOB = 'https://ci.acme.test/job/deploy'
    const report = { status: 'success', run_url: JOB }

    /** An earlier deploy of the release from the same job, long ended, and the one that is open now. */
    async function twoRuns(open: Sent = {}) {
        await sentRun({ status: 'succeeded', url: JOB, ended: LONG_AGO })

        return sentRun({ url: JOB, ...open })
    }

    it('ends the one open run, and says that it took it so', async () => {
        const id = await twoRuns()

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('succeeded')
        expect(said(FALLBACK)).toMatchObject([{ run: id }])
    })

    it('ends none while the earlier deploy, just ended, has had no report', async () => {
        await sentRun({ status: 'succeeded', url: JOB })
        const id = await sentRun({ url: JOB })

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('running')
        expect(said(/more than one run/)).toHaveLength(1)
    })

    it('says that none of them can take it, where all have ended', async () => {
        const first = await sentRun({ status: 'succeeded', url: JOB, ended: LONG_AGO })
        const second = await sentRun({ status: 'succeeded', url: JOB, ended: LONG_AGO })

        await expect(send(report)).resolves.toEqual(ok)

        expect(await external()).toHaveLength(1)
        expect(said(/none of them can take/)).toMatchObject([{ runs: [second, first] }])
        expect(said(/more than one run/)).toEqual([])
    })

    it('only notes it on a run of a protected environment', async () => {
        const id = await twoRuns({ environment: 'production' })

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('running')
        expect(await eventsOf(id)).toContainEqual(expect.objectContaining({ type: 'callback_event' }))
    })

    it('only notes it on a run whose admitted revision cannot be read', async () => {
        const id = await twoRuns()
        database().prepare('UPDATE run SET config_revision_id = ? WHERE id = ?').run(ids.next(), id)

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('running')
        expect(await eventsOf(id)).toContainEqual(expect.objectContaining({ type: 'callback_event' }))
    })

    it('ends a run on a protected environment whose URL no other run has', async () => {
        await sentRun({ status: 'succeeded', url: `${JOB}/1` })
        const id = await sentRun({ environment: 'production', url: `${JOB}/2` })

        await expect(send({ status: 'success', run_url: `${JOB}/2` })).resolves.toEqual(ok)

        expect(await statusOf(id)).toBe('succeeded')
        expect(said(FALLBACK)).toEqual([])
    })

    it('takes the same words for another deploy’s after 15 minutes, as with no URL', async () => {
        await twoRuns()
        await send(report)
        const later = await sentRun({ url: JOB, createdAt: new Date(Date.now() + 1000) })

        await send(report)

        expect(await statusOf(later)).toBe('running')
        expect(said(/repeats one/)).toMatchObject([{ runs: [later] }])
        age(16)
        await send(report)
        expect(await statusOf(later)).toBe('succeeded')
    })
})

// A fixed address that no run has: a run that never learns one is taken without it.
describe('a run URL that no run has, sent again', () => {
    const report = { status: 'success', run_url: 'https://ci.acme.test/job/deploy' }

    it('is a repeat for 15 minutes, and then another deploy’s report', async () => {
        await sentRun({ action: 'post', url: '' })
        await send(report)
        const later = await sentRun({ action: 'post', url: '', createdAt: new Date(Date.now() + 1000) })

        await send(report)

        expect(await statusOf(later)).toBe('running')
        expect(said(/repeats one/)).toMatchObject([{ runs: [later] }])
        age(16)
        await send(report)
        expect(await statusOf(later)).toBe('succeeded')
    })
})

describe('the same words again', () => {
    const report = { status: 'success' }

    it('without a run URL, leaves a run opened since for 15 minutes, and says that it does', async () => {
        await sentRun()
        await send(report)
        const later = await sentRun({ url: `${URL_OF}0`, createdAt: new Date(Date.now() + 1000) })

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(later)).toBe('running')
        expect(said(/repeats one/)).toMatchObject([{ runs: [later] }])
    })

    it('without a run URL, is another deploy’s report after 15 minutes', async () => {
        await sentRun()
        await send(report)
        const later = await sentRun({ url: `${URL_OF}0` })
        age(16)

        await expect(send(report)).resolves.toEqual(ok)

        expect(await statusOf(later)).toBe('succeeded')
    })

    it('without a run URL and with no run, is kept again after 15 minutes', async () => {
        await send(report)
        await send(report)
        expect(await external()).toHaveLength(1)
        age(16)

        await send(report)

        expect(await external()).toHaveLength(2)
    })

    it('with a run URL, adds nothing however long after', async () => {
        const id = await sentRun()
        await send(success)
        const before = await eventsOf(id)
        age(60 * 24)

        await send(success)

        expect(await eventsOf(id)).toHaveLength(before.length)
        expect(await external()).toEqual([])
    })

    // Both pass the look at what is there before either has written.
    it('arriving twice at once notes a run once', async () => {
        const id = await sentRun({ action: 'watch' })

        const answers = await Promise.all([send(success), send(success)])

        expect(answers).toEqual([ok, ok])
        expect(await eventsOf(id)).toHaveLength(1)
    })
})

describe('a report that is not taken', () => {
    it.each([
        [{ status: 'skipped' }, 'status must be "success", "failure" or "cancelled"'],
        [{ repository: 'acme/other' }, 'acme/other is not a repository this app deploys'],
        [{ release_tag: 'build-1' }, '"build-1" does not name a release of acme/web. Expected v*'],
        [
            { release_tag: 'v9' },
            'Grant has no release "v9" of acme/web, so there is nothing to record the result on. Announce it first.'
        ]
    ])('answers why, for %j', async (given, error) => {
        await expect(send({ status: 'success', ...given })).resolves.toEqual(no(error))
        expect(await external()).toEqual([])
    })

    it('says what to do where two releases have the tag and no run can be named', async () => {
        const found = await store.findRelease({ orgId: ORG }, project, 'web', 'v1.2.3')
        if (!found) throw new Error('no release')
        await store.createRelease(
            { ...found, id: ids.next(), releaseTypeId: 'twin' },
            { events: [], jobs: [] }
        )

        await expect(send({ status: 'success' })).resolves.toEqual(
            no(
                'More than one release of acme/web has the tag "v1.2.3", and the result cannot be tied to one of them. Send the run_url of the run, or give the release types of project web tag patterns that do not share a tag.'
            )
        )
    })

    it('takes 30 results of a project a minute', async () => {
        const result = () => send({ status: 'success' })

        expect((await asIfSent(29, result))[0]).toBe(200)
        expect((await result())[0]).toBe(200)
        await expect(send({ status: 'success' })).resolves.toEqual([
            429,
            '{"ok":false,"error":"too many requests"}'
        ])
    })
})
