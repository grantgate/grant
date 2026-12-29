// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The routes of a project (04 §13.2) against a scripted server.
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { draftAt, render, scriptedPages, sent, server, settle } from './project-pages.fixtures.tsx'
import { asPublished } from './published.fixtures.ts'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const chatId = '11111111-1111-4111-8111-111111111111'
const releases = {
    id: 'releases',
    name: 'Releases',
    kind: 'google_chat',
    connection: chatId,
    target: 'spaces/A'
}
const oncall = { id: 'oncall', name: 'On call', kind: 'google_chat', connection: chatId, target: 'spaces/B' }
const failures = {
    id: 'failures',
    name: 'Failures',
    when: 'event.type == "run.finished" && event.status == "failed"',
    channels: ['oncall', 'releases'],
    stop: true
}
const live = {
    id: 'live',
    when: 'event.environment != null && event.environment.id == "production"',
    channels: ['releases']
}

const withRoutes = (routing: unknown, rest: Record<string, unknown> = {}) => ({
    ...starter,
    channels: [releases, oncall],
    routing,
    ...rest
})
const open = async (document: unknown) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/channels')
}

const main = () => window.document.querySelector('main')?.textContent ?? ''
const rows = () => [...window.document.querySelectorAll('.routes__row')]
/** What each route says, without what the draft check says of it. */
const said = () =>
    rows().map((row) =>
        [...row.querySelectorAll('.routes__says > p:not(.fault)')].map((each) => each.textContent)
    )
const button = (name: string) =>
    [...window.document.querySelectorAll('button')].find(
        (each) => (each.getAttribute('aria-label') ?? each.textContent) === name
    )
const click = async (name: string) => {
    const target = button(name)
    if (!target) throw new Error(`No button "${name}" in: ${window.document.body.textContent}`)
    await act(async () => target.click())
    await settle()
}
const routing = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { routing: { id: string }[] } } | undefined)?.document
        .routing

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('the routes of a project', () => {
    it('says each as a sentence, in the order they are read', async () => {
        await open(
            asPublished(withRoutes([failures, live, { id: 'all', when: 'true', channels: ['oncall'] }]))
        )

        expect(said()).toEqual([
            [
                'Failures',
                'When a run finished and the status is Failed',
                'Send to On call and Releases',
                'Stops here: no route after it is read'
            ],
            ['live', 'When the environment is Production', 'Send to Releases'],
            ['all', 'Every event', 'Send to On call']
        ])
        expect(main()).toContain('Who hears it')
        expect(main()).toContain('Anything else goes to')
    })

    it('shows what rows cannot say as it is written, and a channel that is not there', async () => {
        await open(
            withRoutes([
                { id: 'a', when: 'event.actor.name == "a"', channels: ['gone'] },
                { id: 'b', when: '', channels: [] },
                { id: 'c', when: { toString: 1 }, channels: 'releases', name: { toString: 1 } }
            ])
        )

        expect(said()).toEqual([
            ['a', 'When event.actor.name == "a"', 'Send to gone, which is not a channel'],
            ['b', 'No condition yet', 'Sends to no channel'],
            ['c', 'Its condition is not written as text', 'Sends to no channel']
        ])
        expect(rows()[0]?.querySelector('code')?.textContent).toBe('event.actor.name == "a"')
    })

    it.each([
        ['event.type != "run.finished"', 'When the event is not “a run finished”'],
        [
            'event.type in ["release.ready", "release.failed"]',
            'When (a release is ready or a release failed)'
        ],
        [
            '!(event.type in ["run.started", "run.finished"])',
            'When the event is not one of (“a run started” or “a run finished”)'
        ]
    ])('says which events %s takes', async (when, words) => {
        await open(withRoutes([{ id: 'a', when, channels: [] }]))

        expect(said()[0]?.[1]).toBe(words)
    })

    it('calls a route with no name and no id by its place, wherever it names it', async () => {
        await open(withRoutes([live, { when: 'true', channels: ['oncall'] }]))

        expect(said()[1]?.[0]).toBe('Route 2')
        expect(main()).toContain('Route Route 2')
    })

    it('moves one past another and keeps the keyboard with it', async () => {
        await open(withRoutes([failures, live]))
        await click('Move Failures down')

        expect(routing()?.map((each) => each.id)).toEqual(['live', 'failures'])
        // At the end the button pressed is off: the other one has the keyboard.
        expect(window.document.activeElement).toBe(button('Move Failures up'))
        expect(main()).toContain('Moved Failures to position 2.')
    })

    it('asks before removing one, and puts the keyboard on the next', async () => {
        await open(withRoutes([failures, live]))
        await click('Remove Failures')
        expect(window.document.querySelector('dialog')?.textContent).toContain('Remove Failures?')
        expect(sent('PUT', '/draft')).toHaveLength(0)
        await click('Remove')

        expect(routing()?.map((each) => each.id)).toEqual(['live'])
        expect(window.document.activeElement).toBe(button('Remove live'))
    })

    it('says there is none, and keeps the default in reach', async () => {
        await open(withRoutes([]))

        expect(main()).toContain('No route yet.')
        expect(main()).toContain('Anything else goes to')
    })

    it('says so where the routes are not a list', async () => {
        await open(withRoutes('all of them'))

        expect(main()).toContain('written as something other than a list of routes')
        expect(rows()).toHaveLength(0)
    })

    it('can be read and not changed by someone who may only look', async () => {
        server.permissions = []
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: asPublished(withRoutes([failures]))
        }
        await render('/projects/web/configure/channels')

        expect(said()[0]?.[0]).toBe('Failures')
        expect(button('Move Failures down')).toBeUndefined()
        expect(button('Remove Failures')).toBeUndefined()
    })

    it('is in Thai', async () => {
        await chooseLocale('th', false)
        await open(withRoutes([live]))

        expect(said()[0]?.[1]).toBe('เมื่อ Environment เป็น Production')
    })
})
