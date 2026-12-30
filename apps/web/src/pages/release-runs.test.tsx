// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The runs on a release's page: what is shown of each, and how often they are read again.

import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ListedRun } from '../api.ts'
import { setLiveState } from '../live-state.ts'
import {
    alert,
    container,
    releaseAt,
    render,
    scriptedPages,
    server,
    settle,
    waitInAct
} from './project-pages.fixtures.tsx'

scriptedPages()

type Answer = { status: number; body: unknown; headers?: Record<string, string> }

const listed = (number: number, status: ListedRun['status'], patch: Partial<ListedRun> = {}): ListedRun => ({
    id: `run-${number}`,
    number,
    status,
    action: { id: 'ship', label: 'Ship' },
    environment: { id: 'production', name: 'Production' },
    releaseRevision: 1,
    requester: { id: 'u-1', name: 'Alice' },
    // A later number was asked for later, which the list's order follows.
    createdAt: `2026-12-10T09:${String(number).padStart(2, '0')}:00.000Z`,
    external: null,
    ...patch
})
const runsAre = (items: ListedRun[], nextCursor: string | null = null): Answer => ({
    status: 200,
    body: { items, nextCursor }
})
const failed = (status: number, detail: string, headers?: Record<string, string>): Answer => ({
    status,
    body: { code: status === 429 ? 'rate_limited' : 'unexpected', detail },
    headers
})

const api = { runs: runsAre([]), reads: [] as string[] }

beforeEach(() => {
    Object.assign(api, { runs: runsAre([]), reads: [] })
    server.releases = [releaseAt('v1.2.0')]

    const rest = globalThis.fetch
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            if (!url.startsWith('/api/v1/runs?')) return rest(url, init)

            api.reads.push(url)
            const { status, body, headers } = api.runs

            return new Response(JSON.stringify(body), { status, headers })
        })
    )
})

const open = () => render('/projects/web/releases/rel-v1.2.0')
const section = () => container.querySelector('section[aria-label="Runs for this release"]') as HTMLElement
const rows = () => [...section().querySelectorAll('li')].map((row) => row.textContent)

