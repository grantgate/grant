// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Running actions from a release's page (05 §6), against a scripted server that answers as the actions,
// runs and release routes do.

import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionOffer, ActionPlace, ListedRun, ReleaseActions } from '../api.ts'
import {
    button,
    container,
    press,
    queries,
    releaseAt,
    render,
    scriptedPages,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

type Answer = { status: number; body: unknown; headers?: Record<string, string> }

const ok = (body: unknown): Answer => ({ status: 200, body })
const problem = (status: number, code: string, title: string, detail: string, more: object = {}): Answer => ({
    status,
    body: { code, title, detail, ...more }
})

const offer = (id: string, label: string, patch: Partial<ActionOffer> = {}): ActionOffer => ({
    id,
    label,
    style: 'default',
    dangerous: false,
    recommended: false,
    recommendReason: null,
    warnings: [],
    inputs: [],
    confirm: null,
    reasonRequired: false,
    stepUp: false,
    approvalsRequired: 0,
    blocked: null,
    ...patch
})

const production = { id: 'production', name: 'Production', protected: true }
const staging = { id: 'staging', name: 'Staging', protected: false }
const place = (environment: ActionPlace['environment'], ...actions: ActionOffer[]): ActionPlace => ({
    environment,
    blocked: null,
    actions
})
const offered = (places: ActionPlace[], patch: Partial<ReleaseActions> = {}) =>
    ok({
        releaseId: 'rel-v1.2.0',
        releaseRevision: 3,
        configRevisionId: 'c-1',
        places,
        incomplete: null,
        ...patch
    })

const runsAre = (...items: ListedRun[]) => ok({ items, nextCursor: null })
const created: Answer = { status: 201, body: { run: { id: 'run-7', number: 7, status: 'queued' } } }

const api = {
    actions: offered([]) as Answer | Promise<Answer>,
    runs: runsAre(),
    /** What each `POST /runs` answers, in turn; the last one stays. */
    posts: [created] as Array<Answer | Promise<Answer>>,
    requests: [] as Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }>
}

const posts = () => api.requests.filter((request) => request.method === 'POST')
const actionReads = () => api.requests.filter((request) => request.url.endsWith('/actions'))
const runReads = () => api.requests.filter((request) => request.url.startsWith('/api/v1/runs?'))

async function respond({ status, body, headers }: Answer) {
    return new Response(JSON.stringify(body), { status, headers })
}

beforeEach(() => {
    Object.assign(api, {
        actions: offered([]),
        runs: runsAre(),
        posts: [created],
        requests: []
    })
    server.releases = [releaseAt('v1.2.0', { revision: 3 })]

    const rest = globalThis.fetch
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init: RequestInit = {}) => {
            const method = init.method ?? 'GET'
            const mine = url === '/api/v1/runs' || url.startsWith('/api/v1/runs?') || url.endsWith('/actions')

            if (!mine) return rest(url, init)

            api.requests.push({
                method,
                url,
                headers: (init.headers ?? {}) as Record<string, string>,
                body: init.body === undefined ? undefined : JSON.parse(String(init.body))
            })

            if (url.endsWith('/actions')) return respond(await api.actions)
            if (method === 'GET') return respond(api.runs)

            const next = api.posts.length > 1 ? api.posts.shift() : api.posts[0]

            return respond(await (next ?? created))
        })
    )
})

const open = () => render('/projects/web/releases/rel-v1.2.0')
const section = (name: string) => container.querySelector(`section[aria-label="${name}"]`) as HTMLElement
const text = (name: string) => section(name)?.textContent ?? ''
const alerts = () => [...container.querySelectorAll('[role="alert"]')].map((note) => note.textContent)
/** The buttons that look like the page's main one. */
const mainButtons = (name: string) =>
    [...section(name).querySelectorAll('button')]
        .filter((each) => each.classList.contains('bg-brand'))
        .map((each) => each.textContent)
const reasonBox = () => container.querySelector('textarea[name="reason"]') as HTMLTextAreaElement
const wordsBox = () => container.querySelector('input[name="confirm"]') as HTMLInputElement

