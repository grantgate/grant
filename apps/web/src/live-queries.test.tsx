// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom

import { InfiniteQueryObserver, QueryClientProvider, QueryObserver, useQuery } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from './api.ts'
import type { LiveEvent } from './live.ts'
import { Live } from './live.tsx'
import { readAgain, type Waiting } from './live-queries.ts'
import { createQueryClient } from './query-client.ts'

const ORG = 'o1'
const projects = [
    { id: 'p1', slug: 'shop', name: 'Shop' },
    { id: 'p2', slug: 'site', name: 'Site' }
]
const KEYS = {
    runs: ['runs', ORG, 'shop', {}],
    otherRuns: ['runs', ORG, 'site', {}],
    run: ['run', ORG, 'P1', '4'],
    releaseRuns: ['release-runs', ORG, 'r1'],
    actions: ['release-actions', ORG, 'ann', 'r1'],
    overview: ['overview', 'running', ORG, 'ann'],
    config: ['config', ORG, 'shop'],
    draft: ['draft', ORG, 'shop'],
    history: ['revision-history', 'ann', ORG, 'shop'],
    elsewhere: ['runs', 'o2', 'shop', {}],
    members: ['members', ORG, 'ann'],
    audit: ['audit', ORG, {}],
    events: ['run-events', ORG, 'x'],
    otherEvents: ['run-events', ORG, 'y'],
    checklist: ['setup-checklist', ORG, 'shop', 'ann'],
    cards: ['card-releases', ORG, 'shop', 'app', 'ready']
}

/** A client with each of them read, and the names of those an event marks to be read again. */
async function marked(...events: LiveEvent[]) {
    const client = createQueryClient()
    client.setQueryData(['projects', ORG], projects)
    for (const key of Object.values(KEYS)) client.setQueryData(key, {})

    await readAgain(client, ORG, events)

    return Object.entries(KEYS)
        .filter(([, key]) => client.getQueryState(key)?.isInvalidated)
        .map(([name]) => name)
}

