// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// The page of one rule (04 §11.2) and the dialog that makes one, against a scripted server.
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { DraftSaver, TYPING_MS } from '../draft-saver.ts'
import {
    draftAt,
    press,
    refetchDraft,
    render,
    scriptedPages,
    server,
    settle,
    type,
    waitInAct
} from './project-pages.fixtures.tsx'
import {
    box,
    choose,
    control,
    document_,
    leave,
    main,
    open,
    page,
    patch,
    published,
    saved,
    sentence,
    tick
} from './rule.fixtures.tsx'

scriptedPages()

describe('the page of a rule', () => {
    it('says the rule and holds what it is made of', async () => {
        await open()

        expect(main().querySelector('h1')?.textContent).toBe('Patch releases')
        expect(sentence()).toBe('When patch is 0, recommend Deploy and warn on Roll back.')
        expect(box('Expression').value).toBe('release.version.patch == 0')
        expect(box('Reason, as people read it').value).toBe('A patch of 0.')
        expect(control<HTMLSelectElement>('Recommend').value).toBe('deploy')
        expect(page()).toContain('This rule can also warn on Roll back.')
    })

    it('writes what is typed and chosen, and keeps what it has no field for', async () => {
        await open()

        await type(box('Name') as unknown as HTMLInputElement, 'New runtime')
        await type(box('Expression'), 'release.version.minor == 0')
        await choose(control<HTMLSelectElement>('Recommend'), 'back')
        // What is typed is saved once it stops.
        await waitInAct(() => new Promise((resolve) => setTimeout(resolve, TYPING_MS + 100)))
        await settle()

        expect(saved()?.[0]).toEqual({
            ...patch,
            name: 'New runtime',
            when: 'release.version.minor == 0',
            then: { recommend: 'back', warn: ['back'] }
        })
        expect(sentence()).toContain('When minor is 0')
    })

    it('writes where it applies, and leaves it out again when nothing is ticked', async () => {
        published(document_)
        await open()

        await tick('Production')
        expect(saved()?.[0]?.appliesTo).toEqual({ environments: ['production'] })
        expect(sentence()).toContain('In Production, when patch is 0')

        await tick('Production')
        expect(saved()?.[0]).not.toHaveProperty('appliesTo')
    })

    it('takes Nothing out as a key, and leaves no empty list behind', async () => {
        published(document_)
        await open()

        await choose(control<HTMLSelectElement>('Recommend'), '')
        expect(saved()?.[0]?.then).toEqual({ warn: ['back'] })
        await choose(control<HTMLSelectElement>('Recommend'), 'deploy')
        await tick('Release')
        await tick('Release')

        expect(saved()?.[0]).toEqual(patch)
    })

    it('says what is wrong with a rule that no field shows', async () => {
        await open({ ...document_, rules: [{ ...patch, extra: 1 }] })

        const listed = [...main().querySelectorAll('.fault')].filter((each) => !each.closest('.phone-only'))
        expect(listed.map((each) => each.textContent).join()).toContain('extra')
    })

    it('says of two rules with one id that they have it, and opens the one asked for', async () => {
        await open({ ...document_, rules: [patch, { ...patch, name: 'The other' }] })

        expect(page()).toContain('2 rules have this id.')
        expect(main().querySelector('h1')?.textContent).toBe('Patch releases')
    })

    it('leaves a value it cannot write as it is', async () => {
        await open({ ...document_, rules: [{ ...patch, name: 7, when: true, reason: [], then: 'x' }] })

        expect(page()).toContain('The name cannot be changed here.')
        expect(page()).toContain('The condition cannot be changed here.')
        expect(page()).toContain('The reason cannot be changed here.')
        expect(page()).toContain('What it does cannot be changed here.')
    })

    it('says why an edit was not taken', async () => {
        await open()
        const refusing = vi
            .spyOn(DraftSaver.prototype, 'edit')
            .mockReturnValue('The draft is being read again.')

        await choose(control<HTMLSelectElement>('Recommend'), 'back')
        refusing.mockRestore()

        expect(page()).toContain('The draft is being read again.')
        expect(saved()).toBeUndefined()
    })

    it('says that rules which are no list cannot be shown', async () => {
        await open({ ...document_, rules: { patch } })

        expect(page()).toContain('The rules in the draft are not a list the builder can show.')
    })

    it('changes the id once the field is left, and follows the rule to its new address', async () => {
        const router = await open()
        const id = box('ID') as unknown as HTMLInputElement

        await type(id, 'runtime')
        await leave(id)

        expect(saved()?.[0]?.id).toBe('runtime')
        expect(router.state.location.pathname).toBe('/projects/web/configure/rules/runtime')
        expect(main().querySelector('h1')?.textContent).toBe('Patch releases')
    })

    it('keeps the id of a rule that is published', async () => {
        published(document_)
        await open()

        expect((box('ID') as unknown as HTMLInputElement).readOnly).toBe(true)
        expect(page()).toContain('It stays once published.')
    })

    it('says so when someone else removes the rule', async () => {
        await open()
        server.draft = draftAt(2, { ...document_, rules: [] })
        await refetchDraft()

        expect(page()).toContain('This rule is not in the draft any more')
    })

    it('changes nothing for someone who may only look', async () => {
        server.permissions = []
        published(document_)
        await render('/projects/web/configure/rules/patch')

        expect(main().querySelector<HTMLFieldSetElement>('.ruleform')?.disabled).toBe(true)
    })

    it('says that a rule of the address is not there', async () => {
        await open(document_, '/projects/web/configure/rules/gone')

        expect(page()).toContain('No such rule')
        expect(page()).toContain('This rule is not in the draft.')
    })
})

describe('new rule', () => {
    const create = async () => {
        await press('New rule')
        const dialog = window.document.querySelector('dialog') as HTMLDialogElement
        return {
            dialog,
            submit: async () => {
                const made = [...dialog.querySelectorAll('button')].find(
                    (each) => each.textContent === 'Create'
                )
                await act(async () => made?.click())
                await settle()
            }
        }
    }

    it('asks for a name, adds the rule last and opens its page', async () => {
        server.draft = draftAt(1, document_)
        const router = await render('/projects/web/configure/rules')
        const { dialog, submit } = await create()

        await submit()
        expect(dialog.textContent).toContain('Give the rule a name.')

        await type(dialog.querySelector('input') as HTMLInputElement, 'Patch')
        await act(async () => dialog.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]?.click())
        const made = [...dialog.querySelectorAll('button')].find((each) => each.textContent === 'Create')
        // Pressed twice, as a double click does.
        await act(async () => made?.click())
        await act(async () => made?.click())
        await settle()
        expect(saved()).toHaveLength(2)

        expect(saved()?.[1]).toEqual({
            id: 'patch-2',
            name: 'Patch',
            when: 'release.version.patch == 0',
            then: {},
            reason: ''
        })
        expect(router.state.location.pathname).toBe('/projects/web/configure/rules/patch-2')
        expect(sentence()).toBe('When patch is 0, do nothing yet.')
    })
})
