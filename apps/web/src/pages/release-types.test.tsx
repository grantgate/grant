// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The release types of a project (04 §8), listed, made, copied and removed, against a scripted server.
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
const dialog = () => window.document.querySelector('dialog')
const button = (label: string, within: ParentNode = main()) =>
    [...within.querySelectorAll('button')].find(
        (each) => (each.getAttribute('aria-label') ?? each.textContent) === label
    )
const press = async (label: string, within?: ParentNode) => {
    const target = button(label, within)
    if (!target) throw new Error(`No button "${label}" in: ${window.document.body.textContent}`)
    await act(async () => target.click())
    await settle()
}
const inDialog = (label: string) => press(label, dialog() as HTMLElement)
const box = (label: string, within: ParentNode = main()) => {
    const found = [...within.querySelectorAll('label')].find((each) => each.textContent === label)
    const field = found?.control ?? found?.querySelector('input')
    if (!field) throw new Error(`No field "${label}" in: ${window.document.body.textContent}`)
    return field as HTMLInputElement
}
const fill = async (label: string, value: string, within: ParentNode = dialog() as HTMLElement) => {
    await type(box(label, within), value)
    await settle()
}
type Saved = { releaseTypes: Record<string, unknown>[] }
const saved = () => (sent('PUT', '/draft').at(-1)?.body as { document: Saved } | undefined)?.document
const typed = async () => {
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 1500)))
    await settle()
}

const used = {
    ...document_,
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['release'], environments: ['production'] },
            executor: { kind: 'manual.checklist' },
            inputs: [
                { key: 'to', label: 'Roll back to', type: 'release', filter: { releaseTypes: ['release'] } }
            ]
        }
    ],
    rules: [{ id: 'patch', name: 'Patches', when: 'true', appliesTo: { releaseTypes: ['release'] } }],
    cards: [{ event: 'release.ready', releaseTypes: ['release'] }]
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

    it('says that the release types cannot be read, and offers no new one in their place', async () => {
        await open({ ...starter, releaseTypes: { web: {} } })

        expect(page()).toContain('written as something else than a list')
        expect(button('New release type')).toBeUndefined()
        expect(page()).not.toContain('No release type yet')
    })

    it('says that there is none yet, and offers to make one', async () => {
        await open({ ...starter, releaseTypes: [] })

        expect(page()).toContain('No release type yet')
        expect(button('New release type')).toBeTruthy()
    })

    it('only shows them to who may not configure', async () => {
        server.permissions = []
        published(document_)
        await render('/projects/web/configure/release-types')

        expect(names()).toEqual(['Release', 'Mobile'])
        expect(button('New release type')).toBeUndefined()
        expect(button('Duplicate Mobile')).toBeUndefined()
        expect(button('Remove Mobile')).toBeUndefined()
    })

    it('copies one behind it under an id and a name of its own', async () => {
        await open()
        await press('Duplicate Release')

        expect(names()).toEqual(['Release', 'Release copy', 'Mobile'])
        expect(saved()?.releaseTypes[1]).toEqual({ ...plain, id: 'release-copy', name: 'Release copy' })
        // The two take the same tags, which publishing warns of.
        expect(row('Release copy')).toContain('1 warning')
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
        expect(button('ลบ Mobile')).toBeTruthy()
        await chooseLocale('en', false)
    })
})

