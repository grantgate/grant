// SPDX-License-Identifier: Apache-2.0
// From the preflight's verdict to the claim, or to the end of a refused run, on SQLite and core's dispatch
// engine. The executor is a stand-in: nothing is sent anywhere.
import { type DispatchTarget, dispatchRun } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    answer,
    appFor,
    clock,
    exec,
    ids,
    orgId,
    post,
    publish,
    releaseId,
    requester,
    requestTime,
    rows,
    type Store,
    scope,
    setUp,
    start,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import { type DispatchPreflight, preflightRunDispatch } from './run-dispatch-preflight.ts'
import { endRefusedRun } from './run-dispatch-refusal.ts'

type Patch = { action?: object; environment?: object; rules?: object[] }
const republish = ({ action, environment, ...rest }: Patch = {}) =>
    publish({
        ...rest,
        action: { guards: {}, ...action },
        environment: { policies: {}, ...environment }
    })

async function started() {
    const run = await answer(start())
    expect(run).toMatchObject({ http: 201, run: { status: 'queued' } })
    return run.run?.id as string
}
async function queued(patch: Patch = {}) {
    await republish(patch)
    return started()
}

const preflight = (runId: string, override: Partial<Store> = {}) =>
    preflightRunDispatch({ store: { ...store, ...override } }, scope, runId)

/**
 * The verdict, with its claim's window an hour longer: a minute that ends between judging and claiming would
 * answer `rejudge` for a reason these tests are not about.
 */
async function judge(runId: string, override: Partial<Store> = {}) {
    const verdict = await preflight(runId, override)
    if (verdict.kind === 'send' && verdict.claim.timeWindow) verdict.claim.timeWindow.until += 3_600_000
    return verdict
}

async function judged<K extends DispatchPreflight['kind']>(
    kind: K,
    runId: string,
    override: Partial<Store> = {}
) {
    const verdict = await judge(runId, override)
    expect(verdict).toMatchObject({ kind })
    return verdict as Extract<DispatchPreflight, { kind: K }>
}

async function setRelease(set: Parameters<Store['updateRelease']>[1]['set']) {
    const update = { id: releaseId, expected: { rowVersion: 1 }, set, now: requestTime }
    expect(await store.updateRelease(scope, update, { events: [], jobs: [] })).toBeDefined()
}

const executor = (dispatch: DispatchTarget['dispatch'] = async () => ({ externalRef: { id: '9001' } })) => ({
    dispatch: vi.fn(dispatch)
})

const send = (runId: string, claim: object, target: DispatchTarget) =>
    dispatchRun(
        {
            runs: store,
            tokens: {
                issue: async () => ({ token: ids.next(), hash: ids.next() }),
                verify: async () => false
            },
            clock: { now: () => store.databaseTime() }
        },
        { runId, target, attempt: 1, ...claim }
    )

const end = (verdict: Parameters<typeof endRefusedRun>[1], override: Partial<Store> = {}) =>
    endRefusedRun({ store: { ...store, ...override } }, verdict)

const read = (runId: string) => store.getRunDetail(runId)
const events = async (runId: string) => (await store.listRunEvents(runId)).map((event) => event.type)
const cancel = (runId: string) =>
    answer(post(appFor({ runDecisions: { store, clock, ids } }), requester, `/${runId}/cancel`, {}))
/** One instant for the freeze and what is judged around it, so that a slow run cannot move one past the other. */
const base = Date.now()
const freeze = {
    id: 'now',
    reason: 'Release freeze',
    start: new Date(base - 60_000).toISOString(),
    end: new Date(base + 3_600_000).toISOString()
}

beforeEach(setUp)
afterEach(tearDown)

