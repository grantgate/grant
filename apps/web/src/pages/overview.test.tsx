// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The overview: what waits for the person, what runs now, and where every release stands.

import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OverviewNeed, OverviewProject, OverviewRun } from '../api.ts'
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

const run = (number: number, over: Partial<OverviewRun> = {}): OverviewRun => ({
    id: `run-${number}`,
    number,
    status: 'succeeded',
    project: { id: 'p-1', slug: 'web', name: 'Web shop' },
    action: { id: 'deploy', label: 'Deploy' },
    environment: { id: 'production', name: 'Production' },
    release: { id: `rel-${number}`, tag: `v${number}`, version: `${number}.0.0` },
    releaseRevision: 1,
    requester: { id: 'u-bob', name: 'Bob' },
    source: 'web',
    createdAt: '2026-12-10T09:00:00.000Z',
    startedAt: '2026-12-10T09:00:05.000Z',
    finishedAt: '2026-12-10T09:01:05.000Z',
    updatedAt: '2026-12-10T09:01:05.000Z',
    expiresAt: null,
    unstarted: null,
    dispatchUncertain: false,
    approvals: { required: 0, recorded: 0 },
    external: null,
    ...over
})

type Env = OverviewProject['environments'][number]
const place = (id: string, name: string, color: string, over: Partial<Env> = {}): Env => ({
    id,
    name,
    color,
    protected: false,
    lastSucceeded: {
        run: { id: `run-${id}`, number: 3, finishedAt: '2026-12-10T09:00:00.000Z' },
        release: { id: `rel-${id}`, tag: `web-${id}`, version: '1.0.0' }
    },
    newest: { id: `run-${id}`, number: 3, status: 'succeeded', createdAt: '2026-12-10T09:00:00.000Z' },
    ...over
})
const project = (slug: string, name: string, environments: Env[] = []): OverviewProject => ({
    id: `p-${slug}`,
    slug,
    name,
    environments
})
const approval = (number: number, over: Partial<OverviewRun> = {}): OverviewNeed => ({
    kind: 'approval',
    since: '2026-12-10T09:00:00.000Z',
    run: run(number, { status: 'awaiting_approval', ...over })
})
const needs = (items: OverviewNeed[], more = false) => {
    server.overviewNeeds = { status: 200, body: { items, more } }
}
const running = (items: OverviewRun[], more = false) => {
    server.overviewRunning = { status: 200, body: { items, more } }
}
const environments = (items: OverviewProject[], nextCursor: string | null = null) => {
    server.overviewEnvironments = { status: 200, body: { items, nextCursor } }
}
const open = () => render('/')
const overviewReads = () =>
    server.requests.map((request) => request.url).filter((url) => url.startsWith('/api/v1/overview'))

