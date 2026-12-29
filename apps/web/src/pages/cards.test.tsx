// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Cards page: which card Grant uses for each message, against a scripted server.
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { movedClock } from './conditions.fixtures.tsx'
import { asStored, draftAt, render, scriptedPages, server, settle } from './project-pages.fixtures.tsx'

scriptedPages()
movedClock()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const [plain] = starter.releaseTypes
const mobile = {
    id: 'mobile',
    name: 'Mobile',
    detection: { sources: [{ kind: 'api' }] },
    matching: { tagPattern: { value: 'mobile-v*' } }
}
const chat = {
    id: 'team',
    name: 'Team',
    kind: 'google_chat',
    connection: '0c3a1f10-0000-4000-8000-000000000001',
    target: 'spaces/A'
}
const slack = {
    id: 'other',
    name: 'Other',
    kind: 'slack',
    connection: '0c3a1f10-0000-4000-8000-000000000002',
    target: '#other'
}
const card = (event: string, scope: object = {}) => ({
    event,
    ...scope,
    blocks: [{ type: 'header', title: 'Ours' }]
})
const project = {
    ...starter,
    releaseTypes: [plain, mobile],
    channels: [chat, slack],
    cards: [
        card('release.ready', { releaseTypes: ['mobile'] }),
        card('release.ready', { channel: 'other' }),
        card('run.started', { channel: 'team', releaseTypes: ['mobile', 'release'] })
    ]
}

const open = async (document: unknown = project, search = '') => {
    server.draft = draftAt(1, document)
    await render(`/projects/web/configure/cards${search}`)
}

const main = () => window.document.querySelector('main') as HTMLElement
const page = () => main().textContent ?? ''
const event = (name: string) => main().querySelector(`[data-event="${name}"]`) as HTMLElement
const said = (name: string) => event(name).querySelector('.actrow__says')?.textContent
const entries = (name: string) =>
    [...event(name).querySelectorAll('.cardentries li')].map((each) => each.textContent)
const picker = (label: string) =>
    [...main().querySelectorAll('label.pick')]
        .find((each) => each.querySelector('span')?.textContent === label)
        ?.querySelector('select') as HTMLSelectElement
