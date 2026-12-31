// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// "Try it" on the Channels and routing page (04 §13.2), against a scripted server.
import { TRIED_EVENTS } from '@grantgate/core'
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConnectorKindView } from '../api.ts'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { EVENT_STATUSES } from '../route-words.ts'
import {
    connectionAt,
    draftAt,
    json,
    render,
    scriptedPages,
    sent,
    server,
    settle
} from './project-pages.fixtures.tsx'
import { asPublished } from './published.fixtures.ts'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const chatId = '11111111-1111-4111-8111-111111111111'
const channel = (id: string, name: string) => ({
    id,
    name,
    kind: 'google_chat',
    connection: chatId,
    target: 'spaces/A'
})
const project = starter as { project: Record<string, unknown>; environments: { id: string }[] }
const document_ = {
    ...starter,
    project: { ...project.project, defaultChannel: 'releases' },
    channels: [channel('releases', 'Releases'), channel('oncall', 'On call')],
    routing: [
        { id: 'failures', name: 'Failures', when: 'true', channels: ['oncall'] },
        { id: 'mine', when: 'event.actor.name == "a"', channels: ['releases'] }
    ]
}
const chat = connectionAt({
    id: chatId,
    kind: 'google_chat',
    kindName: 'Google Chat',
    name: 'Acme Chat',
    status: 'ok'
})
const chatKind: ConnectorKindView = {
    kind: 'google_chat',
    name: 'Google Chat',
    version: '0.0.0',
    capabilities: ['notifier'],
    executorKinds: [],
    executors: [],
    connection: null
}
const ship = (id: string, label: string, environments: string[]) => ({
    id,
    label,
    availability: { releaseTypes: ['release'], environments },
    executor: { kind: 'manual.checklist' }
})
const open = async (document: unknown = document_, connections = [chat]) => {
    server.connectorKinds = [chatKind]
    server.connections = connections
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/channels')
}

const main = () => window.document.querySelector('main') as HTMLElement
const section = () => main().querySelector('[aria-labelledby="trial-heading"]') as HTMLElement
const answer = () => section().querySelector('[role="status"]')?.textContent ?? ''
const picks = () => [...section().querySelectorAll('.trial__pick .label')].map((each) => each.textContent)
const pick = (label: string) => {
    const found = [...section().querySelectorAll('.trial__pick')].find(
        (each) => each.querySelector('.label')?.textContent === label
    )
    const select = found?.querySelector('select')
    if (!select) throw new Error(`No "${label}" in: ${section().textContent}`)
    return select
}
const choose = async (label: string, value: string) => {
    const select = pick(label)
    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}
