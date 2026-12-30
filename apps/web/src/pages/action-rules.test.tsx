// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// The rules that name an action, on its page, and the way to a new one.
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import {
    draftAt,
    press,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type,
    waitInAct
} from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const action = (id: string, label: string, over: Record<string, unknown> = {}) => ({
    id,
    label,
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'manual.checklist', config: {} },
    ...over
})
const actions = [action('deploy', 'Deploy'), action('back', 'Roll back')]
const rule = (id: string, name: string, then: Record<string, unknown>, when = '') => ({
    id,
    name,
    when,
    then,
    reason: 'Said why.'
})
const rules = [
    rule('patch', 'Patch releases', { recommend: 'deploy' }, 'release.version.patch == 0'),
    rule('other', 'Not of this action', { warn: ['back'] }),
    rule('hold', 'Hold on hotfixes', { disable: ['deploy', 'back'] })
]
const document_ = (over: Record<string, unknown> = {}) => ({
    ...starter,
    environments: [{ id: 'production', name: 'Production', color: 'orange' }],
    actions,
    rules,
    ...over
})

const open = async (document: unknown = document_()) => {
    server.draft = draftAt(1, document)
    const router = await render('/projects/web/configure/actions/deploy?section=rules')
    await settle()
    return router
}

const section = () => document.getElementById('section-rules') as HTMLElement
const line = () => section().querySelector('.fold__line')?.textContent
const items = () => [...section().querySelectorAll('li')]
const links = () => items().map((item) => item.querySelector('a'))
const click = async (node: Element | null | undefined) => {
    await act(async () => (node as HTMLElement).click())
    await settle()
}
const choose = async (value: string) => {
    const select = section().querySelector('select') as HTMLSelectElement
    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
}
const create = async (name: string) => {
    const dialog = document.querySelector('dialog') as HTMLDialogElement
    await type(dialog.querySelector('input') as HTMLInputElement, name)
    await click([...dialog.querySelectorAll('button')].find((each) => each.textContent === 'Create'))
}
const made = () => {
    const body = sent('PUT', '/draft').at(-1)?.body as { document: { rules: unknown[] } } | undefined
    return body?.document.rules.at(-1)
}

describe('the rules that name an action', () => {
    it('lists them in the order they are read, each as its sentence, leading to its page', async () => {
        await open()

        expect(links().map((link) => [link?.textContent, link?.getAttribute('href')])).toEqual([
            ['Patch releases', '/projects/web/configure/rules/patch'],
            ['Hold on hotfixes', '/projects/web/configure/rules/hold']
        ])
        expect(items()[0]?.textContent).toContain('When patch is 0, recommend Deploy.')
        expect(items()[1]?.textContent).toContain('hold back Deploy and Roll back.')
        expect(line()).toBe('2 rules name it')
        expect(section().textContent).not.toContain('For now this is changed')
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('says where a rule also applies for want of something to read', async () => {
        const held = rule('old', 'Old majors', { hide: ['deploy'] }, 'release.version.major < 2')

        await open(document_({ rules: [held] }))

        expect(items()[0]?.textContent).toContain('Also where there is no version')
    })

    it('says where a declared field is missing on the action page', async () => {
        const first = starter.releaseTypes[0]
        const held = rule('old', 'Old builds', { disable: ['deploy'] }, 'release.fields.build > 2')
        await open(
            document_({
                releaseTypes: [{ ...first, fields: [{ key: 'build', label: 'Build', type: 'number' }] }],
                rules: [held]
            })
        )

        expect(items()[0]?.textContent).toContain('Also where there is no Build')
    })

    it('goes to the page of the rule pressed', async () => {
        const router = await open()

        await click(links()[1])

        expect(router.state.location.pathname).toBe('/projects/web/configure/rules/hold')
    })

    it('says which of two with one id a link is of', async () => {
        const twins = [rule('patch', 'One', { warn: ['deploy'] }), rule('patch', 'Two', { warn: ['deploy'] })]

        await open(document_({ rules: twins }))

        const [first, second] = links().map((link) => link?.getAttribute('href'))
        expect(first).toContain('/rules/patch?at=')
        expect(first).not.toBe(second)
    })

    it('says that none does', async () => {
        await open(document_({ rules: [] }))

        expect(section().textContent).toContain('No rule names this action.')
        expect(line()).toBe('No rule names it')
    })

    it('says how many rules cannot be read where one may name it, instead of that none does', async () => {
        const odd = [
            rule('hold', 'Hold', { disable: 'deploy' }),
            rule('pick', 'Pick', { recommend: ['deploy'] }),
            rule('other', 'Not of this action', { warn: ['back'] })
        ]

        await open(document_({ rules: odd }))

        expect(section().textContent).not.toContain('No rule names this action.')
        expect(section().textContent).toContain(
            'What 2 rules do cannot be read, so they may name this action.'
        )
        expect(line()).toBe('2 rules cannot be read')
    })

    it('says so beside those that do name it', async () => {
        await open(document_({ rules: [rules[0], rule('hold', 'Hold', { disable: 'deploy' })] }))

        expect(links()).toHaveLength(1)
        expect(section().textContent).toContain(
            'What 1 more rule does cannot be read, so it may name this action too.'
        )
        expect(line()).toBe('1 rule names it, 1 cannot be read')
    })

    it('does not take rules that cannot be read for none', async () => {
        await open(document_({ rules: 'patch' }))

        expect(section().textContent).toContain('The rules in the draft are not a list the builder can show.')
        expect(section().textContent).not.toContain('No rule names this action.')
        expect(section().querySelector('select')).toBeNull()
        expect(line()).toBe('The rules cannot be read')
    })
})

// A waiting rule holds back what deploys there, which an outcome chosen for one action would not say.
describe('a new rule made from an action’s page', () => {
    const places = [
        { id: 'staging', name: 'Staging' },
        { id: 'production', name: 'Production' }
    ]

    it.each(['recommend', 'warn', 'disable', 'hide', 'requireApproval'])(
        'is offered no start that waits for an environment, to %s',
        async (outcome) => {
            const both = {
                availability: { releaseTypes: ['release'], environments: ['staging', 'production'] }
            }
            await open(document_({ environments: places, actions: [action('deploy', 'Deploy', both)] }))

            await choose(outcome)
            await click(
                [...section().querySelectorAll('button')].find(
                    (each) => each.textContent === 'Add a rule for this action'
                )
            )

            expect(document.querySelector('dialog')?.textContent).toContain('Start from')
            expect(document.querySelector('dialog')?.textContent).not.toContain('Not yet successful in')
        }
    )
})

describe('the rules that name an action in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says the sentences and the new-rule words in Thai', async () => {
        await chooseLocale('th')
        await open()

        expect(items()[0]?.textContent).toContain('เมื่อ เลข patch เป็น 0 แนะนำ Deploy')
        expect(section().textContent).toContain('Rule ใหม่จะทำอะไร')
        expect(section().textContent).toContain('เพิ่ม Rule สำหรับ Action นี้')
    })

    it('re-translates the sentences after a language switch', async () => {
        await chooseLocale('en', false)
        await open()
        expect(items()[0]?.textContent).toContain('When patch is 0, recommend Deploy.')

        await chooseLocale('th')
        await settle()

        expect(items()[0]?.textContent).toContain('เมื่อ เลข patch เป็น 0 แนะนำ Deploy')
    })
})

