// SPDX-License-Identifier: Apache-2.0
// What each write says, of what it was asked and what it answered, on a stand-in for the store.
import type { Change } from '@grantgate/core'
import { describe, expect, it } from 'vitest'
import { telling } from './telling.ts'

const scope = { orgId: 'o1' }
const run: Change = { kind: 'run', runId: 'r1' }
const release: Change = { kind: 'release', orgId: 'o1', releaseId: 'l1' }
const config: Change = { kind: 'config', revisionId: 'v1' }
const draft: Change = { kind: 'draft', revisionId: 'v1' }
const access: Change = { kind: 'access', orgId: 'o1', userId: 'u1' }
const vote = [scope, { runId: 'r1' }]
const moves = { id: 'r1', from: ['queued'], to: 'running' }

/** A method, what it is asked, an answer that wrote, one that did not, and what writing tells. */
const writes: [string, unknown[], unknown, unknown, Change][] = [
    ['createRun', [{ id: 'r1' }], { created: true }, { created: false, reason: 'locked' }, run],
    ['transition', [moves], true, false, run],
    ['appendRunEvent', ['r1', {}], true, false, run],
    ['commitRunApproval', vote, true, false, run],
    ['completeRunApproval', vote, 'recorded', 'stale', run],
    ['commitRunRejection', vote, true, false, run],
    ['commitRunCancellation', vote, true, false, run],
    ['commitChecklistTick', vote, 'recorded', 'unchanged', run],
    ['commitRunFinish', vote, true, false, run],
    ['expireRunApproval', [scope, 'r1'], true, false, run],
    ['expireRunApprovalForReplay', [scope, { runId: 'r1' }], true, false, run],
    ['commitCallbackResult', [{ runId: 'r1' }], true, false, run],
    ['commitCallbackStart', [{ runId: 'r1' }], true, false, run],
    ['appendCallbackEvent', [{ runId: 'r1' }], 'added', 'late', run],
    ['recordCallbackMismatch', [{ runId: 'r1' }], true, false, run],
    ['createRelease', [{ id: 'l1', orgId: 'o1' }], { created: true }, { created: false }, release],
    ['updateRelease', [scope, { id: 'l1' }], { id: 'l1' }, undefined, release],
    ['addExternalResult', [scope, 'l1'], true, false, release],
    ['publish', [{ id: 'v1' }], { published: true }, { published: false, reason: 'stale' }, config],
    ['openDraft', [{ id: 'v1' }], { created: true }, { created: false, reason: 'open' }, draft],
    ['saveDraft', [{ id: 'v1' }], { id: 'v1' }, undefined, draft],
    ['discardDraft', ['v1'], true, false, draft],
    ['requestApproval', ['v1'], true, false, draft],
    ['rejectApproval', ['v1'], true, false, draft],
    ['setProjectRoles', [scope, { userId: 'u1' }], { changed: true }, { changed: false }, access]
]

/** The stand-in wrapped, with one method that answers as said, and what it was told. */
function over(method: string, write: (...args: unknown[]) => Promise<unknown>, tell?: () => void) {
    const heard: Change[] = []
    const store = telling({ [method]: write } as never, {
        tell: (change) => {
            tell?.()
            heard.push(change)
        }
    }) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>

    return { heard, call: (...args: unknown[]) => (store[method] as typeof write)(...args) }
}