describe('the runs of a release', () => {
    // A test that fails must not leave the next one on fake time.
    afterEach(() => {
        vi.useRealTimers()
    })

    it('lists them with who asked and where each is at its provider', async () => {
        api.runs = runsAre([
            listed(8, 'awaiting_approval', { environment: null, requester: { id: 'u-2', name: null } }),
            listed(7, 'succeeded', { external: { id: '1', url: 'https://ci.acme.test/runs/1' } }),
            listed(6, 'dispatch_failed', { external: { id: '2', url: 'javascript:alert(1)' } })
        ])
        await open()

        expect(rows()).toEqual([
            expect.stringContaining('#8 ShipAwaiting approvalu-2'),
            expect.stringContaining('#7 ShipProductionSucceededAlice'),
            expect.stringContaining('#6 ShipProductionDispatch failedAlice')
        ])
        expect([...section().querySelectorAll('a')].map((link) => link.getAttribute('href'))).toEqual([
            '/projects/web/runs/8',
            '/projects/web/runs/7',
            'https://ci.acme.test/runs/1',
            '/projects/web/runs/6'
        ])
        const query = new URL(api.reads[0] ?? '', 'https://grant.test').searchParams
        expect(Object.fromEntries(query)).toEqual({ projectId: 'p-1', releaseId: 'rel-v1.2.0' })
    })

    it('says of a run of an earlier build which build it was', async () => {
        server.releases = [releaseAt('v1.2.0', { revision: 2 })]
        api.runs = runsAre([listed(8, 'running', { releaseRevision: 2 }), listed(7, 'succeeded')])
        await open()

        expect(rows()).toEqual([
            expect.not.stringContaining('build'),
            expect.stringContaining('#7 Ship · of build 1')
        ])
    })

    it('says when there is none', async () => {
        await open()

        expect(section().textContent).toContain('No runs yet.')
        expect(section().querySelector('li')).toBeNull()
    })

    it('says that only the newest are shown where there are more', async () => {
        api.runs = runsAre([listed(9, 'succeeded'), listed(8, 'failed')], 'older')
        await open()

        expect(rows()).toHaveLength(2)
        expect(section().textContent).toContain('Only the newest 2 runs are shown.')
        expect(section().querySelector('button')).toBeNull()
    })

    it('shows the id of who asked where there is no name to show', async () => {
        api.runs = runsAre([listed(1, 'failed', { requester: { id: 'u-9', name: null } })])
        await open()

        expect(rows()[0]).toContain('u-9')
    })

    it('reads no more after a refusal that will not pass, and lets the gate say why', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        api.runs = runsAre([listed(7, 'running')])
        await open()
        server.me = 'ended'
        api.runs = failed(401, 'Sign in.')

        await waitInAct(() => vi.advanceTimersByTimeAsync(5000))
        await settle()
        await waitInAct(() => vi.advanceTimersByTimeAsync(60_000))
        await settle()

        expect(api.reads).toHaveLength(2)
        expect(container.textContent).toContain('Your session ended.')
    })

    it('says why they cannot be read, without hiding the release', async () => {
        api.runs = failed(500, 'Runs cannot be read now.')
        await open()

        expect(alert()).toContain('Runs cannot be read now.')
        expect(container.querySelector('h1')?.textContent).toBe('v1.2.0')
    })

    it('are read again after a read that failed, though none is known to be under way', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        api.runs = failed(500, 'Runs cannot be read now.')
        await open()
        const reads = api.reads.length
        api.runs = runsAre([listed(7, 'succeeded')])

        await waitInAct(() => vi.advanceTimersByTimeAsync(14_000))
        expect(api.reads).toHaveLength(reads)
        await waitInAct(() => vi.advanceTimersByTimeAsync(1000))
        await settle()
        expect(rows()[0]).toContain('Succeeded')

        await waitInAct(() => vi.advanceTimersByTimeAsync(60_000))
        await settle()
        expect(api.reads).toHaveLength(reads + 1)
    })

    describe('while one is under way', () => {
        beforeEach(() => {
            vi.useFakeTimers({ shouldAdvanceTime: true })
        })

        afterEach(() => {
            vi.useRealTimers()
            Reflect.deleteProperty(document, 'visibilityState')
        })

        const pass = async (seconds: number) => {
            await waitInAct(() => vi.advanceTimersByTimeAsync(seconds * 1000))
            await settle()
        }
        const visibility = async (state: 'hidden' | 'visible') => {
            Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
            await act(async () => window.dispatchEvent(new Event('visibilitychange')))
        }

        it('takes up its own pace once the stream does not come back soon', async () => {
            setLiveState('live')
            api.runs = runsAre([listed(7, 'running')])
            await open()
            await pass(5)
            expect(api.reads).toHaveLength(1)

            await act(async () => setLiveState('down'))
            await pass(5)

            expect(api.reads).toHaveLength(2)
            await act(async () => setLiveState('off'))
        })

        it('says how long ago each was asked for, as time passes', async () => {
            api.runs = runsAre([listed(7, 'succeeded', { createdAt: new Date().toISOString() })])
            await open()
            expect(rows()[0]).toContain('just now')

            await pass(140)

            expect(rows()[0]).toContain('2 minutes ago')
        })

        it('do not read on coming back to the tab before a 429 wait is over', async () => {
            api.runs = failed(429, 'Too many reads.', { 'retry-after': '30' })
            await open()

            await pass(10)
            await visibility('hidden')
            await visibility('visible')
            await pass(1)

            expect(api.reads).toHaveLength(1)
            await pass(20)
            expect(api.reads).toHaveLength(2)
        })

        it('do not read on reconnecting before a 429 wait is over', async () => {
            api.runs = failed(429, 'Too many reads.', { 'retry-after': '30' })
            await open()

            await pass(10)
            await act(async () => window.dispatchEvent(new Event('offline')))
            await act(async () => window.dispatchEvent(new Event('online')))
            await pass(1)

            expect(api.reads).toHaveLength(1)
        })

        it('are read every 5 seconds until it ends', async () => {
            api.runs = runsAre([listed(7, 'running')])
            await open()

            await pass(4)
            expect(api.reads).toHaveLength(1)
            await pass(1)
            expect(api.reads).toHaveLength(2)

            api.runs = runsAre([listed(7, 'succeeded')])
            await pass(5)
            expect(rows()[0]).toContain('Succeeded')
            const reads = api.reads.length
            await pass(60)
            expect(api.reads).toHaveLength(reads)
        })

        it('are not read while the tab is hidden', async () => {
            api.runs = runsAre([listed(7, 'queued')])
            await open()

            await visibility('hidden')
            await pass(30)

            expect(api.reads).toHaveLength(1)
            await visibility('visible')
            await pass(5)
            expect(api.reads.length).toBeGreaterThan(1)
        })

        it('are read less often while each waits for a person', async () => {
            api.runs = runsAre([listed(7, 'awaiting_approval')])
            await open()

            await pass(14)
            expect(api.reads).toHaveLength(1)
            await pass(1)
            expect(api.reads).toHaveLength(2)
        })

        it('wait as long as a 429 says, and keep what was last read', async () => {
            api.runs = runsAre([listed(7, 'running')])
            await open()
            api.runs = failed(429, 'Too many reads.', { 'retry-after': '30' })

            await pass(5)
            expect(api.reads).toHaveLength(2)
            expect(section().textContent).toContain('Too many reads.')
            expect(rows()[0]).toContain('Running')
            await pass(29)
            expect(api.reads).toHaveLength(2)
            await pass(1)
            expect(api.reads).toHaveLength(3)
        })
    })
})
