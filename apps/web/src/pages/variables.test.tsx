// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The variables of a project (04 §14.1) against a scripted server.
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { DraftSaver, TYPING_MS } from '../draft-saver.ts'
import { chooseLocale } from '../i18n.ts'
import { movedClock } from './conditions.fixtures.tsx'
import { draftAt, render, scriptedPages, sent, server, settle, waitInAct } from './project-pages.fixtures.tsx'

scriptedPages()
movedClock()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const variables = [
    { key: 'STORE_URL', value: 'https://store.acme.test' },
    { key: 'APP_NAME', value: 'shop' },
    { key: 'UNUSED', value: '' }
]
const document_ = { ...starter, variables }

const published = (document: unknown) => {
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}
const open = async (document: unknown = document_) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/variables')
}

const page = () => window.document.querySelector('main')?.textContent ?? window.document.body.textContent
const rows = () => [...window.document.querySelectorAll('.varrow')]
const names = () => rows().map((row) => row.querySelector('h2')?.textContent)
const row = (name: string) => rows().find((each) => each.querySelector('h2')?.textContent === name)
const labelled = <T extends HTMLElement = HTMLButtonElement>(label: string) =>
    window.document.querySelector<T>(`[aria-label="${label}"]`)
const dialog = () => window.document.querySelector('dialog')
const worded = (label: string, within: ParentNode = window.document) =>
    [...within.querySelectorAll('button')].find((each) => each.textContent === label)
const press = async (target: HTMLElement | null | undefined) => {
    if (!target) throw new Error(`No such button in: ${window.document.body.textContent}`)
    await act(async () => target.click())
    await settle()
}
const type = async (target: HTMLInputElement | HTMLTextAreaElement | null, value: string) => {
    if (!target) throw new Error(`No such box in: ${window.document.body.textContent}`)
    const prototype = Object.getPrototypeOf(target) as object

    await act(async () => {
        Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(target, value)
        target.dispatchEvent(new Event('input', { bubbles: true }))
    })
}
const box = (name: string) => labelled<HTMLInputElement>(`Value of ${name}`)
const saved = async () => {
    await waitInAct(() => vi.advanceTimersByTimeAsync(TYPING_MS + 100))
    await settle()

    return (sent('PUT', '/draft').at(-1)?.body as { document: Record<string, unknown> } | undefined)?.document
}
const inDialog = (label: string) => press(worded(label, dialog() as HTMLElement))
const field = (label: string) => {
    const found = [...(dialog()?.querySelectorAll('label') ?? [])].find((each) => each.textContent === label)

    return window.document.getElementById(found?.htmlFor ?? '') as HTMLInputElement | null
}

