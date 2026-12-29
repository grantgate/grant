// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The release types of a project (04 §8), listed and opened one at a time, against a scripted server.
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { movedClock } from './conditions.fixtures.tsx'
import {
    asStored,
    draftAt,
    render,
    scriptedPages,
    sent,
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
    detection: { sources: [{ kind: 'api' }, { kind: 'manual' }] },
    matching: { tagPattern: { syntax: 'regex', value: 'mobile-v\\d+' } }
}
const document_ = { ...starter, releaseTypes: [plain, mobile] }
/** Publishes `document` as the server stores it, and gives that: what the next draft starts from. */
const published = (document: unknown) => {
    const stored = asStored(document)
    server.published = {
        revisionId: 'r-0',
        number: 1,
        publishedAt: '2026-12-01T10:00:00.000Z',
        document: stored
    }

    return stored
}
const open = async (document: unknown = document_, path = '', framed = false) => {
    server.draft = draftAt(1, document)
    await render(`/projects/web/configure/release-types${path}`, framed)
}

const main = () => window.document.querySelector('main') as HTMLElement
const page = () => main().textContent ?? ''
const rows = () => [...main().querySelectorAll('.actrow')]
const names = () => rows().map((row) => row.querySelector('h2')?.textContent)
const row = (name: string) =>
    rows().find((each) => each.querySelector('h2')?.textContent === name)?.textContent ?? ''
const field = (label: string) => {
    const found = [...main().querySelectorAll('label')].find((each) => each.textContent === label)
    if (!found?.control) throw new Error(`No field "${label}" in: ${window.document.body.textContent}`)
    return found.control as HTMLInputElement
}
const fill = async (label: string, value: string) => {
    await type(field(label), value)
    await settle()
}
type Saved = { releaseTypes: Record<string, unknown>[] }
const saved = () => (sent('PUT', '/draft').at(-1)?.body as { document: Saved } | undefined)?.document
const typed = async () => {
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 1500)))
    await settle()
}

