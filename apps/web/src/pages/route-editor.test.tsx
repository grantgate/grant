// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// One route being added or changed (04 §13.2), against a scripted server.
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { TYPING_MS } from '../draft-saver.ts'
import { chooseLocale } from '../i18n.ts'
import { movedClock } from './conditions.fixtures.tsx'
import {
    draftAt,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type,
    waitInAct
} from './project-pages.fixtures.tsx'
import { asPublished } from './published.fixtures.ts'

scriptedPages()
movedClock()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const chatId = '11111111-1111-4111-8111-111111111111'
const channel = (id: string, name: string) => ({
    id,
    name,
    kind: 'google_chat',
    connection: chatId,
    target: 'spaces/A'
})
const failures = {
    id: 'failures',
    name: 'Failures',
    when: 'event.type == "run.finished" && event.status == "failed"',
    channels: ['oncall']
}
const withRoutes = (routing: unknown) => ({
    ...starter,
    channels: [channel('releases', 'Releases'), channel('oncall', 'On call')],
    routing
})
const open = async (document: unknown) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/channels')
}

const main = () => window.document.querySelector('main') as HTMLElement
const editor = () => main().querySelector<HTMLElement>('.routes__editor')
const button = (name: string) =>
    [...main().querySelectorAll('button')].find(
        (each) => (each.getAttribute('aria-label') ?? each.textContent) === name
    )
const click = async (name: string) => {
    const target = button(name)
    if (!target) throw new Error(`No button "${name}" in: ${main().textContent}`)
    await act(async () => target.click())
    await settle()
}
const box = (name: string) => {
    const found = [...main().querySelectorAll('.routes__editor label.check')].find(
        (each) => each.textContent === name
    )
    const input = found?.querySelector('input')
    if (!input) throw new Error(`No box "${name}" in: ${main().textContent}`)
    return input
}
const tick = async (name: string) => {
    await act(async () => box(name).click())
    await settle()
}
const field = <Element extends HTMLElement = HTMLSelectElement>(label: string) => {
    const found = main().querySelector<HTMLElement>(`[aria-label="${label}"]`)
    if (!found) throw new Error(`No "${label}" in: ${main().textContent}`)
    return found as Element
}
const choose = async (select: HTMLSelectElement, value: string) => {
    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}
/** The routes of the draft, once what was typed has stopped long enough to be saved. */
const routing = async () => {
    await waitInAct(() => vi.advanceTimersByTimeAsync(TYPING_MS + 100))
    await settle()
    return (sent('PUT', '/draft').at(-1)?.body as { document: { routing: unknown[] } } | undefined)?.document
        .routing
}

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('a route', () => {
    it('is added with nothing chosen, then written as it is chosen', async () => {
        await open(withRoutes([failures]))
        await click('Add a route')

        expect((window.document.activeElement as HTMLInputElement).value).toBe('')
        expect(editor()?.contains(window.document.activeElement)).toBe(true)
        expect(await routing()).toEqual([failures, { id: 'route', when: '', channels: [] }])

        await click('Every event')
        await tick('On call')
        await tick('Releases')
        await type(editor()?.querySelector('input') as HTMLInputElement, 'All')

        expect(await routing()).toEqual([
            failures,
            { id: 'route', when: 'true', channels: ['releases', 'oncall'], name: 'All' }
        ])
        expect(main().textContent).toContain('Every event')
    })

    it('has its condition as rows of the event, and writes what they say', async () => {
        await open(withRoutes([failures]))
        await click('Change Failures')

        expect(field('What condition 1 looks at').value).toBe('event.type')
        expect(field('What condition 2 looks at').value).toBe('event.status')
        expect([...field('Value of condition 2').options].map((option) => option.textContent)).toContain(
            'Timed out'
        )
        await choose(field('Value of condition 2'), 'timed_out')

        expect(await routing()).toEqual([
            { ...failures, when: 'event.type == "run.finished" && event.status == "timed_out"' }
        ])
    })

    it('writes that no route is read after it, and leaves that out again where it was left out', async () => {
        await open(withRoutes([failures]))
        await click('Change Failures')
        await tick('Read no route after this one')
        expect(await routing()).toEqual([{ ...failures, stop: true }])

        await tick('Read no route after this one')
        expect(await routing()).toEqual([failures])
    })

    it('keeps the written switch off where what is published writes it', async () => {
        const document = asPublished(withRoutes([failures]))
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document
        }
        await open(document)
        await click('Change Failures')
        await tick('Read no route after this one')
        await tick('Read no route after this one')

        expect((await routing())?.[0]).toMatchObject({ stop: false })
    })

    it('is not left while a row of it is not finished', async () => {
        await open(withRoutes([failures, { id: 'all', when: 'true', channels: [] }]))
        await click('Change all')
        await click('Condition')
        await choose(field('What condition 1 looks at'), 'event.actor.name')

        expect(button('Done')?.disabled).toBe(true)
        expect(button('Change Failures')?.disabled).toBe(true)
        expect(button('Add a route')?.disabled).toBe(true)
        expect(main().textContent).toContain('Finish the conditions first')

        await click('Remove condition 1')
        expect(button('Done')?.disabled).toBe(false)
        expect(button('Change Failures')?.disabled).toBe(false)
    })

    it('opens after its own buttons in the tab order', async () => {
        await open(withRoutes([failures]))
        await click('Change Failures')

        const remove = button('Remove Failures') as HTMLElement
        const after = remove.compareDocumentPosition(editor() as HTMLElement)
        expect(after & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('is closed with the keyboard back on what opened it', async () => {
        await open(withRoutes([failures]))
        await click('Change Failures')
        expect(button('Change Failures')?.getAttribute('aria-expanded')).toBe('true')
        await click('Done')

        expect(editor()).toBeNull()
        expect(window.document.activeElement).toBe(button('Change Failures'))
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('keeps a condition that is not text, and a channel that is gone, until they are changed', async () => {
        const odd = { id: 'odd', when: { toString: 1 }, channels: ['gone'], extra: { keep: 1 } }
        await open(withRoutes([odd]))
        await click('Change odd')

        expect(editor()?.textContent).toContain('Its condition is not written as text.')
        expect(box('missing: gone').checked).toBe(true)
        await tick('Releases')

        expect(await routing()).toEqual([{ ...odd, channels: ['releases', 'gone'] }])
    })

    it('cannot be added or changed by someone who may only look', async () => {
        server.permissions = []
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: asPublished(withRoutes([failures]))
        }
        await render('/projects/web/configure/channels')

        expect(main().textContent).toContain('Failures')
        expect(button('Add a route')).toBeUndefined()
        expect(button('Change Failures')).toBeUndefined()
    })

    it('is in Thai', async () => {
        await chooseLocale('th', false)
        await open(withRoutes([failures]))
        await click('แก้ไข Failures')

        expect(editor()?.textContent).toContain('ส่งไปที่')
        expect(editor()?.textContent).toContain('ไม่อ่าน Route ถัดไป')
    })
})
