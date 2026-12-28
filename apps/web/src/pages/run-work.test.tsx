// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// A run done by hand on its page: the checklist and saying how it went, against a scripted server that answers
// as the run routes do.

import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunAnswer, RunDetail } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
import {
    button,
    container,
    press,
    queries,
    render,
    scriptedPages,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

afterEach(async () => {
    await chooseLocale('en', false)
})

type Checklist = NonNullable<RunDetail['checklist']>

const steps: Checklist['items'] = [
    { id: 'backup', text: 'Back up the database', required: true, ticked: null },
    {
        id: 'tell',
        text: 'Tell the team',
        required: false,
        ticked: { by: { id: 'u-2', name: 'Kim' }, at: '2026-12-08T09:05:00.000Z' }
    }
]

const may = (patch: Partial<NonNullable<Checklist['mine']>> = {}) => ({
    canTick: true,
    canFinish: true,
    canSucceed: true,
    blocked: null,
    ...patch
})
const incomplete = { code: 'run.checklist_incomplete', title: 'Required items are not ticked' }
const notYours = { code: 'auth.forbidden', title: 'You cannot work on this run' }
const unpublished = {
    code: 'auth.forbidden',
    title: 'Its action is no longer published',
    reason: 'ACTION_UNPUBLISHED' as const
}
const nothing = { canTick: false, canFinish: false, canSucceed: false }

const checklist = (patch: Partial<Checklist> = {}): Checklist => ({
    instructions: 'Follow the runbook.',
    items: steps,
    completedBy: 'runners',
    requireAllRequired: true,
    mine: may(),
    ...patch
})

const run = (patch: Partial<RunDetail> = {}): RunDetail => ({
    id: 'run-7',
    number: 7,
    status: 'running',
    project: { id: 'p-1', slug: 'web', name: 'Web' },
    action: { id: 'ship', label: 'Deploy' },
    environment: null,
    releaseRevision: 1,
    requester: { id: 'u-1', name: 'Alice Moreau' },
    source: 'web',
    createdAt: '2026-12-08T09:00:00.000Z',
    startedAt: '2026-12-08T09:00:10.000Z',
    unstarted: null,
    finishedAt: null,
    updatedAt: '2026-12-08T09:00:10.000Z',
    release: { id: 'rel-1', tag: 'v1.2.0', version: '1.2.0', commitSha: null },
    dispatchUncertain: false,
    approvals: { required: 0, recorded: 0 },
    external: null,
    reason: null,
    inputs: [],
    releaseChanged: false,
    executor: 'manual.checklist',
    resultMode: 'manual',
    timeoutAt: null,
    result: null,
    approval: null,
    checklist: checklist(),
    ...patch
})

type Answer = [status: number, body: object]

const api = {
    run: run(),
    answers: [] as Answer[],
    sent: [] as Array<[what: string, body: unknown]>,
    /** What an answer to a press waits for. */
    wait: undefined as Promise<void> | undefined,
    holdEach: undefined as (() => Promise<void>) | undefined,
    /** Once something was sent, the run is not answered for. */
    holds: false
}

beforeEach(() => {
    Object.assign(api, {
        run: run(),
        answers: [],
        sent: [],
        wait: undefined,
        holdEach: undefined,
        holds: false
    })

    const rest = globalThis.fetch
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            const answer = (status: number, body: object) => new Response(JSON.stringify(body), { status })
            if (url.startsWith('/api/v1/runs/run-7/') && init?.method === 'POST') {
                api.sent.push([url.slice('/api/v1/runs/run-7/'.length), JSON.parse(String(init.body))])
                await (api.holdEach?.() ?? api.wait)

                return answer(...(api.answers.shift() ?? [200, { run: { id: 'run-7' } }]))
            }
            if (url !== '/api/v1/projects/web/runs/7') return rest(url, init)
            if (api.holds && api.sent.length > 0) return new Promise<Response>(() => {})
            const body: RunAnswer = { run: api.run, events: [], olderEvents: false }

            return answer(200, body)
        })
    )
})

const open = (patch: Partial<RunDetail> = {}) => {
    api.run = run(patch)

    return render('/projects/web/runs/7')
}
const work = () => container.querySelector('[aria-labelledby="work"]')
const boxes = () => [...container.querySelectorAll<HTMLInputElement>('[aria-label="Checklist"] input')]
const said = () => [...container.querySelectorAll('.decide [role="status"]')].find((each) => each.textContent)
const note = () => work()?.querySelector<HTMLInputElement>('input.input') as HTMLInputElement
const tick = async (at: number) => {
    await act(async () => boxes()[at]?.click())
    await settle()
}

