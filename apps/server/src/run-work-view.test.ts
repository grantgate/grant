// SPDX-License-Identifier: Apache-2.0
// What reading a run a person finishes shows of its checklist, and offers beside what the routes then take.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    appFor,
    approver,
    BASE,
    clock,
    exec,
    grant,
    ids,
    person,
    post,
    projectId,
    publish,
    requester,
    setUp,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import { deliver, log, queuedFor, queuedRun, run, startProviders } from './run-dispatch-job.fixtures.ts'
import type { RunReadOptions } from './run-read-routes.ts'

let logs: object[]

beforeEach(async () => {
    await setUp()
    await startProviders()
    logs = []
})
afterEach(tearDown)

const items = [
    { id: 'login', text: 'Log in as {{ release.tag }}' },
    { id: 'pay', text: 'Make a test payment' },
    { id: 'note', text: 'Write down the build number', required: false }
]
const action = (config: object = {}) => ({
    executor: {
        kind: 'manual.checklist',
        config: { instructions: 'Check {{ release.tag }} by hand', items, ...config }
    },
    lock: { scope: 'release' },
    result: { mode: 'manual', timeout: '45m' }
})

const INCOMPLETE = {
    code: 'run.checklist_incomplete',
    title: 'Required items are not ticked',
    words: expect.objectContaining({ id: 'run.checklist_incomplete' })
}
const NOT_YOURS = {
    code: 'auth.forbidden',
    title: 'You cannot work on this run',
    words: expect.objectContaining({ id: expect.stringMatching(/^auth\.forbidden\.work_/) })
}
const UNPUBLISHED = {
    code: 'auth.forbidden',
    title: 'Its action is no longer published',
    reason: 'ACTION_UNPUBLISHED',
    words: expect.objectContaining({ id: 'auth.forbidden.work_unpublished' })
}

/** A checklist run that the dispatch job has started. */
async function running(config: object = {}) {
    const runId = await queuedRun(action(config))
    await deliver()
    expect(await run(runId)).toMatchObject({ status: 'running' })
    return runId
}

function app(reads: Partial<RunReadOptions['store']> = {}) {
    const errors = { error: (fields: object, message: string) => logs.push({ ...fields, message }) }
    return appFor({
        runReads: { store: { ...store, ...reads }, clock, ids, log: errors },
        runWork: { store: { ...store, ...reads }, clock, log }
    })
}

/** The checklist block of the run, as `user` reads it. */
async function checklistOf(runId: string, user = requester, reads?: Partial<RunReadOptions['store']>) {
    const response = await app(reads).request(`${BASE}/api/v1/runs/${runId}`, {
        headers: { cookie: `__Host-grant_session=${user}` }
    })
    expect(response.status).toBe(200)
    return ((await response.json()) as { run: { checklist: unknown } }).run.checklist
}

type Verb = 'tick' | 'succeed' | 'fail'
const sent = (user: string, runId: string, verb: Verb, itemId = 'login') =>
    verb === 'tick'
        ? post(app(), user, `/${runId}/checklist`, { itemId, checked: true })
        : post(app(), user, `/${runId}/finish`, { status: verb === 'fail' ? 'failed' : 'succeeded' })
const send = async (...what: Parameters<typeof sent>) => (await sent(...what)).status

const tickRequired = async (runId: string) => {
    for (const itemId of ['login', 'pay']) expect(await send(requester, runId, 'tick', itemId)).toBe(200)
}

async function member(...roles: Parameters<typeof grant>[1]) {
    const user = person('member')
    await grant(user, roles)
    return user
}

