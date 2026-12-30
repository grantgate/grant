// SPDX-License-Identifier: Apache-2.0
// The feed over PostgreSQL, on a stand-in connection and a clock the test moves.
import type { Change } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ListenConnection, pgChanges } from './pg-changes.ts'

// The pool the feed makes where no `publish` is given: what it was asked for is kept.
const pools = vi.hoisted(() => [] as object[])
vi.mock('pg', () => ({
    Client: class {},
    Pool: class {
        constructor(options: object) {
            pools.push(options)
        }
        on() {}
        query = async () => {}
        end = async () => {}
    }
}))

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

type Heard = (argument?: unknown) => void

/**
 * A database stand-in: every NOTIFY sent reaches the connections that listen, unless told to lose them. Behind
 * a pooler in transaction mode, a connection gets only what it notifies itself.
 */
function database() {
    const connections: ReturnType<typeof connection>[] = []
    const sent: string[] = []
    const world = { refuses: false, loses: false, rejects: false, pooled: false, stuck: false }

    function notify(payload: string) {
        for (const each of connections)
            if (each.listening && !world.loses) each.emit('notification', { payload })
    }

    function connection() {
        const on = new Map<string, Heard>()
        const self = {
            listening: false,
            ended: false,
            emit: (event: string, argument?: unknown) => on.get(event)?.(argument),
            connect: async () => {
                if (world.refuses) throw new Error('connection refused')
            },
            query: async (text: string, values?: unknown[]) => {
                if (world.stuck) await new Promise(() => {})
                if (text.startsWith('LISTEN')) self.listening = true
                else self.emit('notification', { payload: values?.[1] })
            },
            on: (event: string, heard: Heard) => on.set(event, heard),
            end: async () => {
                self.listening = false
                self.ended = true
            }
        }
        return self
    }

    return {
        world,
        sent,
        connections,
        notify,
        connect: () => {
            const made = connection()
            connections.push(made)
            return made as unknown as ListenConnection
        },
        publish: async (payload: string) => {
            if (world.rejects) throw new Error('the database is gone')
            if (!payload.startsWith('{"ping"')) sent.push(payload)
            if (!world.pooled) notify(payload)
        }
    }
}

function feedOn(db = database()) {
    const failures: unknown[] = []
    const hints: (string | undefined)[] = []
    const feed = pgChanges({
        url: 'postgres://unused',
        connection: db.connect,
        publish: db.publish,
        failed: (error, hint) => {
            failures.push(error)
            hints.push(hint)
        }
    })
    const heard: Change[] = []
    const states: boolean[] = []
    const listen = () =>
        feed.listen(
            (change) => heard.push(change),
            (hearing) => states.push(hearing)
        )

    return { db, feed, heard, states, failures, hints, listen }
}

const run = (runId: string): Change => ({ kind: 'run', runId })
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

describe('listening', () => {
    it('hears once a notification of its own has come back', async () => {
        const at = feedOn()
        expect(at.feed.hearing()).toBe(false)
        expect(at.db.connections).toHaveLength(0)

        at.listen()
        await pass(0)

        expect(at.feed.hearing()).toBe(true)
        expect(at.states).toEqual([true])
    })

    it('does not hear where what is notified never arrives, and tries again, less and less often', async () => {
        const at = feedOn()
        at.db.world.loses = true
        at.listen()

        await pass(4_999)
        expect(at.db.connections).toHaveLength(1)
        await pass(1 + 1_000)
        expect(at.db.connections).toHaveLength(2)
        expect(at.db.connections[0]?.ended).toBe(true)
        // The second one is given its five seconds, and the next comes two seconds after those.
        await pass(5_000 + 1_999)
        expect(at.db.connections).toHaveLength(2)
        await pass(1)
        expect(at.db.connections).toHaveLength(3)
        expect(at.feed.hearing()).toBe(false)
        expect(at.states).toEqual([])
    })

    it('does not hear through a pooler that gives it only what it notifies itself, and says why once', async () => {
        const at = feedOn()
        at.db.world.pooled = true
        at.listen()

        await pass(120_000)

        expect(at.states).toEqual([])
        expect(at.db.connections.length).toBeGreaterThan(3)
        expect(at.hints).toEqual([expect.stringContaining('pooler in transaction mode')])
    })

    it('says once of each outage that a connection cannot be made', async () => {
        const at = feedOn()
        at.db.world.refuses = true
        at.listen()
        await pass(30_000)
        expect(at.failures).toHaveLength(1)

        at.db.world.refuses = false
        await pass(30_000)
        at.db.world.refuses = true
        at.db.connections.at(-1)?.emit('end')
        await pass(30_000)

        expect(at.failures).toHaveLength(2)
    })

    it('gives up on a LISTEN that is not answered, and tries again', async () => {
        const at = feedOn()
        at.db.world.stuck = true
        at.listen()

        await pass(5_000)
        expect(at.db.connections[0]?.ended).toBe(true)

        at.db.world.stuck = false
        await pass(1_000)
        expect(at.feed.hearing()).toBe(true)
    })

    it('finds out that a connection died without a word, and hears again on a new one', async () => {
        const at = feedOn()
        at.listen()
        await pass(0)
        at.db.world.loses = true

        await pass(10_000 + 5_000)
        expect(at.states).toEqual([true, false])

        at.db.world.loses = false
        await pass(1_000)
        expect(at.states).toEqual([true, false, true])
    })

    it.each(['error', 'end'])('is deaf at once on an %s, and comes back', async (event) => {
        const at = feedOn()
        at.listen()
        await pass(0)

        at.db.connections[0]?.emit(event, new Error('the server restarted'))
        expect(at.feed.hearing()).toBe(false)

        await pass(1_000)
        expect(at.feed.hearing()).toBe(true)
        expect(at.db.connections).toHaveLength(2)
    })

    it('goes on trying while the database cannot be reached', async () => {
        const at = feedOn()
        at.db.world.refuses = true
        at.listen()
        await pass(1_000 + 2_000 + 4_000)
        expect(at.db.connections).toHaveLength(4)

        at.db.world.refuses = false
        await pass(8_000)
        expect(at.feed.hearing()).toBe(true)
    })

    it('leaves the database alone once nobody listens', async () => {
        const at = feedOn()
        const stop = at.listen()
        await pass(0)

        stop()
        await pass(120_000)

        expect(at.db.connections).toHaveLength(1)
        expect(at.db.connections[0]?.ended).toBe(true)
        expect(vi.getTimerCount()).toBe(0)
    })

    it('takes from a notification only what is a change of Grant’s', async () => {
        const at = feedOn()
        at.listen()
        await pass(0)

        for (const payload of [
            'not json',
            '"text"',
            'null',
            '{"changes":1}',
            '{"changes":[null,{"kind":"run"},{"kind":"run","runId":5},{"kind":"drop"},{"kind":"run","runId":"r1"}]}',
            '{"changes":[{"kind":"reset","name":"Ann"},{"kind":"draft","revisionId":"v1","document":{}}]}'
        ]) {
            at.db.notify(payload)
        }

        expect(at.heard).toEqual([run('r1'), { kind: 'reset' }, { kind: 'draft', revisionId: 'v1' }])
    })
})

