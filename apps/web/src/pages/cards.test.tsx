// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Cards page: which card Grant uses for each message, against a scripted server.
import { STATUS_ICONS } from '@grantgate/card-model'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { STATUS_EMOJI } from './card-slack.tsx'
import { movedClock } from './conditions.fixtures.tsx'
import {
    asStored,
    draftAt,
    releaseAt,
    render,
    scriptedPages,
    server,
    settle
} from './project-pages.fixtures.tsx'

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

        expect([...main().querySelectorAll('.actrow h2')].map((each) => each.textContent)).toEqual([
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

const shown = () => main().querySelector('section[aria-labelledby="card-shown"]') as HTMLElement
const drawn = () => shown().querySelector('.chat') as HTMLElement
const texts = (selector: string) => [...drawn().querySelectorAll(selector)].map((each) => each.textContent)
const press = async (label: string, within: ParentNode = main()) => {
    const button = [...within.querySelectorAll('button')].find((each) => each.textContent === label)
    if (!button) throw new Error(`No button "${label}" in: ${window.document.body.textContent}`)
    await act(async () => button.click())
    await settle()
}
const manual = (id: string, label: string) => ({
    id,
    label,
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'manual.checklist' }
})

describe('the card shown', () => {
    it('is the one of a ready release, drawn from the message, with its changes folded', async () => {
        await open({ ...starter, actions: [manual('deploy', 'Deploy'), manual('smoke', 'Smoke test')] })

        expect(shown().querySelector('h2')?.textContent).toBe('The card: A release is ready')
        expect(texts('.chat__title')).toEqual(['Release ready'])
        expect(drawn().textContent).toContain('Web · v1.4.2')
        expect(texts('.chat__btn')).toEqual([
            'Deploy',
            'Smoke test',
            'Release notes',
            'Build log',
            'Open in Grant'
        ])
        expect(drawn().textContent).not.toContain('Cache the product list')

        await press('Show more', drawn())

        expect(drawn().textContent).toContain('1a2b3c4d5 Fix sign-in on small screens')
        expect(drawn().textContent).toContain('Cache the product list')

        await press('Show less', drawn())

        expect(drawn().textContent).not.toContain('Cache the product list')
        expect(drawn().querySelector('a')).toBeNull()
        expect(drawn().querySelector('img')).toBeNull()
    })

    it('is that of the message chosen, which the address keeps', async () => {
        await open()
        expect(event('release.ready').querySelector('button')?.getAttribute('aria-pressed')).toBe('true')

        await press('A build fails')

        expect(shown().querySelector('h2')?.textContent).toBe('The card: A build fails')
        expect(event('release.failed').querySelector('button')?.getAttribute('aria-pressed')).toBe('true')
        expect(event('release.ready').querySelector('button')?.getAttribute('aria-pressed')).toBe('false')
        expect(drawn().textContent).toContain('Failed')

        // Another release type leaves the message as it is.
        await choose('Release type', 'Mobile')

        expect(shown().querySelector('h2')?.textContent).toBe('The card: A build fails')
    })

    it('opens at the message of its address', async () => {
        const environments = [{ id: 'production', name: 'Production', protected: true }]
        const actions = [manual('deploy', 'Deploy')]
        await open({ ...project, environments, actions }, '?event=run.awaiting_approval')

        expect(shown().querySelector('h2')?.textContent).toBe('The card: A run waits for approval')
        expect(drawn().textContent).toContain('0 of 1')
        expect(shown().textContent).toContain('The release and the run on it are made up')
    })

    /** Presses a message of the list on a page with the card below it, or beside it. */
    const pressed = async (name: string, beside: boolean) => {
        vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: beside } as MediaQueryList)
        const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
        const button = event(name).querySelector('button') as HTMLButtonElement
        button.focus()
        await act(async () => button.click())
        await settle()

        return { button, scrolled }
    }
    const heading = () => window.document.getElementById('card-shown') as HTMLElement
    const told = () => main().querySelector('.cardstudio > [role="status"]')?.textContent

    it('brings a card that is below the list into view, and the keyboard to its heading', async () => {
        await open(starter)

        const { scrolled } = await pressed('release.failed', false)

        expect(scrolled).toHaveBeenCalledWith({ block: 'start' })
        expect(window.document.activeElement).toBe(heading())
        expect(heading().textContent).toContain('A build fails')
        expect(told()).toBe('')
    })

    it('has the heading say the card pressed when it takes the keyboard, not the one before', async () => {
        await open(starter)
        const heard: Array<string | null> = []
        heading().addEventListener('focus', () => heard.push(heading().textContent))

        await pressed('release.failed', false)

        expect(heard).toEqual(['The card: A build fails'])
    })

    it('stops saying which card is shown once the address changes by something else', async () => {
        server.draft = draftAt(1, starter)
        const router = await render('/projects/web/configure/cards')
        await pressed('release.failed', true)
        expect(told()).toContain('A build fails')

        // As the menu's link to the page does, which names no message.
        await act(() => router.navigate({ to: '.', search: {} }))
        await settle()

        expect(heading().textContent).toBe('The card: A release is ready')
        expect(told()).toBe('')
    })

    it('moves nothing where the card is beside the list, and says which card is shown', async () => {
        await open(starter)

        const { button, scrolled } = await pressed('release.failed', true)

        expect(scrolled).not.toHaveBeenCalled()
        expect(window.document.activeElement).toBe(button)
        expect(told()).toBe(heading().textContent)
        expect(told()).toContain('A build fails')
    })

    it('says that what the rules recommend is not on the card, of a webhook channel too', async () => {
        await open({ ...starter, channels: [{ ...chat, mode: 'webhook' }] })

        expect(shown().textContent).toContain('What the rules recommend is not shown here.')
        expect(shown().textContent).toContain('no buttons that run anything')
    })

    it('says where no action can run that no card of a run is posted', async () => {
        await open(starter, '?event=run.started')

        expect(shown().textContent).toContain('No action can run for this release type')
        expect(shown().textContent).not.toContain('made up to fit')
    })

    it('says where nothing asks for an approval that no card asking is posted', async () => {
        const actions = [manual('deploy', 'Deploy')]
        const open_ = { ...starter, environments: [{ id: 'production', name: 'Production' }], actions }
        await open(open_, '?event=run.awaiting_approval')

        expect(shown().textContent).toContain('asks for an approval yet')
        expect(shown().textContent).toContain('0 of 1')
    })

    it('names office hours where they alone make a run ask', async () => {
        const businessHours = { days: { mon: [['09:00', '18:00']] }, outside: 'require_approval' }
        const environments = [{ id: 'production', name: 'Production', policies: { businessHours } }]
        const actions = [manual('deploy', 'Deploy')]
        await open({ ...starter, environments, actions }, '?event=run.awaiting_approval')

        expect(shown().textContent).toContain('outside its office hours')
        expect(shown().textContent).not.toContain('asks for an approval yet')
    })

    it('says neither where an action runs and waits for an approval', async () => {
        const actions = [manual('deploy', 'Deploy')]
        const guarded = {
            ...starter,
            environments: [{ id: 'production', name: 'Production', protected: true }],
            actions
        }
        await open(guarded, '?event=run.awaiting_approval')

        expect(shown().textContent).not.toContain('asks for an approval yet')
        expect(shown().textContent).not.toContain('No action can run')
    })

    it('is the project’s own where that is in force, with what it was cut by said', async () => {
        const blocks = [
            { type: 'header', title: 'Ours: {{ release.tag }}' },
            { type: 'text', text: 'word '.repeat(500) },
            { type: 'text', text: '**Read** [the notes](https://example.com/notes) <b>not bold</b>' }
        ]
        await open({ ...starter, cards: [{ event: 'release.ready', blocks }] })

        expect(texts('.chat__title')).toEqual(['Ours: v1.4.2'])
        expect(shown().textContent).toContain('Text was shortened to fit the card')
        expect(texts('b')).toEqual(['Read'])
        expect(drawn().querySelector('.chat__link')?.getAttribute('title')).toBe('https://example.com/notes')
        expect(drawn().textContent).toContain('<b>not bold</b>')
    })

    it('is in the language of the channel chosen, without buttons for a webhook', async () => {
        const hook = { ...chat, id: 'hook', name: 'Hook', mode: 'webhook', locale: 'th' }
        await open({ ...starter, channels: [chat, hook], actions: [manual('deploy', 'Deploy')] })
        expect(shown().textContent).toContain('In English.')
        expect(texts('.chat__btn')).toContain('Deploy')

        await choose('Channel', 'Hook')

        expect(shown().textContent).toContain('In Thai.')
        expect(texts('.chat__btn')).not.toContain('Deploy')
        expect(shown().textContent).toContain('A webhook channel cannot take a press back')
    })

    it('draws nothing of a card written as no card is, and says so', async () => {
        await open({
            ...starter,
            cards: [{ event: 'release.ready', blocks: [{ type: 'header', title: 7 }] }]
        })

        expect(shown().textContent).toContain('This card cannot be drawn')
        expect(drawn()).toBeNull()
    })
})

