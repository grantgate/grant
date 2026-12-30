// SPDX-License-Identifier: Apache-2.0

import type { ProjectRole } from '@grantgate/config-model'
import type { Change, ChangeFeed } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    createLiveHub,
    type LiveEvent,
    type LiveHubOptions,
    type LiveStream,
    LOOK_LIMIT_MS,
    LOOKS_AT_ONCE,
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
    /** When their project roles run out. */
    until?: Date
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
        listProjectRoles: vi.fn(async (_scope: { orgId: string }, projectId: string) =>
            bound(projectId).map((binding) => ({ ...binding }))
        )
    }
    /** Every binding of a project, as the people of the test are bound now. */
    const bound = (projectId: string) =>
        [...people].flatMap(([userId, someone]) =>
            (someone.projects[projectId] ?? []).map((role) => ({
                userId,
                role: role as ProjectRole,
                expiresAt: someone.until ?? null,
                createdBy: null,
                createdAt: new Date(0)
            }))
        )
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
        bound,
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

    it.each<[string, Change]>([
        ['a change to access', { kind: 'access', orgId: 'acme', userId: 'ann' }],
        ['a gap', { kind: 'reset' }]
    ])('throws away an answer that was asked for before %s', async (_, change) => {
        const w = world()
        const ann = w.signIn('ann')
        ann.projects.p1 = ['builder']
        const stream = w.open('ann')
        await settle()
        const roles = held<ReturnType<typeof w.bound>>()
        const before = w.bound('p1')
        w.store.listProjectRoles.mockReturnValueOnce(roles.promise)
        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })
        await settle()

        ann.projects.p1 = ['viewer']
        w.feed.tell(change)
        await settle()
        // A gap says to read again, which is taken first.
        await taken(stream)
        roles.answer(before)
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

    it('tells to read again those whose roles for a draft cannot be read, and no owner', async () => {
        const w = world()
        w.signIn('ann').projects.p1 = ['builder']
        w.signIn('bob').projects.p1 = ['builder']
        w.signIn('cid', 'acme', 'owner')
        const [ann, bob, cid] = [w.open('ann'), w.open('bob'), w.open('cid')]
        await settle()
        w.store.listProjectRoles.mockImplementationOnce(never)

        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })

        const draft = [{ kind: 'draft', projectId: 'p1' }]
        await expect(taken(cid)).resolves.toEqual(draft)
        await expect(taken(ann)).resolves.toEqual([])
        await vi.advanceTimersByTimeAsync(LOOK_LIMIT_MS)
        await expect(taken(ann)).resolves.toEqual([{ kind: 'reset' }])
        await expect(taken(bob)).resolves.toEqual([{ kind: 'reset' }])

        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })
        await expect(taken(ann)).resolves.toEqual(draft)
    })

    it('does not keep a read of roles that failed for who is judged after it', async () => {
        const w = world()
        w.signIn('ann').projects.p1 = ['builder']
        w.signIn('bob').projects.p1 = ['builder']
        const [ann, bob] = [w.open('ann'), w.open('bob')]
        await settle()
        const role = held<string>()
        w.auth.memberRole.mockReturnValueOnce(role.promise)
        w.feed.tell({ kind: 'access', orgId: 'acme', userId: 'ann' })
        w.store.listProjectRoles.mockRejectedValueOnce(new Error('database away'))
        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })
        await expect(taken(bob)).resolves.toEqual([{ kind: 'reset' }])

        role.answer('member')

        await expect(taken(ann)).resolves.toEqual([{ kind: 'draft', projectId: 'p1' }])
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

