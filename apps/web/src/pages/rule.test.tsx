// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// The page of one rule (04 §11.2) and the dialog that makes one, against a scripted server.
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DraftSaver, TYPING_MS } from '../draft-saver.ts'
import { chooseLocale } from '../i18n.ts'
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
    answer,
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
    tab,
    tick
} from './rule.fixtures.tsx'

scriptedPages()

/** The boxes of the list under a heading. */
const list = (legend: string) => {
    const found = [...main().querySelectorAll('fieldset.control')].find(
        (each) => each.querySelector('legend')?.textContent === legend
    )
    if (!found) throw new Error(`No list "${legend}" in: ${page()}`)
    return [...found.querySelectorAll<HTMLInputElement>('input')]
}
const ticked = (legend: string) =>
    list(legend)
        .filter((input) => input.checked)
        .map((input) => input.closest('label')?.textContent)
const turn = async (legend: string, name: string) => {
    const input = list(legend).find((each) => each.closest('label')?.textContent === name)
    if (!input) throw new Error(`No box "${name}" under "${legend}"`)
    await act(async () => input.click())
    await settle()
}

describe('the page of a rule in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says the rule, its fields and its condition rows in Thai', async () => {
        await chooseLocale('th')
        await open()

        expect(main().querySelector('h1')?.textContent).toBe('Patch releases')
        expect(sentence()).toContain('เมื่อ เลข patch เป็น 0 แนะนำ Deploy')
        expect(page()).toContain('เฉพาะ Release ชนิดเหล่านี้')
        expect(page()).toContain('เฉพาะใน Environment เหล่านี้')
        expect(main().querySelector('[aria-label="สิ่งที่เงื่อนไขที่ 1 ดู"]')).not.toBeNull()
    })

    it('re-translates the sentence and the rows after a language switch', async () => {
        await chooseLocale('en', false)
        await open()
        expect(sentence()).toContain('When patch is 0, recommend Deploy and warn on Roll back.')

        await chooseLocale('th')
        await settle()

        expect(sentence()).toContain('เมื่อ เลข patch เป็น 0 แนะนำ Deploy')
        expect(main().querySelector('[aria-label="สิ่งที่เงื่อนไขที่ 1 ดู"]')).not.toBeNull()
    })
})

describe('the page of a rule in Thai, after a check', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    // What the page says of a condition that is not written yet is in its language already.
    it('marks no English on what the page says itself', async () => {
        await chooseLocale('th')
        await open({ ...document_, rules: [{ ...patch, when: '' }] })

        const faults = [...main().querySelectorAll('.fault')]
        expect(faults).not.toEqual([])
        expect(faults.flatMap((each) => [...each.querySelectorAll('[lang="en"]')])).toEqual([])
    })

    it('says the warnings of a test in the language shown', async () => {
        server.ruleTest = () =>
            answer(200, {
                rules: [],
                releases: [],
                warnings: ['The project is archived.'],
                warningWords: [{ id: 'project.archived.rules_test' }]
            })
        await open()
        await waitInAct(() => new Promise((resolve) => setTimeout(resolve, TYPING_MS + 100)))
        await settle()
        await chooseLocale('th')
        await settle()

        expect(page()).toContain('โปรเจกต์นี้ Archive อยู่')
        expect(page()).not.toContain('The project is archived.')
    })

    // The list a narrow screen shows is put together from what the fields say.
    it('says what the server names, on a narrow screen too', async () => {
        server.check = {
            valid: false,
            errors: [
                {
                    code: 'CFG-102',
                    severity: 'error',
                    path: 'rules[patch].name',
                    pointer: ['rules', 0, 'name'],
                    message: 'Missing required field',
                    words: { id: 'CFG-102.required' }
                }
            ],
            warnings: []
        }
        await open()
        await press('Check')
        await chooseLocale('th')
        await settle()

        const narrow = [...main().querySelectorAll('.phone-only')].map((each) => each.textContent).join()
        expect(narrow).toContain('ยังไม่ได้ใส่ค่าที่ต้องมี')
        expect(narrow).not.toContain('Missing required')
    })
})