describe('the card as Slack draws it', () => {
    const on = async (label: string) => {
        const radio = [...shown().querySelectorAll('.seg label')]
            .find((each) => each.textContent === label)
            ?.querySelector('input') as HTMLInputElement
        await act(async () => radio.click())
        await settle()
    }

    it('draws the emoji of a status, and leaves a name of anything else as text', async () => {
        const blocks = [{ type: 'status' }, { type: 'text', text: ':x: *bold* and :tada:' }]
        const failed = { ...starter, channels: [slack], cards: [{ event: 'release.failed', blocks }] }
        await open(failed, '?event=release.failed&on=slack')

        expect(drawn().textContent).toContain('\u274C Failed')
        expect(drawn().textContent).not.toContain(':x: Failed')
        expect(drawn().textContent).toContain(':tada:')
    })

    it('has a character for every name the renderer writes before a status', () => {
        for (const { emoji } of Object.values(STATUS_ICONS)) expect(STATUS_EMOJI).toHaveProperty([emoji])
    })

    it('is drawn from Slack’s message, with what Slack cannot do said', async () => {
        await open({ ...starter, actions: [manual('deploy', 'Deploy')] })
        expect(drawn().textContent).not.toContain('See all in Grant')

        await on('Slack')

        expect(shown().textContent).toContain('Grant cannot post to Slack yet.')
        expect(texts('.chat__title')).toEqual(['Release ready'])
        expect(texts('.chat__btn')).toContain('Deploy')
        // Fields are bold labels over their values, and a commit is code.
        expect(texts('.chat__fields b')).toContain('Commit')
        expect(texts('code')).toContain('8f14e45fc')
        expect(shown().textContent).toContain('Slack cannot collapse sections; showing a preview instead')
        expect(drawn().textContent).toContain('1a2b3c4d5 Fix sign-in on small screens')
        expect(drawn().textContent).toContain('See all in Grant')
        expect(drawn().textContent).not.toContain('Cache the product list')

        await on('Google Chat')

        expect(drawn().textContent).not.toContain('See all in Grant')
    })

    it('is shown first for a Slack channel, and where its address says', async () => {
        await open({ ...starter, channels: [slack] })
        expect(shown().textContent).toContain('Grant cannot post to Slack yet.')

        await on('Google Chat')

        expect(shown().textContent).not.toContain('Grant cannot post to Slack yet.')
    })

    it('reads what a value holds as itself', async () => {
        const blocks = [
            { type: 'header', title: 'Ours' },
            {
                type: 'text',
                text: '**Bold** _lean_ [notes](https://example.com/a_b) {{ project.vars.RAW }}'
            }
        ]
        const raw = '*stars* _lines_ `ticks` <!channel> & <https://evil.test|here>'
        await open(
            {
                ...starter,
                variables: [{ key: 'RAW', value: raw }],
                cards: [{ event: 'release.ready', blocks }]
            },
            '?on=slack'
        )

        expect(texts('b')).toEqual(['Bold'])
        expect(texts('i')).toEqual(['lean'])
        expect(texts('code')).toEqual([])
        expect(texts('.chat__link')).toEqual(['notes'])
        expect(drawn().textContent).toContain(raw)
    })
})

