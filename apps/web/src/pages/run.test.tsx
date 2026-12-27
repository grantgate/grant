// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// One run's page: what runs where, how far it has come, and when it is read again.

import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunAnswer, RunDetail } from '../api.ts'
import {
    alert,
    container,
    press,
    render,
    scriptedPages,
    server,
    settle,
    waitInAct
} from './project-pages.fixtures.tsx'

scriptedPages()

const at = (time: string) => `2026-12-08T${time}.000Z`
const run = (patch: Partial<RunDetail> = {}): RunDetail => ({
    id: 'run-7',
    number: 7,
    status: 'succeeded',
    project: { id: 'p-1', slug: 'web', name: 'Web' },
    action: { id: 'ship', label: 'Deploy' },
    environment: { id: 'production', name: 'Production', protected: true },
    releaseRevision: 1,
    requester: { id: 'u-1', name: 'Alice Moreau' },
    source: 'web',
    createdAt: at('09:00:00'),
    startedAt: at('09:00:10'),
    unstarted: null,
    finishedAt: at('09:02:58'),
    updatedAt: at('09:02:58'),
    release: { id: 'rel-1', tag: 'v1.2.0', version: '1.2.0', commitSha: 'abcdef0123456789' },
    dispatchUncertain: false,
    approvals: { required: 0, recorded: 0 },
    external: { id: '981', url: 'https://ci.acme.test/runs/981' },
    reason: null,
    inputs: [],
    releaseChanged: false,
    executor: 'github.workflow_dispatch',
    resultMode: 'callback',
    timeoutAt: null,
    result: null,
    approval: null,
    ...patch
})
const unsent = {
    startedAt: null,
    unstarted: 'never' as const,
    finishedAt: at('09:00:11'),
    external: null
}

/** What the run's address answers, and how often it was asked. */
const api = { run: run(), refusal: null as [number, string] | null, reads: 0 }

beforeEach(() => {
    Object.assign(api, { run: run(), refusal: null, reads: 0 })
    server.published = {
        revisionId: 'r-1',
        number: 1,
        publishedAt: at('00:00:00'),
        document: {
            project: { name: 'Web shop' },
            environments: [
                { id: 'production', name: 'Production', order: 1, color: 'orange', protected: true }
            ]
        }
    }

    const rest = globalThis.fetch
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            if (url !== '/api/v1/projects/web/runs/7') return rest(url, init)
            api.reads += 1
            if (api.refusal) {
                const [status, detail] = api.refusal

                return new Response(JSON.stringify({ code: 'refused', detail }), { status })
            }
            const body: RunAnswer = { run: api.run, events: [], olderEvents: false }

            return new Response(JSON.stringify(body), { status: 200 })
        })
    )
})

const open = (patch: Partial<RunDetail> = {}) => {
    api.run = run(patch)

    return render('/projects/web/runs/7')
}
const text = (selector: string) => container.querySelector(selector)?.textContent
const stations = () =>
    [...container.querySelectorAll('.trail--across > li')].map((li) => [
        li.getAttribute('data-state'),
        li.querySelector('.trail__what')?.textContent
    ])
