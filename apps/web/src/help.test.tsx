// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The drawer (04 §3.5), on the Environments page inside the menu of the app.

import { act } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { starterDocument } from './draft-data.ts'
import type { HelpTexts } from './help-markdown.ts'
import { setFollowing } from './help-state.ts'
import { forgetHelpTexts, helpLoader } from './help-texts.ts'
import { chooseLocale } from './i18n.ts'
import { asStored, draftAt, render, scriptedPages, server, settle } from './pages/project-pages.fixtures.tsx'
import { asPublished } from './pages/published.fixtures.ts'

scriptedPages()

const real = { ...helpLoader }
const opens = 'When and how it opens: Production'
const text = (title: string, more: Partial<HelpTexts[string]> = {}) => ({
    title,
    summary: `${title} in short.`,
    related: [],
    body: [{ p: [`All about ${title}.`] }],
    ...more
})
/** Texts that lead to one another, whatever the real ones do by now. */
const linked: HelpTexts = {
    environments: text('Places', {
        body: [{ p: ['See ', { to: 'environment.protected', words: ['the guarded ones'] }, '.'] }],
        related: ['environment.protected', 'gone']
    }),
    'environment.protected': text('Guarded')
}

// Once, so that no test waits for the chunk to be made.
beforeAll(async () => {
    await Promise.all([real.en(), real.th()])
})
// Before each: after one, its page is still there and would read again what was forgotten.
beforeEach(() => {
    Object.assign(helpLoader, real)
    forgetHelpTexts()
    setFollowing(false)
})
afterEach(async () => {
    vi.restoreAllMocks()
    await chooseLocale('en', false)
})

const sheet = asStored({
    ...starterDocument(1, { slug: 'web', name: 'Web' }),
    environments: [{ id: 'production', name: 'Production', protected: true }]
})
const open = () => {
    server.draft = draftAt(1, starterDocument(1, { slug: 'web', name: 'Web' }))
    return render('/projects/web/configure/environments', true)
}
const panel = () => window.document.querySelector<HTMLElement>('.helppanel')
const title = () => panel()?.querySelector('h2')?.textContent
/** The `?` of the page itself: the draft bar above each page of the builder has one too. */
const pageMarks = () =>
    [...window.document.querySelectorAll<HTMLElement>('main .helpbtn')].filter(
        (each) => !each.closest('.draftbar')
    )
const mark = () => pageMarks()[0] as HTMLElement
const buttonSaying = (words: string, within: ParentNode = window.document) =>
    [...within.querySelectorAll('button')].find(
        (each) => each.textContent === words || each.getAttribute('aria-label') === words
    )
const click = async (target: HTMLElement | null | undefined) => {
    if (!target) throw new Error(`Nothing to press in: ${window.document.body.textContent}`)
    await act(async () => {
        target.focus()
        target.click()
    })
    await settle()
}
const focus = async (target: HTMLElement | null | undefined) => {
    if (!target) throw new Error(`Nothing to focus in: ${window.document.body.textContent}`)
    await act(async () => target.focus())
    await settle()
}
const key = async (init: KeyboardEventInit, target: Element = window.document.activeElement as Element) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    await act(async () => {
        target.dispatchEvent(event)
    })
    await settle()
    return event
}
const slash = (init: KeyboardEventInit = {}, target?: Element) =>
    key({ key: '/', code: 'Slash', ctrlKey: true, ...init }, target)

