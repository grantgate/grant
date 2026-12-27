// SPDX-License-Identifier: Apache-2.0
// The decision routes end to end: rejection, and every case approving shares with it (run-approve.test.ts has
// the rest). How a decision is judged is tested with evaluateRunDecision.
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Person } from './auth.fixtures.ts'
import { asIfSent } from './rate-limit.fixtures.ts'
import {
    answer,
    appFor,
    approve,
    approver,
    COMMENT,
    clock,
    exec,
    grant,
    ids,
    intercept,
    orgId,
    people,
    person,
    post,
    projectId,
    publish,
    requester,
    requestTime,
    type Store,
    sessions,
    setUp,
    start,
    store,
    tearDown,
    votes,
    waiting
} from './run-decision.fixtures.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

let app: ReturnType<typeof appFor>
let logs: { message: string }[]

function build(overrides: Partial<Store> = {}) {
    const log = { error: (fields: object, message: string) => logs.push({ ...fields, message }) }
    return appFor(
        { runDecisions: { store: { ...store, ...overrides }, clock, ids, log } },
        // Callbacks check a run token on /runs/:id/*, which must not answer for the reject route.
        { runs: {} as never }
    )
}

const reject = (user: string, runId: string, body: unknown = { comment: COMMENT }) =>
    answer(post(app, user, `/${runId}/reject`, body))

/** Everything said, with any logged error opened up: message, stack and cause. */
const told = (response?: unknown) => inspect([response, logs], { depth: null, breakLength: Infinity })
const messages = () => logs.map(({ message }) => message)
const failed = () => `a run ${variant.noun} write failed with an unknown outcome`
const unread = () => `could not read back a run ${variant.noun}`
const unconfirmed = () => `could not confirm a run ${variant.noun} write outcome`
const unjudged = () => `could not read the evidence for a run ${variant.noun}`

const rejecting = {
    verb: 'reject',
    noun: 'rejection',
    other: 'approved',
    stands: 'organization owner or admin can cancel it.'
} as const
const approving = {
    verb: 'approve',
    noun: 'approval',
    other: 'rejected',
    stands: 'your rejection stands'
} as const
/** The three writes: a veto, the approval that queues the run, and one short of the quorum. */
const variants = [
    { what: 'rejecting', required: 1, ...rejecting },
    { what: 'approving to the quorum', required: 1, ...approving },
    { what: 'approving short of the quorum', required: 2, ...approving }
]
let variant: (typeof variants)[number]
const guards = () => ({ approvals: { required: variant.required } })

const use = (chosen: typeof variant) => async () => {
    variant = chosen
    if (chosen.required === 1) return
    person('admin') // Admission needs two people who could approve.
    await publish({ action: { guards: guards() } })
}

const send = (user: string, runId: string, body: unknown = { comment: COMMENT }) =>
    answer(post(app, user, `/${runId}/${variant.verb}`, body))

const busy = () => Object.assign(new Error('busy'), { code: 'run.busy' })
// A driver error could quote bound values: none of it may reach a response or a log.
const lost = () => new TypeError(`lost ${COMMENT}`)

beforeEach(async () => {
    await setUp()
    logs = []
    app = build()
})

afterEach(tearDown)

describe('POST /api/v1/runs/{runId}/reject', () => {
    it('records the veto, releases the lock and answers a repeat with the same run', async () => {
        const runId = await waiting()
        expect(await answer(start())).toMatchObject({ code: 'run.lock_conflict' })
        const done = { http: 200, run: { id: runId, number: 1, status: 'rejected', version: 2 } }
        const long = `${'x'.repeat(1999)}.`
        expect(await reject(approver, runId.toUpperCase(), { comment: `  ${long}\n` })).toEqual(done)
        const [vote] = votes()
        expect(votes()).toHaveLength(1)
        expect(vote).toMatchObject({
            org_id: orgId,
            subject_type: 'run',
            subject_id: runId,
            kind: 'standard',
            decision: 'rejected',
            approver_id: approver,
            comment: long,
            source: 'web',
            step_up_at: null
        })
        const events = await store.listRunEvents(runId)
        expect(events).toHaveLength(2)
        expect(events[1]).toMatchObject({
            type: 'status_changed',
            fromStatus: 'awaiting_approval',
            toStatus: 'rejected',
            actor: `user:${approver}`,
            payload: { decision: 'rejected', approvalId: vote?.id }
        })
        expect(await reject(approver, runId)).toEqual(done)
        expect(votes()).toHaveLength(1)
        expect(await store.listRunEvents(runId)).toHaveLength(2)
        await waiting()
    })
})

