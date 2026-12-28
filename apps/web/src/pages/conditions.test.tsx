// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// The condition of a rule as rows (04 §11.2), against a scripted server.
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { field, holding, movedClock, radio, rows, value, written } from './conditions.fixtures.tsx'
import {
    draftAt,
    press,
    refetchDraft,
    scriptedPages,
    sent,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'
import {
    box,
    choose,
    document_,
    main,
    open,
    page,
    patch,
    published,
    sentence,
    tab,
    tick
} from './rule.fixtures.tsx'

scriptedPages()
movedClock()

describe('a condition as rows', () => {
    it('shows the rows of an expression and writes what is changed in them', async () => {
        await holding('release.version.patch == 0')

        expect(radio('Conditions')?.checked).toBe(true)
        expect(field('What condition 1 looks at').value).toBe('release.version.patch')
        expect(field('How condition 1 compares').value).toBe('is')
        expect(value(1).value).toBe('0')

        await type(value(1), '2')
        await choose(field('How condition 1 compares'), 'above')

        expect(await written()).toBe('release.version.patch != null && release.version.patch > 2')
        expect(sentence()).toContain('When patch is above 2')
    })

    it('adds a row, saves nothing until it says something, and joins the rows either way', async () => {
        await holding('release.version.patch == 0')

        await press('Condition')
        expect(document.activeElement).toBe(field('What condition 2 looks at'))
        await choose(field('What condition 2 looks at'), 'release.type')
        expect(page()).toContain('Not saved: finish condition 2 first.')
        expect(value(2).getAttribute('aria-invalid')).toBe('true')
        expect(sent('PUT', '/draft')).toEqual([])

        await choose(field('Value of condition 2'), 'release')
        expect(await written()).toBe('release.version.patch == 0 && release.type == "release"')

        await choose(field('How conditions join'), 'any')
        expect(await written()).toBe('release.version.patch == 0 || release.type == "release"')
        expect(rows()[1]?.textContent).toContain('or')
    })

    it('takes a row away, and says what no row at all means', async () => {
        await holding('release.version.patch == 0 && release.version.minor == 1')

        await act(async () => field<HTMLButtonElement>('Remove condition 1').click())
        await settle()
        expect(await written()).toBe('release.version.minor == 1')
        expect(document.activeElement).toBe(field('Remove condition 1'))

        await act(async () => field<HTMLButtonElement>('Remove condition 1').click())
        await settle()
        expect(await written()).toBe('')
        expect(page()).toContain('Add a condition, or choose every release.')
    })

    it('holds for every release only when that is chosen', async () => {
        await holding('')
        await press('Condition')
        await act(async () => field<HTMLButtonElement>('Remove condition 1').click())
        await settle()
        expect(sent('PUT', '/draft')).toEqual([])

        await press('Every release')

        expect(await written()).toBe('true')
        expect(page()).toContain('Every release: the rule holds for all of them.')
        await press('Condition')
        await act(async () => field<HTMLButtonElement>('Remove condition 1').click())
        await settle()
        expect(await written()).toBe('true')
    })

    it('writes a row without its test behind one that rows can read', async () => {
        await holding('release.version.major > 2')

        await press('Condition')
        await type(value(2), '0')

        expect(await written()).toBe(
            'release.version.major != null && release.version.major > 2 && release.version.patch == 0'
        )
        expect(page()).not.toContain('cannot be judged.')
        expect(radio('Conditions')?.disabled).toBe(false)
    })

    it('takes several values, ticked or one to a line, and keeps the one there was', async () => {
        await holding('release.type == "release"')

        await choose(field('How condition 1 compares'), 'one_of')
        expect(await written()).toBe('release.type in ["release"]')
        await tick('Release')
        expect(page()).toContain('Not saved: finish condition 1 first.')
        expect(await written()).toBe('release.type in ["release"]')

        await choose(field('What condition 1 looks at'), 'release.commit.branch')
        await choose(field('How condition 1 compares'), 'one_of')
        await type(field<HTMLTextAreaElement>('Value of condition 1'), 'main\n\nnext, please\n')

        expect(await written()).toBe('release.commit.branch in ["main", "next, please"]')
        await choose(field('How condition 1 compares'), 'is')
        expect(await written()).toBe('release.commit.branch == "main"')
    })

    it('asks whether an environment is protected with no value', async () => {
        await holding('release.version.patch == 0')

        await choose(field('What condition 1 looks at'), 'environment.protected')

        expect(await written()).toBe('environment != null && environment.protected')
        expect(main().querySelector('[aria-label="Value of condition 1"]')).toBeNull()
    })

    it('offers the test for a missing value where a row written by hand has none', async () => {
        await holding('release.version.major > 2')

        expect(page()).toContain('Where there is no version, this cannot be judged.')
        await press('Add the test for a missing value')

        expect(await written()).toBe('release.version.major != null && release.version.major > 2')
        expect(page()).not.toContain('cannot be judged.')
    })

    it.each([
        ['size(release.authors) > 1', 'such as a function'],
        ['release.version.patch == 0 // later', 'It has a comment'],
        [
            'release.version.patch == 0 && (release.version.major == 1 || release.version.minor == 2)',
            'brackets'
        ],
        ['release.name == "x"', 'It reads release.name'],
        ['release.version.patch ==', 'It has a mistake'],
        ['release.commit.branch == ""', 'a box here cannot hold']
    ])('keeps %s as an expression, and says why', async (when, why) => {
        await holding(when)

        expect(box('Expression').value).toBe(when)
        expect(radio('Conditions')?.disabled).toBe(true)
        expect(page().replaceAll('`', '')).toContain(why)
    })

    it('does not turn into rows while the expression is typed', async () => {
        await holding('size(release.authors) > 1')

        await type(box('Expression'), 'release.version.patch == 3')

        expect(box('Expression').value).toBe('release.version.patch == 3')
        expect(radio('Conditions')?.disabled).toBe(false)
        await tab('Conditions')
        expect(value(1).value).toBe('3')
    })

    it('keeps a row that is not filled in while the expression is looked at', async () => {
        await holding('release.version.patch == 0')
        await press('Condition')

        await tab('Expression')
        expect(box('Expression').value).toBe('release.version.patch == 0')
        await tab('Conditions')

        expect(rows()).toHaveLength(2)
    })

    it('leaves the keyboard on what is there once a button has taken itself away', async () => {
        await holding('release.version.major > 2')
        await press('Add the test for a missing value')
        expect(document.activeElement).toBe(field('What condition 1 looks at'))

        await act(async () => field<HTMLButtonElement>('Remove condition 1').click())
        await settle()
        await press('Every release')

        expect(document.activeElement?.textContent).toBe('Condition')
    })

    it.each([
        ['environment.id', { environments: [] }, 'The project has no environment yet'],
        ['release.type', { releaseTypes: [] }, 'The project has no release type yet']
    ])('says where to add what a row about %s needs', async (asked, without, words) => {
        await open({ ...document_, ...without, rules: [{ ...patch, when: '' }] })
        await press('Condition')

        await choose(field('What condition 1 looks at'), asked)

        expect(page()).toContain(words)
        expect(page()).not.toContain('Give it a value.')
    })

    it('reads the rows again when someone else changes the condition', async () => {
        await holding('release.version.patch == 0')

        server.draft = draftAt(2, { ...document_, rules: [{ ...patch, when: 'release.version.minor == 4' }] })
        await refetchDraft()

        expect(field('What condition 1 looks at').value).toBe('release.version.minor')
        expect(value(1).value).toBe('4')
    })

    it('starts a new rule with no row, and can hold it for every release', async () => {
        await holding('')

        expect(page()).toContain('No condition yet.')
        await press('Condition')
        await type(value(1), 'x')
        expect(page()).toContain('Write a whole number, 0 or more.')
        await type(value(1), '1')

        expect(await written()).toBe('release.version.patch == 1')
    })

    it('can be read either way by someone who may only look, and not changed', async () => {
        server.permissions = []
        published({ ...document_, rules: [patch] })
        await holding('release.version.patch == 0')

        expect(value(1).closest('fieldset[disabled]')).not.toBeNull()
        expect(radio('Expression')?.closest('fieldset[disabled]')).toBeNull()
        await tab('Expression')
        expect(box('Expression').value).toBe('release.version.patch == 0')
    })
})
