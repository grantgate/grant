// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// The list of a project's rules (04 §11.1) against a scripted server.
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { DraftSaver } from '../draft-saver.ts'
import { draftAt, render, scriptedPages, sent, server, settle } from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const actions = [
    {
        id: 'deploy',
        label: 'Deploy',
        availability: { releaseTypes: ['release'], environments: ['production'] },
        executor: { kind: 'manual.checklist' }
    }
]
const rule = (id: string, name: string, over: Record<string, unknown> = {}) => ({
    id,
    name,
    when: 'release.version.patch == 0',
    then: { recommend: 'deploy' },
    reason: `Why ${name}.`,
    ...over
})
const patch = rule('patch', 'Patch releases')
const careful = rule('careful', 'Careful at night', {
    when: 'timeOfDay(now, "UTC") > "20:00"',
    then: { warn: ['deploy'] }
})
const last = rule('last', 'Everything else', { when: 'true' })
const document_ = { ...starter, actions, rules: [patch, careful, last] }
const published = (document: unknown) => {
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}
const open = async (document: unknown = document_) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/rules')
}

const rows = () => [...window.document.querySelectorAll('.rulerow')]
const names = () => rows().map((row) => row.querySelector('h2')?.textContent)
const row = (name: string) =>
    rows().find((each) => each.querySelector('h2')?.textContent === name)?.textContent ?? ''
const button = (label: string) =>
    window.document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
const press = async (target: HTMLButtonElement | null | undefined) => {
    if (!target) throw new Error(`No such button in: ${window.document.body.textContent}`)
    await act(async () => target.click())
    await settle()
}
const inDialog = (label: string) =>
    press(
        [...(window.document.querySelector('dialog')?.querySelectorAll('button') ?? [])].find(
            (each) => each.textContent === label
        )
    )
const saved = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { rules: { id: string }[] } } | undefined)?.document
        .rules
const said = () => window.document.querySelector('[role="status"].sr-only')?.textContent
const page = () => window.document.querySelector('main')?.textContent ?? ''

describe('the list of rules', () => {
    it('lists them in the order that decides, each as a sentence with its reason', async () => {
        await open()

        expect(names()).toEqual(['Patch releases', 'Careful at night', 'Everything else'])
        expect(row('Patch releases')).toContain('When patch is 0, recommend Deploy.')
        expect(row('Patch releases')).toContain('“Why Patch releases.”')
        expect(row('Careful at night')).toContain('When timeOfDay(now, "UTC") > "20:00", warn on Deploy.')
        expect(row('Everything else')).toContain('On every release, recommend Deploy.')
        expect(page()).toContain('the first rule that matches and recommends decides, for each environment')
        expect(page()).toContain('Where its action cannot be run there, nothing is recommended.')
    })

    it('marks what is not as published, and counts what is wrong', async () => {
        published({ ...document_, rules: [patch, { ...careful, reason: 'Before.' }] })
        await open({ ...document_, rules: [patch, careful, rule('new', 'Unfinished', { reason: '' })] })

        expect(row('Patch releases')).not.toContain('New')
        expect(row('Careful at night')).toContain('Changed')
        expect(row('Unfinished')).toContain('New')
        expect(row('Unfinished')).toContain('1 to fix')
    })

    it('moves a rule, keeps the keyboard on it and says where it went', async () => {
        await open()

        expect(button('Move Patch releases up')?.disabled).toBe(true)
        expect(button('Move Everything else down')?.disabled).toBe(true)

        await press(button('Move Everything else up'))

        expect(names()).toEqual(['Patch releases', 'Everything else', 'Careful at night'])
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Move Everything else up')
        expect(said()).toBe('Moved Everything else to position 2.')
        expect(saved()?.map(({ id }) => id)).toEqual(['patch', 'last', 'careful'])

        await press(button('Move Everything else up'))

        // At the top, the button that was pressed is off.
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Move Everything else down')
        expect(said()).toBe('Moved Everything else to position 1.')
    })

    it('says a second line where a missing value would hold a button back', async () => {
        const held = { when: 'release.version.patch > 0', then: { disable: ['deploy'] } }
        await open({ ...starter, actions, rules: [rule('held', 'Held', held)] })

        expect(row('Held')).toContain('Also where there is no version: the condition cannot be judged there.')
    })

    it('does not say a rule moved that the draft did not take', async () => {
        await open()
        const refusing = vi
            .spyOn(DraftSaver.prototype, 'edit')
            .mockReturnValue('The draft is being read again.')

        await press(button('Move Everything else up'))
        refusing.mockRestore()

        expect(page()).toContain('The draft is being read again.')
        expect(said()).toBe('')
        expect(names()).toEqual(['Patch releases', 'Careful at night', 'Everything else'])
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('offers nothing to change to someone who may only look', async () => {
        server.permissions = []
        published(document_)
        await render('/projects/web/configure/rules')

        expect(names()).toHaveLength(3)
        expect(rows().flatMap((each) => [...each.querySelectorAll('button')])).toEqual([])
        expect(page()).not.toContain('A rule is written')
        expect(page()).not.toContain('wider screen')
    })

    it('asks before deleting, and keeps the keyboard in the list', async () => {
        await open()
        await press(button('Delete Careful at night'))
        expect(window.document.querySelector('dialog')?.textContent).toContain('Delete “Careful at night”?')

        await inDialog('Cancel')
        expect(names()).toHaveLength(3)
        expect(sent('PUT', '/draft')).toEqual([])

        await press(button('Delete Careful at night'))
        await inDialog('Delete')

        expect(names()).toEqual(['Patch releases', 'Everything else'])
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Delete Everything else')
        expect(saved()?.map(({ id }) => id)).toEqual(['patch', 'last'])
    })

    it('says what rules are for when there is none', async () => {
        await open(starter)

        expect(page()).toContain('No rule yet')
        expect(rows()).toEqual([])
    })

    it('does not show as none what it cannot read', async () => {
        await open({ ...starter, rules: { patch } })

        expect(page()).toContain('The rules in the draft are not a list the builder can show.')
        expect(page()).not.toContain('No rule yet')
    })
})