describe.each(variants)('$what: access and input', (chosen) => {
    beforeEach(use(chosen))

    it('takes 2,000 characters that are each two UTF-16 units', async () => {
        const runId = await waiting()
        const comment = '😀'.repeat(2000)

        expect(await send(approver, runId, { comment })).toMatchObject({ http: 200 })
        expect(votes()).toMatchObject([{ comment }])
    })

    it('hides a credential pasted into a comment before storing it, and keeps to the store’s limit', async () => {
        const runId = await waiting()
        // The marker is longer than this token, so a comment that just fitted no longer does.
        const token = 'xoxb-0123456789'
        const text = 'x'.repeat(2000 - token.length - 1)

        expect(await send(approver, runId, { comment: `${text} ${token}` })).toMatchObject({ http: 200 })

        const stored = votes()[0]?.comment
        expect(stored).toBe(`${text} [REDACTED:slack-token]`.slice(0, 2000))
    })

    it('passes a refusal on with its status, code and extensions', async () => {
        const runId = await waiting()
        expect(await send(requester, runId)).toMatchObject({ http: 403, code: 'approval.self_approval' })
        exec("UPDATE run SET status = 'queued' WHERE id = ?", runId)
        expect(await send(approver, runId)).toMatchObject({
            http: 409,
            code: 'run.invalid_transition',
            run: { id: runId, status: 'queued' }
        })
        expect(votes()).toEqual([])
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
        const { verb, noun } = variant
        const bad = [
            'not json',
            // A rejection needs its comment; an approval may come without one.
            ...(verb === 'reject' ? [{}, ''] : [{ comment: null }]),
            { comment: '  \n ' },
            { comment: 'x'.repeat(2001) },
            { comment: 'a\u0000b' },
            { comment: '\ud800' },
            { comment: COMMENT, extra: true }
        ]
        for (const body of bad)
            expect(await send(approver, runId, body)).toMatchObject({
                http: 422,
                code: 'validation.failed',
                title: `Invalid ${noun}`
            })
        const title = `${noun === 'approval' ? 'Approval' : 'Rejection'} too large`
        expect(await send(approver, runId, 'x'.repeat(65 * 1024))).toMatchObject({ http: 413, title })
        expect((await post(app, undefined, `/${runId}/${verb}`, 'bad')).status).toBe(401)
        expect(
            await answer(post(app, approver, `/${runId}/${verb}`, {}, { origin: 'https://evil.test' }))
        ).toMatchObject({ http: 403, code: 'auth.forbidden' })
        // The refused ones and the one too large were counted: these bring the count to 30.
        await asIfSent(28 - bad.length, () => send(approver, runId, 'not json'))
        expect(await send(approver, runId, 'not json')).toMatchObject({ http: 422 })
        const limited = await post(app, approver, `/${runId}/${verb}`, { comment: COMMENT })
        expect([limited.status, limited.headers.get('retry-after')]).toEqual([429, '60'])
        expect(calls).toBe(0)
        // The same counter sees an accepted body, so none of the above reached the store.
        await send(requester, runId)
        expect(calls).toBeGreaterThan(0)
    })

    it('answers 404 alike for unknown, malformed and other organizations’ runs', async () => {
        const runId = await waiting()
        const outsider = person('owner', { org: ids.next() })
        const hidden = [await send(outsider, runId), await send(approver, ids.next())]
        hidden.push(await send(approver, 'nope'))
        exec('UPDATE project SET org_id = ? WHERE id = ?', people.get(outsider)?.active, projectId)
        hidden.push(await send(approver, runId), await send(outsider, runId))
        for (const response of hidden) {
            expect(response).toMatchObject({
                http: 404,
                code: 'not_found',
                detail: 'Choose a run in your organization.'
            })
            expect(response).not.toHaveProperty('run')
        }
        expect(votes()).toEqual([])
    })

    it.each([
        [1, 200, undefined],
        [3, 503, 'run.busy']
    ])('evaluates again after a publish during the reads (%i in a row)', async (publishes, http, code) => {
        const runId = await waiting()
        let reads = 0
        app = build({
            ...intercept((real) => real()),
            getRunAdmission: async (org, id) => {
                const action = { label: `Caption ${reads + 1}`, guards: guards() }
                if (++reads <= publishes) await publish({ action })
                return store.getRunAdmission(org, id)
            }
        })
        expect(await send(approver, runId)).toMatchObject({ http, ...(code && { code }) })
        expect(reads).toBe(Math.min(publishes + 1, 3))
        expect(votes()).toHaveLength(code ? 0 : 1)
    })
})