describe('the overview', () => {
    it('puts needs first with its stamps and links, then what runs, then where releases stand', async () => {
        needs([
            approval(7),
            {
                kind: 'config_approval',
                since: '2026-12-10T08:00:00.000Z',
                project: { id: 'p-api', slug: 'api', name: 'API' },
                revisionId: 'rev-9',
                submittedBy: { id: 'u-alice', name: 'Alice' }
            },
            {
                kind: 'hand_work',
                since: '2026-12-10T08:30:00.000Z',
                run: run(8, { status: 'running', action: { id: 'check', label: 'Check' } })
            },
            {
                kind: 'failed',
                since: '2026-12-10T07:00:00.000Z',
                run: run(6, { status: 'failed', action: { id: 'build', label: 'Build' } })
            },
            {
                kind: 'stalled',
                since: '2026-12-10T08:00:00.000Z',
                run: run(5, { status: 'running', action: { id: 'smoke', label: 'Smoke' } })
            }
        ])
        running([run(10, { status: 'running', action: { id: 'ship', label: 'Ship' } })])
        await open()

        expect([...container.querySelectorAll('h2')].map((each) => each.textContent).slice(0, 3)).toEqual([
            'Needs you',
            'Running now',
            'Where every release stands'
        ])
        const said = container.textContent ?? ''
        for (const words of [
            'Approve Deploy',
            'Approve the configuration change',
            'sent by Alice',
            'Finish Check by hand',
            'Run #6 Build failed',
            'Run #5 Smoke has gone quiet',
            'Awaiting approval',
            'Failed',
            'No updates'
        ]) {
            expect(said).toContain(words)
        }
        expect(
            [...container.querySelectorAll('a')].map((each) => [each.textContent, each.getAttribute('href')])
        ).toEqual(
            expect.arrayContaining([
                ['Review', '/projects/web/runs/7'],
                ['Review', '/projects/api'],
                ['Open run', '/projects/web/runs/8'],
                ['Open run', '/projects/web/runs/6'],
                ['Open run', '/projects/web/runs/5'],
                ['#10 Ship', '/projects/web/runs/10']
            ])
        )
        const needsSection = document.getElementById('overview-needs')?.closest('section') as HTMLElement
        for (const title of ['Run #6 Build failed', 'Run #5 Smoke has gone quiet']) {
            const row = [...needsSection.querySelectorAll('.rows > li')].find((li) =>
                li.textContent?.includes(title)
            )
            expect(row?.textContent?.match(/run #\d+/gi)).toHaveLength(1)
        }
    })

    it('says what runs now with its state, and says when none is', async () => {
        running([
            run(8, { status: 'running', action: { id: 'ship', label: 'Ship' } }),
            run(9, { status: 'queued', action: { id: 'test', label: 'Test' }, startedAt: null })
        ])
        await open()

        const section = document.getElementById('overview-running')?.closest('section') as HTMLElement
        expect(section.textContent).toContain('Running')
        expect(section.textContent).toContain('Queued')
        expect(section.textContent).toContain('Not started')
        expect(section.textContent).not.toContain('Not yet')
        expect([...section.querySelectorAll('a')].map((each) => each.getAttribute('href'))).toEqual([
            '/projects/web/runs/8',
            '/projects/web/runs/9'
        ])

        running([])
        await act(async () => queries.invalidateQueries({ queryKey: ['overview', 'running'] }))
        await settle()
        const now = document.getElementById('overview-running')?.closest('section') as HTMLElement
        expect(now.textContent).toContain('Nothing is running now.')
    })

    it('groups projects by their places and tells the live release apart from a newer run', async () => {
        const staging = place('staging', 'Staging', 'yellow')
        const production = place('production', 'Production', 'orange', {
            protected: true,
            lastSucceeded: {
                run: { id: 'run-120', number: 120, finishedAt: '2026-12-06T09:00:00.000Z' },
                release: { id: 'rel-prod', tag: 'web-v3.0.4', version: '3.0.4' }
            },
            newest: {
                id: 'run-127',
                number: 127,
                status: 'failed',
                createdAt: '2026-12-08T09:10:00.000Z'
            }
        })
        const waiting = place('waiting', 'Waiting', 'gray', {
            lastSucceeded: null,
            newest: {
                id: 'run-140',
                number: 140,
                status: 'running',
                createdAt: '2026-12-10T09:10:00.000Z'
            }
        })
        const empty = place('empty', 'Empty', 'gray', { lastSucceeded: null, newest: null })
        environments([
            project('web', 'Web shop', [staging, production, waiting, empty]),
            project('api', 'API', [staging, production, waiting, empty]),
            project('app', 'Shop app', [place('dev', 'Dev', 'cyan')]),
            project('docs', 'Docs')
        ])
        await open()

        const lanes = container.querySelectorAll('.overview-lane')
        expect(lanes).toHaveLength(2)
        expect(lanes[0]?.textContent).toContain('Web shop')
        expect(lanes[0]?.textContent).toContain('API')
        expect(lanes[0]?.textContent).not.toContain('Shop app')
        expect(lanes[0]?.querySelectorAll('thead th')).toHaveLength(5)
        expect(lanes[0]?.querySelector('.overview-place .sr')?.textContent).toBe(', protected')
        const cells = lanes[0]?.querySelectorAll('tbody tr:first-child td') ?? []
        const stagingCell = cells[0] as HTMLElement
        const productionCell = cells[1] as HTMLElement
        const waitingCell = cells[2] as HTMLElement
        const emptyCell = cells[3] as HTMLElement

        expect(stagingCell.querySelectorAll('a')).toHaveLength(1)
        expect(
            stagingCell.querySelector('a[href="/projects/web/releases/rel-staging"]')?.textContent
        ).toContain('web-staging')
        expect(stagingCell.querySelector('.stamp')?.className).toContain('stamp--bare')
        expect(stagingCell.querySelector('a[href^="/projects/web/runs/"]')).toBeNull()

        expect(productionCell.querySelectorAll('a')).toHaveLength(2)
        expect(productionCell.querySelector('a a')).toBeNull()
        const liveRelease = productionCell.querySelector('a[href="/projects/web/releases/rel-prod"]')
        expect(liveRelease?.textContent).toContain('web-v3.0.4')
        expect(liveRelease?.textContent).toContain('run #120')
        expect(liveRelease?.querySelector('.stamp')?.className).toContain('stamp--bare')
        expect(productionCell.querySelector('a[href="/projects/web/runs/127"]')?.textContent).toContain(
            'Failed · run #127'
        )

        expect(waitingCell.textContent).toContain('Nothing here yet')
        expect(waitingCell.querySelector('a[href*="/releases/"]')).toBeNull()
        expect(waitingCell.querySelector('a[href="/projects/web/runs/140"]')?.textContent).toContain(
            'Running · run #140'
        )

        expect(emptyCell.textContent?.trim()).toBe('—')
        expect(emptyCell.querySelectorAll('a')).toHaveLength(0)
        expect(lanes[1]?.textContent).toContain('Dev')
        expect(
            [...container.querySelectorAll('a')].some(
                (each) => each.getAttribute('href') === '/projects/docs'
            )
        ).toBe(true)
    })

    it('says only that the list is cut when it has nothing to show and more to come', async () => {
        needs([], true)
        await open()

        expect(container.textContent).toContain('The list is not whole')
        expect(container.textContent).not.toContain('You’re all caught up.')
    })

    it('says a release it did not keep, with no link to its internal id', async () => {
        environments([
            project('web', 'Web shop', [
                place('production', 'Production', 'orange', {
                    lastSucceeded: {
                        run: { id: 'run-1', number: 1, finishedAt: '2026-12-10T09:00:00.000Z' },
                        release: { id: 'rel-internal', tag: null, version: null }
                    },
                    newest: {
                        id: 'run-1',
                        number: 1,
                        status: 'succeeded',
                        createdAt: '2026-12-10T09:00:00.000Z'
                    }
                })
            ])
        ])
        await open()

        const cell = container.querySelector('td.overview-cell') as HTMLElement
        expect(cell.textContent).toContain('Release not kept')
        expect(cell.textContent).toContain('run #1')
        expect(cell.querySelector('a')).toBeNull()
    })

    it('says a run by the word of its status, and a configuration approval without a sender', async () => {
        needs([
            {
                kind: 'failed',
                since: '2026-12-10T07:00:00.000Z',
                run: run(6, { status: 'timed_out', action: { id: 'build', label: 'Build' } })
            },
            {
                kind: 'config_approval',
                since: '2026-12-10T08:00:00.000Z',
                project: { id: 'p-api', slug: 'api', name: 'API' },
                revisionId: 'rev-null',
                submittedBy: null
            }
        ])
        await open()

        expect(container.textContent).toContain('Run #6 Build timed out')
        expect(container.textContent).not.toContain('Run #6 Build failed')
        expect(container.textContent).toContain('API · ')
        expect(container.textContent).not.toContain('sent by')
        expect(container.querySelector('a[href="/projects/api"]')).not.toBeNull()
    })

    it('reads the next page again when its failed read is retried', async () => {
        server.overviewEnvironments = (cursor) =>
            cursor === 'next'
                ? { status: 500, body: { code: 'internal', detail: 'More projects cannot be read now.' } }
                : {
                      status: 200,
                      body: {
                          items: [project('web', 'Web shop', [place('staging', 'Staging', 'yellow')])],
                          nextCursor: 'next'
                      }
                  }
        await open()
        await press('Load more projects')
        expect(alert()).toContain('More projects cannot be read now.')

        const before = overviewReads().length
        server.overviewEnvironments = (cursor) =>
            cursor === 'next'
                ? {
                      status: 200,
                      body: {
                          items: [project('api', 'API', [place('dev', 'Dev', 'cyan')])],
                          nextCursor: null
                      }
                  }
                : {
                      status: 200,
                      body: {
                          items: [project('web', 'Web shop', [place('staging', 'Staging', 'yellow')])],
                          nextCursor: 'next'
                      }
                  }
        await press('Read again')

        expect(container.textContent).toContain('API')
        expect(alert()).not.toContain('More projects cannot be read now.')
        expect(
            overviewReads()
                .slice(before)
                .some((url) => url.includes('cursor=next'))
        ).toBe(true)
    })

    it('says how to take the first step in an empty organization', async () => {
        await open()

        const said = container.textContent ?? ''
        expect(said).toContain('You’re all caught up.')
        expect(said).toContain('Nothing is running now.')
        expect(said).toContain('Create your first project')
        expect(container.querySelector('.empty a')?.getAttribute('href')).toBe('/projects')
    })

    it('says when a list was cut, and loads another page of projects', async () => {
        needs([], true)
        running([run(8, { status: 'running' })], true)
        server.overviewEnvironments = (cursor) =>
            cursor === 'next'
                ? {
                      status: 200,
                      body: {
                          items: [project('api', 'API', [place('dev', 'Dev', 'cyan')])],
                          nextCursor: null
                      }
                  }
                : {
                      status: 200,
                      body: {
                          items: [project('web', 'Web shop', [place('staging', 'Staging', 'yellow')])],
                          nextCursor: 'next'
                      }
                  }
        await open()

        expect(container.textContent).toContain('The list is not whole')
        expect(container.textContent).not.toContain('You’re all caught up.')
        expect(container.textContent).toContain('more runs under way than are shown')
        expect(container.textContent).toContain('More projects are not shown yet.')
        expect(container.textContent).not.toContain('API')

        await press('Load more projects')

        expect(container.textContent).toContain('API')
        expect(button('Load more projects')).toBeUndefined()
        expect(overviewReads().some((url) => url.includes('cursor=next'))).toBe(true)
    })

    it('shows one block’s first read failing, and lets the others and its own retry work', async () => {
        needs([approval(7)])
        server.overviewRunning = {
            status: 500,
            body: { code: 'internal', detail: 'Running cannot be read now.' }
        }
        await open()

        expect(container.textContent).toContain('Approve Deploy')
        expect(alert()).toContain('Running cannot be read now.')
        running([run(8, { status: 'running' })])
        await press('Read again')

        expect(container.textContent).toContain('#8 Deploy')
        expect(alert()).not.toContain('Running cannot be read now.')
    })

    it('keeps what a failed refresh showed, and says it may be old', async () => {
        needs([approval(7)])
        await open()
        expect(container.textContent).toContain('Approve Deploy')

        server.overviewNeeds = {
            status: 500,
            body: { code: 'internal', detail: 'Needs cannot be read now.' }
        }
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['overview', 'needs-you'] })
        })
        await settle()

        expect(container.textContent).toContain('Approve Deploy')
        expect(alert()).toContain('Needs cannot be read now.')
        expect(container.textContent).toContain('So this list may be out of date.')
        needs([])
        await press('Read again')
        expect(container.textContent).toContain('You’re all caught up.')
        expect(container.textContent).not.toContain('So this list may be out of date.')
    })

    it('shows a loading block while the others are already read', async () => {
        const rest = globalThis.fetch
        let release = () => {}
        const held = new Promise<Response>((resolve) => {
            release = () =>
                resolve(
                    new Response(JSON.stringify({ items: [run(8, { status: 'running' })], more: false }), {
                        status: 200,
                        headers: { 'content-type': 'application/json' }
                    })
                )
        })
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string, init?: RequestInit) =>
                url === '/api/v1/overview/running' ? held : rest(url, init)
            )
        )
        try {
            needs([approval(7)])
            await open()

            expect(container.textContent).toContain('Approve Deploy')
            expect(container.textContent).toContain('Loading runs under way…')
            release()
            await settle()
            expect(container.textContent).toContain('#8 Deploy')
            expect(container.textContent).not.toContain('Loading runs under way…')
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('reads again while a run is under way and keeps the focus on its row', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        try {
            running([run(8, { status: 'running' })])
            await open()
            const link = container.querySelector('a[href="/projects/web/runs/8"]') as HTMLAnchorElement
            link.focus()
            const before = overviewReads().filter((url) => url === '/api/v1/overview/running').length
            running([run(8, { status: 'running', action: { id: 'ship', label: 'Ship' } })])
            await waitInAct(() => vi.advanceTimersByTimeAsync(5000))
            await settle()

            expect(
                overviewReads().filter((url) => url === '/api/v1/overview/running').length
            ).toBeGreaterThan(before)
            expect(container.textContent).toContain('#8 Ship')
            expect(document.activeElement).toBe(link)
            expect(link.isConnected).toBe(true)
        } finally {
            vi.useRealTimers()
        }
    })

    it('reads less often while waiting', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        try {
            const staging = place('staging', 'Staging', 'yellow')
            needs([approval(7)])
            running([])
            environments([project('web', 'Web shop', [staging])])
            await open()
            const reads = (route: string) =>
                overviewReads().filter((url) => url === `/api/v1/overview/${route}`).length
            expect(reads('needs-you')).toBe(1)
            expect(reads('running')).toBe(1)
            expect(reads('environments')).toBe(1)

            await waitInAct(() => vi.advanceTimersByTimeAsync(14_000))
            await settle()
            expect(reads('needs-you')).toBe(1)

            needs([])
            await waitInAct(() => vi.advanceTimersByTimeAsync(1000))
            await settle()
            expect(container.textContent).toContain('You’re all caught up.')
            expect(reads('needs-you')).toBe(2)
            expect(reads('running')).toBe(1)
            expect(reads('environments')).toBe(1)
        } finally {
            vi.useRealTimers()
        }
    })

    it('keeps focus on a need whose kind changes', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        try {
            needs([approval(7)])
            running([])
            await open()
            const link = container.querySelector('a[href="/projects/web/runs/7"]') as HTMLAnchorElement
            link.focus()

            needs([
                {
                    kind: 'hand_work',
                    since: '2026-12-10T09:00:00.000Z',
                    run: run(7, { status: 'running' })
                }
            ])
            await waitInAct(() => vi.advanceTimersByTimeAsync(15_000))
            await settle()

            expect(container.textContent).toContain('Finish Deploy by hand')
            expect(document.activeElement).toBe(link)
            expect(link.isConnected).toBe(true)
        } finally {
            vi.useRealTimers()
        }
    })

    it('does not offer Read again after a refusal, and stops asking', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        try {
            needs([approval(7)])
            running([])
            await open()
            const section = document.getElementById('overview-needs')?.closest('section') as HTMLElement
            const reads = () => overviewReads().filter((url) => url === '/api/v1/overview/needs-you').length
            expect(reads()).toBe(1)

            server.overviewNeeds = {
                status: 403,
                body: { code: 'auth.forbidden', detail: 'Not allowed.' }
            }
            await waitInAct(() => vi.advanceTimersByTimeAsync(15_000))
            await settle()

            expect(section.textContent).toContain('Not allowed.')
            const again = [...section.querySelectorAll('button')].some(
                (each) => each.textContent === 'Read again'
            )
            expect(again).toBe(false)
            const after = reads()
            expect(after).toBe(2)
            await waitInAct(() => vi.advanceTimersByTimeAsync(120_000))
            await settle()
            expect(reads()).toBe(after)
        } finally {
            vi.useRealTimers()
        }
    })

    it('reads again after a minute with nothing under way, and shows what arrived', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        try {
            needs([])
            running([])
            environments([])
            await open()
            expect(container.textContent).toContain('You’re all caught up.')
            const reads = (route: string) =>
                overviewReads().filter((url) => url === `/api/v1/overview/${route}`).length
            expect([reads('needs-you'), reads('running'), reads('environments')]).toEqual([1, 1, 1])

            needs([approval(7)])
            running([run(8, { status: 'running', action: { id: 'ship', label: 'Ship' } })])
            await waitInAct(() => vi.advanceTimersByTimeAsync(59_000))
            await settle()
            expect([reads('needs-you'), reads('running'), reads('environments')]).toEqual([1, 1, 1])
            expect(container.textContent).toContain('You’re all caught up.')

            await waitInAct(() => vi.advanceTimersByTimeAsync(1000))
            await settle()
            expect([reads('needs-you'), reads('running'), reads('environments')]).toEqual([2, 2, 2])
            expect(container.textContent).toContain('Approve Deploy')
            expect(container.textContent).toContain('#8 Ship')
        } finally {
            vi.useRealTimers()
        }
    })

    it('reads again when the person returns to the page', async () => {
        running([])
        await open()
        expect(container.textContent).toContain('Nothing is running now.')

        try {
            Object.defineProperty(document, 'visibilityState', {
                configurable: true,
                get: () => 'hidden'
            })
            await act(async () => window.dispatchEvent(new Event('visibilitychange')))
            running([run(8, { status: 'running' })])
            Object.defineProperty(document, 'visibilityState', {
                configurable: true,
                get: () => 'visible'
            })
            await act(async () => window.dispatchEvent(new Event('visibilitychange')))
            await settle()

            expect(container.textContent).toContain('#8 Deploy')
        } finally {
            Object.defineProperty(document, 'visibilityState', {
                configurable: true,
                get: () => 'visible'
            })
        }
    })

    it('shows every project and very long names in full', async () => {
        const names = Array.from(
            { length: 20 },
            (_, index) =>
                `Project number ${index} ${'with a long name '.repeat(8)}and-a-run-together-${index}`
        )
        const placeName = `A very long environment name ${'that keeps going '.repeat(6)}end`
        const projects = names.map((name, index) =>
            project(`p-${index}`, name, [place('production', placeName, 'orange')])
        )
        needs([])
        environments(projects)
        await open()

        expect(container.textContent).toContain('You’re all caught up.')
        expect(container.querySelectorAll('.overview-map tbody tr')).toHaveLength(20)
        for (const name of names) {
            expect(container.textContent).toContain(name)
        }
        expect(container.querySelector('.overview-place')?.textContent).toBe(placeName)
        expect(container.querySelector('tbody a')?.getAttribute('href')).toBe('/projects/p-0/releases')
    })

    it('keeps the projects it has when reading more fails, and says the rest are not shown', async () => {
        server.overviewEnvironments = (cursor) =>
            cursor === 'next'
                ? { status: 500, body: { code: 'internal', detail: 'More projects cannot be read now.' } }
                : {
                      status: 200,
                      body: {
                          items: [project('web', 'Web shop', [place('staging', 'Staging', 'yellow')])],
                          nextCursor: 'next'
                      }
                  }
        await open()
        expect(container.textContent).toContain('Web shop')

        await press('Load more projects')

        expect(container.textContent).toContain('Web shop')
        expect(alert()).toContain('More projects cannot be read now.')
        expect(container.textContent).toContain('So the rest of the projects are not shown.')

        const before = overviewReads().length
        server.overviewEnvironments = (cursor) =>
            cursor === 'next'
                ? {
                      status: 200,
                      body: {
                          items: [project('api', 'API', [place('dev', 'Dev', 'cyan')])],
                          nextCursor: null
                      }
                  }
                : {
                      status: 200,
                      body: {
                          items: [project('web', 'Web shop', [place('staging', 'Staging', 'yellow')])],
                          nextCursor: 'next'
                      }
                  }
        await press('Read again')

        expect(container.textContent).toContain('API')
        expect(alert()).not.toContain('More projects cannot be read now.')
        expect(
            overviewReads()
                .slice(before)
                .some((url) => url.includes('cursor=next'))
        ).toBe(true)
    })

    it('keeps the projects it has when a refresh fails, and says it may be old', async () => {
        environments([project('web', 'Web shop', [place('staging', 'Staging', 'yellow')])])
        await open()
        expect(container.textContent).toContain('Web shop')

        server.overviewEnvironments = {
            status: 500,
            body: { code: 'internal', detail: 'Projects cannot be read now.' }
        }
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['overview', 'environments'] })
        })
        await settle()

        expect(container.textContent).toContain('Web shop')
        expect(alert()).toContain('Projects cannot be read now.')
        expect(container.textContent).toContain('So this list may be out of date.')
    })

    it('reads only the overview routes, for the organization and the viewer, and needs no permission', async () => {
        server.permissions = []
        needs([approval(7)])
        await open()

        expect(container.textContent).toContain('Approve Deploy')
        const overview = server.requests.filter((request) => request.url.startsWith('/api/v1/overview'))
        expect(overview.map((request) => request.url)).toEqual(
            expect.arrayContaining([
                '/api/v1/overview/needs-you',
                '/api/v1/overview/running',
                '/api/v1/overview/environments'
            ])
        )
        expect(
            overview.every((request) => request.organization === 'o-1' && request.viewer === 'u-owner')
        ).toBe(true)
        expect(
            server.requests.filter(
                (request) =>
                    request.url.startsWith('/api/v1/projects') ||
                    request.url.startsWith('/api/v1/runs') ||
                    request.url.includes('/config')
            )
        ).toEqual([])
        expect(
            queries
                .getQueryCache()
                .findAll({ queryKey: ['overview'] })
                .map((query) => query.queryKey)
        ).toEqual(
            expect.arrayContaining([
                ['overview', 'needs-you', 'o-1', 'u-owner'],
                ['overview', 'running', 'o-1', 'u-owner'],
                ['overview', 'environments', 'o-1', 'u-owner']
            ])
        )
    })

    it('stops for an organization chosen in another tab and hides the page for someone else', async () => {
        server.memberOf = ['o-1', 'o-2']
        await open()
        expect(overviewReads().length).toBeGreaterThan(0)

        server.working = 'o-2'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(alert()).toContain('You now work in Beta')
        expect(container.querySelector('.overview')?.hasAttribute('hidden')).toBe(false)
        expect(
            server.requests
                .filter((request) => request.url.startsWith('/api/v1/overview'))
                .every((request) => request.organization === 'o-1')
        ).toBe(true)

        server.userId = 'u-other'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(alert()).toContain('signed in since this page opened')
        expect(container.querySelector('.overview')?.hasAttribute('hidden')).toBe(true)
    })

    it('keeps the organization choice and account reachable', async () => {
        server.permissions = ['org.manage', 'token.manage']
        const router = await render('/organizations')

        expect(container.textContent).toContain('working here')
        expect(container.textContent).toContain('Work in Beta')
        expect(container.textContent).toContain('API tokens')
        expect(container.querySelector('a[href="/"]')?.textContent).toBe('Overview')
        await act(() => router.navigate({ to: '/' }))
        await settle()
        expect(container.querySelector('a[href="/organizations"]')?.textContent).toBe(
            'Organizations and account'
        )
    })
})

