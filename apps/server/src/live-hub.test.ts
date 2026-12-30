// SPDX-License-Identifier: Apache-2.0

import type { Change, ChangeFeed } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    createLiveHub,
    type LiveEvent,
    type LiveHubOptions,
    type LiveStream,
    LOOK_LIMIT_MS,
    RECHECK_MS,
    STREAMS_PER_PERSON,
    type Watcher
} from './live-hub.ts'

/** Who is signed in, their role per organization and per project, as the test leaves them. */
interface Someone {
    active: string | null
    signedIn: boolean
    roles: Record<string, string>
    projects: Record<string, string[]>
}

function world(maxStreams = 100) {
    const people = new Map<string, Someone>()
    const runs = new Map<string, { orgId: string; projectId: string; releaseId: string; status: string }>()
    let heard: ((change: Change) => void) | undefined
    let state: ((hearing: boolean) => void) | undefined
    let hearing = true
    const feed: ChangeFeed = {
        tell: (change) => heard?.(change),
        listen(listener, onState) {
            heard = listener
            state = onState
            return () => {
                heard = undefined
            }
        },
        hearing: () => hearing
    }
    const store = {
        getRunDetail: vi.fn(async (id: string) => runs.get(id)),
        getReleaseSummary: vi.fn(async (scope: { orgId: string }, id: string) =>
            id === 'r1' && scope.orgId === 'acme' ? { projectId: 'p1', status: 'open' } : undefined
        ),
        getRevision: vi.fn(async (id: string) => (id === 'rev1' ? { projectId: 'p1' } : undefined)),
        getProject: vi.fn(async (id: string) => (id === 'p1' ? { id, orgId: 'acme' } : undefined)),
        projectRolesOf: vi.fn(async (_scope: { orgId: string }, projectId: string, userId: string) => [
            ...(people.get(userId)?.projects[projectId] ?? [])
        ])
    }
    const personOf = (headers: Headers) => headers.get('cookie') ?? ''
    const auth = {
        peekSession: vi.fn(async (headers: Headers) => {
            const userId = personOf(headers)
            const found = people.get(userId)

            return found?.signedIn ? { userId, activeOrganizationId: found.active } : null
        }),
        memberRole: vi.fn(async (userId: string, orgId: string) => people.get(userId)?.roles[orgId] ?? null)
    }
    const log = { error: vi.fn() }
    const hub = createLiveHub({
        feed,
        store: store as unknown as LiveHubOptions['store'],
        auth,
        clock: { now: () => new Date() },
        log,
        maxStreams
    })

    function signIn(userId: string, orgId = 'acme', role = 'member') {
        people.set(userId, { active: orgId, signedIn: true, roles: { [orgId]: role }, projects: {} })

        return people.get(userId) as Someone
    }

    function watcher(userId: string, orgId = 'acme'): Watcher {
        const someone = people.get(userId) ?? signIn(userId, orgId)

        return {
            userId,
            orgId,
            orgRole: someone.roles[orgId] as string,
            activeOrganizationId: someone.active,
            headers: new Headers({ cookie: userId })
        }
    }

    function open(userId: string, orgId = 'acme'): LiveStream {
        const stream = hub.open(watcher(userId, orgId))
        if (typeof stream === 'string') throw new Error(stream)

        return stream
    }

    function run(id: string, status: string, orgId = 'acme') {
        runs.set(id, { orgId, projectId: 'p1', releaseId: 'r1', status })
    }

    return {
        hub,
        feed,
        store,
        auth,
        log,
        people,
        signIn,
        watcher,
        open,
        run,
        deaf() {
            hearing = false
            state?.(false)
        },
        subscribed: () => heard !== undefined
    }
}

/** Lets reads and checks that are under way finish. */
const settle = () => vi.advanceTimersByTimeAsync(0)

/** What waits on a stream now, without waiting for more. */
async function taken(stream: LiveStream): Promise<LiveEvent[] | null> {
    await settle()
    const next = stream.next(1)
    await vi.advanceTimersByTimeAsync(1)

    return next
}

/** An answer that never comes. */
const never = () => new Promise<never>(() => {})

/** An answer the test gives when it chooses. */
function held<T>() {
    let answer: (value: T) => void = () => {}
    const promise = new Promise<T>((resolve) => (answer = resolve))

    return { promise, answer }
}

