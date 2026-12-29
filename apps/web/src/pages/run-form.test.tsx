// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The run form on its own: what a page may tell it before a press. `link.test.tsx` covers the rest.

import { QueryClientProvider } from '@tanstack/react-query'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import { createQueryClient } from '../query-client.ts'
import { AskedFor, type Asking, RunForm } from './run-form.tsx'

const passkey = vi.hoisted(() => ({ signIn: vi.fn(async () => {}) }))

vi.mock('../passkey.ts', () => ({ signInWithPasskey: passkey.signIn }))

const asking = (patch: Partial<Asking> = {}): Asking => ({
    request: { releaseId: 'r-1', releaseRevision: 1, actionId: 'ship', environmentId: null, rev: 'c-1' },
    key: '0193d1f2-0000-7000-8000-00000000000a',
    confirm: undefined,
    organizationId: 'o-1',
    project: 'web',
    viewerId: 'u-1',
    viewerEmail: 'alice@acme.test',
    fields: [],
    label: 'Ship',
    tag: 'v1.2.0',
    environment: undefined,
    ...patch
})

const created = { status: 201, body: { run: { id: 'run-1', number: 7, status: 'queued' } } }
type Answer = { status: number; body: unknown; headers?: Record<string, string> | undefined }
let answers: Array<Answer | Promise<Answer>>
/** Whether the server takes passkeys. */
let passkeys: boolean
/** As the browser has it then: nothing leaves, and the request fails. */
let offline: boolean
let sent: Array<Record<string, string>>
let bodies: unknown[]
let container: HTMLDivElement
let root: Root
let queries: ReturnType<typeof createQueryClient>

beforeEach(() => {
    answers = [created]
    passkeys = true
    sent = []
    bodies = []
    offline = false
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            // What a passkey confirmation reads.
            if (url === '/api/v1/meta') return Response.json({ auth: { providers: [], passkey: passkeys } })
            if (url === '/api/v1/me') return Response.json({ user: { id: 'u-1' } })

            if (offline) throw new TypeError('Failed to fetch')

            sent.push(init?.headers as Record<string, string>)
            bodies.push(init?.body)
            const next = (answers.length > 1 ? answers.shift() : answers[0]) ?? created
            const { status, body, headers } = (await next) as Answer

            return new Response(JSON.stringify(body), { status, headers })
        })
    )
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    queries = createQueryClient({ retryDelay: 0 })
})

afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
})

const settle = async () => {
    for (let round = 0; round < 10; round += 1) {
        await act(async () => new Promise((resolve) => setTimeout(resolve, 5)))
    }
}

async function show(props: Partial<ComponentProps<typeof RunForm>> = {}) {
    await act(async () => {
        root.render(
            <QueryClientProvider client={queries}>
                <RunForm asking={asking()} unavailable={undefined} mismatch="Asked before." {...props} />
            </QueryClientProvider>
        )
    })
}

const button = (label: string) =>
    [...container.querySelectorAll('button')].find((each) => each.textContent === label)
const alerts = () => [...container.querySelectorAll('[role="alert"]')].map((note) => note.textContent)
const said = () => alerts()[0]
const press = async (label: string) => {
    await act(async () => button(label)?.click())
    await settle()
}
const type = async (selector: string, value: string) => {
    const field = container.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement
    const prototype = Object.getPrototypeOf(field) as object

    await act(async () => {
        Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, value)
        field.dispatchEvent(new Event('input', { bubbles: true }))
    })
}

