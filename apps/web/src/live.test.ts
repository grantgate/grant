// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    followChanges,
    GATHER_MS,
    gathered,
    type LiveEvent,
    MAX_ASKED_MS,
    QUICK_MS,
    RETRY_MS,
    SILENCE_MS,
    SLOW_RETRY_MS,
    STEADY_MS
} from './live.ts'
import { liveState, watchLive } from './live-state.ts'

/** A server's side of each connection the tab opens. */
function server() {
    const opened: {
        signal: AbortSignal
        send(text: string): void
        hello(): void
        end(): void
    }[] = []
    const answers: (Response | Error)[] = []
    const open = vi.fn(async (signal: AbortSignal) => {
        const answer = answers.shift()
        if (answer instanceof Error) throw answer
        if (answer) return answer

        const encoder = new TextEncoder()
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const body = new ReadableStream<Uint8Array>({
            start: (given) => {
                controller = given
            }
        })
        signal.addEventListener('abort', () => controller.error(new Error('aborted')))
        const send = (text: string) => controller.enqueue(encoder.encode(text))
        opened.push({
            signal,
            send,
            hello: () => send('data: {"kind":"hello"}\n\n'),
            end: () => controller.close()
        })

        return new Response(body, { status: 200 })
    })

    return { open, opened, answers, last: () => opened.at(-1) as (typeof opened)[number] }
}

const settle = () => vi.advanceTimersByTimeAsync(0)
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms)

let stop: (() => void) | undefined

function follow(far = server()) {
    const ports = {
        open: far.open,
        heard: vi.fn<(event: LiveEvent) => void>(),
        refused: vi.fn(),
        random: () => 0
    }
    stop = followChanges(ports)

    return { ...far, ...ports }
}

/** As the browser says it, and tells of the change. */
function put(object: object, name: string, value: unknown, on: EventTarget, event: string) {
    Object.defineProperty(object, name, { configurable: true, get: () => value })
    on.dispatchEvent(new Event(event))
}
const visibility = (value: 'hidden' | 'visible') =>
    put(document, 'visibilityState', value, document, 'visibilitychange')
const network = (online: boolean) => put(navigator, 'onLine', online, window, online ? 'online' : 'offline')

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
    stop?.()
    stop = undefined
    visibility('visible')
    network(true)
    vi.useRealTimers()
})