describe('POST /api/v1/runs/{runId}/reject, beside other decisions', () => {
    it('refuses a second decision from an approver, and retries past another’s vote', async () => {
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        const other = person('admin')
        const runId = await waiting()
        let writes = 0
        app = build({
            commitRunRejection: async (org, evidence) => {
                if (++writes === 1) await approve(other, runId)
                return store.commitRunRejection(org, evidence)
            }
        })
        expect(await reject(approver, runId)).toMatchObject({ http: 200, run: { version: 3 } })
        expect(writes).toBe(2)
        expect(votes().map(({ decision }) => decision)).toEqual(['approved', 'rejected'])
        expect(await reject(other, runId)).toMatchObject({
            http: 409,
            code: 'approval.duplicate',
            run: { id: runId, status: 'rejected', version: 3 }
        })
    })

    it('answers a duplicate without the run when the run cannot be read', async () => {
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        person('admin') // Admission needs two people who could approve.
        const runId = await waiting()
        await approve(approver, runId)
        const getRunDetail = vi.fn().mockImplementationOnce(store.getRunDetail).mockRejectedValue(lost())
        app = build({ getRunDetail })
        const response = await reject(approver, runId)
        expect(response).toMatchObject({
            http: 409,
            code: 'approval.duplicate',
            detail: expect.stringContaining('ask another eligible approver')
        })
        expect(response).not.toHaveProperty('run')
        expect(logs).toMatchObject([{ runId, errorName: 'TypeError' }])
        expect(told(response)).not.toContain(COMMENT)
    })

    it.each([
        ['created', 'Send your decision again in a moment.'],
        ['blocked', 'an organization owner or admin can cancel it.'],
        ['queued', 'If it has not been sent to your provider yet,'],
        // The action here is a checklist, whose result a person says.
        ['running', 'A person finishes this run'],
        ['succeeded', 'nothing more to do.'],
        ['rejected', 'start a new run.'],
        ['expired', 'start a new run.'],
        ['cancelled', 'start a new run.'],
        ['failed', 'start a new run.'],
        ['dispatch_failed', 'Check your CI or provider first.'],
        ['timed_out', 'before starting another.']
    ])('says what can be done about a %s run', async (status, step) => {
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        const other = person('admin')
        const runId = await waiting()
        await approve(approver, runId)
        exec('UPDATE run SET status = ? WHERE id = ?', status, runId)
        const run = { id: runId, status }
        const closed = (await reject(other, runId)) as { detail?: string }
        expect(closed).toMatchObject({ http: 409, code: 'run.invalid_transition', run })
        expect(closed.detail).toContain(step)
        // Their approval stands, and they get the same next step as anyone else.
        expect(await reject(approver, runId)).toMatchObject({
            http: 409,
            code: 'approval.duplicate',
            detail: `Your approval was recorded. ${closed.detail}`,
            run
        })
    })

    it('lets one of two simultaneous rejections win', async () => {
        const runId = await waiting()
        const other = person('admin')
        let arrived = () => {}
        const both = new Promise<void>((resolve) => {
            arrived = resolve
        })
        let writes = 0
        app = build({
            commitRunRejection: async (org, evidence) => {
                if (++writes === 2) arrived()
                await both
                return store.commitRunRejection(org, evidence)
            }
        })
        const answers = await Promise.all([reject(approver, runId), reject(other, runId)])
        expect(answers.map(({ http }) => http).sort()).toEqual([200, 409])
        expect(answers.find(({ http }) => http === 409)).toMatchObject({
            code: 'run.invalid_transition',
            detail: expect.stringContaining('start a new run'),
            run: { status: 'rejected' }
        })
        expect(votes()).toHaveLength(1)
    })
})