describe('telling', () => {
    it('keeps one connection to send on, named, which neither an idle time nor a quiet NAT closes', async () => {
        const feed = pgChanges({ url: 'postgres://unused' })

        feed.tell(run('r1'))
        feed.tell(run('r2'))
        await pass(50)
        await feed.close()

        expect(pools).toEqual([
            expect.objectContaining({
                max: 1,
                idleTimeoutMillis: 0,
                keepAlive: true,
                keepAliveInitialDelayMillis: 30_000,
                application_name: 'grant-changes-send'
            })
        ])
    })

    it('sends what is told close together as one notification, which its own listener hears', async () => {
        const at = feedOn()
        at.listen()
        await pass(0)
        const all: Change[] = [
            run('r1'),
            { kind: 'release', orgId: 'o1', releaseId: 'l1' },
            { kind: 'config', revisionId: 'v1' },
            { kind: 'draft', revisionId: 'v2' },
            { kind: 'access', orgId: 'o1', userId: 'u1' },
            { kind: 'reset' }
        ]

        for (const change of all) at.feed.tell(change)
        expect(at.db.sent).toHaveLength(0)
        await pass(50)

        expect(at.db.sent).toHaveLength(1)
        expect(at.heard).toEqual(all)
    })

    it('splits what does not fit in one notification', async () => {
        const at = feedOn()
        at.listen()
        await pass(0)

        for (let index = 0; index < 400; index++) at.feed.tell(run(`0193d1f2-0000-7000-8000-${index}`))
        await pass(50)

        expect(at.db.sent.length).toBeGreaterThan(1)
        expect(Math.max(...at.db.sent.map((payload) => payload.length))).toBeLessThan(8000)
        expect(at.heard).toHaveLength(400)
    })

    it('says that changes may have gone untold once it can say anything again', async () => {
        const at = feedOn()
        at.listen()
        await pass(0)
        at.db.world.rejects = true
        at.feed.tell(run('r1'))
        await pass(50)
        // Nothing else is told: the word is still owed.
        await pass(1_000)
        expect(at.db.sent).toHaveLength(0)

        at.db.world.rejects = false
        await pass(2_000)

        expect(at.heard).toEqual([{ kind: 'reset' }])
    })

    it('says only that, where more waited than it keeps', async () => {
        const at = feedOn()
        at.listen()
        await pass(0)

        for (let index = 0; index <= 1000; index++) at.feed.tell(run(`r${index}`))
        await pass(50)

        expect(at.heard).toEqual([{ kind: 'reset' }])
    })

    it('sends what waits when it is closed, and nothing after', async () => {
        const at = feedOn()
        at.listen()
        await pass(0)
        at.feed.tell(run('r1'))

        await at.feed.close()
        at.feed.tell(run('r2'))
        await pass(60_000)

        expect(at.db.sent).toEqual(['{"changes":[{"kind":"run","runId":"r1"}]}'])
        expect(at.db.connections[0]?.ended).toBe(true)
        expect(vi.getTimerCount()).toBe(0)
    })
})