describe('a release of the project on the card', () => {
    const released = () => {
        server.releases = [
            releaseAt('v2.0.0', {
                type: 'release',
                commitSha: 'abcdef0123456789',
                ref: 'refs/heads/main',
                authors: [{ name: 'Priya', login: null, commits: 1 }],
                changesCount: 1
            }),
            releaseAt('v1.9.0', { type: 'release', status: 'failed' }),
            releaseAt('v1.8.0', { type: 'release', status: 'superseded' }),
            releaseAt('mobile-v3', { type: 'mobile' })
        ]
        server.releaseChanges['rel-v2.0.0'] = [
            {
                sha: 'abcdef0123456789',
                message: 'Real change',
                author: { name: 'Priya', login: null },
                pr: 9,
                prUrl: null,
                issues: [],
                committedAt: null
            }
        ]
    }
    const offered = () => [...(picker('Release on the card')?.options ?? [])].map((each) => each.textContent)

    it('is drawn from what the server holds of it, when it is chosen', async () => {
        released()
        await open()

        expect(offered()).toEqual(['A made-up one', 'v2.0.0'])
        expect(drawn().textContent).toContain('v1.4.2')

        await choose('Release on the card', 'v2.0.0')

        expect(drawn().textContent).toContain('Web · v2.0.0')
        expect(drawn().textContent).toContain('abcdef012')
        expect(drawn().textContent).toContain('Priya · 1 commit')
        await press('Show more', drawn())
        expect(drawn().textContent).toContain('abcdef012 Real change')
        expect(shown().textContent).toContain('This is one of the project’s releases.')

        await choose('Release on the card', 'A made-up one')

        expect(drawn().textContent).toContain('v1.4.2')
    })

    it('offers those that would have such a card, of the type chosen', async () => {
        released()
        await open(project, '?release=rel-v2.0.0')
        expect(drawn().textContent).toContain('v2.0.0')

        await press('A build fails')

        expect(offered()).toEqual(['A made-up one', 'v1.9.0'])
        // The one chosen has no such card, so the made-up one is drawn.
        expect(drawn().textContent).toContain('v1.4.2')

        await choose('Release type', 'Mobile')

        expect(picker('Release on the card')).toBeUndefined()
        await press('A release is ready')
        expect(offered()).toEqual(['A made-up one', 'mobile-v3'])
        expect(picker('Release on the card').value).toBe('')
    })

    it('offers for a run those in the status its action takes', async () => {
        released()
        const availability = { releaseTypes: ['release'], releaseStatuses: ['superseded'] }
        const actions = [{ ...manual('rollback', 'Roll back'), availability }]
        await open({ ...starter, actions }, '?event=run.started')

        expect(offered()).toEqual(['A made-up one', 'v1.8.0'])
        await choose('Release on the card', 'v1.8.0')
        expect(drawn().textContent).toContain('v1.8.0')
    })

    it('says so where it cannot be read, and draws the made-up one', async () => {
        released()
        await open()
        server.releases = []

        await choose('Release on the card', 'v2.0.0')

        expect(shown().textContent).toContain('The project’s releases cannot be read')
        expect(drawn().textContent).toContain('v1.4.2')
    })
})
