// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Running actions from a release's page (05 §6), against a scripted server that answers as the actions,
// runs and release routes do.

import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionOffer, ActionPlace, ListedRun, ReleaseActions } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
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
    type,
    waitInAct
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

const production = {
    id: 'production',
    name: 'Production',
    protected: true,
    color: 'amber' as const,
    order: 1
}
const staging = { id: 'staging', name: 'Staging', protected: false, color: 'teal' as const, order: 0 }
const place = (environment: ActionPlace['environment'], ...actions: ActionOffer[]): ActionPlace => ({
    environment,
    lastSucceeded: null,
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

const listed = (number: number, status: ListedRun['status'], patch: Partial<ListedRun> = {}): ListedRun => ({
    id: `run-${number}`,
    number,
    status,
    action: { id: 'ship', label: 'Ship' },
    environment: { id: 'production', name: 'Production' },
    releaseRevision: 3,
    requester: { id: 'u-1', name: 'Alice' },
    createdAt: '2026-12-10T09:00:00.000Z',
    external: null,
    ...patch
})
const runsAre = (...items: ListedRun[]) => ok({ items, nextCursor: null })
const created: Answer = { status: 201, body: { run: { id: 'run-7', number: 7, status: 'queued' } } }

const api = {
    actions: offered([]) as Answer | Promise<Answer>,
    runs: runsAre() as Answer | Promise<Answer>,
    /** What each `POST /runs` answers, in turn; the last one stays. */
    posts: [created] as Array<Answer | Promise<Answer>>,
    /** What the release read answers in place of the release, where set. */
    release: null as Answer | null,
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
        release: null,
        requests: []
    })
    server.releases = [releaseAt('v1.2.0', { revision: 3 })]

    const rest = globalThis.fetch
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init: RequestInit = {}) => {
            const method = init.method ?? 'GET'
            const mine = url === '/api/v1/runs' || url.startsWith('/api/v1/runs?') || url.endsWith('/actions')

            if (url === '/api/v1/releases/rel-v1.2.0' && api.release) {
                await rest(url, init)

                return respond(api.release)
            }
            // As the server does, whose ids are read however they are written.
            if (!mine) return rest(url.replace('REL-V1.2.0', 'rel-v1.2.0'), init)

            api.requests.push({
                method,
                url,
                headers: (init.headers ?? {}) as Record<string, string>,
                body: init.body === undefined ? undefined : JSON.parse(String(init.body))
            })

            if (url.endsWith('/actions')) return respond(await api.actions)
            if (method === 'GET') return respond(await api.runs)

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
        .filter((each) => each.classList.contains('btn--main'))
        .map((each) => each.textContent)
const reasonBox = () => container.querySelector('textarea[name="reason"]') as HTMLTextAreaElement
const wordsBox = () => container.querySelector('input[name="confirm"]') as HTMLInputElement
/** Lets that much of fake time go by. */
const pass = async (seconds: number) => {
    await waitInAct(() => vi.advanceTimersByTimeAsync(seconds * 1000))
    await settle()
}
const visibility = async (state: 'hidden' | 'visible') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    await act(async () => window.dispatchEvent(new Event('visibilitychange')))
}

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

        expect([...section('Actions').querySelectorAll('h3')].map((heading) => heading.textContent)).toEqual([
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
        // The place is still there, and says so.
        expect(text('Production')).toContain('Nothing to press here')
    })

    it('says what may be missing as it comes, and then not that nothing is offered', async () => {
        const incomplete = 'An action could not be checked for this release, and is not shown.'
        api.actions = offered([place(production)], { incomplete })
        await open()

        expect(alerts()).toContain(incomplete)
        expect(text('Actions')).not.toContain('No action is offered for this release.')
    })
})

describe('what the server says, in a Thai page', () => {
    afterEach(() => chooseLocale('en', false))

    it('words a missing permission and what may be missing by their ids', async () => {
        await act(async () => void (await chooseLocale('th', false)))
        const viewer = {
            code: 'auth.forbidden' as const,
            permission: 'action.run' as const,
            title: 'Needs action.run',
            detail: 'Ask a project admin.',
            words: { id: 'auth.forbidden.action_run' }
        }
        api.actions = offered([place(production, offer('ship', 'Ship', { blocked: viewer }))], {
            incomplete: 'An action is not shown.',
            incompleteWords: [{ id: 'incomplete.unevaluated' }]
        })

        await open()

        const page = container.textContent
        expect(page).toContain('คุณไม่มีสิทธิ์ action.run คุณยังไม่มีสิทธิ์รัน Action')
        expect(page).toContain('มี Action ที่ไม่แสดง')
        expect(page).not.toContain('Ask a project admin')
        expect(page).not.toContain('An action is not shown')
        expect(container.querySelector('[lang="en"]')).toBeNull()
    })

    it('marks as English what it has no Thai for, in a form that can no longer run too', async () => {
        api.actions = offered([place(production, offer('ship', 'Ship'))])
        api.posts = [problem(404, 'not_found', 'Not found', 'Choose a published action.')]
        await open()
        await press('Ship')
        await act(async () => void (await chooseLocale('th', false)))
        const blocked = {
            code: 'run.policy_unavailable' as const,
            title: 'Cannot judge',
            detail: 'Try later.'
        }
        api.actions = offered([{ ...place(production), blocked }])

        await press('รัน Ship')

        const english = [...container.querySelectorAll('[lang="en"]')].map((each) => each.textContent)
        expect(english).toContain('Cannot judge. Try later.')
    })
})

describe('a refused press, in a Thai page', () => {
    afterEach(() => chooseLocale('en', false))

    const field = {
        key: 'note',
        label: 'Note',
        type: 'text' as const,
        help: '',
        required: false,
        conditional: false,
        supported: true,
        default: null,
        options: []
    }
    const thaiForm = async () => {
        api.actions = offered([place(production, offer('ship', 'Ship', { inputs: [field] }))])
        await open()
        await press('Ship')
        await act(async () => void (await chooseLocale('th', false)))
    }
    const english = () => [...container.querySelectorAll('[lang="en"]')].map((each) => each.textContent)

    it('says the refusal and what is wrong with each value by their ids', async () => {
        api.posts = [
            problem(422, 'validation.failed', 'Invalid run inputs', 'Correct the listed inputs and retry.', {
                words: { id: 'validation.failed.inputs' },
                errors: [
                    {
                        pointer: '/inputs/note',
                        code: 'invalid_input',
                        message: 'Enter between 3 and 9 characters.',
                        words: { id: 'input.length', params: { min: 3, max: 9 } }
                    },
                    { pointer: '/inputs/gone', code: 'invalid_input', message: 'A newer complaint.' }
                ]
            })
        ]
        await thaiForm()

        await press('รัน Ship')

        expect(alerts().join()).toContain('ค่าที่กรอกยังไม่ถูกต้อง แก้ช่องที่ระบุไว้ แล้วลองใหม่')
        expect(container.textContent).toContain('กรอก 3 ถึง 9 ตัวอักษร')
        expect(english()).toEqual(['A newer complaint.'])
    })

    it('marks a refusal it has no Thai for as English', async () => {
        api.posts = [problem(409, 'run.newer', 'Newer refusal', 'A newer server said this.')]
        await thaiForm()

        await press('รัน Ship')

        expect(english()).toEqual(['Newer refusal. A newer server said this.'])
    })
})

