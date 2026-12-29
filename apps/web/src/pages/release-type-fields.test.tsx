// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// What a release of a type carries (04 §8.3): its fields, added, set, moved and removed.
import { parseConfig } from '@grantgate/config-model'
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { movedClock } from './conditions.fixtures.tsx'
import {
    asStored,
    draftAt,
    queries,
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
const artifact = { key: 'artifact', label: 'Build', type: 'url', required: true }
const track = { key: 'store_track', label: 'Store track', type: 'enum', options: ['internal'] }
const mobile = {
    id: 'mobile',
    name: 'Mobile',
    detection: { sources: [{ kind: 'api' }] },
    matching: { tagPattern: { value: 'mobile-v*' } },
    fields: [artifact, track]
}
const web = {
    ...mobile,
    id: 'web',
    name: 'Web app',
    fields: [{ key: 'image', label: 'Image', type: 'text' }]
}
const document_ = { ...starter, releaseTypes: [mobile, web] }
const reading = {
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['mobile'], environments: ['production'] },
            executor: { kind: 'manual.checklist' },
            mapping: { url: '{{ release.fields.artifact }}' }
        }
    ],
    rules: [{ id: 'hot', name: 'Hotfixes', when: 'release.fields["artifact"] != ""', then: {} }],
    cards: [{ event: 'release.ready', blocks: [{ text: '{{release . fields . artifact}}' }] }],
    routing: [{ name: 'Internal', when: 'release.fields.store_track == "internal"', channels: [] }],
    variables: [{ key: 'X', value: '{{ release.fields.artifact_name }}' }]
}

const open = async (type: unknown = mobile, over: object = {}) => {
    server.draft = draftAt(1, { ...document_, releaseTypes: [type, web], ...over })
    await render('/projects/web/configure/release-types/mobile')
}
const main = () => window.document.querySelector('main') as HTMLElement
const page = () => main().textContent ?? ''
const rows = () => [...main().querySelectorAll<HTMLElement>('.inputrow')]
const names = () => rows().map((row) => row.querySelector('button.inputrow__name')?.textContent)
const rowOf = (name: string) =>
    rows().find((row) => row.querySelector('.inputrow__name')?.textContent === name)
const button = (label: string, within: ParentNode = main()) =>
    [...within.querySelectorAll('button')].find(
        (each) => (each.getAttribute('aria-label') ?? each.textContent) === label
    )
const click = async (target: HTMLElement | undefined) => {
    if (!target) throw new Error(`Nothing to press in: ${page()}`)
    await act(async () => target.click())
    await settle()
}
const field = <Element extends HTMLElement = HTMLInputElement>(label: string, within: ParentNode) => {
    const found = [...within.querySelectorAll('label')].find((each) => each.textContent === label)
    if (!found?.control) throw new Error(`No field "${label}" in: ${page()}`)
    return found.control as Element
}
const typed = async () => {
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 1500)))
    await settle()
}
const fill = async (label: string, value: string, within: ParentNode) => {
    await type(field<HTMLInputElement | HTMLTextAreaElement>(label, within), value)
    await typed()
}
const enter = async (input: HTMLElement) => {
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    await settle()
}
const choose = async (select: HTMLSelectElement, value: string) => {
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, value)
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}
const saved = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { releaseTypes: any[] } } | undefined)?.document
        .releaseTypes[0].fields

/** Publishes the type as the server stores it, and gives that: what the next draft starts from. */
const publishedAs = (type: unknown) => {
    const document = asStored({ ...document_, releaseTypes: [type, web] })
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }

    return document.releaseTypes[0] as typeof mobile
}

