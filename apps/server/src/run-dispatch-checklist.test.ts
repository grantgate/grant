// SPDX-License-Identifier: Apache-2.0
// The run.dispatch job with a `manual.checklist` action: nothing is sent, the run starts running.

import { LOCK_SECONDS, type Transition } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { answer, exec, rows, setUp, start, store, tearDown } from './run-decision.fixtures.ts'
import {
    deliver,
    eventsOf,
    issued,
    job,
    later,
    queuedRun,
    redeliver,
    run,
    sends,
    startProviders
} from './run-dispatch-job.fixtures.ts'

beforeEach(async () => {
    await setUp()
    await startProviders()
})
afterEach(tearDown)

const items = [
    { id: 'login', text: 'Log in with a test account' },
    { id: 'note', text: 'Write down the build number', required: false }
]
const checklist = (config: object = { items }, timeout = '45m') =>
    queuedRun({
        executor: { kind: 'manual.checklist', config },
        lock: { scope: 'release' },
        result: { mode: 'manual', timeout }
    })
/** The changes of status that the job made. */
const started = async (runId: string) =>
    (await store.listRunEvents(runId)).filter((event) => event.toStatus === 'running')

describe('a queued checklist run', () => {
    it('starts running, with its time limit and nothing sent, claimed or given a token', async () => {
        const runId = await checklist()

        await deliver()

        const running = await run(runId)
        expect(running).toMatchObject({
            status: 'running',
            executorState: { items: {} },
            dispatchUncertain: false,
            callbackTokenHash: null,
            externalRef: null
        })
        const { startedAt, timeoutAt, nextReconcileAt } = running
        expect((timeoutAt?.getTime() ?? 0) - (startedAt?.getTime() ?? 0)).toBe(45 * 60_000)
        expect(nextReconcileAt).toEqual(timeoutAt)
        expect(await started(runId)).toMatchObject([{ fromStatus: 'queued', actor: 'system' }])
        expect((await eventsOf(runId)).map(([type]) => type)).not.toContain('dispatch_attempt')
        expect([issued, sends('github'), sends('http')]).toEqual([[], 0, 0])
        expect(await job()).toMatchObject({ status: 'succeeded' })
    })

    it('renders its words once, as it starts, and keeps them on the run', async () => {
        const runId = await checklist({
            instructions: 'Release **{{ release.tag }}** as [this run]({{ run.url }})',
            // Every other setting is read as written.
            items: [{ id: '{{ release.tag }}', text: 'Smoke test {{ release.tag }}' }]
        })

        await deliver()

        expect((await run(runId)).executorState).toEqual({
            items: {},
            renderedText: {
                instructions: expect.stringMatching(
                    /^Release \*\*v1\.2\.0\*\* as \[this run\]\(https?:\/\/[^ ]+\/runs\/1\?org=[^ )]+\)$/
                ),
                items: { '{{ release.tag }}': 'Smoke test v1.2.0' }
            }
        })
    })

    it.each([
        [
            'reads a value the run does not have',
            '{{ release.fields.ticket }}',
            'reads a value this run does not have'
        ],
        ['comes to nothing', '{{ release.url | default("") }}', 'renders to nothing']
    ])('ends one whose item %s, without starting it', async (_case, text, why) => {
        const runId = await checklist({ items: [{ id: 'a', text }] })

        await deliver()

        const ended = await run(runId)
        expect(ended).toMatchObject({ status: 'dispatch_failed', startedAt: null, executorState: null })
        expect(ended.result?.error).toMatchObject({
            code: 'dispatch_template_failed',
            message: expect.stringContaining(why)
        })
        expect(ended.result?.error?.message).toContain('`executor.config.items[0].text`')
        expect(ended.result?.error?.message).toContain('so this run was not started')
    })

    it('is started once, however often its job is delivered', async () => {
        const runId = await checklist()

        await deliver()
        const { version } = await run(runId)
        redeliver()
        await deliver()

        expect(await run(runId)).toMatchObject({ status: 'running', version })
        expect(await started(runId)).toHaveLength(1)
        expect(await job()).toMatchObject({ status: 'succeeded' })
    })

    it('holds its lock while it runs', async () => {
        await checklist()
        await deliver()

        expect(await answer(start())).toMatchObject({ code: 'run.lock_conflict' })
    })

    it('is done when the answer to the write that started it was lost', async () => {
        const runId = await checklist()
        const transition = async (change: Transition) => {
            await store.transition(change)
            throw new Error('the answer was lost')
        }

        await deliver({ store: { ...store, transition } })

        expect(await run(runId)).toMatchObject({ status: 'running' })
        later(LOCK_SECONDS * 1000 * 10)
        await deliver()
        expect(await started(runId)).toHaveLength(1)
        expect(await job()).toMatchObject({ status: 'succeeded' })
    })

    it('is left alone once it was cancelled', async () => {
        const runId = await checklist()
        await store.transition({ id: runId, from: ['queued'], to: 'cancelled', now: new Date() })

        await deliver()

        expect(await run(runId)).toMatchObject({ status: 'cancelled', executorState: null })
    })

    it('is not started when what was judged changes before the write', async () => {
        const runId = await checklist()
        const changes: Transition[] = []
        const transition = async (change: Transition) => {
            changes.push(change)
            // The release is announced again between the preflight and the write.
            if (change.to === 'running')
                exec('UPDATE release SET revision = revision + 1, row_version = row_version + 1')
            return store.transition(change)
        }

        await deliver({ store: { ...store, transition } })

        expect(changes[0]).toMatchObject({ to: 'running', expectedVersion: 1 })
        expect(changes[0]?.timeWindow).toBeDefined()
        expect(await run(runId)).toMatchObject({
            status: 'dispatch_failed',
            startedAt: null,
            result: { error: { code: 'dispatch_release_changed' } }
        })
    })

    it('is judged again when it was written while being started', async () => {
        const runId = await checklist()
        let writes = 0
        const transition = async (change: Transition) => {
            if (!writes++)
                await store.transition({ id: runId, from: ['queued'], to: 'queued', now: new Date() })
            return store.transition(change)
        }

        await deliver({ store: { ...store, transition } })

        expect(await run(runId)).toMatchObject({ status: 'running' })
        expect(writes).toBe(2)
    })

    it.each<[string, object, string]>([
        ['an item says nothing', { items: [{ id: 'a' }] }, 'config.items[0].text'],
        ['a setting is misspelt', { items, completedby: 'requester' }, 'config.completedby'],
        ['it names no such role', { completedBy: ['owner'] }, 'config.completedBy']
    ])('ends one that cannot be worked through, as %s, saying what to fix', async (_case, config, names) => {
        const runId = await checklist(config)

        await deliver()

        const ended = await run(runId)
        expect(ended).toMatchObject({ status: 'dispatch_failed', startedAt: null })
        expect(ended.result?.error).toMatchObject({
            code: 'dispatch_checklist_invalid',
            message: expect.stringContaining(names)
        })
        expect(ended.result?.error?.message).toContain('Ask a project builder to fix it and publish')
        expect(rows(`SELECT status FROM run WHERE id = '${runId}'`)).toEqual([{ status: 'dispatch_failed' }])
        expect((await answer(start())).http).toBe(201)
    })
})