describe('the places of a release', () => {
    const at = (id: string, order: number): NonNullable<ActionPlace['environment']> => ({
        id,
        name: id,
        protected: false,
        color: 'teal',
        order
    })
    const line = (...orders: number[]) =>
        orders.map((order, index) => place(at(`p${index}`, order), offer('ship', 'Ship')))
    const shownPlaces = () =>
        [...container.querySelectorAll<HTMLElement>('section.place')].filter((each) => !each.hidden)
    const stations = () => [...container.querySelectorAll<HTMLButtonElement>('.stations button')]
    const click = (element: Element | undefined) => act(async () => (element as HTMLButtonElement).click())

    it('says what succeeded there last, whichever release it was, and not that it is there now', async () => {
        api.actions = offered([
            {
                ...place(staging),
                lastSucceeded: {
                    run: {
                        id: 'r-1',
                        number: 1,
                        finishedAt: new Date(Date.now() - 172_800_000).toISOString(),
                        releaseRevision: 3
                    },
                    release: { id: 'rel-old', tag: 'v1.1.0', version: '1.1.0' }
                }
            },
            {
                ...place(production),
                lastSucceeded: {
                    run: {
                        id: 'r-2',
                        number: 2,
                        finishedAt: new Date(Date.now() - 172_800_000).toISOString(),
                        releaseRevision: 3
                    },
                    release: { id: 'rel-v1.2.0', tag: 'v1.2.0', version: '1.2.0' }
                }
            },
            place({ ...at('third', 2) })
        ])
        await open()

        expect(text('Staging')).toContain('Last succeeded herev1.1.02 days ago')
        expect(section('Staging').querySelector('a.name')?.getAttribute('href')).toBe(
            '/projects/web/releases/rel-old'
        )
        expect(text('Production')).toContain('Last succeeded hereThis release2 days ago')
        expect(text('third')).toContain('Nothing has succeeded here yet')
        expect(container.textContent).not.toContain('Here now')
    })

    it('says in words what succeeded where Grant does not have the release', async () => {
        const run = { id: 'r-1', number: 1, finishedAt: '2026-12-10T09:00:00.000Z', releaseRevision: 1 }
        const release = { id: 'gone', tag: null, version: null }
        api.actions = offered([{ ...place(staging), lastSucceeded: { run, release } }])
        await open()

        expect(text('Staging')).toContain('Last succeeded hereA release Grant does not have')
        expect(section('Staging').querySelector('a')).toBeNull()
    })

    it('says of each place how this release’s newest run there stands', async () => {
        api.actions = offered(line(0, 1))
        api.runs = runsAre(
            listed(9, 'failed', { environment: { id: 'p0', name: 'p0' } }),
            listed(8, 'succeeded', { environment: { id: 'p0', name: 'p0' } })
        )
        await open()

        expect(section('p0').querySelector('.place__state')?.textContent).toContain('FailedRun #9')
        expect(section('p1').querySelector('.place__state')?.textContent).toBe(
            'This release has not run here.'
        )
    })

    it('shows the names of an action and a person as they are, also where they look like markup', async () => {
        api.actions = offered([place(production)])
        api.runs = runsAre(
            listed(9, 'failed', {
                action: { id: 'ship', label: 'Ship <b>now</b>' },
                requester: { id: 'u-1', name: 'Alice <Ops>' }
            })
        )
        await open()

        const state = section('Production').querySelector('.place__state')?.textContent
        expect(state).toContain('Run #9 Ship <b>now</b>')
        expect(state).toContain('Alice <Ops>')
    })

    it('says nothing of a place where the list of runs is not all there is', async () => {
        api.actions = offered(line(0, 1))
        api.runs = ok({ items: [listed(9, 'failed')], nextCursor: 'more' })
        await open()

        expect(section('p0').querySelector('.place__state')).toBeNull()
    })

    it('stands five or more upright, with the next place open beside', async () => {
        api.actions = offered(line(0, 1, 2, 3, 4))
        api.runs = runsAre(listed(3, 'succeeded', { environment: { id: 'p0', name: 'p0' } }))
        await open()

        expect(stations().map((each) => each.textContent)).toEqual([
            'p0Succeeded',
            'p1Next',
            'p2Not run yet',
            'p3Not run yet',
            'p4Not run yet'
        ])
        expect(shownPlaces().map((each) => each.getAttribute('aria-label'))).toEqual(['p1'])

        await click(stations()[3])

        expect(shownPlaces().map((each) => each.getAttribute('aria-label'))).toEqual(['p3'])
        expect(stations()[3]?.getAttribute('aria-current')).toBe('true')
    })

    it('does not move the open place when a run ends after it opened', async () => {
        api.actions = offered(line(0, 1, 2, 3, 4))
        await open()
        expect(shownPlaces().map((each) => each.getAttribute('aria-label'))).toEqual(['p0'])

        api.runs = runsAre(listed(3, 'succeeded', { environment: { id: 'p0', name: 'p0' } }))
        await click(button('Read again'))
        await settle()

        expect(stations()[0]?.textContent).toBe('p0Succeeded')
        expect(shownPlaces().map((each) => each.getAttribute('aria-label'))).toEqual(['p0'])
    })

    it('keeps the focus on “Read again” while it reads, whoever started the reading', async () => {
        api.actions = offered(line(0, 1))
        await open()
        const read = button('Read again') as HTMLButtonElement
        await act(async () => read.focus())
        api.actions = new Promise(() => {})

        await click(read)
        await settle()

        expect(read.getAttribute('aria-disabled')).toBe('true')
        expect(read.disabled).toBe(false)
        expect(document.activeElement).toBe(read)
    })

    it('flags each run with its place in that place’s colour, and a place it no longer has in gray', async () => {
        api.actions = offered([place(production, offer('ship', 'Ship'))])
        api.runs = runsAre(
            listed(2, 'succeeded'),
            listed(1, 'failed', { environment: { id: 'gone', name: 'Gone' } })
        )
        await open()

        expect(
            [...section('Runs for this release').querySelectorAll<HTMLElement>('.flag')].map((flag) => [
                flag.textContent,
                flag.dataset.place
            ])
        ).toEqual([
            ['Production, protected', 'amber'],
            ['Gone', 'gray']
        ])
    })

    it('puts the next place first on a phone', async () => {
        api.actions = offered(line(0, 1, 2))
        api.runs = runsAre(listed(3, 'succeeded', { environment: { id: 'p0', name: 'p0' } }))
        await open()

        expect(
            [...container.querySelectorAll('.place--first-on-phone')].map((each) =>
                each.getAttribute('aria-label')
            )
        ).toEqual(['p1'])
    })

    it('stacks places of one step, each placed in the column of its step', async () => {
        api.actions = offered(line(0, 1, 1))
        await open()

        expect(container.querySelector('.places--fork')).not.toBeNull()
        expect(
            [...container.querySelectorAll<HTMLElement>('section.place')].map((each) => [
                each.style.getPropertyValue('--column'),
                each.style.getPropertyValue('--row')
            ])
        ).toEqual([
            ['1', '1 / -1'],
            ['2', '1'],
            ['2', '2 / -1']
        ])
    })
})

