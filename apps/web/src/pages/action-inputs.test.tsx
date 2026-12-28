// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Inputs on the page of an action: what adding, ordering and each field write into the draft.
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import {
    draftAt,
    refetchDraft,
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
const action = (over: Record<string, unknown> = {}) => ({
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: [] },
    lock: { scope: 'release' },
    executor: { kind: 'manual.checklist', config: {} },
    ...over
})
const channel = { key: 'channel', label: 'Channel', type: 'text' }
const note = { key: 'note', label: 'Note', type: 'textarea' }

const open = async (over: Record<string, unknown> = {}) => {
    server.draft = draftAt(1, { ...starter, actions: [action(over)] })
    await render('/projects/web/configure/actions/deploy?section=inputs')
    await settle()
}
const published = (over: Record<string, unknown> = {}) => {
    const document = { ...starter, actions: [action(over)] }
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}

const section = () => document.getElementById('section-inputs') as HTMLElement
const rows = () => [...section().querySelectorAll<HTMLElement>('.inputrow')]
const row = (at: number) => rows()[at] as HTMLElement
const names = () => rows().map((each) => each.querySelector('button.inputrow__name')?.textContent)
const button = (words: string) => {
    const found = [...section().querySelectorAll('button')].find(
        (each) => each.textContent === words || each.getAttribute('aria-label') === words
    )
    if (!found) throw new Error(`No button "${words}" in: ${section().textContent}`)
    return found
}
const press = async (words: string) => {
    await act(async () => button(words).click())
    await settle()
}
const field = <T extends HTMLElement = HTMLInputElement>(words: string, within = section()) => {
    const label = [...within.querySelectorAll('label')].find((each) => each.textContent === words)
    if (!label) throw new Error(`No field "${words}" in: ${within.textContent}`)
    return (label.querySelector('input') ?? document.getElementById(label.htmlFor)) as unknown as T
}
const choose = async (words: string, value: string) => {
    const select = field<HTMLSelectElement>(words)
    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}
const tick = async (words: string) => {
    await act(async () => field(words).click())
    await settle()
}
const write = async (words: string, value: string) => {
    await type(field(words), value)
    await act(async () => {
        field(words).dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    })
    await settle()
}
const stopTyping = async () => {
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 900)))
    await settle()
}
const saved = () => {
    const body = sent('PUT', '/draft').at(-1)?.body as
        | { document: { actions: Array<{ inputs?: Record<string, unknown>[] }> } }
        | undefined
    return body?.document.actions[0]
}
const first = () => saved()?.inputs?.[0]

