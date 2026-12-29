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
import { draftAt, render, scriptedPages, server, settle } from './pages/project-pages.fixtures.tsx'

scriptedPages()

const real = { ...helpLoader }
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

const open = () => {
    server.draft = draftAt(1, starterDocument(1, { slug: 'web', name: 'Web' }))
    return render('/projects/web/configure/environments', true)
}
const panel = () => window.document.querySelector<HTMLElement>('.helppanel')
const title = () => panel()?.querySelector('h2')?.textContent
const mark = () => window.document.querySelector<HTMLElement>('main .helpbtn') as HTMLElement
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

    it('is in Thai where the page is', async () => {
        await chooseLocale('th', false)
        await open()

        expect(mark().getAttribute('aria-label')).toBe('วิธีใช้ Environment')
        await click(mark())

        expect(panel()?.textContent).toContain('ปลายทางที่ Release ไปถึง')
        expect(buttonSaying('ปิดวิธีใช้')).toBeDefined()
    })
})