describe('a form open in its place', () => {
    const shipped = () =>
        offered([
            place(staging, offer('ship', 'Ship')),
            place(production, offer('ship', 'Ship', { approvalsRequired: 1, stepUp: true }))
        ])
    const inProduction = () =>
        [...section('Production').querySelectorAll('button')].find((each) => each.textContent === 'Ship')
    const press = async () => {
        await act(async () => inProduction()?.click())
        await settle()
    }
    const steps = () => [...container.querySelectorAll('.trail .name')].map((step) => step.textContent)

    it('gives its column the room and says what happens after the press', async () => {
        api.actions = shipped()
        server.published = {
            revisionId: 'c-1',
            number: 1,
            publishedAt: '2026-12-10T09:00:00.000Z',
            document: {
                actions: [
                    {
                        id: 'ship',
                        executor: {
                            kind: 'github.workflow_dispatch',
                            config: { repo: 'acme/web', workflow: 'deploy.yml', ref: 'main' }
                        }
                    }
                ]
            }
        }
        await open()
        await press()

        expect(container.querySelector('.places--open')?.getAttribute('style')).toContain(
            '--open-columns: minmax(9.25rem, 1fr) minmax(0, 6fr)'
        )
        expect(section('Production').classList.contains('place--open')).toBe(true)
        expect(section('Production').querySelector('.place__press')?.textContent).toBe('Ship v1.2.0')
        expect(steps()).toEqual([
            'You confirm with your passkey',
            'One approval is given',
            'GitHub runs deploy.yml',
            'Its progress shows under Its runs'
        ])
        expect(text('Production')).toContain('Nothing runs until someone approves.')
        // Told by the steps, and not a second time above them.
        expect(text('Production')).not.toContain('Needs 1 approval before it runs.')
    })

    const configured = (revisionId: string, kind: string) => ({
        revisionId,
        number: Number(revisionId.slice(2)),
        publishedAt: '2026-12-10T09:00:00.000Z',
        document: { actions: [{ id: 'ship', executor: { kind, config: {} } }] }
    })
    const readAgain = async () => {
        await act(async () => button('Read again')?.click())
        await settle()
    }
    const configReads = () => server.requests.filter((request) => request.url.endsWith('/config')).length

    it('reads the configuration again once a newer one is published while the page is open', async () => {
        api.actions = shipped()
        server.published = configured('c-1', 'http.request')
        await open()

        server.published = configured('c-2', 'manual.checklist')
        api.actions = offered([place(production, offer('ship', 'Ship'))], { configRevisionId: 'c-2' })
        await readAgain()
        await press()

        expect(steps()).toContain('Someone works through its checklist')
    })

    it('asks for it once where the two keep differing', async () => {
        api.actions = shipped()
        server.published = configured('c-9', 'http.request')
        await open()
        expect(configReads()).toBe(2)

        await readAgain()
        await press()

        expect(configReads()).toBe(2)
    })

    it('repeats none of what the head over the form says, also where that is no environment', async () => {
        api.actions = offered([
            place(production, offer('ship', 'Ship')),
            place(null, offer('notes', 'Post notes'))
        ])
        await open()
        const facts = () => [...container.querySelectorAll('.press dt')].map((term) => term.textContent)

        await press()
        expect(facts()).toEqual(['Requested by'])

        await act(async () => button('Close')?.click())
        await act(async () => button('Post notes')?.click())
        await settle()
        expect(section('No environment').querySelector('.place__press')?.textContent).toBe(
            'Post notes v1.2.0'
        )
        expect(facts()).toEqual(['Requested by'])
    })

    it('tells nothing of the action from another configuration than the offer’s', async () => {
        api.actions = shipped()
        server.published = {
            revisionId: 'c-2',
            number: 2,
            publishedAt: '2026-12-10T09:00:00.000Z',
            document: { actions: [{ id: 'ship', executor: { kind: 'http.request', config: {} } }] }
        }
        await open()
        await press()

        expect(steps()).toContain('The action runs')
        expect(text('Production')).not.toContain('HTTP request')
    })

    it('stands as it was once closed', async () => {
        api.actions = shipped()
        await open()
        await press()

        await act(async () =>
            [...section('Production').querySelectorAll('button')]
                .find((each) => each.textContent === 'Close')
                ?.click()
        )

        expect(container.querySelector('.places--open, .place--open, .trail')).toBeNull()
        expect(document.activeElement).toBe(inProduction())
    })
})

