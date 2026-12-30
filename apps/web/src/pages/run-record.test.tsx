// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The record of a run: what each event says, and how older ones are read.

import { onlineManager } from '@tanstack/react-query'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunDetail, RunEvent } from '../api.ts'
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
    settle
} from './project-pages.fixtures.tsx'
import { eventText } from './run-words.ts'

scriptedPages()

const event = (id: number, patch: Partial<RunEvent> = {}): RunEvent => ({
    id,
    type: 'provider_update',
    fromStatus: null,
    toStatus: null,
    actor: 'system',
    by: null,
    payload: { providerStatus: `step ${id}` },
    createdAt: '2026-12-08T09:00:00.000Z',
    ...patch
})

const kim = { id: 'u-2', name: 'Kim' }
const run = {
    id: 'run-7',
    status: 'succeeded',
    action: { id: 'ship', label: 'Deploy' },
    executor: 'github.workflow_dispatch',
    resultMode: 'callback',
    unstarted: 'never',
    checklist: { items: [{ id: 'smoke', text: 'Smoke test passed' }] },
    approval: { decisions: [{ by: kim, decision: 'approved', comment: 'Looks right', at: '' }] }
} as unknown as RunDetail

const changed = (fromStatus: string | null, toStatus: string, payload: object = {}) =>
    ({ type: 'status_changed', fromStatus, toStatus, payload }) as Partial<RunEvent>
const byKim = { actor: 'user:u-2', by: kim }
const byRun = { actor: 'run_token' }
const result = (payload: Record<string, unknown>) => ({ type: 'dispatch_result' as const, payload })
const failedToSend = (error: object) => changed('queued', 'dispatch_failed', { error })

