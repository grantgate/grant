// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What an action sends, on its page: a key and its value a row, written into the draft.
import { act } from 'react'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ExecutorKindView } from '../api.ts'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import {
    connectionAt,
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

    it('writes nothing for a row more, also beside an entry that has no name', async () => {
        await open({ '': 'x', tag: 'y' }, request.kind)

        await press('Add a key')
        await later()

        expect(sent('PUT', '/draft')).toEqual([])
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

describe('the keys a target takes', () => {
    const starting: ExecutorKindView = {
        ...workflow,
        mapping: {
            ...(workflow.mapping as NonNullable<ExecutorKindView['mapping']>),
            maxKeys: 25,
            lookup: {
                resource: 'workflow_inputs',
                params: { repo: 'repo', workflow: 'workflow', ref: 'ref' }
            }
        },
        settings: [
            { key: 'repo', label: 'Repository', help: 'h', type: 'text', required: true },
            { key: 'workflow', label: 'Workflow', help: 'h', type: 'text', required: true },
            { key: 'ref', label: 'Branch', help: 'h', type: 'text' },
            ...(workflow.settings ?? [])
        ]
    }
    const input = (value: string, more: Record<string, unknown> = {}) => ({
        value,
        label: value,
        input: { type: 'text', required: false, ...more }
    })
    const takes = [
        input('tag'),
        { ...input('environment', { required: true, mustSend: true }), description: 'Where it goes' },
        input('grant_context')
    ]
    const whole = (items: unknown[] = takes) => ({ workflow_inputs: { items, incomplete: false } })
    const config = { repo: 'acme/web', workflow: 'deploy.yml' }
    const offer = (kind: string, executors: ExecutorKindView[]) => ({
        kind,
        name: kind,
        version: '0.0.0',
        capabilities: ['executor'],
        executorKinds: executors.map((each) => each.kind),
        executors,
        connection: null
    })
    const openOn = async (mapping: unknown, over: Record<string, unknown> = config, connection = 'c-1') => {
        server.connections = [
            connectionAt({ id: 'c-1', kind: 'github', name: 'Acme CI', status: 'ok' }),
            connectionAt({ id: 'c-2', kind: 'http', name: 'Acme hooks', status: 'ok' })
        ]
        server.connectorKinds = [offer('github', [starting]), offer('http', [request])]
        server.localExecutors = []
        const action = {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['release'], environments: [] },
            lock: { scope: 'release' },
            executor: { connection, kind: starting.kind, config: over },
            ...(mapping !== undefined && { mapping })
        }
        server.draft = draftAt(1, { ...starter, actions: [action] })
        await render('/projects/web/configure/actions/deploy?section=mapping')
        await settle()
    }
    const lookups = () => server.requests.map((each) => each.url).filter((url) => url.includes('/lookup/'))
    const reach = async (node: HTMLElement) => {
        await act(async () => node.focus())
        await settle()
    }
    const offered = (at = 0) =>
        [...(field('Key', at).list?.options ?? [])].map((each) => [each.value, each.textContent])
    const said = () => section().textContent ?? ''

    it('asks nothing until the focus is in the mapping, and once for all of it', async () => {
        server.lookups = whole()
        await openOn({ tag: 'x', environment: 'y' })
        expect(lookups()).toEqual([])

        await reach(field('Key'))
        await reach(field('Value', 1))
        await reach(field('Key', 1))

        expect(lookups()).toEqual([
            '/api/v1/connections/c-1/lookup/workflow_inputs?repo=acme%2Fweb&workflow=deploy.yml&project=web'
        ])
    })

    it('suggests for a key what is taken and no other row sends', async () => {
        server.lookups = whole()
        await openOn({ tag: 'x' })

        await reach(field('Key'))

        expect(offered()).toEqual([
            ['tag', 'tag'],
            ['environment', 'environment (Where it goes)']
        ])
    })

    it('flags a key that is not taken, and what has to be sent and is not', async () => {
        server.lookups = whole()
        await openOn({ tagg: 'x' })

        await reach(field('Key'))

        expect(said()).toContain('It takes nothing of this name: rename the key, or remove the row.')
        expect(said()).toContain('environment has to be sent')
        expect(said()).not.toContain('tag has to be sent')
    })

    it('offers first what has to be sent, then what may have to be', async () => {
        server.lookups = whole([
            input('a'),
            input('b', { mustSendUnknown: true }),
            input('c', { mustSend: true })
        ])
        await openOn({})

        await press('Add a key')

        const adds = [...section().querySelectorAll('.maptakes button')].map((each) => each.textContent)
        expect(adds).toEqual(['Add c', 'Add b', 'Add a'])
        expect(said()).toContain('b may have to be sent')
    })

    it('adds a key from what is taken, and goes to its value', async () => {
        server.lookups = whole()
        await openOn({ tag: 'x' })
        await reach(field('Key'))

        await press('Add environment')

        expect(saved()?.mapping).toEqual({ tag: 'x', environment: '' })
        expect(document.activeElement).toBe(field('Value', 1))
        expect(said()).not.toContain('Add environment')
        expect(said()).not.toContain('has to be sent')
    })

    it('says where what Grant adds is not taken', async () => {
        server.lookups = whole([input('tag')])
        await openOn({ tag: 'x' })

        await reach(field('Key'))

        expect(said()).toContain(
            'It does not take grant_context: declare it there, or turn off “Send the context” under Executor.'
        )
    })

    it('checks no key against a list that is not whole', async () => {
        server.lookups = { workflow_inputs: { items: [input('tag')], incomplete: true } }
        await openOn({ other: 'x' })

        await reach(field('Key'))

        expect(said()).not.toContain('It takes nothing of this name')
        expect(said()).not.toContain('It does not take grant_context')
        expect(said()).toContain('Not all it takes could be read, so keys are not checked.')
        expect(said()).toContain('Add tag')
    })

    it.each([
        [
            { code: 'lookup.not_found', detail: 'No such file.' },
            'What it takes could not be read. No such file.'
        ],
        [
            { items: [], incomplete: false, unusable: 'deploy.yml has no workflow_dispatch.' },
            'deploy.yml has no workflow_dispatch.'
        ]
    ])('says why what is taken is not known, and flags no key', async (answer, words) => {
        server.lookups = { workflow_inputs: answer }
        await openOn({ tag: 'x' })

        await reach(field('Key'))

        expect(said()).toContain(words)
        expect(said()).not.toContain('It takes nothing of this name')
        expect(said()).not.toContain('It does not take grant_context')
    })

    it.each([
        [
            'a refusal, its sentence and what to do',
            {
                code: 'lookup.not_found',
                detail: 'GitHub found no .github/workflows/deploy.yml in acme/web on its default branch.',
                hint: 'Check the file name and the branch, and that the repository is still in the App installation.',
                words: {
                    message: [
                        {
                            id: 'github.file_not_found.default',
                            params: { file: 'deploy.yml', repo: 'acme/web' }
                        }
                    ],
                    hint: [
                        {
                            id: 'github.file_not_found.default',
                            params: { file: 'deploy.yml', repo: 'acme/web' }
                        }
                    ]
                }
            },
            'GitHub ไม่พบ .github/workflows/deploy.yml ใน acme/web บน default branch ตรวจชื่อไฟล์และ branch'
        ],
        [
            'why the file cannot be used',
            {
                items: [],
                incomplete: false,
                unusable: 'deploy.yml on its default branch has no workflow_dispatch trigger.',
                unusableWords: {
                    id: 'github.file_not_dispatched.default',
                    params: { file: 'deploy.yml' }
                }
            },
            'deploy.yml บน default branch ไม่มี trigger แบบ workflow_dispatch'
        ]
    ])('says in Thai %s', async (_case, answer, words) => {
        await chooseLocale('th')
        onTestFinished(async () => {
            await chooseLocale('en', false)
        })
        server.lookups = { workflow_inputs: answer }
        await openOn({ tag: 'x' })

        await reach(section().querySelector('input.input') as HTMLInputElement)

        expect(document.body.textContent).toContain(words)
        expect(document.body.textContent).not.toMatch(/GitHub found no|Check the file name|has no workflow/)
    })

    it.each([
        { repo: 'acme/web' },
        { ...config, workflow: '{{ project.vars.FILE }}' },
        { ...config, ref: '{{ release.tag }}' }
    ])('asks nothing where what is started is not known: %o', async (over) => {
        await openOn({ tag: 'x' }, over)

        await reach(field('Key'))

        expect(lookups()).toEqual([])
    })

    it('reads nothing while the settings are typed, and drops what was said of another target', async () => {
        server.lookups = whole([input('other')])
        await openOn({ tag: 'x' })
        await reach(field('Key'))
        expect(said()).toContain('It takes nothing of this name')
        const workflowBox = [...document.querySelectorAll<HTMLInputElement>('#section-executor input')].find(
            (each) => each.value === 'deploy.yml'
        ) as HTMLInputElement

        await reach(workflowBox)
        await type(workflowBox, 'release.yml')
        await later()

        expect(lookups()).toHaveLength(1)
        expect(said()).not.toContain('It takes nothing of this name')
        await reach(field('Key'))
        expect(lookups()[1]).toContain('workflow=release.yml')
    })

    const off = { ...config, includeGrantContext: false }
    const rowText = (at: number) => rows()[at]?.textContent ?? ''

    it('offers no name that Grant keeps for itself, also where it adds none', async () => {
        server.lookups = whole()
        await openOn({ tag: 'x' }, off)

        await reach(field('Key'))

        expect(offered().map(([value]) => value)).toEqual(['tag', 'environment'])
        expect(said()).not.toContain('Add grant_context')
        expect(said()).not.toContain('grant_context has')
    })

    it('says to turn the setting on where such a name has to be sent', async () => {
        server.lookups = whole([input('tag'), input('grant_context', { required: true, mustSend: true })])
        await openOn({ tag: 'x' }, off)

        await reach(field('Key'))

        expect(said()).toContain('grant_context has to be sent: turn “Send the context” on under Executor.')
        expect(said()).not.toContain('Add grant_context')
    })

    it.each([
        [off, ' To send it, turn “Send the context” on under Executor.'],
        [config, '']
    ])('says at a row of such a name to remove it: %o', async (over, more) => {
        server.lookups = whole([input('tag')])
        await openOn({ grant_context: 'x' }, over)

        await reach(field('Key'))

        expect(rowText(0)).toContain(`Grant keeps this name for what it adds itself: remove the row.${more}`)
        expect(rowText(0)).not.toContain('It takes nothing of this name')
    })

    it('judges the names where every one was read, though not all that is said of them', async () => {
        server.lookups = { workflow_inputs: { items: [input('tag')], incomplete: true, itemsWhole: true } }
        await openOn({ other: 'x' })

        await reach(field('Key'))

        expect(said()).toContain('It takes nothing of this name')
        expect(said()).not.toContain('keys are not checked')
    })

    it.each(['gone', 'c-2'])('asks nothing of a connection that does not offer the kind: %s', async (id) => {
        await openOn({ tag: 'x' }, config, id)

        await reach(field('Key'))

        expect(lookups()).toEqual([])
    })

    it('reads nothing again for a window that was left and come back to', async () => {
        server.lookups = whole()
        await openOn({ tag: 'x' })
        await reach(field('Key'))
        const then = Date.now() + 2 * 60_000
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => then)
        const away = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
        onTestFinished(() => clock.mockRestore())

        // Leaving the window blurs the box with nowhere it went; coming back focuses it again.
        await act(async () => field('Key').blur())
        away.mockRestore()
        await reach(field('Key'))

        expect(lookups()).toHaveLength(1)
    })

    it('does not flag a name while it is being typed towards one that is taken', async () => {
        server.lookups = whole()
        await openOn({ tag: 'x' })
        await reach(field('Key'))

        await type(field('Key'), 'envi')
        expect(said()).not.toContain('It takes nothing of this name')
        await type(field('Key'), 'envx')
        expect(said()).toContain('It takes nothing of this name')
        await type(field('Key'), 'envi')
        await reach(field('Value'))

        expect(said()).toContain('It takes nothing of this name')
    })
})

describe('the names a value can be made of', () => {
    const menu = (at = 0) => rows()[at]?.querySelector('details') as HTMLDetailsElement
    const offered = () => [...menu().querySelectorAll('button')].map((each) => each.textContent)
    const box = (at = 0) => field('Value', at) as unknown as HTMLTextAreaElement
    /** The box clicked into, with this much of its text chosen. */
    const chosen = async (from: number, to: number) => {
        await act(async () => box().focus())
        box().setSelectionRange(from, to)
    }
    const pick = async (name: string, at = 0) => {
        await act(async () => {
            menu(at).open = true
        })
        const found = [...menu(at).querySelectorAll('button')].find((each) => each.textContent === name)
        await click(found as HTMLElement)
    }

    it('offers what a run of the action has, by namespace', async () => {
        const document = written({ tag: 'x' }, request.kind)
        const inputs = [{ key: 'ticket', label: 'Ticket', type: 'text' }]
        server.localExecutors = [request]
        server.draft = draftAt(1, {
            ...document,
            variables: [{ key: 'REGION', value: 'eu' }],
            actions: [{ ...document.actions[0], inputs }]
        })
        await render('/projects/web/configure/actions/deploy?section=mapping')
        await settle()

        expect(menu().querySelector('summary')?.getAttribute('aria-label')).toBe('Insert a value into tag')
        expect(offered()).toEqual(
            expect.arrayContaining(['release.tag', 'actor.email', 'inputs.ticket', 'project.vars.REGION'])
        )
        expect([...menu().querySelectorAll('legend')].map((each) => each.textContent)).toEqual([
            'release',
            'project',
            'action',
            'inputs',
            'actor',
            'run',
            'now'
        ])
    })

    it('puts a name in place of what is chosen in the box, and goes on from after it', async () => {
        await open({ tag: 'a XX b' }, request.kind)
        await chosen(2, 4)

        await pick('release.tag')
        await later()

        expect(saved()?.mapping).toEqual({ tag: 'a {{ release.tag }} b' })
        expect(document.activeElement).toBe(box())
        expect([box().selectionStart, box().selectionEnd]).toEqual([19, 19])
        expect(menu().open).toBe(false)
    })

    it('adds a name at the end of a box that was never clicked', async () => {
        await open({ tag: 'v' }, request.kind)
        // As a browser leaves a box nobody has been in: its cursor at the start.
        box().setSelectionRange(0, 0)

        await pick('release.tag')
        await later()

        expect(saved()?.mapping).toEqual({ tag: 'v{{ release.tag }}' })
    })

    it.each([
        ['a {{ release.tag }} b', 8, 'a {{ actor.email }} b'],
        ['a {{ release.tag }} b', 3, 'a {{ actor.email }} b'],
        ['a {{ rel', 8, 'a {{ actor.email }}'],
        ['a {{ rel b', 8, 'a {{ actor.email }} b'],
        ['{{ a | default("x") ', 20, '{{ a | default("x") }}{{ actor.email }}']
    ])('leaves no braces inside braces: %s', async (value, at, result) => {
        await open({ tag: value }, request.kind)
        await chosen(at, at)

        await pick('actor.email')
        await later()

        expect(saved()?.mapping).toEqual({ tag: result })
    })

    it('writes a row that waited for a value once a name is put in it', async () => {
        await open({ tag: 'x' }, request.kind)
        await press('Add a key')
        await type(field('Key', 1), 'who')

        await pick('actor.email', 1)
        await later()

        expect(saved()?.mapping).toEqual({ tag: 'x', who: '{{ actor.email }}' })
    })

    it('closes on Escape, and goes back to what opened it', async () => {
        await open({ tag: 'x' }, request.kind)
        await act(async () => {
            menu().open = true
        })
        const first = menu().querySelector('button') as HTMLElement
        first.focus()

        await act(async () => {
            first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        })

        expect(menu().open).toBe(false)
        expect(document.activeElement).toBe(menu().querySelector('summary'))
    })

    it('offers none for a box of JSON', async () => {
        await open({ count: 2 }, request.kind)

        expect(rows()).toHaveLength(1)
        expect(rows()[0]?.querySelector('details')).toBeNull()
    })

    it('offers none to who may only look', async () => {
        server.permissions = []
        const document = written({ tag: 'x' }, request.kind)
        server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
        await open({ tag: 'x' }, request.kind)

        expect(rows()).toHaveLength(1)
        expect(rows()[0]?.querySelector('details')).toBeNull()
    })
})