describe('the fields of a release type', () => {
    it('lists each with its type and where it is shown', async () => {
        await open()

        expect(names()).toEqual(['Build', 'Store track'])
        expect(rowOf('Build')?.textContent).toContain('Link · required · on cards')
        expect(rowOf('Store track')?.textContent).toContain('One of a list · on cards')
    })

    it('adds one with a key made from its label, and nothing it need not say', async () => {
        await open()

        const label = field('New field', main())
        await type(label, 'Build!')
        const kinds = field('Its type', main()) as unknown as HTMLSelectElement
        expect([...kinds.options].map((each) => each.value)).toContain('enum')
        await choose(kinds, 'image_ref')
        await enter(label)

        expect(saved()[2]).toEqual({ key: 'build', label: 'Build!', type: 'image_ref' })
        expect(field('New field', main()).value).toBe('')

        await type(label, 'Build')
        await click(button('Add a field'))
        expect(saved()[3]).toEqual({ key: 'build_2', label: 'Build', type: 'image_ref' })
    })

    it('adds none without a label, and takes the keyboard to it', async () => {
        await open()
        await click(button('Add a field'))

        expect(sent('PUT', '/draft')).toHaveLength(0)
        expect(window.document.activeElement).toBe(field('New field', main()))
    })

    it('moves one, and keeps the keyboard on it', async () => {
        await open()
        await click(button('Move Store track up'))

        expect(names()).toEqual(['Store track', 'Build'])
        expect(saved().map((each: { key: string }) => each.key)).toEqual(['store_track', 'artifact'])
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Move Store track down')
    })

    it('sets what a field is, leaving out what goes without saying', async () => {
        await open()
        await click(button('Store track'))
        const row = () => rowOf('Store track') as HTMLElement

        await click(field('A release needs a value', row()))
        await click(field('Show on cards', row()))
        await click(field('Show as a column in the list of releases', row()))
        await fill('Comes from', 'track', row())
        await fill('Default', '{{ release.version.major }}', row())
        await fill('Choices', 'internal\npublic\n', row())
        expect(saved()[1]).toEqual({
            ...track,
            options: ['internal', 'public'],
            required: true,
            showOnCard: false,
            showOnList: true,
            from: 'track',
            default: '{{ release.version.major }}'
        })

        await click(field('A release needs a value', row()))
        await click(field('Show on cards', row()))
        await click(field('Show as a column in the list of releases', row()))
        await fill('Comes from', '', row())
        await fill('Default', '', row())
        await choose(field('Type', row()) as unknown as HTMLSelectElement, 'text')

        expect(saved()[1]).toEqual({ key: 'store_track', label: 'Store track', type: 'text' })
    })

    it('changes the key of one nothing reads, and says what is wrong with one', async () => {
        await open()
        await click(button('Build'))
        const row = rowOf('Build') as HTMLElement
        const key = () => field('Key', row)
        expect(row.textContent).toContain('Conditions and templates read it as release.fields.artifact.')

        await type(key(), 'store_track')
        expect(row.textContent).toContain('Another field of this type has this key.')
        await type(key(), 'constructor')
        expect(row.textContent).toContain('Use small letters')
        await type(key(), 'build_url')
        await enter(key())

        expect(saved()[0]).toEqual({ ...artifact, key: 'build_url' })
    })

    it('keeps the key of one that something reads, and says what reads it', async () => {
        await open(mobile, reading)
        await click(button('Build'))

        expect(field('Key', rowOf('Build') as HTMLElement).readOnly).toBe(true)
        expect(rowOf('Build')?.textContent).toContain(
            'Read by: Action Deploy, rule Hotfixes and the card for release.ready.'
        )
    })

    it('keeps the key of one that is published', async () => {
        await open(publishedAs(mobile))
        await click(button('Build'))

        expect(field('Key', rowOf('Build') as HTMLElement).readOnly).toBe(true)
    })

    it('removes one nothing reads, and goes to the one in its place', async () => {
        await open()
        await click(button('Remove Build'))

        expect(saved()).toEqual([track])
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Remove Store track')

        await click(button('Remove Store track'))
        // No list where nothing was published with one.
        expect(saved()).toBeUndefined()
        expect(window.document.activeElement).toBe(field('New field', main()))
    })

    it('does not remove one that something reads, and says what', async () => {
        await open(mobile, reading)
        await click(button('Remove Store track'))

        expect(rowOf('Store track')?.textContent).toContain(
            'Route Internal reads it. Take it out there first.'
        )
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('removes one read by its key, when asked again, where another type has the key too', async () => {
        const image = { key: 'image', label: 'Image', type: 'text' }
        await open({ ...mobile, fields: [image] }, { variables: [{ value: '{{ release.fields.image }}' }] })
        await click(button('Remove Image'))

        expect(page()).toContain('Another release type has this key')
        await click(button('Remove Image anyway'))

        expect(saved()).toBeUndefined()
    })

    it('opens a row for who may only look, with a form that cannot be changed', async () => {
        server.draft = { ...draftAt(1, document_), status: 'pending_approval' }
        await render('/projects/web/configure/release-types/mobile')
        const name = button('Store track') as HTMLButtonElement

        // A button in a disabled fieldset cannot be pressed, whatever this DOM lets a test do.
        expect(name.closest('fieldset[disabled]')).toBeNull()
        await click(name)

        const choices = field<HTMLTextAreaElement>('Choices', rowOf('Store track') as HTMLElement)
        expect(choices.value).toBe('internal')
        expect(choices.closest('fieldset[disabled]')).toBeTruthy()
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('brings the choices back where a list is made something else and then a list again', async () => {
        await open()
        await click(button('Store track'))
        const select = () => field<HTMLSelectElement>('Type', rowOf('Store track') as HTMLElement)

        await choose(select(), 'image_ref')
        expect(saved()[1]).toEqual({ key: 'store_track', label: 'Store track', type: 'image_ref' })
        // The row closed and opened again does not lose them.
        await click(button('Store track'))
        await click(button('Store track'))
        await choose(select(), 'enum')

        expect(saved()[1]).toEqual(track)
    })

    it('counts a read by `in` as a read', async () => {
        const rules = [{ id: 'r', name: 'R', when: '"store_track" in event.release.fields', then: {} }]
        await open(mobile, { rules })
        await click(button('Remove Store track'))

        expect(rowOf('Store track')?.textContent).toContain('Rule R reads it. Take it out there first.')
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('takes no name, label or description for a read', async () => {
        const words = 'Checks release.fields.store_track'
        await open(mobile, {
            project: { ...starter.project, description: words },
            actions: [
                {
                    id: 'deploy',
                    label: words,
                    description: words,
                    inputs: [{ key: 'a', label: words, options: [{ value: 'a', label: words }] }]
                }
            ],
            rules: [{ id: 'r', name: words, description: words }]
        })
        await click(button('Remove Store track'))

        expect(saved()).toEqual([artifact])
    })

    it('reads a mapping that a workflow input calls by such a name', async () => {
        const actions = [{ id: 'd', label: 'D', mapping: { name: '{{ release.fields.store_track }}' } }]
        await open(mobile, { actions })
        await click(button('Remove Store track'))

        expect(rowOf('Store track')?.textContent).toContain('Action D reads it.')
    })

    it('makes a key without the accents of the label', async () => {
        await open()
        await type(field('New field', main()), 'Résumé')
        await click(button('Add a field'))

        expect(saved()[2]).toEqual({ key: 'resume', label: 'Résumé', type: 'text' })
    })

    const key = (name: string) => field('Key', rowOf(name) as HTMLElement)
    const rename = async (name: string, to: string) => {
        await type(key(name), to)
        await enter(key(name))
    }

    it('leaves the key of a new field free though it is one that was published and removed', async () => {
        const stored = publishedAs(mobile)
        await open({ ...stored, fields: stored.fields.slice(0, 1) })

        // Made with another key and then renamed to it.
        await type(field('New field', main()), 'Notes')
        await click(button('Add a field'))
        await click(button('Notes'))
        await rename('Notes', 'store_track')
        expect(key('Notes').readOnly).toBe(false)
        await click(button('Remove Notes'))

        // Made with that key.
        await type(field('New field', main()), 'Store track')
        await click(button('Add a field'))
        await click(button('Store track'))
        expect(key('Store track').readOnly).toBe(false)
        await rename('Store track', 'track')

        await rename('Store track', 'store_track')
        expect(key('Store track').readOnly).toBe(false)
        expect(saved()[1]?.key).toBe('store_track')
    })

    it.each([
        [
            'added',
            'Notes',
            async () => {
                await type(field('New field', main()), 'Notes')
                await click(button('Add a field'))
                await click(button('Notes'))
            }
        ],
        [
            'renamed',
            'Store track',
            async () => {
                await click(button('Store track'))
                await rename('Store track', 'channel')
            }
        ]
    ])('holds the key of one %s here once that is published under the open page', async (_, name, make) => {
        // Store track is in the draft alone: it can be renamed until someone publishes it.
        const stored = publishedAs({ ...mobile, fields: [artifact] })
        await open({ ...stored, fields: [...stored.fields, track] })
        await make()
        expect(key(name).readOnly).toBe(false)

        // A colleague publishes the draft, and the page reads the published document again.
        publishedAs({ ...stored, fields: saved() })
        await act(async () => void queries.invalidateQueries({ queryKey: ['config'] }))
        await settle()

        expect(key(name).readOnly).toBe(true)
    })

    it('leaves it free where another type explains what reads the key', async () => {
        await open(mobile, { variables: [{ value: '{{ release.fields.image }}' }] })
        await click(button('Store track'))
        await rename('Store track', 'image')

        expect(key('Store track').readOnly).toBe(false)
    })

    it.each([
        ['after it', (published: object, other: object) => [published, other]],
        ['before it', (published: object, other: object) => [other, published]]
    ])('keeps the key of the published one of two, with the other %s', async (_, fields) => {
        const stored = publishedAs(mobile)
        const merged = fields(stored.fields[0] as object, { key: 'artifact', label: 'Copy', type: 'text' })
        await open({ ...stored, fields: merged }, reading)
        await click(button('Build'))
        await click(button('Copy'))

        expect(key('Build').readOnly).toBe(true)
        expect(key('Copy').readOnly).toBe(false)
        // Edited, so that it reads as the published field no longer: the key is still its own.
        await fill('Label', 'Image', rowOf('Build') as HTMLElement)
        expect(key('Image').readOnly).toBe(true)
        expect(key('Copy').readOnly).toBe(false)

        // What reads the key still finds it on the other of the two: neither waits to be removed.
        await click(button('Remove Copy'))
        expect(saved()).toEqual([{ ...stored.fields[0], label: 'Image' }])
    })

    it('comes back to what is published after every switch of a field, and stays publishable', async () => {
        const stored = publishedAs(mobile)
        await open(stored)
        await click(button('Store track'))
        const row = () => rowOf('Store track') as HTMLElement
        const select = () => field<HTMLSelectElement>('Type', row())
        expect(field<HTMLTextAreaElement>('Default', row()).value).toBe('')
        expect(field('Comes from', row()).value).toBe('')

        for (const tick of [
            'A release needs a value',
            'Show on cards',
            'Show as a column in the list of releases'
        ]) {
            await click(field(tick, row()))
            await click(field(tick, row()))
        }
        await choose(select(), 'image_ref')
        await choose(select(), 'enum')
        await fill('Comes from', 'build.track', row())
        await fill('Comes from', '', row())
        await fill('Default', 'internal', row())
        await fill('Default', '', row())

        expect(saved()).toEqual(stored.fields)
        const after = { ...document_, releaseTypes: [{ ...stored, fields: saved() }, web] }
        expect(parseConfig(after).issues).toEqual([])
    })

    it('does not break on choices with a stray space, or on values that cannot be printed', async () => {
        const odd = { toString: 1 }
        await open({
            ...mobile,
            fields: [
                { ...track, options: ['a ', ''] },
                { key: odd, label: odd, type: odd }
            ]
        })
        await click(button('Store track'))

        expect(names()).toEqual(['Store track', 'Unnamed'])
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('leaves what it cannot show as it is', async () => {
        await open({ ...mobile, fields: 'none' })
        expect(page()).toContain('What a release carries is written as something else in this draft.')

        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('shows a field of another shape without breaking', async () => {
        await open({ ...mobile, fields: [{ key: 7, type: 'blob', label: ['x'], from: 2, default: {} }] })
        await click(button('x') ?? (main().querySelector('button.inputrow__name') as HTMLButtonElement))

        expect(page()).toContain('Label is written as something else in this draft.')
        expect(page()).toContain('Comes from is written as something else in this draft.')
        expect(page()).toContain('Default is written as something else in this draft.')
    })

    it('can only be looked at while the revision waits', async () => {
        server.draft = { ...draftAt(1, document_), status: 'pending_approval' }
        await render('/projects/web/configure/release-types/mobile')

        expect(button('Remove Build')).toBeUndefined()
        expect(button('Add a field')).toBeUndefined()
    })

    it('is said in Thai', async () => {
        await chooseLocale('th', false)
        await open(mobile, reading)
        await click(button('ลบ Store track'))

        expect(page()).toContain('Route Internal อ่านค่านี้อยู่')
        await chooseLocale('en', false)
    })
})
