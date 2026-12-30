// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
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
const deploy = {
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'manual.checklist', config: { instructions: 'Open {{ project.vars.STORE_URL }}' } },
    result: { note: 'See {{ project.vars.STORE_URL }}' }
}
const careful = {
    id: 'careful',
    name: 'Careful',
    when: 'project.vars.APP_NAME == "shop"',
    then: { warn: ['deploy'] },
    reason: 'Why.'
}
const card = {
    event: 'run.started',
    blocks: [{ type: 'text', text: 'Open {{ project.vars.STORE_URL }}' }]
}
const variables = [
    { key: 'STORE_URL', value: 'https://store.acme.test' },
    { key: 'APP_NAME', value: 'shop' },
    { key: 'UNUSED', value: '' }
]
const document_ = { ...starter, actions: [deploy], rules: [careful], cards: [card], variables }

const published = (document: unknown) => {
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}
const open = async (document: unknown = document_) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/variables')
}

const page = () => window.document.querySelector('main')?.textContent ?? window.document.body.textContent
const rows = () => [...window.document.querySelectorAll('.varrow:not([data-secret])')]
const names = () => rows().map((row) => row.querySelector('h3')?.textContent)
const row = (name: string) => rows().find((each) => each.querySelector('h3')?.textContent === name)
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
    it('lists each with its value and how much reads it, and shows where', async () => {
        await open()

        expect(names()).toEqual(['STORE_URL', 'APP_NAME', 'UNUSED'])
        expect(box('STORE_URL')?.value).toBe('https://store.acme.test')
        expect(row('STORE_URL')?.textContent).toContain('Read in 3 places')
        expect(row('APP_NAME')?.textContent).toContain('Read in 1 place')
        expect(row('UNUSED')?.textContent).toContain('Nothing reads it.')
        expect(page()).toContain('{{ project.vars.NAME }}')
        expect(page()).toContain('Do not put a password, token or key here.')

        const reads = labelled('Read in 3 places: STORE_URL')
        expect(reads?.getAttribute('aria-expanded')).toBe('false')
        await press(reads)

        const places = [...(row('STORE_URL')?.querySelectorAll('li') ?? [])]
        expect(places.map((each) => each.textContent)).toEqual([
            'Action Deploy: the settings of where it runs',
            'Action Deploy: what is said of its result',
            'Card: A run starts'
        ])
        // Each place is a press away: a card at its message, for a release type that is sent it.
        expect(places.map((each) => each.querySelector('a')?.getAttribute('href') ?? null)).toEqual([
            '/projects/web/configure/actions/deploy',
            '/projects/web/configure/actions/deploy',
            '/projects/web/configure/cards?event=run.started&type=release'
        ])
        await press(reads)
        expect(row('STORE_URL')?.querySelectorAll('li')).toHaveLength(0)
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

    it('says what reads one before removing it, by what publishing then says', async () => {
        await open()

        await press(labelled('Remove STORE_URL'))

        const said = dialog()?.textContent ?? ''
        expect(said).toContain('Remove STORE_URL?')
        expect(said).toContain('Publishing stops until these are changed:')
        expect(said.indexOf('settings of where it runs')).toBeGreaterThan(said.indexOf('Publishing stops'))
        expect(said.indexOf('said of its result')).toBeGreaterThan(said.indexOf('only warns'))
        expect(said.indexOf('Card: A run starts')).toBeGreaterThan(said.indexOf('says nothing about'))

        await inDialog('Cancel')
        expect(names()).toHaveLength(3)
        expect(sent('PUT', '/draft')).toEqual([])

        await press(labelled('Remove STORE_URL'))
        await inDialog('Remove')

        expect(names()).toEqual(['APP_NAME', 'UNUSED'])
        expect(window.document.activeElement).toBe(labelled('Remove APP_NAME'))
        expect((await saved())?.variables).toEqual(variables.slice(1))
    })

    it('renames one and what reads it, and nothing else that looks like it', async () => {
        const list = { id: 'list', name: 'List', when: 'true', then: { warn: ['deploy'] } }
        await open({
            ...document_,
            rules: [careful, { ...list, reason: 'STORE_URL is {{ project.vars.STORE_URL }}' }]
        })

        await press(labelled('Rename STORE_URL'))
        expect(dialog()?.textContent).toContain('The new name is written here too:')
        expect(dialog()?.querySelectorAll('li')).toHaveLength(4)
        await type(field('New name'), 'APP_NAME')
        await inDialog('Rename')
        expect(dialog()?.textContent).toContain('There is a variable APP_NAME already.')
        expect(sent('PUT', '/draft')).toEqual([])

        await type(field('New name'), 'SHOP_URL')
        await inDialog('Rename')

        expect(dialog()).toBeNull()
        expect(names()).toEqual(['SHOP_URL', 'APP_NAME', 'UNUSED'])
        expect(window.document.activeElement).toBe(labelled('Rename SHOP_URL'))
        expect(row('SHOP_URL')?.textContent).toContain('Read in 4 places')
        const out = await saved()
        expect(JSON.stringify(out)).not.toContain('project.vars.STORE_URL')
        expect(out?.actions).toEqual([
            {
                ...deploy,
                executor: {
                    ...deploy.executor,
                    config: { instructions: 'Open {{ project.vars.SHOP_URL }}' }
                },
                result: { note: 'See {{ project.vars.SHOP_URL }}' }
            }
        ])
        expect(out?.rules).toMatchObject([careful, { reason: 'STORE_URL is {{ project.vars.SHOP_URL }}' }])
        expect(out?.cards).toMatchObject([{ blocks: [{ text: 'Open {{ project.vars.SHOP_URL }}' }] }])
    })

    it('leaves what reads a name two of them have, and says so', async () => {
        const twins = [variables[0], { key: 'STORE_URL', value: 'other' }]
        await open({ ...document_, variables: twins })

        await press(labelled('Rename STORE_URL'))
        expect(dialog()?.textContent).toContain('so these, which read STORE_URL, are left as they are:')
        expect(dialog()?.textContent).toContain('Card: A run starts')
        expect(dialog()?.textContent).not.toContain('The new name is written here too:')
        await type(field('New name'), 'SECOND')
        await inDialog('Rename')

        expect(names()).toEqual(['SECOND', 'STORE_URL'])
        expect((await saved())?.actions).toEqual([deploy])
    })

    it('says what reads the new name already, before it gets this value, and renames all the same', async () => {
        const hoping = { ...careful, id: 'hoping', name: 'Hoping', when: 'has(project.vars.SHOP)' }
        await open({ ...document_, rules: [careful, hoping] })
        const takes = 'These read SHOP already, and will read this variable from then on:'

        await press(labelled('Rename APP_NAME'))
        await type(field('New name'), 'SHOP_')
        expect(dialog()?.textContent).not.toContain('will read this variable')
        await type(field('New name'), 'SHOP')
        expect(dialog()?.textContent).toContain(`${takes}Rule Hoping: its condition`)
        await inDialog('Rename')

        expect(names()).toContain('SHOP')
        expect(row('SHOP')?.textContent).toContain('Read in 2 places')
    })

    it('renames though a list holds an odd item, and says which reads it cannot write there', async () => {
        await open({ ...document_, actions: [null, deploy] })

        await press(labelled('Rename STORE_URL'))
        expect(dialog()?.textContent).toContain('These cannot be changed from here. Change them by hand:')
        await type(field('New name'), 'SHOP_URL')
        await inDialog('Rename')

        expect(dialog()).toBeNull()
        const out = await saved()
        expect(out?.actions).toEqual([null, deploy])
        expect(out?.cards).toMatchObject([{ blocks: [{ text: 'Open {{ project.vars.SHOP_URL }}' }] }])
        expect(out?.variables).toMatchObject([{ key: 'SHOP_URL' }, {}, {}])
    })

    it('says what may read it and is not changed, and changes nothing where the draft refuses', async () => {
        await open({ ...document_, rules: [{ ...careful, when: 'size(project.vars) > 0' }] })

        await press(labelled('Rename APP_NAME'))
        expect(dialog()?.textContent).toContain('These may read it too, and are not changed:')
        const refusing = vi.spyOn(DraftSaver.prototype, 'edit').mockReturnValue('draft.readingAgain')
        await type(field('New name'), 'SHOP')
        await inDialog('Rename')
        refusing.mockRestore()

        expect(dialog()?.textContent).toContain('The draft is being read again.')
        expect(names()).toContain('APP_NAME')
    })

    it('leaves no list behind when the last one goes, and keeps the keyboard on the page', async () => {
        await open({ ...starter, variables: [{ key: 'UNUSED', value: 'x' }] })

        await press(labelled('Remove UNUSED'))
        expect(dialog()?.textContent).toContain('Nothing reads it.')
        await inDialog('Remove')

        expect(window.document.activeElement?.textContent).toBe('Variables and secrets')
        expect(await saved()).not.toHaveProperty('variables')
    })

    it.each([
        ['https://store.acme.test', 'with the same value, so what reads STORE_URL keeps it'],
        ['https://shop.acme.test', 'with another value. What reads STORE_URL gets that one']
    ])('says of one of two with a name what reads it and what it gets then (%s)', async (other, words) => {
        await open({ ...document_, variables: [...variables, { key: 'STORE_URL', value: other }] })
        expect(row('STORE_URL')?.textContent).toContain('Read in 3 places')

        await press(labelled('Remove STORE_URL'))

        expect(dialog()?.textContent).toContain(`Another variable is called STORE_URL too, ${words}`)
        expect(dialog()?.textContent).toContain('Card: A run starts')
        expect(dialog()?.textContent).not.toContain('Nothing')
        expect(dialog()?.textContent).not.toContain('Publishing')
    })

    it('says where something may read a variable without being seen to', async () => {
        await open({
            ...document_,
            rules: [
                { ...careful, id: 'any', name: 'Any', when: 'size(project.vars) > 0' },
                { ...careful, id: 'broken', name: 'Broken', when: 'project.vars.UNUSED ==' }
            ]
        })

        expect(page()).toContain('Some parts cannot be read, so they may use any variable')
        expect(page()).toContain('Rule Broken: its condition')
        expect(page()).toContain('so they may read any of them')
        expect(page()).toContain('Rule Any: its condition')
        expect(row('UNUSED')?.textContent).toContain('Nothing is seen to read it.')

        await press(labelled('Remove UNUSED'))
        expect(dialog()?.textContent).toContain('These may read it too:')
        expect(dialog()?.textContent).toContain('Rule Broken: its condition')
    })

    it('names a whole list that cannot be read', async () => {
        await open({ ...starter, actions: {}, variables })

        expect(page()).toContain('The actions')
    })

    it('names each item it can read beside one it cannot, though none has an id or a name', async () => {
        const bare = { executor: { kind: 'http.request', config: { url: '{{ project.vars.STORE_URL }}' } } }
        await open({ ...starter, actions: [null, bare], variables })
        await press(labelled('Read in 1 place: STORE_URL'))

        expect(row('STORE_URL')?.textContent).toContain('Action Unnamed: the settings of where it runs')
        expect(page()).toContain('The actions')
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

    it('warns where a value has the shape of a credential, and lets it be taken out', async () => {
        // The first line of a key, with no key under it: the shape without a secret.
        const marker = '-----BEGIN PRIVATE KEY-----'
        await open({ ...starter, variables: [{ key: 'DEPLOY_KEY', value: marker }, variables[1]] })

        const region = (name: string) => row(name)?.querySelector('[aria-live="polite"]')
        const described = (name: string) =>
            window.document.getElementById(box(name)?.getAttribute('aria-describedby') ?? '')?.textContent
        expect(row('DEPLOY_KEY')?.textContent).toContain('a variable is not secret')
        expect(described('DEPLOY_KEY')).toContain('a variable is not secret')
        // Nothing interrupts someone who only opened the page.
        expect(window.document.querySelector('[role="alert"]')).toBeNull()
        expect(row('APP_NAME')?.textContent).not.toContain('a variable is not secret')
        await type(box('DEPLOY_KEY'), 'none')
        expect(row('DEPLOY_KEY')?.textContent).not.toContain('a variable is not secret')
        expect(box('DEPLOY_KEY')?.getAttribute('aria-describedby')).toBeNull()

        // The region is there before the warning comes into it, so that it is said then.
        const waiting = region('APP_NAME')
        expect(waiting?.textContent).toBe('')
        await type(box('APP_NAME'), marker)
        expect(region('APP_NAME')).toBe(waiting)
        expect(waiting?.textContent).toContain('a variable is not secret')

        await press(worded('New variable'))
        expect(dialog()?.textContent).not.toContain('a variable is not secret')
        await type(field('Value'), marker)
        expect(dialog()?.textContent).toContain('a variable is not secret')
    })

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

        await press(labelled('Remove UNUSED'))
        await inDialog('Remove')
        refusing.mockRestore()

        expect(page()).toContain('The draft is being read again.')
        expect(names()).toHaveLength(3)
    })

    it('offers nothing to change to someone who may only look, who can still see what reads each', async () => {
        server.permissions = []
        published(document_)
        await render('/projects/web/configure/variables')

        expect(names()).toHaveLength(3)
        expect(box('STORE_URL')?.readOnly).toBe(true)
        expect(worded('New variable')).toBeUndefined()
        expect(labelled('Remove STORE_URL')).toBeNull()
        expect(labelled('Rename STORE_URL')).toBeNull()
        expect(page()).not.toContain('wider window')

        await press(labelled('Read in 3 places: STORE_URL'))
        expect(row('STORE_URL')?.querySelectorAll('li')).toHaveLength(3)
    })

    it('is said in Thai', async () => {
        await chooseLocale('th')
        await open()

        expect(page()).toContain('มีที่อ่าน 3 แห่ง')
        await press(labelled('ลบ STORE_URL'))
        expect(dialog()?.textContent).toContain('จะ Publish ไม่ได้จนกว่าจะแก้ที่เหล่านี้')
        await chooseLocale('en', false)
    })

    it('is in the menu of the project', async () => {
        server.draft = draftAt(1, document_)
        await render('/projects/web/configure/variables', true)

        const link = window.document.querySelector('nav a[href="/projects/web/configure/variables"]')
        expect(link?.textContent).toBe('Variables')
    })
})