const runEvent = (runId: string, status: string) => ({
    kind: 'run',
    runId,
    projectId: 'p1',
    releaseId: 'r1',
    status
})

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('who hears what', () => {
    it('tells the streams of the organization, ids and a status only', async () => {
        const w = world()
        const [ann, bob] = [w.open('ann'), w.open('bob', 'other')]
        w.run('run1', 'running')

        w.feed.tell({ kind: 'run', runId: 'run1' })
        w.feed.tell({ kind: 'release', orgId: 'acme', releaseId: 'r1' })
        w.feed.tell({ kind: 'config', revisionId: 'rev1' })

        await expect(taken(ann)).resolves.toEqual([
            runEvent('run1', 'running'),
            { kind: 'release', releaseId: 'r1', projectId: 'p1', status: 'open' },
            { kind: 'config', projectId: 'p1' }
        ])
        await expect(taken(bob)).resolves.toEqual([])
    })

    it('says nothing of what is gone, and reads nothing when nobody watches', async () => {
        const w = world()
        w.feed.tell({ kind: 'run', runId: 'run1' })
        await settle()
        expect(w.store.getRunDetail).not.toHaveBeenCalled()

        const ann = w.open('ann')
        w.feed.tell({ kind: 'run', runId: 'gone' })
        w.feed.tell({ kind: 'config', revisionId: 'gone' })
        w.feed.tell({ kind: 'release', orgId: 'other', releaseId: 'r1' })

        await expect(taken(ann)).resolves.toEqual([])
        expect(w.store.getReleaseSummary).not.toHaveBeenCalled()
    })

    it('tells a draft only to who may configure its project', async () => {
        const w = world()
        w.signIn('owner', 'acme', 'owner')
        w.signIn('builder').projects.p1 = ['builder']
        w.signIn('deployer').projects.p1 = ['deployer']
        w.signIn('member')
        const streams = ['owner', 'builder', 'deployer', 'member'].map((id) => w.open(id))

        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })

        const draft = [{ kind: 'draft', projectId: 'p1' }]
        await expect(Promise.all(streams.map(taken))).resolves.toEqual([draft, draft, [], []])
    })

    it('asks again who may see drafts after roles were set', async () => {
        const w = world()
        const ann = w.signIn('ann')
        ann.projects.p1 = ['builder']
        const stream = w.open('ann')
        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })
        await expect(taken(stream)).resolves.toHaveLength(1)

        ann.projects.p1 = ['viewer']
        w.feed.tell({ kind: 'access', orgId: 'acme', userId: 'ann' })
        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })

        await expect(taken(stream)).resolves.toEqual([])
    })

    it('tells everyone to read again after a gap, and when what changed cannot be read', async () => {
        const w = world()
        const ann = w.open('ann')
        w.feed.tell({ kind: 'reset' })
        await expect(taken(ann)).resolves.toEqual([{ kind: 'reset' }])

        w.store.getRunDetail.mockRejectedValueOnce(new Error('database away'))
        w.feed.tell({ kind: 'run', runId: 'run1' })
        await expect(taken(ann)).resolves.toEqual([{ kind: 'reset' }])
        expect(w.log.error).toHaveBeenCalledOnce()
    })
})

describe('a reader that is slow', () => {
    it('keeps one event of each thing, the latest', async () => {
        const w = world()
        const ann = w.open('ann')
        for (const status of ['running', 'running', 'succeeded']) {
            w.run('run1', status)
            w.feed.tell({ kind: 'run', runId: 'run1' })
            await settle()
        }

        await expect(taken(ann)).resolves.toEqual([runEvent('run1', 'succeeded')])
    })

    it('is told only to read again once too much waits', async () => {
        const w = world()
        const ann = w.open('ann')
        for (let i = 0; i < 250; i++) {
            w.run(`run${i}`, 'running')
            w.feed.tell({ kind: 'run', runId: `run${i}` })
        }

        await expect(taken(ann)).resolves.toEqual([{ kind: 'reset' }])
    })

    it('is woken by what comes while it waits, and returns empty when nothing does', async () => {
        const w = world()
        const ann = w.open('ann')
        const waiting = ann.next(15_000)
        w.run('run1', 'queued')
        w.feed.tell({ kind: 'run', runId: 'run1' })
        await settle()
        await expect(waiting).resolves.toEqual([runEvent('run1', 'queued')])

        const quiet = ann.next(15_000)
        await vi.advanceTimersByTimeAsync(15_000)
        await expect(quiet).resolves.toEqual([])
    })
})