describe('what may be run on a release', () => {
    it('shows each environment in the order given, with one main button at most in each', async () => {
        api.actions = offered([
            place(staging, offer('ship', 'Ship', { style: 'primary' })),
            place(
                production,
                offer('ota', 'Publish update', { recommended: true }),
                offer('build', 'Build and submit', { style: 'primary' })
            ),
            place(null, offer('notes', 'Post notes'))
        ])
        await open()

        expect([...container.querySelectorAll('h4')].map((heading) => heading.textContent)).toEqual([
            'Staging',
            'Production (protected)',
            'No environment'
        ])
        expect(mainButtons('Staging')).toEqual(['Ship'])
        expect(mainButtons('Production')).toEqual(['Publish update'])
        expect(mainButtons('No environment')).toEqual([])
    })

    it('says once that a viewer may run nothing, however many buttons there are', async () => {
        const viewer = {
            code: 'auth.forbidden' as const,
            permission: 'action.run' as const,
            title: 'You cannot run actions',
            detail: 'Ask a project admin for the runner role.'
        }
        api.actions = offered([
            place(staging, offer('ship', 'Ship', { blocked: viewer, style: 'primary' })),
            place(production, offer('ship', 'Ship', { blocked: viewer }))
        ])
        await open()

        expect(text('Actions').split(viewer.detail)).toHaveLength(2)
        expect(button('Ship')?.disabled).toBe(true)
        expect(mainButtons('Staging')).toEqual([])
    })

    it('says when there is nothing to press', async () => {
        api.actions = offered([place(production)])
        await open()

        expect(text('Actions')).toContain('No action is offered for this release.')
        expect(container.querySelector('h4')).toBeNull()
    })

    it('says what may be missing as it comes, and then not that nothing is offered', async () => {
        const incomplete = 'An action could not be checked for this release, and is not shown.'
        api.actions = offered([place(production)], { incomplete })
        await open()

        expect(alerts()).toContain(incomplete)
        expect(text('Actions')).not.toContain('No action is offered for this release.')
    })
})