describe('the stream of a tab', () => {
    it('is live once the server says hello, and passes on what it tells, cut anywhere', async () => {
        const tab = follow()
        await settle()
        expect(liveState()).toBe('off')

        tab.last().hello()
        tab.last().send(': ping\n\ndata: {"kind":"config",')
        tab.last().send('"projectId":"p1"}\n\ndata: {"kind":"reset"}\n\n')
        await settle()

        expect(liveState()).toBe('live')
        expect(tab.heard.mock.calls.map(([event]) => event)).toEqual([
            { kind: 'hello' },
            { kind: 'config', projectId: 'p1' },
            { kind: 'reset' }
        ])
    })

    it('tries again after 1, 2 and 4 seconds and then each minute, and says so only then', async () => {
        const far = server()
        far.answers.push(...Array.from({ length: 6 }, () => new Error('no network')))
        const said: string[] = []
        const unwatch = watchLive(() => said.push(liveState()))
        const tab = follow(far)
        await settle()

        for (const [at, wait] of RETRY_MS.entries()) {
            expect(liveState()).toBe('off')
            await later(wait - 1)
            expect(tab.open).toHaveBeenCalledTimes(at + 1)
            await later(1)
            expect(tab.open).toHaveBeenCalledTimes(at + 2)
        }
        expect(liveState()).toBe('down')
        await later(SLOW_RETRY_MS)
        expect(tab.open).toHaveBeenCalledTimes(5)
        expect(said).toEqual(['down'])
        unwatch()
    })

    it('stays as it was while a dropped stream is likely to be back, and says so when it is not', async () => {
        const tab = follow()
        await settle()
        tab.last().hello()
        await later(STEADY_MS)
        tab.answers.push(...Array.from({ length: 3 }, () => new Error('the server is restarting')))

        tab.last().end()
        await settle()

        // Nothing is said, and nothing is to be read or asked sooner, through the first tries.
        for (const wait of RETRY_MS) {
            expect(liveState()).toBe('live')
            await later(wait)
        }
        expect(liveState()).toBe('down')
        expect(tab.heard).toHaveBeenCalledOnce()

        await later(SLOW_RETRY_MS)
        tab.last().hello()
        await settle()
        expect(liveState()).toBe('live')
        expect(tab.heard).toHaveBeenCalledTimes(2)
    })

    it('waits longer each time for a stream that ends as soon as it has said hello', async () => {
        const tab = follow()
        await settle()

        for (const [at, wait] of RETRY_MS.entries()) {
            tab.last().hello()
            tab.last().end()
            await later(wait - 1)
            expect(tab.opened).toHaveLength(at + 1)
            await later(1)
            expect(tab.opened).toHaveLength(at + 2)
        }
        tab.last().hello()
        tab.last().end()
        await settle()
        expect(liveState()).toBe('down')
        await later(SLOW_RETRY_MS - 1)
        expect(tab.opened).toHaveLength(4)

        // One that has lasted has worked: the next loss is a first one.
        await later(1)
        tab.last().hello()
        await later(STEADY_MS)
        tab.last().end()
        await later(RETRY_MS[0])
        expect(tab.opened).toHaveLength(6)
    })

    it('backs off from a server that ends each stream at the limit of its check', async () => {
        const tab = follow()
        await settle()

        for (const wait of [...RETRY_MS, SLOW_RETRY_MS]) {
            const opened = tab.opened.length
            tab.last().hello()
            await later(10_050)
            tab.last().end()
            await later(wait - 1)
            expect(tab.opened).toHaveLength(opened)
            await later(1)
            expect(tab.opened).toHaveLength(opened + 1)
        }
        expect(liveState()).toBe('down')
    })

    it.each([
        ['seconds', () => '90', 90_000],
        ['a date', () => new Date(Date.now() + 90_000).toUTCString(), 90_000],
        ['a date long off', () => new Date(Date.now() + 86_400_000).toUTCString(), MAX_ASKED_MS],
        ['more seconds than a timer holds', () => '3000000000', MAX_ASKED_MS],
        ['a date gone by', () => new Date(Date.now() - 60_000).toUTCString(), RETRY_MS[0]],
        ['neither', () => 'soon', RETRY_MS[0]],
        ['less than the usual wait', () => '0', RETRY_MS[0]]
    ])('waits as asked by %s, never at once and never for hours', async (_, after, wait) => {
        const far = server()
        // Whole seconds are all a date can say.
        vi.setSystemTime(new Date('2026-12-30T09:00:00.000Z'))
        far.answers.push(new Response(null, { status: 503, headers: { 'retry-after': after() } }))
        const tab = follow(far)

        await later(wait - 1)
        expect(tab.open).toHaveBeenCalledTimes(1)
        await later(1)
        expect(tab.open).toHaveBeenCalledTimes(2)
    })

    it('says so at once when the next try is far off, live a moment ago though it was', async () => {
        const tab = follow()
        await settle()
        tab.last().hello()
        await settle()
        tab.answers.push(new Response(null, { status: 503, headers: { 'retry-after': '300' } }))

        tab.last().end()
        await settle()
        expect(liveState()).toBe('live')
        await later(RETRY_MS[0])

        expect(liveState()).toBe('down')
    })

    it('still says it after the tab was away, until the server is heard', async () => {
        const far = server()
        far.answers.push(...Array.from({ length: 6 }, () => new Error('the server is down')))
        const tab = follow(far)
        await later(QUICK_MS)
        expect(liveState()).toBe('down')

        visibility('hidden')
        visibility('visible')
        expect(liveState()).toBe('down')
        await settle()
        expect(liveState()).toBe('down')

        await later(RETRY_MS[0])
        expect(liveState()).toBe('down')
        await later(RETRY_MS[1])
        tab.last().hello()
        await settle()
        expect(liveState()).toBe('live')
    })

    it('takes a silent connection for dead, a heartbeat for life', async () => {
        const tab = follow()
        await settle()
        tab.last().hello()
        await later(SILENCE_MS - 1)
        tab.last().send(': ping\n\n')
        await later(SILENCE_MS - 1)
        expect(liveState()).toBe('live')

        await later(1)

        // This long without a word is no short drop: said at once, unlike one.
        expect(tab.last().signal.aborted).toBe(true)
        expect(liveState()).toBe('off')
    })

    it('has the session checked when refused, and waits as asked when there are too many', async () => {
        const far = server()
        far.answers.push(
            new Response(null, { status: 401 }),
            new Response(null, { status: 429, headers: { 'retry-after': '90' } })
        )
        const tab = follow(far)
        await settle()
        expect(tab.refused).toHaveBeenCalledOnce()

        await later(RETRY_MS[0])
        expect(liveState()).toBe('down')
        await later(89_999)
        expect(tab.open).toHaveBeenCalledTimes(2)
        await later(1)
        expect(tab.open).toHaveBeenCalledTimes(3)
    })

    it('holds nothing while the tab is hidden, and opens anew when it is shown', async () => {
        const tab = follow()
        await settle()
        tab.last().hello()
        await settle()

        visibility('hidden')

        expect(tab.last().signal.aborted).toBe(true)
        expect(liveState()).toBe('off')
        expect(vi.getTimerCount()).toBe(0)

        visibility('visible')
        await settle()
        expect(tab.opened).toHaveLength(2)
    })

    it('says offline at once, and connects when the network is back', async () => {
        const tab = follow()
        await settle()

        network(false)
        expect(liveState()).toBe('offline')
        expect(vi.getTimerCount()).toBe(0)

        network(true)
        // Said no more while it is being reached.
        expect(liveState()).toBe('off')
        await settle()
        tab.last().hello()
        await settle()
        expect(liveState()).toBe('live')
    })

    it('opens nothing in a tab that starts hidden', async () => {
        visibility('hidden')
        const tab = follow()
        await later(SLOW_RETRY_MS)

        expect(tab.open).not.toHaveBeenCalled()
        expect(liveState()).toBe('off')
    })

    it('leaves nothing behind when let go', async () => {
        const tab = follow()
        await settle()
        tab.last().hello()
        await settle()

        stop?.()

        expect(tab.last().signal.aborted).toBe(true)
        expect(liveState()).toBe('off')
        expect(vi.getTimerCount()).toBe(0)
        visibility('visible')
        expect(tab.opened).toHaveLength(1)
    })
})