describe('the checklist of a run', () => {
    it('shows the words the run started with, who ticked what, and what may be done', async () => {
        const runId = await running()
        await send(approver, runId, 'tick')

        expect(await checklistOf(runId)).toEqual({
            instructions: 'Check v1.2.0 by hand',
            items: [
                {
                    id: 'login',
                    text: 'Log in as v1.2.0',
                    required: true,
                    ticked: { by: { id: approver, name: 'A' }, at: expect.any(String) }
                },
                { id: 'pay', text: 'Make a test payment', required: true, ticked: null },
                { id: 'note', text: 'Write down the build number', required: false, ticked: null }
            ],
            completedBy: 'runners',
            requireAllRequired: true,
            mine: { canTick: true, canFinish: true, canSucceed: false, blocked: INCOMPLETE }
        })
    })

    it('has no items before the run starts, and offers nothing once it has ended', async () => {
        const runId = await queuedRun(action())

        expect(await checklistOf(runId)).toMatchObject({ instructions: '', items: [], mine: null })

        await deliver()
        await tickRequired(runId)
        expect(await send(requester, runId, 'succeed')).toBe(200)

        expect(await checklistOf(runId)).toMatchObject({
            items: [{ ticked: { by: { id: requester } } }, {}, {}],
            mine: null
        })
    })

    it('redacts the words again as it reads them', async () => {
        const runId = await running()
        const pasted = 'Use xoxb-0123456789'
        exec(
            'UPDATE run SET executor_state = ? WHERE id = ?',
            JSON.stringify({ items: {}, renderedText: { instructions: pasted, items: { login: pasted } } }),
            runId
        )

        expect(await checklistOf(runId)).toMatchObject({
            instructions: 'Use [REDACTED:slack-token]',
            items: [{ text: 'Use [REDACTED:slack-token]' }, { text: '' }, { text: '' }]
        })
    })

    it('offers to finish a run by hand that has no checklist', async () => {
        const runId = await queuedFor('github', { result: { mode: 'manual' } })
        await deliver()

        expect(await checklistOf(runId)).toEqual({
            instructions: '',
            items: [],
            completedBy: 'runners',
            requireAllRequired: false,
            mine: { canTick: false, canFinish: true, canSucceed: true, blocked: null }
        })
    })

    it('says nothing of a run that its provider finishes', async () => {
        const runId = await queuedFor('github')
        await deliver()

        expect(await checklistOf(runId)).toBeNull()
    })

    it('offers nothing when what may be done cannot be judged, says so, and logs it', async () => {
        const runId = await running()
        const broken = {
            listApprovalCandidates: async () => {
                throw new TypeError('lost')
            }
        }

        expect(await checklistOf(runId, requester, broken)).toMatchObject({
            mine: {
                canTick: false,
                canFinish: false,
                canSucceed: false,
                blocked: {
                    code: 'run.snapshot_unavailable',
                    title: 'Grant could not check what you may do with this run'
                }
            }
        })
        expect(logs).toEqual([
            { runId, errorName: 'TypeError', message: 'could not judge what a person may do on a run' }
        ])
    })

    it('judges the three on one set of reads, so that a run that moves between them shows one of it', async () => {
        const runId = await running()
        const listApprovalCandidates = vi.fn(store.listApprovalCandidates.bind(store))
        const getRunAdmission = vi.fn(store.getRunAdmission.bind(store))
        let looks = 0
        // Every look after the first finds the run ended.
        const getRunDetail: RunReadOptions['store']['getRunDetail'] = async (id) => {
            const found = await store.getRunDetail(id)
            return found && (looks++ ? { ...found, status: 'succeeded' } : found)
        }
        const reads = { getRunDetail, listApprovalCandidates, getRunAdmission }

        expect(await checklistOf(runId, requester, reads)).toMatchObject({
            mine: { canTick: true, canFinish: true, canSucceed: false, blocked: INCOMPLETE }
        })
        expect(looks).toBe(1)
        expect(listApprovalCandidates).toHaveBeenCalledTimes(1)
        expect(getRunAdmission).toHaveBeenCalledTimes(1)
    })

    it('judges all three again where a publish came between the reads', async () => {
        const runId = await running()
        let looks = 0
        const getRunDetail: RunReadOptions['store']['getRunDetail'] = (id) => {
            looks++
            return store.getRunDetail(id)
        }
        const getRevision: RunReadOptions['store']['getRevision'] = async (id, scope) => {
            const found = await store.getRevision(id, scope)
            return found && (looks === 1 ? { ...found, status: 'superseded' } : found)
        }

        expect(await checklistOf(runId, requester, { getRunDetail, getRevision })).toMatchObject({
            mine: { canTick: true, canFinish: true, canSucceed: false, blocked: INCOMPLETE }
        })
        expect(looks).toBe(2)
    })

    it('tells a session past its end that, and not what a success is missing', async () => {
        const runId = await running()
        const reads = { databaseTime: async () => new Date(Date.now() + 90 * 86_400_000) }

        expect(await checklistOf(runId, requester, reads)).toMatchObject({
            mine: {
                canTick: false,
                canFinish: false,
                canSucceed: false,
                blocked: { code: 'auth.session_changed' }
            }
        })
        const finish = post(app(reads), requester, `/${runId}/finish`, { status: 'succeeded' })
        expect(await (await finish).json()).toMatchObject({ code: 'auth.session_changed' })
    })

    it('says the run kept changing where every look at it found a publish in between', async () => {
        const runId = await running()
        const getRevision: RunReadOptions['store']['getRevision'] = async (id, scope) => {
            const found = await store.getRevision(id, scope)
            return found && { ...found, status: 'superseded' }
        }

        expect(await checklistOf(runId, requester, { getRevision })).toMatchObject({
            mine: {
                canTick: false,
                canFinish: false,
                canSucceed: false,
                blocked: { code: 'run.busy', title: 'The run kept changing while it was read' }
            }
        })
    })
})