describe('pressing an action', () => {
    const ship = (patch: Partial<ActionOffer> = {}) =>
        offered([place(production, offer('ship', 'Ship', patch))])

    it('opens the form, and sends nothing until Run is pressed', async () => {
        api.actions = ship()
        await open()

        await press('Ship')

        expect(posts()).toHaveLength(0)
        expect(text('Production')).toContain('v1.2.0 (version 1.2.0)')
        expect(text('Production')).toContain('u-owner@acme.test')
        expect(wordsBox()).toBeNull()

        await press('Run Ship')

        expect(posts()).toHaveLength(1)
        expect(posts()[0]?.body).toEqual({
            releaseId: 'rel-v1.2.0',
            releaseRevision: 3,
            actionId: 'ship',
            environmentId: 'production',
            rev: 'c-1'
        })
        expect(posts()[0]?.headers['idempotency-key']).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
        )
        expect(posts()[0]?.headers).not.toHaveProperty('x-grant-confirm')
        expect(posts()[0]?.headers['x-grant-viewer']).toBe('u-owner')
        expect(container.textContent).toContain('Run #7 was created. Status: queued.')
        // What may be pressed, and the runs, are read again.
        expect(actionReads().length).toBeGreaterThan(1)
        expect(runReads().length).toBeGreaterThan(1)

        await press('Close')
        expect(button('Ship')).toBeDefined()
        expect(button('Run Ship')).toBeUndefined()
    })

    it('uses another key for another press', async () => {
        api.actions = ship()
        await open()

        await press('Ship')
        await press('Run Ship')
        await press('Close')
        await press('Ship')
        await press('Run Ship')

        const keys = posts().map((request) => request.headers['idempotency-key'])
        expect(new Set(keys).size).toBe(2)
    })

    it('starts one run on a double click: every try carries the same key, and the button then waits', async () => {
        let answer = (_: Answer) => {}
        api.posts = [new Promise<Answer>((resolve) => (answer = resolve))]
        api.actions = ship()
        await open()
        await press('Ship')

        await act(async () => {
            button('Run Ship')?.click()
            button('Run Ship')?.click()
        })
        await settle()

        expect(new Set(posts().map((request) => request.headers['idempotency-key'])).size).toBe(1)
        expect(button('Run Ship')?.disabled).toBe(true)
        expect(button('Close')?.disabled).toBe(true)
        const sent = posts().length
        await press('Run Ship')
        expect(posts()).toHaveLength(sent)
        await act(async () => answer(created))
        await settle()
    })

    it('sends yes for a dialog', async () => {
        api.actions = ship({ confirm: { kind: 'dialog', headerValue: 'yes' } })
        await open()
        await press('Ship')

        await press('Run Ship')

        expect(posts()[0]?.headers['x-grant-confirm']).toBe('yes')
    })

    it('waits for the words to be typed, and for a reason long enough', async () => {
        api.actions = ship({
            dangerous: true,
            confirm: { kind: 'typed', expected: 'v1.2.0', headerValue: 'v1.2.0-ok' },
            reasonRequired: true,
            inputs: []
        })
        await open()
        await press('Ship')

        expect(button('Run Ship')?.disabled).toBe(true)
        // A dangerous action does not get the main button, in the form either.
        expect(mainButtons('Production')).toEqual([])
        await type(wordsBox(), 'v1.2.0')
        expect(button('Run Ship')?.disabled).toBe(true)
        await type(reasonBox(), 'too short')
        expect(button('Run Ship')?.disabled).toBe(true)
        await type(reasonBox(), 'long enough to say why')

        await press('Run Ship')

        expect(posts()[0]?.headers['x-grant-confirm']).toBe('v1.2.0-ok')
        expect(posts()[0]?.body).toMatchObject({ reason: 'long enough to say why' })
    })

    it('says a refusal with its title, keeps what was typed and reads the actions again', async () => {
        api.actions = ship()
        api.posts = [
            problem(409, 'run.approvers_short', 'Too few approvers', 'Add an approver to the project.'),
            created
        ]
        await open()
        await press('Ship')
        await type(reasonBox(), 'the hotfix')
        const read = actionReads().length

        await press('Run Ship')

        expect(alerts()).toContain('Too few approvers. Add an approver to the project.')
        expect(reasonBox().value).toBe('the hotfix')
        expect(actionReads().length).toBeGreaterThan(read)

        await press('Run Ship')

        expect(posts()[1]?.headers['idempotency-key']).toBe(posts()[0]?.headers['idempotency-key'])
        expect(container.textContent).toContain('Run #7 was created.')
    })

    it('sends yes once asked for it, rather than nothing again', async () => {
        api.actions = ship()
        api.posts = [problem(428, 'run.confirm_required', 'Confirm', 'Confirm the run.'), created]
        await open()
        await press('Ship')

        await press('Run Ship')
        expect(alerts().join()).toContain('The confirmation this action needs has changed.')
        await press('Run Ship')

        expect(posts()[1]?.headers['x-grant-confirm']).toBe('yes')
    })

    it('keeps the form while the action is blocked, and says why', async () => {
        api.actions = ship()
        api.posts = [problem(409, 'run.lock_conflict', 'Lock conflict', 'Try later.')]
        await open()
        await press('Ship')
        await type(reasonBox(), 'the hotfix')
        api.actions = ship({
            blocked: {
                code: 'run.lock_conflict',
                title: 'Another run holds the lock',
                detail: 'Wait until it ends.',
                holder: { id: 'h', number: 4, status: 'running' }
            }
        })

        await press('Run Ship')

        expect(text('Production')).toContain('Another run holds the lock. Wait until it ends.')
        expect(button('Run Ship')?.disabled).toBe(true)
        expect(reasonBox().value).toBe('the hotfix')
    })

    it('says when the release has a new build since the form was opened', async () => {
        api.actions = ship()
        api.posts = [problem(409, 'run.stale_revision', 'Release changed', 'Look again.'), created]
        await open()
        await press('Ship')
        api.actions = offered([place(production, offer('ship', 'Ship'))], { releaseRevision: 4 })
        server.releases = [releaseAt('v1.2.0', { revision: 4 })]

        await press('Run Ship')

        expect(alerts().join()).toContain('has changed since you opened this')
        await press('Run Ship')
        expect(posts()[1]?.body).toMatchObject({ releaseRevision: 4 })
    })

    it('says when the action is gone', async () => {
        api.actions = ship()
        api.posts = [problem(404, 'not_found', 'Not found', 'Choose a published action.')]
        await open()
        await press('Ship')
        api.actions = offered([])

        await press('Run Ship')

        expect(alerts()).toContain('That action is not available for this release any more.')
        expect(button('Run Ship')).toBeUndefined()
    })
})