describe('many at once, on a slow database', () => {
    /** Answers after `ms`, and counts how many answers were being waited for at most. */
    function slow(ms: number) {
        const at = { once: 0, most: 0, asked: 0 }
        const answer = <T>(value: T) => {
            at.asked++
            at.most = Math.max(at.most, ++at.once)

            return new Promise<T>((resolve) =>
                setTimeout(() => {
                    at.once--
                    resolve(value)
                }, ms)
            )
        }

        return { at, answer }
    }
    const many = (count: number) => Array.from({ length: count }, (_, i) => `p${i}`)

    it('checks a few at a time, and closes nobody for the wait in line', async () => {
        const w = world()
        const role = slow(LOOK_LIMIT_MS / 2)
        w.auth.memberRole.mockImplementation(() => role.answer('member'))
        const streams = many(20).map((id) => w.open(id))
        w.run('run1', 'running')
        w.feed.tell({ kind: 'run', runId: 'run1' })

        // Five turns of four: well past the limit for the last, counted from when they were asked for.
        await vi.advanceTimersByTimeAsync(LOOK_LIMIT_MS * 2.5)

        expect(role.at.asked).toBe(20)
        expect(role.at.most).toBe(LOOKS_AT_ONCE)
        expect(streams.filter((stream) => stream.ended)).toEqual([])
        expect(w.log.error).not.toHaveBeenCalled()
        await expect(taken(streams[19] as LiveStream)).resolves.toEqual([runEvent('run1', 'running')])
    })

    it('gives the place of a check that hangs to the next in line', async () => {
        const w = world()
        for (let i = 0; i < LOOKS_AT_ONCE; i++) w.auth.memberRole.mockImplementationOnce(never)
        const hung = many(LOOKS_AT_ONCE).map((id) => w.open(id))
        const next = w.open('next')
        w.run('run1', 'running')
        w.feed.tell({ kind: 'run', runId: 'run1' })
        await expect(taken(next)).resolves.toEqual([])

        await vi.advanceTimersByTimeAsync(LOOK_LIMIT_MS)

        expect(hung.map((stream) => stream.ended)).toEqual(hung.map(() => 'failed'))
        await expect(taken(next)).resolves.toEqual([runEvent('run1', 'running')])
        expect(next.ended).toBeUndefined()
    })

    it('reads a project’s roles once for a draft, however many it is judged for', async () => {
        const w = world()
        for (const id of many(12)) w.signIn(id).projects.p1 = ['builder']
        w.signIn('viewer').projects.p1 = ['viewer']
        const streams = [...many(12), 'viewer'].map((id) => w.open(id))
        await settle()
        const roles = slow(1000)
        w.store.listProjectRoles.mockImplementation(() => roles.answer(w.bound('p1')))

        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })
        await vi.advanceTimersByTimeAsync(1000)

        // All of them after one read's time.
        expect(roles.at.asked).toBe(1)
        const told = await Promise.all(streams.map(taken))
        const draft = [{ kind: 'draft', projectId: 'p1' }]
        expect(told).toEqual([...many(12).map(() => draft), []])
    })

    it('reads them anew for the next draft, whether or not a change was told', async () => {
        const w = world()
        const ann = w.signIn('ann')
        ann.projects.p1 = ['builder']
        const stream = w.open('ann')
        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })
        await expect(taken(stream)).resolves.toHaveLength(1)

        ann.projects.p1 = ['viewer']
        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })

        await expect(taken(stream)).resolves.toEqual([])
        expect(w.store.listProjectRoles).toHaveBeenCalledTimes(2)
    })

    it('gives nothing by a role that ran out since it was read', async () => {
        const w = world()
        const ann = w.signIn('ann')
        ann.projects.p1 = ['builder']
        ann.until = new Date(Date.now() + 5000)
        w.signIn('bob').projects.p1 = ['builder']
        const [annSees, bobSees] = [w.open('ann'), w.open('bob')]
        await settle()
        // Ann is judged late: a check of them is under way as the draft comes.
        const role = held<string>()
        w.auth.memberRole.mockReturnValueOnce(role.promise)
        w.feed.tell({ kind: 'access', orgId: 'acme', userId: 'ann' })
        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })
        await expect(taken(bobSees)).resolves.toHaveLength(1)

        await vi.advanceTimersByTimeAsync(6000)
        role.answer('member')

        await expect(taken(annSees)).resolves.toEqual([])
        expect(w.store.listProjectRoles).toHaveBeenCalledOnce()
    })

    it('reads roles in its turn, like a check', async () => {
        const w = world()
        w.signIn('ann').projects.p1 = ['builder']
        const stream = w.open('ann')
        await settle()
        for (let i = 0; i < LOOKS_AT_ONCE; i++) w.auth.memberRole.mockImplementationOnce(never)
        for (const id of many(LOOKS_AT_ONCE)) w.open(id)

        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })
        await settle()
        expect(w.store.listProjectRoles).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(LOOK_LIMIT_MS)
        await expect(taken(stream)).resolves.toEqual([{ kind: 'draft', projectId: 'p1' }])
    })

    it('reads the roles for a draft ahead of the checks that wait their turn', async () => {
        const w = world()
        w.signIn('ann').projects.p1 = ['builder']
        const stream = w.open('ann')
        await settle()
        const role = slow(1000)
        w.auth.memberRole.mockImplementation(() => role.answer('member'))
        for (const id of many(12)) w.open(id)

        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })
        await vi.advanceTimersByTimeAsync(1000)

        // With the first place that came free, and two turns of checks still behind it.
        await expect(taken(stream)).resolves.toEqual([{ kind: 'draft', projectId: 'p1' }])
        expect(role.at.asked).toBeLessThan(12)
    })

    it('reads the roles of two organizations’ projects in the order their drafts came', async () => {
        const w = world()
        w.store.getRevision.mockImplementation(async (id) => ({ projectId: id === 'rev1' ? 'p1' : 'p2' }))
        w.store.getProject.mockImplementation(async (id) => ({ id, orgId: id === 'p1' ? 'acme' : 'other' }))
        w.open('ann')
        w.open('zoe', 'other')
        await settle()
        for (let i = 0; i < LOOKS_AT_ONCE; i++) w.auth.memberRole.mockImplementationOnce(never)
        for (const id of many(LOOKS_AT_ONCE)) w.open(id)

        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })
        await settle()
        w.feed.tell({ kind: 'draft', revisionId: 'rev2' })
        await vi.advanceTimersByTimeAsync(LOOK_LIMIT_MS)

        expect(w.store.listProjectRoles.mock.calls.map(([, projectId]) => projectId)).toEqual(['p1', 'p2'])
    })

    it('reads what changed while every turn is taken: everyone’s events would wait otherwise', async () => {
        const w = world()
        const bob = w.open('bob')
        await settle()
        for (let i = 0; i < LOOKS_AT_ONCE; i++) w.auth.memberRole.mockImplementationOnce(never)
        for (const id of many(LOOKS_AT_ONCE)) w.open(id)

        w.run('run1', 'running')
        w.feed.tell({ kind: 'run', runId: 'run1' })

        await expect(taken(bob)).resolves.toEqual([runEvent('run1', 'running')])
    })

    it('throws away an answer from before a change whose check still waits its turn', async () => {
        const w = world()
        const ann = w.signIn('ann')
        ann.projects.p1 = ['builder']
        const stream = w.open('ann')
        await settle()
        const roles = held<ReturnType<typeof w.bound>>()
        const before = w.bound('p1')
        w.store.listProjectRoles.mockReturnValueOnce(roles.promise)
        w.feed.tell({ kind: 'draft', revisionId: 'rev1' })
        await settle()
        // Every other place is taken, and one more waits: the check of the change below waits behind it.
        for (let i = 0; i < LOOKS_AT_ONCE; i++) w.auth.memberRole.mockImplementationOnce(never)
        for (const id of many(LOOKS_AT_ONCE)) w.open(id)

        ann.projects.p1 = ['viewer']
        w.feed.tell({ kind: 'access', orgId: 'acme', userId: 'ann' })
        roles.answer(before)

        await expect(taken(stream)).resolves.toEqual([])
        await vi.advanceTimersByTimeAsync(LOOK_LIMIT_MS)
        await expect(taken(stream)).resolves.toEqual([])
    })

    it('keeps no more for a person being checked than a stream would hold', async () => {
        const w = world()
        const ann = w.open('ann')
        await settle()
        const role = held<string>()
        w.auth.memberRole.mockReturnValueOnce(role.promise)
        w.feed.tell({ kind: 'access', orgId: 'acme', userId: 'ann' })
        for (let i = 0; i < 250; i++) {
            w.run(`run${i}`, 'running')
            w.feed.tell({ kind: 'run', runId: `run${i}` })
        }

        // Said while the check is still out: what piled up for them is given up, not kept until it answers.
        await expect(taken(ann)).resolves.toEqual([{ kind: 'reset' }])
        role.answer('member')
        const after = await taken(ann)
        expect(after?.length).toBeLessThan(60)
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