describe('the list of release types', () => {
    it('lists each with the tags it takes and how they arrive', async () => {
        await open()

        expect(names()).toEqual(['Release', 'Mobile'])
        expect(row('Release')).toContain('Tags like v* are its releases. CI announces them.')
        expect(row('Mobile')).toContain(
            'Tags that match the regular expression mobile-v\\d+ are its releases.'
        )
        expect(row('Mobile')).toContain('CI announces them, or people make them by hand.')
        expect(main().querySelector('a[href="/projects/web/configure/release-types/mobile"]')).toBeTruthy()
    })

    it('has its place in the menu, before the actions, and in the breadcrumb', async () => {
        await open(document_, '/mobile', true)

        const links = [...window.document.querySelectorAll('nav[aria-label="Project"] a')]
        const titles = links.map((each) => each.getAttribute('title'))
        expect(titles.indexOf('Release types')).toBeGreaterThan(-1)
        expect(titles.indexOf('Release types')).toBe(titles.indexOf('Actions') - 1)
        const trail = window.document.querySelector('nav[aria-label="Breadcrumb"]')
        expect(trail?.textContent).toContain('ConfigurationRelease typesRelease type')
    })

    it('shows what a document of another shape holds, without breaking', async () => {
        await open({
            ...starter,
            releaseTypes: [
                { id: 'bare' },
                {
                    id: 'odd',
                    // Neither is a name, and the second cannot even be printed.
                    name: { toString: 1 },
                    detection: { sources: 'api' },
                    matching: { tagPattern: { syntax: 'exact', value: 'x' } }
                },
                {
                    id: 'narrow',
                    name: { en: 'Narrow' },
                    detection: { sources: [{ kind: 'api', workflow: 'build.yml' }, { kind: 'scm_tag' }] },
                    matching: { tagPattern: { value: 3 } }
                }
            ]
        })

        expect(names()).toEqual(['bare', 'odd', 'narrow'])
        for (const name of names()) {
            expect(row(name as string)).toContain('No tag pattern says which tags are its releases.')
            expect(row(name as string)).toContain('Nothing brings one in.')
        }
    })

    it('opens the one that was pressed where two have one id', async () => {
        await open({ ...starter, releaseTypes: [mobile, { ...mobile, name: 'Mobile two' }] })
        const links = rows().map((each) => each.querySelector('a') as HTMLAnchorElement)
        expect(links.map((each) => each.getAttribute('href')?.includes('?at='))).toEqual([true, true])

        await act(async () => links[1]?.click())
        await settle()

        expect(main().querySelector('h1')?.textContent).toBe('Mobile two')
        expect(page()).toContain('2 release types have this ID. Check that this is the one you meant.')
    })

    it('says on the first of two with one id that it is the first', async () => {
        await open({ ...starter, releaseTypes: [mobile, { ...mobile, name: 'Mobile two' }] }, '/mobile')

        expect(main().querySelector('h1')?.textContent).toBe('Mobile')
        expect(page()).toContain('2 release types have this ID. This is the first of them')
    })

    it('says that the release types cannot be read, rather than that there are none', async () => {
        await open({ ...starter, releaseTypes: { web: {} } })

        expect(page()).toContain('written as something else than a list')
        expect(page()).not.toContain('No release type yet')
    })

    it('says that there is none yet', async () => {
        await open({ ...starter, releaseTypes: [] })

        expect(page()).toContain('No release type yet')
    })

    it('shows them to who may not configure', async () => {
        server.permissions = []
        published(document_)
        await render('/projects/web/configure/release-types')

        expect(names()).toEqual(['Release', 'Mobile'])
    })

    it('marks nothing of a draft that starts from what is published', async () => {
        await open(published(document_))

        expect(rows().map((each) => each.querySelector('.chip, .fault, .actrow__care'))).toEqual([null, null])
        expect(row('Release')).toContain('Tags like v* are its releases. CI announces them.')
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('says in Thai what each takes', async () => {
        await chooseLocale('th', false)
        await open()

        expect(row('Release')).toContain('Tag แบบ v* เป็น Release ของชนิดนี้ CI เป็นผู้แจ้ง')
        await chooseLocale('en', false)
    })
})

describe('the page of a release type', () => {
    it('writes its name and description, and leaves out an emptied description', async () => {
        const stored = published(document_)
        const [, was] = stored.releaseTypes
        await open(stored, '/mobile')

        await fill('Name', 'Phones')
        await type(field('Description') as unknown as HTMLTextAreaElement, 'The apps')
        await typed()
        expect(saved()?.releaseTypes[1]).toEqual({ ...was, name: 'Phones', description: 'The apps' })

        await type(field('Description') as unknown as HTMLTextAreaElement, '')
        await typed()
        // Published, the empty description is written: it goes back to that.
        expect(saved()?.releaseTypes[1]).toEqual({ ...was, name: 'Phones' })
    })

    it('keeps the id of one that is published or named', async () => {
        await open(published(document_), '/release')

        expect(field('ID').readOnly).toBe(true)
        expect(page()).toContain('Published, and releases go by it')
    })

    it('keeps the id of one that something names', async () => {
        const rule = { id: 'hot', name: 'Hot', when: 'true' }
        await open(
            { ...document_, rules: [{ ...rule, appliesTo: { releaseTypes: ['release'] } }] },
            '/release'
        )

        expect(field('ID').readOnly).toBe(true)
        expect(page()).toContain('Something in the configuration names it')
    })

    it('changes the id of one that nothing goes by yet, and stays on its page', async () => {
        await open(document_, '/mobile')
        const id = field('ID')

        await type(id, 'release')
        expect(page()).toContain('Another release type has this ID.')
        await type(id, 'Phones')
        expect(page()).toContain('Use small letters')
        await type(field('ID'), 'phones')
        await act(async () =>
            field('ID').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        )
        await settle()

        expect(saved()?.releaseTypes[1]).toEqual({ ...mobile, id: 'phones' })
        expect(main().querySelector('h1')?.textContent).toBe('Mobile')
        expect(field('ID').value).toBe('phones')
    })

    it('says that there is no such type', async () => {
        await open(document_, '/nope')

        expect(main().querySelector('h1')?.textContent).toBe('No such release type')
        expect(main().querySelector('a')?.getAttribute('href')).toBe('/projects/web/configure/release-types')
    })

    it('cannot be changed while the revision waits for approval', async () => {
        server.draft = { ...draftAt(1, document_), status: 'pending_approval' }
        await render('/projects/web/configure/release-types/mobile')

        expect(field('Name').closest('fieldset')?.disabled).toBe(true)
    })

    it('shows a value of another kind as one set in the JSON', async () => {
        await open({ ...starter, releaseTypes: [{ ...plain, name: 7, description: ['x'] }] }, '/release')

        expect(page()).toContain('Name is written as something else in this draft.')
        expect(page()).toContain('Description is written as something else in this draft.')
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })
})