describe('gathering what is heard', () => {
    const run = (runId: string): LiveEvent => ({
        kind: 'run',
        runId,
        projectId: 'p1',
        releaseId: 'r1',
        status: 'running'
    })

    it('reads at once for the first, and once more for all that follows within a second', async () => {
        const read = vi.fn(async () => {})
        const reading = gathered(read)

        for (let i = 0; i < 20; i++) reading.push(run(`r${i}`))
        await settle()
        expect(read).toHaveBeenCalledTimes(1)

        await later(GATHER_MS)
        expect(read).toHaveBeenCalledTimes(2)
        expect(read).toHaveBeenLastCalledWith(Array.from({ length: 19 }, (_, i) => run(`r${i + 1}`)))

        await later(GATHER_MS * 5)
        expect(read).toHaveBeenCalledTimes(2)
    })

    it('waits for a slow reading, though not for ever', async () => {
        const read = vi.fn(() => new Promise<void>(() => {}))
        const reading = gathered(read)
        reading.push(run('a'))
        reading.push(run('b'))

        await later(9_999)
        expect(read).toHaveBeenCalledTimes(1)
        await later(1)
        expect(read).toHaveBeenCalledTimes(2)

        reading.stop()
        reading.push(run('c'))
        await later(20_000)
        expect(read).toHaveBeenCalledTimes(2)
    })
})