describe('access while a stream is open', () => {
    it('ends at once when the person leaves the organization, and tells them nothing after', async () => {
        const w = world()
        const ann = w.signIn('ann')
        const stream = w.open('ann')
        w.run('run1', 'running')

        delete ann.roles.acme
        w.feed.tell({ kind: 'access', orgId: 'acme', userId: 'ann' })
        w.feed.tell({ kind: 'run', runId: 'run1' })

        await expect(taken(stream)).resolves.toBeNull()
        expect(stream.ended).toBe('membership')
    })

    it('ends within a period when the session ends or the organization is switched', async () => {
        const w = world()
        const ann = w.signIn('ann')
        const bob = w.signIn('bob')
        const streams = [w.open('ann'), w.open('bob')]

        ann.signedIn = false
        bob.active = 'other'
        await vi.advanceTimersByTimeAsync(RECHECK_MS)

        expect(streams.map((stream) => stream.ended)).toEqual(['session', 'organization'])
        expect(vi.getTimerCount()).toBe(0)
    })

    it('asks about the streams of one person together, once a period', async () => {
        const w = world()
        const streams = [w.open('ann'), w.open('ann'), w.open('ann')]
        await settle()
        // As the first opened, and once more for the two that came while it was asking.
        expect(w.auth.peekSession).toHaveBeenCalledTimes(2)

        await vi.advanceTimersByTimeAsync(RECHECK_MS)
        expect(w.auth.peekSession).toHaveBeenCalledTimes(3)
        expect(w.auth.memberRole).toHaveBeenCalledTimes(3)

        await vi.advanceTimersByTimeAsync(RECHECK_MS)
        expect(w.auth.peekSession).toHaveBeenCalledTimes(4)
        expect(streams.map((stream) => stream.ended)).toEqual([undefined, undefined, undefined])
    })

    it('asks as a stream opens: whoever let it in may have asked before a change', async () => {
        const w = world()
        const ann = w.signIn('ann')
        const first = w.open('ann')
        await settle()
        const who = w.watcher('ann')

        // Told while the second tab was being let in: there was no stream of it to hear this.
        delete ann.roles.acme
        const second = w.hub.open(who) as LiveStream
        w.run('run1', 'running')
        w.feed.tell({ kind: 'run', runId: 'run1' })

        await expect(taken(second)).resolves.toBeNull()
        expect([first.ended, second.ended]).toEqual(['membership', 'membership'])
    })

    it('tells no draft to an owner who was one only when let in', async () => {
        const w = world()
        const ann = w.signIn('ann', 'acme', 'owner')
        const who = w.watcher('ann')
        ann.roles.acme = 'member'
        const stream = w.hub.open(who) as LiveStream
        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })

        await expect(taken(stream)).resolves.toEqual([])
    })

    it('keeps what comes back until a change to what they may see is judged', async () => {
        const w = world()
        const stream = w.open('ann')
        await settle()
        const role = held<string>()
        w.auth.memberRole.mockReturnValueOnce(role.promise)
        const told = vi.fn()
        void stream.next(15_000).then(told)

        w.feed.tell({ kind: 'access', orgId: 'acme', userId: 'ann' })
        w.run('run1', 'running')
        w.feed.tell({ kind: 'run', runId: 'run1' })
        await settle()
        expect(told).not.toHaveBeenCalled()

        role.answer('member')
        await settle()
        expect(told).toHaveBeenCalledWith([runEvent('run1', 'running')])
    })

    it('throws away an answer that was asked for before the latest check', async () => {
        const w = world()
        const ann = w.signIn('ann')
        ann.projects.p1 = ['builder']
        const stream = w.open('ann')
        await settle()
        const roles = held<string[]>()
        w.store.projectRolesOf.mockReturnValueOnce(roles.promise)
        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })
        await settle()

        ann.projects.p1 = ['viewer']
        w.feed.tell({ kind: 'access', orgId: 'acme', userId: 'ann' })
        await settle()
        roles.answer(['builder'])
        await expect(taken(stream)).resolves.toEqual([])

        // Nor was it kept: the next draft is judged by what holds now.
        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })
        await expect(taken(stream)).resolves.toEqual([])
    })

    it('asks everyone again after a gap: a change to them may be among what was missed', async () => {
        const w = world()
        const ann = w.signIn('ann')
        const stream = w.open('ann')
        await settle()
        delete ann.roles.acme
        w.feed.tell({ kind: 'reset' })
        await settle()
        expect(stream.ended).toBe('membership')
    })

    it('asks once more when something changed while it was asking', async () => {
        const w = world()
        const ann = w.signIn('ann')
        const stream = w.open('ann')
        await settle()
        const role = held<string>()
        w.auth.memberRole.mockReturnValueOnce(role.promise)
        w.feed.tell({ kind: 'access', orgId: 'acme', userId: 'ann' })
        await settle()

        delete ann.roles.acme
        w.feed.tell({ kind: 'access', orgId: 'acme', userId: 'ann' })
        role.answer('member')
        await settle()

        expect(stream.ended).toBe('membership')
    })

    it('closes a stream it cannot ask about', async () => {
        const w = world()
        const stream = w.open('ann')
        w.auth.peekSession.mockRejectedValueOnce(new Error('database away'))

        await vi.advanceTimersByTimeAsync(RECHECK_MS)

        expect(stream.ended).toBe('failed')
        expect(w.log.error).toHaveBeenCalledOnce()
    })
})