describe('a run judged fit to send', () => {
    it('is claimed on the release as it was judged, however often it was written before', async () => {
        const runId = await queued()
        await setRelease({ url: 'https://ci.acme.test/builds/7' })
        const { claim } = await judged('send', runId)

        expect(await send(runId, claim, executor())).toEqual({ kind: 'running' })
    })

    it('is not sent on a judgement made before the run was last written', async () => {
        const runId = await queued()
        const { claim } = await judged('send', runId)
        exec('UPDATE run SET version = version + 1')
        const target = executor()

        expect(await send(runId, claim, target)).toEqual({ kind: 'skipped', status: 'changed' })
        expect(target.dispatch).not.toHaveBeenCalled()
    })

    it('is claimed and sent once by two workers holding the same judgement', async () => {
        const runId = await queued()
        const { claim } = await judged('send', runId)
        const target = executor()

        const outcomes = await Promise.all([send(runId, claim, target), send(runId, claim, target)])

        expect(outcomes).toContainEqual({ kind: 'running' })
        expect(outcomes).toContainEqual(expect.objectContaining({ kind: 'skipped' }))
        expect(target.dispatch).toHaveBeenCalledOnce()
        expect(await judge(runId)).toEqual({ kind: 'gone', status: 'running' })
    })

    it('is not sent when it was cancelled after the judgement', async () => {
        const runId = await queued()
        const { claim } = await judged('send', runId)
        expect(await cancel(runId)).toMatchObject({ http: 200, run: { status: 'cancelled' } })
        const target = executor()

        expect(await send(runId, claim, target)).toEqual({ kind: 'skipped', status: 'cancelled' })
        expect(target.dispatch).not.toHaveBeenCalled()
    })

    /** Sends on a judgement that `change` has outdated, and says what the next judgement finds. */
    async function outdated(runId: string, claim: object, change: () => unknown) {
        await change()
        const before = await read(runId)
        const target = executor()

        expect(await send(runId, claim, target)).toEqual({ kind: 'rejudge' })
        expect(target.dispatch).not.toHaveBeenCalled()
        expect(await read(runId)).toEqual(before)
        expect(await events(runId)).not.toContain('dispatch_attempt')
        const next = await judge(runId)
        if (next.kind === 'send')
            expect(await send(runId, next.claim, executor())).toEqual({ kind: 'running' })
        return next
    }
    const gitHub = async () => {
        const id = ids.next()
        await store.createConnection({
            id,
            orgId,
            kind: 'github',
            name: 'Acme GitHub',
            config: {},
            connectorVersion: '0.0.0',
            createdBy: requester,
            now: requestTime,
            secrets: []
        })
        return {
            executor: { connection: id, kind: 'github.workflow_dispatch', config: { workflow: 'ship.yml' } }
        }
    }
    const rename = () => exec("UPDATE connection SET name = 'Renamed', row_version = row_version + 1")

    it.each<[string, () => Promise<unknown> | unknown, object]>([
        [
            'a publish that changes the action',
            () => republish({ action: { style: 'danger' } }),
            {
                kind: 'refused',
                code: 'dispatch_action_changed'
            }
        ],
        ['a publish that changes nothing of the run', () => republish(), { kind: 'send' }],
        [
            'the project being archived',
            () => exec('UPDATE project SET archived_at = created_at'),
            {
                kind: 'refused',
                code: 'dispatch_project_unavailable'
            }
        ],
        [
            'the release failing',
            () => setRelease({ status: 'failed' }),
            { kind: 'refused', code: 'dispatch_release_unavailable' }
        ]
    ])('is judged again after %s, having sent nothing', async (_case, change, verdict) => {
        const runId = await queued()
        const { claim } = await judged('send', runId)

        expect(await outdated(runId, claim, change)).toMatchObject(verdict)
    })

    it.each<[string, () => unknown, object]>([
        [
            'turned off',
            () => exec("UPDATE connection SET status = 'disabled'"),
            {
                kind: 'refused',
                code: 'dispatch_connection_disabled'
            }
        ],
        ['changed', rename, { kind: 'send', connection: { name: 'Renamed' } }]
    ])('is judged again after its connection was %s', async (_case, change, verdict) => {
        const runId = await queued({ action: await gitHub() })
        const { claim } = await judged('send', runId)

        expect(await outdated(runId, claim, change)).toMatchObject(verdict)
    })

    it('is judged again when an earlier run succeeded late after the judgement', async () => {
        const first = await queued({ action: { rerun: 'never_after_success' } })
        exec("UPDATE run SET status = 'timed_out' WHERE id = ?", first)
        const runId = await started()
        const { claim } = await judged('send', runId)
        const succeed = () => exec("UPDATE run SET status = 'succeeded' WHERE id = ?", first)

        expect(await outdated(runId, claim, succeed)).toMatchObject({
            kind: 'refused',
            code: 'dispatch_rerun_not_allowed'
        })
    })

    it('is not claimed once the calendar answer it was judged by has ended', async () => {
        const runId = await queued()
        await republish({ environment: { policies: { freezeDates: [freeze] } } })
        // Judged two minutes before `base`, so before the freeze: the answer held for that minute only.
        const earlier = async () => new Date(base - 120_000)
        const verdict = await preflight(runId, { databaseTime: earlier })
        if (verdict.kind !== 'send') throw new Error(verdict.kind)

        expect(await outdated(runId, verdict.claim, () => undefined)).toMatchObject({
            kind: 'refused',
            code: 'dispatch_frozen'
        })
    })
})

