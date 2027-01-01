// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// A project's runs: what each row says, the filters in the address, the empty lists, older runs, and when
// the list is read again.

import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunRow } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
import {
    alert,
    button,
    container,
    press,
    queries,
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
const api = {
    answer: (_query: URLSearchParams): Answer => runsAre([]),
    reads: [] as string[],
    /** Who asked, as the server lists them. */
    asked: { status: 200, body: {} } as Answer
}

beforeEach(() => {
    api.answer = () => runsAre([])
    api.reads = []
    const items = [
        { id: 'u-1', name: 'Alex' },
        { id: 'u-2', name: 'Alex' },
        { id: 'token:0000-9f3c', name: null }
    ]
    api.asked = { status: 200, body: { requesters: { items, more: false } } }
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
            if (url === '/api/v1/projects/web/runs/filters') {
                return new Response(JSON.stringify(api.asked.body), { status: api.asked.status })
            }
            if (!url.startsWith('/api/v1/runs?')) return rest(url, init)

            const query = new URL(url, 'https://grant.test').searchParams
            api.reads.push(query.toString())
            const { status, body } = api.answer(query)

            return new Response(JSON.stringify(body), { status })
        })
    )
})

afterEach(async () => {
    await chooseLocale('en', false)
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

    const asked = () => new URLSearchParams(api.reads.at(-1))
    const options = (label: string) => [...pick(label).options].map((option) => option.textContent)
    const day = (label: string) =>
        [...container.querySelectorAll('search label')]
            .find((each) => each.firstElementChild?.textContent === label)
            ?.querySelector('input') as HTMLInputElement
    /** As a browser says a field changed, which React only hears of a value set past its own. */
    const enter = async (field: HTMLInputElement, value: string) => {
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value)
            field.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await settle()
    }

    it('narrows by who asked, told apart where names do not, and by where from', async () => {
        await open()

        expect(options('Who')).toEqual(['Any', 'Alex ·u-1', 'Alex ·u-2', 'CI token ·9f3c'])
        expect(options('From')).toEqual(['Any', 'Web', 'Chat', 'API', 'Agent'])
        await choose('Who', 'u-2')
        await choose('From', 'chat')
        expect(Object.fromEntries(asked())).toMatchObject({ requester: 'u-2', source: 'chat' })
    })

    it('asks for whole days of the reader’s calendar, and writes the day into the address', async () => {
        const router = await open()
        await enter(day('Since'), '2026-12-01')
        await enter(day('Until'), '2026-12-03')

        expect(asked().get('since')).toBe(new Date(2026, 11, 1).toISOString())
        expect(asked().get('until')).toBe(new Date(2026, 11, 4).toISOString())
        expect(router.state.location.searchStr).toBe('?since=2026-12-01&until=2026-12-03')
        expect(day('Since').max).toBe('2026-12-03')
        expect(day('Until').min).toBe('2026-12-01')

        // A year half typed is not asked for.
        const reads = api.reads.length
        await enter(day('Since'), '0002-12-01')
        expect(api.reads).toHaveLength(reads)
        await enter(day('Since'), '')
        expect(asked().has('since')).toBe(false)
    })

    it('shows what the address has of a requester not listed and of a time written out', async () => {
        await open('?who=u-9999&since=2026-12-01T10:00:00Z')

        expect(pick('Who').selectedOptions[0]?.textContent).toBe('Someone ·9999')
        expect(day('Since').type).toBe('text')
        expect(day('Since').value).toBe('2026-12-01T10:00:00Z')
        expect(asked().get('since')).toBe('2026-12-01T10:00:00Z')
    })

    it('names a requester not listed as the runs do', async () => {
        api.answer = () => runsAre([run(1, { requester: { id: 'u-9999', name: 'Zoe' } })])
        await open('?who=u-9999')

        expect(pick('Who').selectedOptions[0]?.textContent).toBe('Zoe')
    })

    it.each(['2026-02-31', '2026-13-05', '0050-01-01', '20261-01-01'])(
        'makes no other day of %s: it is shown as text, and sent as written',
        async (written) => {
            await open(`?until=${written}`)

            expect(asked().get('until')).toBe(written)
            expect(day('Until').type).toBe('text')
            expect(day('Until').value).toBe(written)
        }
    )

    it('puts a half typed year back on leaving the field, and applies an old day', async () => {
        await open('?since=2026-12-01')
        await act(async () => day('Since').focus())
        await enter(day('Since'), '0002-12-01')
        await act(async () => day('Since').blur())
        await settle()
        expect(day('Since').value).toBe('2026-12-01')
        expect(asked().get('since')).toBe(new Date(2026, 11, 1).toISOString())

        await enter(day('Since'), '1999-05-05')
        expect(asked().get('since')).toBe(new Date(1999, 4, 5).toISOString())
    })

    it('applies a written out time on Enter or on leaving, and keeps the field as it is till then', async () => {
        const router = await open('?since=2026-12-01T10:00:00Z')
        const field = day('Since')
        await act(async () => field.focus())
        const reads = api.reads.length
        await enter(field, '2026-12-02')
        expect(api.reads).toHaveLength(reads)

        await act(async () => {
            field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        })
        await settle()
        expect(router.state.location.searchStr).toBe('?since=2026-12-02')
        expect(field.type).toBe('text')
        await act(async () => field.blur())
        expect(field.type).toBe('date')
    })

    it('says of days the wrong way round which fields they are', async () => {
        api.answer = () => failed(422, 'Change Since (Must not be later than until), then list again.')
        await open('?since=2026-12-09&until=2026-12-01')

        expect(alert()).toContain('Since is after Until')
        expect(button('Reset filters')).toBeDefined()
    })

    it('says above the bar how much is chosen, and resets it from there', async () => {
        const router = await open('?status=failed&source=web')

        expect(container.textContent).toContain('2 filters ·')
        await press('Reset filters')
        expect(router.state.location.searchStr).toBe('')
        expect(container.textContent).not.toContain('filters ·')
    })

    it('says that not everyone who asked is listed', async () => {
        api.asked = { status: 200, body: { requesters: { items: [], more: true } } }
        await open()

        expect(options('Who')).toEqual(['Any', 'Not everyone who asked is listed'])
    })

    it('lists the runs all the same where who asked cannot be read, says so and reads again', async () => {
        const listed = api.asked
        api.asked = failed(500, 'Not now.')
        api.answer = () => runsAre([run(1)])
        await open()

        expect(rows()).toHaveLength(1)
        expect(alert()).toContain('Not now.')
        expect(alert()).toContain('So who asked cannot be chosen.')
        api.asked = listed
        await press('Read again')
        expect(options('Who')).toContain('Alex ·u-1')
        expect(container.textContent).not.toContain('Not now.')

        // Read once, the list serves, whatever a later read says.
        api.asked = failed(500, 'Not now.')
        await act(async () => queries.invalidateQueries({ queryKey: ['run-filters'] }))
        await settle()
        expect(container.textContent).not.toContain('cannot be chosen')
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

describe('the runs of a project in Thai', () => {
    it('says the list in Thai and keeps a refusal as it was', async () => {
        await chooseLocale('th')
        api.answer = () => failed(503, 'Down for a moment.')

        await open()

        expect(container.querySelector('h1')?.textContent).toBe('Run ของ Web shop')
        expect(container.querySelector('search')?.getAttribute('aria-label')).toBe('กรอง Run')
        expect(container.textContent).toContain('Down for a moment.')
        expect(button('อ่านอีกครั้ง')).toBeDefined()
    })

    it('says in Thai why a filter is refused, each one named', async () => {
        await chooseLocale('th')
        const detail = 'Change Status (One or more of queued, running, separated by commas), then list again.'
        api.answer = () => ({
            status: 422,
            body: {
                code: 'validation.failed',
                detail,
                words: {
                    detail: [
                        { id: 'filter.change' },
                        { id: 'filter.named', params: { filter: 'status' } },
                        { id: 'run.filter.status', params: { statuses: ['queued', 'running'] } }
                    ]
                }
            }
        })

        await open()

        expect(container.textContent).toContain(
            'แก้ตัวกรองแล้วโหลดรายการใหม่ สถานะ: ต้องเป็นค่าใน queued และ running หนึ่งค่าหรือหลายค่า'
        )
        expect(container.textContent).not.toContain('then list again')
    })

    it('writes the swapped-date error in Thai', async () => {
        await chooseLocale('th')
        api.answer = () => failed(422, 'Change Since (Must not be later than until), then list again.')

        await open('?since=2026-12-09&until=2026-12-01')

        expect(container.textContent).toContain('ตั้งแต่ อยู่หลัง ถึง')
    })
})