const go = async () => {
    await act(async () => section().querySelector<HTMLButtonElement>('button[type="submit"]')?.click())
    await settle()
}
const asked = () => sent('POST', '/routes/test').map((request) => request.body as Record<string, unknown>)

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('trying where an event would go', () => {
    it('asks of every event the server reads routes for, with its statuses', () => {
        expect(EVENT_STATUSES).toEqual(TRIED_EVENTS)
    })

    it('sends the draft as it is with what is picked, and only what the event has', async () => {
        await open()
        const first = project.environments[0]?.id

        expect(picks()).toEqual(['Event', 'How it ended', 'Release type', 'Environment', 'Action'])
        await go()
        expect(asked()[0]).toMatchObject({
            event: 'run.finished',
            status: 'failed',
            environment: first,
            document: { routing: [{ id: 'failures' }, { id: 'mine' }] }
        })
        expect(Object.keys(asked()[0] as object)).not.toContain('action')

        await choose('Event', 'release.ready')
        expect(picks()).toEqual(['Event', 'Release type'])
        await go()
        expect(Object.keys(asked()[1] as object).sort()).toEqual(['document', 'event', 'releaseType'])

        // What was picked is still there on the way back.
        await choose('Event', 'run.finished')
        await choose('How it ended', 'timed_out')
        await choose('Environment', '')
        await choose('Event', 'run.started')
        await choose('Event', 'run.finished')
        expect(pick('How it ended').value).toBe('timed_out')
        expect(pick('Environment').value).toBe('')
        await go()
        expect(Object.keys(asked()[2] as object)).not.toContain('environment')
        // Trying changes nothing.
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('says who gets the card and why, and what each route says', async () => {
        server.routeTest = () =>
            json(200, {
                routes: [
                    { id: 'failures', result: 'matched' },
                    { id: 'mine', result: 'depends' }
                ],
                channels: [
                    { id: 'oncall', sure: true, routes: ['failures'], default: false, actions: [] },
                    { id: 'releases', sure: false, routes: ['mine'], default: false, actions: ['go', 'undo'] }
                ]
            })
        await open({ ...document_, actions: [ship('go', 'Deploy', []), ship('undo', 'Roll back', [])] })
        await go()

        expect(answer()).toContain('1 channel gets it · 1 channel may get it')
        expect(answer()).toContain('On call by the route Failures')
        expect(answer()).toContain(
            'by the route mine and if the action that runs is one of Deploy and Roll back'
        )
        expect(answer()).toContain('Failures: takes it')
        expect(answer()).toContain('mine: depends on what is not picked')
        expect(answer()).toContain('The real event has them.')
        expect(answer()).not.toContain('No card reaches it')
    })

    it('says that the action picked sends there, and offers those that run for what is picked', async () => {
        server.routeTest = () =>
            json(200, {
                routes: [],
                channels: [{ id: 'oncall', sure: true, routes: [], default: false, actions: ['here'] }]
            })
        const first = project.environments[0]?.id as string
        await open({ ...document_, actions: [ship('here', 'Deploy', [first]), ship('none', 'Note', [])] })
        const offered = () => [...pick('Action').options].map((each) => each.textContent)

        expect(offered()).toEqual(['Not said', 'Deploy'])
        await choose('Environment', '')
        expect(offered()).toEqual(['Not said', 'Note'])
        await choose('Environment', first)
        await choose('Action', 'here')
        await go()
        expect(answer()).toContain('because the action Deploy sends to it')
    })

    it.each([
        ['has no connection that is there', []],
        ['posts through a connection the project may not use', [{ ...chat, projectMayUse: false }]]
    ])('does not count a channel that %s', async (_, connections) => {
        server.routeTest = () =>
            json(200, {
                routes: [],
                channels: [{ id: 'oncall', sure: true, routes: [], default: true, actions: [] }]
            })
        await open(document_, connections)
        await go()

        expect(answer()).toContain('No channel gets it.')
        expect(answer()).toContain('On call as the default channelNo card reaches it')
    })

    it('says so when no channel gets it, and why a route could not be judged', async () => {
        server.routeTest = () =>
            json(200, { routes: [{ id: 'failures', result: 'failed', message: 'Too much.' }], channels: [] })
        await open()
        await go()

        expect(answer()).toContain('No channel gets it.')
        expect(answer()).toContain('Failures: cannot be judged, so it sends nothingToo much.')
    })

    it('says why a route could not be judged in Thai', async () => {
        const words = { id: 'EXP-200.int' }
        const message = 'int() needs a whole number, such as "42"'
        server.routeTest = () =>
            json(200, { routes: [{ id: 'failures', result: 'failed', message, words }], channels: [] })
        await chooseLocale('th', false)
        await open()
        await go()

        expect(section().textContent).toContain('int() ต้องรับจำนวนเต็ม เช่น "42"')
        expect(section().textContent).not.toContain(message)
    })

    it('says that it ran out, and claims nothing of who gets it', async () => {
        server.routeTest = () =>
            json(200, { routes: [{ id: 'failures', result: 'not_tried' }], channels: [] })
        await open()
        await go()

        expect(answer()).toContain('which channels get it is not fully known. Shorten the conditions.')
        expect([...section().querySelectorAll('p')].filter((each) => !each.textContent)).toEqual([])
        expect(answer()).toContain('Failures: was not tried')
        expect(answer()).not.toContain('No channel gets it.')
    })

    it('takes an answer away once something is picked otherwise', async () => {
        await open()
        await go()
        expect(answer()).toContain('No channel gets it.')
        await choose('How it ended', 'succeeded')

        expect(answer()).toBe('')
        expect(section().textContent).toContain('Something changed since.')
    })

    it('lists what is wrong with a draft that cannot be tried, with where it is', async () => {
        const wrong = (pointer: unknown[], message: string, severity = 'error') => ({
            code: 'CFG-001',
            severity,
            pointer,
            message
        })
        server.routeTest = () =>
            json(422, {
                code: 'config.invalid',
                title: 'No',
                detail: 'Fix these errors first.',
                errors: [
                    wrong(['routing', 1, 'when'], 'Required'),
                    wrong(['channels', 0, 'target'], 'Too short'),
                    wrong(['project', 'name'], 'Missing'),
                    wrong(['routing', 9], 'Gone'),
                    wrong(['routing'], 'Only a warning', 'warning')
                ]
            })
        await open()
        await go()
        const said = section().textContent

        expect(said).toContain('The draft has errors, so nothing was tried.')
        expect(said).toContain('Route mine, when: Required')
        expect(said).toContain('Channel Releases, target: Too short')
        expect(said).toContain('project.name: Missing')
        expect(said).toContain('routing.9: Gone')
        expect(said).not.toContain('Only a warning')
        expect(answer()).toBe('')
    })

    it('says what is wrong with such a draft in Thai', async () => {
        const first = { code: 'CFG-102', severity: 'error', message: 'Missing required field' }
        const errors = [{ ...first, pointer: ['project', 'name'], words: { id: 'CFG-102.required' } }]
        server.routeTest = () => json(422, { code: 'config.invalid', title: 'No', detail: 'No.', errors })
        await chooseLocale('th', false)
        await open()
        await go()

        expect(section().textContent).toContain('project.name: ยังไม่ได้ใส่ค่าที่ต้องมี')
        expect(section().textContent).not.toContain(first.message)
    })

    it('shows any other refusal as it is', async () => {
        server.routeTest = () => json(429, { code: 'rate_limited', title: 'No', detail: 'One at a time.' })
        await open()
        await go()

        expect(section().textContent).toContain('One at a time.')
    })

    it('asks for a release type where there is none', async () => {
        await open({ ...document_, releaseTypes: [] })

        expect(section().textContent).toContain('Add a release type first')
    })

    it('copes with odd items', async () => {
        await open({
            ...document_,
            environments: [{ id: { toString: 1 } }, { id: 'staging', name: { toString: 1 } }],
            actions: [{ id: 'go', label: { toString: 1 } }],
            routing: [{ when: 'true' }]
        })
        await go()

        expect(pick('Environment').value).toBe('staging')
        // An action that says nowhere it runs is not offered.
        expect([...pick('Action').options].map((each) => each.value)).toEqual([''])
    })

    it('is not there for someone who may only look', async () => {
        server.permissions = []
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: asPublished(document_)
        }
        await render('/projects/web/configure/channels')

        expect(main().textContent).toContain('Failures')
        expect(main().textContent).not.toContain('Try it')
    })

    it('is in Thai', async () => {
        await chooseLocale('th', false)
        await open()
        await go()

        expect(section().textContent).toContain('ลองดู')
        // First, so that it is not read as part of what the routes say.
        expect(section().textContent).toContain('การลองนี้ไม่โพสต์อะไร เลือกเหตุการณ์')
        expect(answer()).toContain('ไม่มี Channel ไหนได้รับ')
    })
})
