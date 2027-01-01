// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What a person does about a run from its page: approve, reject, cancel and run again, against a scripted
// server that answers as the run routes do.

import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunAnswer, RunBlocked, RunDetail } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
import {
    button,
    closePage,
    container,
    press,
    queries,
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
    mine: { canApprove: true, canReject: true, blocked: null, rejectBlocked: null },
    ...patch
})

const blockedFor = (blocked: RunBlocked, canReject = false, rejectBlocked = canReject ? null : blocked) =>
    approval({ mine: { canApprove: false, canReject, blocked, rejectBlocked } })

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
    reads: 0,
    identity: 0,
    /** What an answer to a press waits for. */
    wait: undefined as Promise<void> | undefined,
    /** Once something was sent, the run is not answered for. */
    holds: false
}

beforeEach(() => {
    Object.assign(api, {
        run: run(),
        after: null,
        events: [],
        answers: [],
        sent: [],
        reads: 0,
        holds: false,
        wait: undefined
    })
    passkey.signIn.mockClear()

    const rest = globalThis.fetch
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            const answer = (status: number, body: object) => new Response(JSON.stringify(body), { status })
            if (url.startsWith('/api/v1/runs/run-7/') && init?.method === 'POST') {
                api.sent.push([url.slice('/api/v1/runs/run-7/'.length), JSON.parse(String(init.body))])
                if (api.after) api.run = api.after
                await api.wait

                return answer(...(api.answers.shift() ?? done))
            }
            if (url === '/api/v1/me') api.identity += 1
            // By the slug, or by the id the address may hold instead.
            if (!/^\/api\/v1\/projects\/(web|p-1)\/runs\/7$/.test(url)) return rest(url, init)
            if (api.holds && api.sent.length > 0) return new Promise<Response>(() => {})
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

    const freeze = { code: 'run.freeze_active', title: 'Frozen', freezeReason: 'Sale week' }

    it('says in Thai that the server takes no passkey, under a button that cannot be pressed', async () => {
        const words = { id: 'auth.passkey_unavailable.decision', params: { minutes: 5, why: 'no https' } }
        const blocked = { code: 'auth.passkey_unavailable', title: 'Passkeys are not available', words }
        await open({ approval: blockedFor(blocked) })
        await act(async () => void (await chooseLocale('th', false)))

        expect(document.getElementById('why')?.textContent).toBe('ใช้ Passkey ไม่ได้')
        await act(async () => void (await chooseLocale('en', false)))
    })

    it('offers to reject where only a fresh passkey is wanting for it', async () => {
        await open({ approval: blockedFor(freeze, false, { code: 'auth.step_up_required', title: 'x' }) })

        expect(decision()?.textContent).toContain('Frozen. Sale week.')
        expect(decision()?.textContent).toContain('confirm with your passkey when you press')
        expect(button('Approve and run')?.disabled).toBe(true)
        expect(enabled('Reject…')).toBe(true)
        expect(button('Reject…')?.hasAttribute('aria-describedby')).toBe(false)
    })

    it('says rejecting’s own reason where it is not that of approving', async () => {
        await open({ approval: blockedFor(freeze, false, { code: 'auth.passkey_required', title: 'x' }) })

        expect(button('Reject…')?.disabled).toBe(true)
        const id = button('Reject…')?.getAttribute('aria-describedby')
        expect(container.querySelector(`#${id}`)?.textContent).toContain('you have none yet')
    })

    it('says in a Thai page why it cannot be approved, and marks English where there is no Thai', async () => {
        const words = { id: 'run.freeze_active.decide_after' }
        await open({ approval: blockedFor({ ...freeze, words }, false, { code: 'x', title: 'No words' }) })
        await act(async () => void (await chooseLocale('th', false)))
        const why = () => container.querySelector('#why')

        expect(why()?.textContent).toBe('อยู่ในช่วง Freeze Sale week.')
        expect(why()?.querySelector('[lang]')).toBeNull()
        const other = container.querySelector('#why-reject [lang="en"]')
        expect(other?.textContent).toBe('No words.')

        await act(() => chooseLocale('en', false))
    })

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

    it('says in Thai why a decision was refused, by its words', async () => {
        await act(async () => void (await chooseLocale('th', false)))
        const words = { id: 'run.invalid_transition.decide', params: { step: 'start_again' } }
        const english = 'The run is rejected. If it is still needed, start a new run.'
        api.after = run({ status: 'rejected', approval: approval({ mine: null }) })
        api.answers = [[409, { code: 'run.invalid_transition', detail: english, words }]]
        await open()
        await press('อนุมัติและรัน')

        const said = container.querySelector('.decide [role="alert"]')
        expect(said?.textContent).toContain('ถ้ายังต้องการ ให้เริ่ม Run ใหม่')
        expect(said?.textContent).not.toContain('start a new run')
        expect(said?.querySelector('[lang="en"]')).toBeNull()
        await act(() => chooseLocale('en', false))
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

describe('a press on a run', () => {
    const queued = { status: 'queued', approval: null, dispatchUncertain: false } as const
    const unsure = { ...queued, dispatchUncertain: true, unstarted: 'not_known' } as const
    const box = () => container.querySelector<HTMLInputElement>('.check input')
    const alert = () => container.querySelector('.decide [role="alert"]')?.textContent

    it('asks who is signed in, and may do what, when it is refused', async () => {
        api.answers = [refused(403, 'auth.forbidden', 'No longer.')]
        await open()
        const before = api.identity
        await press('Approve and run')

        expect(api.identity).toBeGreaterThan(before)
    })

    it('says what came of it, however long the run takes to be read again', async () => {
        api.holds = true
        await open()
        await press('Approve and run')

        expect(said()?.textContent).toBe('Your approval is recorded.')
        expect(button('Approve and run')).toBeUndefined()
    })

    it('is shut, with why, once the page has stopped', async () => {
        await openOwn()
        await press('Withdraw request…')
        server.working = 'o-2'
        await act(async () => queries.invalidateQueries({ queryKey: ['me'] }))
        await settle()

        for (const label of ['Approve and run', 'Reject…', 'Withdraw request']) {
            expect(button(label)?.disabled).toBe(true)
        }
        expect(container.querySelector('#why')?.textContent).toContain('This page stopped')
        expect(container.querySelector('#held')?.textContent).toContain('This page stopped')
    })

    it('forgets the yes of a form that was put away', async () => {
        await openOwn(unsure)
        await press('Cancel run…')
        await act(async () => box()?.click())
        await press('Keep it')
        await press('Cancel run…')

        expect(box()?.checked).toBe(false)
    })

    it('does not send again a cancellation that was put away', async () => {
        api.answers = [refused(503, 'run.write_unconfirmed', 'It may or may not be recorded.')]
        await openOwn(queued)
        await press('Cancel run…')
        await press('Cancel run')
        expect(button('Send again')).toBeDefined()

        await press('Keep it')
        expect(button('Send again')).toBeUndefined()
        expect(alert()).toBeUndefined()
    })

    it('says what came of a cancellation that was put away while on its way, and offers no more', async () => {
        let answer = () => {}
        api.wait = new Promise<void>((resolve) => {
            answer = resolve
        })
        api.answers = [refused(503, 'run.write_unconfirmed', 'It may or may not be recorded.')]
        await openOwn(queued)
        await press('Cancel run…')
        await press('Cancel run')
        await press('Keep it')
        await act(async () => answer())
        await settle()

        expect(alert()).toContain('It may or may not be recorded.')
        expect(button('Send again')).toBeUndefined()
    })
})

describe('a refused cancellation', () => {
    const alert = () => container.querySelector('.decide [role="alert"]')?.textContent
    const refusedOf = (status: string): Answer => [
        409,
        { code: 'run.invalid_transition', detail: 'In the server’s words.', run: { status } }
    ]
    const cancel = async (patch: Partial<RunDetail>) => {
        await openOwn({ status: 'queued', approval: null, ...patch })
        await press('Cancel run…')
        if (patch.dispatchUncertain) {
            await act(async () => container.querySelector<HTMLInputElement>('.check input')?.click())
        }
        await press('Cancel run')
    }

    it.each([
        ['one not sent with a yes', 'queued', false, 'Grant may have sent this run to GitHub meanwhile'],
        ['one sent with a yes', 'queued', true, 'Cancel it again in a moment.'],
        ['one of a run that is under way', 'running', false, 'In the server’s words.']
    ])('is told by its code and the run it names: %s', async (_name, status, unsure, words) => {
        api.answers = [refusedOf(status)]
        await cancel({ dispatchUncertain: unsure, unstarted: unsure ? 'not_known' : 'not_yet' })

        expect(alert()).toContain(words)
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

describe('a link that says what it is for', () => {
    const follow = async (query: string, patch: Partial<RunDetail> = {}) => {
        api.run = run(patch)
        const router = await render(`/projects/web/runs/7?${query}`)
        await settle(container)

        return router
    }
    const landed = () => container.querySelector('.landed')
    const readAgain = async () => {
        await act(async () => queries.invalidateQueries({ queryKey: ['run'] }))
        await settle(container)
    }
    const own = { requester: { id: 'u-owner', name: 'Olive' } }

    it('brings a person to approving, on a line that names the run, and sends nothing', async () => {
        const router = await follow('intent=approve')

        expect(landed()?.textContent).toBe(
            'You opened this to approve Run #7 (Deploy to Production). Nothing is sent until you press a button below.'
        )
        // Not on a button: a key pressed on arrival must send nothing.
        expect(document.activeElement).toBe(landed())
        expect(enabled('Approve and run')).toBe(true)
        expect(api.sent).toEqual([])
        expect(router.state.location.search).toEqual({})
        expect(router.state.location.pathname).toBe('/projects/web/runs/7')
    })

    it('opens the form that asks why, with the focus on the line and not in it', async () => {
        const router = await follow('intent=reject')

        expect(landed()?.textContent).toContain('You opened this to reject Run #7')
        expect(textarea()).not.toBeNull()
        expect(document.activeElement).toBe(landed())
        expect(api.sent).toEqual([])
        expect(router.state.location.search).toEqual({})
        // Put away, it gives the focus back to the button that opens it, as one opened by hand does.
        await press('Cancel')
        expect(document.activeElement).toBe(button('Reject…'))
    })

    it('opens the form that cancels, with the focus on the line and not on its heading', async () => {
        await follow('intent=cancel', own)

        expect(landed()?.textContent).toContain('You opened this to cancel Run #7')
        expect(container.querySelector('form[aria-labelledby="cancel"]')).not.toBeNull()
        expect(document.activeElement).toBe(landed())
        expect(api.sent).toEqual([])

        // Asked for again by hand, the form takes the focus as ever.
        await press('Keep it')
        await press('Withdraw request…')
        expect(document.activeElement?.id).toBe('cancel')
    })

    it('waits for the roles before it says whether another’s run may be cancelled', async () => {
        server.projectPermissions = ['project.access.manage', 'run.cancel']
        // What a screen reader is given as the focus lands, which a later change would not take back.
        const heard: string[] = []
        container.addEventListener('focusin', ({ target }) =>
            heard.push((target as HTMLElement).textContent ?? '')
        )
        await follow('intent=cancel')

        expect(heard[0]).toContain('Nothing is sent until you confirm below.')
        expect(container.querySelector('form[aria-labelledby="cancel"]')).not.toBeNull()
        expect(document.activeElement).toBe(landed())
    })

    it('does not say a person may not cancel where their roles could not be read', async () => {
        server.accessProblem = { status: 500, body: { code: 'internal', detail: 'Broken.' }, times: 9 }
        await follow('intent=cancel')

        expect(landed()?.textContent).toBe('You opened this to cancel Run #7 (Deploy to Production).')
    })

    it('says who may cancel to someone who may not', async () => {
        const router = await follow('intent=cancel')

        expect(landed()?.textContent).toContain(
            'Only whoever asked for it, a project admin, or an organization owner or admin can cancel it.'
        )
        expect(container.querySelector('form[aria-labelledby="cancel"]')).toBeNull()
        expect(document.activeElement).toBe(landed())
        expect(router.state.location.search).toEqual({})
    })

    it.each([
        ['approve', 'succeeded', 'no longer waits for approval. Its status: Succeeded.'],
        ['reject', 'queued', 'no longer waits for approval. Its status: Queued.'],
        ['cancel', 'succeeded', 'can no longer be cancelled. Its status: Succeeded.']
    ] as const)('says that it is too late to %s', async (intent, status, words) => {
        await follow(`intent=${intent}`, { status, approval: approval({ mine: null }), ...own })

        expect(landed()?.textContent).toBe(`Run #7 (Deploy to Production) ${words}`)
        expect(document.activeElement).toBe(landed())
        expect(container.querySelector('form')).toBeNull()
    })

    it('says why a person may not decide, and has the reason read with the line', async () => {
        await follow('intent=approve', {
            approval: blockedFor({ code: 'approval.self_approval', title: 'x' })
        })

        expect(landed()?.textContent).toContain('but you cannot approve it now.')
        expect(landed()?.getAttribute('aria-describedby')).toBe('why')
        expect(container.querySelector('#why')?.textContent).toContain('You asked for this run')
        expect(api.sent).toEqual([])
    })

    it('has rejecting’s own reason read where approving is refused for another', async () => {
        await follow('intent=reject', {
            approval: blockedFor({ code: 'release.changed', title: 'Built again' }, false, {
                code: 'approval.not_eligible',
                title: 'x'
            })
        })

        expect(landed()?.getAttribute('aria-describedby')).toBe('why-reject')
        expect(container.querySelector('textarea')).toBeNull()
    })

    it('opens no form for a decision already made', async () => {
        await follow('intent=reject', {
            approval: blockedFor({ code: 'approval.duplicate', title: 'x', decision: 'approved' })
        })

        expect(landed()?.textContent).toBe(
            'Your decision on Run #7 (Deploy to Production) is already recorded.'
        )
        expect(container.querySelector('textarea')).toBeNull()
    })

    it('keeps the address until a missing passkey is there, then brings the person on', async () => {
        const none = { code: 'auth.passkey_required', title: 'x' }
        const router = await follow('intent=reject', { approval: blockedFor(none) })

        // A reload, as the page asks for after adding a passkey, must come back to this.
        expect(router.state.location.search).toEqual({ intent: 'reject' })
        expect(container.querySelector('textarea')).toBeNull()

        const stale = { code: 'auth.step_up_required', title: 'x' }
        api.run = run({ approval: blockedFor(stale) })
        await readAgain()

        expect(textarea()).not.toBeNull()
        expect(router.state.location.search).toEqual({})
    })

    it('follows a run that is decided while the page is open, and leaves the focus', async () => {
        await follow('intent=approve')
        const line = landed()
        api.run = run({ status: 'queued', approval: approval({ mine: null }) })
        await readAgain()

        expect(landed()).toBe(line)
        expect(line?.textContent).toContain('no longer waits for approval. Its status: Queued.')
        expect(document.activeElement).toBe(line)
        expect(button('Approve and run')).toBeUndefined()
    })

    it('says so to someone who presses a moment after another has decided', async () => {
        api.answers = [refused(409, 'run.invalid_transition', 'The run is queued already.')]
        api.after = run({ status: 'queued', approval: approval({ mine: null }) })
        await follow('intent=approve')
        await press('Approve and run')

        expect(container.querySelector('.decide [role="alert"]')?.textContent).toContain('queued already.')
        expect(landed()?.textContent).toContain('no longer waits for approval')
    })

    it.each(['intent=delete', 'intent=APPROVE', 'intent=', 'other=approve'])('ignores %s', async (query) => {
        await follow(query)

        expect(landed()).toBeNull()
        expect(container.querySelector('textarea')).toBeNull()
        expect(document.activeElement).toBe(document.body)
    })

    it('takes its own word out of the address and leaves the rest', async () => {
        const router = await follow('intent=approve&from=mail')

        expect(landed()).not.toBeNull()
        expect(router.state.location.search).toEqual({ from: 'mail' })
    })

    it('keeps the intent where the address is moved to the project’s slug', async () => {
        const router = await render('/projects/p-1/runs/7?intent=approve')
        await settle(container)

        expect(router.state.location.pathname).toBe('/projects/web/runs/7')
        expect(landed()?.textContent).toContain('You opened this to approve')
        expect(router.state.location.search).toEqual({})
    })

    it('prints names as they are written, markup and all', async () => {
        const label = '<img src=x onerror=alert(1)> {{ run }} {number}'
        await follow('intent=approve', { action: { id: 'ship', label } })

        expect(landed()?.textContent).toContain(`Run #7 (${label} to Production)`)
        expect(landed()?.querySelector('img')).toBeNull()
    })

    it('says it in Thai', async () => {
        await chooseLocale('th', false)
        await follow('intent=approve', { environment: null })

        expect(landed()?.textContent).toContain('คุณเปิดหน้านี้เพื่ออนุมัติ Run #7 (Deploy)')
        await chooseLocale('en', false)
    })
})

describe('a card’s link to another organization', () => {
    /** Whether the switch is refused. */
    let refusing = false
    beforeEach(() => {
        refusing = false
        const rest = globalThis.fetch
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string, init?: RequestInit) => {
                if (url !== '/api/v1/me/active-org') return rest(url, init)
                if (refusing) {
                    return new Response(JSON.stringify({ code: 'refused', detail: 'Not now.' }), {
                        status: 409
                    })
                }
                server.working = JSON.parse(String(init?.body)).organizationId

                return new Response(JSON.stringify({ activeOrganizationId: server.working }))
            })
        )
    })

    const follow = async (address: string, framed = false) => {
        const router = await render(address, framed)
        await settle(container)

        return router
    }
    const link = '/projects/web/runs/7?intent=approve&org=o-2'
    /** Everything asked of the server about the project the address names. */
    const askedOfProject = () => server.requests.filter(({ url }) => url.includes('/projects/web'))
    const main = () => container.querySelector('main') as HTMLElement

    it('offers the switch and asks for nothing of the address until it is pressed', async () => {
        const router = await follow(link, true)

        expect(main().textContent).toContain('This link is to a page of Beta. You are working in Acme.')
        expect(button('Switch to Beta')).toBeDefined()
        expect(api.reads).toBe(0)
        expect(askedOfProject()).toEqual([])
        expect(container.querySelector('.runhead, .landed')).toBeNull()
        // Nor does the frame name a project of the organization worked in.
        expect(container.querySelector('nav[aria-label="Project"]')).toBeNull()
        expect(container.querySelector('.crumbs')?.textContent).toBe('Acme')
        expect(server.working).toBe('o-1')
        expect(router.state.location.search).toEqual({ intent: 'approve', org: 'o-2' })
    })

    it('goes on to what the link is for once the person switches', async () => {
        const router = await follow(link, true)
        await press('Switch to Beta')
        await settle(container)

        expect(server.working).toBe('o-2')
        expect(container.querySelector('.landed')?.textContent).toContain('You opened this to approve Run #7')
        expect(document.activeElement).toBe(container.querySelector('.landed'))
        expect(container.querySelector('nav[aria-label="Project"]')).not.toBeNull()
        expect(router.state.location.search).toEqual({ org: 'o-2' })
        expect(api.sent).toEqual([])
    })

    it('opens the page at once where the organization is the one worked in', async () => {
        const router = await follow('/projects/web/runs/7?org=o-1')

        expect(container.querySelector('.runhead')).not.toBeNull()
        expect(router.state.location.search).toEqual({ org: 'o-1' })
        expect(button('Switch to Acme')).toBeUndefined()
    })

    /** Another tab chooses another organization, and this one hears of it. */
    const switchElsewhere = async (organization: string) => {
        server.working = organization
        await act(async () => queries.invalidateQueries({ queryKey: ['me'] }))
        await settle(container)
    }
    const offered = () => button('Switch to Beta') !== undefined && !container.querySelector('.runhead')

    it('asks again on a reload, once another tab has switched, while a passkey is still to be added', async () => {
        api.run = run({ approval: blockedFor({ code: 'auth.passkey_required', title: 'x' }) })
        const router = await follow(link)
        await press('Switch to Beta')
        await settle(container)
        expect(router.state.location.search).toEqual({ intent: 'approve', org: 'o-2' })
        const address = router.state.location.href

        server.working = 'o-1'
        const reads = api.reads
        await closePage()
        await follow(address)

        // Never the run of the same number in the organization now worked in.
        expect(offered()).toBe(true)
        expect(api.reads).toBe(reads)
        api.run = run()
        await press('Switch to Beta')
        await settle(container)
        expect(container.querySelector('.landed')?.textContent).toContain('You opened this to approve Run #7')
    })

    it('asks again on a reload after the intent is used up too', async () => {
        const router = await follow(link)
        await press('Switch to Beta')
        await settle(container)
        const address = router.state.location.href
        expect(router.state.location.search).toEqual({ org: 'o-2' })

        server.working = 'o-1'
        const reads = api.reads
        await closePage()
        await follow(address)

        expect(offered()).toBe(true)
        expect(api.reads).toBe(reads)
    })

    it('keeps the menu and the crumbs of the page where another tab switches', async () => {
        server.working = 'o-2'
        await follow(link, true)
        const crumbs = container.querySelector('.crumbs')?.textContent

        await switchElsewhere('o-1')

        expect(main().textContent).toContain('You now work in Acme')
        expect(container.querySelector('.crumbs')?.textContent).toBe(crumbs)
        expect(crumbs).toContain('Beta')
        expect(container.querySelector('nav[aria-label="Project"]')).not.toBeNull()
    })

    /** A step in the history, or a link followed, with the pages drawn as they were. */
    const move = async (step: () => void) => {
        await act(async () => step())
        await settle(container)
    }
    const landed = () => container.querySelector('.landed')?.textContent

    it('offers the switch where the history goes back from a run of the organization now worked in', async () => {
        server.working = 'o-2'
        const router = await follow(link, true)
        await move(() => router.history.push('/organizations'))
        await switchElsewhere('o-1')
        await move(() => router.history.push('/projects/web/runs/7'))
        expect(container.querySelector('.runhead')).not.toBeNull()
        const reads = api.reads

        await move(() => router.history.go(-2))

        expect(router.state.location.search).toEqual({ org: 'o-2' })
        expect(offered()).toBe(true)
        expect(api.reads).toBe(reads)
        expect(container.querySelector('nav[aria-label="Project"]')).toBeNull()
    })

    it('takes no intent, from a page already open, before the person switches', async () => {
        const router = await follow('/projects/web/runs/7', true)
        const reads = api.reads

        await move(() => router.history.push(link))

        expect(offered()).toBe(true)
        expect(landed()).toBeUndefined()
        expect(api.reads).toBe(reads)
        expect(router.state.location.search).toEqual({ intent: 'approve', org: 'o-2' })
        await press('Switch to Beta')
        await settle(container)
        expect(landed()).toContain('You opened this to approve Run #7')
    })

    it('starts over for the run of another organization, and keeps what is typed until then', async () => {
        const router = await follow('/projects/web/runs/7?org=o-1')
        await press('Reject…')
        await type(textarea(), 'Not this one')

        await switchElsewhere('o-2')

        // Another tab: the address is the same, and so is the page.
        expect(textarea().value).toBe('Not this one')

        await move(() => router.history.push('/projects/web/runs/7?intent=reject&org=o-2'))

        expect(landed()).toContain('You opened this to reject Run #7')
        expect(textarea().value).toBe('')
    })

    it.each([
        ['the release’s tag', '.runhead__to a', '/projects/web/releases/rel-1'],
        ['the menu’s Runs', 'nav[aria-label="Project"] a[href$="/runs"]', '/projects/web/runs']
    ])('leaves the organization out of a link followed from the page: %s', async (_what, selector, to) => {
        server.working = 'o-2'
        const router = await follow(link, true)
        await act(async () => container.querySelector<HTMLElement>(selector)?.click())
        await settle(container)

        expect(router.state.location.pathname).toBe(to)
        expect(router.state.location.search).not.toHaveProperty('org')
    })

    it.each([
        ['an organization they are no member of', 'o-2'],
        ['an organization there is not', 'no-such-organization']
    ])('shows, for %s, what an address no page answers to shows', async (_, org) => {
        server.memberOf = ['o-1']
        await follow(`/projects/web/runs/7?intent=approve&org=${org}`, true)

        expect(main().textContent).toBe(
            'This address does not existCheck it for a typing mistake, or go to the home page.'
        )
        expect(container.querySelector('.crumbs')?.textContent).toBe('AcmeNot found')
        expect(container.querySelector('nav[aria-label="Project"]')).toBeNull()
        expect(askedOfProject()).toEqual([])
    })

    it('offers it where no organization is chosen yet', async () => {
        server.working = null
        await follow(link)

        expect(main().textContent).toContain('This link is to a page of Beta. Switch to it to see the page.')
        await press('Switch to Beta')
        await settle(container)
        expect(container.querySelector('.landed')).not.toBeNull()
    })

    it('says why where the switch is refused, and stays', async () => {
        refusing = true
        await follow(link)
        await press('Switch to Beta')

        expect(main().textContent).toContain('Not now.')
        expect(container.querySelector('.runhead')).toBeNull()
        expect(api.reads).toBe(0)
    })

    it('offers it in Thai', async () => {
        await chooseLocale('th', false)
        await follow(link)

        expect(button('สลับไปที่ Beta')).toBeDefined()
        await chooseLocale('en', false)
    })
})