describe('a look that does not come back', () => {
    it('holds back nobody else, and closes the stream it was to judge', async () => {
        const w = world()
        const [ann, bob] = [w.open('ann'), w.open('bob')]
        await settle()
        w.auth.memberRole.mockImplementationOnce(never)

        w.feed.tell({ kind: 'access', orgId: 'acme', userId: 'ann' })
        w.run('run1', 'running')
        w.feed.tell({ kind: 'run', runId: 'run1' })

        await expect(taken(bob)).resolves.toEqual([runEvent('run1', 'running')])
        expect(ann.ended).toBeUndefined()

        await vi.advanceTimersByTimeAsync(LOOK_LIMIT_MS)
        expect(ann.ended).toBe('failed')
        expect(bob.ended).toBeUndefined()
        expect(w.log.error).toHaveBeenCalledOnce()
    })

    it('tells to read again the one whose role in a project cannot be read, and nobody else', async () => {
        const w = world()
        w.signIn('ann').projects.p1 = ['builder']
        w.signIn('bob').projects.p1 = ['builder']
        const [ann, bob] = [w.open('ann'), w.open('bob')]
        await settle()
        w.store.projectRolesOf.mockImplementationOnce(never)

        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })

        await expect(taken(bob)).resolves.toEqual([{ kind: 'draft', projectId: 'p1' }])
        await expect(taken(ann)).resolves.toEqual([])
        await vi.advanceTimersByTimeAsync(LOOK_LIMIT_MS)
        await expect(taken(ann)).resolves.toEqual([{ kind: 'reset' }])
        await expect(taken(bob)).resolves.toEqual([])
    })

    it('says to read again for what cannot be read in time, and goes on to the next', async () => {
        const w = world()
        const ann = w.open('ann')
        await settle()
        w.store.getRunDetail.mockImplementationOnce(never)
        w.feed.tell({ kind: 'run', runId: 'run1' })
        await expect(taken(ann)).resolves.toEqual([])

        await vi.advanceTimersByTimeAsync(LOOK_LIMIT_MS)
        await expect(taken(ann)).resolves.toEqual([{ kind: 'reset' }])

        w.run('run2', 'running')
        w.feed.tell({ kind: 'run', runId: 'run2' })
        await expect(taken(ann)).resolves.toEqual([runEvent('run2', 'running')])
    })
})

describe('limits and ending', () => {
    it('holds so many streams for a person and for the process, and frees them', () => {
        const w = world(STREAMS_PER_PERSON + 1)
        const mine = Array.from({ length: STREAMS_PER_PERSON }, () => w.open('ann'))
        expect(w.hub.open(w.watcher('ann'))).toBe('per_person')

        w.open('bob')
        expect(w.hub.open(w.watcher('cid'))).toBe('per_process')

        mine[0]?.close()
        mine[0]?.close()
        expect(typeof w.hub.open(w.watcher('cid'))).toBe('object')
        expect(mine[0]?.ended).toBe('left')
    })

    it('leaves no timer behind a browser that went', async () => {
        const w = world()
        const ann = w.open('ann')
        const waiting = ann.next(15_000)

        ann.close()

        await expect(waiting).resolves.toBeNull()
        expect(vi.getTimerCount()).toBe(0)
    })

    it('closes every stream while the feed cannot hear, and opens none', async () => {
        const w = world()
        const ann = w.open('ann')

        w.deaf()

        expect(ann.ended).toBe('deaf')
        expect(w.hub.open(w.watcher('ann'))).toBe('deaf')
    })

    it('closes every stream when the server stops, and listens no more', async () => {
        const w = world()
        const ann = w.open('ann')
        const waiting = ann.next(15_000)

        w.hub.close()

        await expect(waiting).resolves.toBeNull()
        expect(ann.ended).toBe('stopping')
        expect(w.hub.open(w.watcher('ann'))).toBe('deaf')
        expect(w.subscribed()).toBe(false)
        expect(vi.getTimerCount()).toBe(0)
    })
})
