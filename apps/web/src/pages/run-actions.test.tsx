// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What a person does about a run from its page: approve, reject, cancel and run again, against a scripted
// server that answers as the run routes do.

import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunAnswer, RunBlocked, RunDetail } from '../api.ts'
import {
    button,
    container,
    press,
    render,
    scriptedPages,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

const passkey = vi.hoisted(() => ({ signIn: vi.fn(async () => {}) }))

vi.mock('../passkey.ts', () => ({ signInWithPasskey: passkey.signIn }))

scriptedPages()

const approval = (patch: Partial<NonNullable<RunDetail['approval']>> = {}) => ({
    required: 1,
    counting: 0,
    expiresAt: '2026-12-09T09:00:00.000Z',
    decisions: [],
    approvers: { roles: ['approver'], named: 2 },
    mine: { canApprove: true, canReject: true, blocked: null },
    ...patch
})

const blockedFor = (blocked: RunBlocked, canReject = false) =>
    approval({ mine: { canApprove: false, canReject, blocked } })

const run = (patch: Partial<RunDetail> = {}): RunDetail => ({
    id: 'run-7',
    number: 7,
    status: 'awaiting_approval',
    project: { id: 'p-1', slug: 'web', name: 'Web' },
    action: { id: 'ship', label: 'Deploy' },
    environment: { id: 'production', name: 'Production', protected: true },
    releaseRevision: 1,
    requester: { id: 'u-1', name: 'Alice Moreau' },
    source: 'web',
    createdAt: '2026-12-08T09:00:00.000Z',
    startedAt: null,
    unstarted: 'not_yet',
    finishedAt: null,
    updatedAt: '2026-12-08T09:00:00.000Z',
    release: { id: 'rel-1', tag: 'v1.2.0', version: '1.2.0', commitSha: null },
    dispatchUncertain: false,
    approvals: { required: 1, recorded: 0 },
    external: null,
    reason: null,
    inputs: [],
    releaseChanged: false,
    executor: 'github.workflow_dispatch',
    resultMode: 'callback',
    timeoutAt: null,
    result: null,
    approval: approval(),
    ...patch
})

type Answer = [status: number, body: object]

const done: Answer = [200, { run: { id: 'run-7', number: 7, status: 'queued' } }]
const refused = (status: number, code: string, detail: string): Answer => [status, { code, detail }]

const api = {
    run: run(),
    /** What the run is once a press is answered. */
    after: null as RunDetail | null,
    events: [] as RunAnswer['events'],
    answers: [] as Answer[],
    sent: [] as Array<[what: string, body: unknown]>,
    reads: 0
}

beforeEach(() => {
    Object.assign(api, { run: run(), after: null, events: [], answers: [], sent: [], reads: 0 })
    passkey.signIn.mockClear()

    const rest = globalThis.fetch
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            const answer = (status: number, body: object) => new Response(JSON.stringify(body), { status })
            if (url.startsWith('/api/v1/runs/run-7/') && init?.method === 'POST') {
                api.sent.push([url.slice('/api/v1/runs/run-7/'.length), JSON.parse(String(init.body))])
                if (api.after) api.run = api.after

                return answer(...(api.answers.shift() ?? done))
            }
            if (url !== '/api/v1/projects/web/runs/7') return rest(url, init)
            api.reads += 1
            const body: RunAnswer = { run: api.run, events: api.events, olderEvents: false }

            return answer(200, body)
        })
    )
})

const open = (patch: Partial<RunDetail> = {}) => {
    api.run = run(patch)

    return render('/projects/web/runs/7')
}
/** The same, as the person who asked for the run. */
const openOwn = (patch: Partial<RunDetail> = {}) =>
    open({ requester: { id: 'u-owner', name: 'Olive' }, ...patch })
const decision = () => container.querySelector('[aria-labelledby="decide"]')
const said = () => [...container.querySelectorAll('.decide [role="status"]')].find((each) => each.textContent)
const enabled = (label: string) => button(label)?.disabled === false
const field = () => container.querySelector<HTMLInputElement>('.decide input.input') as HTMLInputElement
const textarea = () => container.querySelector('textarea') as HTMLTextAreaElement

