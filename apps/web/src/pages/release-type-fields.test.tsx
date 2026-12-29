// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// What a release of a type carries (04 §8.3): its fields, added, set, moved and removed.
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { movedClock } from './conditions.fixtures.tsx'
import { draftAt, render, scriptedPages, sent, server, settle, type } from './project-pages.fixtures.tsx'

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
const names = () => rows().map((row) => row.querySelector('.inputrow__name')?.textContent)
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
        expect([...kinds.options].map((each) => each.value)).not.toContain('enum')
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

    it('removes one of two with one key without asking: the other stays for what reads it', async () => {
        const copy = { key: 'artifact', label: 'Copy', type: 'text' }
        await open({ ...mobile, fields: [artifact, copy] }, reading)
        await click(button('Remove Copy'))

        expect(saved()).toEqual([artifact])
    })

    it('does not break on names and keys that cannot be printed', async () => {
        const odd = { toString: 1 }
        await open({ ...mobile, fields: [track, { key: odd, label: odd, type: odd }] })

        expect(names()).toEqual(['Store track', 'Unnamed'])
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('leaves what it cannot show as it is', async () => {
        await open({ ...mobile, fields: 'none' })
        expect(page()).toContain('What a release carries is written as something else in this draft.')

        expect(sent('PUT', '/draft')).toHaveLength(0)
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