describe('a refused run', () => {
    const frozen = async (runId: string) => {
        await republish({ environment: { policies: { freezeDates: [freeze] } } })
        return judged('refused', runId)
    }

    it('ends as never sent, with why, and frees its lock for a new start', async () => {
        const runId = await queued()
        const verdict = await frozen(runId)
        // Whatever an earlier write left there goes.
        exec(
            "UPDATE run SET callback_token_hash = 'left', callback_token_expires_at = created_at, timeout_at = created_at, next_reconcile_at = created_at"
        )

        expect(await end(verdict)).toBe('ended')
        const run = await read(runId)
        expect(run).toMatchObject({
            status: 'dispatch_failed',
            version: 2,
            dispatchUncertain: false,
            callbackTokenHash: null,
            callbackTokenExpiresAt: null,
            startedAt: null,
            timeoutAt: null,
            nextReconcileAt: null,
            externalRef: null,
            result: { error: { code: 'dispatch_frozen', message: verdict.message, instant: verdict.instant } }
        })
        // The time the words name is kept apart too, for a card to say it in its own zone.
        expect(verdict.message).toContain(`frozen until ${verdict.instant}`)
        expect(run?.finishedAt).toBeInstanceOf(Date)
        expect((await store.listRunEvents(runId)).at(-1)).toMatchObject({
            type: 'status_changed',
            fromStatus: 'queued',
            toStatus: 'dispatch_failed',
            actor: 'system',
            payload: { error: { code: 'dispatch_frozen', message: verdict.message } }
        })
        await republish()
        expect(await started()).not.toBe(runId)
    })

    it.each(['created_at', 'updated_at'])(
        'finishes no earlier than its %s, written by a clock ahead of the database’s',
        async (column) => {
            const runId = await queued()
            const verdict = await frozen(runId)
            const ahead = new Date(base + 3_600_000)
            exec(`UPDATE run SET ${column} = ?`, ahead.toISOString())

            expect(await end(verdict)).toBe('ended')
            expect(await read(runId)).toMatchObject({ finishedAt: ahead, updatedAt: ahead })
            expect((await store.listRunEvents(runId)).at(-1)?.createdAt).toEqual(ahead)
        }
    )

    it('frees its lock when its snapshot is too old to read', async () => {
        const runId = await queued()
        exec('UPDATE run SET config_revision_id = NULL')

        expect(await end(await judged('refused', runId))).toBe('ended')
        expect(await started()).not.toBe(runId)
    })

    it('says nothing of its target under after_failure, so an earlier success still counts', async () => {
        const first = await queued()
        exec("UPDATE run SET status = 'timed_out' WHERE id = ?", first)
        const second = await started()
        exec("UPDATE run SET status = 'succeeded' WHERE id = ?", first)

        expect(await end(await judged('refused', second))).toBe('ended')
        expect(await answer(start())).toMatchObject({ http: 409, code: 'run.rerun_not_allowed' })
    })

    it('keeps no credential of a send the provider had held back', async () => {
        const runId = await queued()
        const limited = executor(async () => {
            throw Object.assign(new Error('limited'), {
                code: 'rate_limited',
                options: { retryable: true, sentToProvider: 'yes', providerStatus: 429, retryAfterMs: 60_000 }
            })
        })
        expect(await send(runId, (await judged('send', runId)).claim, limited)).toMatchObject({
            kind: 'retry'
        })

        expect(await end(await frozen(runId))).toBe('ended')
        expect(await read(runId)).toMatchObject({ status: 'dispatch_failed', callbackTokenHash: null })
        await republish()
        expect(await started()).not.toBe(runId)
    })

    it('is ended once by two workers that refused it', async () => {
        const runId = await queued()
        const verdict = await frozen(runId)

        const outcomes = await Promise.all([end(verdict), end(verdict)])

        expect(outcomes.sort()).toEqual(['ended', 'moved'])
        expect((await events(runId)).filter((type) => type === 'status_changed')).toHaveLength(2)
        expect(await judge(runId)).toEqual({ kind: 'gone', status: 'dispatch_failed' })
    })

    it.each<[string, (runId: string) => unknown, string]>([
        ['cancelled', cancel, 'cancelled'],
        ['claimed', async (runId) => send(runId, {}, executor()), 'running'],
        [
            'moved on by a write that kept its version',
            () => exec("UPDATE run SET status = 'running'"),
            'running'
        ],
        [
            'claimed by a send whose outcome is unknown',
            async (runId) =>
                send(
                    runId,
                    {},
                    executor(async () => {
                        throw new Error('timeout')
                    })
                ),
            'queued'
        ]
    ])('is left alone when it was %s after the judgement', async (_case, change, status) => {
        const runId = await queued()
        const verdict = await frozen(runId)
        await change(runId)

        expect(await end(verdict)).toBe('moved')
        expect(await read(runId)).toMatchObject({ status })
        expect(rows('SELECT result FROM run')).toEqual([{ result: null }])
    })

    it('is left alone when the database cannot take the write', async () => {
        const runId = await queued()
        const verdict = await frozen(runId)
        const log = { error: vi.fn() }
        const transition = async () => {
            throw new Error('driver text with token=abc123')
        }

        expect(await endRefusedRun({ store: { ...store, transition }, log }, verdict)).toBe('retry')
        expect(await read(runId)).toMatchObject({ status: 'queued', version: 1 })
        expect(String(log.error.mock.calls[0])).toContain(runId)
        expect(String(log.error.mock.calls[0])).not.toContain('abc123')
    })
})
