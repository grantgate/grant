// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// A project's runs: what each row says, the filters in the address, the empty lists, older runs, and when
// the list is read again.

import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunRow } from '../api.ts'
import {
    alert,
    button,
    container,
    press,
    render,
    scriptedPages,
    server,
    settle,
    waitInAct
} from './project-pages.fixtures.tsx'

scriptedPages()

type Answer = { status: number; body: unknown }

const run = (number: number, patch: Partial<RunRow> = {}): RunRow => ({
    id: `run-${number}`,
    number,
    status: 'succeeded',
    action: { id: 'ship', label: 'Deploy' },
    environment: { id: 'production', name: 'Production' },
    releaseRevision: 1,
    requester: { id: 'u-1', name: 'Alice Moreau' },
    source: 'web',
    createdAt: '2026-12-08T09:00:00.000Z',
    startedAt: '2026-12-08T09:00:10.000Z',
    unstarted: null,
    finishedAt: '2026-12-08T09:02:58.000Z',
    release: { id: 'rel-1', tag: 'v1.2.0', version: '1.2.0' },
    dispatchUncertain: false,
    approvals: { required: 0, recorded: 0 },
    external: null,
    ...patch
})
const runsAre = (items: RunRow[], nextCursor: string | null = null): Answer => ({
    status: 200,
    body: { items, nextCursor }
})
const failed = (status: number, detail: string): Answer => ({ status, body: { code: 'refused', detail } })

/** What the list answers, by the query it is asked with, and the queries it was asked. */
const api = { answer: (_query: URLSearchParams): Answer => runsAre([]), reads: [] as string[] }

beforeEach(() => {
    api.answer = () => runsAre([])
    api.reads = []
    server.published = {
        revisionId: 'r-1',
        number: 1,
        publishedAt: '2026-12-01T00:00:00.000Z',
        document: {
            project: { name: 'Web shop' },
            environments: [
                { id: 'staging', name: 'Staging', order: 1, color: 'yellow' },
                { id: 'production', name: 'Production', order: 2, color: 'orange', protected: true }
            ],
            actions: [{ id: 'ship', label: 'Deploy' }]
        }
    }

    const rest = globalThis.fetch
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            if (!url.startsWith('/api/v1/runs?')) return rest(url, init)

            const query = new URL(url, 'https://grant.test').searchParams
            api.reads.push(query.toString())
            const { status, body } = api.answer(query)

            return new Response(JSON.stringify(body), { status })
        })
    )
})

const open = (search = '') => render(`/projects/web/runs${search}`)
const rows = () => [...container.querySelectorAll('tbody tr')]
const cells = (row: number) => [...(rows()[row]?.children ?? [])].map((cell) => cell.textContent)
const pick = (label: string) =>
    [...container.querySelectorAll('search label')]
        .find((each) => each.querySelector('span')?.textContent === label)
        ?.querySelector('select') as HTMLSelectElement