// Each payload is as its writer stores it: core, the stores and the server's dispatch refusal.
describe('what an event of a run says', () => {
    it.each([
        [{ ...byKim, ...changed(null, 'queued') }, 'Kim asked to run Deploy'],
        [{ actor: 'token:0000-9f3c', ...changed(null, 'queued') }, 'CI token ·9f3c asked to run Deploy'],
        [
            { actor: 'user:u-9', by: { id: 'u-9', name: null }, ...changed(null, 'queued') },
            'Someone ·u-9 asked to run Deploy'
        ],
        [
            {
                ...byKim,
                type: 'approval',
                payload: { decision: 'approved', approvalId: 'a', approvals: 1, required: 2 }
            },
            'Kim approved, 1 of 2',
            '“Looks right”'
        ],
        [
            { ...byKim, ...changed('awaiting_approval', 'queued', { approvals: 2, required: 2 }) },
            'Kim approved, 2 of 2',
            '“Looks right”'
        ],
        [
            {
                actor: 'user:u-3',
                by: null,
                ...changed('awaiting_approval', 'rejected', { decision: 'rejected' })
            },
            'Someone ·u-3 rejected it'
        ],
        [
            changed('awaiting_approval', 'expired', { reason: 'approval_expired' }),
            'It expired before it was approved'
        ],
        [
            changed('queued', 'expired', { reason: 'release_changed' }),
            'It expired: the release was built again'
        ],
        [
            changed('awaiting_approval', 'expired', { reason: 'config_changed' }),
            'It expired: the project’s configuration changed'
        ],
        [
            changed('queued', 'expired', { reason: 'release_failed' }),
            'It expired: the build of the release failed'
        ],
        [changed('queued', 'expired', { reason: 'something_new' }), 'It expired'],
        [
            {
                ...byKim,
                ...changed('queued', 'cancelled', { cancelReason: 'requester', comment: 'Wrong tag' })
            },
            'Kim cancelled it',
            '“Wrong tag”'
        ],
        [
            {
                ...byKim,
                ...changed('queued', 'cancelled', {
                    cancelReason: 'admin',
                    confirmedMayStillBeRunning: true,
                    comment: 'Stuck'
                })
            },
            'Kim cancelled it',
            '“Stuck” It may still be running at GitHub.'
        ],
        [
            changed('running', 'cancelled', { providerStatus: 'cancelled', cancelReason: 'provider' }),
            'GitHub cancelled it'
        ],
        [
            { ...byRun, ...changed('running', 'cancelled', { source: 'callback', note: 'Stopped by hand' }) },
            'The run reported that it was cancelled',
            'Stopped by hand'
        ],
        [
            { actor: 'system:legacy_shim', ...changed('queued', 'running', { source: 'legacy_shim' }) },
            'The run reported that it had started'
        ],
        [
            { ...byRun, ...changed('running', 'succeeded', { source: 'callback' }) },
            'The run reported that it succeeded'
        ],
        [{ type: 'dispatch_attempt', payload: { attempt: 1 } }, 'Sending'],
        [{ type: 'dispatch_attempt', payload: { attempt: 3 } }, 'Sending again, attempt 3'],
        [
            result({ uncertain: true, reason: 'accepted' }),
            'GitHub accepted it',
            'Grant is looking for the run it started'
        ],
        [result({ uncertain: true, reason: 'timeout' }), 'No answer came back'],
        [result({ uncertain: true, reason: 'unavailable' }), 'Grant cannot tell whether it started'],
        [
            {
                type: 'error',
                payload: {
                    during: 'dispatch',
                    code: 'conflict',
                    message: 'api.acme.test answered HTTP 409.',
                    hint: 'Check at the provider whether anything started before you run the action again. If nothing did, cancel this run.'
                }
            },
            'Grant cannot tell whether it started',
            'api.acme.test answered HTTP 409. Check at the provider whether anything started before you run the action again. If nothing did, cancel this run.'
        ],
        [result({ retry: true, code: 'rate_limited' }), 'Not sent, to be tried again'],
        [
            result({ retry: true, code: 'cancelled', stopped: true }),
            'Not sent: Grant was stopping',
            'It is to be sent again'
        ],
        [result({ externalRef: '981' }), 'It is run 981 at GitHub'],
        // The HTTP connector's stand-in when the target names no run.
        [result({ externalRef: 'run-7' }), 'Grant recorded the answer to the send'],
        [changed('queued', 'running'), 'Sent to GitHub'],
        [
            failedToSend({ code: 'invalid_request', message: '422 No trigger', providerStatus: 422 }),
            'GitHub answered 422, and it did not start',
            '422 No trigger'
        ],
        [failedToSend({ code: 'egress_blocked', message: 'Blocked.' }), 'It was not sent', 'Blocked.'],
        [
            failedToSend({ code: 'dispatch_frozen', message: 'A freeze is on.' }),
            'Grant did not send it',
            'A freeze is on.'
        ],
        [failedToSend({ code: 'dispatch_attempt_limit' }), 'Grant did not send it'],
        [
            { type: 'error', payload: { during: 'dispatch', message: 'Refused.', providerStatus: 409 } },
            'Grant cannot tell whether it started',
            'Refused. GitHub answered 409.'
        ],
        [
            { type: 'error', payload: { during: 'dispatch', message: 'Run 14091.', providerStatus: 409 } },
            'Grant cannot tell whether it started',
            'Run 14091. GitHub answered 409.'
        ],
        [failedToSend({ code: 'correlation_timeout' }), 'Grant gave up looking for it'],
        [
            changed('running', 'timed_out', { error: { code: 'run_timed_out', message: 'No result' } }),
            'Grant stopped waiting',
            'No result'
        ],
        [
            { ...byKim, ...changed('running', 'failed', { note: 'Smoke test broke' }) },
            'Kim marked it failed',
            'Smoke test broke'
        ],
        [changed('running', 'succeeded', { providerStatus: 'success' }), 'GitHub reports that it succeeded'],
        [changed('queued', 'succeeded'), 'Sent to GitHub', 'It answered that it was done'],
        [
            { type: 'provider_update', payload: { providerStatus: 'queued', note: 'Waiting for a runner' } },
            'GitHub said queued',
            'Waiting for a runner'
        ],
        [
            { ...byRun, type: 'callback_event', payload: { note: '10% of traffic' } },
            'A report from the run',
            '10% of traffic'
        ],
        [
            { ...byRun, type: 'callback_event', payload: { status: 'failed' } },
            'The run reported that it failed'
        ],
        [
            { ...byRun, type: 'late_update', toStatus: 'succeeded', payload: { source: 'callback' } },
            'The run reported afterwards that it succeeded'
        ],
        [
            { ...byKim, type: 'checklist_item', payload: { itemId: 'smoke', checked: true } },
            'Kim ticked “Smoke test passed”'
        ],
        [
            { ...byKim, type: 'checklist_item', payload: { itemId: 'gone', checked: false } },
            'Kim unticked a step'
        ],
        [
            { type: 'error', payload: { during: 'status', code: 'unavailable', message: '502 from GitHub' } },
            'Grant could not ask GitHub how it goes',
            '502 from GitHub'
        ],
        [
            { type: 'error', payload: { during: 'correlation', code: 'timeout', message: 'Too slow.' } },
            'Grant could not look for the run',
            'Too slow.'
        ],
        [
            {
                type: 'error',
                payload: {
                    during: 'callback',
                    code: 'callback_mismatch',
                    reported: 'failed',
                    provider: 'succeeded'
                }
            },
            'The run and GitHub disagree',
            'The run reported that it failed; GitHub says that it succeeded, which stands'
        ],
        [{ type: 'from_a_newer_server', payload: {} }, 'Grant recorded something this page cannot describe']
    ] as Array<[Partial<RunEvent>, string, string?]>)('%#: %j', (patch, what, more) => {
        const [said, rest] = eventText(event(1, { payload: {}, ...patch }), run)

        expect([said, rest]).toEqual([what, more])
    })

    it('says Grant found a run whose send went unanswered', () => {
        const found = event(2, changed('queued', 'running'))

        expect(eventText(found, run, { lost: true })).toEqual(['Grant found it at GitHub'])
    })

    it.each([
        [{ code: 'response_too_large', message: 'Too large.' }],
        [{ code: 'invalid_request', message: '409', providerStatus: 409 }],
        [{ code: 'dispatch_attempt_limit' }]
    ])('does not say that a run Grant cannot vouch for was not sent: %j', (error) => {
        const unsure = { ...run, unstarted: 'not_known' } as RunDetail

        expect(eventText(event(2, failedToSend(error)), unsure)[0]).toBe(
            'Grant cannot tell whether it started'
        )
    })

    it.each([
        [changed('queued', 'running'), 'Started'],
        [changed('queued', 'succeeded'), 'Deploy: succeeded'],
        [failedToSend({ code: 'egress_blocked' }), 'It did not start'],
        [failedToSend({ code: 'dispatch_frozen' }), 'Grant did not start it']
    ])('says nothing of an executor where the settings cannot be read (%#)', (patch, what) => {
        const unread = { ...run, executor: null, resultMode: null } as RunDetail

        expect(eventText(event(2, patch), unread)[0]).toBe(what)
    })

    it.each([
        [true, 'Grant gave up sending it'],
        [null, 'It did not start']
    ])('words Grant’s own refusal by whether a send was tried (%s)', (tried, what) => {
        const refusal = event(2, failedToSend({ code: 'dispatch_frozen' }))

        expect(eventText(refusal, run, { tried })[0]).toBe(what)
    })

    it('says only that it started where what was read does not say how', () => {
        expect(eventText(event(2, changed('queued', 'running')), run, { lost: null })).toEqual([
            'Started at GitHub'
        ])
    })

    it('writes the unfollowed detail in Thai', async () => {
        await chooseLocale('th')
        const unfollowed = { ...run, resultMode: 'fire_and_forget' } as RunDetail

        expect(eventText(event(2, changed('queued', 'succeeded')), unfollowed, { lost: true })).toEqual([
            'Grant พบที่ GitHub',
            'Grant ไม่ติดตาม'
        ])
    })

    it('says of a run that is not followed, too, that Grant found it', () => {
        const unfollowed = { ...run, resultMode: 'fire_and_forget' } as RunDetail

        expect(eventText(event(2, changed('queued', 'succeeded')), unfollowed, { lost: true })).toEqual([
            'Grant found it at GitHub',
            'Grant does not follow it'
        ])
    })

    it('says no more that it may be running once the run has said how it ended', () => {
        const cancel = changed('running', 'cancelled', { confirmedMayStillBeRunning: true, comment: 'Stuck' })

        expect(eventText(event(2, { ...byKim, ...cancel }), run, { ended: true })).toEqual([
            'Kim cancelled it',
            '“Stuck”'
        ])
    })
})