describe('a run done by hand', () => {
    it('shows the instructions and each step, with who ticked it', async () => {
        await open()

        expect(work()?.textContent).toContain('Follow the runbook.')
        expect(boxes().map((box) => [box.checked, box.disabled])).toEqual([
            [false, false],
            [true, false]
        ])
        expect([...(work()?.querySelectorAll('li') ?? [])].map((li) => li.textContent)).toEqual([
            'Back up the database (required)',
            expect.stringMatching(/^Tell the teamKim, /)
        ])
    })

    it('keeps who ticked a step, and that a tick is on its way, out of what its box is called', async () => {
        let answer = () => {}
        api.wait = new Promise<void>((resolve) => {
            answer = resolve
        })
        await open()
        const named = (at: number) => boxes()[at]?.closest('label')?.textContent
        const described = (at: number) =>
            container.querySelector(`[id="${boxes()[at]?.getAttribute('aria-describedby')}"]`)?.textContent

        expect(named(1)).toBe('Tell the team')
        expect(described(1)).toMatch(/^Kim, /)
        expect(boxes()[0]?.hasAttribute('aria-describedby')).toBe(false)

        await tick(0)
        expect(named(0)).toBe('Back up the database (required)')
        expect(described(0)).toBe('Sending…')
        await act(async () => answer())
        await settle()
    })

    it('ticks and unticks a step, and keeps the focus on its box', async () => {
        await open()
        boxes()[0]?.focus()
        await tick(0)

        expect(said()?.textContent).toBe('“Back up the database” is ticked.')
        expect(document.activeElement).toBe(boxes()[0])
        await tick(1)
        expect(api.sent).toEqual([
            ['checklist', { itemId: 'backup', checked: true }],
            ['checklist', { itemId: 'tell', checked: false }]
        ])
    })

    it('takes a second tick while the first is on its way, and sends them in turn', async () => {
        let answer = () => {}
        api.wait = new Promise<void>((resolve) => {
            answer = resolve
        })
        await open()
        await tick(0)
        await tick(1)

        expect(boxes().map((box) => box.checked)).toEqual([true, false])
        expect(work()?.textContent).toContain('Sending…')
        expect(api.sent).toEqual([['checklist', { itemId: 'backup', checked: true }]])
        await act(async () => answer())
        await settle()
        expect(api.sent).toEqual([
            ['checklist', { itemId: 'backup', checked: true }],
            ['checklist', { itemId: 'tell', checked: false }]
        ])
    })

    it('re-translates a recorded tick after a language switch', async () => {
        await chooseLocale('en', false)
        await open()
        await tick(0)
        expect(said()?.textContent).toBe('“Back up the database” is ticked.')

        await chooseLocale('th')
        await settle()

        expect(said()?.textContent).toBe('ติ๊ก “Back up the database” แล้ว')
    })

    it('says nothing of a tick while a newer one waits', async () => {
        const answers: Array<() => void> = []
        api.holdEach = () => new Promise<void>((resolve) => answers.push(resolve))
        await open()
        await tick(0)
        await tick(1)
        await act(async () => answers[0]?.())
        await settle()
        expect(said()).toBeUndefined()

        await act(async () => answers[1]?.())
        await settle()
        expect(said()?.textContent).toBe('“Tell the team” is unticked.')
    })

    it('says no more of a tick once the run is finished', async () => {
        await open()
        await tick(0)
        api.run = run({ status: 'succeeded', checklist: checklist({ mine: null }) })
        await act(async () => queries.invalidateQueries({ queryKey: ['run'] }))
        await settle()

        expect(said()).toBeUndefined()
    })

    it('shuts the steps with the buttons once a finish is recorded', async () => {
        api.holds = true
        await open()
        await press('Mark as succeeded')

        expect(boxes().every((box) => box.disabled)).toBe(true)
    })

    it('calls no step required where success waits for none', async () => {
        await open({ checklist: checklist({ requireAllRequired: false }) })

        expect(work()?.textContent).not.toContain('(required)')
    })

    it.each([
        [
            'there is one',
            { checklist: checklist({ mine: may({ ...nothing, blocked: notYours }) }) },
            'why-not'
        ],
        ['there is none', { status: 'succeeded' as const, checklist: checklist({ mine: null }) }, null]
    ])('points a shut box at the reason only where %s', async (_name, patch, id) => {
        await open(patch)

        expect(boxes()[0]?.getAttribute('aria-describedby')).toBe(id)
    })

    it('shows a box as asked until the run has been read since the answer', async () => {
        api.holds = true
        await open()
        await tick(0)

        expect(boxes()[0]?.checked).toBe(true)
    })

    it('puts a refused tick back, with the reason beside it', async () => {
        api.answers = [[409, { code: 'run.invalid_transition', detail: 'It has ended.' }]]
        await open()
        await tick(0)

        expect(boxes()[0]?.checked).toBe(false)
        expect(boxes()[0]?.closest('li')?.querySelector('[role="alert"]')?.textContent).toContain(
            'It has ended.'
        )
    })

    it.each([
        ['Mark as succeeded', 'succeeded'],
        ['Mark as failed', 'failed']
    ])('%s with a note, and says so where the focus is', async (label, status) => {
        await open()
        await type(note(), ' All fine ')
        await press(label)

        expect(api.sent).toEqual([['finish', { status, note: 'All fine' }]])
        expect(said()?.textContent).toBe(`The run is recorded as ${status}.`)
        expect(document.activeElement).toBe(said())
    })

    it.each([
        [
            'a required step is not ticked',
            may({ canSucceed: false, blocked: incomplete }),
            'runners',
            'once every required step is ticked'
        ],
        [
            'the reader may not work on it',
            may({ ...nothing, blocked: notYours }),
            'runners',
            'You cannot work on this run. It is finished by someone who may run Deploy. A project admin can always mark it as failed.'
        ],
        [
            'an admin whom it does not name',
            may({ canTick: false, canSucceed: false, blocked: notYours }),
            'requester',
            'You cannot work on this run. It is finished by whoever asked for this run. You can still mark it as failed.'
        ],
        [
            'it is finished by roles',
            may({ ...nothing, blocked: { code: 'auth.forbidden', title: 'In other words' } }),
            ['release_manager', 'deployer'],
            'It is finished by someone with the role release manager or deployer.'
        ],
        [
            'the action is gone',
            may({ ...nothing, blocked: unpublished }),
            'runners',
            'Its action is no longer published. A project admin can always mark it as failed.'
        ],
        [
            'it could not be judged',
            may({ ...nothing, blocked: { code: 'run.busy', title: 'The run kept changing' } }),
            'runners',
            'The run kept changing.'
        ]
    ] as const)('says why it cannot be marked as succeeded: %s', async (_name, mine, completedBy, why) => {
        await open({
            checklist: checklist({ mine, completedBy: completedBy as Checklist['completedBy'] })
        })

        expect(container.querySelector('#why-not')?.textContent).toContain(why)
        expect(button('Mark as succeeded')?.disabled).toBe(true)
        expect(button('Mark as succeeded')?.getAttribute('aria-describedby')).toBe('why-not')
        expect(button('Mark as failed')?.disabled).toBe(!mine.canFinish)
        expect(button('Mark as failed')?.getAttribute('aria-describedby')).toBe(
            mine.canFinish ? null : 'why-not'
        )
        expect(boxes().every((box) => box.disabled === !mine.canTick)).toBe(true)
        expect(note() === null).toBe(!mine.canFinish)
    })

    it('shows what was ticked of a run that is over, and takes nothing more', async () => {
        await open({ status: 'succeeded', checklist: checklist({ mine: null }) })

        expect(boxes().every((box) => box.disabled)).toBe(true)
        expect(button('Mark as succeeded')).toBeUndefined()
    })

    it('takes a result by hand where there are no steps', async () => {
        await open({
            executor: 'http.request',
            checklist: checklist({ instructions: '', items: [], requireAllRequired: false })
        })

        expect(boxes()).toEqual([])
        await press('Mark as succeeded')
        expect(api.sent).toEqual([['finish', { status: 'succeeded' }]])
    })

    it('has nothing of this for a run that reports for itself', async () => {
        await open({ checklist: null, resultMode: 'callback', executor: 'github.workflow_dispatch' })

        expect(work()).toBeNull()
    })

    it('shows a refusal in the server’s words', async () => {
        api.answers = [[409, { code: 'run.checklist_incomplete', detail: 'Tick `backup` first.' }]]
        await open()
        await press('Mark as succeeded')

        expect(container.querySelector('.decide [role="alert"]')?.textContent).toContain('Tick `backup`')
        expect(button('Send again')).toBeUndefined()
    })

    it('offers to send again what may not have arrived', async () => {
        api.answers = [[503, { code: 'run.work_recorded', detail: 'What you sent is recorded.' }]]
        await open()
        await press('Mark as failed')
        await press('Send again')

        expect(api.sent).toEqual([
            ['finish', { status: 'failed' }],
            ['finish', { status: 'failed' }]
        ])
    })
})