describe('what an event reads again', () => {
    const activity = ['runs', 'run', 'releaseRuns', 'actions', 'overview']
    const all = [
        'runs',
        'otherRuns',
        'run',
        'releaseRuns',
        'actions',
        'overview',
        'config',
        'draft',
        'history'
    ]
    const about = { projectId: 'p1', releaseId: 'r1' }

    it('reads what shows runs for a run or a release, of its project where the key says one', async () => {
        // The history of a run is read for that run alone, and a first release is a step of the checklist.
        await expect(marked({ kind: 'run', runId: 'x', status: 'running', ...about })).resolves.toEqual([
            ...activity,
            'events',
            'cards'
        ])
        await expect(marked({ kind: 'release', status: 'open', ...about })).resolves.toEqual([
            ...activity,
            'checklist',
            'cards'
        ])
    })

    it('reads the documents too once one is published, and only the draft’s for a draft', async () => {
        await expect(marked({ kind: 'config', projectId: 'p1' })).resolves.toEqual([
            ...activity,
            'config',
            'draft',
            'history',
            'checklist',
            'cards'
        ])
        await expect(marked({ kind: 'draft', projectId: 'p1' })).resolves.toEqual(['draft', 'history'])
    })

    it('reads all that changes can reach after hello or a gap, of this organization only', async () => {
        await expect(marked({ kind: 'hello' })).resolves.toEqual([...all, 'checklist', 'cards'])
        await expect(marked({ kind: 'reset' })).resolves.toEqual([...all, 'checklist', 'cards'])
    })

    it('reads nothing of a release it last saw in another project', async () => {
        const client = createQueryClient()
        client.setQueryData(['projects', ORG], projects)
        const keys = [KEYS.releaseRuns, KEYS.actions, ['release', ORG, 'r1']]
        for (const key of keys) client.setQueryData(key, {})
        client.setQueryData(['release', ORG, 'r1'], { project: { id: 'p2' } })

        await readAgain(client, ORG, [{ kind: 'run', runId: 'x', status: 'running', ...about }])

        expect(keys.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([false, false, false])
    })

    it('reads a list kept under a name no project has, as after a rename', async () => {
        const client = createQueryClient()
        client.setQueryData(['projects', ORG], projects)
        client.setQueryData(['runs', ORG, 'shop-renamed', {}], {})

        await readAgain(client, ORG, [{ kind: 'run', runId: 'x', status: 'running', ...about }])

        expect(client.getQueryState(['runs', ORG, 'shop-renamed', {}])?.isInvalidated).toBe(true)
    })

    it('reads every project’s for one it does not know', async () => {
        await expect(marked({ kind: 'draft', projectId: 'new' })).resolves.toEqual(['draft', 'history'])
    })

    it('asks once more for a first read that was under way', async () => {
        const client = createQueryClient()
        const answers: ((value: string) => void)[] = []
        const observer = new QueryObserver(client, {
            queryKey: KEYS.runs,
            queryFn: () => new Promise<string>((resolve) => answers.push(resolve))
        })
        const leave = observer.subscribe(() => {})

        const read = readAgain(client, ORG, [{ kind: 'hello' }])
        answers[0]?.('read before the stream was open')
        await vi.waitFor(() => expect(answers).toHaveLength(2))
        answers[1]?.('read since')
        await read

        expect(client.getQueryData(KEYS.runs)).toBe('read since')
        leave()
    })

    it('leaves what waits as the server asked, and what it refused', async () => {
        const client = createQueryClient()
        const failed = async (key: unknown[], status: number, code: string) => {
            const error = new ApiError(status, code, 'No')
            await client
                .fetchQuery({ queryKey: key, queryFn: () => Promise.reject(error), retry: false })
                .catch(() => {})
            client.getQueryCache().find({ queryKey: key })?.setState({ isInvalidated: false })
        }
        await failed(KEYS.runs, 429, 'rate_limited')
        await failed(KEYS.releaseRuns, 404, 'not_found')

        await readAgain(client, ORG, [{ kind: 'reset' }])

        expect(client.getQueryState(KEYS.runs)?.isInvalidated).toBe(false)
        expect(client.getQueryState(KEYS.releaseRuns)?.isInvalidated).toBe(false)
    })
})

interface Row {
    id: string
    status: string
}

/** A list of runs on screen, newest first and two to a page, asked for as the server pages them. */
async function longList(pages: number, loaded = pages) {
    const rows = Array.from(
        { length: pages * 2 },
        (_, at): Row => ({ id: `${pages * 2 - at}`, status: 'run' })
    )
    const asked: (string | null)[] = []
    let held: Promise<void> | undefined
    const client = createQueryClient()
    const observer = new InfiniteQueryObserver(client, {
        queryKey: KEYS.runs,
        queryFn: async ({ pageParam }) => {
            asked.push(pageParam)
            await held
            const from = pageParam === null ? 0 : rows.findIndex(({ id }) => id === pageParam) + 1
            const items = rows.slice(from, from + 2).map((row) => ({ ...row }))

            return { items, nextCursor: from + 2 < rows.length ? (items.at(-1) as Row).id : null }
        },
        initialPageParam: null as string | null,
        getNextPageParam: (page) => page.nextCursor,
        staleTime: Number.POSITIVE_INFINITY
    })
    const leave = observer.subscribe(() => {})
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBeDefined())
    for (let page = 1; page < loaded; page++) await observer.fetchNextPage()
    asked.length = 0

    return {
        client,
        observer,
        rows,
        asked,
        /** Keeps answers back until the returned function is called. */
        hold() {
            let release = () => {}
            held = new Promise<void>((resolve) => (release = resolve))

            return release
        },
        shown: () =>
            observer
                .getCurrentResult()
                .data?.pages.flatMap((page) => page.items.map(({ id, status }) => `${id} ${status}`)),
        leave
    }
}

const ran = (runId: string): LiveEvent => ({
    kind: 'run',
    runId,
    projectId: 'p1',
    releaseId: 'r1',
    status: 'succeeded'
})