type Offer = Record<Verb, boolean>
type Case = [
    what: string,
    offered: Offer,
    blocked: typeof NOT_YOURS | null,
    arrange: () => Promise<{ runId: string; user: string }>
]

const everything = { tick: true, succeed: true, fail: true }
const nothing = { tick: false, succeed: false, fail: false }
const cases: Case[] = [
    [
        'the requester',
        { tick: true, succeed: false, fail: true },
        INCOMPLETE,
        async () => ({ runId: await running(), user: requester })
    ],
    [
        'the requester, with every required item ticked',
        everything,
        null,
        async () => {
            const runId = await running()
            await tickRequired(runId)
            return { runId, user: requester }
        }
    ],
    [
        'a member who may not run the action',
        nothing,
        NOT_YOURS,
        async () => ({ runId: await running(), user: await member('viewer') })
    ],
    [
        'a project admin the checklist does not name',
        { tick: false, succeed: false, fail: true },
        NOT_YOURS,
        async () => ({ runId: await running({ completedBy: 'requester' }), user: approver })
    ],
    [
        'someone else when only the requester may',
        nothing,
        NOT_YOURS,
        async () => ({ runId: await running({ completedBy: 'requester' }), user: await member('deployer') })
    ],
    [
        'the requester in an archived project',
        { tick: true, succeed: true, fail: true },
        null,
        async () => {
            const runId = await running()
            await tickRequired(runId)
            exec('UPDATE project SET archived_at = ? WHERE id = ?', new Date().toISOString(), projectId)
            return { runId, user: requester }
        }
    ],
    [
        'someone who ran an action that is no longer published',
        nothing,
        UNPUBLISHED,
        async () => {
            const runId = await running()
            await publish({ action: { id: 'renamed' } })
            return { runId, user: await member('deployer') }
        }
    ],
    [
        // An owner too, who may always end it as failed.
        'the requester, who alone may, of an action that is no longer published',
        { tick: false, succeed: false, fail: true },
        UNPUBLISHED,
        async () => {
            const runId = await running({ completedBy: 'requester' })
            await publish({ action: { id: 'renamed' } })
            return { runId, user: requester }
        }
    ],
    [
        'someone else when only the requester may, of an action that is no longer published',
        nothing,
        NOT_YOURS,
        async () => {
            const runId = await running({ completedBy: 'requester' })
            await publish({ action: { id: 'renamed' } })
            return { runId, user: await member('deployer') }
        }
    ],
    [
        'a member who could not run the action that is no longer published',
        nothing,
        NOT_YOURS,
        async () => {
            const runId = await running()
            await publish({ action: { id: 'renamed' } })
            return { runId, user: await member('viewer') }
        }
    ],
    [
        'a project admin, where the action is no longer published',
        { tick: false, succeed: false, fail: true },
        UNPUBLISHED,
        async () => {
            const runId = await running()
            await publish({ action: { id: 'renamed' } })
            return { runId, user: approver }
        }
    ]
]

// What the page offers against what the route then does, each on a run of its own.
describe.each(['tick', 'succeed', 'fail'] as const)('a checklist offers to %s what POST takes', (verb) => {
    it.each(cases)('for %s', async (_what, offered, blocked, arrange) => {
        const { runId, user } = await arrange()

        // Exactly: a `reason` is absent wherever it is not said.
        expect(((await checklistOf(runId, user)) as { mine: unknown }).mine).toEqual({
            canTick: offered.tick,
            canSucceed: offered.succeed,
            canFinish: offered.fail,
            blocked
        })
        const response = await sent(user, runId, verb)
        expect(response.status === 200).toBe(offered[verb])
        // Whatever is refused here is refused for the one reason said.
        if (!offered[verb]) expect(await response.json()).toMatchObject(blocked ?? {})
    })
})