describe('the help drawer', () => {
    it('opens from the ? at a heading with the focus in it, and gives the focus back', async () => {
        await open()
        expect(panel()).toBeNull()
        expect(mark().getAttribute('aria-label')).toBe('Help: Environments')

        await click(mark())

        expect(title()).toBe('Environments')
        expect(panel()?.textContent).toContain('The places a release goes to')
        expect(window.document.activeElement).toBe(panel()?.querySelector('h2'))
        expect(panel()?.getAttribute('aria-labelledby')).toBe(panel()?.querySelector('h2')?.id)
        expect(mark().getAttribute('aria-expanded')).toBe('true')

        await click(buttonSaying('Close help'))

        expect(panel()).toBeNull()
        expect(window.document.activeElement).toBe(mark())
        expect(mark().getAttribute('aria-expanded')).toBe('false')
    })

    it('is opened by the keys of a button, and closed by the ? again and by Escape', async () => {
        await open()

        await focus(mark())
        await key({ key: 'Enter' })
        expect(title()).toBe('Environments')

        await click(mark())
        expect(panel()).toBeNull()

        await focus(mark())
        await key({ key: ' ' })
        const pressed = await key({ key: 'Escape' })

        expect(pressed.defaultPrevented).toBe(true)
        expect(panel()).toBeNull()
        expect(window.document.activeElement).toBe(mark())
    })

    it('opens and closes with Ctrl or Command and the slash key, whatever it types', async () => {
        await open()
        const add = buttonSaying('Add an environment') as HTMLButtonElement
        await focus(add)

        await slash({ ctrlKey: false })
        expect(panel()).toBeNull()
        expect((await slash()).defaultPrevented).toBe(true)
        expect(title()).toBe('Environments')

        await slash({ key: 'ฝ', ctrlKey: false, metaKey: true })
        expect(panel()).toBeNull()
        expect(window.document.activeElement).toBe(add)

        // With the focus nowhere, the page's own text.
        await act(async () => add.blur())
        await slash({}, window.document.body)
        expect(title()).toBe('Environments')
    })

    it('leaves the keys of a dialog over the page to that dialog', async () => {
        await open()
        await click(mark())
        await click(buttonSaying('Add an environment'))
        const box = window.document.querySelector('dialog input') as HTMLInputElement

        const pressed = await key({ key: 'Escape' }, box)

        expect(pressed.defaultPrevented).toBe(false)
        expect(panel()).not.toBeNull()
    })

    it('is drawn in the dialog it was asked from, closes before it on Escape, and goes with it', async () => {
        await open()
        await click(buttonSaying(opens))
        const dialog = () => window.document.querySelector<HTMLDialogElement>('dialog.sheet')
        await focus(dialog()?.querySelector<HTMLElement>('select, input'))

        await slash()
        expect(panel()?.parentElement).toBe(dialog())

        const pressed = await key({ key: 'Escape' })
        expect(pressed.defaultPrevented).toBe(true)
        expect(panel()).toBeNull()
        expect(dialog()?.open).toBe(true)

        await slash()
        await click(buttonSaying('Done', dialog() as HTMLDialogElement))
        expect(dialog()).toBeNull()
        expect(panel()).toBeNull()

        // Gone with it: the next press opens one, and does not close one that nobody sees.
        await slash()
        expect(panel()?.parentElement).toBe(window.document.body)
    })

    /** The first box of the environment's sheet, which is given a text of its own. */
    const box = () => {
        const found = window.document.querySelector<HTMLElement>('dialog.sheet select, dialog.sheet input')
        found?.parentElement?.setAttribute('data-help', 'environment.protected')
        return found as HTMLElement
    }
    const sheetDialog = () => window.document.querySelector<HTMLDialogElement>('dialog.sheet')
    const followSwitch = () => panel()?.querySelector<HTMLInputElement>('input[type="checkbox"]')

    it('opens what a ? says with the follow switch on, also from another text', async () => {
        helpLoader.en = async () => ({ default: linked })
        await open()
        const add = buttonSaying('Add an environment') as HTMLButtonElement
        add.parentElement?.setAttribute('data-help', 'environment.protected')
        // As in a sheet, where each ? stands in the part that has its text.
        mark().parentElement?.setAttribute('data-help', 'environments')
        await click(mark())
        await click(followSwitch())
        await focus(add)
        expect(title()).toBe('Guarded')

        // The focus the ? takes first stays out of it, though its section has this very text. The page is
        // drawn anew between the two, as between the press of a pointer and its release.
        await focus(mark())
        await click(mark())

        expect(title()).toBe('Places')
        expect(window.document.activeElement).toBe(panel()?.querySelector('h2'))
    })

    it('leaves the drawer where it is while a dialog opens, is followed in it, and goes', async () => {
        helpLoader.en = async () => ({ default: linked })
        await open()
        await click(mark())
        await click(followSwitch())

        await click(buttonSaying(opens))
        await focus(box())
        expect(panel()?.parentElement).toBe(window.document.body)
        expect(title()).toBe('Places')

        await click(buttonSaying('Done', sheetDialog() as HTMLDialogElement))
        expect(panel()?.parentElement).toBe(window.document.body)
        expect(title()).toBe('Places')

        // The first press in the sheet shows what the focus is in, though help is open behind it.
        await click(buttonSaying(opens))
        await focus(box())
        await slash()
        expect(panel()?.parentElement).toBe(sheetDialog())
        expect(title()).toBe('Guarded')

        await click(buttonSaying('Done', sheetDialog() as HTMLDialogElement))
        expect(panel()?.parentElement).toBe(window.document.body)
        expect(title()).toBe('Places')
        expect(window.document.activeElement).not.toBe(panel()?.querySelector('h2'))
    })

    it('follows in a dialog only its own parts, not the page’s part around it', async () => {
        helpLoader.en = async () => ({ default: linked })
        await open()
        await click(mark())
        await click(followSwitch())
        await click(buttonSaying(opens))
        await focus(box())
        await slash()
        expect(title()).toBe('Guarded')

        // A press on words of the sheet or of the drawer leaves the focus on the dialog itself.
        sheetDialog()?.setAttribute('tabindex', '-1')
        await focus(sheetDialog())
        expect(window.document.activeElement).toBe(sheetDialog())
        expect(title()).toBe('Guarded')

        await focus(buttonSaying('Done', sheetDialog() as HTMLDialogElement))
        expect(title()).toBe('Guarded')
    })

    it('is back as it was after Escape in the dialog that borrowed it, and gone with the page', async () => {
        helpLoader.en = async () => ({ default: linked })
        const router = await open()
        await click(mark())
        await click(buttonSaying(opens))
        const inside = box()
        await focus(inside)
        await slash()

        await key({ key: 'Escape' })

        expect(panel()?.parentElement).toBe(window.document.body)
        expect(title()).toBe('Places')
        expect(window.document.activeElement).toBe(inside)
        // The sheet's own now.
        expect((await key({ key: 'Escape' })).defaultPrevented).toBe(false)

        await slash()
        await act(async () => {
            router.history.push('/projects/web/configure/rules')
        })
        await settle()
        expect(panel()).toBeNull()
    })

    it.each([
        ['a German key that types -', '-'],
        ['a Dvorak key that types z', 'z'],
        ['a key that types ç', 'ç']
    ])('leaves %s to the browser', async (_, typed) => {
        await open()

        const pressed = await slash({ key: typed })

        expect(pressed.defaultPrevented).toBe(false)
        expect(panel()).toBeNull()
    })

    it('takes / from any key, and Shift only with it', async () => {
        await open()

        expect((await slash({ key: 'ฦ', shiftKey: true })).defaultPrevented).toBe(false)
        expect((await slash({ code: 'Digit7', shiftKey: true })).defaultPrevented).toBe(true)
        expect(panel()).not.toBeNull()
    })

    it('leaves Escape to a menu opened after it', async () => {
        await open()
        await click(mark())
        const find = window.document.querySelector.bind(window.document)
        // happy-dom shows no popover as open.
        vi.spyOn(window.document, 'querySelector').mockImplementation((selector: string) =>
            selector === '[popover]:popover-open' ? window.document.body : find(selector)
        )

        const pressed = await key({ key: 'Escape' })

        expect(pressed.defaultPrevented).toBe(false)
        expect(panel()).not.toBeNull()
    })

    it('says that there is no text where there is none', async () => {
        helpLoader.en = async () => ({ default: {} })
        await open()

        await click(mark())

        expect(panel()?.textContent).toContain('no text about this')
        expect(buttonSaying('Try again', panel() as HTMLElement)).toBeUndefined()
    })

    it('closes when the page is left', async () => {
        const router = await open()
        await click(mark())

        await act(async () => {
            router.history.push('/projects/web/configure/rules')
        })
        await settle()

        expect(panel()).toBeNull()
    })

    it('says that it is loading, and asks again after that failed', async () => {
        let refuse = () => {}
        helpLoader.en = () =>
            new Promise((_, reject) => {
                refuse = () => reject(new Error('offline'))
            })
        await open()
        await click(mark())

        expect(title()).toBe('Help')
        expect(panel()?.textContent).toContain('Loading the text…')

        await act(async () => refuse())
        await settle()
        expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain('could not be loaded')

        helpLoader.en = real.en
        await click(buttonSaying('Try again', panel() as HTMLElement))
        expect(title()).toBe('Environments')
        expect(window.document.activeElement).toBe(panel()?.querySelector('h2'))
    })

    it('follows a link to another text, and comes back', async () => {
        helpLoader.en = async () => ({ default: linked })
        await open()
        await click(mark())
        expect(buttonSaying('Back to the text before')).toBeUndefined()

        await click(buttonSaying('the guarded ones'))
        expect(title()).toBe('Guarded')
        expect(window.document.activeElement).toBe(panel()?.querySelector('h2'))

        await click(buttonSaying('Back to the text before'))
        expect(title()).toBe('Places')
        // Only the texts there are.
        const related = panel()?.querySelectorAll('nav button')
        expect([...(related ?? [])].map((each) => each.textContent)).toEqual(['Guarded'])
        await click(related?.[0] as HTMLElement)
        expect(title()).toBe('Guarded')

        // What it showed is not where the focus goes back to: the ? is.
        await click(buttonSaying('Close help'))
        expect(window.document.activeElement).toBe(mark())
    })

    it('follows the box that has the focus only once asked to', async () => {
        helpLoader.en = async () => ({ default: linked })
        await open()
        const add = buttonSaying('Add an environment') as HTMLButtonElement
        add.parentElement?.setAttribute('data-help', 'environment.protected')
        await click(mark())

        await focus(add)
        expect(title()).toBe('Places')

        await click(panel()?.querySelector<HTMLInputElement>('input[type="checkbox"]'))
        await focus(add)

        expect(title()).toBe('Guarded')
        expect(window.document.activeElement).toBe(add)
        expect(panel()?.querySelector('[aria-live]')?.textContent).toBe('Guarded')
    })

    it('scrolls into sight a box it would lie over', async () => {
        await open()
        await click(mark())
        const add = buttonSaying('Add an environment') as HTMLButtonElement
        const at = (top: number) => ({ top, bottom: top + 40, left: 0, right: 300 }) as DOMRect
        vi.spyOn(panel() as HTMLElement, 'getBoundingClientRect').mockReturnValue({
            top: 400,
            bottom: 800,
            left: 0,
            right: 390
        } as DOMRect)
        const box = vi.spyOn(add, 'getBoundingClientRect').mockReturnValue(at(100))
        const scroll = vi.spyOn(add, 'scrollIntoView').mockImplementation(() => {})

        await focus(add)
        expect(scroll).not.toHaveBeenCalled()

        box.mockReturnValue(at(500))
        await focus(mark())
        await focus(add)
        expect(scroll).toHaveBeenCalledWith({ block: 'center' })
    })

    it('says what each part of the sheet is, also to someone who may only look', async () => {
        server.permissions = []
        server.published = asPublished(sheet)
        await render('/projects/web/configure/environments', true)
        await click(buttonSaying(opens))
        const marks = () => [...window.document.querySelectorAll<HTMLElement>('dialog.sheet .helpbtn')]
        expect(window.document.querySelector<HTMLFieldSetElement>('dialog.sheet fieldset')?.disabled).toBe(
            true
        )
        expect(marks().map((each) => each.getAttribute('aria-label'))).toEqual([
            'Help: Approvals',
            'Help: Passkey',
            'Help: Every week',
            'Help: On dates',
            'Help: Office hours'
        ])

        for (const [at, heading] of [
            'Approvals',
            'Passkey',
            'Freezes every week',
            'Freezes on dates',
            'Office hours'
        ].entries()) {
            await click(marks()[at])
            expect(title()).toBe(heading)
        }
    })

    it('knows the switch and the parts of the sheet by the box that has the focus', async () => {
        server.draft = draftAt(1, sheet)
        await render('/projects/web/configure/environments', true)
        await focus(window.document.querySelector<HTMLElement>('input[role="switch"]'))
        await slash()
        expect(title()).toBe('Protected')
        await slash()

        await click(buttonSaying(opens))
        await focus(window.document.querySelector<HTMLElement>('dialog.sheet .freezes + .freezes button'))
        await slash()
        expect(title()).toBe('Freezes on dates')
    })

    it('says what each part of a release type is, and each box that asks for more', async () => {
        server.draft = draftAt(1, starterDocument(1, { slug: 'web', name: 'Web' }))
        const router = await render('/projects/web/configure/release-types', true)
        await click(mark())
        expect(title()).toBe('Release types')

        await act(async () => {
            router.history.push('/projects/web/configure/release-types/release')
        })
        await settle()
        const marks = () => pageMarks()
        const headings = [
            'How releases arrive',
            'Which tags',
            'Version',
            'What a release carries',
            'From arrival to retirement'
        ]
        expect(marks()).toHaveLength(headings.length)
        for (const [at, heading] of headings.entries()) {
            await click(marks()[at])
            expect(title()).toBe(heading)
        }
        await click(buttonSaying('Close help'))

        for (const [box, heading] of [
            ['[data-help="releaseType.matching.branches"] textarea', 'Branches'],
            ['[data-help="releaseType.lifecycle.supersede"] input', 'A newer release retires older ones'],
            ['[data-help="releaseType.lifecycle.reannounce"] input', 'The same tag announced again']
        ] as const) {
            await focus(window.document.querySelector<HTMLElement>(box))
            await slash()
            expect(title()).toBe(heading)
            await slash()
        }
    })

    it('says what each section of an action is, and the box of its condition', async () => {
        server.draft = draftAt(1, {
            ...starterDocument(1, { slug: 'web', name: 'Web' }),
            actions: [{ id: 'ship', label: 'Ship', executor: { kind: 'manual.checklist' } }]
        })
        const router = await render('/projects/web/configure/actions', true)
        await click(mark())
        expect(title()).toBe('Actions')

        await act(async () => {
            router.history.push('/projects/web/configure/actions/ship')
        })
        await settle()
        const marks = () => pageMarks()
        const headings = [
            'The button',
            'Where the button is offered',
            'Shown only when',
            'What the button asks',
            'What it runs',
            'What is sent',
            'Who may run and approve',
            'Approvals of an action',
            'Confirmation',
            'Lock',
            'Running it again',
            'Rules',
            'Result',
            'Notify'
        ]
        expect(marks()).toHaveLength(headings.length)
        for (const [at, heading] of headings.entries()) {
            await click(marks()[at])
            expect(title()).toBe(heading)
        }
    })

    it('says what each part of a rule is', async () => {
        server.draft = draftAt(1, {
            ...starterDocument(1, { slug: 'web', name: 'Web' }),
            actions: [{ id: 'ship', label: 'Ship', executor: { kind: 'manual.checklist' } }],
            // biome-ignore lint/suspicious/noThenProperty: a rule says what it does under `then`
            rules: [{ id: 'patch', name: 'Patch', when: 'true', then: { recommend: 'ship' }, reason: 'Go.' }]
        })
        const router = await render('/projects/web/configure/rules', true)
        await click(mark())
        expect(title()).toBe('Rules')

        await act(async () => {
            router.history.push('/projects/web/configure/rules/patch')
        })
        await settle()
        const marks = () => pageMarks()
        const headings = ['Rules', 'When', 'Where it applies', 'Then', 'Reason']
        expect(marks()).toHaveLength(headings.length)
        for (const [at, heading] of headings.entries()) {
            await click(marks()[at])
            expect(title()).toBe(heading)
        }
    })

    it('says what each part of channels and routing is', async () => {
        server.draft = draftAt(1, {
            ...starterDocument(1, { slug: 'web', name: 'Web' }),
            channels: [{ id: 'team', name: 'Team', kind: 'google_chat', target: 'spaces/AAAA' }],
            routing: [{ id: 'all', when: 'true', channels: ['team'] }]
        })
        await render('/projects/web/configure/channels', true)
        const marks = () => pageMarks()
        const headings = ['Channels', 'Who hears it', 'Anything else goes to', 'Try it']
        expect(marks()).toHaveLength(headings.length)
        for (const [at, heading] of headings.entries()) {
            await click(marks()[at])
            expect(title()).toBe(heading)
        }

        // And in the boxes that are opened from it.
        await click(buttonSaying('Change Team'))
        const inside = () => [...window.document.querySelectorAll<HTMLElement>('dialog[open] .helpbtn')]
        expect(inside().map((each) => each.getAttribute('aria-label'))).toEqual([
            'Help: How it posts',
            'Help: Space'
        ])
        await click(inside()[1])
        expect(title()).toBe('Where it posts')
        await click(buttonSaying('Cancel'))

        await click(window.document.querySelector<HTMLElement>('.routes__do button[aria-label^="Change"]'))
        for (const [name, heading] of [
            ['When', 'When a route takes an event'],
            ['Read no route after this one', 'Read no route after this one']
        ]) {
            await click(window.document.querySelector<HTMLElement>(`main [aria-label="Help: ${name}"]`))
            expect(title()).toBe(heading)
        }
    })

    it('says what each part of the cards page is', async () => {
        server.draft = draftAt(1, {
            ...starterDocument(1, { slug: 'web', name: 'Web' }),
            cards: [{ event: 'release.ready', blocks: [{ type: 'divider' }] }]
        })
        await render('/projects/web/configure/cards', true)
        const marks = () => pageMarks()
        const headings = ['Cards', 'Which card is used', 'When there is more to say', 'The blocks of a card']
        expect(marks()).toHaveLength(headings.length)
        for (const [at, heading] of headings.entries()) {
            await click(marks()[at])
            expect(title()).toBe(heading)
        }
    })

    it('says what a variable is, what its name may be and where a secret is kept', async () => {
        server.draft = draftAt(1, starterDocument(1, { slug: 'web', name: 'Web' }))
        await render('/projects/web/configure/variables', true)
        const marks = () => pageMarks()
        for (const [at, heading] of ['Variables and secrets', 'Secrets'].entries()) {
            await click(marks()[at])
            expect(title()).toBe(heading)
        }

        await click(buttonSaying('New variable'))
        await click(window.document.querySelector<HTMLElement>('dialog[open] .helpbtn'))
        expect(title()).toBe('Name of a variable')
    })

    it.each([
        ['/projects/web/access', 'Roles in this project'],
        ['/members', 'Members'],
        ['/account/passkeys', 'Passkeys'],
        ['/tokens', 'API tokens'],
        ['/projects', 'Projects'],
        ['/import', 'Importing a project'],
        // A template that is not there: the page writes its own heading then, as it does for one that is.
        ['/import?template=gone', 'Importing a project'],
        ['/projects/web/export', 'Exporting a project']
    ])('says what %s is for, beside its heading', async (path, heading) => {
        server.permissions = [
            ...server.permissions,
            'org.manage',
            'token.manage',
            'project.access.manage',
            'project.create',
            'project.configure'
        ]
        await render(path, true)

        expect(mark().closest('.helphead')?.querySelector('h1')).not.toBeNull()
        await click(mark())
        expect(title()).toBe(heading)
    })

    it('says what a slug is, where a project is named', async () => {
        server.permissions = [...server.permissions, 'project.create']
        await render('/projects', true)

        await click(window.document.querySelector<HTMLElement>('main [data-help="project.slug"] .helpbtn'))
        expect(title()).toBe('Slug')
    })

    it('says what archiving stops, where it asks whether to', async () => {
        await render('/projects/web', true)

        await click(buttonSaying('Archive project'))
        await click(window.document.querySelector<HTMLElement>('main [aria-label="Help: Archive project"]'))
        expect(title()).toBe('Archiving a project')
    })

    it('says what the draft is, from the bar above every page of the builder', async () => {
        await open()

        await click(window.document.querySelector<HTMLElement>('.draftbar .helpbtn'))
        expect(title()).toBe('Draft')
    })

    it.each([
        ['draft', 'Draft', 'Publishing'],
        ['pending_approval', 'Waiting for approval', 'Waiting for approval']
    ] as const)(
        'says on the project page what a %s revision is, and the history',
        async (status, heading, text) => {
            server.draft = { ...draftAt(1, starterDocument(1, { slug: 'web', name: 'Web' })), status }
            await render('/projects/web', true)

            await click(window.document.querySelector<HTMLElement>(`main [aria-label="Help: ${heading}"]`))
            expect(title()).toBe(text)
            await click(
                window.document.querySelector<HTMLElement>('main [aria-label="Help: Revision history"]')
            )
            expect(title()).toBe('Revision history')
        }
    )

    it('stands the ? of a box after the last line of its words, where they are drawn', async () => {
        server.draft = draftAt(1, {
            ...starterDocument(1, { slug: 'web', name: 'Web' }),
            actions: [{ id: 'ship', label: 'Ship', executor: { kind: 'manual.checklist' } }]
        })
        const box = () =>
            window.document.querySelector<HTMLElement>('main .helpbox[data-help="action.guards.approvals"]')
        await render('/projects/web/configure/actions/ship', true)
        // Nothing is laid out here: the ? keeps its column.
        expect(box()?.classList.contains('helpbox--after')).toBe(false)

        const line = (right: number, top: number) => ({ width: 80, height: 20, right, top }) as DOMRect
        const lines = vi
            .spyOn(window.Range.prototype, 'getClientRects')
            .mockReturnValue([line(300, 0), line(90, 20)] as unknown as DOMRectList)
        // Drawn again, as its words change.
        await act(async () => chooseLocale('th', false))
        await settle()
        expect(box()?.classList.contains('helpbox--after')).toBe(true)
        expect(box()?.style.getPropertyValue('--help-x')).toBe('90px')
        expect(box()?.style.getPropertyValue('--help-y')).toBe('30px')

        // Words that are not drawn any more, as in a fold that was closed: the ? takes its column again.
        lines.mockReturnValue([] as unknown as DOMRectList)
        await act(async () => chooseLocale('en', false))
        await settle()
        expect(box()?.classList.contains('helpbox--after')).toBe(false)
    })

    it('is in Thai where the page is', async () => {
        await chooseLocale('th', false)
        await open()

        expect(mark().getAttribute('aria-label')).toBe('วิธีใช้ Environment')
        await click(mark())

        expect(panel()?.textContent).toContain('ปลายทางที่ Release ไปถึง')
        expect(buttonSaying('ปิดวิธีใช้')).toBeDefined()
    })
})