describe('the page of a run', () => {
    it('says what runs where and how far it came, and links the release and the provider', async () => {
        await open()

        expect(text('h1')).toBe('Deploy')
        expect(text('.runhead__state')).toBe('SucceededRun #7')
        expect(text('.runhead__to')).toBe('v1.2.0to Production, protected')
        expect(container.querySelector('.runhead__to a')?.getAttribute('href')).toBe(
            '/projects/web/releases/rel-1'
        )
        expect(container.querySelector('.runhead')?.getAttribute('data-place')).toBe('orange')
        expect(text('.runhead__clock')).toMatch(/^2m 48sfinished Tue 8 Dec, \d\d:02:58$/)
        expect(container.querySelector('.runhead__side a')?.getAttribute('href')).toBe(
            'https://ci.acme.test/runs/981'
        )
        expect(text('.runhead__side a')).toBe('Open in GitHub')
        expect(stations().map(([state]) => state)).toEqual(['done', 'done', 'done', 'done'])
        expect(stations()[1]?.[1]).toMatch(/^Sent, done\d\d:00:10to GitHub$/)
        expect(stations()[2]?.[1]).toBe('Running, donefor 2m 48s')
    })

    it('links nothing that is no web address, and says when the release is not kept', async () => {
        await open({
            external: { id: '981', url: 'javascript:alert(1)' },
            environment: null,
            release: { id: 'rel-0', tag: null, version: null, commitSha: null }
        })

        expect(text('.runhead__to')).toBe('Release not kept')
        expect(container.querySelector('.runhead__side a')).toBeNull()
        expect(container.querySelector('.runhead')?.hasAttribute('data-place')).toBe(false)
    })

    it('counts the approvals still needed and marks the station that waits', async () => {
        await open({
            status: 'awaiting_approval',
            startedAt: null,
            unstarted: 'not_yet',
            finishedAt: null,
            external: null,
            approvals: { required: 2, recorded: 1 },
            approval: {
                required: 2,
                counting: 1,
                expiresAt: at('10:00:00'),
                decisions: [],
                approvers: null
            }
        })

        expect(text('.runhead__clock')).toBe('1 of 2approval still needed')
        expect(stations().map(([state]) => state)).toEqual(['done', 'hold', 'next', 'next', 'next'])
        expect(stations()[1]?.[1]).toMatch(/^Approval, waitingexpires .+1 of 2 so far$/)
        expect(container.querySelector('[aria-current="step"] .name')?.textContent).toBe('Approval, waiting')
    })

    it.each([
        ['approved', 'succeeded', 'Approved, done', /Kim, 1 of 1$/],
        ['rejected', 'rejected', 'Rejected, stopped here', /Kim$/]
    ] as const)('says who %s it', async (decision, status, name, more) => {
        const given = decision === 'approved' ? 1 : 0
        await open({
            status,
            ...(status === 'rejected' && unsent),
            approvals: { required: 1, recorded: given },
            approval: {
                required: 1,
                counting: null,
                expiresAt: null,
                decisions: [{ by: { id: 'u-2', name: 'Kim' }, decision, comment: null, at: at('09:00:05') }],
                approvers: null
            }
        })

        expect(stations()[1]?.[1]).toContain(name)
        expect(stations()[1]?.[1]).toMatch(more)
    })

    it.each([
        ['refused', 'never', 'Not sent', 'failed'],
        ['not known to have started', 'not_known', 'Not known', 'not known']
    ] as const)('says of a dispatch %s whether it was sent', async (_name, unstarted, figure, said) => {
        await open({ status: 'dispatch_failed', ...unsent, unstarted })

        expect(text('.runhead__clock')).toContain(figure)
        expect(stations()[1]?.[0]).toBe('bad')
        expect(stations()[1]?.[1]).toContain(said)
        expect(stations()[2]?.[0]).toBe('next')
    })

    it('says a run cancelled before it was sent never was', async () => {
        await open({ status: 'cancelled', ...unsent })

        expect(text('.runhead__clock')).toMatch(/^Not sentTue 8 Dec, /)
        expect(stations().map(([state]) => state)).toEqual(['done', 'next', 'next', 'next'])
    })

    it('does not say a run cancelled without knowing was never sent', async () => {
        await open({ status: 'cancelled', ...unsent, unstarted: 'not_known' })

        expect(text('.runhead__clock')).toBe('Not knownwhether it started')
        expect(stations().map(([state]) => state)).toEqual(['done', 'bad', 'next', 'bad'])
        expect(stations()[1]?.[1]).toContain('not known')
        expect(stations()[1]?.[1]).not.toContain('not reached')
    })

    it('ends the line at the send where Grant does not follow the run, and times nothing', async () => {
        await open({ resultMode: 'fire_and_forget', finishedAt: at('09:00:10') })

        expect(text('.runhead__clock')).toBe('SentGrant does not follow it')
        expect(stations().map(([state]) => state)).toEqual(['done', 'done'])
        expect(stations()[1]?.[1]).toMatch(/to GitHub, not followed$/)
    })

    it('gives the day wherever a run crosses into another', async () => {
        await open({ startedAt: '2026-12-10T09:00:10.000Z', finishedAt: '2026-12-11T09:02:58.000Z' })

        // Asked on the 8th, sent on the 10th, ended on the 11th.
        expect(stations()[0]?.[1]).toContain('Tue 8 Dec, ')
        expect(stations()[1]?.[1]).toContain('Thu 10 Dec, ')
        expect(stations()[3]?.[1]).toContain('Fri 11 Dec, ')
        expect(text('.runhead__clock')).toMatch(/finished Fri 11 Dec, \d\d:02:58$/)
    })

    it('gives the time an approval expires, also in the minute around it', async () => {
        const expiresAt = new Date(Date.now() + 20_000).toISOString()
        await open({
            status: 'awaiting_approval',
            startedAt: null,
            unstarted: 'not_yet',
            finishedAt: null,
            approval: { required: 1, counting: 0, expiresAt, decisions: [], approvers: null }
        })

        expect(stations()[1]?.[1]).toMatch(/expires .*\d\d:\d\d:\d\d/)
        expect(stations()[1]?.[1]).not.toContain('Just now')
    })

    it.each(['filters', '0', '7x'])(
        'says there is no run at “%s”, and asks nothing for it',
        async (number) => {
            const asked = vi.spyOn(globalThis, 'fetch')
            await render(`/projects/web/runs/${number}`)

            expect(alert()).toContain('There is no such run.')
            expect(text('h1')).toBe('Run')
            expect(asked.mock.calls.filter(([url]) => String(url).includes('/runs/'))).toEqual([])
        }
    )

    it('says why a run cannot be read, and reads it again when asked', async () => {
        api.refusal = [500, 'The run cannot be read now.']
        await open()

        expect(text('h1')).toBe('Run #7')
        expect(alert()).toContain('The run cannot be read now.')
        api.refusal = null
        await press('Read again')

        expect(text('h1')).toBe('Deploy')
    })

    it('offers no second read of a run that is not there', async () => {
        api.refusal = [404, 'There is no run with this number.']
        await open()

        expect(alert()).toContain('There is no run with this number.')
        expect(container.querySelector('main button')).toBeNull()
    })

    it('goes to the project’s own name from an address that holds its id', async () => {
        const rest = globalThis.fetch
        vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
            rest(url.replace('/projects/p-1/runs/7', '/projects/web/runs/7'), init)
        )
        const router = await render('/projects/p-1/runs/7')
        await act(async () => {})
        await settle()

        expect(router.state.location.pathname).toBe('/projects/web/runs/7')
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

        it('says “at” of an end of today, with no day', async () => {
            vi.setSystemTime(at('12:00:00'))
            await open()

            expect(text('.runhead__clock')).toMatch(/^2m 48sfinished at \d\d:02:58$/)
            expect(stations()[1]?.[1]).toMatch(/^Sent, done\d\d:00:10to GitHub$/)
        })

        it.each([
            ['running', 5],
            ['awaiting_approval', 15]
        ] as const)('is read again while %s, and left alone once over', async (status, every) => {
            await open({ status, finishedAt: null })

            await pass(every - 1)
            expect(api.reads).toBe(1)
            api.run = run()
            await pass(1)
            expect(text('.runhead__state')).toContain('Succeeded')

            await pass(60)
            expect(api.reads).toBe(2)
        })
    })
})