describe('a write that pages follow', () => {
    it.each(writes)('%s tells what it wrote, and nothing where it wrote nothing', async (...row) => {
        const [method, args, wrote, nothing, change] = row
        for (const [answer, told] of [
            [wrote, [change]],
            [nothing, []]
        ]) {
            const { heard, call } = over(method, async () => answer)

            expect(await call(...args)).toBe(answer)
            expect(heard).toEqual(told)
        }
    })

    it.each(writes)('%s tells too where it threw, as it may have committed', async (...row) => {
        const [method, args, , , change] = row
        const lost = new Error('the connection dropped')
        const { heard, call } = over(method, async () => {
            throw lost
        })

        await expect(call(...args)).rejects.toBe(lost)
        expect(heard).toEqual([change])
    })

    it('tells the runs that a sweep expired, and nothing where it expired none or threw', async () => {
        const swept = over('expireDueApprovals', async () => ['r1', 'r2'])
        await swept.call(null, 10)
        expect(swept.heard).toEqual([run, { kind: 'run', runId: 'r2' }])

        const none = over('expireDueApprovals', async () => [])
        await none.call(null, 10)
        expect(none.heard).toEqual([])
    })

    it('says once to read again while a sweep goes on failing, and again for the next time', async () => {
        let busy = true
        const sweep = over('expireDueApprovals', async () => {
            if (busy) throw new Error('busy')
            return []
        })
        const failed = () => expect(sweep.call(null, 10)).rejects.toThrow('busy')

        await failed()
        await failed()
        expect(sweep.heard).toEqual([{ kind: 'reset' }])

        busy = false
        await sweep.call(null, 10)
        busy = true
        await failed()
        expect(sweep.heard).toEqual([{ kind: 'reset' }, { kind: 'reset' }])
    })

    it.each([
        ['createRun', [{ id: 'r1' }], { created: false, reason: 'locked' }, []],
        ['createRun', [{ id: 'r1' }], { created: true }, [run]],
        ['publish', [{ id: 'v1' }], { published: true }, [config]],
        ['updateRelease', [scope, { id: 'l1' }], { id: 'l1' }, [release]]
    ])('%s tells each run it ended on its way (%j, %j)', async (method, args, answer, own) => {
        const { heard, call } = over(method, async () => ({ ...answer, expired: ['r2', 'r3'] }))

        await call(...args)

        expect(heard).toEqual([...own, { kind: 'run', runId: 'r2' }, { kind: 'run', runId: 'r3' }])
    })

    it.each([
        ['looked at only', ['running'], 'running', undefined, 0],
        ['looked at with nothing new', ['queued'], 'queued', [], 0],
        ['noted on as it stays', ['running'], 'running', [{ type: 'error' }], 1],
        ['moved from one of two statuses', ['queued', 'running'], 'running', undefined, 1],
        ['whose page shows something new all the same', ['running'], 'running', [], 1, true]
    ])('tells of a transition of a run %s: %s', async (_, from, to, events, times, shown?: boolean) => {
        const { heard, call } = over('transition', async () => true)

        await call({ id: 'r1', from, to, events, shown })

        expect(heard).toHaveLength(times)
    })

    it('answers as it did when telling fails', async () => {
        const { call } = over(
            'commitRunFinish',
            async () => true,
            () => {
                throw new Error('nobody listening')
            }
        )

        await expect(call(...vote)).resolves.toBe(true)
    })

    it('answers only when the write has', async () => {
        let commit: (value: boolean) => void = () => {}
        const { heard, call } = over(
            'discardDraft',
            () =>
                new Promise<boolean>((resolve) => {
                    commit = resolve
                })
        )
        const answered = call('v1')
        expect(heard).toEqual([])

        commit(true)
        await answered
        expect(heard).toEqual([draft])
    })
})

describe('what no page follows', () => {
    it.each([
        'enqueue',
        'claimJobs',
        'completeJob',
        'failJob',
        'deferJob',
        'amendJob',
        'pruneJobs',
        'leaseCardMessage',
        'markCardSend',
        'recordCardMessage',
        'releaseCardMessage',
        'redrawIfRestored',
        'markRunCard',
        'runCardsSince',
        'recordConnectionStatus',
        'touchApiToken',
        'recordAuditEvent',
        'getRun',
        'listRuns'
    ])('%s is the store’s own, and tells nothing', async (method) => {
        const write = async () => true
        const store = telling({ [method]: write } as never, {
            tell: () => expect.unreachable('it told')
        }) as unknown as Record<string, unknown>

        expect(store[method]).toBe(write)
    })
})