describe('deciding on a run that waits', () => {
    it('approves with a comment, says so where the focus is, and reads the run again', async () => {
        api.after = run({ status: 'queued', approval: approval({ mine: null }) })
        await open()

        expect(decision()?.textContent).toContain('Who can approve: the role approver, or 2 named people.')
        await type(field(), '  Checked the migration ')
        const before = api.reads
        await press('Approve and run')

        expect(api.sent).toEqual([['approve', { comment: 'Checked the migration' }]])
        expect(api.reads).toBeGreaterThan(before)
        expect(decision()).toBeNull()
        expect(said()?.textContent).toBe('Your approval is recorded.')
        expect(document.activeElement).toBe(said())
    })

    it('says how far an approval that is not the last one takes it, and sends no empty comment', async () => {
        await open({ approval: approval({ required: 3, counting: 1 }) })
        await press('Approve (2 of 3)')

        expect(api.sent).toEqual([['approve', {}]])
    })

    it('asks why before rejecting, and gives the focus back where that is put away', async () => {
        await open()
        await press('Reject…')

        expect(document.activeElement).toBe(textarea())
        expect(container.textContent).toContain('Alice Moreau can read it')
        expect(button('Reject')?.disabled).toBe(true)
        await press('Cancel')
        expect(document.activeElement).toBe(button('Reject…'))

        await press('Reject…')
        await act(async () => {
            textarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        })
        expect(container.querySelector('textarea')).toBeNull()

        await press('Reject…')
        await type(textarea(), 'Not before the freeze ends')
        await press('Reject')
        expect(api.sent).toEqual([['reject', { comment: 'Not before the freeze ends' }]])
        expect(said()?.textContent).toBe('The run is rejected.')
    })

    it.each([
        [{ code: 'auth.forbidden', title: 'Needs run.approve' }, 'Only an approver of this project'],
        [{ code: 'approval.self_approval', title: 'x' }, 'You asked for this run'],
        [{ code: 'approval.not_eligible', title: 'x' }, 'You are not one of those'],
        [{ code: 'auth.passkey_required', title: 'x' }, 'you have none yet'],
        [{ code: 'run.stale_revision', title: 'Configuration changed' }, 'Configuration changed.']
    ])('keeps a button that cannot be pressed, with why under it: %j', async (blocked, why) => {
        await open({ approval: blockedFor(blocked) })

        expect(decision()?.textContent).toContain(why)
        expect(button('Approve and run')?.disabled).toBe(true)
        expect(button('Reject…')?.disabled).toBe(true)
        expect(button('Approve and run')?.getAttribute('aria-describedby')).toBe('why')
        expect(container.querySelector('.decide input')).toBeNull()
    })

    it('leaves rejecting to who may reject a run that cannot be approved', async () => {
        await open({ approval: blockedFor({ code: 'project.archived', title: 'Project archived' }, true) })

        expect(button('Approve and run')?.disabled).toBe(true)
        expect(enabled('Reject…')).toBe(true)
    })

    it.each(['run.freeze_active', 'run.unavailable', 'run.policy_unavailable'])(
        'leaves rejecting to be judged by the server where %s bars approving alone',
        async (code) => {
            await open({ approval: blockedFor({ code, title: 'Sale', freezeReason: 'Sale week' }) })

            expect(decision()?.textContent).toContain('Sale. Sale week.')
            expect(button('Approve and run')?.disabled).toBe(true)
            expect(enabled('Reject…')).toBe(true)
            expect(button('Reject…')?.hasAttribute('aria-describedby')).toBe(false)
        }
    )

    it('offers nothing more to who has decided', async () => {
        await open({
            approval: blockedFor({ code: 'approval.duplicate', title: 'x', decision: 'approved' })
        })

        expect(decision()?.textContent).toContain('You have already approved this run.')
        expect(button('Reject…')).toBeUndefined()
    })

    it.each(['queued', 'running', 'succeeded'] as const)('asks no decision on a %s run', async (status) => {
        await open({ status })

        expect(decision()).toBeNull()
    })

    it('asks for the passkey where the press needs a fresh one, and then sends the same again', async () => {
        server.passkey = true
        api.answers = [refused(403, 'auth.step_up_required', 'Confirm with your passkey.')]
        await open({ approval: blockedFor({ code: 'auth.step_up_required', title: 'x' }) })

        expect(decision()?.textContent).toContain('confirm with your passkey when you press')
        await type(field(), 'ok')
        await press('Approve and run')
        await press('Confirm with your passkey')

        expect(passkey.signIn).toHaveBeenCalledOnce()
        expect(api.sent).toEqual([
            ['approve', { comment: 'ok' }],
            ['approve', { comment: 'ok' }]
        ])
        expect(said()?.textContent).toBe('Your approval is recorded.')
    })

    it('keeps the refusal on the page after the run has moved on', async () => {
        api.after = run({ status: 'rejected', approval: approval({ mine: null }) })
        api.answers = [refused(409, 'run.invalid_transition', 'The run is rejected.')]
        await open()
        await press('Approve and run')

        expect(decision()).toBeNull()
        expect(container.querySelector('.decide [role="alert"]')?.textContent).toContain(
            'The run is rejected.'
        )
        expect(button('Send again')).toBeUndefined()
    })

    it('offers to send again what may not have arrived', async () => {
        api.answers = [refused(503, 'run.write_unconfirmed', 'It may or may not be recorded.')]
        await open()
        await press('Approve and run')

        expect(said()).toBeUndefined()
        await press('Send again')
        expect(api.sent).toEqual([
            ['approve', {}],
            ['approve', {}]
        ])
        expect(said()?.textContent).toBe('Your approval is recorded.')
    })
})