describe('the run form, told before a press', () => {
    it('sends no confirmation header where none is wanted, and yes once asked for one', async () => {
        answers = [{ status: 428, body: { code: 'run.confirm_required' } }, created]
        const onStarted = vi.fn()
        await show({ onStarted })

        await press('Run Ship')
        await press('Run Ship')

        expect(sent[0]).not.toHaveProperty('x-grant-confirm')
        expect(sent[1]?.['x-grant-confirm']).toBe('yes')
        expect(onStarted).toHaveBeenCalledOnce()
    })

    it('asks for the words and shows the warnings it was given', async () => {
        await show({
            asking: asking({
                words: { expected: 'v1.2.0', headerValue: 'v1.2.0-ok' },
                warnings: [{ ruleId: 'w', reason: 'This takes an hour.' }]
            })
        })

        expect(container.textContent).toContain('Warning: This takes an hour.')
        expect(button('Run Ship')?.disabled).toBe(true)
        await type('input[name="confirm"]', 'v1.2.0')
        await press('Run Ship')

        expect(sent[0]?.['x-grant-confirm']).toBe('v1.2.0-ok')
    })

    it('waits for a required reason of 10 characters', async () => {
        await show({ asking: asking({ reasonRequired: true }) })

        expect(container.textContent).toContain('Reason (required: at least 10 characters)')
        await type('textarea[name="reason"]', '  too short   ')
        expect(button('Run Ship')?.disabled).toBe(true)
        await type('textarea[name="reason"]', 'long enough')
        expect(button('Run Ship')?.disabled).toBe(false)
    })

    it('gives a dangerous action a button that does not look like the main one', async () => {
        await show({ asking: asking({ danger: true }) })

        expect(button('Run Ship')?.classList.contains('btn--main')).toBe(false)
    })

    it('says what comes next beside the form until a run is made, and nothing of it after', async () => {
        await show({ lead: <p>Asked for.</p>, next: <p>Then this.</p>, note: 'Nothing runs yet.' })

        expect(container.querySelector('.press--beside .press__next')?.textContent).toBe('Then this.')
        expect(container.querySelector('.press__form')?.textContent).toContain('Asked for.')
        expect(container.textContent).toContain('Nothing runs yet.')

        await press('Run Ship')

        expect(container.textContent).not.toContain('Then this.')
        expect(container.textContent).not.toContain('Nothing runs yet.')
        expect(container.textContent).toContain('Asked for.')
    })

    it('says why it cannot be run, and waits', async () => {
        await show({ blockedWhy: <p>Another run holds the lock.</p> })

        expect(container.textContent).toContain('Another run holds the lock.')
        expect(button('Run Ship')?.disabled).toBe(true)
    })

    it('puts the title before a refusal where asked to, and can be closed', async () => {
        answers = [{ status: 409, body: { code: 'run.busy', title: 'Busy', detail: 'Try again.' } }]
        const onClose = vi.fn()
        await show({ asking: asking({ titled: true }), onClose })

        await press('Run Ship')
        await press('Close')

        expect(container.querySelector('[role="alert"]')?.textContent).toBe('Busy. Try again.')
        expect(onClose).toHaveBeenCalledOnce()
    })

    it('says while a press is on its way, and while a passkey is asked for', async () => {
        let answer = () => {}
        let confirm = () => {}
        answers = [
            { status: 403, body: { code: 'auth.step_up_required', detail: 'Confirm.' } },
            new Promise((resolve) => (answer = () => resolve(created)))
        ]
        passkey.signIn.mockImplementationOnce(() => new Promise<void>((resolve) => (confirm = resolve)))
        const onBusy = vi.fn()
        await show({ onBusy })
        const busy = () => onBusy.mock.calls.at(-1)?.[0]

        await press('Run Ship')
        expect(busy()).toBe(false)
        await press('Confirm with your passkey')
        expect(busy()).toBe(true)
        await act(async () => confirm())
        await settle()
        expect(busy()).toBe(true)
        await act(async () => answer())
        await settle()

        expect(busy()).toBe(false)
        expect(container.textContent).toContain('Run #7 was created.')
        // What was pressed is gone: the keyboard is on what came of it.
        expect(document.activeElement?.getAttribute('role')).toBe('status')
        expect(document.activeElement?.textContent).toContain('Run #7 was created.')
    })

    it('keeps Run the button to press where no passkey can confirm it', async () => {
        passkeys = false
        answers = [{ status: 403, body: { code: 'auth.step_up_required', detail: 'Confirm.' } }]
        await show()

        await press('Run Ship')

        expect(button('Confirm with your passkey')).toBeUndefined()
        expect(button('Run Ship')?.classList.contains('btn--main')).toBe(true)
        const rows = [...container.querySelectorAll('.press__buttons')]
        expect(rows.map((row) => row.childElementCount > 0)).toEqual([true])
    })

    it('offers no passkey confirmation while it cannot be run', async () => {
        answers = [{ status: 403, body: { code: 'auth.step_up_required', detail: 'Confirm.' } }]
        await show()
        await press('Run Ship')
        expect(button('Confirm with your passkey')).toBeDefined()

        await show({ blockedWhy: <p>Another run holds the lock.</p> })

        expect(button('Confirm with your passkey')).toBeUndefined()
    })

    const wants = (expected: string, warnings?: Array<{ ruleId: string; reason: string }>) => ({
        status: 428,
        body: { code: 'run.confirm_required', expected, headerValue: `${expected}-ok`, warnings }
    })
    const warned = (reason: string) => [{ ruleId: 'w', reason }]

    it('takes what the page passes once that changes, and shows its warnings beside a refusal’s', async () => {
        answers = [wants('v1.2.0', warned('From the refusal.')), created]
        await show({ asking: asking({ warnings: warned('From the page.') }) })
        await press('Run Ship')
        expect(container.textContent).toContain('Warning: From the page.')
        expect(container.textContent).toContain('Warning: From the refusal.')
        await type('input[name="confirm"]', 'v1.2.0')

        await show({
            asking: asking({
                words: { expected: 'v1.3.0', headerValue: 'new' },
                warnings: warned('A newer warning.')
            })
        })

        expect(container.textContent).toContain('Type v1.3.0 to confirm')
        expect(container.textContent).toContain('Warning: A newer warning.')
        expect(container.textContent).not.toContain('From the refusal.')
        expect(button('Run Ship')?.disabled).toBe(true)
        await type('input[name="confirm"]', 'v1.3.0')
        await press('Run Ship')
        expect(sent[1]?.['x-grant-confirm']).toBe('new')
    })

    it('keeps the words it was asked for when only what would be sent changes', async () => {
        answers = [wants('v1.2.0'), created]
        await show()
        await press('Run Ship')
        await type('input[name="confirm"]', 'v1.2.0')

        await show({ asking: asking({ request: { ...asking().request, rev: 'c-2' } }) })
        await press('Run Ship')

        expect(sent[1]?.['x-grant-confirm']).toBe('v1.2.0-ok')
    })

    const passed = 'Nothing was run. What stood in the way has passed: press Run Ship again.'
    const refusals = ['run.lock_conflict', 'run.rerun_not_allowed', 'run.freeze_active', 'run.stale_revision']

    it('drops a refusal about how things stood once read anew, and says that nothing was run', async () => {
        for (const code of refusals) {
            answers = [{ status: 409, body: { code, detail: 'Held.' } }]
            await show({ readAt: 1 })
            await press('Run Ship')
            expect(said(), code).toBeDefined()
            expect(said(), code).not.toBe(passed)

            await show({ readAt: 2 })

            expect(said(), code).toBe(passed)
        }
    })

    it('says only that nothing was run where the page says why it cannot be run', async () => {
        answers = [{ status: 409, body: { code: 'run.rule_blocked', detail: 'Held.' } }]
        await show({ readAt: 1 })
        await press('Run Ship')

        await show({ readAt: 2, blockedWhy: <p>A rule blocks it.</p>, blockedCode: 'run.rule_blocked' })
        expect(alerts()).toEqual(['Nothing was run.'])

        await show({ readAt: 2, unavailable: 'That action is gone.' })
        expect(alerts()).toEqual(['That action is gone.', 'Nothing was run.'])
    })

    it('keeps the words of a rule or a condition until the page shows why it cannot be run', async () => {
        // The server keeps that judgement a while, so a read right after may still call the action open.
        for (const code of ['run.rule_blocked', 'run.unavailable']) {
            answers = [{ status: 409, body: { code, detail: 'Held.' } }]
            await show({ readAt: 1 })
            await press('Run Ship')
            const why = <p>Why it cannot be run.</p>

            await show({ readAt: 2 })
            expect(said(), code).toBe('Held.')
            // Neither a lock nor a wait for the release says what the refusal said.
            await show({ readAt: 3, blockedWhy: why, blockedCode: 'run.lock_conflict' })
            expect(said(), code).toBe('Held.')
            await show({ readAt: 4, blockedWhy: why })
            expect(said(), code).toBe('Held.')

            await show({ readAt: 5, blockedWhy: why, blockedCode: code })
            expect(alerts(), code).toEqual(['Nothing was run.'])
            await show({ readAt: 6 })
            expect(said(), code).toBe(passed)
        }
    })

    it('takes the action for gone where the page says so, not for any reason it cannot be run', async () => {
        answers = [{ status: 409, body: { code: 'run.unavailable', detail: 'Held.' } }]
        await show({ readAt: 1 })
        await press('Run Ship')
        const unavailable = 'The environment cannot be judged.'

        await show({ readAt: 2, unavailable })
        expect(alerts()).toEqual([unavailable, 'Held.'])
        // Nor has anything passed once it can be run again.
        await show({ readAt: 3 })

        expect(alerts()).toEqual(['Held.'])
    })

    it('takes the action being gone for why it is unavailable, and not for what a rule said', async () => {
        for (const [code, kept] of [
            ['run.unavailable', 'Nothing was run.'],
            ['run.rule_blocked', 'Held.']
        ]) {
            answers = [{ status: 409, body: { code, detail: 'Held.' } }]
            await show({ readAt: 1 })
            await press('Run Ship')

            const gone = { unavailable: 'That action is gone.', blockedCode: 'run.unavailable' }
            await show({ readAt: 2, ...gone })

            expect(alerts(), code).toEqual(['That action is gone.', kept])
            await show({ readAt: 2 })
        }
    })

    it('keeps any other refusal, whatever the page reads', async () => {
        answers = [{ status: 409, body: { code: 'run.busy', detail: 'Try again.' } }]
        await show({ readAt: 1 })
        await press('Run Ship')

        await show({ readAt: 2 })

        expect(said()).toBe('Try again.')
    })

    it('says what became of a press whose words were asked for again', async () => {
        answers = [wants('v1.2.0'), wants('v1.3.0')]
        await show({ asking: asking({ words: { expected: 'v1.2.0', headerValue: 'v1.2.0-ok' } }) })
        await type('input[name="confirm"]', 'v1.2.0')

        await press('Run Ship')
        expect(said()).toContain('Grant did not get the confirmation. Press Run Ship again.')

        await press('Run Ship')
        expect(said()).toContain('The words to type have changed.')
        expect(container.textContent).toContain('Type v1.3.0 to confirm')
    })

    it('says nothing when the words are asked for the first time: the field names them', async () => {
        answers = [wants('v1.2.0')]
        await show()

        await press('Run Ship')

        expect(said()).toBeUndefined()
        expect(container.textContent).toContain('Type v1.2.0 to confirm')
    })

    it('counts a reason’s characters as the server does', async () => {
        await show({ asking: asking({ reasonRequired: true }) })

        // Two units of UTF-16 each, and one character.
        await type('textarea[name="reason"]', '\u{1F600}'.repeat(9))
        expect(button('Run Ship')?.disabled).toBe(true)
        await type('textarea[name="reason"]', '\u{1F600}'.repeat(10))
        expect(button('Run Ship')?.disabled).toBe(false)
    })

    it('withdraws the passkey button when what was pressed has changed since', async () => {
        answers = [{ status: 403, body: { code: 'auth.step_up_required', detail: 'Confirm.' } }]
        await show()
        await press('Run Ship')

        for (const changed of [
            { request: { ...asking().request, rev: 'c-2' } },
            { warnings: warned('New.') },
            { words: { expected: 'v1.2.0', headerValue: 'h' } },
            { confirm: 'yes' },
            { reasonRequired: true },
            { viewerId: 'u-2' },
            { organizationId: 'o-2' }
        ]) {
            await show({ asking: asking(changed) })
            expect(button('Confirm with your passkey'), Object.keys(changed)[0]).toBeUndefined()
            await show()
            expect(button('Confirm with your passkey')).toBeDefined()
        }
    })
})