describe('a list with older pages loaded', () => {
    afterEach(() => vi.useRealTimers())
    const later = (ms: number) => vi.advanceTimersByTimeAsync(ms)

    it('is read whole, and no sooner than a second a page after it was last read', async () => {
        const list = await longList(3)
        vi.useFakeTimers()
        ;(list.rows[3] as Row).status = 'done'

        const waiting: Waiting = new Map()
        await readAgain(list.client, ORG, [ran('3')], waiting)
        await later(1000)
        await readAgain(list.client, ORG, [ran('3')], waiting)
        await later(1900)
        expect(list.asked).toEqual([])

        await later(200)
        // Once, for both.
        expect(list.asked).toEqual([null, '5', '3'])
        expect(list.shown()).toEqual(['6 run', '5 run', '4 run', '3 done', '2 run', '1 run'])

        // Long enough after the last read, it is read at once.
        list.asked.length = 0
        await later(3000)
        await readAgain(list.client, ORG, [ran('3')], waiting)
        await later(0)
        expect(list.asked).toEqual([null, '5', '3'])
        list.leave()
    })

    it('follows a read under way, and neither cuts it off nor takes it for its own', async () => {
        const list = await longList(3, 2)
        vi.useFakeTimers()
        await later(5000)
        const release = list.hold()
        const more = list.observer.fetchNextPage()

        await readAgain(list.client, ORG, [ran('6')], new Map())
        ;(list.rows[0] as Row).status = 'done'
        release()
        await more
        expect(list.shown()).toHaveLength(6)

        await later(6000)
        expect(list.shown()?.[0]).toBe('6 done')
        expect(list.shown()).toHaveLength(6)
        list.leave()
    })

    it('is read again after a “Load more” that took the place of its reading', async () => {
        const list = await longList(3, 2)
        vi.useFakeTimers()
        await later(5000)
        ;(list.rows[0] as Row).status = 'done'
        const release = list.hold()
        await readAgain(list.client, ORG, [ran('6')], new Map())

        const more = list.observer.fetchNextPage()
        release()
        await more
        expect(list.shown()).toHaveLength(6)

        await later(6000)
        expect(list.shown()?.[0]).toBe('6 done')
        // Once, and no more after it.
        const asked = list.asked.length
        await later(20_000)
        expect(list.asked).toHaveLength(asked)
        list.leave()
    })

    it('has one reading waiting, however much is told', async () => {
        const list = await longList(3)
        vi.useFakeTimers()
        const waiting: Waiting = new Map()
        const timers = vi.getTimerCount()

        for (const id of ['3', '4', '5']) await readAgain(list.client, ORG, [ran(id)], waiting)

        expect(vi.getTimerCount() - timers).toBe(1)
        list.leave()
    })

    it('waits its turn after a read that failed too', async () => {
        const list = await longList(3)
        vi.useFakeTimers()
        await later(5000)
        list.client.getQueryCache().find({ queryKey: KEYS.runs })?.setState({ errorUpdatedAt: Date.now() })

        await readAgain(list.client, ORG, [ran('3')], new Map())

        expect(list.asked).toEqual([])
        list.leave()
    })

    it('is only marked when it is not on screen', async () => {
        const list = await longList(3)
        list.leave()
        const waiting: Waiting = new Map()

        await readAgain(list.client, ORG, [ran('3')], waiting)

        expect(list.asked).toEqual([])
        expect(waiting.size).toBe(0)
        expect(list.client.getQueryState(KEYS.runs)?.isInvalidated).toBe(true)
    })

    it.each([
        ['a run', ran('1')],
        ['a publish', { kind: 'config', projectId: 'p1' } as LiveEvent]
    ])('lets “Load more” finish when %s is told while the first one loads', async (_, event) => {
        const list = await longList(3, 1)
        const release = list.hold()
        const more = list.observer.fetchNextPage()

        const read = readAgain(list.client, ORG, [event])
        release()
        await Promise.all([more, read])

        // The next page, and then both again: what was under way had left before the change.
        expect(list.shown()).toHaveLength(4)
        expect(list.asked).toEqual(['5', null, '5'])
        list.leave()
    })
})

/** Rows of a list as a server keeps them: newest first by `at`, and of them what a filter lets through. */
interface Kept {
    id: string
    at: number
    status: 'open' | 'done'
}

/** The same numbers on every run. */
function numbers(seed: number) {
    let state = seed

    return (below: number) => {
        state = (state * 48_271) % 2_147_483_647

        return state % below
    }
}