describe('cancelling a run', () => {
    const queued = { status: 'queued', approval: null } as const

    it('lets whoever asked withdraw a request that waits', async () => {
        api.after = run({ status: 'cancelled', approval: approval({ mine: null }) })
        await openOwn()
        await press('Withdraw request…')

        expect(document.activeElement?.textContent).toBe('Withdraw this request?')
        await press('Keep it')
        expect(document.activeElement).toBe(button('Withdraw request…'))
        expect(api.sent).toEqual([])

        await press('Withdraw request…')
        await press('Withdraw request')
        expect(api.sent).toEqual([['cancel', {}]])
        expect(said()?.textContent).toBe('The run is cancelled.')
        expect(button('Withdraw request…')).toBeUndefined()
    })

    it('lets a project admin cancel another’s queued run, with a word about why', async () => {
        server.projectPermissions = ['project.access.manage', 'run.cancel']
        await open(queued)
        await press('Cancel run…')

        expect(container.textContent).toContain('It has not been sent, so nothing runs.')
        await type(field(), 'Wrong release')
        await press('Cancel run')
        expect(api.sent).toEqual([['cancel', { comment: 'Wrong release' }]])
    })

    it.each([
        ['a deployer, of another’s run', ['run.cancel'], {}],
        ['a run that is running', ['project.access.manage'], { status: 'running' }],
        ['a run that is over', ['project.access.manage'], { status: 'failed' }]
    ] as const)('offers no cancel to %s', async (_name, permissions, patch) => {
        server.projectPermissions = [...permissions]
        await open({ ...queued, ...patch })

        expect(button('Cancel run…')).toBeUndefined()
    })

    it('says so where the roles that decide it cannot be read', async () => {
        server.accessProblem = {
            status: 500,
            body: { code: 'internal', detail: 'Roles unreadable.' },
            times: 9
        }
        await open(queued)

        expect(button('Cancel run…')).toBeUndefined()
        expect(container.textContent).toContain('So this page cannot offer to cancel this run.')
    })

    it('asks for a yes that a run it may have sent goes on there', async () => {
        await openOwn({ ...queued, dispatchUncertain: true, unstarted: 'not_known' })
        await press('Cancel run…')

        expect(button('Cancel run')?.disabled).toBe(true)
        expect(container.textContent).toContain('It may be running at GitHub.')
        await act(async () => container.querySelector<HTMLInputElement>('.check input')?.click())
        await settle()
        await press('Cancel run')
        expect(api.sent).toEqual([['cancel', { confirmMayStillBeRunning: true }]])
    })
})

describe('a send that may still be on its way', () => {
    it('is said, and whether it is too soon to cancel is left to the server', async () => {
        api.events = [
            {
                id: 1,
                type: 'dispatch_attempt',
                fromStatus: null,
                toStatus: null,
                actor: 'system',
                by: null,
                payload: { attempt: 1 },
                createdAt: new Date(Date.now() - 5000).toISOString()
            }
        ]
        await openOwn({
            status: 'queued',
            approval: null,
            dispatchUncertain: true,
            unstarted: 'not_known'
        })
        await press('Cancel run…')
        await act(async () => container.querySelector<HTMLInputElement>('.check input')?.click())

        expect(container.textContent).toContain('Grant may still be sending it.')
        await press('Cancel run')
        expect(api.sent).toEqual([['cancel', { confirmMayStillBeRunning: true }]])
    })

    it('shows the server’s refusal in its words', async () => {
        api.answers = [refused(409, 'run.invalid_transition', 'The run is queued. Ask later.')]
        await openOwn({ status: 'queued', approval: null })
        await press('Cancel run…')
        await press('Cancel run')

        expect(container.querySelector('.decide [role="alert"]')?.textContent).toContain('Ask later.')
    })
})

describe('running it again', () => {
    const again = () =>
        [...container.querySelectorAll('.runhead__do a')].find((a) => a.textContent === 'Run again')

    it('leads from a run that is over to its release, with the action chosen, and sends nothing', async () => {
        await open({ status: 'failed', approval: null })

        expect(again()?.getAttribute('href')).toBe(
            '/projects/web/releases/rel-1?action=ship&environment=production'
        )
        expect(api.sent).toEqual([])
    })

    it.each([
        { status: 'running' as const },
        { status: 'failed' as const, release: { id: 'rel-0', tag: null, version: null, commitSha: null } }
    ])('is not offered for %j', async (patch) => {
        await open({ ...patch, approval: null })

        expect(again()).toBeUndefined()
    })
})