const api = {
    status: 'succeeded',
    result: null as object | null,
    /** Whether a page of older events has more after it. */
    full: true,
    detail: {} as object,
    down: false,
    refused: 500,
    identity: 0,
    olderEvents: false,
    latest: [event(1)],
    older: (_after: number): RunEvent[] | null => null,
    asked: [] as number[]
}

beforeEach(() => {
    Object.assign(api, {
        status: 'succeeded',
        result: null,
        full: true,
        detail: {},
        down: false,
        refused: 500,
        identity: 0,
        olderEvents: false,
        latest: [event(1)],
        older: () => null,
        asked: []
    })
    server.published = null

    const rest = globalThis.fetch
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            const address = new URL(url, 'https://grant.test')
            const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

            if (address.pathname === '/api/v1/runs/run-7/events') {
                const after = Number(address.searchParams.get('after'))
                api.asked.push(after)
                const events = api.older(after)

                return events
                    ? json(200, { events, newerEvents: api.full })
                    : json(api.refused, { code: 'unexpected', detail: 'The record cannot be read now.' })
            }
            if (address.pathname === '/api/v1/me') api.identity += 1
            if (address.pathname !== '/api/v1/projects/web/runs/7') return rest(url, init)
            if (api.down) return json(500, { code: 'internal', detail: 'Not now.' })

            const shown = {
                ...run,
                id: 'run-7',
                number: 7,
                status: api.status,
                project: { id: 'p-1', slug: 'web', name: 'Web' },
                environment: null,
                requester: kim,
                release: { id: 'rel-1', tag: 'v1', version: '1', commitSha: null },
                approvals: { required: 0, recorded: 0 },
                approval: null,
                createdAt: '2026-12-08T09:00:00.000Z',
                startedAt: '2026-12-08T09:00:10.000Z',
                finishedAt: '2026-12-08T09:01:00.000Z',
                inputs: [],
                reason: null,
                result: api.result,
                external: null,
                ...api.detail
            }

            return json(200, { run: shown, events: api.latest, olderEvents: api.olderEvents })
        })
    )
})

