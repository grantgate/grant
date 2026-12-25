// SPDX-License-Identifier: Apache-2.0
// What reading a run a person finishes shows of its checklist, and offers beside what the routes then take.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
        runWork: { store, clock, log }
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
const send = async (user: string, runId: string, verb: Verb, itemId = 'login') =>
    (
        await (verb === 'tick'
            ? post(app(), user, `/${runId}/checklist`, { itemId, checked: true })
            : post(app(), user, `/${runId}/finish`, { status: verb === 'fail' ? 'failed' : 'succeeded' }))
    ).status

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
            mine: { canTick: true, canFinish: true, canSucceed: false }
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
            mine: { canTick: false, canFinish: true, canSucceed: true }
        })
    })

    it('says nothing of a run that its provider finishes', async () => {
        const runId = await queuedFor('github')
        await deliver()

        expect(await checklistOf(runId)).toBeNull()
    })

    it('offers nothing when what may be done cannot be judged, and logs it', async () => {
        const runId = await running()
        const broken = {
            listApprovalCandidates: async () => {
                throw new TypeError('lost')
            }
        }

        expect(await checklistOf(runId, requester, broken)).toMatchObject({
            mine: { canTick: false, canFinish: false, canSucceed: false }
        })
        expect(logs).toEqual([
            { runId, errorName: 'TypeError', message: 'could not judge what a person may do on a run' }
        ])
    })
})

type Offer = Record<Verb, boolean>
type Case = [what: string, offered: Offer, arrange: () => Promise<{ runId: string; user: string }>]

const everything = { tick: true, succeed: true, fail: true }
const nothing = { tick: false, succeed: false, fail: false }
const cases: Case[] = [
    [
        'the requester',
        { tick: true, succeed: false, fail: true },
        async () => ({ runId: await running(), user: requester })
    ],
    [
        'the requester, with every required item ticked',
        everything,
        async () => {
            const runId = await running()
            await tickRequired(runId)
            return { runId, user: requester }
        }
    ],
    [
        'a member who may not run the action',
        nothing,
        async () => ({ runId: await running(), user: await member('viewer') })
    ],
    [
        'a project admin the checklist does not name',
        { tick: false, succeed: false, fail: true },
        async () => ({ runId: await running({ completedBy: 'requester' }), user: approver })
    ],
    [
        'someone else when only the requester may',
        nothing,
        async () => ({ runId: await running({ completedBy: 'requester' }), user: await member('deployer') })
    ],
    [
        'the requester in an archived project',
        { tick: true, succeed: true, fail: true },
        async () => {
            const runId = await running()
            await tickRequired(runId)
            exec('UPDATE project SET archived_at = ? WHERE id = ?', new Date().toISOString(), projectId)
            return { runId, user: requester }
        }
    ]
]

// What the page offers against what the route then does, each on a run of its own.
describe.each(['tick', 'succeed', 'fail'] as const)('a checklist offers to %s what POST takes', (verb) => {
    it.each(cases)('for %s', async (_what, offered, arrange) => {
        const { runId, user } = await arrange()

        expect(await checklistOf(runId, user)).toMatchObject({
            mine: { canTick: offered.tick, canSucceed: offered.succeed, canFinish: offered.fail }
        })
        expect((await send(user, runId, verb)) === 200).toBe(offered[verb])
    })
})