describe('a long list against one read afresh', () => {
    afterEach(() => vi.useRealTimers())

    it('shows the same, whatever was added, changed, moved or removed', async () => {
        vi.useFakeTimers()
        const next = numbers(20_261_230)
        const wrong: string[] = []

        for (let trial = 0; trial < 150; trial++) {
            const filtered = trial % 2 === 0
            let made = 0
            const add = (at: number): Kept => ({ id: `${++made}`, at, status: next(3) ? 'open' : 'done' })
            const rows = Array.from({ length: 4 + next(14) }, (_, i) => add(i * 10))
            /** Three rows after the cursor, which is the `at` of the last row before them. */
            const page = (after: number | null) => {
                const all = rows
                    .filter((row) => !filtered || row.status === 'open')
                    .filter((row) => after === null || row.at < after)
                    .sort((a, b) => b.at - a.at)
                const items = all.slice(0, 3).map(({ id, status }) => ({ id, status }))
                const last = all[2]

                return { items, nextCursor: all.length > 3 && last ? last.at : null }
            }
            const client = createQueryClient()
            const observer = new InfiniteQueryObserver(client, {
                queryKey: KEYS.runs,
                queryFn: async ({ pageParam }) => page(pageParam),
                initialPageParam: null as number | null,
                getNextPageParam: (read) => read.nextCursor,
                staleTime: Number.POSITIVE_INFINITY
            })
            const leave = observer.subscribe(() => {})
            await vi.advanceTimersByTimeAsync(0)
            for (let more = next(4); more > 0 && observer.getCurrentResult().hasNextPage; more--) {
                await observer.fetchNextPage()
            }
            const loaded = observer.getCurrentResult().data?.pages.length ?? 0

            const told: LiveEvent[] = []
            for (let change = 1 + next(6); change > 0; change--) {
                const row = rows[next(rows.length)]
                const what = next(4)
                if (what === 0 || !row) {
                    const added = add(1000 + made * 10)
                    rows.push(added)
                    told.push(ran(added.id))
                    continue
                }
                if (what === 1) row.status = row.status === 'open' ? 'done' : 'open'
                else if (what === 2) row.at = next(2000) + 0.5
                else rows.splice(rows.indexOf(row), 1)
                told.push(ran(row.id))
            }
            const waiting: Waiting = new Map()
            await readAgain(client, ORG, told, waiting)
            await vi.advanceTimersByTimeAsync(loaded * 1000 + 1000)

            const fresh: string[] = []
            let after: number | null = null
            for (let read = 0; read < loaded; read++) {
                const got = page(after)
                fresh.push(...got.items.map((row) => `${row.id} ${row.status}`))
                after = got.nextCursor
                if (after === null) break
            }
            const shown = observer
                .getCurrentResult()
                .data?.pages.flatMap((each) => each.items.map((row) => `${row.id} ${row.status}`))
            if (shown?.join() !== fresh.join()) wrong.push(`trial ${trial}: ${shown} for ${fresh}`)
            leave()
            client.clear()
        }

        expect(wrong).toEqual([])
    })
})

/** A page with the runs on screen. */
function Page({ read }: { read: () => Promise<unknown> }) {
    useQuery({ queryKey: ['runs', ORG, 'shop'], queryFn: read, staleTime: Number.POSITIVE_INFINITY })
    return null
}

