// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What an action sends, on its page: a key and its value a row, written into the draft.
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import type { ExecutorKindView } from '../api.ts'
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

const workflow: ExecutorKindView = {
    kind: 'github.workflow_dispatch',
    name: 'CI workflow',
    mapping: {
        target: 'inputs',
        valueType: 'string',
        maxKeys: 3,
        adds: [{ key: 'grant_context', setting: 'includeGrantContext' }]
    },
    settings: [
        { key: 'includeGrantContext', label: 'Send the context', help: 'h', type: 'boolean', default: true }
    ]
}
const request: ExecutorKindView = {
    kind: 'http.request',
    name: 'HTTP request',
    mapping: { target: 'body', valueType: 'json' }
}
const checklist: ExecutorKindView = {
    kind: 'manual.checklist',
    name: 'A checklist',
    mapping: { target: 'none', valueType: 'json' }
}

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const written = (mapping: unknown, kind: string, config: Record<string, unknown> = {}) => ({
    ...starter,
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['release'], environments: [] },
            lock: { scope: 'release' },
            executor: { kind, config },
            ...(mapping !== undefined && { mapping })
        }
    ]
})
/** What someone else saved, read by this page. */
const teammate = async (mapping: unknown, kind: string) => {
    server.draft = draftAt(9, written(mapping, kind))
    await refetchDraft()
}
const open = async (mapping: unknown, kind = workflow.kind, config: Record<string, unknown> = {}) => {
    server.localExecutors = [workflow, request, checklist]
    server.draft = draftAt(1, written(mapping, kind, config))
    await render('/projects/web/configure/actions/deploy?section=mapping')
    await settle()
}

const section = () => document.getElementById('section-mapping') as HTMLElement
const rows = () => [...section().querySelectorAll<HTMLElement>('.maprow')]
const all = (words: string) =>
    [...section().querySelectorAll('label')]
        .filter((label) => label.textContent === words)
        .map((label) => label.querySelector('input') ?? document.getElementById(label.htmlFor))
        .map((node) => node as HTMLInputElement)
const field = (words: string, at = 0) => {
    const found = all(words)[at]
    if (!found) throw new Error(`No field "${words}" ${at} in: ${section().textContent}`)
    return found
}
const click = async (node: HTMLElement) => {
    await act(async () => node.click())
    await settle()
}
const press = (words: string) => {
    const found = [...section().querySelectorAll('button')].find(
        (each) => each.textContent === words || each.getAttribute('aria-label') === words
    )
    if (!found) throw new Error(`No button "${words}" in: ${section().textContent}`)
    return click(found)
}
/** Past the pause after typing, so that what was written is saved. */
const later = async () => {
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 900)))
    await settle()
}
const saved = () => {
    const body = sent('PUT', '/draft').at(-1)?.body as
        | { document: { actions: Array<{ mapping?: unknown }> } }
        | undefined
    return body?.document.actions[0]
}