afterEach(async () => {
    await chooseLocale('en', false)
})

const rows = () => [...container.querySelectorAll('.trail--timed > li .name')].map((name) => name.textContent)
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => event(from + i))

describe('the record of a run', () => {
    it('dates each event, marks a change of state with its stamp and says it is complete', async () => {
        api.latest = [event(1, { ...changed('queued', 'running') }), event(2)]
        await render('/projects/web/runs/7')

        expect(rows()).toEqual(['Sent to GitHub', 'GitHub said step 2'])
        expect(container.querySelector('.trail__time time')?.getAttribute('datetime')).toBe(
            '2026-12-08T09:00:00.000Z'
        )
        expect(container.querySelector('.trail__mark .sr')?.textContent).toBe('Running')
        expect(container.querySelector('.record__head')?.textContent).toBe('The recordComplete')
        expect(button('Show older events')).toBeUndefined()
    })

    it('writes its times in the language shown now after a switch', async () => {
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => Date.parse('2026-12-20T12:00:00.000Z'))
        try {
            await render('/projects/web/runs/7')
            const before = container.querySelector('.trail__time')?.textContent

            await chooseLocale('th')
            await settle()

            const after = container.querySelector('.trail__time')?.textContent
            expect(after).not.toBe(before)
            expect(after).toContain('ธ.ค.')
        } finally {
            clock.mockRestore()
        }
    })

    it('gives the request the plain dot, and an approval its own mark', async () => {
        api.latest = [
            event(1, changed(null, 'awaiting_approval')),
            event(2, { type: 'approval', payload: { approvals: 1, required: 2 } }),
            event(3, changed('awaiting_approval', 'queued', { approvals: 2, required: 2 })),
            event(4, changed('awaiting_approval', 'rejected'))
        ]
        await render('/projects/web/runs/7')

        const marks = [...container.querySelectorAll('.trail--timed > li')].map(
            (li) => li.querySelector('.trail__mark .sr')?.textContent ?? 'dot'
        )
        expect(marks).toEqual(['dot', 'Approved', 'Approved', 'Rejected'])
    })

    const early = (id: number) => ({ ...event(id), createdAt: '2026-12-08T08:00:00.000Z' })
    const told = (...ids: number[]) => ids.map((id) => `GitHub said step ${id}`)
    const head = () => container.querySelector('.record__head')?.textContent

    it('reads again from before what was new, so that an event written late is not lost', async () => {
        Object.assign(api, { status: 'running', detail: { finishedAt: null } })
        api.olderEvents = true
        api.full = false
        api.latest = range(61, 62)
        api.older = (after) =>
            after === 0 ? [early(57), early(58), event(60)] : [early(59), early(60), early(61)]
        await render('/projects/web/runs/7')
        await press('Show older events')

        expect(rows()).toEqual(told(57, 58, 60, 61, 62))
        expect(head()).toBe('The recordFollowing live')
        await press('Show older events')
        expect(api.asked).toEqual([0, 58])
        expect(rows()).toEqual(told(57, 58, 59, 60, 61, 62))
        expect(button('Show older events')).toBeUndefined()
        expect(head()).toBe('The recordFollowing live')
    })

    it('keeps the focus on “Show older events” while they are read', async () => {
        Object.assign(api, { status: 'running', detail: { finishedAt: null } })
        api.olderEvents = true
        api.latest = range(5, 6)
        await render('/projects/web/runs/7')
        const rest = globalThis.fetch
        vi.stubGlobal(
            'fetch',
            vi.fn((url: string, init?: RequestInit) =>
                url.includes('/events') ? new Promise<Response>(() => {}) : rest(url, init)
            )
        )
        const older = button('Show older events') as HTMLButtonElement
        await act(async () => older.focus())

        await press('Show older events')

        expect(older.textContent).toBe('Reading…')
        expect(older.disabled).toBe(false)
        expect(document.activeElement).toBe(older)
    })

    it('counts a place as settled only a minute after it was first read, however often it is asked', async () => {
        Object.assign(api, { status: 'running', detail: { finishedAt: null } })
        api.olderEvents = true
        api.full = false
        api.latest = range(5, 6)
        api.older = () => range(1, 6)
        await render('/projects/web/runs/7')
        await press('Show older events')
        await press('Show older events')
        expect(button('Show older events')).toBeDefined()

        const real = Date.now.bind(Date)
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + 61_000)
        await press('Show older events')
        clock.mockRestore()

        expect(api.asked).toEqual([0, 0, 0])
        expect(rows()).toEqual(told(1, 2, 3, 4, 5, 6))
        expect(button('Show older events')).toBeUndefined()
    })

    it('does not count a read that failed as the first look at its place', async () => {
        Object.assign(api, {
            status: 'running',
            detail: { finishedAt: null },
            olderEvents: true,
            full: false
        })
        api.latest = range(5, 6)
        await render('/projects/web/runs/7')
        await press('Show older events')

        const real = Date.now.bind(Date)
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + 61_000)
        api.older = () => range(1, 6)
        await press('Show older events')
        clock.mockRestore()

        expect(rows()).toEqual(told(1, 2, 3, 4, 5, 6))
        expect(button('Show older events')).toBeDefined()
    })

    it('does not take a run long over for settled while it still takes reports', async () => {
        const result = { error: { code: 'cancelled_unconfirmed' } }
        Object.assign(api, { status: 'cancelled', result, detail: { unstarted: null }, full: false })
        Object.assign(api, { olderEvents: true, latest: range(5, 6), older: () => range(1, 6) })
        await render('/projects/web/runs/7')
        await press('Show older events')

        expect(button('Show older events')).toBeDefined()
    })

    it('looks for what was new in a full page too', async () => {
        Object.assign(api, { status: 'running', detail: { finishedAt: null } })
        api.olderEvents = true
        api.latest = range(61, 62)
        api.older = (after) => (after === 0 ? [early(57), early(58), event(60)] : range(59, 62))
        await render('/projects/web/runs/7')
        await press('Show older events')
        await press('Show older events')

        expect(api.asked).toEqual([0, 58])
        expect(rows()).toEqual(told(57, 58, 59, 60, 61, 62))
    })

    it('reads a run that is long over in one press', async () => {
        api.olderEvents = true
        api.full = false
        api.latest = range(5, 6)
        api.older = () => range(1, 6)
        await render('/projects/web/runs/7')
        await press('Show older events')

        expect(button('Show older events')).toBeUndefined()
        expect(head()).toBe('The recordComplete')
    })

    it('keeps what was read as the latest events move on past it', async () => {
        api.status = 'running'
        api.olderEvents = true
        api.latest = range(3, 4)
        api.older = (after) => (after === 0 ? range(1, 4) : range(5, 8))
        await render('/projects/web/runs/7')
        await press('Show older events')

        api.latest = range(7, 8)
        await act(async () => queries.invalidateQueries({ queryKey: ['run'] }))
        await settle()
        expect(rows()).toEqual(told(1, 2, 3, 4, 7, 8))
        await press('Show older events')
        expect(rows()).toEqual(told(1, 2, 3, 4, 5, 6, 7, 8))
    })

    it('tells a doubtful send and what was said of it in one row', async () => {
        api.latest = [
            event(1, { type: 'dispatch_result', payload: { uncertain: true, reason: 'timeout' } }),
            event(2, {
                type: 'error',
                payload: { during: 'dispatch', message: 'Too slow.', hint: 'Look first.' }
            })
        ]
        await render('/projects/web/runs/7')

        expect(rows()).toEqual(['No answer came back'])
        expect(container.querySelector('.trail--timed .trail__detail')?.textContent).toBe(
            'Too slow. Look first.'
        )
    })

    it.each([
        ['is past its token', { timeoutAt: '2020-01-01T00:00:00.000Z' }],
        ['is a checklist', { executor: 'manual.checklist' }],
        ['was never sent', { unstarted: 'never' }]
    ])('calls the record of a timed out run that %s complete', async (_name, detail) => {
        Object.assign(api, { status: 'timed_out', detail: { unstarted: null, ...detail } })
        await render('/projects/web/runs/7')

        expect(head()).toBe('The recordComplete')
    })

    it('says Grant found a run that got under way long after its send', async () => {
        api.latest = [
            event(1, { type: 'dispatch_attempt', payload: { attempt: 1 } }),
            event(2, { ...changed('queued', 'running'), createdAt: '2026-12-08T09:01:30.000Z' })
        ]
        await render('/projects/web/runs/7')

        expect(rows()).toEqual(['Sending', 'Grant found it at GitHub'])
    })

    it('shows the links a report gave, those that lead to the web', async () => {
        const links = [
            { label: 'Build log', url: 'https://ci.acme.test/log' },
            { label: 'Trap', url: 'javascript:alert(1)' },
            { url: 'http://acme.test/plain' }
        ]
        api.latest = [event(1, { type: 'late_update', actor: 'run_token', payload: { links } })]
        await render('/projects/web/runs/7')

        const shown = [...container.querySelectorAll('.trail--timed a')]
        expect(shown.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
            ['Build log', 'https://ci.acme.test/log'],
            ['http://acme.test/plain', 'http://acme.test/plain']
        ])
    })

    it.each([
        ['timed_out', null],
        ['dispatch_failed', { error: { code: 'correlation_timeout' } }],
        ['cancelled', { error: { code: 'cancelled_unconfirmed' } }]
    ])('does not call the record of a %s run complete while reports are taken', async (status, result) => {
        Object.assign(api, { status, result, detail: { unstarted: null, resultMode: 'manual' } })
        await render('/projects/web/runs/7')

        expect(container.querySelector('.record__head')?.textContent).toBe('The record')
    })

    it('does not call a record complete just after the run ended, as events are still taken', async () => {
        api.detail = { unstarted: null, finishedAt: new Date(Date.now() - 60_000).toISOString() }
        await render('/projects/web/runs/7')

        expect(container.querySelector('.record__head')?.textContent).toBe('The record')
    })

    it('does not say it follows a run it cannot read', async () => {
        api.status = 'running'
        await render('/projects/web/runs/7')
        expect(container.querySelector('.record__head')?.textContent).toBe('The recordFollowing live')

        api.down = true
        await act(async () => queries.invalidateQueries({ queryKey: ['run'] }))
        await settle()
        expect(container.querySelector('.record__head')?.textContent).toBe('The record')
    })

    it('says that older events wait for the browser to be online', async () => {
        api.olderEvents = true
        api.latest = range(5, 6)
        await render('/projects/web/runs/7')
        await act(async () => onlineManager.setOnline(false))
        await press('Show older events')

        expect(container.textContent).toContain('Older events are read once it is back online.')
        expect(button('Show older events')).toBeUndefined()
        await act(async () => onlineManager.setOnline(true))
    })

    it('tells two people without a name apart', async () => {
        const unnamed = (id: number, by: string, approvals: number) =>
            event(id, {
                type: 'approval',
                actor: `user:${by}`,
                by: { id: by, name: null },
                payload: { approvals, required: 2 }
            })
        api.latest = [unnamed(1, 'u-1a2b', 1), unnamed(2, 'u-3c4d', 2)]
        await render('/projects/web/runs/7')

        expect(rows()).toEqual([
            'Someone ·1a2b, id ending 1a2b approved, 1 of 2',
            'Someone ·3c4d, id ending 3c4d approved, 2 of 2'
        ])
    })

    it('does not change a sentence as the send that explains it is read', async () => {
        api.olderEvents = true
        api.latest = [event(5, changed('queued', 'running'))]
        api.older = () => [event(4, result({ uncertain: true, reason: 'timeout' }))]
        await render('/projects/web/runs/7')

        expect(rows()).toEqual(['Started at GitHub'])
        await press('Show older events')
        expect(rows()).toEqual(['No answer came back', 'Started at GitHub'])
    })

    it('reads older events from the start until they reach the latest, each shown once', async () => {
        api.olderEvents = true
        api.latest = range(5, 6)
        api.older = (after) => (after === 0 ? range(1, 2) : range(3, 6))
        await render('/projects/web/runs/7')

        await press('Show older events')
        expect(rows()).toEqual([1, 2, 5, 6].map((id) => `GitHub said step ${id}`))
        await press('Show older events')

        expect(rows()).toEqual([1, 2, 3, 4, 5, 6].map((id) => `GitHub said step ${id}`))
        expect(button('Show older events')).toBeUndefined()
        expect(api.asked).toEqual([0, 2])
    })

    it('says when older events cannot be read, and reads them when asked again', async () => {
        api.olderEvents = true
        api.latest = range(5, 6)
        await render('/projects/web/runs/7')

        await press('Show older events')
        expect(alert()).toContain('The record cannot be read now.')
        expect(alert()).toContain('So not all of the record is shown.')
        api.older = () => range(1, 6)
        await press('Show older events')

        expect(rows()).toHaveLength(6)
    })

    it('goes on from what it read before, after the page was left and opened again', async () => {
        api.olderEvents = true
        api.latest = range(5, 6)
        api.older = (after) => (after === 0 ? range(1, 2) : range(3, 6))
        const router = await render('/projects/web/runs/7')
        await press('Show older events')

        await act(() => router.navigate({ to: '/projects/$project/releases', params: { project: 'web' } }))
        await act(() =>
            router.navigate({
                to: '/projects/$project/runs/$number',
                params: { project: 'web', number: '7' }
            })
        )
        await settle()
        expect(rows()).toHaveLength(4)
        await press('Show older events')

        expect(rows()).toHaveLength(6)
    })

    it('asks who is signed in when older events are refused', async () => {
        api.olderEvents = true
        api.latest = range(5, 6)
        api.refused = 401
        await render('/projects/web/runs/7')
        const before = api.identity

        await press('Show older events')

        expect(api.identity).toBeGreaterThan(before)
    })

    it.each([
        ['succeeded', false, 'The recordComplete'],
        ['succeeded', true, 'The record'],
        ['running', true, 'The recordFollowing live']
    ])('says of a %s run with older events left: %s, “%s”', async (status, olderEvents, head) => {
        Object.assign(api, { status, olderEvents })
        await render('/projects/web/runs/7')

        expect(container.querySelector('.record__head')?.textContent).toBe(head)
    })

    it('says the record in Thai and keeps a refusal as it was', async () => {
        await chooseLocale('th')
        api.olderEvents = true
        api.latest = [event(1)]
        api.older = () => null
        api.refused = 503

        await render('/projects/web/runs/7')
        await press('แสดงเหตุการณ์เก่ากว่า')

        expect(container.textContent).toContain('จึงไม่แสดงบันทึกทั้งหมด')
        expect(container.textContent).toContain('The record cannot be read now.')
    })
})