describe.each(variants)('$what: the write and its outcome', (chosen) => {
    beforeEach(use(chosen))

    type Write = (real: () => Promise<boolean>, attempt: number, runId: string) => Promise<boolean>
    const vote = (decision: string, by: string, runId: string) =>
        exec(
            `INSERT INTO approval (id, org_id, subject_type, subject_id, decision, approver_id, source, created_at)
             VALUES (?, ?, 'run', ?, ?, ?, 'web', ?)`,
            ids.next(),
            orgId,
            runId,
            decision,
            by,
            requestTime.toISOString()
        )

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
            'unknown after their other decision',
            409,
            'approval.duplicate',
            1,
            async (_real, _n, runId) => {
                vote(chosen.other, approver, runId)
                throw lost()
            }
        ],
        [
            'unknown after the run ended',
            409,
            'run.invalid_transition',
            1,
            async (_real, _n, runId) => {
                exec("UPDATE run SET status = 'expired' WHERE id = ?", runId)
                throw lost()
            }
        ]
    ])('answers a write that is %s with %i', async (_case, http, code, attempts, write) => {
        const runId = await waiting()
        let writes = 0
        app = build(intercept((real) => write(real, ++writes, runId)))
        const response = await send(approver, runId)
        expect(response).toMatchObject({ http, ...(code && { code }) })
        expect(writes).toBe(attempts)
        if (code === 'approval.duplicate')
            expect(response).toMatchObject({
                run: { id: runId },
                detail: expect.stringContaining(variant.stands)
            })
        expect(messages().includes(unconfirmed())).toBe(code === 'run.write_unconfirmed')
        if (code === 'run.busy')
            expect(response).toHaveProperty(
                'detail',
                expect.stringContaining('This request recorded nothing')
            )
        // Whatever is logged names the run. Only a write that just lost once to contention logs nothing.
        expect(logs.length > 0).toBe(_case !== 'busy once')
        for (const entry of logs) expect(entry).toMatchObject({ runId })
        for (const secret of [COMMENT, 'acme.test', sessions.get(approver)?.id, 'Ship'])
            expect(told(response)).not.toContain(secret)
    })

    // What runDecisionFailure in packages/db says, with the driver's code where there is one.
    const storeSays = (code: string) =>
        `Could not commit the run ${chosen.noun}${code}. Read the current run before retrying.`
    it.each([
        ['the SQLite code', undefined, 'SQLITE_CONSTRAINT_TRIGGER'],
        ['the SQLSTATE', storeSays(' (SQLSTATE 23505)'), 'SQLSTATE 23505'],
        ['no code, as from D1,', storeSays(''), undefined],
        ['no code of another shape', storeSays(` (${COMMENT})`), undefined]
    ])('logs %s of a failed commit', async (_what, message, code) => {
        const runId = await waiting()
        // The real writer fails here, and its driver error quotes the comment.
        exec(`CREATE TRIGGER refuse BEFORE INSERT ON approval BEGIN SELECT RAISE(ABORT, '${COMMENT}'); END`)
        const fail = async () => {
            throw new Error(message)
        }
        if (message) app = build(intercept(fail))
        expect(await send(approver, runId)).toMatchObject({ http: 503, code: 'run.write_unconfirmed' })
        expect(logs).toEqual([
            { runId, code, errorName: 'Error', message: failed() },
            { runId, message: unconfirmed() }
        ])
        expect(told()).not.toContain(COMMENT)
    })

    it.each([
        [true, 'run.decision_recorded'],
        [false, 'run.write_unconfirmed']
    ])('claims nothing it cannot read back (stored: %s)', async (stored, code) => {
        const runId = await waiting()
        let broken = false
        app = build({
            ...intercept(async (real) => {
                broken = true
                if (stored) return real()
                throw lost()
            }),
            getRunDetail: async (id) => {
                if (broken) throw lost()
                return store.getRunDetail(id)
            }
        })
        const response = await post(app, approver, `/${runId}/${variant.verb}`, { comment: COMMENT })
        expect(response.headers.get('retry-after')).toBe('1')
        expect(await answer(response)).toMatchObject({ http: 503, code })
        const unstored = [failed(), unread(), unconfirmed()]
        const expected = stored ? [`could not read a run after its ${variant.noun} was stored`] : unstored
        expect(logs).toMatchObject(expected.map((message) => ({ runId, message })))
        // The read that failed is named by its class.
        expect(logs.at(stored ? 0 : 1)).toHaveProperty('errorName', 'TypeError')
        expect(told()).not.toContain(COMMENT)
    })

    const revocations = [
        ['their role', 403, 'auth.forbidden', async (id: string) => grant(id, [])],
        [
            'their membership',
            403,
            'auth.no_organization',
            async (id: string) => ((people.get(id) as Person).roles = {})
        ],
        [
            'their session',
            409,
            'auth.session_changed',
            async (id: string) => sessions.set(id, { id: ids.next(), at: requestTime })
        ],
        ['the project', 404, 'not_found', async () => exec('UPDATE project SET org_id = ?', ids.next())],
        [
            'their choice of organization',
            409,
            'auth.session_changed',
            async (id: string) => {
                const self = people.get(id) as Person
                self.active = ids.next()
                self.roles[self.active] = 'member'
            }
        ],
        [
            'their sign-in time',
            409,
            'auth.session_changed',
            async (id: string) =>
                sessions.set(id, {
                    id: sessions.get(id)?.id as string,
                    at: new Date(requestTime.getTime() - 1)
                })
        ],
        ['their sign-in', 401, 'auth.unauthenticated', async (id: string) => people.delete(id)],
        [
            'the cookie to someone else',
            409,
            'auth.session_changed',
            // The same session id and age under another account: only the user tells them apart.
            async (id: string) => {
                const other = person('admin')
                sessions.set(other, sessions.get(id) as { id: string; at: Date })
                people.set(id, people.get(other) as Person)
            }
        ],
        [
            'a readable session',
            503,
            'run.snapshot_unavailable',
            // The fake auth looks the cookie's person up here, so getSession throws.
            async () => {
                people.get = () => {
                    throw lost()
                }
            }
        ]
    ] as const

    // After an unknown outcome, something a missing check would show is left behind.
    type Trace = (real: () => Promise<boolean>, by: string, runId: string) => unknown
    // With the number of votes each leaves stored.
    const outcomes: [string, number, Trace | undefined][] = [
        ['a known non-write', 0, undefined],
        [
            'the run ended unseen',
            0,
            (_real, _by, id) => exec("UPDATE run SET status = 'expired' WHERE id = ?", id)
        ],
        ['their other decision, unseen', 1, (_real, by, id) => vote(chosen.other, by, id)],
        ['this decision landing, unseen', 1, (real) => real()]
    ]
    describe.each(outcomes)('after %s', (_outcome, kept, trace) => {
        it.each(revocations)('reveals nothing to someone who lost %s', async (what, http, code, revoke) => {
            const runId = await waiting()
            const member = person('member')
            await grant(member, ['approver'])
            let writes = 0
            app = build(
                intercept(async (real) => {
                    writes++
                    await trace?.(real, member, runId)
                    await revoke(member)
                    if (trace) throw lost()
                    return false
                })
            )
            const response = await send(member, runId)
            expect(writes).toBe(1)
            expect(response).not.toHaveProperty('run')
            // A known non-write can be refused for the lost access; an unknown outcome stays unknown.
            expect(response).toMatchObject(
                trace ? { http: 503, code: 'run.write_unconfirmed' } : { http, code }
            )
            expect(votes()).toHaveLength(kept)
            // A deliberate refusal to read back looks like a crash to the caller, but not in the log.
            const crashed = what === 'a readable session'
            const unknown = [failed(), ...(crashed ? [unread()] : []), unconfirmed()]
            const known = crashed ? [unjudged()] : []
            expect(messages()).toEqual(trace ? unknown : known)
        })
    })

    it.each([
        'getRunDetail',
        'getProject',
        'databaseTime',
        'listApprovalCandidates',
        'getRunApprovalDecision',
        'getRunAdmission',
        'getRunDecisionRevision',
        'getRevision',
        'getReleaseSummary',
        'listRunStandardApprovers'
    ] as const)('answers 503 when %s fails, having written nothing', async (method) => {
        const runId = await waiting()
        app = build({
            [method]: async () => {
                throw lost()
            }
        })
        const response = await send(approver, runId)
        expect(response).toMatchObject({
            http: 503,
            code: 'run.snapshot_unavailable',
            detail: expect.stringContaining('This request recorded nothing')
        })
        expect(logs).toEqual([{ runId, errorName: 'TypeError', message: unjudged() }])
        expect(told(response)).not.toContain(COMMENT)
        expect(votes()).toEqual([])
    })
})