describe('what an action sends', () => {
    it('shows a row for each key, a text as a template and anything else as JSON', async () => {
        await open({ tag: '{{ release.tag }}', count: 2 }, request.kind)

        expect(all('Key').map((box) => box.value)).toEqual(['tag', 'count'])
        expect(field('Value').value).toBe('{{ release.tag }}')
        expect(field('Value').dataset.context).toBe('mapping')
        expect(field('Value, as JSON').value).toBe('2')
    })

    it('writes what is typed, a key renamed in its place and JSON as what it says', async () => {
        await open({ tag: 'x', count: 2 }, request.kind)

        await type(field('Key'), 'ref')
        await type(field('Value'), '{{ release.tag }}')
        await type(field('Value, as JSON'), '{"of": [1, null]}')
        await later()

        expect(saved()?.mapping).toEqual({ ref: '{{ release.tag }}', count: { of: [1, null] } })
    })

    it('writes nothing of JSON that is half typed, and takes a null', async () => {
        await open({ count: 2 }, request.kind)

        await type(field('Value, as JSON'), '{"of"')
        await later()
        expect(section().textContent).toContain('Write JSON')
        expect(sent('PUT', '/draft')).toEqual([])
        await type(field('Value, as JSON'), 'null')
        await later()

        expect(saved()?.mapping).toEqual({ count: null })
    })

    it('adds a row, goes to its key, and writes it once it has a name of its own', async () => {
        await open({ tag: 'x' }, request.kind)

        await press('Add a key')
        expect(document.activeElement).toBe(field('Key', 1))
        await type(field('Value', 1), 'y')
        await later()
        expect(section().textContent).toContain('Name it, or it is not kept.')
        expect(sent('PUT', '/draft')).toEqual([])
        await type(field('Key', 1), 'ref')
        await later()

        expect(saved()?.mapping).toEqual({ tag: 'x', ref: 'y' })
    })

    it('leaves no mapping once the last row is removed', async () => {
        await open({ tag: 'x' }, request.kind)

        await press('Remove tag')

        expect(saved()).not.toHaveProperty('mapping')
    })

    it('shows what Grant adds by itself, locked, and counts it against the most that is sent', async () => {
        await open({ tag: 'x' })

        expect(rows()).toHaveLength(2)
        expect(rows()[1]?.textContent).toContain('grant_context')
        expect(rows()[1]?.textContent).toContain('Grant adds it: turn off “Send the context” under Executor')
        expect(rows()[1]?.querySelector('input, textarea, button')).toBeNull()
        expect(section().textContent).toContain('2 of 3 keys at most.')
    })

    it('shows and counts no key whose setting is off', async () => {
        await open({ tag: 'x' }, workflow.kind, { includeGrantContext: false })

        expect(section().textContent).not.toContain('grant_context')
        expect(section().textContent).toContain('1 of 3 keys at most.')
    })

    it('writes a text as JSON, and back, where the kind sends more than texts', async () => {
        await open({ data: '{"a": 1}' }, request.kind)

        await click(field('Written as JSON'))
        expect(saved()?.mapping).toEqual({ data: { a: 1 } })
        await click(field('Written as JSON'))

        expect(saved()?.mapping).toEqual({ data: '{"a":1}' })
    })

    it('offers no JSON where the kind sends texts only', async () => {
        await open({ tag: 'x' })

        expect(all('Written as JSON')).toEqual([])
    })

    it('says that a kind with no target is sent nothing, and lets what is written be removed', async () => {
        await open(undefined, checklist.kind)
        expect(section().textContent).toContain('A checklist is sent nothing.')
        expect(section().querySelector('.maprow, .actform button')).toBeNull()
    })

    it('shows what a kind with no target has mapped, for it to be removed', async () => {
        await open({ tag: 'x' }, checklist.kind)

        expect(section().textContent).toContain('A checklist is sent nothing: remove what is mapped here.')
        expect(all('Written as JSON')).toEqual([])
        await press('Remove tag')

        expect(saved()).not.toHaveProperty('mapping')
    })

    it('says what is wrong with a key at its row, once', async () => {
        await open({ grant_context: 'x' })

        const said = [...section().querySelectorAll('.fault')].filter((each) =>
            each.textContent?.includes('grant_context')
        )
        expect(said.filter((each) => !each.closest('.phone-only'))).toHaveLength(1)
        expect(rows()[0]?.textContent).toContain('is reserved')
    })

    it('goes to the new row’s key, though what Grant adds comes after it', async () => {
        await open({ tag: 'x' })

        await press('Add a key')

        expect(document.activeElement).toBe(field('Key', 1))
    })

    it('says when more keys are written than the kind takes', async () => {
        await open({ a: '1', b: '2', c: '3' })

        expect(section().textContent).toContain('4 keys, and 3 at most are sent: remove 1.')
    })

    it('sets out nested JSON a line a value, in a box tall enough for it', async () => {
        await open({ notify: { on: ['success', 'failure'] } }, request.kind)

        const box = field('Value, as JSON') as unknown as HTMLTextAreaElement

        expect(box.value).toBe('{\n  "on": [\n    "success",\n    "failure"\n  ]\n}')
        expect(box.getAttribute('rows')).toBe('6')
    })

    it('keeps a box as JSON while what is typed in it is a text', async () => {
        await open({ count: 2 }, request.kind)

        await type(field('Value, as JSON'), '"two"')
        await later()

        expect(field('Value, as JSON').value).toBe('"two"')
        expect(saved()?.mapping).toEqual({ count: 'two' })
    })

    it('has an empty text where JSON that holds nothing yet is no longer to be JSON', async () => {
        await open({ count: 2 }, request.kind)
        await type(field('Value, as JSON'), '')

        await click(field('Written as JSON'))
        await later()

        expect(field('Value').value).toBe('')
        expect(saved()?.mapping).toEqual({ count: '' })
    })

    it('keeps no key whose JSON box is emptied, and says so', async () => {
        await open({ count: 2 }, request.kind)

        await type(field('Value, as JSON'), '')
        await later()

        expect(section().textContent).toContain('It has no value, so it is not kept.')
        expect(saved()).not.toHaveProperty('mapping')
    })

    const box = () => field('Value, as JSON')
    const typeThenWait = async (node: HTMLInputElement, value: string) => {
        await type(node, value)
        await later()
    }

    it.each(['1e999', '{"of": [1, -1e999]}', '1234567890123456789', '[{"id": 12345678901234567}]'])(
        'writes no number that would not be kept as typed: %s',
        async (typed) => {
            await open({ count: 2 }, request.kind)

            await typeThenWait(box(), typed)
            expect(section().textContent).toContain('is not kept as typed: put it in quotes.')
            expect(sent('PUT', '/draft')).toEqual([])
            await typeThenWait(box(), '3')

            expect(saved()?.mapping).toEqual({ count: 3 })
        }
    )

    it.each(['1e999', '1.10', '1234567890123456789', '1e3'])(
        'leaves a text a text where JSON would not give it back: %s',
        async (text) => {
            await open({ version: text }, request.kind)

            await click(field('Written as JSON'))

            expect(box().value).toBe(JSON.stringify(text))
            expect(sent('PUT', '/draft')).toEqual([])
        }
    )

    it('takes what stands in the box when it is no longer to be JSON', async () => {
        await open({ tag: 'x' }, request.kind)
        await click(field('Written as JSON'))
        await typeThenWait(box(), '{{ release.tag }}')

        await click(field('Written as JSON'))

        expect(field('Value').value).toBe('{{ release.tag }}')
        expect(saved()?.mapping).toEqual({ tag: '{{ release.tag }}' })
    })

    it('has the text of a quoted text when it is no longer to be JSON', async () => {
        await open({ count: 2 }, request.kind)
        await typeThenWait(box(), '"two\\u0021"')

        await click(field('Written as JSON'))

        expect(field('Value').value).toBe('two!')
        expect(saved()?.mapping).toEqual({ count: 'two!' })
    })

    it('offers the way out of JSON for what is no text, where texts only are sent', async () => {
        await open({ count: 2 })

        await click(field('Written as JSON'))

        expect(saved()?.mapping).toEqual({ count: '2' })
        expect(all('Written as JSON')).toEqual([])
    })

    it('forgets a row not written yet once the kind is another', async () => {
        await open({ tag: 'x' }, request.kind)
        await press('Add a key')

        await teammate({ tag: 'x' }, workflow.kind)

        expect(all('Key')).toHaveLength(1)
    })

    it('goes on saying that a second row of a name is not kept once the first is gone', async () => {
        await open({ tag: 'x', other: 'o' }, request.kind)
        await press('Add a key')
        await type(field('Value', 2), 'y')
        await typeThenWait(field('Key', 2), 'tag')
        const saves = sent('PUT', '/draft').length

        await teammate({ other: 'o' }, request.kind)

        expect(section().textContent).toContain('It is not in the draft: change it here to write it.')
        expect(sent('PUT', '/draft')).toHaveLength(saves)
        await typeThenWait(field('Value', 1), 'z')
        expect(saved()?.mapping).toEqual({ other: 'o', tag: 'z' })
    })

    it('says what is wrong with a key at the row that is written, not at its twin', async () => {
        await open({ grant_context: 'x' })

        await press('Add a key')
        await type(field('Value', 1), 'y')
        await typeThenWait(field('Key', 1), 'grant_context')

        expect(rows()[0]?.textContent).toContain('is reserved')
        expect(rows()[1]?.textContent).not.toContain('is reserved')
    })

    it('leaves it to the check to say that there are too many keys', async () => {
        const many = Object.fromEntries(Array.from({ length: 25 }, (_, at) => [`input_${at}`, 'x']))
        const taking = { ...workflow, mapping: { ...workflow.mapping, maxKeys: 25 } }
        server.localExecutors = [taking as ExecutorKindView]
        server.draft = draftAt(1, written(many, workflow.kind))

        await render('/projects/web/configure/actions/deploy?section=mapping')
        await settle()

        expect(section().textContent).toContain('GitHub allows 25 workflow inputs')
        expect(section().textContent).not.toContain('at most are sent')
    })

    it('says once that a mapping written as nothing is not one it can show', async () => {
        await open(null, request.kind)

        expect(section().textContent).toContain('is not written as the builder can show it')
        const faults = [...section().querySelectorAll('.fault')].filter(
            (each) => !each.closest('.phone-only')
        )
        expect(faults).toHaveLength(1)
        expect(section().querySelector('.maprow')).toBeNull()
    })

    it('says that a mapping written as something else is changed in the JSON', async () => {
        await open(['tag'], request.kind)

        expect(section().textContent).toContain('is not written as the builder can show it')
    })
})