describe('pressing an action', () => {
    const ship = (patch: Partial<ActionOffer> = {}) =>
        offered([place(production, offer('ship', 'Ship', patch))])

    const head = () => section('Production').querySelector('.place__press')?.textContent

    it('heads the form with the name the action has now, and with what was pressed once it is gone', async () => {
        api.actions = ship()
        await open()
        await press('Ship')
        expect(head()).toBe('Ship v1.2.0')

        api.actions = offered([place(production, offer('ship', 'Ship to everyone'))], {
            configRevisionId: 'c-2'
        })
        await readAgain('release-actions')

        expect(head()).toBe('Ship to everyone v1.2.0')
        expect(button('Run Ship to everyone')).toBeDefined()

        api.actions = offered([place(production)])
        await readAgain('release-actions')
        expect(head()).toBe('Ship v1.2.0')
    })

    it('keeps the name that was pressed over a run that has started', async () => {
        api.actions = ship()
        await open()
        await press('Ship')
        await press('Run Ship')

        api.actions = offered([place(production, offer('ship', 'Ship to everyone'))])
        await readAgain('release-actions')

        expect(head()).toBe('Ship v1.2.0')
    })

    it('opens the form, and sends nothing until Run is pressed', async () => {
        api.actions = ship()
        await open()

        await press('Ship')

        expect(posts()).toHaveLength(0)
        // Said by the head over the form, so not a second time in it.
        expect(section('Production').querySelector('.place__press')?.textContent).toBe('Ship v1.2.0')
        expect(text('Production')).not.toContain('(version 1.2.0)')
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

    const unmet = () => problem(409, 'run.unavailable', 'Unavailable', 'The condition is not met.')
    const unjudged = { code: 'run.policy_unavailable' as const, title: 'Cannot judge', detail: 'Try later.' }

    it.each([
        ['the environment cannot be judged', () => offered([{ ...place(production), blocked: unjudged }])],
        [
            'the list does not have everything',
            () => offered([place(production)], { incomplete: 'Some actions are not shown.' })
        ]
    ])('keeps the words of a refusal where %s, and says that nothing passed', async (_, without) => {
        api.actions = ship()
        api.posts = [unmet()]
        await open()
        await press('Ship')
        api.actions = without()
        await press('Run Ship')
        expect(alerts()).toContain('Unavailable. The condition is not met.')
        api.actions = ship()

        await press('Read again')

        expect(alerts()).toEqual(['Unavailable. The condition is not met.'])
    })

    it('waits where the open action is left out of a list that does not have everything', async () => {
        api.actions = ship()
        await open()
        await press('Ship')
        await type(reasonBox(), 'the hotfix')
        api.actions = offered([place(production)], { incomplete: 'Some actions are not shown.' })

        await press('Read again')

        const untold = 'Grant could not say this time whether this action can still be run. Press Read again.'
        expect(text('Production')).toContain(untold)
        expect(alerts()).toEqual(['Some actions are not shown.'])
        expect(reasonBox().value).toBe('the hotfix')
        expect(button('Run Ship')?.disabled).toBe(true)

        api.actions = ship()
        await press('Read again')

        expect(text('Production')).not.toContain(untold)
        expect(reasonBox().value).toBe('the hotfix')
        expect(button('Run Ship')?.disabled).toBe(false)
    })

    it('says only that nothing was run where the action a refusal was of is gone', async () => {
        api.actions = ship()
        api.posts = [unmet()]
        await open()
        await press('Ship')
        api.actions = offered([])

        await press('Run Ship')

        const gone = 'That action is not available for this release any more.'
        expect(alerts()).toEqual([gone, 'Nothing was run.'])
    })
})

describe('what the form says of the run it made', () => {
    afterEach(() => vi.useRealTimers())

    const made = async () => {
        api.actions = offered([place(production, offer('ship', 'Ship'))])
        await open()
        await press('Ship')
        await press('Run Ship')
    }
    const note = () =>
        [...container.querySelectorAll('[role="status"]')].find((each) =>
            each.textContent?.startsWith('Run #7')
        ) as HTMLElement
    const stamp = () => note().previousElementSibling?.textContent

    it('follows the run as the page reads it', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        api.runs = runsAre(listed(7, 'queued'))
        await made()
        expect(note().textContent).toBe('Run #7 was created. Status: queued.')

        api.runs = runsAre(listed(7, 'running'))
        await pass(5)
        expect(note().textContent).toBe('Run #7 was created. Status: running.')
        expect(stamp()).toBe('Running')

        api.runs = runsAre(listed(7, 'failed'))
        await pass(5)
        expect(note().textContent).toBe('Run #7 was created. Status: failed.')
        expect(stamp()).toBe('Failed')
    })

    it('says what the press was answered until the runs have it', async () => {
        await made()
        expect(note().textContent).toBe('Run #7 was created. Status: queued.')
        expect(stamp()).toBe('Queued')

        api.runs = runsAre(listed(7, 'running'))
        await readAgain('release-runs')

        expect(note().textContent).toBe('Run #7 was created. Status: running.')
    })

    it('does not go back to the answer where the runs have it no more', async () => {
        api.runs = runsAre(listed(7, 'succeeded'))
        await made()

        api.runs = runsAre()
        await readAgain('release-runs')

        expect(note().textContent).toBe('Run #7 was created. Status: succeeded.')
    })

    // A status is read out as it changes, so it must change once and stay the same element.
    it('writes a change of state once, and nothing at a read that changes nothing', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        api.runs = runsAre(listed(7, 'running'))
        await made()
        const said = note()
        const texts: string[] = []
        const watch = new MutationObserver(() => texts.push(said.textContent ?? ''))
        watch.observe(said, { childList: true, characterData: true, subtree: true })
        const before = runReads().length

        await pass(5)
        await pass(5)
        expect(runReads().length).toBeGreaterThan(before + 1)
        expect(texts).toEqual([])

        api.runs = runsAre(listed(7, 'failed'))
        await pass(5)
        watch.disconnect()

        expect(texts).toEqual(['Run #7 was created. Status: failed.'])
        expect(note()).toBe(said)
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

    it('reads the actions once more when a run changes while they are being read', async () => {
        api.actions = offered([place(production, offer('ship', 'Ship'))])
        api.runs = runsAre(listed(2, 'running'))
        await open()
        let answer = (_: Answer) => {}
        api.actions = new Promise<Answer>((resolve) => (answer = resolve))
        await act(async () => void queries.invalidateQueries({ queryKey: ['release-actions'] }))
        await settle()
        const read = actionReads().length
        api.actions = offered([place(production, offer('ship', 'Ship'))])
        api.runs = runsAre(listed(2, 'failed'))

        await act(async () => queries.invalidateQueries({ queryKey: ['release-runs'] }))
        await settle()

        expect(actionReads()).toHaveLength(read + 1)
        await act(async () => answer(offered([])))
        await settle()
        expect(button('Ship')).toBeDefined()
    })

    it('reads the actions again when a run has started or ended', async () => {
        api.runs = runsAre(listed(7, 'running'))
        await open()
        const read = actionReads().length
        api.runs = runsAre(listed(7, 'succeeded'))

        await act(async () => queries.invalidateQueries({ queryKey: ['release-runs'] }))
        await settle()

        expect(actionReads()).toHaveLength(read + 1)
        await act(async () => queries.invalidateQueries({ queryKey: ['release-runs'] }))
        await settle()
        expect(actionReads()).toHaveLength(read + 1)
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

    it('is read again where the page’s address writes its id in capitals', async () => {
        api.actions = both()
        await render('/projects/web/releases/REL-V1.2.0')
        announced(4)
        api.actions = offered([place(staging, offer('ship', 'Ship'))], { releaseRevision: 4 })

        await readAgain('release-actions')

        expect(button('Ship')?.disabled).toBe(false)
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

describe('a side that stays behind', () => {
    const ahead = () => offered([place(staging, offer('ship', 'Ship'))], { releaseRevision: 4 })
    const pass = async (seconds: number) => {
        await waitInAct(() => vi.advanceTimersByTimeAsync(seconds * 1000))
        await settle()
    }

    beforeEach(() => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    it('is read again every while when it is the release, until the two agree', async () => {
        api.actions = both()
        await open()
        api.actions = ahead()
        await readAgain('release-actions')
        const read = releaseReads()

        await pass(5)
        expect(releaseReads()).toBe(read + 1)
        expect(button('Ship')?.disabled).toBe(true)

        announced(4)
        await pass(5)
        expect(button('Ship')?.disabled).toBe(false)
        const reads = releaseReads()
        await pass(30)
        expect(releaseReads()).toBe(reads)
    })

    it('is read again every while when it is the actions, until the two agree', async () => {
        api.actions = both()
        await open()
        announced(4)
        await readAgain('release')
        const read = actionReads().length

        await pass(5)
        expect(actionReads()).toHaveLength(read + 1)
        expect(button('Publish')?.disabled).toBe(true)

        api.actions = ahead()
        await pass(5)
        expect(button('Ship')?.disabled).toBe(false)
        const reads = actionReads().length
        await pass(30)
        expect(actionReads()).toHaveLength(reads)
    })

    it('says why the release cannot be read', async () => {
        api.actions = both()
        await open()
        api.release = problem(500, 'unexpected', 'Failed', 'The release cannot be read now.')
        api.actions = ahead()

        await readAgain('release-actions')

        expect(section('Actions').textContent).toContain('The release cannot be read now.')
        api.release = null
        announced(4)
        await pass(5)
        expect(section('Actions').textContent).not.toContain('The release cannot be read now.')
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
        api.actions = offered([{ environment: production, lastSucceeded: null, blocked, actions: [] }])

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

describe('buttons blocked by what passes', () => {
    beforeEach(() => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
    })

    afterEach(() => {
        vi.useRealTimers()
        Reflect.deleteProperty(document, 'visibilityState')
    })

    const locked = () =>
        offered([
            place(
                production,
                offer('ship', 'Ship', {
                    blocked: {
                        code: 'run.lock_conflict',
                        title: 'Another run holds the lock',
                        detail: 'Wait until it ends.',
                        holder: { id: 'h', number: 4, status: 'running' }
                    }
                })
            )
        ])
    const frozen = (endsIn: number) =>
        offered([
            place(
                production,
                offer('ship', 'Ship', {
                    blocked: {
                        code: 'run.freeze_active',
                        title: 'Releases are frozen',
                        detail: 'Wait for the freeze to end.',
                        freezeReason: null,
                        freezeEndsAt: new Date(Date.now() + endsIn * 1000).toISOString()
                    }
                })
            )
        ])

    it('are read again every 15 seconds while another run holds a lock, and no longer after', async () => {
        api.actions = locked()
        await open()

        await pass(15)
        expect(actionReads()).toHaveLength(2)

        api.actions = both()
        await pass(15)
        expect(button('Ship')?.disabled).toBe(false)
        const read = actionReads().length
        await pass(60)
        expect(actionReads()).toHaveLength(read)
    })

    it('are read again while the run that bars a rerun is under way, and not once it has finished', async () => {
        const barred = (status: 'queued' | 'succeeded') =>
            offered([
                place(
                    production,
                    offer('ship', 'Ship', {
                        blocked: {
                            code: 'run.rerun_not_allowed',
                            title: 'Already run',
                            detail: 'Announce a new build.',
                            blockedBy: { id: 'b', number: 2, status }
                        }
                    })
                )
            ])
        api.actions = barred('queued')
        await open()

        await pass(15)
        expect(actionReads()).toHaveLength(2)

        api.actions = barred('succeeded')
        await pass(15)
        const read = actionReads().length
        await pass(60)
        expect(actionReads()).toHaveLength(read)
    })

    it('are read again when a freeze ends, and not before', async () => {
        api.actions = frozen(100)
        await open()

        await pass(95)
        expect(actionReads()).toHaveLength(1)
        api.actions = both()
        await pass(10)

        expect(button('Ship')?.disabled).toBe(false)
    })

    it('are read again where a whole environment cannot be judged', async () => {
        api.actions = offered([
            {
                environment: production,
                lastSucceeded: null,
                blocked: { code: 'run.policy_unavailable', title: 'Cannot judge', detail: 'Try later.' },
                actions: []
            }
        ])
        await open()

        await pass(15)

        expect(actionReads()).toHaveLength(2)
    })

    it('are read again 15 seconds after a read that failed and may pass', async () => {
        api.actions = problem(503, 'run.snapshot_unavailable', 'Unavailable', 'Load the release again.')
        await open()
        const read = actionReads().length
        api.actions = both()

        await pass(14)
        expect(actionReads()).toHaveLength(read)
        await pass(1)

        expect(button('Publish')?.disabled).toBe(false)
        expect(alerts()).toEqual([])
    })

    it('are not read again by themselves after a refusal', async () => {
        api.actions = problem(409, 'project.archived', 'Project archived', 'Restore it first.')
        await open()
        const read = actionReads().length

        await pass(60)

        expect(actionReads()).toHaveLength(read)
    })

    it('are not read while the tab is hidden, and can always be read by hand', async () => {
        api.actions = locked()
        await open()

        await visibility('hidden')
        await pass(60)
        expect(actionReads()).toHaveLength(1)

        await press('Read again')
        expect(actionReads()).toHaveLength(2)
    })

    it('are not read on reconnecting before a 429 wait is over', async () => {
        api.actions = {
            ...problem(429, 'rate_limited', 'Slow down', 'Too many reads.'),
            headers: { 'retry-after': '30' }
        }
        await open()

        await pass(10)
        await act(async () => window.dispatchEvent(new Event('offline')))
        await act(async () => window.dispatchEvent(new Event('online')))
        await pass(1)

        expect(actionReads()).toHaveLength(1)
    })

    it('are not read on coming back to the tab before a 429 wait is over', async () => {
        api.actions = {
            ...problem(429, 'rate_limited', 'Slow down', 'Too many reads.'),
            headers: { 'retry-after': '30' }
        }
        await open()

        await pass(10)
        await visibility('hidden')
        await visibility('visible')
        await pass(1)

        expect(actionReads()).toHaveLength(1)
        await pass(20)
        expect(actionReads()).toHaveLength(2)
    })
})

describe('a press whose answer was lost, on the release page', () => {
    const unconfirmed = () =>
        problem(503, 'run.write_unconfirmed', 'Unconfirmed', 'The run may already exist.')
    const line = 'An earlier press may have started a run. Look at the runs below before you press again.'
    const check = 'Check what became of it'

    const refused = () => problem(409, 'run.lock_conflict', 'Locked', 'Wait.')
    const slowDown = () => ({
        ...problem(429, 'rate_limited', 'Slow down', 'Too many reads.'),
        headers: { 'retry-after': '30' }
    })

    afterEach(() => {
        vi.useRealTimers()
        Reflect.deleteProperty(document, 'visibilityState')
    })

    it('names who pressed where someone else is signed in when it is checked', async () => {
        api.actions = both()
        api.posts = [unconfirmed(), problem(409, 'auth.session_changed', 'Changed', 'Sign in again.')]
        await open()
        await press('Publish')
        await press('Run Publish')

        await press(check)

        const who = `This press was made as ${server.userId}@acme.test.`
        expect(alerts().join()).toContain(who)
    })

    it('leaves a line at that action until a run of it is created', async () => {
        api.actions = both()
        api.posts = [unconfirmed(), created, refused(), created]
        await open()
        await press('Publish')
        await press('Run Publish')
        await press('Close')
        expect(text('Production')).toContain(line)
        expect(text('Staging')).not.toContain(line)

        // Neither a run of another action nor a refusal of another press says what became of it.
        for (const label of ['Ship', 'Publish']) {
            await press(label)
            await press(`Run ${label}`)
            await press('Close')
            expect(text('Production')).toContain(line)
        }
        await press('Publish')
        await press('Run Publish')
        await press('Close')

        expect(text('Production')).not.toContain(line)
    })

    it('takes it away once the check says that nothing was run', async () => {
        api.actions = both()
        api.posts = [unconfirmed(), refused()]
        await open()
        await press('Publish')
        await press('Run Publish')

        await press(check)
        await press('Close')

        expect(text('Production')).not.toContain(line)
    })

    it('reads the runs on meanwhile, and once when the unsure form is put away', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        api.actions = both()
        api.posts = [unconfirmed(), unconfirmed(), created]
        await open()
        await press('Publish')
        await press('Run Publish')
        let read = runReads().length

        await pass(15)
        expect(runReads()).toHaveLength(read + 1)
        await press('Close')
        expect(runReads()).toHaveLength(read + 2)
        await pass(15)
        expect(runReads()).toHaveLength(read + 3)

        // A run of that action ends it.
        await press('Publish')
        await press('Run Publish')
        await press('Check what became of it')
        read = runReads().length
        await pass(60)
        expect(runReads()).toHaveLength(read)
    })

    it('does not read the runs inside a wait on coming back to the tab or the network', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        api.actions = both()
        api.posts = [unconfirmed()]
        await open()
        await press('Publish')
        await press('Run Publish')
        api.runs = slowDown()
        await pass(15)
        const read = runReads().length

        await visibility('hidden')
        await visibility('visible')
        await act(async () => window.dispatchEvent(new Event('offline')))
        await act(async () => window.dispatchEvent(new Event('online')))
        await pass(1)

        expect(runReads()).toHaveLength(read)
        await pass(30)
        expect(runReads().length).toBeGreaterThan(read)
    })

    it.each([
        ['inside a wait the server asked for', slowDown()],
        ['once the read was refused', problem(403, 'auth.forbidden', 'Forbidden', 'Not for you.')]
    ])('does not read the runs for an unsure form put away %s', async (_, answer) => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        api.actions = both()
        api.posts = [unconfirmed()]
        await open()
        await press('Publish')
        await press('Run Publish')
        api.runs = answer
        await pass(15)
        let read = runReads().length

        // Another form takes its place,
        await press('Ship')
        expect(runReads()).toHaveLength(read)
        await press('Close')

        // or it is closed.
        await press('Publish')
        await press('Run Publish')
        read = runReads().length
        await press('Close')

        expect(runReads()).toHaveLength(read)
    })

    it.each([
        ['inside a wait the server asked for', slowDown()],
        ['once the read was refused', problem(403, 'auth.forbidden', 'Forbidden', 'Not for you.')]
    ])('does not read the runs for a press that is lost, or checked in vain, %s', async (_, answer) => {
        api.actions = both()
        api.posts = [unconfirmed()]
        await open()
        await press('Publish')
        api.runs = answer
        await press('Read again')
        const read = runReads().length

        await press('Run Publish')
        await press(check)

        expect(posts()).toHaveLength(2)
        expect(runReads()).toHaveLength(read)
    })

    it('leaves it where another form takes the place of the one that is unsure', async () => {
        api.actions = both()
        api.posts = [unconfirmed()]
        await open()
        await press('Publish')
        await press('Run Publish')
        const read = runReads().length

        await press('Ship')

        expect(text('Production')).toContain(line)
        expect(runReads()).toHaveLength(read + 1)
    })

    it('leaves none once the check has found the run', async () => {
        api.actions = both()
        api.posts = [unconfirmed(), created]
        await open()
        await press('Publish')
        await press('Run Publish')

        await press(check)
        expect(text('Production')).toContain('Your press started run #7.')
        await press('Close')

        expect(text('Production')).not.toContain(line)
    })

    it('can be checked though the action is blocked, or gone, since', async () => {
        api.actions = offered([place(production, offer('ship', 'Ship'))])
        api.posts = [unconfirmed(), created]
        await open()
        await press('Ship')
        const holder = { id: 'run-7', number: 7, status: 'running' as const }
        const blocked = { code: 'run.lock_conflict' as const, title: 'Locked', detail: 'Wait.', holder }
        api.actions = offered([place(production, offer('ship', 'Ship', { blocked }))])

        await press('Run Ship')
        expect(button(check)?.disabled).toBe(false)
        expect(text('Production')).toContain('Locked. Wait.')
        api.actions = offered([])
        await readAgain('release-actions')
        await press(check)

        expect(posts()[1]?.body).toEqual(posts()[0]?.body)
        expect(posts()[1]?.headers).toEqual(posts()[0]?.headers)
        expect(text('Production')).toContain('Your press started run #7.')
    })
})

describe('what the places say of the runs', () => {
    afterEach(() => vi.useRealTimers())

    const address = { to: '/projects/$project/releases/$releaseId' as const }
    const here = { project: 'web', releaseId: 'rel-v1.2.0' }
    const places = (count: number, patch: Partial<ActionOffer> = {}) =>
        Array.from({ length: count }, (_, at) =>
            place(
                { ...staging, id: `e${at + 1}`, name: `Place ${at + 1}`, order: at },
                offer('ship', 'Ship', patch)
            )
        )
    const ranIn = (number: number, id: string, releaseRevision = 3) =>
        listed(number, 'succeeded', { environment: { id, name: id }, releaseRevision })
    /** What each station says of how its place stands. */
    const stations = () => [...container.querySelectorAll('.station .small')].map((each) => each.textContent)
    const selected = () => container.querySelector('.station.is-on .name')?.textContent
    const firstOnPhone = () => container.querySelector('.place--first-on-phone')?.getAttribute('aria-label')
    const stood = (run: { releaseRevision: number; finishedAt?: string }, release: object) => ({
        run: { id: 'run-1', number: 1, finishedAt: '2026-12-10T09:00:00.000Z', ...run },
        release: { id: 'rel-v1.2.0', tag: 'v1.2.0', version: '1.2.0', ...release }
    })
    const waiting = () => {
        let answer: (value: Answer) => void = () => {}
        const promise = new Promise<Answer>((resolve) => (answer = resolve))

        const deliver = async (value: Answer) => {
            await act(async () => answer(value))
            await settle()
        }

        return { promise, answer: deliver }
    }
    /** Away to the list and, long enough after that what was read is old, back to the release. */
    const comeBack = async (router: Awaited<ReturnType<typeof open>>, meanwhile: () => void) => {
        await act(() => router.navigate({ to: '/projects/$project/releases', params: here }))
        await settle()
        await pass(60)
        meanwhile()
        await act(() => router.navigate({ ...address, params: here }))
        await settle()
    }

    it('counts only what this build did, and says of an earlier one which build it was', async () => {
        const two = [
            { ...place(staging, offer('ship', 'Ship')), lastSucceeded: stood({ releaseRevision: 2 }, {}) },
            place(production, offer('ship', 'Ship'))
        ]
        api.actions = offered(two)
        api.runs = runsAre(ranIn(1, 'staging', 2))
        await open()

        expect(text('Staging')).toContain('Run #1 Ship · of build 2 ·')
        expect(text('Staging')).toContain('This release, build 2')
        expect(firstOnPhone()).toBe('Staging')
    })

    it('says which is next only once the runs are read, and only where something can be pressed', async () => {
        const runs = waiting()
        api.actions = offered(places(5))
        api.runs = runs.promise
        await open()
        expect(stations().join()).not.toContain('Next')

        await runs.answer(runsAre(ranIn(2, 'e2', 2), ranIn(1, 'e1')))
        expect(stations()[1]).toBe('Next · Succeeded of build 2')

        api.actions = offered(
            places(5, {
                blocked: { code: 'auth.forbidden', permission: 'action.run', title: 'No', detail: 'Ask.' }
            })
        )
        await press('Read again')
        expect(stations().join()).not.toContain('Next')
        expect(stations()[1]).toBe('Succeeded of build 2')
    })

    it('settles what comes first on what is read now, not on what was kept from before', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        api.actions = offered(places(5))
        const router = await open()
        const runs = waiting()
        await comeBack(router, () => (api.runs = runs.promise))
        expect(selected()).toBe('Place 1')

        await runs.answer(runsAre(ranIn(1, 'e1')))
        expect(selected()).toBe('Place 2')

        // A run that ends afterwards does not move it.
        api.runs = runsAre(ranIn(2, 'e2'), ranIn(1, 'e1'))
        await press('Read again')
        expect(selected()).toBe('Place 2')
    })

    it('settles it also where what was kept is new enough to need no read of its own', async () => {
        api.actions = offered(places(5))
        const router = await open()
        await act(() => router.navigate({ to: '/projects/$project/releases', params: here }))
        await settle()
        await act(() => router.navigate({ ...address, params: here }))
        await settle()
        expect(selected()).toBe('Place 1')

        api.runs = runsAre(ranIn(1, 'e1'))
        await press('Read again')

        expect(selected()).toBe('Place 1')
    })

    it('does not move what comes first once a form has been opened', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        api.actions = offered([place(staging, offer('ship', 'Ship')), place(production, offer('go', 'Go'))])
        const router = await open()
        const runs = waiting()
        await comeBack(router, () => (api.runs = runs.promise))
        await press('Go')

        await runs.answer(runsAre(ranIn(1, 'staging')))
        await press('Close')

        expect(firstOnPhone()).toBe('Staging')
    })

    it('ages every time on the page by one clock', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        const at = new Date(Date.now() - 120_000).toISOString()
        api.actions = offered([
            { ...place(production), lastSucceeded: stood({ releaseRevision: 3, finishedAt: at }, {}) }
        ])
        api.runs = runsAre(listed(1, 'succeeded', { createdAt: at, releaseRevision: 3 }))
        await open()
        const ages = () =>
            [...container.querySelectorAll(`time[datetime="${at}"]`)].map((each) => each.textContent)
        expect(ages()).toEqual(['2 minutes ago', '2 minutes ago', '2 minutes ago'])

        await pass(60)

        expect(ages()).toEqual(['3 minutes ago', '3 minutes ago', '3 minutes ago'])
    })

    const frozen = offer('go', 'Go', {
        blocked: {
            code: 'run.freeze_active',
            title: 'Frozen',
            detail: 'Wait.',
            freezeReason: null,
            freezeEndsAt: null
        }
    })
    const elsewhere = { id: 'run-9', number: 9, releaseRevision: 3 }
    const shownPlaces = () =>
        [...container.querySelectorAll<HTMLElement>('section.place')].filter((each) => !each.hidden)
    const stationButtons = () => [...container.querySelectorAll<HTMLButtonElement>('.stations button')]
    const click = (element: Element | undefined) => act(async () => (element as HTMLButtonElement).click())

    it('reads the runs again when the actions, still read by themselves, know of one the list lacks', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        api.actions = offered([place(production, frozen)])
        await open()
        expect(runReads()).toHaveLength(1)

        // Started and ended elsewhere.
        api.actions = offered([{ ...place(production, frozen), lastSucceeded: stood(elsewhere, {}) }])
        api.runs = runsAre(listed(9, 'succeeded'))
        await pass(15)

        expect(runReads()).toHaveLength(2)
        expect(text('Production')).toContain('Run #9 Ship')
        expect(text('Runs for this release')).toContain('#9')
    })

    it('does so once for a run that stays out of the list, as another release’s does', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        const holder = { id: 'run-9', number: 9, status: 'running' as const }
        const held = offer('go', 'Go', {
            blocked: { code: 'run.lock_conflict', title: 'Locked', detail: 'Wait.', holder }
        })
        api.actions = offered([place(production, held)])
        await open()
        expect(runReads()).toHaveLength(2)

        const read = actionReads().length
        await pass(60)

        expect(actionReads().length).toBeGreaterThan(read)
        expect(runReads()).toHaveLength(2)
    })

    it('reads the runs again when the list holds a run in another state than the actions', async () => {
        api.actions = offered([
            { ...place(production, offer('ship', 'Ship')), lastSucceeded: stood(elsewhere, {}) }
        ])
        api.runs = runsAre(listed(9, 'running'))
        await open()

        expect(runReads()).toHaveLength(2)
    })

    it('keeps a place that is listed no more where it stood, with what was last read of it', async () => {
        const last = stood(elsewhere, { id: 'rel-old', tag: 'v1.1.0', version: '1.1.0' })
        const asks = offer('go', 'Go', { reasonRequired: true })
        const ship = place(production, offer('ship', 'Ship'))
        api.actions = offered([{ ...place(staging, asks), lastSucceeded: last }, ship])
        await open()
        await press('Go')
        const box = reasonBox()
        await act(async () => box.focus())
        await type(box, 'Half a sen')

        // Left out this time by a list that says it may not be whole: what was typed stays in view.
        api.actions = offered([ship], { incomplete: 'Some places could not be listed.' })
        await readAgain('release-actions')

        expect(
            [...container.querySelectorAll('section.place')].map((each) => each.getAttribute('aria-label'))
        ).toEqual(['Staging', 'Production'])
        expect(text('Staging')).toContain('Last succeeded herev1.1.0')
        expect(text('Staging')).not.toContain('Nothing has succeeded here yet')
        expect(reasonBox()).toBe(box)
        expect(box.value).toBe('Half a sen')
        expect(document.activeElement).toBe(box)
    })

    it('leaves the chosen station be when something without an environment is pressed', async () => {
        api.actions = offered([...places(5), place(null, offer('notes', 'Post notes'))])
        await open()
        await click(stationButtons()[3])

        await press('Post notes')
        expect(selected()).toBe('Place 4')
        await press('Close')
        expect(selected()).toBe('Place 4')
    })

    const viewport = (width: number) =>
        (
            window as unknown as { happyDOM: { setViewport(size: { width: number }): void } }
        ).happyDOM.setViewport({ width })
    const scrolls = () => {
        const scrolled: Array<string | null> = []
        vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
            scrolled.push(this.getAttribute('aria-label'))
        })

        return scrolled
    }

    it('brings a chosen place into view on a phone, with the focus on its name', async () => {
        viewport(390)
        try {
            const scrolled = scrolls()
            api.actions = offered(places(5))
            await open()
            expect(scrolled).toEqual([])

            await click(stationButtons()[3])

            expect(scrolled).toEqual(['Place 4'])
            expect(document.activeElement?.matches('h3')).toBe(true)
            expect(document.activeElement?.textContent).toContain('Place 4')

            // Also the one that is open already, which may be out of view.
            await click(stationButtons()[3])
            expect(scrolled).toEqual(['Place 4', 'Place 4'])
        } finally {
            viewport(1024)
            vi.restoreAllMocks()
        }
    })

    it('leaves the focus on the line where the place stands beside it', async () => {
        const scrolled = scrolls()
        api.actions = offered(places(5))
        await open()
        const station = stationButtons()[3] as HTMLButtonElement
        await act(async () => station.focus())

        await click(station)

        expect(scrolled).toEqual([])
        expect(document.activeElement).toBe(station)
        vi.restoreAllMocks()
    })

    it('marks the station of a form that is out of sight, and holds the buttons elsewhere', async () => {
        api.actions = offered(places(5, { reasonRequired: true }))
        await open()
        await press('Ship')
        await type(reasonBox(), 'Typed')
        expect(stations()[0]).not.toContain('Form open')

        await click(stationButtons()[2])

        expect(stations()[0]).toBe('Form open · Next')
        const shown = shownPlaces()[0] as HTMLElement
        expect(shown.querySelector('button')?.closest('[hidden]')).not.toBeNull()
        expect(shown.textContent).toContain('Close the form in Place 1 to run something here.')

        await click(stationButtons()[0])
        expect(reasonBox().value).toBe('Typed')
        await press('Close')
        await click(stationButtons()[2])

        expect(stations()[0]).not.toContain('Form open')
        expect(shownPlaces()[0]?.querySelector('button')?.closest('[hidden]')).toBeNull()
        expect(shownPlaces()[0]?.textContent).not.toContain('Close the form')
    })
})

describe('a release page asked to open an action', () => {
    const asked = '/projects/web/releases/rel-v1.2.0?action=ship&environment=production'

    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('takes the action out of the address and keeps the organization a card named', async () => {
        const router = await render(`${asked}&org=o-1`)
        await settle()

        expect(router.state.location.search).toEqual({ org: 'o-1' })
    })

    it('re-translates the reason an action is missing after a language switch', async () => {
        await chooseLocale('en', false)
        api.actions = offered([place(production, offer('rollback', 'Roll back'))], {
            incomplete: 'Some are not shown.'
        })
        await render(asked)

        expect(told()).toContain('could not list every action')

        await chooseLocale('th')
        await settle()

        expect(told()).toContain('ไม่สามารถแสดงทุก Action')
        expect(told()).not.toContain('could not list every action')
    })

    it('opens its form once, as a press would, sends nothing and leaves the address', async () => {
        api.actions = offered([place(production, offer('ship', 'Ship'))])
        const router = await render(asked)

        expect(button('Run Ship')).toBeDefined()
        expect(router.state.location.searchStr).toBe('')
        await press('Close')
        await act(async () => queries.invalidateQueries({ queryKey: ['release-actions'] }))
        await settle()
        expect(button('Run Ship')).toBeUndefined()
        expect(posts()).toEqual([])
    })

    const told = () => container.querySelector('[aria-label="Actions"] [role="status"].note')?.textContent

    it('waits to open it until the actions and the release are of one build', async () => {
        api.actions = offered([place(production, offer('ship', 'Ship'))], { releaseRevision: 2 })
        const router = await render(asked)
        expect(button('Run Ship')).toBeUndefined()
        expect(router.state.location.searchStr).not.toBe('')

        api.actions = offered([place(production, offer('ship', 'Ship'))])
        await act(async () => queries.invalidateQueries({ queryKey: ['release-actions'] }))
        await settle()
        expect(button('Run Ship')).toBeDefined()
    })

    it.each([
        ['that is not offered there', null, 'is not offered there for this release any more'],
        ['that could not be listed', 'Some are not shown.', 'could not list every action']
    ])('says so of an action %s', async (_name, incomplete, words) => {
        api.actions = offered([place(production, offer('rollback', 'Roll back'))], { incomplete })
        await render(asked)

        expect(told()).toContain(words)
        expect(button('Run Ship')).toBeUndefined()
    })

    it('says nothing against an action whose place is shut for now, which says why itself', async () => {
        const reason = { code: 'run.policy_unavailable' as const, title: 'Policy unread', detail: 'Later.' }
        api.actions = offered([{ ...place(production), blocked: reason }])
        await render(asked)

        expect(told()).toBeUndefined()
        expect(container.textContent).toContain('Policy unread.')
    })

    it.each([
        ['the action is offered after all', offer('ship', 'Ship')],
        ['another form is opened', offer('rollback', 'Roll back')]
    ])('takes back that it is not offered once %s', async (_name, later) => {
        api.actions = offered([place(production, offer('rollback', 'Roll back'))])
        await render(asked)
        expect(told()).toBeDefined()

        if (later.id === 'rollback') await press('Roll back')
        else {
            api.actions = offered([place(production, later)])
            await act(async () => queries.invalidateQueries({ queryKey: ['release-actions'] }))
            await settle()
        }
        expect(told()).toBeUndefined()
    })

    it.each([
        [
            'that cannot be pressed',
            offer('ship', 'Ship', {
                blocked: { code: 'run.rule_blocked', title: 'Blocked', detail: 'Not now.', reasons: [] }
            })
        ]
    ])('opens nothing for one %s', async (_name, each) => {
        api.actions = offered([place(production, each)])
        await render(asked)

        expect(button('Run Ship')).toBeUndefined()
        expect(container.querySelector('form textarea')).toBeNull()
    })
})
