// SPDX-License-Identifier: Apache-2.0
// POST /api/v1/runs/{runId}/cancel end to end. What the write itself refuses is in the store contract tests.
import { inspect } from 'node:util'
import type { ProjectRole } from '@grantgate/config-model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Person } from './auth.fixtures.ts'
import { asIfSent } from './rate-limit.fixtures.ts'
import { reasonWording } from './reason-words.ts'
import {
    answer,
    appFor,
    approver,
    clock,
    exec,
    grant,
    ids,
    people,
    person,
    post,
    projectId,
    publish,
    requester,
    requestTime,
    rows,
    type Store,
    sessions,
    setUp,
    start,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

let app: ReturnType<typeof appFor>
let logs: object[]

function build(overrides: Partial<Store> = {}) {
    const log = { error: (fields: object, message: string) => logs.push({ ...fields, message }) }
    return appFor(
        { runDecisions: { store: { ...store, ...overrides }, clock, ids, log } },
        // Callbacks check a run token on /runs/:id/*, which must not answer for the cancel route.
        { runs: {} as never }
    )
}

const cancel = (user: string | undefined, runId: string, body: unknown = {}) =>
    answer(post(app, user, `/${runId}/cancel`, body))
const events = (runId: string) => store.listRunEvents(runId)
const jobs = () => rows("SELECT status FROM job WHERE type = 'run.dispatch'").map((job) => job.status)

/** A run that needs no approval, so it is queued with its dispatch job. */
async function queued() {
    await publish({ action: { guards: {} } })
    const started = await answer(start())
    expect(started).toMatchObject({ http: 201, run: { status: 'queued' } })
    return started.run?.id as string
}

/** A member holding `roles` in the project. */
async function member(roles: ProjectRole[] = ['project_admin']) {
    const id = person('member')
    if (roles.length) await grant(id, roles)
    return id
}

const unwritten = async (runId: string, status = 'awaiting_approval') => {
    expect(rows(`SELECT status FROM run WHERE id = '${runId}'`)).toEqual([{ status }])
    expect(await events(runId)).toHaveLength(1)
}

const busy = () => Object.assign(new Error('busy'), { code: 'run.busy' })
// A driver error could quote bound values: none of it may reach a response or a log.
const lost = () => new TypeError('lost Private words')

beforeEach(async () => {
    await setUp()
    logs = []
    app = build()
})

afterEach(tearDown)

describe('POST /api/v1/runs/{runId}/cancel', () => {
    it('cancels a waiting run, frees its lock and answers a repeat with the same run', async () => {
        const runId = await waiting()
        expect(await answer(start())).toMatchObject({
            code: 'run.lock_conflict',
            detail: expect.stringContaining('owner or admin can cancel it.')
        })
        const done = { http: 200, run: { id: runId, number: 1, status: 'cancelled', version: 2 } }
        expect(await cancel(requester, runId.toUpperCase(), { comment: '  Wrong build\n' })).toEqual(done)
        expect((await events(runId)).at(-1)).toMatchObject({
            type: 'status_changed',
            fromStatus: 'awaiting_approval',
            toStatus: 'cancelled',
            actor: `user:${requester}`,
            payload: { cancelReason: 'requester', comment: 'Wrong build' }
        })
        expect(await cancel(requester, runId, '')).toEqual(done)
        expect(await cancel(approver, runId)).toEqual(done)
        expect(await events(runId)).toHaveLength(2)
        await waiting()
    })

    it('hides a credential pasted into a comment before storing it', async () => {
        const runId = await waiting()
        expect(await cancel(requester, runId, { comment: 'Leaked xoxb-0123456789' })).toMatchObject({
            http: 200
        })
        expect((await events(runId)).at(-1)?.payload).toEqual({
            cancelReason: 'requester',
            comment: 'Leaked [REDACTED:slack-token]'
        })
    })

    it.each(['blocked', 'queued'])('cancels a %s run, leaving no job to run', async (from) => {
        const runId = from === 'queued' ? await queued() : await waiting()
        exec('UPDATE run SET status = ? WHERE id = ?', from, runId)
        expect(await answer(start())).toMatchObject({ code: 'run.lock_conflict' })
        expect(await cancel(requester, runId)).toMatchObject({ http: 200, run: { status: 'cancelled' } })
        expect(jobs()).toEqual(from === 'queued' ? ['dead'] : [])
        expect((await answer(start())).http).toBe(201)
    })

    it.each([
        ['queued', 1, 'may already have sent it'],
        ['running', 0, 'A person finishes this run'],
        ['created', 0, 'Send the cancellation again in a moment.'],
        ['succeeded', 0, 'nothing to cancel.'],
        ['rejected', 0, 'nothing to cancel.'],
        ['expired', 0, 'nothing to cancel.'],
        ['failed', 0, 'nothing to cancel.'],
        ['dispatch_failed', 0, 'Check your CI or provider.'],
        ['timed_out', 0, 'Check your CI or provider.']
    ])('refuses a %s run, saying what to do, and writes nothing', async (status, uncertain, next) => {
        const runId = await queued()
        exec('UPDATE run SET status = ?, dispatch_uncertain = ? WHERE id = ?', status, uncertain, runId)
        const response = (await cancel(requester, runId)) as { detail?: string }
        expect(response).toMatchObject({
            http: 409,
            code: 'run.invalid_transition',
            title: 'Run cannot be cancelled',
            detail: expect.stringContaining(next),
            run: { id: runId, status }
        })
        // Never a second run beside one that may have been sent.
        expect(response.detail).not.toMatch(/new run|start another|run it again|retry/i)
        await unwritten(runId, status)
        expect(jobs()).toEqual(['pending'])
    })

    it.each<[string, string, ProjectRole[], number]>([
        ['an organization owner', 'owner', [], 200],
        ['an organization admin', 'admin', [], 200],
        ['a project admin', 'member', ['project_admin'], 200],
        ['a deployer who is also project admin', 'member', ['deployer', 'project_admin'], 200],
        ['a deployer', 'member', ['deployer'], 403],
        ['an approver', 'member', ['approver'], 403],
        ['a builder', 'member', ['builder'], 403],
        ['a viewer', 'member', ['viewer'], 403],
        ['a member with no role', 'member', [], 403]
    ])('answers %s who did not ask for the run', async (_who, orgRole, roles, http) => {
        const runId = await waiting()
        const other = person(orgRole)
        if (roles.length) await grant(other, roles)
        const response = await cancel(other, runId)
        if (http === 200) {
            expect((await events(runId)).at(-1)?.payload).toEqual({ cancelReason: 'admin' })
        } else {
            expect(response).toMatchObject({
                code: 'auth.forbidden',
                permission: 'run.cancel',
                detail: expect.stringContaining('an organization owner or admin')
            })
            expect(response).not.toHaveProperty('run')
            await unwritten(runId)
        }
        expect(response.http).toBe(http)
        // Once it is cancelled, each gets the same answer as before.
        expect(await cancel(requester, runId)).toMatchObject({ http: 200 })
        expect(await cancel(other, runId)).toEqual(response)
    })

    it.each<[string, ProjectRole[]]>([
        ['are a deployer', ['deployer']],
        ['have had every role taken back', []]
    ])('lets the requester cancel their run when they %s', async (_case, later) => {
        const asker = await member(['deployer'])
        const runId = await waiting(asker)
        await grant(asker, later)
        expect(await cancel(asker, runId)).toMatchObject({ http: 200, run: { status: 'cancelled' } })
        expect((await events(runId)).at(-1)?.payload).toEqual({ cancelReason: 'requester' })
    })

    it('answers 404 alike for runs the person may not see, cancelled or not', async () => {
        const runId = await waiting()
        const outsider = person('owner', { org: ids.next() })
        const hidden = [await cancel(outsider, runId), await cancel(requester, ids.next())]
        hidden.push(await cancel(requester, 'nope'))
        expect(await cancel(requester, runId)).toMatchObject({ http: 200 })
        hidden.push(await cancel(outsider, runId))
        exec('UPDATE project SET org_id = ? WHERE id = ?', people.get(outsider)?.active, projectId)
        hidden.push(await cancel(requester, runId), await cancel(outsider, runId))
        for (const response of hidden) {
            expect(response).toMatchObject({ http: 404, code: 'not_found' })
            expect(response).not.toHaveProperty('run')
        }
    })

    it('refuses a requester who is no longer in the organization', async () => {
        const asker = await member(['deployer'])
        const runId = await waiting(asker)
        exec('DELETE FROM auth_member WHERE user_id = ?', asker)
        ;(people.get(asker) as Person).roles = {}
        expect(await cancel(asker, runId)).toMatchObject({ http: 403, code: 'auth.no_organization' })
        await unwritten(runId)
    })

    it('answers 404 to someone removed from the organization just before the run is judged', async () => {
        const other = await member()
        const runId = await waiting()
        app = build({
            databaseTime: async () => {
                exec('DELETE FROM auth_member WHERE user_id = ?', other)
                return store.databaseTime()
            }
        })
        expect(await cancel(other, runId)).toMatchObject({ http: 404, code: 'not_found' })
        await unwritten(runId)
    })

    /** The person's other organization, where their session now works. */
    function switchOrganization(id: string) {
        const other = ids.next()
        // biome-ignore lint/suspicious/noExplicitAny: Store exposes the auth database as unknown.
        const { db, schema } = store.authDatabase as { db: any; schema: any }
        const createdAt = requestTime
        db.insert(schema.auth_organization).values({ id: other, name: 'Other', slug: other, createdAt }).run()
        db.insert(schema.auth_member)
            .values({ id: ids.next(), organizationId: other, userId: id, role: 'member', createdAt })
            .run()
        exec('UPDATE auth_session SET active_organization_id = ? WHERE user_id = ?', other, id)
        const self = people.get(id) as Person
        self.active = other
        self.roles[other] = 'member'
    }

    // The stored rows and what sign-in says change together, between the reads and the write.
    it.each<[string, number, string, (id: string) => unknown]>([
        [
            'session is revoked',
            401,
            'auth.unauthenticated',
            (id) => {
                exec('DELETE FROM auth_session WHERE user_id = ?', id)
                people.delete(id)
            }
        ],
        ['organization is switched', 409, 'auth.session_changed', switchOrganization],
        [
            'membership is removed',
            403,
            'auth.no_organization',
            (id) => {
                exec('DELETE FROM auth_member WHERE user_id = ?', id)
                ;(people.get(id) as Person).roles = {}
            }
        ],
        ['role is taken back', 403, 'auth.forbidden', (id) => grant(id, [])]
    ])('writes nothing when their %s mid-request', async (_what, http, code, change) => {
        const other = await member()
        const runId = await waiting()
        let writes = 0
        app = build({
            commitRunCancellation: async (org, evidence) => {
                writes++
                await change(other)
                return store.commitRunCancellation(org, evidence)
            }
        })
        const response = await cancel(other, runId)
        expect(response).toMatchObject({ http, code })
        expect(response).not.toHaveProperty('run')
        expect(writes).toBe(1)
        await unwritten(runId)
    })

    it('writes once for two cancellations at the same time, and answers both', async () => {
        const runId = await waiting()
        let arrived = () => {}
        const both = new Promise<void>((resolve) => {
            arrived = resolve
        })
        let writes = 0
        app = build({
            commitRunCancellation: async (org, evidence) => {
                if (++writes === 2) arrived()
                await both
                return store.commitRunCancellation(org, evidence)
            }
        })
        const answers = await Promise.all([cancel(requester, runId), cancel(approver, runId)])
        const done = { http: 200, run: { id: runId, number: 1, status: 'cancelled', version: 2 } }
        expect(answers).toEqual([done, done])
        expect(await events(runId)).toHaveLength(2)
    })

    it('cancels a run an approval queued meanwhile, and stops the job it made', async () => {
        const runId = await waiting()
        let writes = 0
        app = build({
            commitRunCancellation: async (org, evidence) => {
                if (++writes === 1) {
                    const approved = await answer(post(app, approver, `/${runId}/approve`, {}))
                    expect(approved).toMatchObject({ http: 200, run: { status: 'queued' } })
                }
                return store.commitRunCancellation(org, evidence)
            }
        })
        expect(await cancel(requester, runId)).toMatchObject({ http: 200, run: { version: 3 } })
        expect(writes).toBe(2)
        expect(jobs()).toEqual(['dead'])
    })

    it('leaves an approval that comes after the cancellation nothing to queue', async () => {
        const runId = await waiting()
        app = build({
            completeRunApproval: async (org, input) => {
                expect(await cancel(requester, runId)).toMatchObject({ http: 200 })
                return store.completeRunApproval(org, input)
            }
        })
        expect(await answer(post(app, approver, `/${runId}/approve`, {}))).toMatchObject({
            http: 409,
            code: 'run.invalid_transition',
            run: { status: 'cancelled' }
        })
        expect(jobs()).toEqual([])
    })

    it('cancels an overdue run the sweep has not reached, and refuses one it has', async () => {
        const past = '2000-01-01T00:00:00.000Z'
        const first = await waiting()
        exec('UPDATE run SET expires_at = ? WHERE id = ?', past, first)
        expect(await cancel(requester, first)).toMatchObject({ http: 200, run: { status: 'cancelled' } })
        expect(await store.expireDueApprovals(new Date(), 100)).toHaveLength(0)
        const second = await waiting()
        app = build({
            commitRunCancellation: async (org, evidence) => {
                exec('UPDATE run SET expires_at = ? WHERE id = ?', past, second)
                expect(await store.expireDueApprovals(new Date(), 100)).toHaveLength(1)
                return store.commitRunCancellation(org, evidence)
            }
        })
        expect(await cancel(requester, second)).toMatchObject({
            http: 409,
            code: 'run.invalid_transition',
            run: { status: 'expired' }
        })
    })

    it('refuses a run a dispatch claimed between the read and the write', async () => {
        const runId = await queued()
        let writes = 0
        app = build({
            commitRunCancellation: async (org, evidence) => {
                writes++
                exec('UPDATE run SET dispatch_uncertain = 1, version = version + 1 WHERE id = ?', runId)
                return store.commitRunCancellation(org, evidence)
            }
        })
        expect(await cancel(requester, runId)).toMatchObject({
            http: 409,
            detail: expect.stringContaining('may already have sent it')
        })
        expect(writes).toBe(1)
        await unwritten(runId, 'queued')
        expect(jobs()).toEqual(['pending'])
    })

    it.each([
        [
            'release changed',
            'run.stale_revision',
            () => exec('UPDATE release SET revision = 2'),
            () => undefined
        ],
        [
            'configuration cannot be read',
            'run.invalid_config',
            () => exec("UPDATE config_revision SET document_hash = 'x' || document_hash"),
            () => exec('UPDATE config_revision SET document_hash = substr(document_hash, 2)')
        ]
    ])('frees the lock of a run whose %s', async (_case, code, breakIt, repair) => {
        const runId = await waiting()
        breakIt()
        const approval = await answer(post(app, approver, `/${runId}/approve`, {}))
        expect(approval).toMatchObject({ http: 409, code })
        const next = { releaseRevision: code === 'run.stale_revision' ? 2 : 1 }
        // The lock is what a new release meets. An unreadable configuration refuses a new run by itself.
        if (code === 'run.stale_revision') {
            expect(approval).toHaveProperty('detail', expect.stringContaining('can cancel it'))
            expect(await answer(start(requester, next))).toMatchObject({ code: 'run.lock_conflict' })
        }
        expect(await cancel(requester, runId)).toMatchObject({ http: 200, run: { status: 'cancelled' } })
        repair()
        expect((await answer(start(requester, next))).http).toBe(201)
    })

    it('cancels a queued run in an environment that has been frozen since', async () => {
        const runId = await queued()
        const [from, end] = [-30_000, 3_600_000].map((ms) => new Date(Date.now() + ms).toISOString())
        const policies = { freezeDates: [{ id: 'now', reason: 'Release freeze', start: from, end }] }
        await publish({ action: { guards: {} }, environment: { policies } })
        expect(await answer(start())).toMatchObject({ code: 'run.freeze_active' })
        expect(await cancel(requester, runId)).toMatchObject({ http: 200, run: { status: 'cancelled' } })
    })

    it('reads nothing of the release, the configuration or the calendar', async () => {
        const runId = await waiting()
        const unasked = async () => {
            throw lost()
        }
        app = build({
            getRelease: unasked,
            getReleaseSummary: unasked,
            getRevision: unasked,
            getRunAdmission: unasked,
            getRunDecisionRevision: unasked
        })
        expect(await cancel(requester, runId)).toMatchObject({ http: 200 })
    })

    type Write = (
        real: () => Promise<boolean>,
        attempt: number,
        runId: string,
        by: string
    ) => Promise<boolean>
    it.each<[string, number, string | undefined, number, Write]>([
        ['busy once', 200, undefined, 2, async (real, n) => (n === 1 ? Promise.reject(busy()) : real())],
        ['always busy', 503, 'run.busy', 3, () => Promise.reject(busy())],
        ['always stale', 503, 'run.busy', 3, async () => false],
        [
            'unknown but recorded',
            200,
            undefined,
            1,
            async (real) => {
                await real()
                throw lost()
            }
        ],
        ['unknown and unrecorded', 503, 'run.write_unconfirmed', 1, () => Promise.reject(lost())],
        [
            'unknown after the run ended',
            409,
            'run.invalid_transition',
            1,
            async (_real, _n, runId) => {
                exec("UPDATE run SET status = 'expired' WHERE id = ?", runId)
                throw lost()
            }
        ],
        [
            'unknown after their right to cancel ended',
            503,
            'run.write_unconfirmed',
            1,
            async (real, _n, _runId, by) => {
                await real()
                await grant(by, [])
                throw lost()
            }
        ]
    ])('answers a write that is %s with %i', async (_case, http, code, attempts, write) => {
        const other = await member()
        const runId = await waiting()
        let writes = 0
        app = build({
            commitRunCancellation: (org, evidence) =>
                write(() => store.commitRunCancellation(org, evidence), ++writes, runId, other)
        })
        const response = await cancel(other, runId, { comment: 'Private words' })
        expect(response).toMatchObject({ http, ...(code && { code }) })
        expect(writes).toBe(attempts)
        // Each answer names what was sent.
        if (http === 503)
            expect(response).toHaveProperty('detail', expect.not.stringMatching(/decision|approv/))
        if (code === 'run.busy')
            expect(response).toHaveProperty('detail', expect.stringContaining('Send the cancellation again.'))
        for (const entry of logs) expect(entry).toMatchObject({ runId })
        expect(inspect([response, logs], { depth: null })).not.toContain('Private words')
    })

    it.each([
        [true, 'run.decision_recorded', 'Cancellation recorded, run not read'],
        [false, 'run.write_unconfirmed', 'Could not confirm the cancellation']
    ])('claims nothing it cannot read back (stored: %s)', async (stored, code, title) => {
        const runId = await waiting()
        let broken = false
        app = build({
            commitRunCancellation: async (org, evidence) => {
                broken = true
                if (stored) return store.commitRunCancellation(org, evidence)
                throw lost()
            },
            getRunDetail: async (id) => {
                if (broken) throw lost()
                return store.getRunDetail(id)
            }
        })
        expect(await cancel(requester, runId)).toMatchObject({ http: 503, code, title })
    })

    it.each(['getRunDetail', 'getProject', 'databaseTime', 'listApprovalCandidates'] as const)(
        'answers 503 when %s fails, having written nothing',
        async (method) => {
            const runId = await waiting()
            app = build({
                [method]: async () => {
                    throw lost()
                }
            })
            expect(await cancel(requester, runId)).toMatchObject({
                http: 503,
                code: 'run.snapshot_unavailable',
                detail: 'This request recorded nothing. Send the cancellation again.'
            })
            await unwritten(runId)
        }
    )

    it('says so when the database clock has not reached the start of the sign-in', async () => {
        const runId = await waiting()
        const early = person('owner', { at: new Date(Date.now() + 120_000) })
        expect(await cancel(early, runId)).toMatchObject({ http: 503, code: 'auth.clock_skew' })
        await unwritten(runId)
    })

    it('refuses a sign-in the database has seen end', async () => {
        const runId = await waiting()
        const stale = person('owner', { at: new Date(requestTime.getTime() - 7_200_000) })
        expect(await cancel(stale, runId)).toMatchObject({
            http: 409,
            code: 'auth.session_changed',
            detail: expect.stringContaining('send your cancellation again')
        })
        expect(sessions.has(stale)).toBe(true)
        await unwritten(runId)
    })

    it('validates the body before any store call, and keeps the session route protections', async () => {
        const runId = await waiting()
        let calls = 0
        const counted = Object.entries(store).flatMap(([name, method]) =>
            typeof method === 'function'
                ? [
                      [
                          name,
                          (...args: unknown[]) => {
                              calls++
                              return (method as (...args: unknown[]) => unknown)(...args)
                          }
                      ]
                  ]
                : []
        )
        app = build(Object.fromEntries(counted) as Partial<Store>)
        const bad = [
            'not json',
            { comment: null },
            { comment: '  \n ' },
            { comment: 'x'.repeat(2001) },
            { comment: 'a\u0000b' },
            { comment: '\ud800' },
            { comment: 'ok', extra: true },
            { confirmMayStillBeRunning: 'true' },
            { confirmMayStillBeRunning: null }
        ]
        for (const body of bad)
            expect(await cancel(requester, runId, body)).toMatchObject({
                http: 422,
                code: 'validation.failed',
                title: 'Invalid cancellation'
            })
        expect(await cancel(requester, runId, 'x'.repeat(65 * 1024))).toMatchObject({
            http: 413,
            title: 'Cancellation too large'
        })
        expect((await post(app, undefined, `/${runId}/cancel`, 'bad')).status).toBe(401)
        const crossSite = post(app, requester, `/${runId}/cancel`, {}, { origin: 'https://evil.test' })
        expect(await answer(crossSite)).toMatchObject({ http: 403, code: 'auth.forbidden' })
        expect(calls).toBe(0)
        // One counter for cancellations and decisions.
        // The refused ones and the one too large were counted: these bring the count to 30.
        await asIfSent(28 - bad.length, () => cancel(requester, runId, 'not json'))
        expect(await cancel(requester, runId, 'not json')).toMatchObject({ http: 422 })
        for (const verb of ['cancel', 'approve']) {
            const limited = await post(app, requester, `/${runId}/${verb}`, {})
            expect([limited.status, limited.headers.get('retry-after')]).toEqual([429, '60'])
        }
        expect(calls).toBe(0)
        // Characters as the route counts them: each of these is two UTF-16 units.
        expect(await cancel(approver, runId, { comment: '😀'.repeat(2000) })).toMatchObject({ http: 200 })
    })
})

describe('cancelling a run Grant may already have sent', () => {
    const confirmed = { confirmMayStillBeRunning: true }
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

    /** A queued run as a dispatch claim made at `dispatchedAt` leaves it. */
    async function claimed(dispatchedAt: string | null = ago(61_000)) {
        const runId = await queued()
        const claim = {
            id: runId,
            from: ['queued' as const],
            to: 'queued' as const,
            now: new Date(),
            patch: {
                dispatchUncertain: true,
                executorState: dispatchedAt ? { dispatchedAt } : {},
                callbackTokenHash: 'a'.repeat(64)
            }
        }
        expect(await store.transition(claim)).toBe(true)
        return runId
    }
    const untouched = async (runId: string) => {
        await unwritten(runId, 'queued')
        expect(jobs()).toEqual(['pending'])
    }

    it.each([{}, { confirmMayStillBeRunning: false }])(
        'refuses %j, saying what to check and what to send',
        async (body) => {
            const runId = await claimed()
            const response = (await cancel(requester, runId, body)) as { detail?: string }
            expect(response).toMatchObject({ http: 409, code: 'run.invalid_transition' })
            expect(response.detail).toContain('Check your CI or provider')
            expect(response.detail).toContain('"confirmMayStillBeRunning": true')
            expect(response.detail).toContain('it may still be working')
            await untouched(runId)
        }
    )

    it('cancels it once confirmed, records who did and frees the lock', async () => {
        const runId = await claimed()
        expect(await answer(start())).toMatchObject({ code: 'run.lock_conflict' })
        const done = { http: 200, run: { id: runId, status: 'cancelled', version: 3 } }
        expect(await cancel(requester, runId, { ...confirmed, comment: 'Stopped by hand' })).toMatchObject(
            done
        )
        expect((await events(runId)).at(-1)).toMatchObject({
            type: 'status_changed',
            fromStatus: 'queued',
            toStatus: 'cancelled',
            actor: `user:${requester}`,
            payload: {
                cancelReason: 'requester',
                confirmedMayStillBeRunning: true,
                comment: 'Stopped by hand'
            }
        })
        const cancelled = await store.getRunDetail(runId)
        expect(cancelled).toMatchObject({
            dispatchUncertain: false,
            result: {
                error: { code: 'cancelled_unconfirmed', words: { id: 'failure.cancelled_unconfirmed' } }
            }
        })
        // What a card of a Thai channel says of it.
        const error = cancelled?.result?.error
        expect(error && reasonWording(error, 'th', String).message).toMatch(/^ยกเลิกตอนที่ Grant ยังไม่รู้/)
        expect(jobs()).toEqual(['dead'])
        // A repeat is answered like any other, with or without the field.
        expect(await cancel(requester, runId)).toMatchObject(done)
        expect(await cancel(approver, runId, confirmed)).toMatchObject(done)
        expect(await events(runId)).toHaveLength(2)
        expect((await answer(start())).http).toBe(201)
    })

    it('refuses while the send may still be going on, with the time to try again', async () => {
        const dispatchedAt = ago(30_000)
        const runId = await claimed(dispatchedAt)
        const after = new Date(Date.parse(dispatchedAt) + 60_000).toISOString()
        expect(await cancel(requester, runId, confirmed)).toMatchObject({
            http: 409,
            code: 'run.invalid_transition',
            detail: expect.stringContaining(`Send the cancellation again after ${after}.`),
            run: { status: 'queued' }
        })
        await untouched(runId)
    })

    it('goes by the last write where the claim left no time', async () => {
        const runId = await claimed(null)
        expect(await cancel(requester, runId, confirmed)).toMatchObject({
            http: 409,
            detail: expect.stringContaining('Grant may still be sending it.')
        })
        await untouched(runId)
        exec('UPDATE run SET updated_at = ? WHERE id = ?', ago(61_000), runId)
        expect(await cancel(requester, runId, confirmed)).toMatchObject({ http: 200 })
    })

    it('takes the confirmation only from who may cancel the run', async () => {
        const runId = await claimed()
        const response = await cancel(await member(['deployer']), runId, confirmed)
        expect(response).toMatchObject({ http: 403, code: 'auth.forbidden' })
        expect(response).not.toHaveProperty('run')
        await untouched(runId)
        const admin = await member()
        expect(await cancel(admin, runId, confirmed)).toMatchObject({ http: 200 })
        expect((await events(runId)).at(-1)).toMatchObject({
            actor: `user:${admin}`,
            payload: { cancelReason: 'admin', confirmedMayStillBeRunning: true }
        })
    })

    it.each(['awaiting_approval', 'queued'])(
        'changes nothing about a %s run that was never claimed',
        async (status) => {
            const runId = status === 'queued' ? await queued() : await waiting()
            expect(await cancel(requester, runId, confirmed)).toMatchObject({ http: 200 })
            expect((await events(runId)).at(-1)?.payload).toEqual({ cancelReason: 'requester' })
            expect(await store.getRunDetail(runId)).toMatchObject({ status: 'cancelled', result: null })
        }
    )

    it('still refuses a running run, saying who ends one a person finishes', async () => {
        const runId = await claimed()
        exec("UPDATE run SET status = 'running' WHERE id = ?", runId)
        expect(await cancel(requester, runId, confirmed)).toMatchObject({
            http: 409,
            detail: expect.stringContaining('A person finishes this run')
        })
    })

    it.each([
        ['running', 'A person finishes this run'],
        ['succeeded', 'nothing to cancel.'],
        ['timed_out', 'may still be running']
    ])('loses to a report or a check that makes it %s first', async (status, next) => {
        const runId = await claimed()
        let writes = 0
        app = build({
            commitRunCancellation: async (org, evidence) => {
                writes++
                const settle = 'UPDATE run SET status = ?, dispatch_uncertain = 0, version = version + 1'
                exec(`${settle} WHERE id = ?`, status, runId)
                return store.commitRunCancellation(org, evidence)
            }
        })
        expect(await cancel(requester, runId, confirmed)).toMatchObject({
            http: 409,
            detail: expect.stringContaining(next),
            run: { status }
        })
        expect(writes).toBe(1)
        await unwritten(runId, status)
    })

    it('cancels as usual a run whose claim was given back meanwhile', async () => {
        const runId = await claimed()
        let writes = 0
        app = build({
            commitRunCancellation: async (org, evidence) => {
                if (++writes === 1)
                    exec('UPDATE run SET dispatch_uncertain = 0, version = version + 1 WHERE id = ?', runId)
                return store.commitRunCancellation(org, evidence)
            }
        })
        expect(await cancel(requester, runId, confirmed)).toMatchObject({ http: 200 })
        expect(writes).toBe(2)
        expect((await events(runId)).at(-1)?.payload).toEqual({ cancelReason: 'requester' })
    })

    it('writes once for two confirmed cancellations at the same time, and answers both', async () => {
        const runId = await claimed()
        let arrived = () => {}
        const both = new Promise<void>((resolve) => {
            arrived = resolve
        })
        let writes = 0
        app = build({
            commitRunCancellation: async (org, evidence) => {
                if (++writes === 2) arrived()
                await both
                return store.commitRunCancellation(org, evidence)
            }
        })
        const answers = await Promise.all([requester, approver].map((user) => cancel(user, runId, confirmed)))
        const done = { http: 200, run: { id: runId, number: 1, status: 'cancelled', version: 3 } }
        expect(answers).toEqual([done, done])
        expect(await events(runId)).toHaveLength(2)
    })
})