describe('the overview in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says its blocks and items in Thai, with names as they were written', async () => {
        await chooseLocale('th')
        needs([
            approval(7, {
                project: { id: 'p-app', slug: 'app', name: 'A & B <b>' },
                action: { id: 'ota', label: 'Publish OTA' },
                release: { id: 'rel-7', tag: 'mobile-v1.4.2', version: '1.4.2' }
            }),
            {
                kind: 'config_approval',
                since: '2026-12-10T08:00:00.000Z',
                project: { id: 'p-api', slug: 'api', name: '<link>x</link>' },
                revisionId: 'rev-9',
                submittedBy: null
            }
        ])
        running([run(8, { status: 'running', action: { id: 'ship', label: 'Ship' } })])
        environments([project('web', 'A & B <b>', [place('staging', 'A & B <i>', 'yellow')])])
        await open()

        expect([...container.querySelectorAll('h2')].map((each) => each.textContent).slice(0, 3)).toEqual([
            'รอคุณ',
            'กำลังทำงาน',
            'สถานะ Release ในแต่ละที่'
        ])
        expect(container.textContent).toContain('อนุมัติ Publish OTA')
        expect(container.textContent).toContain('Run #8 Ship')
        expect(container.textContent).toContain('กำลังทำงาน')
        expect(container.textContent).toContain('Release ล่าสุดที่สำเร็จในแต่ละที่')
        expect(container.textContent).toContain('A & B <b>')
        expect(container.textContent).toContain('<link>x</link>')
        expect(container.textContent).toContain('A & B <i>')
        expect(container.querySelectorAll('b, i, link')).toHaveLength(0)
        expect(container.querySelector('a[href="/projects/app/runs/7"]')?.textContent).toBe('ตรวจ')
    })

    it('says a cell and an empty organization in Thai', async () => {
        await chooseLocale('th')
        environments([project('web', 'Web shop', [place('staging', 'Staging', 'yellow')])])
        await open()

        expect(container.textContent).toContain('web-staging')
        expect(container.textContent).not.toContain('Release not kept')
        expect(container.textContent).toContain('Run #3')
        expect(container.textContent).toContain('ไม่มีรายการที่รอคุณ')
    })
})
