// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Cards page: which card Grant uses for each message, against a scripted server.
import { defaultCards, howToApprove, STATUS_ICONS } from '@grantgate/card-model'
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { TYPING_MS } from '../draft-saver.ts'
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
    settle,
    type,
    waitInAct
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
            'Written for Mobile on every channelRemove',
            'Written for the channel OtherRemove'
        ])

        await choose('Release type', 'Mobile')

        expect(said('release.ready')).toBe('A card of this project')
        expect(entries('release.ready')).toEqual([
            'Written for Mobile on every channelUsed hereRemove',
            'Written for the channel OtherRemove'
        ])
        expect(said('run.started')).toBe('A card of this project')
        expect(entries('run.started')).toEqual([
            'Written for Mobile and Release on the channel TeamUsed hereRemove'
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
        expect(entries('release.ready')[0]).toBe('เขียนไว้สำหรับ Mobile ในทุก Channelใช้ที่นี่ลบ')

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

describe('a card of one’s own', () => {
    const dialog = () => window.document.querySelector('dialog') as HTMLDialogElement
    const choices = () => [...dialog().querySelectorAll('label')].map((each) => each.textContent)
    const written = () => (server.draft?.document as { cards?: unknown[] } | undefined)?.cards
    const saved = () => waitInAct(() => expect(server.draft?.draftVersion).toBeGreaterThan(1))

    it('starts as Grant’s own, for the messages chosen, with nothing written that is left out', async () => {
        await open({ ...starter, releaseTypes: [plain, mobile], channels: [chat, slack] })

        await press('Write a card of your own')

        expect(choices()).toEqual([
            'Written for every channel and release type',
            'Written for Release on every channel',
            'Written for the channel Team',
            'Written for Release on the channel Team'
        ])
        expect(dialog().textContent).toContain('Its words are copied in English')

        await press('Write the card', dialog())
        await saved()

        expect(written()).toEqual([
            { event: 'release.ready', blocks: defaultCards('en')['release.ready'].blocks }
        ])
        expect(said('release.ready')).toBe('A card of this project')
        expect(dialog()).toBeNull()
        expect(() => asStored(server.draft?.document)).not.toThrow()
    })

    it('offers one quietly over a card of the project, and keeps the keyboard once written', async () => {
        const offer = () =>
            [...shown().querySelectorAll('button')].find(
                (each) => each.textContent === 'Write a card of your own'
            )
        await open({ ...starter, channels: [chat] })
        expect(offer()?.classList.contains('btn--quiet')).toBe(false)

        await press('Write a card of your own')
        await press('Write the card', dialog())
        await saved()

        // For every channel: one for this channel alone can still be made.
        expect(offer()?.classList.contains('btn--quiet')).toBe(true)
        expect(window.document.activeElement).toBe(shown().querySelector('h2'))
    })

    it('names the channels of another language that would get its words', async () => {
        const thai = { ...chat, id: 'thai', name: 'ทีมงาน', locale: 'th' }
        const own = { ...chat, id: 'own', name: 'Own', locale: 'th' }
        const cards = [card('release.ready', { channel: 'own' })]
        await open({ ...starter, channels: [chat, thai, own, { ...slack, locale: 'th' }], cards })
        await press('Write a card of your own')

        // Not one with a card of its own, which keeps its words, nor one Grant cannot post to.
        expect(dialog().querySelector('[role="status"]')?.textContent).toBe(
            'These channels post in another language and get these words too: ทีมงาน'
        )

        const narrow = [...dialog().querySelectorAll('input')].at(-1) as HTMLInputElement
        await act(async () => narrow.click())

        expect(dialog().querySelector('[role="status"]')).toBeNull()
    })

    it('asks in a dialog that the spacing of the page leaves in the middle', async () => {
        await open({ ...starter, cards: [{ event: 'environment.frozen', blocks: [{ type: 'divider' }] }] })

        await press('Write a card of your own')

        // What spaces a page sets the margin of every child but the last.
        const dialog = window.document.querySelector('dialog') as HTMLElement
        expect(dialog.parentElement?.lastElementChild).toBe(dialog)
    })

    it('can be narrower than the one used, and is only offered where it would be used', async () => {
        await open({
            ...starter,
            releaseTypes: [plain, mobile],
            channels: [chat],
            cards: [card('run.started', { releaseTypes: ['release'] })]
        })
        await press('A run starts')
        await press('Write a card of your own')

        // What is written for every channel would come before a card for the channel or for all.
        expect(choices()).toEqual(['Written for Release on the channel Team'])

        await act(async () => dialog().querySelector('input')?.click())
        await press('Write the card', dialog())
        await saved()

        expect(written()?.[1]).toMatchObject({ channel: 'team', releaseTypes: ['release'] })
        expect([...shown().querySelectorAll('button')].map((each) => each.textContent)).not.toContain(
            'Write a card of your own'
        )
    })

    it('goes back to Grant’s own once that is confirmed, and says what is used then', async () => {
        const cards = [card('release.ready'), card('release.ready', { channel: 'team' })]
        await open({ ...starter, channels: [chat], cards })

        await press('Back to Grant’s own')

        expect(dialog().textContent).toContain(
            'Another of your cards is used in its place. Written for every channel and release type'
        )
        await press('Cancel', dialog())
        expect(written()).toHaveLength(2)

        await press('Back to Grant’s own')
        await press('Remove', dialog())
        await press('Back to Grant’s own')

        expect(dialog().textContent).toContain('Grant’s own card is used in its place.')

        await press('Remove', dialog())
        await saved()

        expect(said('release.ready')).toBe('Grant’s own card')
        expect(window.document.activeElement).toBe(shown().querySelector('h2'))
        await waitInAct(() => expect(written()).toEqual([]))
    })

    it('can remove one that is not used here, from its entry', async () => {
        await open({ ...starter, cards: [card('release.ready', { channel: 'gone' })] })

        await press('Remove', event('release.ready'))

        expect(dialog().textContent).toContain('It is not the card used for the message')
    })

    it('is not offered to someone who may only look', async () => {
        server.permissions = []
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: asStored(project)
        }

        await render('/projects/web/configure/cards?channel=other')

        const labels = [...main().querySelectorAll('button')].map((each) => each.textContent)
        expect(labels).not.toContain('Write a card of your own')
        expect(labels).not.toContain('Back to Grant’s own')
        expect(labels).not.toContain('Remove')
    })
})

describe('the blocks of a card of one’s own', () => {
    // However a test ends: the next one reads English.
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    const own = (blocks: unknown[], event = 'release.ready') => ({
        ...starter,
        variables: [{ key: 'TEAM', value: 'payments' }],
        cards: [{ event, blocks }]
    })
    const rows = () => [...shown().querySelectorAll('.cardblock')]
    const names = () => rows().map((row) => row.querySelector('.name')?.textContent)
    const blocks = () =>
        (server.draft?.document as { cards?: Array<{ blocks: unknown[] }> } | undefined)?.cards?.[0]?.blocks
    const box = (label: string, within: ParentNode = shown()) => {
        const found = [...within.querySelectorAll('label')].find((each) => each.textContent === label)

        return found?.control as HTMLTextAreaElement
    }
    const labelled = (label: string) => shown().querySelector(`[aria-label="${label}"]`) as HTMLButtonElement
    const click = async (target: HTMLElement) => {
        await act(async () => target.click())
        await settle()
    }
    /** What is saved, once what was typed has stopped long enough. */
    const written = async (expected: unknown[]) => {
        await waitInAct(() => vi.advanceTimersByTimeAsync(TYPING_MS + 100))
        await settle()
        expect(blocks()).toEqual(expected)
    }
    const header = { type: 'header', title: 'Ours' }
    const line = { type: 'divider' }
    const form = (at: number) => rows()[at]?.querySelector('.cardblock__form') as HTMLElement
    const opener = (at: number) => rows()[at]?.querySelector('button.cardblock__line') as HTMLButtonElement
    const closed = (at: number) => form(at).hasAttribute('hidden')
    const said = () => rows().map((row) => row.querySelector('.cardblock__says')?.textContent)
    const words = { type: 'text', text: 'Read this' }

    it('are listed top to bottom with their texts, and the preview follows what is typed', async () => {
        await open(own([header, words, line]))

        expect(names()).toEqual(['Title', 'Text', 'Line'])
        await type(box('Title'), 'Ship {{ release.tag }}')

        expect(texts('.chat__title')).toEqual(['Ship v1.4.2'])
        await written([{ type: 'header', title: 'Ship {{ release.tag }}' }, words, line])
    })

    it('takes a text a block can be without out of it, once it is emptied', async () => {
        await open(own([{ ...header, subtitle: 'Small' }]))

        await type(box('Under the title'), '')
        await written([header])

        // What it cannot be without stays, empty.
        await type(box('Title'), '')
        await written([{ type: 'header', title: '' }])
    })

    it('offers the names a card of the message holds, to put into a box', async () => {
        await open(own([words]))
        const offered = () =>
            [...shown().querySelectorAll('.cardblock .names__list button')].map((b) => b.textContent)

        expect(offered()).toContain('release.tag')
        expect(offered()).toContain('project.vars.TEAM')
        expect(offered()).toContain('recommendations | join')
        expect(offered()).not.toContain('run.reason')
        expect(offered()).not.toContain('release.commit.message')

        await press('release.tag', rows()[0])

        await written([{ type: 'text', text: 'Read this{{ release.tag }}' }])
    })

    it('says at the box what publishing would refuse of it', async () => {
        await open(own([header, words]))

        await type(box('Text'), '{{ nothing.here }}')

        const described = box('Text').getAttribute('aria-describedby') ?? ''
        expect(window.document.getElementById(described.split(' ')[0] as string)?.textContent).toContain(
            'nothing'
        )
        expect(box('Text').getAttribute('aria-invalid')).toBe('true')
    })

    it('are moved and removed, with the keyboard kept on them', async () => {
        await open(own([header, words, line]))

        await click(labelled('Move Title down'))

        expect(names()).toEqual(['Text', 'Title', 'Line'])
        expect(window.document.activeElement).toBe(labelled('Move Title down'))
        await written([words, header, line])

        await click(labelled('Remove Title, block 2'))

        expect(names()).toEqual(['Text', 'Line'])
        expect(window.document.activeElement).toBe(labelled('Remove Line, block 2'))
        await written([words, line])
    })

    it('are added at the end, a title only where there is none', async () => {
        await open(own([words]))
        const add = () => shown().querySelector('details.names.edits') as HTMLDetailsElement
        const kinds = () => [...add().querySelectorAll('button')].map((each) => each.textContent)

        expect(kinds()).toEqual([
            'Title',
            'Status',
            'Text',
            'Facts',
            'List',
            'Folded section',
            'Line',
            'Image',
            'Small print',
            'Buttons',
            'Links'
        ])
        await press('Title', add())

        expect(names()).toEqual(['Text', 'Title'])
        // The new one is open, and the other one is as it was.
        expect([closed(0), closed(1)]).toEqual([true, false])
        expect(window.document.activeElement).toBe(box('Title'))
        expect(kinds()).not.toContain('Title')
        await written([words, { type: 'header', title: '' }])
    })

    it('says of a status on a message that has none that it shows nothing', async () => {
        await open(own([{ type: 'status' }]))

        expect(shown().textContent).toContain('This message has no status')
    })

    it('says nothing of that on a message that has one', async () => {
        await open(own([{ type: 'status' }], 'release.failed'), '?event=release.failed')

        expect(rows()).toHaveLength(1)
        expect(shown().textContent).not.toContain('This message has no status')
    })

    it('keeps one it cannot show, as what it is, and moves it with the rest', async () => {
        const odd = { type: 'table', rows: 3 }
        await open(own([header, odd]))

        expect(names()).toEqual(['Title', 'A block this page cannot show'])
        expect(shown().textContent).toContain('{"type":"table","rows":3}')
        expect(shown().textContent).toContain('Unknown block type')

        await click(labelled('Move A block this page cannot show up'))

        await written([odd, header])
    })

    it('says so where they are written as something else', async () => {
        await open(own([null, header]))

        expect(shown().textContent).toContain(
            'The blocks of this card are written in a way this page cannot show.'
        )
    })

    it('are only read by who may only look', async () => {
        server.permissions = []
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: asStored(own([header, words]))
        }

        await render('/projects/web/configure/cards')

        expect(names()).toEqual(['Title', 'Text'])
        expect(box('Title').disabled).toBe(true)
        expect(shown().querySelector('.orderbtns')).toBeNull()
        expect(shown().querySelector('[aria-label^="Remove"]')).toBeNull()
        expect(shown().querySelector('details.names')).toBeNull()

        await click(opener(0))

        expect(closed(0)).toBe(false)
    })

    it('are one line each until pressed, which says what the block says', async () => {
        const facts = { type: 'facts', items: [{ label: 'Commit' }, { label: 'Image' }] }
        await open(own([header, words, line, facts, { type: 'list', items: ['First', 7] }]))

        expect(said()).toEqual(['Ours', 'Read this', '', 'Commit, Image', 'First'])
        expect(closed(0)).toBe(true)
        expect(opener(0).getAttribute('aria-expanded')).toBe('false')
        // A line across the card has nothing to open.
        expect(opener(2)).toBeNull()

        await click(opener(0))

        expect([closed(0), closed(1)]).toEqual([false, true])
        expect(opener(0).getAttribute('aria-expanded')).toBe('true')
        expect(opener(0).getAttribute('aria-controls')).toBe(form(0).id)
        await type(box('Title'), 'Ours, new')
        expect(said()[0]).toBe('Ours, new')

        await click(labelled('Move Title down'))
        expect([closed(0), closed(1)]).toEqual([true, false])

        await click(opener(1))
        expect(closed(1)).toBe(true)
    })

    it('show on a block what only the server’s check finds in it, by where the block is now', async () => {
        const warnings = [
            {
                code: 'CFG-718',
                severity: 'warning',
                path: 'cards[release.ready@*:*].blocks[1].text',
                pointer: ['cards', 0, 'blocks', 1, 'text'],
                message: 'There is no variable named nothing.'
            }
        ]
        server.check = { valid: true, errors: [], warnings }
        await open(own([header, words]))
        await press('Check')

        expect(opener(1).querySelector('.fault')).not.toBeNull()
        expect(opener(0).querySelector('.fault')).toBeNull()
        expect(form(1).textContent).toContain('There is no variable named nothing.')
    })

    // What the server names goes with the finding to the block and to the section it is listed under.
    it('say what the server names in the language of the page', async () => {
        const found = { code: 'CFG-102', severity: 'error', message: 'Missing required field' }
        const words = { id: 'CFG-102.required' }
        server.check = {
            valid: false,
            errors: [
                { ...found, words, path: 'cards', pointer: ['cards', 0, 'blocks', 1, 'text'] },
                { ...found, words, path: 'cards', pointer: ['cards'] }
            ],
            warnings: []
        }
        await open(own([header, { type: 'text', text: 'Read this' }]))
        await press('Check')
        await act(() => chooseLocale('th'))
        await settle()

        const thai = 'ยังไม่ได้ใส่ค่าที่ต้องมี'
        expect(form(1).textContent).toContain(thai)
        const whole = [...main().querySelectorAll('.fault')].map((each) => each.textContent)
        expect(whole).toContain(thai)
        expect(main().textContent).not.toContain(found.message)
    })

    // The page makes these findings itself, and a warning of the renderers is the preview's.
    const faultLines = () => [...main().querySelectorAll('.fault')].map((each) => each.textContent)

    it('say what is wrong with a wrong card in the language of the page', async () => {
        await open(own([header, { type: 'table' }, { type: 'text', text: '{{ release.tag' }, header]))
        await act(() => chooseLocale('th'))
        await settle()

        expect(faultLines()).toContain('ข้อผิดพลาด: ไม่รู้จักบล็อกชนิด table')
        expect(faultLines()).toContain('ข้อผิดพลาด: {{ ยังไม่ปิด ให้เติม }} หรือเขียน \\{{ ถ้าต้องการปีกกาจริง')
        expect(faultLines()).toContain('ข้อผิดพลาด: การ์ดมีบล็อกหัวเรื่องได้บล็อกเดียว ให้ลบบล็อกนี้')
        expect(main().textContent).not.toContain('Unknown block type')
    })

    it('say what the card shown leaves out in the language of the page', async () => {
        const image = { type: 'image', url: 'https://cdn.example.com/a.png', alt: '{{ release.nothing }}' }
        await open(own([header, header, image]))
        await act(() => chooseLocale('th'))
        await settle()

        expect(faultLines()).toContain('การ์ดมีบล็อกหัวเรื่องได้บล็อกเดียว บล็อกนี้จึงไม่ถูกใส่')
        expect(faultLines()).toContain('ไม่ใส่รูปที่ข้อความแทนรูปออกมาว่าง ให้ใส่ข้อความแทนรูป')
        expect(main().textContent).not.toContain('was left out')
    })

    it('say of a block what no box of it holds in the language of the page', async () => {
        const message = 'Missing required field'
        const finding = { code: 'CFG-102', severity: 'error', message, path: 'cards' }
        const errors = [{ ...finding, pointer: ['cards', 0, 'blocks', 0], words: { id: 'CFG-102.required' } }]
        server.check = { valid: false, errors, warnings: [] }
        await open(own([header]))
        await press('Check')
        await act(() => chooseLocale('th'))
        await settle()

        expect(form(0).textContent).toContain('ยังไม่ได้ใส่ค่าที่ต้องมี')
        expect(form(0).textContent).not.toContain(message)
    })

    it('name the arrows of two blocks of a kind by their places', async () => {
        await open(own([header, words, words]))

        const arrows = [...shown().querySelectorAll('.orderbtns button')].map((each) =>
            each.getAttribute('aria-label')
        )
        expect(arrows).toContain('Move Text, block 3 up')
        expect(arrows).toContain('Move Title down')
    })

    it('tell the boxes of two blocks of a kind apart by their groups', async () => {
        await open(own([words, words]))

        expect(rows().map((row) => row.querySelector('legend')?.textContent)).toEqual([
            'Text, block 1',
            'Text, block 2'
        ])
    })

    it('put the keyboard on a new block that has no box, never on its Remove', async () => {
        await open(own([words]))

        await press('Line', shown().querySelector('details.names.edits') as HTMLElement)

        expect(window.document.activeElement).toBe(rows()[1]?.querySelector('.cardblock__line'))
    })

    it('say what becomes of the line on how to approve, on the card that asks', async () => {
        const how = { type: 'context', text: howToApprove('th') }
        await open(
            own([how, { type: 'actions', items: 'auto' }], 'run.awaiting_approval'),
            '?event=run.awaiting_approval'
        )

        expect(shown().textContent).toContain('the card has buttons to approve and reject in its place')

        await type(box('Small print'), `${how.text}!`)

        expect(shown().textContent).not.toContain('Grant leaves this line off')
    })

    it.each([
        ['no block of buttons', []],
        ['buttons to cancel only', [{ type: 'actions', items: [{ op: 'cancel' }] }]]
    ])('say that the buttons have to be added, on a card with %s', async (_has, blocks) => {
        const how = { type: 'context', text: howToApprove('en') }
        await open(own([how, ...blocks], 'run.awaiting_approval'), '?event=run.awaiting_approval')

        expect(shown().textContent).toContain('add a Buttons block for them')
        expect(shown().textContent).not.toContain('in its place')
    })

    it('show the card that asks with the buttons it will have, and say where they lead', async () => {
        await open(
            own([{ type: 'actions', items: 'auto' }], 'run.awaiting_approval'),
            '?event=run.awaiting_approval'
        )

        expect(main().textContent).toContain('Approve and Reject open the run’s page in Grant')
        expect(main().textContent).not.toContain('The buttons are an example')
    })

    it('say nothing of that on another message, which keeps the line', async () => {
        await open(own([{ type: 'context', text: howToApprove('en') }]))

        expect(shown().textContent).not.toContain('Grant leaves this line off')
    })

    it('tell two links of one’s own apart by their groups', async () => {
        const link = { label: 'Runbook', url: 'https://example.com' }
        await open(own([{ type: 'links', items: [link, link] }]))

        const groups = [...shown().querySelectorAll('.cardrow > fieldset > legend')].map(
            (each) => each.textContent
        )
        expect(groups).toEqual(['Link 1', 'Link 2'])
    })

    it('show a number written as a text as it is written, and write the number once chosen', async () => {
        const inner = [{ type: 'text', text: 'More' }]
        await open(own([{ type: 'collapsible', title: 'Changes', preview: '2', blocks: inner }]))
        const select = () => box('Lines shown before it is opened') as unknown as HTMLSelectElement

        expect(select().selectedOptions[0]?.textContent).toBe('"2"')

        await act(async () => {
            select().value = '2'
            select().dispatchEvent(new Event('change', { bubbles: true }))
        })

        await written([{ type: 'collapsible', title: 'Changes', preview: 2, blocks: inner }])
    })

    it('name on a closed line the links Grant knows the address of', async () => {
        const items = ['release_notes', { label: 'Runbook', url: 'https://example.com' }, 'open_in_grant']
        await open(own([{ type: 'links', items }]))

        expect(said()).toEqual(['Release notes, Runbook, Open in Grant'])
    })

    it('name on a closed line the buttons of a block, by their actions', async () => {
        const chosen = [
            { op: 'run', actionId: 'deploy' },
            { op: 'run', actionId: 'gone' }
        ]
        await open({
            ...own([
                { type: 'actions', items: 'auto' },
                { type: 'actions', items: chosen }
            ]),
            actions: [manual('deploy', 'Deploy')]
        })

        expect(said()).toEqual(['Every action that can be run then', 'Deploy, gone'])
    })

    it('say on a closed line that something is wrong in the block', async () => {
        await open(own([header, { type: 'text', text: '{{ nothing.here }}' }]))

        expect(closed(1)).toBe(true)
        expect(opener(1).querySelector('.fault')?.textContent).not.toBe('')
        expect(opener(0).querySelector('.fault')).toBeNull()
    })

    it('leave the card its own column, and lead to it where it is under them', async () => {
        await open(own([words]))
        const classed = (name: string) => window.document.querySelector(name)

        expect(classed('.cardstudio--own')).not.toBeNull()
        expect(classed('.cardwork--own > .cardwork__see .chat')).not.toBeNull()

        await press('See how it looks')
        expect(window.document.activeElement).toBe(window.document.getElementById('card-seen'))
        await press('Back to the blocks')
        expect(window.document.activeElement).toBe(window.document.getElementById('card-blocks'))

        // The list is beside the card only from a wider page, so that is what a press of it asks about.
        const asked = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList)
        await click(event('release.ready').querySelector('button') as HTMLButtonElement)
        expect(asked).toHaveBeenLastCalledWith('(min-width: 80rem)')
        await click(event('run.started').querySelector('button') as HTMLButtonElement)
        expect(asked).toHaveBeenLastCalledWith('(min-width: 72rem)')
        expect(classed('.cardstudio--own')).toBeNull()
        expect(classed('.cardwork--own')).toBeNull()
    })

    const pick = async (label: string, value: string) => {
        const select = box(label) as unknown as HTMLSelectElement
        await act(async () => {
            select.value = value
            select.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await settle()
    }
    const tick = (label: string) => box(label) as unknown as HTMLInputElement
    const offered = (label: string) =>
        [...(box(label) as unknown as HTMLSelectElement).options].map((each) => each.textContent)

    it('writes the facts of a block, each with its label and value', async () => {
        await open(own([{ type: 'facts', items: [{ label: 'Tag', value: '{{ release.tag }}' }] }]))

        await type(box('Value'), 'v {{ release.tag }}')
        expect(drawn().textContent).toContain('v v1.4.2')
        await click(tick('In the style of code'))
        await click(tick('The release’s fields first'))
        const fact = { label: 'Tag', value: 'v {{ release.tag }}', mono: true }
        await written([{ type: 'facts', items: [fact], includeReleaseFields: true }])

        // What is not ticked is not written.
        await click(tick('In the style of code'))
        await click(tick('The release’s fields first'))
        await written([{ type: 'facts', items: [{ label: 'Tag', value: 'v {{ release.tag }}' }] }])
    })

    it('adds, orders and removes facts, with the keyboard kept on them', async () => {
        const [one, two] = [
            { label: 'One', value: '1' },
            { label: 'Two', value: '2' }
        ]
        await open(own([{ type: 'facts', items: [one, two] }]))

        await click(labelled('Move Fact 1 down'))
        expect(window.document.activeElement).toBe(labelled('Move Fact 2 up'))
        await written([{ type: 'facts', items: [two, one] }])

        await click(labelled('Remove Fact 1'))
        expect(window.document.activeElement).toBe(labelled('Remove Fact 1'))
        await written([{ type: 'facts', items: [one] }])

        await press('Add a fact', rows()[0])
        await written([{ type: 'facts', items: [one, { label: '', value: '' }] }])
    })

    it('adds no more facts than a block holds', async () => {
        const items = Array.from({ length: 10 }, (_, i) => ({ label: `${i}`, value: 'x' }))
        await open(own([{ type: 'facts', items }]))

        expect(shown().textContent).not.toContain('Add a fact')
    })

    it('writes where the lines of a list come from, and keeps those written by hand while open', async () => {
        await open(own([{ type: 'list', source: 'changes' }]))

        await pick('Lines from', 'custom')
        await written([{ type: 'list', source: 'custom', items: [''] }])
        await type(box('Line 1'), 'Check {{ release.tag }}')
        await press('Add a line', rows()[0])
        await type(box('Line 2'), 'Then tell {{ project.vars.TEAM }}')
        const items = ['Check {{ release.tag }}', 'Then tell {{ project.vars.TEAM }}']
        await written([{ type: 'list', source: 'custom', items }])

        await pick('Lines from', 'authors')
        await written([{ type: 'list', source: 'authors' }])
        await pick('Lines from', 'custom')
        await written([{ type: 'list', source: 'custom', items }])

        await click(labelled('Remove Line 1'))
        await written([{ type: 'list', source: 'custom', items: [items[1]] }])
    })

    it('orders and removes written lines, with the keyboard kept on them at the limit too', async () => {
        const items = Array.from({ length: 20 }, (_, i) => `Line ${i}`)
        await open(own([{ type: 'list', source: 'custom', items }]))

        await click(labelled('Move Line 1 down'))
        expect(window.document.activeElement).toBe(labelled('Move Line 2 down'))
        const moved = [items[1], items[0], ...items.slice(2)]
        await written([{ type: 'list', source: 'custom', items: moved }])

        await click(labelled('Remove Line 20'))
        expect(window.document.activeElement).toBe(labelled('Remove Line 19'))
        await written([{ type: 'list', source: 'custom', items: moved.slice(0, 19) }])
    })

    it('offers what one entry of the list holds, for how its lines read', async () => {
        await open(own([{ type: 'list', source: 'changes' }]))
        const names = () => [...shown().querySelectorAll('.names__list button')].map((b) => b.textContent)

        expect(names()).toEqual(expect.arrayContaining(['item.message', 'item.author', 'item.shortSha']))
        await pick('Lines from', 'authors')
        expect(names()).toContain('item.name')
        expect(names()).not.toContain('item.message')
    })

    it('offers the decisions only to the card of a run', async () => {
        await open(own([{ type: 'list', source: 'changes' }]))

        expect(offered('Lines from')).not.toContain('Who approved or rejected')
    })

    it('offers the decisions on the card of a run', async () => {
        const list = { type: 'list', source: 'changes' }
        await open(own([list], 'run.finished'), '?event=run.finished')

        expect(offered('Lines from')).toContain('Who approved or rejected')
    })

    it('keeps a source it does not offer as the one chosen', async () => {
        await open(own([{ type: 'list', source: 'approvals' }]))

        expect((box('Lines from') as unknown as HTMLSelectElement).value).toBe('approvals')
    })

    it('writes how many lines are shown as a number, and keeps what is not one as typed', async () => {
        const list = { type: 'list', source: 'changes' }
        await open(own([list]))

        await type(box('How many are shown') as never, '3')
        await written([{ ...list, maxItems: 3 }])
        await type(box('How many are shown') as never, 'all')
        await written([{ ...list, maxItems: 'all' }])
        expect(box('How many are shown').value).toBe('all')
        await type(box('How many are shown') as never, '')
        await written([list])
    })

    it('writes the address of an image and what it shows', async () => {
        await open(own([{ type: 'image', url: '', alt: '' }]))

        await type(box('Address of the image'), 'https://acme.example/logo.png')
        await type(box('What the image shows'), 'The logo')

        expect(drawn().textContent).toContain('The logo')
        await written([{ type: 'image', url: 'https://acme.example/logo.png', alt: 'The logo' }])
    })

    it('says so where the rows of a block are written as something else, and keeps them', async () => {
        const facts = { type: 'facts', items: 'none' }
        const list = { type: 'list', source: 'custom', items: { a: 1 } }
        const odd = { type: 'list', source: { toString: 1 } }
        await open(own([facts, list, odd, header]))

        expect(shown().textContent?.match(/written in a way this page cannot show\. Correct/g)).toHaveLength(
            2
        )
        expect(shown().textContent).not.toContain('Add a fact')
        await click(labelled('Move Title up'))
        await written([facts, list, header, odd])
    })

    const folded = (blocks: unknown[] = [words]) => ({ type: 'collapsible', title: 'Changes', blocks })
    const inner = () => [...(rows()[0]?.querySelectorAll('.cardblock') ?? [])] as HTMLElement[]

    it('writes a folded section: its title, what it counts and what shows before it opens', async () => {
        await open(own([folded()]))

        await type(box('Title of what opens'), 'What changed')
        await pick('Counted beside the title', 'changes')
        await pick('Lines shown before it is opened', '1')

        const written_ = { ...folded(), title: 'What changed', countSource: 'changes', preview: 1 }
        await written([written_])
        expect(drawn().textContent).toContain('What changed')

        await pick('Counted beside the title', '')
        await pick('Lines shown before it is opened', '0')
        await written([{ ...folded(), title: 'What changed' }])
    })

    it('adds, writes and removes the blocks in a folded section, of the kinds it can hold', async () => {
        await open(own([folded()]))
        const add = () => rows()[0]?.querySelector('details.names.edits') as HTMLDetailsElement

        expect([...add().querySelectorAll('button')].map((each) => each.textContent)).toEqual([
            'Text',
            'List',
            'Facts'
        ])
        await press('List', add())
        await written([folded([words, { type: 'list', source: 'changes' }])])

        // A folded block is told by its section’s place and its own.
        await click(labelled('Move List, block 1.2 up'))
        await written([folded([{ type: 'list', source: 'changes' }, words])])

        await click(labelled('Remove List, block 1.1'))
        expect(window.document.activeElement).toBe(labelled('Remove Text, block 1.1'))
        await type(box('Text', inner()[0]), 'Inside')
        await written([folded([{ type: 'text', text: 'Inside' }])])
    })

    it('says what is wrong with a block inside a folded section at that block, once', async () => {
        await open(own([folded([{ type: 'divider' }])]))

        const said = 'can hold text, list and facts blocks'
        expect(shown().textContent?.split(said)).toHaveLength(2)
        expect(inner()[0]?.textContent).toContain(said)
    })

    it('counts and lists no pull requests, and decisions only on a run', async () => {
        await open(own([folded()]))

        expect(offered('Counted beside the title')).toEqual([
            'Nothing',
            'The release’s changes',
            'Who made the changes'
        ])
    })

    it('adds, orders and removes links, with the keyboard kept on them', async () => {
        await open(own([{ type: 'links', items: ['open_in_grant'] }]))

        await press('Add a link', rows()[0])
        await written([{ type: 'links', items: ['open_in_grant', 'release_notes'] }])

        await click(labelled('Move Link 2 up'))
        expect(window.document.activeElement).toBe(labelled('Move Link 1 down'))
        await written([{ type: 'links', items: ['release_notes', 'open_in_grant'] }])

        await click(labelled('Remove Link 1'))
        expect(window.document.activeElement).toBe(labelled('Remove Link 1'))
        await written([{ type: 'links', items: ['open_in_grant'] }])
    })

    it('writes a link of one’s own, and keeps it while something else is chosen in its place', async () => {
        await open(own([{ type: 'links', items: ['open_in_grant'] }]))

        await pick('Link 1', 'own')
        await type(box('Words of the link'), 'Runbook')
        await type(box('Address of the link'), 'https://acme.example/{{ release.tag }}')
        const link = { label: 'Runbook', url: 'https://acme.example/{{ release.tag }}' }
        await written([{ type: 'links', items: [link] }])
        expect(drawn().textContent).toContain('Runbook')

        await pick('Link 1', 'build_log')
        await written([{ type: 'links', items: ['build_log'] }])
        await pick('Link 1', 'own')
        await written([{ type: 'links', items: [link] }])
    })

    it('offers the log of a run only to the card of a run', async () => {
        await open(own([{ type: 'links', items: ['open_in_grant'] }]))

        expect(offered('Link 1')).not.toContain('Run log')
    })

    it('offers the log of a run on the card of one', async () => {
        const links = { type: 'links', items: ['open_in_grant'] }
        await open(own([links], 'run.finished'), '?event=run.finished')

        expect(offered('Link 1')).toContain('Run log')
    })

    it('keeps a link that is nothing this page knows, and says what is wrong with it', async () => {
        const links = { type: 'links', items: [{ toString: 1 }, 5, 'wiki'] }
        await open(own([links, header]))

        expect(rows()[0]?.textContent).toContain('A link is one of')
        await click(labelled('Move Title up'))
        await written([header, links])
    })

    const release = starter.releaseTypes[0]?.id
    const env = (id: string, name: string, order: number) => ({ id, name, order })
    const act_ = (id: string, label: string, environments: string[]) => ({
        ...manual(id, label),
        availability: { releaseTypes: [release], environments }
    })
    const withActions = (blocks: unknown[], event = 'release.ready') => ({
        ...own(blocks, event),
        environments: [env('dev', 'Development', 1), env('prod', 'Production', 2)],
        actions: [act_('note', 'Write the note', []), act_('ship', 'Ship it', ['dev', 'prod'])]
    })
    const chosen = (...items: object[]) => ({ type: 'actions', items })

    it('writes the buttons chosen by hand, and goes back to those of the rules', async () => {
        await open(withActions([{ type: 'actions', items: 'auto' }]))

        await pick('Which buttons', 'list')
        await written([chosen({ op: 'run', actionId: 'note' })])
        expect(texts('.chat__btn')).toContain('Write the note')

        await pick('Action', 'ship')
        // No environment is picked for the person.
        await written([chosen({ op: 'run', actionId: 'ship' })])
        await pick('Environment', 'prod')
        await written([chosen({ op: 'run', actionId: 'ship', environmentId: 'prod' })])

        await pick('Which buttons', 'auto')
        await written([{ type: 'actions', items: 'auto' }])
        await pick('Which buttons', 'list')
        await written([chosen({ op: 'run', actionId: 'ship', environmentId: 'prod' })])
    })

    it('gives a button back the environment it had, after another action was passed over', async () => {
        const staged = chosen({ op: 'request', actionId: 'ship', environmentId: 'prod' })
        await open(withActions([staged]))

        await pick('Action', 'note')
        await written([chosen({ op: 'request', actionId: 'note' })])

        await pick('Action', 'ship')
        await written([staged])
    })

    it('says at the box of the environment that none is chosen', async () => {
        await open(withActions([chosen({ op: 'run', actionId: 'ship' })]))
        const select = box('Environment') as unknown as HTMLSelectElement

        const control = select.closest('.control') as HTMLElement
        expect(control.textContent).toContain('runs in more than one environment')
        expect(rows()[0]?.textContent?.split('runs in more than one environment')).toHaveLength(2)
    })

    it('gives a new button no environment, and says at the card that it is left off', async () => {
        const several = withActions([{ type: 'actions', items: 'auto' }])
        await open({ ...several, actions: several.actions.toReversed() })
        const said = () => page().split('the button is left off').length - 1

        await pick('Which buttons', 'list')
        await written([chosen({ op: 'run', actionId: 'ship' })])
        // Under its message in the list, and beside the card.
        expect(said()).toBe(2)

        await press('Add a button', rows()[0])
        await written([chosen({ op: 'run', actionId: 'ship' }, { op: 'run', actionId: 'ship' })])

        await click(labelled('Remove Button 2'))
        await pick('Environment', 'prod')
        await written([chosen({ op: 'run', actionId: 'ship', environmentId: 'prod' })])
        expect(said()).toBe(0)
    })

    it('says it of a card of a message that is not open, under that message', async () => {
        const unplaced = chosen({ op: 'run', actionId: 'ship' })
        const document = withActions([header])
        const cards = [...document.cards, { event: 'run.finished', blocks: [unplaced] }]
        await open({ ...document, cards })

        expect(event('run.finished').textContent).toContain('the button is left off')
        expect(event('release.ready').textContent).not.toContain('the button is left off')
    })

    it('adds, orders and removes chosen buttons', async () => {
        await open(withActions([chosen({ op: 'request', actionId: 'note' })]))

        await press('Add a button', rows()[0])
        await pick('Action', 'note')
        const [asked, run] = [
            { op: 'request', actionId: 'note' },
            { op: 'run', actionId: 'note' }
        ]
        await written([chosen(asked, run)])

        await click(labelled('Move Button 2 up'))
        await written([chosen(run, asked)])
        await click(labelled('Remove Button 1'))
        expect(window.document.activeElement).toBe(labelled('Remove Button 1'))
        await written([chosen(asked)])
    })

    it('asks which environment, of an action that runs in several', async () => {
        await open(withActions([chosen({ op: 'run', actionId: 'ship' })]))

        expect((box('Environment') as unknown as HTMLSelectElement).value).toBe('')
        expect(rows()[0]?.textContent).toContain('runs in more than one environment')
    })

    it('keeps a button of an action that is gone, and says what is wrong with it', async () => {
        const gone = chosen({ op: 'run', actionId: 'gone' })
        await open(withActions([gone, header]))

        expect((box('Action') as unknown as HTMLSelectElement).value).toBe('gone')
        expect(rows()[0]?.textContent).toContain('gone does not exist')
        await click(labelled('Move Title up'))
        await written([header, gone])
    })

    it('says of buttons on a message that has none that they show nothing, and adds none there', async () => {
        const block = { type: 'actions', items: 'auto' }
        await open(withActions([block], 'run.started'), '?event=run.started')

        expect(rows()[0]?.textContent).toContain('Grant puts no buttons on this message')
        expect(box('Which buttons')).toBeUndefined()
        const add = shown().querySelector('details.names.edits') as HTMLElement
        expect([...add.querySelectorAll('button')].map((b) => b.textContent)).not.toContain('Buttons')
    })
})

describe('where the chosen channel gets cards from', () => {
    const on = (document: object) => ({ ...starter, channels: [chat], ...document })

    it('says of the default channel what it takes', async () => {
        await open(on({ project: { ...starter.project, defaultChannel: 'team' } }))

        expect(page()).toContain('This is the default channel')
        expect(page()).not.toContain('Nothing sends to')
    })

    it('says that nothing sends to a channel neither a route nor an action names', async () => {
        await open(on({}))

        expect(page()).toContain('Nothing sends to Team')
    })

    it('says of a channel only actions name which messages do not reach it', async () => {
        const notify = [{ events: ['run.started'], channels: ['team'] }]
        await open(on({ actions: [{ ...manual('deploy', 'Deploy'), notify }] }))

        expect(page()).toContain('This message does not reach Team')

        await press('A run starts')

        expect(page()).not.toContain('does not reach')
        expect(page()).not.toContain('Nothing sends to')

        // Its message is edited to say how the run ended.
        await press('A run ends')

        expect(page()).not.toContain('does not reach')
    })

    it('says neither of a channel a route names', async () => {
        await open(on({ routing: [{ id: 'all', when: 'true', channels: ['team'] }] }))

        expect(page()).not.toContain('Nothing sends to')
        expect(page()).not.toContain('This is the default channel')
    })
})

describe('what a card of one’s own does when there is more to say', () => {
    const own = (event: string, more: object = {}, channel: object = chat) => ({
        ...starter,
        channels: [channel],
        cards: [{ event, blocks: [{ type: 'divider' }], ...more }]
    })
    const mode = () =>
        [...shown().querySelectorAll('label')].find(
            (each) => each.textContent === 'When there is more to say'
        )?.control as HTMLSelectElement
    const set = async (value: string) => {
        await act(async () => {
            mode().value = value
            mode().dispatchEvent(new Event('change', { bubbles: true }))
        })
        await settle()
        await waitInAct(() => vi.advanceTimersByTimeAsync(TYPING_MS + 100))
        await settle()
    }
    const saved = () => (server.draft?.document as { cards?: object[] } | undefined)?.cards?.[0]

    it('is written where it is not the usual one, and taken out where it is again', async () => {
        await open(own('release.ready'))

        expect(mode().value).toBe('in_place')
        await set('thread')
        expect(saved()).toMatchObject({ updateMode: 'thread' })
        await set('in_place')
        expect(saved()).not.toHaveProperty('updateMode')
    })

    it('says of a card that asks what is never brought up to date', async () => {
        await open(own('run.awaiting_approval', { updateMode: 'new' }), '?event=run.awaiting_approval')

        expect(shown().textContent).toContain('it goes on saying that it waits')
    })

    it('says of a webhook channel that it cannot edit, and what comes of that', async () => {
        await open(own('release.ready', {}, { ...chat, mode: 'webhook' }))

        expect(shown().textContent).toContain('a webhook, which cannot edit a message')
        expect(shown().textContent).toContain('Each later build of the release is another message')
        expect(shown().textContent).not.toContain('edits the same message')
    })

    it('says so of Grant’s own card too, which asks in such a channel and is never brought up to date', async () => {
        const hook = { ...chat, mode: 'webhook' }
        await open({ ...starter, channels: [hook] }, '?event=run.awaiting_approval')

        expect(mode()).toBeUndefined()
        expect(shown().textContent).toContain('it goes on saying that it waits')
    })

    it('keeps a way this page does not know as what is written', async () => {
        await open(own('release.ready', { updateMode: 'often' }))

        expect(mode().value).toBe('often')
    })

    it('is not asked of Grant’s own card', async () => {
        await open({ ...starter, channels: [chat] })

        expect(mode()).toBeUndefined()
    })
})