describe('a press whose answer was lost', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    const maybe = 'The run may have started: Grant could not confirm the press.'
    const check = 'Check what became of it'
    const lost = () => {
        const never = Promise.reject(new TypeError('Failed to fetch'))
        never.catch(() => {})

        return never
    }
    const refusal = (status: number, code: string) => ({ status, body: { code, detail: 'Held.' } })
    // happy-dom does not hand a fieldset's state on to what is in it.
    const held = () => container.querySelector('fieldset')?.disabled

    it('is not sent later where it was made offline', async () => {
        await show()
        offline = true
        await act(async () => window.dispatchEvent(new Event('offline')))

        await press('Run Ship')
        offline = false
        await act(async () => window.dispatchEvent(new Event('online')))
        await settle()

        expect(sent).toHaveLength(0)
        expect(said()).toBe(maybe)
    })

    it.each([
        ['nothing came back', lost],
        ['the write was not confirmed', () => refusal(503, 'run.write_unconfirmed')],
        ['an existing run could not be checked', () => refusal(503, 'run.replay_unavailable')],
        ['Grant failed', () => refusal(500, 'internal')],
        ['a proxy gave up on the server', () => ({ status: 504, body: {} })]
    ])('offers only to check what became of it where %s', async (_, answer) => {
        answers = [answer()]
        await show()

        await press('Run Ship')

        expect(alerts()).toEqual([maybe])
        expect(container.textContent).toContain('If it did not arrive, this sends it now.')
        expect(button('Run Ship')).toBeUndefined()
        expect(button(check)?.disabled).toBe(false)
        expect(held()).toBe(true)
    })

    it('checks by sending exactly that press, whatever the page shows by then', async () => {
        answers = [lost(), created]
        await show({ asking: asking({ confirm: 'yes' }) })
        await type('textarea[name="reason"]', 'the hotfix')
        await press('Run Ship')
        const request = { ...asking().request, rev: 'c-2', releaseRevision: 2 }
        // Someone else signed in meanwhile does not get it sent as theirs.
        const other = { organizationId: 'o-2', viewerId: 'u-2' }
        await show({ asking: asking({ request, key: 'another', reasonRequired: true, ...other }) })

        await press(check)

        expect(bodies[1]).toBe(bodies[0])
        expect(sent[1]).toEqual(sent[0])
        expect(container.textContent).toContain('Your press started run #7.')
        expect(container.textContent).not.toMatch(/queued/i)
        expect(alerts()).toEqual([])
    })

    it.each([
        'run.stale_revision',
        'run.invalid_config',
        'project.archived',
        'not_found',
        'run.not_in_run_list',
        'run.unavailable',
        'run.policy_unavailable',
        'run.rule_blocked',
        'run.freeze_active',
        'run.confirm_required',
        'auth.step_up_required',
        'auth.passkey_required',
        'auth.passkey_unavailable',
        'run.no_eligible_approver',
        'run.unusable_id',
        'run.lock_conflict',
        'run.rerun_not_allowed'
    ])('says that nothing was run where the check is answered %s, and is a form again', async (code) => {
        answers = [lost(), refusal(409, code)]
        await show()
        await press('Run Ship')

        await press(check)

        expect(alerts().join()).toMatch(/nothing was run/i)
        expect(alerts()).not.toContain(maybe)
        expect(button(check)).toBeUndefined()
        expect(button('Run Ship')?.disabled).toBe(false)
        expect(held()).toBe(false)
    })

    it('says once that nothing was run, and names the button as it is, in Thai', async () => {
        await chooseLocale('th')
        answers = [lost(), refusal(409, 'run.lock_conflict')]
        await show()
        await press('รัน Ship')

        await press('ตรวจว่าผลเป็นอย่างไร')

        expect(alerts().join()).toContain('กด รัน Ship อีกครั้ง')
        expect(
            alerts()
                .join()
                .match(/ไม่มีอะไรได้รัน/g)
        ).toHaveLength(1)
    })

    it('says only that it asked before where the key has a run for another request', async () => {
        answers = [lost(), refusal(422, 'idempotency.mismatch')]
        await show()
        await press('Run Ship')

        await press(check)

        expect(alerts()).toEqual(['Asked before.'])
        expect(button('Run Ship')).toBeDefined()
    })

    const connect = 'Grant could not be reached. Check your connection, then check again.'
    const notYet = 'Grant could not say yet. Check again in a moment.'
    const signIn = 'Sign in again in another tab, keep this page open, then check again.'
    const choose =
        'Choose the organization this press was made for on the Organizations page again, in another tab, keep this page open, then check again.'
    const asWho =
        'This press was made as alice@acme.test. Make sure that you are signed in as alice@acme.test in another tab, keep this page open, then check again.'

    it.each([
        [401, 'auth.unauthenticated', signIn],
        [409, 'auth.session_changed', asWho],
        [409, 'auth.organization_changed', choose],
        [429, 'rate_limited', 'Too many requests. Wait 30 seconds, then check again.'],
        [500, 'internal', notYet],
        [503, 'run.write_unconfirmed', notYet],
        [503, 'run.replay_unavailable', notYet],
        [503, 'run.snapshot_unavailable', notYet],
        [504, 'http.504', notYet],
        [403, 'auth.forbidden', 'Held.'],
        [403, 'run.access_changed', 'Held.'],
        [403, 'http.403', 'Held.'],
        [404, 'http.404', 'Held.'],
        [422, 'validation.failed', 'Held.']
    ])('stays unsure where the check is answered %i %s, and says what to do', async (status, code, words) => {
        const headers = status === 429 ? { 'retry-after': '30' } : undefined
        answers = [lost(), { ...refusal(status, code), headers }]
        await show({ asking: asking({ titled: true }) })
        await press('Run Ship')
        // Whoever the page shows by then, the words are of the press.
        const other = { viewerId: 'u-2', viewerEmail: 'bo@acme.test' }
        await show({ asking: asking({ titled: true, ...other }) })

        await press(check)

        expect(alerts()).toEqual([maybe, words])
        expect(button(check)?.disabled).toBe(false)
        expect(button('Run Ship')).toBeUndefined()
    })

    it('stays unsure where the check is lost too, and can be checked again', async () => {
        answers = [lost(), lost(), created]
        await show()
        await press('Run Ship')

        await press(check)
        expect(alerts()).toEqual([maybe, connect])
        await press(check)

        expect(bodies[2]).toBe(bodies[0])
        expect(sent[2]).toEqual(sent[0])
        expect(container.textContent).toContain('Your press started run #7.')
    })

    it('can be checked though the page says it cannot be run, and says that too', async () => {
        answers = [lost()]
        await show()
        await press('Run Ship')

        await show({ blockedWhy: <p>Another run holds the lock.</p> })
        expect(container.textContent).toContain('Another run holds the lock.')
        expect(button(check)?.disabled).toBe(false)
        await show({ unavailable: 'That action is gone.' })

        expect(alerts()).toEqual(['That action is gone.', maybe])
        expect(button(check)?.disabled).toBe(false)
    })

    it('tells the page when an answer is lost, and when one says what became of a press', async () => {
        answers = [lost(), refusal(429, 'rate_limited'), created]
        const onUnsure = vi.fn()
        await show({ onUnsure })
        await press('Run Ship')
        await press(check)
        expect(onUnsure.mock.calls.flat()).toEqual([true])

        await press(check)

        expect(onUnsure.mock.calls.flat()).toEqual([true, false])
    })

    it('tells the page of each press that is sent anew, and of no check', async () => {
        answers = [lost(), refusal(403, 'auth.step_up_required'), created]
        const onPress = vi.fn()
        await show({ onPress })
        await press('Run Ship')
        await press(check)
        expect(onPress).toHaveBeenCalledOnce()

        await press('Confirm with your passkey')

        expect(onPress).toHaveBeenCalledTimes(2)
    })

    it('gives a dangerous action a check that does not look like the main button either', async () => {
        answers = [lost()]
        await show({ asking: asking({ danger: true }) })

        await press('Run Ship')

        expect(button(check)?.classList.contains('btn--main')).toBe(false)
    })
})

describe('who a run is asked for by', () => {
    it('is the address alone where the person has no name, with nothing round it', async () => {
        await act(async () =>
            root.render(
                <AskedFor
                    headed
                    action="Ship"
                    environment={null}
                    release={{ tag: 'v1.2.0', version: '1.2.0' }}
                    project={{ name: 'Web' }}
                    requester={{ name: '', email: 'alice@acme.test' }}
                />
            )
        )

        expect(container.textContent).toBe('Requested byalice@acme.test')
    })
})
