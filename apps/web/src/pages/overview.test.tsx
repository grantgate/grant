// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The overview: what waits for the person, what runs now, and where every release stands.

import { act } from 'react'
import { describe, expect, it } from 'vitest'
import type { OverviewNeed, OverviewProject, OverviewRun } from '../api.ts'
import { container, queries, render, scriptedPages, server, settle } from './project-pages.fixtures.tsx'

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

    it('says how to take the first step in an empty organization', async () => {
        await open()

        const said = container.textContent ?? ''
        expect(said).toContain('You’re all caught up.')
        expect(said).toContain('Nothing is running now.')
        expect(said).toContain('Create your first project')
        expect(container.querySelector('.empty a')?.getAttribute('href')).toBe('/projects')
    })
})