describe('the variables of a project', () => {
    it('lists each with its value, and says what a variable is for', async () => {
        await open()

        expect(names()).toEqual(['STORE_URL', 'APP_NAME', 'UNUSED'])
        expect(box('STORE_URL')?.value).toBe('https://store.acme.test')
        expect(page()).toContain('{{ project.vars.NAME }}')
        expect(page()).toContain('Do not put a password, token or key here.')
    })

    it('saves a value as it is typed, and nothing else with it', async () => {
        await open()

        await type(box('APP_NAME'), 'market')

        expect((await saved())?.variables).toEqual([
            variables[0],
            { key: 'APP_NAME', value: 'market' },
            variables[2]
        ])
    })

    it('adds one under a name that is free and fit, and goes to its value', async () => {
        await open({ ...starter })
        expect(page()).toContain('No variable yet')

        await press(worded('New variable'))
        await inDialog('Add variable')
        expect(dialog()?.textContent).toContain('Give a name of capital letters, digits and _')
        await type(field('Name'), 'store url')
        await inDialog('Add variable')
        expect(sent('PUT', '/draft')).toEqual([])

        await type(field('Name'), 'STORE_URL')
        await type(field('Value'), 'https://acme.test')
        await inDialog('Add variable')

        expect(dialog()).toBeNull()
        expect(window.document.activeElement).toBe(box('STORE_URL'))
        expect((await saved())?.variables).toEqual([{ key: 'STORE_URL', value: 'https://acme.test' }])

        await press(worded('New variable'))
        await type(field('Name'), 'STORE_URL')
        await inDialog('Add variable')
        expect(dialog()?.textContent).toContain('There is a variable STORE_URL already.')
    })

    it.each([{ STORE_URL: 'x' }, 'STORE_URL=x', [null]])(
        'does not show variables written as %j as none, and adds nothing over them',
        async (written) => {
            await open({ ...starter, variables: written })

            expect(page()).toContain('written as something this page cannot show')
            expect(page()).not.toContain('No variable yet')
            expect(worded('New variable')).toBeUndefined()
        }
    )

    it('shows what it cannot take as a value, and leaves it', async () => {
        await open({ ...starter, variables: [{ key: 'PORT', value: 8080 }, { value: 'x' }, {}] })

        expect(names()).toEqual(['PORT', 'Unnamed', 'Unnamed'])
        expect(row('PORT')?.textContent).toContain('changed on the JSON page: 8080')
        expect(box('PORT')).toBeNull()
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('keeps the lines of a value that has several', async () => {
        await open({ ...starter, variables: [{ key: 'NOTE', value: 'one\ntwo' }] })

        const tall = box('NOTE')
        expect(tall?.tagName).toBe('TEXTAREA')
        await type(tall, 'one')

        // It stays the box that is typed in.
        expect(box('NOTE')).toBe(tall)
        expect((await saved())?.variables).toEqual([{ key: 'NOTE', value: 'one' }])
    })

    it('marks what differs from what is published', async () => {
        published({ ...document_, variables: [variables[0], { key: 'APP_NAME', value: 'old' }] })
        await open()

        expect(row('STORE_URL')?.querySelector('.chip')).toBeNull()
        expect(row('APP_NAME')?.querySelector('.chip')?.textContent).toBe('Changed')
        expect(row('UNUSED')?.querySelector('.chip')?.textContent).toBe('New')
    })

    it('takes no more than a project may have', async () => {
        const full = Array.from({ length: 100 }, (_, at) => ({ key: `V${at}`, value: 'x' }))
        await open({ ...starter, variables: full })

        expect(worded('New variable')).toBeUndefined()
        expect(page()).toContain('at most 100 variables')
    })

    it('says why the draft did not take a change', async () => {
        await open()
        const refusing = vi.spyOn(DraftSaver.prototype, 'edit').mockReturnValue('draft.readingAgain')

        await type(box('APP_NAME'), 'market')
        refusing.mockRestore()

        expect(page()).toContain('The draft is being read again.')
        expect(box('APP_NAME')?.value).toBe('shop')
    })

    it('offers nothing to change to someone who may only look', async () => {
        server.permissions = []
        published(document_)
        await render('/projects/web/configure/variables')

        expect(names()).toHaveLength(3)
        expect(box('STORE_URL')?.readOnly).toBe(true)
        expect(worded('New variable')).toBeUndefined()
        expect(page()).not.toContain('wider screen')
    })

    it('is said in Thai', async () => {
        await chooseLocale('th')
        await open()

        expect(page()).toContain('อย่าใส่รหัสผ่าน token หรือ key ที่นี่')
        await press(worded('เพิ่ม Variable'))
        expect(dialog()?.textContent).toContain('ตัวพิมพ์ใหญ่ ตัวเลข และ _')
        await chooseLocale('en', false)
    })

    it('is in the menu of the project', async () => {
        server.draft = draftAt(1, document_)
        await render('/projects/web/configure/variables', true)

        const link = window.document.querySelector('nav a[href="/projects/web/configure/variables"]')
        expect(link?.textContent).toBe('Variables')
    })
})