const chosen = (label: string) => picker(label).selectedOptions[0]?.textContent
/** Chooses by the words of an option. */
const choose = async (label: string, words: string) => {
    const select = picker(label)
    const option = [...select.options].find((each) => each.textContent === words)
    if (!option) throw new Error(`No option "${words}" of "${label}"`)
    await act(async () => {
        select.value = option.value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}

describe('the Cards page', () => {
    it('lists the five messages Grant posts, each with its own card, and says there is no channel', async () => {
        await open(starter)

        expect([...main().querySelectorAll('h2')].map((each) => each.textContent)).toEqual([
            'A release is ready',
            'A build fails',
            'A run waits for approval',
            'A run starts',
            'A run ends'
        ])
        expect(said('release.ready')).toBe('Grant’s own card')
        expect(page()).toContain('This project has no channel, so Grant posts no card yet.')
        expect(main().querySelector('select')).toBeNull()
    })

    it('says which card is used in the channel and for the release type chosen', async () => {
        await open()

        expect(said('release.ready')).toBe('Grant’s own card')
        expect(entries('release.ready')).toEqual([
            'Written for Mobile on every channel',
            'Written for the channel Other'
        ])

        await choose('Release type', 'Mobile')

        expect(said('release.ready')).toBe('A card of this project')
        expect(entries('release.ready')).toEqual([
            'Written for Mobile on every channelUsed here',
            'Written for the channel Other'
        ])
        expect(said('run.started')).toBe('A card of this project')
        expect(entries('run.started')).toEqual([
            'Written for Mobile and Release on the channel TeamUsed here'
        ])

        await choose('Channel', 'Other')

        expect(chosen('Release type')).toBe('Mobile')
        // The release type counts for more than the channel.
        expect(entries('release.ready')[0]).toContain('Used here')
        expect(said('run.started')).toBe('Grant’s own card')
    })

    it('leaves the scroll where it is as a choice changes the address', async () => {
        await open()
        const scrolled = vi.spyOn(window, 'scrollTo')

        await choose('Release type', 'Mobile')
        await choose('Channel', 'Other')

        expect(scrolled).not.toHaveBeenCalled()
    })

    it('chooses among channels of one id, and offers no release type without one', async () => {
        const second = { ...slack, id: 'team' }
        const unnamed = { name: 'No id', matching: {} }
        await open({ ...project, channels: [chat, second], releaseTypes: [plain, mobile, unnamed] })

        await choose('Channel', 'Other')

        expect(chosen('Channel')).toBe('Other')
        expect(page()).toContain('Grant posts no card to Other')
        expect([...picker('Release type').options].map((each) => each.textContent)).toEqual([
            'Release',
            'Mobile'
        ])
    })

    it('opens at the channel and release type of its address', async () => {
        await open(project, '?channel=other&type=release')

        expect(chosen('Channel')).toBe('Other')
        expect(said('release.ready')).toBe('A card of this project')
        expect(entries('release.ready')[1]).toContain('Used here')
    })

    it('says that nothing is posted to a channel Grant cannot post to', async () => {
        await open()
        expect(page()).not.toContain('posts no card')

        await choose('Channel', 'Other')

        expect(page()).toContain(
            'Grant posts no card to Other: it posts to Google Chat only, through a connection.'
        )
    })

    it('says so where no channel of the project can be posted to', async () => {
        await open({ ...starter, channels: [slack] })

        expect(page()).toContain('This project has no such channel, so it posts no card yet.')
    })

    it('keeps a card Grant does not post, and says so', async () => {
        await open({ ...starter, cards: [card('environment.frozen'), card('release.gone'), {}] })

        expect(page()).toContain('Cards Grant does not post')
        expect(page()).toContain('An environment freezes: Grant posts nothing for this yet')
        expect(page()).toContain('release.gone')
        expect(page()).toContain('No event written')
        expect(said('release.ready')).toBe('Grant’s own card')
    })

    it('says under a card what publishing says of it', async () => {
        await open({ ...starter, cards: [{ event: 'release.ready', channel: 'gone', blocks: [] }] })

        expect(entries('release.ready')[0]).toContain('Written for the channel gone')
        expect(entries('release.ready')[0]).toContain('gone')
        expect(event('release.ready').querySelector('.cardentries .fault')).not.toBeNull()
    })

    it('does not call cards written as something else no cards', async () => {
        await open({ ...starter, cards: { event: 'release.ready' } })

        expect(page()).toContain('The cards in this draft are written in a way this page cannot show.')
        expect(main().querySelector('[data-event]')).toBeNull()
    })

    it('stands a document of any shape', async () => {
        const odd = { toString: 1 }
        await open({
            ...starter,
            channels: [{ id: odd, name: odd, kind: odd }, { name: 'B' }],
            releaseTypes: [{ id: odd, name: odd }, {}],
            cards: [
                { event: 'release.ready', channel: odd, releaseTypes: odd },
                { event: 'release.ready', channel: 'x', releaseTypes: ['y'] },
                { event: odd }
            ]
        })

        expect(entries('release.ready')[0]).toContain('cannot be read here')
        expect(entries('release.ready')[1]).toContain('Written for y on the channel x')
        expect(said('release.ready')).toBe('Grant’s own card')
    })

    it('says nothing of channels written as something else', async () => {
        await open({ ...starter, channels: 'team' })

        expect(page()).not.toContain('no channel')
        expect(said('release.ready')).toBe('Grant’s own card')
    })

    it('opens for someone who may only look, who can choose too', async () => {
        server.permissions = []
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: asStored(project)
        }

        await render('/projects/web/configure/cards')

        expect(picker('Release type').matches(':disabled')).toBe(false)
        await choose('Release type', 'Mobile')
        expect(said('release.ready')).toBe('A card of this project')
    })

    it('speaks Thai', async () => {
        await chooseLocale('th', false)
        await open(project, '?type=mobile')

        expect(main().querySelector('h1')?.textContent).toBe('การ์ด')
        expect(said('release.ready')).toBe('การ์ดของโปรเจกต์นี้')
        expect(entries('release.ready')[0]).toBe('เขียนไว้สำหรับ Mobile ในทุก Channelใช้ที่นี่')

        await chooseLocale('en', false)
    })
})