describe('a new rule for an action', () => {
    it.each([
        ['recommend', { recommend: 'deploy' }],
        ['warn', { warn: ['deploy'] }],
        ['requireApproval', { requireApproval: ['deploy'] }],
        ['disable', { disable: ['deploy'] }],
        ['hide', { hide: ['deploy'] }]
    ])('starts with the action under “%s”, last among the rules, and opens', async (outcome, then) => {
        const router = await open()

        await choose(outcome)
        await press('Add a rule for this action')
        await create('New one')

        expect(made()).toEqual({ id: 'new-one', name: 'New one', when: '', then, reason: '' })
        expect(router.state.location.pathname).toBe('/projects/web/configure/rules/new-one')
    })

    it('recommends it unless another thing is chosen, and each choice says what it does', async () => {
        await open()

        const select = section().querySelector('select') as HTMLSelectElement
        expect(select.value).toBe('recommend')
        expect([...select.options].map((option) => option.textContent)).toEqual([
            'Recommend this action',
            'Warn on this action',
            'Hold back this action',
            'Hide this action',
            'Require approval for this action'
        ])
    })

    const dialog = () => document.querySelector('dialog') as HTMLDialogElement
    const inDialog = (words: string) =>
        [...dialog().querySelectorAll('button')].find((each) => each.textContent === words)

    // What a narrow screen leaves out is hidden, and a dialog in it would leave the page taking nothing.
    it('asks in a dialog that no narrow screen hides', async () => {
        await open()

        await press('Add a rule for this action')

        expect(dialog().closest('.edits')).toBeNull()
    })

    it('keeps what is being typed where editing is taken away meanwhile', async () => {
        await open()
        const label = [...document.querySelectorAll('label')].find(
            (each) => each.textContent === 'What the button says'
        )
        // A change still to be saved when the dialog opens: its save is refused for a role taken away.
        await type(document.getElementById(label?.htmlFor ?? '') as HTMLInputElement, 'Ship')
        await press('Add a rule for this action')
        await type(dialog().querySelector('input') as HTMLInputElement, 'New one')
        server.permissions = []
        server.once = { status: 403, body: { code: 'auth.forbidden', detail: 'Ask a project admin.' } }

        await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 900)))
        await settle()

        expect(section().querySelector('select')).toBeNull()
        expect(dialog()?.querySelector('input')?.value).toBe('New one')
        expect(inDialog('Create')?.disabled).toBe(true)
    })

    it('adds nothing when the dialog is left', async () => {
        await open()

        await press('Add a rule for this action')
        await press('Cancel')

        expect(document.querySelector('dialog')).toBeNull()
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('is not offered to who may only look, who reads the rules all the same', async () => {
        server.permissions = []
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: document_()
        }

        await open()

        expect(links()).toHaveLength(2)
        expect(section().querySelector('select')).toBeNull()
        expect(section().textContent).not.toContain('Add a rule')
    })
})
