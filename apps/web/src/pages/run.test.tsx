// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// One run's page: how far it has come, what to know about it, what it was given, where it runs, and when it
// is read again.

import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunAnswer, RunDetail, RunEvent } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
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
const event = (createdAt: string, patch: Partial<RunEvent> = {}): RunEvent => ({
    id: 1,
    type: 'provider_update',
    fromStatus: null,
    toStatus: null,
    actor: 'system',
    by: null,
    payload: {},
    createdAt,
    ...patch
})
/** In the year of the runs above: a day of another year is written with its year. */
const inTheirYear = () => vi.setSystemTime('2026-12-20T12:00:00.000Z')
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
const justNow = () => new Date(Date.now() - 5000).toISOString()
const unsent = {
    startedAt: null,
    unstarted: 'never' as const,
    finishedAt: at('09:00:11'),
    external: null
}

/** What the run's address answers, and how often it was asked. */
const api = { run: run(), events: [] as RunEvent[], refusal: null as [number, string] | null, reads: 0 }

beforeEach(() => {
    Object.assign(api, { run: run(), events: [], refusal: null, reads: 0 })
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
            const body: RunAnswer = { run: api.run, events: api.events, olderEvents: false }

            return new Response(JSON.stringify(body), { status: 200 })
        })
    )
})