describe('the inputs of an action', () => {
    it('adds one of the type chosen, opens it and goes to its label', async () => {
        await open()
        expect(section().textContent).toContain('With no inputs, the button asks nothing before it runs.')

        await choose('Type of a new input', 'number')
        await press('Add input')

        expect(first()).toEqual({ key: 'input', label: 'New input', type: 'number' })
        expect(document.activeElement).toBe(field('Label'))

        await press('Add input')
        expect(saved()?.inputs?.map((input) => input.key)).toEqual(['input', 'input_2'])
    })

    it('writes the label, the key once it is left, whether it is required and the help', async () => {
        await open({ inputs: [channel] })
        await press('Channel')

        await type(field('Label'), 'Ring')
        await type(field('Help'), 'Where it goes')
        await write('Key', 'ring')
        await tick('Required')
        await stopTyping()

        expect(first()).toEqual({
            key: 'ring',
            label: 'Ring',
            type: 'text',
            help: 'Where it goes',
            required: true
        })
        await type(field('Help'), '')
        await stopTyping()
        expect(first()).not.toHaveProperty('help')
    })

    it('refuses a key that is no key, is Grant’s own or is another input’s', async () => {
        await open({ inputs: [channel, note] })
        await press('Channel')
        const refused = async (key: string) => {
            await write('Key', key)
            return row(0).querySelector('.fault')?.textContent
        }

        expect(await refused('Ring 1')).toContain('lower-case letters')
        expect(await refused('grant_context')).toContain('is added by Grant itself')
        expect(await refused('note')).toBe('Another input has this key.')
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('keeps the key and the input while something reads it, and says what does', async () => {
        const reader = { ...note, visibleWhen: 'inputs.channel == "beta"' }
        await open({ inputs: [channel, reader], mapping: { ring: '{{ inputs.channel }}' } })

        await press('Remove input Channel')
        expect(row(0).querySelector('[role="alert"]')?.textContent).toBe(
            'The mapping and the input Note read it: take it out there first.'
        )
        await press('Channel')

        expect(field('Key').readOnly).toBe(true)
        expect(row(0).textContent).toContain(
            'The mapping and the input Note read it, so it stays while they do.'
        )
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('removes one nothing reads, and goes to the button that is in its place', async () => {
        await open({ inputs: [channel, note] })

        await press('Remove input Channel')

        expect(saved()?.inputs).toEqual([note])
        expect(document.activeElement).toBe(button('Remove input Note'))
    })

    it('leaves no list once the last is removed, where the published action has none', async () => {
        published()
        await open({ inputs: [channel] })

        await press('Remove input Channel')

        expect(saved()).not.toHaveProperty('inputs')
        expect(document.activeElement).toBe(field('Type of a new input'))
    })

    it('leaves an empty list where the published action has inputs', async () => {
        published({ inputs: [channel] })
        await open({ inputs: [channel] })

        await press('Remove input Channel')

        expect(saved()?.inputs).toEqual([])
    })

    it('moves one, keeps the keyboard on it and says where it is', async () => {
        await open({ inputs: [channel, note] })

        await press('Move input Channel down')

        expect(saved()?.inputs).toEqual([note, channel])
        expect(names()).toEqual(['Note', 'Channel'])
        expect(document.activeElement).toBe(button('Move input Channel up'))
        expect(section().textContent).toContain('Moved Channel to position 2.')
    })

    it('drops a written default with the type it was of, and keeps an expression', async () => {
        await open({
            inputs: [
                { ...channel, default: 'beta' },
                { ...note, default: { expr: 'release.tag' } }
            ]
        })
        await press('Channel')
        await choose('Type', 'number')
        expect(first()).toEqual({ ...channel, type: 'number' })

        await press('Channel')
        await press('Note')
        await choose('Type', 'text')
        expect(saved()?.inputs?.[1]).toMatchObject({ type: 'text', default: { expr: 'release.tag' } })
    })

    it('offers only the types a run can ask for, and keeps one that is written already', async () => {
        await open({ inputs: [{ ...channel, type: 'secret' }, note] })
        const offered = () => [...field<HTMLSelectElement>('Type').options].map((each) => each.textContent)

        expect(field<HTMLSelectElement>('Type of a new input').options).toHaveLength(7)
        await press('Channel')
        expect(offered()).toContain('Secret (not available yet)')
        expect(row(0).textContent).toContain('Values are never stored.')
        await press('Channel')
        await press('Note')
        expect(offered()).toHaveLength(7)
    })

    it('writes a number as a number, and nothing while it is half typed', async () => {
        await open({ inputs: [{ ...channel, type: 'number' }] })
        await press('Channel')

        await type(field('Default'), '2.')
        expect(row(0).textContent).toContain('Write a number')
        await type(field('Default'), '2.5')
        await stopTyping()

        expect(first()?.default).toBe(2.5)
        expect(field('Default').value).toBe('2.5')
    })

    it('writes yes or no, and choices one a line', async () => {
        await open({
            inputs: [
                { ...channel, type: 'boolean' },
                { ...note, type: 'multiselect' }
            ]
        })
        await press('Channel')
        await choose('Default', 'false')
        expect(first()?.default).toBe(false)

        await press('Channel')
        await press('Note')
        const box = () => field<HTMLTextAreaElement>('Default')
        await type(box(), 'a\n')
        expect(box().value).toBe('a\n')
        await type(box(), 'a\nb')
        await stopTyping()

        expect(saved()?.inputs?.[1]?.default).toEqual(['a', 'b'])
    })

    it('works the default out with an expression when asked to, and writes none that is empty', async () => {
        await open({ inputs: [{ ...channel, default: 'beta' }] })
        await press('Channel')

        await tick('Work out the default with an expression')
        expect(first()).not.toHaveProperty('default')
        await type(field('Default'), 'release.tag')
        await stopTyping()
        expect(first()?.default).toEqual({ expr: 'release.tag' })

        await type(field('Default'), '')
        await stopTyping()
        expect(first()).not.toHaveProperty('default')
    })

    it('stays the box of an expression while one that was written is cleared and written again', async () => {
        published({ inputs: [{ ...channel, default: '' }] })
        await open({ inputs: [{ ...channel, default: { expr: 'release.tag' } }] })
        await press('Channel')
        const box = field('Default')
        box.focus()

        await type(box, '')
        await stopTyping()
        await type(box, 'actor.id')
        await stopTyping()

        expect(field('Default')).toBe(box)
        expect(document.activeElement).toBe(box)
        expect(first()?.default).toEqual({ expr: 'actor.id' })
    })

    it('takes the box of the value that comes from someone else', async () => {
        await open({ inputs: [{ ...channel, default: { expr: 'release.tag' } }] })
        await press('Channel')

        server.draft = draftAt(2, {
            ...starter,
            actions: [action({ inputs: [{ ...channel, default: 'beta' }] })]
        })
        await refetchDraft()

        expect(field('Default').value).toBe('beta')
        expect(field('Work out the default with an expression').checked).toBe(false)
    })

    it('says that a secret takes no default, and removes the one it holds without showing it', async () => {
        await open({ inputs: [{ ...channel, type: 'secret', default: 'hunter2' }] })
        await press('Channel')

        expect(row(0).textContent).toContain('A secret takes no default')
        expect(row(0).innerHTML).not.toContain('hunter2')
        await press('Remove the default')
        expect(first()).not.toHaveProperty('default')
    })

    it('leaves nothing written where required was never written', async () => {
        await open({ inputs: [channel] })
        await press('Channel')

        await tick('Required')
        await tick('Required')

        expect(first()).not.toHaveProperty('required')
    })

    it('asks for a type where one is missing or unknown', async () => {
        await open({
            inputs: [
                { key: 'a', label: 'A' },
                { key: 'b', label: 'B', type: 'constructor' }
            ]
        })
        expect(row(0).textContent).toContain('No type')
        expect(row(0).textContent).not.toContain('undefined')
        expect(row(1).textContent).toContain('constructor')

        await press('A')

        const chosen = field<HTMLSelectElement>('Type')
        expect(chosen.value).toBe('')
        expect(chosen.options[0]?.textContent).toBe('Choose a type')
        expect(chosen.options[0]?.disabled).toBe(true)
    })

    it('keeps the key while the input reads it of itself, and still removes it', async () => {
        await open({ inputs: [{ ...channel, visibleWhen: 'inputs.channel != ""' }] })
        await press('Channel')

        expect(field('Key').readOnly).toBe(true)
        expect(row(0).textContent).toContain('Its own “asked only when” reads it')

        await press('Remove input Channel')
        expect(saved()?.inputs ?? []).toEqual([])
    })

    it('lists what is wrong under a row once on either screen, opened or not', async () => {
        await open({ inputs: [{ ...channel, label: '' }] })
        // What stands under the row and in the section, by the screen it is for.
        const said = () =>
            [...section().querySelectorAll('.fold__body p.fault')].map((each) =>
                each.closest('.phone-only') ? 'narrow' : each.closest('.edits') ? 'wide' : 'both'
            )

        expect(said()).toEqual(['both'])
        await press('channel')
        expect(said().sort()).toEqual(['narrow', 'wide'])
    })

    it('writes when it is asked for, and nothing once that is emptied', async () => {
        await open({ inputs: [channel] })
        await press('Channel')

        await type(field('Asked only when'), 'release.tag != ""')
        await stopTyping()
        expect(first()?.visibleWhen).toBe('release.tag != ""')

        await type(field('Asked only when'), '')
        await stopTyping()
        expect(first()).not.toHaveProperty('visibleWhen')
    })

    it('says what is wrong under the row, then at its field, and not in the list of the section', async () => {
        await open({ inputs: [{ ...channel, label: '' }] })
        const listed = () =>
            [...section().querySelectorAll('.fold__body p.fault')].filter(
                (each) => !each.closest('.inputrow') && !each.closest('.phone-only')
            )

        expect(row(0).textContent).toContain('Cannot be empty')
        expect(listed()).toEqual([])
        await press('channel')

        const described = field('Label').getAttribute('aria-describedby') as string
        expect(document.getElementById(described.split(' ')[0] as string)?.textContent).toContain(
            'Cannot be empty'
        )
        expect(field('Label').getAttribute('aria-invalid')).toBe('true')
        expect(listed()).toEqual([])
    })

    it('says that inputs written as something else are changed in the JSON', async () => {
        await open({ inputs: 'channel' })

        expect(section().textContent).toContain('The inputs are not a list the builder can show.')
        expect(section().querySelector('.fold__body > div p.fault')).not.toBeNull()
    })

    it('changes nothing for someone who may only look', async () => {
        server.permissions = []
        published({ inputs: [channel] })
        await render('/projects/web/configure/actions/deploy?section=inputs')
        await settle()
        await press('Channel')

        expect(row(0).querySelector('fieldset')?.disabled).toBe(true)
        expect(section().querySelectorAll('.orderbtns, [data-remove], .inputs__add')).toHaveLength(0)
    })
})