describe('a new release type', () => {
    it('is made with its name, its tags and how they arrive, and nothing else', async () => {
        published({ ...starter, releaseTypes: [{ ...plain, id: 'ios' }] })
        await open()
        await press('New release type')
        await fill('Name', 'iOS')
        await fill('Tags that are releases', ' ios-v*.*.* ')
        await act(async () => box('People make them by hand', dialog() as HTMLElement).click())
        await inDialog('Create')

        expect(saved()?.releaseTypes[2]).toEqual({
            // `ios` is published for a type that is no longer in the draft: releases go by it.
            id: 'ios-2',
            name: 'iOS',
            detection: { sources: [{ kind: 'api' }, { kind: 'manual' }] },
            matching: { tagPattern: { value: 'ios-v*.*.*' } }
        })
        // Its page is opened.
        expect(main().querySelector('h1')?.textContent).toBe('iOS')
    })

    it('asks for a name and a pattern, and says a wrong one at its field', async () => {
        await open()
        await press('New release type')
        await inDialog('Create')

        expect(dialog()?.textContent).toContain('Give it a name.')
        expect(dialog()?.textContent).toContain('Say which tags are releases')

        await fill('Name', 'Web')
        await fill('Tags that are releases', 'v[0-')

        expect(dialog()?.textContent).toContain('This pattern cannot be used:')
        await inDialog('Create')
        expect(dialog()).toBeTruthy()
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('asks before one that takes every tag', async () => {
        await open()
        await press('New release type')
        await fill('Name', 'All')
        await fill('Tags that are releases', '*')
        await inDialog('Create')

        // `*` stops at a `/`, and the words say so.
        expect(dialog()?.textContent).toContain('This pattern takes every tag that has no /')
        expect(sent('PUT', '/draft')).toHaveLength(0)

        // Another pattern is another question.
        await fill('Tags that are releases', '?*')
        await inDialog('Create')
        expect(sent('PUT', '/draft')).toHaveLength(0)

        await fill('Tags that are releases', '**')
        await inDialog('Create')
        expect(dialog()?.textContent).toContain('This pattern takes every tag, so a tag')

        await inDialog('Create, taking every tag')
        expect(saved()?.releaseTypes[2]?.matching).toEqual({ tagPattern: { value: '**' } })
    })

    it('writes no list of ways where none is ticked', async () => {
        await open()
        await press('New release type')
        await fill('Name', 'Later')
        await fill('Tags that are releases', 'later-*')
        await act(async () => box('CI announces them', dialog() as HTMLElement).click())
        await inDialog('Create')

        expect(saved()?.releaseTypes[2]?.detection).toEqual({})
    })
})

describe('removing a release type', () => {
    it('asks, says that releases stay, and takes the keyboard to the next', async () => {
        await open()
        await press('Remove Release')

        expect(dialog()?.textContent).toContain('Releases already in Grant stay.')
        expect(dialog()?.textContent).not.toContain('cannot be published')
        await inDialog('Remove')

        expect(names()).toEqual(['Mobile'])
        expect(saved()?.releaseTypes).toEqual([mobile])
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Remove Mobile')
    })

    it('says of the last one that a configuration needs one', async () => {
        await open({ ...starter })
        await press('Remove Release')

        expect(dialog()?.textContent).toContain('A configuration cannot be published without a release type.')
        await inDialog('Remove')
        expect(page()).toContain('No release type yet')
        expect(window.document.activeElement?.tagName).toBe('H1')
    })

    it('says of one of two with one id that what names it keeps naming the other', async () => {
        // Named by a rule, which goes on naming the one that stays: nothing keeps the other from going.
        const rules = [{ id: 'hot', name: 'Hot', when: 'true', appliesTo: { releaseTypes: ['mobile'] } }]
        await open({ ...starter, rules, releaseTypes: [mobile, { ...mobile, name: 'Mobile two' }] })
        await press('Remove Mobile')

        expect(dialog()?.textContent).toContain('Another release type has the same ID')
        await inDialog('Remove')
        expect(saved()?.releaseTypes).toEqual([{ ...mobile, name: 'Mobile two' }])
    })

    it('lists what uses it instead, and removes nothing', async () => {
        await open(used)
        await press('Remove Release')

        const said = dialog()?.textContent ?? ''
        expect(dialog()?.querySelector('h2')?.textContent).toBe('Release is still used')
        expect(said).toContain('Action Deploy is offered for it')
        expect(said).toContain('The input Roll back to of action Deploy lists its releases')
        expect(said).toContain('Rule Patches applies to it')
        expect(said).toContain('A card for release.ready is for it')
        expect(said).toContain('Take it out there first')
        expect(button('Remove', dialog() as HTMLElement)).toBeUndefined()

        const links = [...(dialog()?.querySelectorAll('a') ?? [])].map((each) => each.getAttribute('href'))
        expect(links).toContain('/projects/web/configure/actions/deploy?section=availability')
        expect(links).toContain('/projects/web/configure/rules/patch')

        await inDialog('Close')
        expect(names()).toEqual(['Release', 'Mobile'])
    })

    it.each([
        ['the actions', { actions: 'none' }],
        ['where an action is offered', { actions: [{ availability: { releaseTypes: 'release' } }] }],
        ['the filter of an input', { actions: [{ inputs: [{ filter: 7 }] }] }],
        ['what a rule applies to', { rules: [{ appliesTo: 'release' }] }],
        ['the types of a card', { cards: [{ releaseTypes: [1] }] }]
    ])('does not remove it while %s cannot be read', async (_, over) => {
        await open({ ...document_, ...over })
        await press('Remove Release')

        expect(dialog()?.textContent).toContain('Release may still be used')
        expect(dialog()?.textContent).toContain('cannot be read here and may name it')
        expect(button('Remove', dialog() as HTMLElement)).toBeUndefined()
    })
})

describe('the page of a release type', () => {
    it('writes its name and description, and leaves out an emptied description', async () => {
        const stored = published(document_)
        const [, was] = stored.releaseTypes
        await open(stored, '/mobile')

        await fill('Name', 'Phones', main())
        await type(box('Description') as unknown as HTMLTextAreaElement, 'The apps')
        await typed()
        expect(saved()?.releaseTypes[1]).toEqual({ ...was, name: 'Phones', description: 'The apps' })

        await type(box('Description') as unknown as HTMLTextAreaElement, '')
        await typed()
        // Published, the empty description is written: it goes back to that.
        expect(saved()?.releaseTypes[1]).toEqual({ ...was, name: 'Phones' })
    })

    it('keeps the id of one that is published or named', async () => {
        await open(published(document_), '/release')

        expect(box('ID').readOnly).toBe(true)
        expect(page()).toContain('Published, and releases go by it')
    })

    it('keeps the id of one that something names', async () => {
        await open(used, '/release')

        expect(box('ID').readOnly).toBe(true)
        expect(page()).toContain('Something in the configuration names it')
    })

    it('changes the id of one that nothing goes by yet, and stays on its page', async () => {
        await open(document_, '/mobile')
        const id = box('ID')

        await type(id, 'release')
        expect(page()).toContain('Another release type has this ID.')
        await type(id, 'Phones')
        expect(page()).toContain('Use small letters')
        await type(box('ID'), 'phones')
        await act(async () =>
            box('ID').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        )
        await settle()

        expect(saved()?.releaseTypes[1]).toEqual({ ...mobile, id: 'phones' })
        expect(main().querySelector('h1')?.textContent).toBe('Mobile')
        expect(box('ID').value).toBe('phones')
    })

    it('says that there is no such type', async () => {
        await open(document_, '/nope')

        expect(main().querySelector('h1')?.textContent).toBe('No such release type')
        expect(main().querySelector('a')?.getAttribute('href')).toBe('/projects/web/configure/release-types')
    })

    it('cannot be changed while the revision waits for approval', async () => {
        server.draft = { ...draftAt(1, document_), status: 'pending_approval' }
        await render('/projects/web/configure/release-types/mobile')

        expect(box('Name').closest('fieldset')?.disabled).toBe(true)
    })

    it('shows a value of another kind as one set in the JSON', async () => {
        await open({ ...starter, releaseTypes: [{ ...plain, name: 7, description: ['x'] }] }, '/release')

        expect(page()).toContain('Name is written as something else in this draft.')
        expect(page()).toContain('Description is written as something else in this draft.')
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })
})