describe('the page of a rule', () => {
    it('says the rule and holds what it is made of', async () => {
        await open()
        await tab('Expression')

        expect(main().querySelector('h1')?.textContent).toBe('Patch releases')
        expect(sentence()).toBe('When patch is 0, recommend Deploy and warn on Roll back.')
        expect(box('Expression').value).toBe('release.version.patch == 0')
        expect(box('Reason, as people read it').value).toBe('A patch of 0.')
        expect(control<HTMLSelectElement>('Recommend').value).toBe('deploy')
        expect(ticked('Warn on')).toEqual(['Roll back'])
        expect(ticked('Hold back')).toEqual([])
    })

    it('writes what is typed and chosen, and keeps what it has no field for', async () => {
        await open()
        await tab('Expression')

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

    it('says for each outcome which actions it names, and leaves out a list that is empty', async () => {
        published(document_)
        await open()

        await turn('Hold back', 'Deploy')
        await turn('Require approval for', 'Roll back')
        expect(saved()?.[0]?.then).toEqual({ ...patch.then, disable: ['deploy'], requireApproval: ['back'] })
        expect(sentence()).toContain('hold back Deploy and require approval for Roll back')

        await turn('Hold back', 'Deploy')
        await turn('Require approval for', 'Roll back')
        expect(saved()?.[0]?.then).toEqual(patch.then)
    })

    it('shows an action that is not there until it is unticked, and writes no list over what is none', async () => {
        const odd = { ...patch, then: { recommend: 'gone', hide: ['lost'], warn: 'back' } }
        await open({ ...document_, rules: [odd] })

        expect(control<HTMLSelectElement>('Recommend').value).toBe('gone')
        expect(ticked('Hide')).toEqual(['missing: lost'])
        expect(page()).toContain('What it says to warn on cannot be changed here.')

        await turn('Hide', 'missing: lost')
        expect(saved()?.[0]?.then).toEqual({ recommend: 'gone', warn: 'back' })
    })

    it('keeps an emptied list that is published as one, and makes `then` where there was none', async () => {
        published(document_)
        await open()

        await turn('Warn on', 'Roll back')
        expect(saved()?.[0]?.then).toEqual({ recommend: 'deploy', warn: [] })

        const { then, ...bare } = patch
        server.draft = draftAt(9, { ...document_, rules: [bare] })
        await refetchDraft()
        await turn('Hide', 'Deploy')

        expect(saved()?.[0]?.then).toEqual({ hide: ['deploy'] })
    })

    it('offers each action once, in the order the actions are shown, and none without an id', async () => {
        const [deploy, back] = document_.actions
        const nameless = { ...back, id: undefined, label: 'Nameless' }
        const actions = [{ ...back, order: 2 }, { ...deploy, order: 1 }, { ...deploy, order: 3 }, nameless]
        await open({ ...document_, actions })

        const names = list('Warn on').map((input) => input.closest('label')?.textContent)
        expect(names).toEqual(['Deploy', 'Roll back'])
        const offered = [...control<HTMLSelectElement>('Recommend').options].map((each) => each.textContent)
        expect(offered).toEqual(['Nothing', 'Deploy', 'Roll back'])
    })

    it('leads to the Actions page where the project has no action', async () => {
        await open({ ...document_, actions: [], rules: [{ ...patch, then: { warn: ['gone'] } }] })

        expect(page()).toContain('The project has no action yet')
        expect(main().querySelector('a[href="/projects/web/configure/actions"]')?.textContent).toBe(
            'the Actions page'
        )
        expect(ticked('Warn on')).toEqual(['missing: gone'])
        expect(page()).not.toContain('Hold back')
    })

    it('leaves alone a recommendation or a scope of another kind', async () => {
        const odd = { ...patch, appliesTo: { releaseTypes: 'release' }, then: { recommend: ['deploy'] } }
        await open({ ...document_, rules: [odd] })

        expect(page()).toContain('What it recommends cannot be changed here.')
        expect(page()).toContain('Where it applies cannot be changed here.')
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
        const refusing = vi.spyOn(DraftSaver.prototype, 'edit').mockReturnValue('draft.readingAgain')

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

        const parts = [...main().querySelectorAll<HTMLFieldSetElement>('.ruleform__part')]
        expect(parts.map((each) => each.disabled)).toEqual([true, true, true])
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