afterEach(async () => {
    vi.useRealTimers()
    await chooseLocale('en', false)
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
const facts = () =>
    [...container.querySelectorAll('.facts > div')].map((each) =>
        [...each.children].map((part) => part.textContent)
    )
const note = () => text('.note__title')

describe('the page of a run', () => {
    it('says what runs where, how far it came, what it was given and where to look', async () => {
        inTheirYear()
        await open({
            reason: 'Holiday campaign',
            inputs: [
                { key: 'share', label: 'Traffic at first', value: '10%' },
                { key: 'migrate', label: 'Migrations first', value: true },
                { key: 'regions', label: 'Regions', value: ['eu', 'us'] }
            ],
            result: {
                conclusion: 'succeeded',
                providerStatus: 'completed',
                note: 'All traffic moved',
                links: [
                    { label: 'Dashboard', url: 'https://acme.test/dash' },
                    { label: 'Dashboard', url: 'https://acme.test/dash' },
                    { label: 'Trick', url: 'javascript:alert(1)' }
                ]
            }
        })

        expect(text('h1')).toBe('Deploy · Run #7')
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
        expect(facts()).toEqual([
            ['Traffic at first', '10%'],
            ['Migrations first', 'Yes'],
            ['Regions', 'eu, us'],
            ['Reason', 'Holiday campaign'],
            ['Executor', 'A GitHub workflow'],
            ['Commit', 'abcdef0'],
            ['Provider said', 'completed'],
            ['Note', 'All traffic moved'],
            ['Links', 'Run 981Dashboard']
        ])
        const links = [...container.querySelectorAll('.facts a')].map((a) => a.getAttribute('href'))
        expect(links).toEqual(['https://ci.acme.test/runs/981', 'https://acme.test/dash'])
        expect(container.querySelector('.note')).toBeNull()
    })

    it('says plainly that the inputs cannot be shown, and links nothing that is no web address', async () => {
        await open({
            inputs: null,
            external: { id: '981', url: 'javascript:alert(1)' },
            environment: null,
            release: { id: 'rel-0', tag: null, version: null, commitSha: null }
        })

        expect(container.textContent).toContain('Grant cannot show the inputs')
        expect(text('.runhead__to')).toBe('Release not kept')
        expect(container.querySelector('.runhead')?.hasAttribute('data-place')).toBe(false)
        expect(facts().at(-1)).toEqual(['Links', 'Run 981'])
        expect(container.querySelector('.facts a')).toBeNull()
        expect(container.querySelector('.runhead__side a')).toBeNull()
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

    it('tells whoever asked from whoever approved where neither has a name', async () => {
        await open({
            requester: { id: 'u-9aaa', name: null },
            approvals: { required: 1, recorded: 1 },
            approval: {
                required: 1,
                counting: null,
                expiresAt: null,
                decisions: [
                    {
                        by: { id: 'u-7bbb', name: null },
                        decision: 'approved',
                        comment: null,
                        at: at('09:00:05')
                    }
                ],
                approvers: null
            }
        })

        expect(stations()[0]?.[1]).toMatch(/Someone ·9aaa, id ending 9aaa$/)
        expect(stations()[1]?.[1]).toMatch(/Someone ·7bbb, id ending 7bbb, 1 of 1$/)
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
        inTheirYear()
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
        inTheirYear()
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

    it('gives the provider’s refusal word for word, and says nothing ran', async () => {
        const message = "422 Workflow does not have 'workflow_dispatch' trigger"
        await open({
            status: 'dispatch_failed',
            ...unsent,
            result: { error: { code: 'provider', message, hint: 'Add the trigger.' } }
        })

        expect(note()).toBe('Deploy did not start')
        expect(text('.said')).toBe(message)
        expect(alert()).toContain('Add the trigger.')
        expect(alert()).toContain('Nothing ran on Production.')
    })

    it('does not say nothing ran when Grant gave up looking for what it may have sent', async () => {
        await open({
            status: 'dispatch_failed',
            ...unsent,
            unstarted: 'not_known',
            result: { error: { code: 'correlation_timeout' } }
        })

        expect(note()).toBe('Grant cannot say whether Deploy started')
        expect(container.textContent).not.toContain('Nothing ran')
    })

    it.each([
        [{ status: 'failed', result: { error: { message: 'exit 1' } } }, 'Deploy failed on Production'],
        [{ status: 'timed_out' }, 'Grant stopped waiting for a result'],
        [{ status: 'cancelled', ...unsent, unstarted: 'not_known' }, 'It may still be running'],
        [
            { status: 'cancelled', result: { error: { code: 'cancelled_unconfirmed' } } },
            'It may still be running'
        ],
        [
            { status: 'awaiting_approval', startedAt: null, finishedAt: null, releaseChanged: true },
            'The release was built again after this was asked'
        ]
    ] as const)('points out what to know (%#)', async (patch, title) => {
        await open(patch)

        expect(note()).toBe(title)
    })

    it.each([
        ['succeeded', 'it succeeded'],
        ['failed', 'it failed'],
        ['cancelled', 'it was cancelled']
    ])('says how a cancelled run ended there once it has reported %s', async (status, said) => {
        api.events = [event(at('09:05:00'), { type: 'late_update', payload: { status, note: 'Rolled out' } })]
        await open({
            status: 'cancelled',
            ...unsent,
            unstarted: 'not_known',
            result: { error: { code: 'cancelled_unconfirmed', message: 'It may still be running.' } }
        })

        expect(note()).toBe(`The run reported afterwards that ${said}`)
        expect(text('.note')).toContain('Rolled out')
        expect(container.textContent).not.toContain('may still be running')
        expect(container.textContent).not.toContain('Not known')
        expect(stations()[1]).toEqual(['done', 'Sent, doneto GitHub'])
    })

    it('does not call a run cancelled that a late report ended', async () => {
        api.events = [
            event(at('09:05:00'), {
                type: 'late_update',
                fromStatus: 'timed_out',
                toStatus: 'succeeded',
                actor: 'system:legacy_shim',
                payload: { source: 'legacy_shim', report: 'success', status: 'succeeded' }
            })
        ]
        await open()

        expect(container.querySelector('.note')).toBeNull()
        expect(container.textContent).not.toContain('stays cancelled')
    })

    it('does not show the commit of a later build as the run’s', async () => {
        await open({ releaseChanged: true })

        expect(facts()).toContainEqual(['Commit', 'Built again since'])
        expect(container.textContent).not.toContain('abcdef0')
    })

    it.each([
        ['https://ci.acme.test/x', 'The run there'],
        [null, undefined]
    ])('does not print the run’s own id as the provider’s (link: %s)', async (url, name) => {
        await open({ external: { id: 'run-7', url } })

        expect(facts().find(([label]) => label === 'Links')?.[1]).toBe(name)
    })

    it('warns of nothing for a run cancelled before it was sent', async () => {
        await open({ status: 'cancelled', ...unsent })

        expect(container.querySelector('.note')).toBeNull()
    })

    it('says nothing of a rebuilt release to a run that no longer waits for approval', async () => {
        await open({ status: 'running', releaseChanged: true, startedAt: new Date().toISOString() })

        expect(container.querySelector('.note')).toBeNull()
    })

    it.each([
        ['callback', 18, 'No updates for 18m 00s'],
        ['callback', 2880, 'No updates for 48h 00m'],
        ['callback', 14, undefined],
        ['manual', 18, undefined]
    ] as const)('says a running %s run has gone quiet after %i minutes: %s', async (mode, minutes, title) => {
        api.events = [event(minutesAgo(minutes))]
        await open({ status: 'running', resultMode: mode, finishedAt: null })

        expect(note()).toBe(title)
    })

    it('does not take Grant’s own failed look at the provider for a word from the run', async () => {
        api.events = [event(minutesAgo(20)), event(minutesAgo(1), { id: 2, type: 'error' })]
        await open({ status: 'running', startedAt: minutesAgo(30), finishedAt: null })

        expect(note()).toBe('No updates for 20m 00s')
    })

    const attempt = event(minutesAgo(2), { type: 'dispatch_attempt' })
    const sending = { ...attempt, createdAt: justNow(), id: 3 }
    const unclear = 'Grant cannot tell whether it started'
    const lost = (reason: string) =>
        event(minutesAgo(1), { id: 2, type: 'dispatch_result', payload: { uncertain: true, reason } })

    it.each([
        ['being sent', [sending], undefined, 'sending'],
        ['left without an answer', [attempt], unclear, 'not known yet'],
        ['unanswered', [attempt, lost('timeout')], 'It was sent and no answer came back', 'no answer yet'],
        ['answered by a fault', [attempt, lost('unavailable')], unclear, 'not known yet'],
        ['answered oddly', [attempt, lost('unknown')], unclear, 'not known yet'],
        ['taken', [attempt, lost('accepted')], 'Sent, and Grant is looking for the run', 'not found yet'],
        ['sent again', [lost('error'), sending], undefined, 'sending']
    ])('says of a send that is %s only what the record has', async (_name, events, title, said) => {
        api.events = events
        await open({
            status: 'queued',
            startedAt: null,
            unstarted: 'not_known',
            finishedAt: null,
            dispatchUncertain: true
        })

        expect(note()).toBe(title)
        expect(stations()[1]?.[1]).toContain(said)
    })

    it.each([
        ['callback', undefined, 'It may still be running at GitHub.'],
        ['manual', undefined, 'Check whether the work was done'],
        ['callback', 'Check the run at the provider.', 'Check the run at the provider.']
    ] as const)('advises once on a %s run that timed out (hint: %s)', async (resultMode, hint, advice) => {
        await open({ status: 'timed_out', resultMode, result: { error: { message: 'Too long.', hint } } })

        expect(text('.note')).toContain(advice)
        expect(text('.note')?.includes('may still be running')).toBe(advice.includes('may still'))
    })

    it.each([
        ['callback', 'See what went wrong at GitHub before running the action again.'],
        ['manual', 'It was marked as failed by hand.']
    ] as const)('gives the next step of a %s run that failed without a word', async (resultMode, step) => {
        await open({ status: 'failed', resultMode })

        expect(alert()).toContain(step)
        expect(container.querySelector('.note a')?.getAttribute('href')).toBe('https://ci.acme.test/runs/981')
    })

    it.each([
        [{ status: 'cancelled', result: { note: 'Stopped by hand' } }, undefined],
        [{ status: 'failed', result: { note: 'Stopped by hand', error: { message: 'exit 1' } } }, 'exit 1'],
        [{ status: 'failed', result: { note: 'Stopped by hand' } }, 'Stopped by hand']
    ] as const)('shows a note exactly once (%#)', async (patch, said) => {
        await open(patch)

        expect(text('.said')).toBe(said)
        expect(container.textContent?.split('Stopped by hand')).toHaveLength(2)
    })

    it('says why a run cannot be read, and reads it again when asked', async () => {
        api.refusal = [500, 'The run cannot be read now.']
        await open()

        expect(text('h1')).toBe('Run #7')
        expect(alert()).toContain('The run cannot be read now.')
        api.refusal = null
        await press('Read again')

        expect(text('h1')).toBe('Deploy · Run #7')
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

        it('does not call a run silent for what it has not been able to read', async () => {
            api.events = [event(minutesAgo(5))]
            await open({ status: 'running', finishedAt: null })

            api.refusal = [500, 'Not now.']
            vi.setSystemTime(Date.now() + 20 * 60_000)
            await pass(6)

            expect(container.textContent).toContain('So this page may be out of date.')
            expect(container.textContent).not.toContain('No updates for')
        })

        it('writes a day’s name small after other words', async () => {
            vi.setSystemTime('2026-12-09T12:00:00.000Z')
            await open()

            expect(text('.runhead__clock')).toMatch(/finished yesterday, \d\d:02:58$/)
        })

        it('says a status that changes while it is open, once, and none on arrival', async () => {
            const said = () => container.querySelector('p.sr[role="status"]')?.textContent
            await open({ status: 'running', finishedAt: null })
            await pass(6)
            expect(said()).toBe('')

            api.run = run({ status: 'succeeded' })
            await pass(6)

            expect(said()).toBe('Run #7: Succeeded')
        })

        it('says nothing of a status on the way from one run back to another', async () => {
            const rest = globalThis.fetch
            vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
                if (url !== '/api/v1/projects/web/runs/8') return rest(url, init)
                const other = run({ id: 'run-8', number: 8 })

                return Promise.resolve(Response.json({ run: other, events: [], olderEvents: false }))
            })
            const router = await open({ status: 'running', finishedAt: null })
            const go = async (to: string) => {
                await waitInAct(() => router.navigate({ to }))
                await settle()
            }

            await go('/projects/web/runs/8')
            expect(text('h1')).toBe('Deploy · Run #8')
            // Read before, so it is shown at once, where the other run just was.
            await go('/projects/web/runs/7')

            expect(text('h1')).toBe('Deploy · Run #7')
            expect(text('p.sr[role="status"]')).toBe('')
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

describe('the page of a run in Thai', () => {
    it('says why a run did not start, and what runs where, in Thai', async () => {
        await chooseLocale('th')
        await open({
            status: 'dispatch_failed',
            unstarted: 'never',
            startedAt: null,
            finishedAt: at('09:00:11'),
            external: null,
            result: { error: { message: 'The trigger is missing.' } }
        } as Partial<RunDetail>)

        expect(container.textContent).toContain('Deploy ไม่ได้เริ่ม')
        expect(container.textContent).toContain('ไม่มีอะไรได้รันบน Production')
        expect(container.textContent).toContain('รันที่ไหน')
        expect(container.textContent).toContain('The trigger is missing.')
    })

    it('says Grant’s own reason for a failure in Thai, and marks as English what has no Thai', async () => {
        await chooseLocale('th')
        const ended = { status: 'dispatch_failed' as const, unstarted: 'never' as const, startedAt: null }
        const said = { message: 'The provider call failed.', hint: 'Check at the provider.' }
        await open({ ...ended, result: { error: { ...said, words: { id: 'failure.withheld_message' } } } })
        const reason = () => container.querySelector('.said')
        const hint = () => container.querySelector('.said + p')

        expect(reason()?.textContent).toContain('เรียกผู้ให้บริการไม่สำเร็จ')
        expect(reason()?.querySelector('[lang]')).toBeNull()
        expect(hint()?.querySelector('[lang="en"]')?.textContent).toBe('Check at the provider.')
    })

    it('says in Thai each sentence of why a run was ended at its time limit', async () => {
        await chooseLocale('th')
        const words = {
            message: [{ id: 'failure.status_unread_as' }, { id: 'failure.not_answered' }],
            hint: [{ id: 'failure.check_run' }]
        }
        await open({
            status: 'timed_out',
            startedAt: at('09:00:10'),
            finishedAt: at('10:00:00'),
            result: { error: { message: 'Past its limit.', hint: 'Check the run.', words } }
        })

        expect(container.querySelector('.said')?.textContent).toContain('ผู้ให้บริการไม่ตอบในเวลา')
        expect(container.querySelector('.said [lang]')).toBeNull()
        expect(container.querySelector('.said + p')?.textContent).toContain('ก่อนรัน Action อีกครั้ง')
    })

    it('marks as English only what a connector said among Grant’s sentences', async () => {
        await chooseLocale('th')
        const message = [{ id: 'failure.search_failed_as' }, { english: 'The provider said no.' }]
        const error = { message: 'Its last search failed.', words: { message } }
        await open({ status: 'timed_out', finishedAt: at('10:00:00'), result: { error } })
        const marked = [...container.querySelectorAll('.said [lang="en"]')]

        expect(container.querySelector('.said')?.textContent).toContain('ล้มเหลว: The provider said no.')
        expect(marked.map((each) => each.textContent)).toEqual(['The provider said no.'])
    })

    it('writes the running station’s since in Thai', async () => {
        await chooseLocale('th')
        await open({ status: 'running', startedAt: at('09:00:10') })

        expect(container.textContent).toContain('ตั้งแต่')
    })

    it('writes the unknown start in the Sent station in Thai', async () => {
        await chooseLocale('th')
        await open({ status: 'cancelled', unstarted: 'not_known', startedAt: null, finishedAt: null })

        expect(container.textContent).toContain('ไม่ทราบ')
    })

    it('tells a screen reader where each step stands in Thai', async () => {
        await chooseLocale('th')
        await open({ status: 'running', startedAt: at('09:00:10') })

        const said = [...container.querySelectorAll('.trail .name .sr')].map((each) => each.textContent)
        expect(said).toContain(', ขั้นปัจจุบัน')
        expect(said).toContain(', เสร็จแล้ว')
        expect(said.join()).not.toMatch(/[a-z]/i)
    })
})