describe('the actions and the runs together', () => {
    it('are each shown when the other cannot be read', async () => {
        api.actions = problem(503, 'run.snapshot_unavailable', 'Unavailable', 'Actions cannot be read now.')
        await open()

        expect(alerts().join()).toContain('Actions cannot be read now.')
        expect(text('Runs for this release')).toContain('No runs yet.')

        api.actions = offered([place(production, offer('ship', 'Ship'))])
        api.runs = problem(500, 'unexpected', 'Failed', 'Runs cannot be read now.')
        await press('Read again')

        expect(button('Ship')).toBeDefined()
        expect(alerts().join()).not.toContain('Actions cannot be read now.')
    })
})

const releaseReads = () =>
    server.requests.filter((request) => request.url === '/api/v1/releases/rel-v1.2.0').length
const announced = (revision: number) => {
    server.releases = [releaseAt('v1.2.0', { revision, commitSha: 'abcdef012345' })]
}
const readAgain = async (key: string) => {
    await act(async () => void queries.invalidateQueries({ queryKey: [key] }))
    await settle()
}
const both = () =>
    offered([place(staging, offer('ship', 'Ship')), place(production, offer('publish', 'Publish'))])

describe('a release that changes while it is shown', () => {
    it('is read again when the actions are of another build, and nothing is run until both agree', async () => {
        api.actions = both()
        await open()
        await press('Ship')
        const read = releaseReads()
        let release = () => {}
        server.holdReleaseGet = new Promise<void>((resolve) => (release = resolve))
        announced(4)
        api.actions = offered(
            [place(staging, offer('ship', 'Ship')), place(production, offer('publish', 'Publish'))],
            { releaseRevision: 4 }
        )

        await readAgain('release-actions')

        expect(releaseReads()).toBe(read + 1)
        expect(button('Run Ship')?.disabled).toBe(true)
        expect(button('Publish')?.disabled).toBe(true)
        expect(text('Actions')).toContain(
            'The release on this page is another build than these actions are for.'
        )

        server.holdReleaseGet = null
        await act(async () => release())
        await settle()

        expect(container.textContent).toContain('abcdef012345')
        expect(button('Publish')?.disabled).toBe(false)
        expect(alerts().join()).toContain('has changed since you opened this')
        await press('Run Ship')
        expect(posts()[0]?.body).toMatchObject({ releaseRevision: 4 })
    })

    it('reads the actions again when it is the release that is newer', async () => {
        api.actions = both()
        await open()
        const read = actionReads().length
        announced(4)
        api.actions = offered([place(staging, offer('ship', 'Ship'))], { releaseRevision: 4 })

        await readAgain('release')

        expect(actionReads()).toHaveLength(read + 1)
        expect(button('Ship')?.disabled).toBe(false)
    })
})