async function choose(label: string, value: string) {
    await act(async () => {
        const select = pick(label)
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}

describe('the runs of a project', () => {
    it('says of each run what ran where, how it went, who asked from where and how long it took', async () => {
        api.answer = () =>
            runsAre([
                run(3, {
                    status: 'awaiting_approval',
                    startedAt: null,
                    unstarted: 'not_yet',
                    finishedAt: null,
                    source: 'chat'
                }),
                run(2, {
                    status: 'rejected',
                    startedAt: null,
                    unstarted: 'never',
                    requester: { id: 'token:0000-9f3c', name: null },
                    source: 'api',
                    environment: { id: 'gone', name: 'Old place' },
                    release: { id: 'rel-0', tag: null, version: null }
                }),
                run(1, { environment: null, requester: { id: 'u-9', name: null } })
            ])
        await open()

        expect(container.querySelector('h1')?.textContent).toBe('Runs of Web shop')
        expect(cells(0).slice(0, 5)).toEqual([
            '#3 Deploy',
            'v1.2.0',
            'Production, protected',
            'Awaiting approval',
            'AMAlice Moreaufrom Chat'
        ])
        expect(cells(0)[6]).toBe('Not yet')
        expect(cells(1).slice(1, 5)).toEqual([
            'Not kept',
            'Old place',
            'Rejected',
            'CTCI token ·9f3c, id ending 9f3cfrom API'
        ])
        expect(rows()[1]?.querySelector('.who__name')?.getAttribute('title')).toBe('token:0000-9f3c')
        expect(cells(1)[6]).toBe('Never ran')
        expect(cells(2)[2]).toBe('No environment')
        expect(cells(2)[4]).toBe('SSomeone ·u-9, id ending u-9from Web')
        expect(cells(2)[6]).toBe('2m 48s')

        // A place the configuration no longer has is named without a flag, which would say it is unprotected.
        const flags = [...container.querySelectorAll('tbody .flag')]
        expect(flags.map((flag) => flag.getAttribute('data-place'))).toEqual(['orange'])
        expect(container.querySelector('thead')?.textContent).toContain('Asked')
        expect(rows()[0]?.querySelector('a')?.getAttribute('href')).toBe('/projects/web/runs/3')
        expect(rows()[1]?.querySelector('a')?.getAttribute('href')).toBe('/projects/web/runs/2')
        expect(api.reads).toEqual(['projectId=web'])
    })

    it('says of a run with no start time what the server says of it, and times none it never saw', async () => {
        const unsent = { startedAt: null, finishedAt: null }
        api.answer = () =>
            runsAre([
                run(6, { ...unsent, status: 'cancelled', unstarted: 'never' }),
                run(5, { ...unsent, status: 'cancelled', unstarted: 'not_known' }),
                run(4, { ...unsent, status: 'queued', unstarted: 'not_known', dispatchUncertain: true }),
                run(3, { ...unsent, status: 'queued', unstarted: 'not_yet' }),
                // Sent and never heard of again: both times are the moment it was sent.
                run(2, { finishedAt: '2026-12-08T09:00:10.000Z' }),
                run(1, { status: 'succeeded', finishedAt: null })
            ])
        await open()

        const took = rows().map((_, row) => rows()[row]?.lastElementChild?.firstElementChild)
        expect(took.map((each) => each?.textContent)).toEqual([
            'Never ran',
            'Not known. The provider may have run it.',
            'Not known. The provider may have run it.',
            'Not yet',
            'Not timed. Grant did not see it run.',
            'Not known'
        ])
        expect(took[2]?.getAttribute('title')).toBe('The provider may have run it')
    })

    it('shows no place as unprotected while the configuration is read', async () => {
        api.answer = () => runsAre([run(1)])
        let answer = () => {}
        server.holdConfigGet = new Promise<void>((resolve) => {
            answer = resolve
        })
        await open()
        expect(cells(0)[2]).toBe('Reading')
        await waitInAct(() => answer())
        await settle()
        expect(cells(0)[2]).toBe('Production, protected')
    })

    it('names a place without a flag when the configuration cannot be read', async () => {
        api.answer = () => runsAre([run(1)])
        server.configFailures = 10
        await open()
        expect(cells(0)[2]).toBe('Production')
        expect(container.querySelector('tbody .flag')).toBeNull()
    })

    it('asks for what the address says, and writes a choice into it', async () => {
        api.answer = () => runsAre([run(1)])
        const router = await open('?status=failed,timed_out&action=ship&place=gone')

        expect(api.reads).toEqual([
            'projectId=web&status=failed%2Ctimed_out&actionId=ship&environmentId=gone'
        ])
        // What the address holds and no choice does is shown as it is.
        const shown = ['Status', 'Action', 'Place'].map(
            (label) => pick(label).selectedOptions[0]?.textContent
        )
        expect(shown).toEqual(['failed, timed_out', 'Deploy', 'gone'])

        await choose('Place', 'staging')
        await choose('Status', '')

        expect(router.state.location.search).toEqual({ action: 'ship', place: 'staging' })
        expect(api.reads.at(-1)).toBe('projectId=web&actionId=ship&environmentId=staging')
    })

    it('says where nothing has run yet where to start', async () => {
        await open()

        expect(container.querySelector('h2')?.textContent).toBe('Nothing has run in this project yet')
        expect(container.querySelector('.empty a')?.getAttribute('href')).toBe('/projects/web/releases')
        expect(container.querySelector('table')).toBeNull()
    })

    it.each([
        ['expired', 'No run matches these filters.', runsAre([])],
        ['nope', 'Change Status, then list again.', failed(422, 'Change Status, then list again.')]
    ])('offers to reset filters that find nothing or are refused (%s)', async (status, said, answer) => {
        api.answer = (query) => (query.has('status') ? answer : runsAre([run(1)]))
        const router = await open(`?status=${status}`)

        expect(container.textContent).toContain(said)
        await press('Reset filters')

        expect(router.state.location.search).toEqual({})
        expect(rows()).toHaveLength(1)
    })

    it('says why the runs cannot be read, and reads again when asked', async () => {
        api.answer = () => failed(500, 'Runs cannot be read now.')
        await open()

        expect(alert()).toContain('Runs cannot be read now.')
        expect(container.querySelector('h2')).toBeNull()
        api.answer = () => runsAre([run(1)])
        await press('Read again')

        expect(rows()).toHaveLength(1)
    })

    it('loads older runs after those shown, and says when they cannot be', async () => {
        api.answer = (query) =>
            query.get('cursor') === 'one'
                ? runsAre([run(1)], 'two')
                : query.has('cursor')
                  ? failed(500, 'Not now.')
                  : runsAre([run(3), run(2)], 'one')
        await open()

        await press('Load older runs')
        expect(rows()).toHaveLength(3)
        await press('Load older runs')
        expect(alert()).toContain('Not now.')
        expect(container.textContent).toContain('So the older runs are not shown.')
        expect(rows()).toHaveLength(3)
    })

    describe('as time passes', () => {
        beforeEach(() => {
            vi.useFakeTimers({ shouldAdvanceTime: true })
        })
        afterEach(() => {
            vi.useRealTimers()
        })

        const pass = async (seconds: number) => {
            await waitInAct(() => vi.advanceTimersByTimeAsync(seconds * 1000))
            await settle()
        }

        it.each([
            ['running', 5],
            ['awaiting_approval', 15]
        ] as const)(
            'is read again while a run is %s, and no longer once all are over',
            async (status, every) => {
                api.answer = () => runsAre([run(1, { status, finishedAt: null })])
                await open()

                await pass(every - 1)
                expect(api.reads).toHaveLength(1)
                api.answer = () => runsAre([run(1)])
                await pass(1)
                expect(cells(0)[3]).toBe('Succeeded')

                await pass(60)
                expect(api.reads).toHaveLength(2)
            }
        )

        it('counts a running one by the second, and never says it has run for none', async () => {
            // A start a little ahead of this clock, as another machine's may be.
            const startedAt = new Date(Date.now() + 2000).toISOString()
            api.answer = () => runsAre([run(1, { status: 'running', startedAt, finishedAt: null })])
            await open()
            expect(cells(0)[6]).toBe('1s')

            await pass(10)

            expect(cells(0)[6]).toMatch(/^([89]|1[0-2])s$/)
            expect(button('Load older runs')).toBeUndefined()
        })
    })
})