describe('the stream beside the pages', () => {
    let container: HTMLElement
    let root: Root

    beforeEach(() => {
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
        container = document.body.appendChild(document.createElement('div'))
        root = createRoot(container)
    })

    afterEach(async () => {
        await act(async () => root.unmount())
        container.remove()
        vi.unstubAllGlobals()
    })

    it('opens for the person and organization, reads on hello, and closes with them', async () => {
        let signal: AbortSignal | undefined
        const fetched = vi.fn(async (_url: string, init: RequestInit) => {
            signal = init.signal as AbortSignal

            return new Response(
                new ReadableStream({
                    start: (controller) =>
                        controller.enqueue(new TextEncoder().encode('data: {"kind":"hello"}\n\n'))
                })
            )
        })
        vi.stubGlobal('fetch', fetched)
        const client = createQueryClient()
        const read = vi.fn(async () => [])
        const tree = (
            <QueryClientProvider client={client}>
                <Live />
                <Page read={read} />
            </QueryClientProvider>
        )

        await act(async () => root.render(tree))
        // Nobody is known to be signed in yet, and the stream asks nothing about it.
        expect(fetched).not.toHaveBeenCalled()
        await act(async () => {
            client.setQueryData(['me'], { user: { id: 'ann' }, workingOrganizationId: ORG })
        })
        await act(() => vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2)))

        expect(fetched).toHaveBeenCalledWith('/api/v1/events', {
            signal,
            headers: { 'x-grant-organization': ORG, 'x-grant-viewer': 'ann' }
        })
        await act(async () => root.render(<span />))
        expect(signal?.aborted).toBe(true)
    })

    /** The component signed in, with a page beside it, over streams the test speaks on. */
    async function beside(answer?: Response) {
        const streams: ReadableStreamDefaultController<Uint8Array>[] = []
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => {
                if (answer) return answer

                return new Response(
                    new ReadableStream({ start: (controller) => void streams.push(controller) })
                )
            })
        )
        const client = createQueryClient()
        client.setQueryData(['me'], { user: { id: 'ann' }, workingOrganizationId: ORG })
        const read = vi.fn(async () => [])
        const draw = (live: boolean) =>
            act(async () =>
                root.render(
                    <QueryClientProvider client={client}>
                        {live && <Live />}
                        <Page read={read} />
                    </QueryClientProvider>
                )
            )
        await draw(true)
        const send = (...events: LiveEvent[]) =>
            act(async () => {
                for (const event of events) {
                    streams.at(-1)?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
                }
            })

        return { client, read, draw, send, streams }
    }
    const pass = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))

    it('reads nothing when the stream drops, and all of it once the stream is back', async () => {
        const tab = await beside()
        await tab.send({ kind: 'hello' })
        await act(() => vi.waitFor(() => expect(tab.read).toHaveBeenCalledTimes(2)))

        await act(async () => tab.streams[0]?.close())
        await pass(100)
        expect(tab.read).toHaveBeenCalledTimes(2)

        await act(() => vi.waitFor(() => expect(tab.streams).toHaveLength(2), { timeout: 3000 }))
        expect(tab.read).toHaveBeenCalledTimes(2)
        await tab.send({ kind: 'hello' })
        await act(() => vi.waitFor(() => expect(tab.read).toHaveBeenCalledTimes(3), { timeout: 3000 }))
    })

    it('has the session checked when the stream is refused', async () => {
        const tab = await beside(new Response(null, { status: 401 }))

        await act(() => vi.waitFor(() => expect(tab.client.getQueryState(['me'])?.isInvalidated).toBe(true)))
    })

    it('drops the readings of long lists that wait their turn when it goes', async () => {
        const tab = await beside()
        await tab.send({ kind: 'hello' })
        const asked: unknown[] = []
        const observer = new InfiniteQueryObserver(tab.client, {
            queryKey: ['releases', ORG, 'shop'],
            queryFn: async ({ pageParam }) => {
                asked.push(pageParam)
                return { nextCursor: pageParam + 1 }
            },
            initialPageParam: 0,
            getNextPageParam: (page) => page.nextCursor,
            staleTime: Number.POSITIVE_INFINITY
        })
        const leave = observer.subscribe(() => {})
        await act(() => vi.waitFor(() => expect(asked).toHaveLength(1)))
        await act(async () => void (await observer.fetchNextPage()))

        // Two pages, read a moment ago: the reading for this waits two seconds. Gathered first, after one.
        await tab.send({ kind: 'run', runId: 'x', releaseId: 'r', projectId: 'p1', status: 'running' })
        await pass(1200)
        expect(asked).toHaveLength(2)
        await tab.draw(false)
        await pass(1500)

        expect(asked).toHaveLength(2)
        leave()
    })

    it('reads nothing more once it is gone, whatever was still waiting', async () => {
        const tab = await beside()
        // The first is read at once, and the second waits its turn.
        await tab.send({ kind: 'hello' }, { kind: 'reset' })
        await act(() => vi.waitFor(() => expect(tab.read).toHaveBeenCalledTimes(2)))

        await tab.draw(false)
        await pass(1200)

        expect(tab.read).toHaveBeenCalledTimes(2)
    })
})