describe('what a read is for', () => {
    const ship = () => offered([place(production, offer('ship', 'Ship'))])

    it('is made as the person the page shows, and kept for them alone', async () => {
        api.actions = ship()
        await open()

        expect(actionReads()[0]?.headers['x-grant-viewer']).toBe('u-owner')
        expect(queries.getQueryCache().findAll({ queryKey: ['release-actions'] })[0]?.queryKey).toContain(
            'u-owner'
        )
    })

    it('includes the runs when asked for again', async () => {
        api.actions = ship()
        await open()
        const read = runReads().length

        await press('Read again')

        expect(runReads()).toHaveLength(read + 1)
    })

    it('is the actions alone after "too many requests" to a press', async () => {
        api.actions = ship()
        api.posts = [problem(429, 'rate_limited', 'Too many requests', 'Wait a minute.')]
        await open()
        await press('Ship')
        const [actions, runs, releases] = [actionReads().length, runReads().length, releaseReads()]

        await press('Run Ship')

        expect(actionReads()).toHaveLength(actions + 1)
        expect(runReads()).toHaveLength(runs)
        expect(releaseReads()).toBe(releases)
    })

    it('replaces what a refusal said of a lock', async () => {
        api.actions = ship()
        api.posts = [problem(409, 'run.lock_conflict', 'Lock conflict', 'Try later.')]
        await open()
        await press('Ship')

        await press('Run Ship')

        expect(alerts()).toEqual(['Nothing was run. What stood in the way has passed: press Run Ship again.'])
        expect(button('Run Ship')?.disabled).toBe(false)
    })

    it('says once that the environment of an open form cannot be judged', async () => {
        const blocked = { code: 'run.policy_unavailable' as const, title: 'Unchecked', detail: 'Fix it.' }
        api.actions = ship()
        await open()
        await press('Ship')
        api.actions = offered([{ environment: production, blocked, actions: [] }])

        await readAgain('release-actions')

        expect(text('Production').split('Fix it.')).toHaveLength(2)
        expect(alerts()).toContain('Unchecked. Fix it.')
        await press('Close')
        expect(text('Production')).toContain('Unchecked. Fix it.')
    })
})

describe('while a press is being answered', () => {
    it('holds the buttons of the other environments', async () => {
        let answer = (_: Answer) => {}
        api.posts = [new Promise<Answer>((resolve) => (answer = resolve))]
        api.actions = both()
        await open()
        await press('Ship')
        await press('Run Ship')

        expect(button('Publish')?.disabled).toBe(true)
        await press('Publish')
        await act(async () => answer(created))
        await settle()

        expect(text('Staging')).toContain('Run #7 was created.')
        expect(button('Publish')?.disabled).toBe(false)
    })
})

describe('leaving the form', () => {
    it('gives the focus back to the button that opened it', async () => {
        api.actions = both()
        await open()
        await press('Publish')

        await press('Close')

        expect(document.activeElement).toBe(button('Publish'))
    })

    it('gives it to the action where its button can no longer be pressed', async () => {
        api.actions = offered([place(production, offer('ship', 'Ship'))])
        await open()
        await press('Ship')
        api.actions = offered([
            place(
                production,
                offer('ship', 'Ship', {
                    blocked: {
                        code: 'run.rerun_not_allowed',
                        title: 'Already run',
                        detail: 'Announce a new build.',
                        blockedBy: { id: 'run-7', number: 7, status: 'queued' }
                    }
                })
            )
        ])
        await press('Run Ship')

        await press('Close')

        expect(document.activeElement?.textContent).toContain('Ship')
        expect(document.activeElement?.tagName).toBe('LI')
    })

    it('gives it to the panel where the place is gone, and takes it from nowhere later', async () => {
        api.actions = both()
        await open()
        await press('Publish')
        api.actions = offered([place(staging, offer('ship', 'Ship'))])
        await readAgain('release-actions')

        await press('Close')
        expect(document.activeElement).toBe(section('Actions'))

        await press('Ship')
        await act(async () => reasonBox().focus())
        api.actions = both()
        await readAgain('release-actions')
        expect(document.activeElement).toBe(reasonBox())
    })

    it('says nothing of a change once the form has started its run', async () => {
        api.actions = both()
        await open()
        await press('Ship')
        await press('Run Ship')
        announced(4)
        api.actions = offered([place(staging, offer('ship', 'Ship'))], { releaseRevision: 4 })

        await readAgain('release-actions')

        expect(text('Staging')).toContain('Run #7 was created.')
        expect(text('Actions')).not.toContain('has changed since you opened this')
    })
})
