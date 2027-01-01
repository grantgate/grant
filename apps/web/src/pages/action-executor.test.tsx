// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What an action runs, on its page: the connection, the kind and the settings written into the draft.
import { focusManager, onlineManager } from '@tanstack/react-query'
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

const CI = '0193a0c4-7e2a-7000-8000-000000000001'
const SPARE = '0193a0c4-7e2a-7000-8000-000000000002'
const HOOKS = '0193a0c4-7e2a-7000-8000-000000000003'
const setting = (key: string, label: string, over: Record<string, unknown> = {}) => ({
    key,
    label,
    help: `The ${key}.`,
    type: 'text' as const,
    ...over
})
const workflow: ExecutorKindView = {
    kind: 'github.workflow_dispatch',
    name: 'CI workflow',
    description: 'Starts a workflow.',
    settings: [
        setting('repo', 'Repository', {
            required: true,
            fromSource: { kind: 'github', field: 'repo' },
            lookup: { resource: 'repos' }
        }),
        setting('workflow', 'Workflow', {
            required: true,
            example: 'deploy.yml',
            lookup: { resource: 'workflows', params: { repo: 'repo' } }
        }),
        setting('ref', 'Branch', {
            fromSource: { kind: 'github', field: 'defaultBranch', matching: 'repo' }
        }),
        setting('includeGrantContext', 'Send the context', { type: 'boolean', default: true })
    ]
}
const request: ExecutorKindView = {
    kind: 'http.request',
    name: 'HTTP request',
    settings: [
        setting('method', 'Method', { type: 'choice', options: ['GET', 'POST'], default: 'POST' }),
        setting('path', 'Path'),
        setting('timeoutMs', 'Timeout', { type: 'number', default: 10_000 }),
        setting('headers', 'Headers', { type: 'map' }),
        setting('query', 'Query', { when: { key: 'method', is: ['GET'] } }),
        setting('accept', 'Accept', { default: '2xx' }),
        setting('auth', 'Authentication', {
            type: 'group',
            default: { type: 'none' },
            fields: [
                setting('type', 'Type', {
                    type: 'choice',
                    options: ['none', 'bearer', 'basic'],
                    required: true
                }),
                setting('username', 'Username', { when: { key: 'type', is: ['basic'] } }),
                setting('secret', 'Secret', { when: { key: 'type', is: ['bearer', 'basic'] } })
            ]
        }),
        setting('ran', 'Run at the target', {
            type: 'group',
            fields: [setting('pointer', 'Id', { required: true }), setting('urlPointer', 'Link')]
        })
    ]
}
const checklist: ExecutorKindView = {
    kind: 'manual.checklist',
    name: 'A checklist',
    settings: [
        setting('items', 'Items', {
            type: 'list',
            default: [],
            fields: [
                setting('id', 'Id'),
                setting('text', 'Text'),
                setting('required', 'Required', { type: 'boolean', default: true })
            ]
        })
    ]
}

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const sources = [{ id: 'code', connection: CI, kind: 'github', repo: 'acme/web', defaultBranch: 'main' }]
const ran = { connection: CI, kind: workflow.kind, config: { workflow: 'deploy.yml' } }
const action = (over: Record<string, unknown> = {}) => ({
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: [] },
    lock: { scope: 'release' },
    executor: ran,
    ...over
})

const offer = (kind: string, executors: ExecutorKindView[]) => ({
    kind,
    name: kind,
    version: '0.0.0',
    capabilities: ['executor'],
    executorKinds: executors.map((each) => each.kind),
    executors,
    connection: null
})
const open = async (over: Record<string, unknown> = {}, from: unknown[] = sources) => {
    server.connections = [
        connectionAt({ id: CI, kind: 'github', name: 'Acme CI', status: 'ok' }),
        connectionAt({ id: SPARE, kind: 'github', name: 'Spare CI', status: 'error' }),
        connectionAt({ id: HOOKS, kind: 'http', name: 'Acme hooks', status: 'ok' })
    ]
    server.connectorKinds = [offer('github', [workflow]), offer('http', [request])]
    server.localExecutors = [checklist]
    server.draft = draftAt(1, { ...starter, sources: from, actions: [action(over)] })
    await render('/projects/web/configure/actions/deploy?section=executor')
    await settle()
}

const section = () => document.getElementById('section-executor') as HTMLElement
const field = <T extends HTMLElement = HTMLInputElement>(words: string) => {
    const label = [...section().querySelectorAll('label')].find((each) => each.textContent === words)
    if (!label) throw new Error(`No field "${words}" in: ${section().textContent}`)
    return (label.querySelector('input') ?? document.getElementById(label.htmlFor)) as unknown as T
}
const options = (words: string) =>
    [...field<HTMLSelectElement>(words).options].map((each) => each.textContent)
const choose = async (words: string, value: string) => {
    const select = field<HTMLSelectElement>(words)
    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}
const click = async (node: HTMLElement) => {
    await act(async () => node.click())
    await settle()
}
const asked = () => document.querySelector('dialog')?.textContent
/** How often `words` are said in the section where the forms are shown: not in the copy for a phone. */
const onWide = (words: string) =>
    [...section().querySelectorAll('p')].filter(
        (each) => each.textContent?.includes(words) && !each.closest('.phone-only')
    ).length
const helpOf = (words: string) => field(words).closest('.control')?.querySelector('p.help')?.textContent
const answer = async (words: string) => {
    const button = [...document.querySelectorAll('dialog button')].find((each) => each.textContent === words)
    await click(button as HTMLElement)
}
const write = async (words: string, value: string) => {
    await type(field(words), value)
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 900)))
    await settle()
}
interface Saved {
    executor: { config: Record<string, unknown> } & Record<string, unknown>
}
const saved = () => {
    const body = sent('PUT', '/draft').at(-1)?.body as { document: { actions: Saved[] } } | undefined
    return body?.document.actions[0]
}

describe('what an action runs', () => {
    it('shows the connection, the kind and the settings, with what the project’s sources give', async () => {
        await open()

        expect(field<HTMLSelectElement>('Connection').value).toBe(CI)
        expect(field<HTMLSelectElement>('What it runs').value).toBe(workflow.kind)
        expect(section().textContent).toContain('Starts a workflow.')
        expect(field('Workflow').value).toBe('deploy.yml')
        expect(field('Repository').placeholder).toBe('acme/web')
        expect(field('Branch').placeholder).toBe('main')
        expect(section().textContent).toContain('Left empty, it is acme/web, from the project’s sources.')
        expect(field('Send the context').checked).toBe(true)
    })

    it('writes a text as it is typed, and none once it is emptied', async () => {
        await open()

        await write('Branch', 'release')
        expect(saved()?.executor.config).toEqual({ workflow: 'deploy.yml', ref: 'release' })
        await write('Branch', '')

        expect(saved()?.executor.config).toEqual({ workflow: 'deploy.yml' })
    })

    it('writes a tick only where it says other than leaving it out does', async () => {
        await open()

        await click(field('Send the context'))
        expect(saved()?.executor.config.includeGrantContext).toBe(false)
        await click(field('Send the context'))

        expect(saved()?.executor.config).not.toHaveProperty('includeGrantContext')
    })

    it('keeps the settings for another connection of the same kind, and says how it is', async () => {
        await open()

        await choose('Connection', SPARE)

        expect(asked()).toBeUndefined()
        expect(saved()?.executor).toEqual({ ...ran, connection: SPARE })
        expect(section().textContent).toContain('Its last check found a problem')
    })

    it('asks before the kind changes, naming what is cleared, and keeps all of it on no', async () => {
        await open({ mapping: { release_tag: '{{ release.tag }}' }, result: { mode: 'provider_status' } })

        await choose('Connection', HOOKS)

        expect(asked()).toContain('the setting Workflow')
        expect(asked()).toContain('; the mapping of release_tag; ')
        expect(asked()).toContain('the result mode provider_status')
        await answer('Cancel')

        expect(asked()).toBeUndefined()
        expect(sent('PUT', '/draft')).toEqual([])
        expect(field<HTMLSelectElement>('Connection').value).toBe(CI)
    })

    it('clears them on yes, and puts them back when that kind is chosen again', async () => {
        const mapping = { release_tag: '{{ release.tag }}' }
        await open({ mapping, result: { mode: 'provider_status' } })

        await choose('Connection', HOOKS)
        await answer('Change')

        expect(saved()?.executor).toEqual({ connection: HOOKS, kind: request.kind, config: {} })
        expect(saved()).not.toHaveProperty('mapping.release_tag')
        expect(saved()).not.toHaveProperty('result.mode')

        // Nothing was written for the other kind: there is nothing to ask about.
        await choose('Connection', CI)

        expect(asked()).toBeUndefined()
        expect(saved()).toMatchObject({ executor: ran, mapping, result: { mode: 'provider_status' } })
    })

    it('takes the connection away for a kind Grant runs itself, without asking where nothing is lost', async () => {
        await open({ executor: { connection: CI, kind: workflow.kind, config: {} } })

        await choose('Connection', '')

        expect(asked()).toBeUndefined()
        expect(saved()?.executor).toEqual({ kind: 'manual.checklist', config: {} })
        expect(options('What it runs')).toEqual(['A checklist', 'CI workflow, as you had it'])
    })

    it('writes a choice and a number', async () => {
        await open({ executor: { connection: HOOKS, kind: request.kind, config: {} } })
        expect(options('Method')).toEqual(['Left at POST', 'GET', 'POST'])

        await choose('Method', 'GET')
        await write('Timeout', '500')

        expect(saved()?.executor.config).toEqual({ method: 'GET', timeoutMs: 500 })
    })

    it('writes neither a choice nor a number once they are left to the default', async () => {
        const config = { method: 'GET', timeoutMs: 500 }
        await open({ executor: { connection: HOOKS, kind: request.kind, config } })

        await choose('Method', '')
        await write('Timeout', '')

        expect(saved()?.executor.config).toEqual({})
    })

    it('gives the branch of the source whose repository is the one written', async () => {
        const other = { id: 'api', connection: CI, kind: 'github', repo: 'acme/api', defaultBranch: 'trunk' }
        await open({}, [...sources, other])

        await write('Repository', 'ACME/Api')
        expect(field('Branch').placeholder).toBe('trunk')
        await write('Repository', 'acme/none')

        expect(field('Branch').placeholder).toBe('')
    })

    it('draws a setting only while its choice says so, and takes it away with the choice that goes', async () => {
        await open({ executor: { connection: HOOKS, kind: request.kind, config: { query: 'all' } } })
        expect(section().textContent).not.toContain('Query')

        await choose('Method', 'GET')
        expect(field('Query').value).toBe('all')
        await choose('Method', '')

        expect(section().textContent).not.toContain('Query')
        expect(saved()?.executor.config).toEqual({})
    })

    it('says what of the settings is changed in the JSON', async () => {
        const config = { extra: 1, path: ['a'] }
        await open({ executor: { connection: HOOKS, kind: request.kind, config } })

        expect(section().textContent).toContain('Path is written as something else')
        expect(section().textContent).toContain('It also writes extra: changed in the JSON')

        await choose('Method', 'GET')
        expect(saved()?.executor.config).toEqual({ ...config, method: 'GET' })
    })

    const hooked = (mode: string) => ({
        executor: { connection: HOOKS, kind: request.kind, config: {} },
        result: { mode }
    })
    const resultOf = () => (saved() as { result?: { mode?: string } } | undefined)?.result
    const pressIn = (within: ParentNode, words: string) =>
        click(
            [...within.querySelectorAll('button')].find((each) => each.textContent === words) as HTMLElement
        )

    it('offers a kind it left that nothing offers, with the connection it had', async () => {
        const gone = { connection: 'gone', kind: workflow.kind, config: { workflow: 'deploy.yml' } }
        await open({ executor: gone })

        await choose('Connection', HOOKS)
        await answer('Change')
        expect(options('What it runs')).toContain('CI workflow, as you had it')
        await choose('What it runs', workflow.kind)

        expect(saved()?.executor).toEqual(gone)
    })

    it('keeps what is written where there was no kind, and asks nothing', async () => {
        const mapping = { release_tag: 'x' }
        await open({ executor: { connection: CI, config: { workflow: 'deploy.yml' } }, mapping })

        await choose('What it runs', workflow.kind)

        expect(asked()).toBeUndefined()
        expect(saved()).toMatchObject({ executor: ran, mapping })
    })

    it('puts back the result mode a kind had, where the kinds between took it away', async () => {
        await open(hooked('fire_and_forget'))

        // The workflow takes the mode too, the checklist does not.
        await choose('Connection', CI)
        await choose('Connection', '')
        await answer('Change')
        expect(resultOf()?.mode).toBeUndefined()
        await choose('Connection', HOOKS)

        expect(resultOf()?.mode).toBe('fire_and_forget')
    })

    it('leaves the result mode someone has set since', async () => {
        await open(hooked('callback'))
        await choose('Connection', '')
        await answer('Change')

        const theirs = action({
            executor: { kind: 'manual.checklist', config: {} },
            result: { mode: 'manual' }
        })
        server.draft = draftAt(9, { ...starter, sources, actions: [theirs] })
        await refetchDraft()
        await choose('Connection', HOOKS)

        expect(resultOf()?.mode).toBe('manual')
    })

    it('counts settings and a mapping of any shape as lost, and puts them back as they were', async () => {
        await open({ executor: { ...ran, config: ['a'] }, mapping: ['b'] })

        await choose('Connection', HOOKS)
        expect(asked()).toContain('the settings as written; the mapping as written')
        await answer('Change')
        expect(saved()).not.toHaveProperty('mapping')
        await choose('Connection', CI)

        expect(saved()).toMatchObject({ executor: { ...ran, config: ['a'] }, mapping: ['b'] })
    })

    it('says what is wrong while the connections cannot be read, and tries again', async () => {
        server.connectionsDown = true
        await open()
        const pointer = ['actions', 0, 'executor', 'connection']
        server.check = {
            valid: false,
            errors: [{ code: 'CFG-201', severity: 'error', path: 'x', pointer, message: 'Not there.' }],
            warnings: []
        }
        await pressIn(document, 'Check')
        expect(section().textContent).toContain('The connections could not be read.')
        expect(onWide('Not there.')).toBe(1)

        server.connectionsDown = false
        await pressIn(section(), 'Try again')

        expect(field<HTMLSelectElement>('Connection').value).toBe(CI)
    })

    it('says once that there is nothing it runs', async () => {
        await open({ executor: undefined })

        expect(onWide('Error: ')).toBe(1)
    })

    it('takes no fraction where a whole number goes', async () => {
        await open({ executor: { connection: HOOKS, kind: request.kind, config: {} } })

        await write('Timeout', '0.5')

        expect(section().textContent).toContain('Write a whole number')
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('says what an empty box stands for', async () => {
        await open({ executor: { connection: HOOKS, kind: request.kind, config: {} } })

        expect(helpOf('Timeout')).toBe('The timeoutMs. Left empty, it is 10000.')
        expect(helpOf('Accept')).toBe('The accept. Left empty, it is 2xx.')
    })

    it('marks a required setting that is empty and that no source gives', async () => {
        await open({ executor: { ...ran, config: {} } })
        expect(helpOf('Workflow')).toBe('Still to be filled in. The workflow.')
        expect(helpOf('Repository')).not.toContain('Still to be filled in.')

        await write('Workflow', 'deploy.yml')

        expect(helpOf('Workflow')).toBe('The workflow.')
    })

    const openHooked = (config: Record<string, unknown>) =>
        open({ executor: { connection: HOOKS, kind: request.kind, config } })
    const openList = (config: Record<string, unknown>) => open({ executor: { kind: checklist.kind, config } })
    const all = (words: string) =>
        [...section().querySelectorAll('label')]
            .filter((label) => label.textContent === words)
            .map((label) => label.querySelector('input') ?? document.getElementById(label.htmlFor))
            .map((node) => node as HTMLInputElement)
    const press = (words: string) => {
        const found = [...section().querySelectorAll('button')].find(
            (each) => each.textContent === words || each.getAttribute('aria-label') === words
        )
        if (!found) throw new Error(`No button "${words}" in: ${section().textContent}`)
        return click(found)
    }
    const put = async (node: HTMLInputElement | undefined, value: string) => {
        await type(node as HTMLInputElement, value)
    }
    /** Past the pause after typing, so that what was written is saved. */
    const later = async () => {
        await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 900)))
        await settle()
    }

    it('writes names and their texts, and keeps to itself a row that cannot be kept', async () => {
        await openHooked({})

        await press('Add to Headers')
        expect(document.activeElement).toBe(all('Name')[0])
        await put(all('Value')[0], 'grant')
        expect(section().textContent).toContain('Name it, or it is not kept.')
        await later()
        expect(sent('PUT', '/draft')).toEqual([])
        await put(all('Name')[0], 'X-Source')
        await later()
        expect(saved()?.executor.config).toEqual({ headers: { 'X-Source': 'grant' } })

        await press('Remove X-Source from Headers')
        expect(saved()?.executor.config).toEqual({})
    })

    it('keeps to itself a second row of one name until it has a name of its own', async () => {
        await openHooked({ headers: { 'X-Source': 'grant' } })

        await press('Add to Headers')
        await put(all('Value')[1], 'again')
        await put(all('Name')[1], 'X-Source')
        expect(section().textContent).toContain('Another row has this name, so this one is not kept.')
        await later()
        expect(sent('PUT', '/draft')).toEqual([])
        await put(all('Name')[1], 'X-Other')
        await later()
        expect(saved()?.executor.config).toEqual({ headers: { 'X-Source': 'grant', 'X-Other': 'again' } })

        await press('Remove X-Source from Headers')
        await press('Remove X-Other from Headers')
        expect(saved()?.executor.config).toEqual({})
    })

    it('marks a required field of a group only once the group is there', async () => {
        await openHooked({})
        expect(helpOf('Id')).toBe('The pointer.')

        await write('Link', '/url')

        expect(helpOf('Id')).toBe('Still to be filled in. The pointer.')
    })

    it('writes the fields of a group, and drops what another choice has no use for', async () => {
        await openHooked({})
        expect(options('Type')[0]).toBe('Left at none')
        expect(section().textContent).not.toContain('Secret')

        await choose('Type', 'basic')
        await write('Username', 'deployer')
        await write('Secret', '{{ secrets.API_TOKEN }}')
        await choose('Type', 'bearer')
        expect(saved()?.executor.config).toEqual({
            auth: { type: 'bearer', secret: '{{ secrets.API_TOKEN }}' }
        })
        await choose('Type', '')

        // Nothing is left of the group, and nothing was published of it.
        expect(saved()?.executor.config).toEqual({})
    })

    it('adds, orders and removes the entries of a list', async () => {
        await openList({})

        await press('Add to Items')
        expect(document.activeElement).toBe(all('Id')[0])
        await put(all('Id')[0], 'notes')
        await press('Add to Items')
        await put(all('Id')[1], 'smoke')
        await click(all('Required')[1] as HTMLInputElement)
        await later()
        expect(saved()?.executor.config).toEqual({
            items: [{ id: 'notes' }, { id: 'smoke', required: false }]
        })

        await press('Move Items entry 2 up')
        expect(saved()?.executor.config.items).toEqual([{ id: 'smoke', required: false }, { id: 'notes' }])
        await press('Remove Items entry 1')
        expect(saved()?.executor.config.items).toEqual([{ id: 'notes' }])
        await press('Remove Items entry 1')

        expect(saved()?.executor.config).toEqual({})
    })

    const published = (executor: Record<string, unknown>) => {
        const document = { ...starter, sources, actions: [action({ executor })] }
        server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
    }
    const teammate = async (executor: Record<string, unknown>) => {
        server.draft = draftAt(9, { ...starter, sources, actions: [action({ executor })] })
        await refetchDraft()
    }
    const http = (config: Record<string, unknown>) => ({ connection: HOOKS, kind: request.kind, config })
    const secret = '{{ secrets.API_TOKEN }}'

    it.each([
        ['writes nothing of a group emptied, published or not', { type: 'bearer' }, {}],
        ['writes an empty group where the published one is written empty', {}, { auth: {} }]
    ])('%s', async (_, was, left) => {
        published(http({ auth: was }))
        await openHooked({ auth: { type: 'bearer' } })

        await choose('Type', '')

        expect(saved()?.executor.config).toEqual(left)
    })

    it('goes on writing the other rows while two have one name, and says which is not kept', async () => {
        await openHooked({ headers: { 'X-A': '1', 'X-B': '2' } })

        await put(all('Name')[1], 'X-A')
        await put(all('Value')[0], '3')
        await later()

        expect(saved()?.executor.config).toEqual({ headers: { 'X-A': '3' } })
        const said = all('Name').map((box) => box.closest('.control')?.querySelector('.fault')?.textContent)
        expect(said).toEqual([undefined, 'Another row has this name, so this one is not kept.'])
    })

    it('keeps the rows not written yet when the map changes from elsewhere', async () => {
        await openHooked({ headers: { 'X-A': '1' } })
        await press('Add to Headers')
        await put(all('Value')[1], 'half')

        await teammate(http({ headers: { 'X-A': '1', 'X-C': '3' } }))

        expect(all('Name').map((box) => box.value)).toEqual(['X-A', 'X-C', ''])
        expect(all('Value').map((box) => box.value)).toEqual(['1', '3', 'half'])
    })

    it('puts back what a choice took away when it is chosen again', async () => {
        await openHooked({ auth: { type: 'basic', username: 'deployer', secret } })

        await choose('Type', 'none')
        expect(saved()?.executor.config).toEqual({ auth: { type: 'none' } })
        await choose('Type', 'basic')

        expect(saved()?.executor.config).toEqual({ auth: { type: 'basic', username: 'deployer', secret } })
    })

    it('puts back into a group that had gone what its choice took', async () => {
        await openHooked({ auth: { type: 'bearer', secret } })

        await choose('Type', '')
        await choose('Type', 'bearer')

        expect(saved()?.executor.config).toEqual({ auth: { type: 'bearer', secret } })
    })

    it('compares an entry of a list with the published one of its name, wherever it stands', async () => {
        const items = [
            { id: 'a', text: '' },
            { id: 'b', text: 'two' }
        ]
        published({ kind: checklist.kind, config: { items } })
        await openList({ items })

        await press('Move Items entry 2 up')
        await put(all('Text')[1], 'x')
        await put(all('Text')[1], '')
        await later()

        // Emptied, it is written as the published entry of its id writes it: not as the one now in its place.
        expect(saved()?.executor.config.items).toEqual([items[1], items[0]])
    })

    it('asks for the choice of a group that is there without it, and shows no default of the whole', async () => {
        await openHooked({ auth: { secret } })

        expect(options('Type')[0]).toBe('Choose one')
        expect(helpOf('Type')).toBe('Still to be filled in. The type.')
    })

    it('leaves a map, a group and a list written as something else to the JSON', async () => {
        await openHooked({ headers: 'x', auth: ['basic'] })

        expect(section().textContent).toContain('Headers is written as something else')
        expect(section().textContent).toContain('Authentication is written as something else')
    })

    it('leaves a list of something else than entries to the JSON', async () => {
        await openList({ items: ['notes'] })

        expect(section().textContent).toContain('Items is written as something else')
    })

    it('says what the server’s check found of a group under it', async () => {
        await openHooked({ auth: { type: 'basic' } })
        const pointer = ['actions', 0, 'executor', 'config', 'auth']
        server.check = {
            valid: false,
            errors: [{ code: 'CFG-502', severity: 'error', path: 'x', pointer, message: 'No username.' }],
            warnings: []
        }

        await click(
            [...document.querySelectorAll('button')].find(
                (each) => each.textContent === 'Check'
            ) as HTMLElement
        )

        const group = field('Type').closest('.setgroup') as HTMLElement
        expect(group.textContent).toContain('No username.')
    })

    const reach = async (words: string) => {
        await act(async () => field(words).focus())
        await settle()
    }
    const lookups = () => server.requests.map((each) => each.url).filter((url) => url.includes('/lookup/'))
    const suggested = (words: string) => [...(field(words).list?.options ?? [])].map((each) => each.value)
    const listOf = (...values: string[]) => ({
        items: values.map((value) => ({ value, label: value })),
        incomplete: false
    })

    it('suggests what the connection has once a field is reached, of what the fields beside it say', async () => {
        server.lookups = { workflows: listOf('deploy.yml', 'release.yml'), repos: listOf('acme/web') }
        await open()
        expect(lookups()).toEqual([])

        await reach('Workflow')
        expect(lookups()).toEqual([`/api/v1/connections/${CI}/lookup/workflows?repo=acme%2Fweb&project=web`])
        expect(suggested('Workflow')).toEqual(['deploy.yml', 'release.yml'])
        await reach('Repository')

        expect(suggested('Repository')).toEqual(['acme/web'])
        expect(lookups()[1]).toBe(`/api/v1/connections/${CI}/lookup/repos?project=web`)
    })

    it('says why there is nothing to suggest, and takes what is typed all the same', async () => {
        const detail = 'Only owners can list every repository.'
        server.lookups = { repos: { code: 'auth.forbidden', detail } }
        await open()

        await reach('Repository')
        expect(helpOf('Repository')).toContain(`No suggestions. ${detail}`)
        await write('Repository', 'acme/api')

        expect(saved()?.executor.config.repo).toBe('acme/api')
    })

    it.each([
        [
            { items: [], incomplete: false, unusable: 'It has no workflow_dispatch.' },
            'It has no workflow_dispatch.'
        ],
        [{ ...listOf('a.yml'), incomplete: true }, 'Not all are suggested: type it if it is not among them.']
    ])('says what a list could not give', async (answer, note) => {
        server.lookups = { workflows: answer }
        await open()

        await reach('Workflow')

        expect(helpOf('Workflow')).toContain(note)
    })

    it('says in Thai under a box why what the list is of cannot be used', async () => {
        await chooseLocale('th')
        onTestFinished(async () => {
            await chooseLocale('en', false)
        })
        server.lookups = {
            workflows: {
                items: [],
                incomplete: false,
                unusable: 'deploy.yml on its default branch has no workflow_dispatch trigger.',
                unusableWords: { id: 'github.file_not_dispatched.default', params: { file: 'deploy.yml' } }
            }
        }
        await open()

        await reach('Workflow')

        expect(helpOf('Workflow')).toContain('deploy.yml บน default branch ไม่มี trigger')
        expect(helpOf('Workflow')).not.toContain('has no workflow_dispatch')
    })

    /** Lets the moment after typing, or before reading, pass. */
    const pause = async () => {
        await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 500)))
        await settle()
    }
    /** The clock a list's age is told by, a while on: what was read is stale then. */
    const whileLater = () => {
        const then = Date.now() + 2 * 60_000
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => then)
        onTestFinished(() => clock.mockRestore())
    }

    it('asks for the box that has the focus, and for no other', async () => {
        server.lookups = { workflows: listOf('deploy.yml'), repos: listOf('acme/web') }
        await open()
        await reach('Workflow')
        await reach('Repository')
        const before = lookups().length

        await type(field('Repository'), 'acme/a')
        await type(field('Repository'), 'acme/ap')
        await type(field('Repository'), 'acme/api')
        await pause()
        expect(lookups().slice(before)).toEqual([])

        await reach('Workflow')
        expect(lookups().slice(before)).toEqual([
            `/api/v1/connections/${CI}/lookup/workflows?repo=acme%2Fapi&project=web`
        ])
    })

    it('asks again when a box is reached whose list failed, or was read a while ago', async () => {
        server.lookups = { workflows: { code: 'lookup.rate_limited', detail: 'Try later.' } }
        await open()
        await reach('Workflow')
        expect(helpOf('Workflow')).toContain('No suggestions. Try later.')

        server.lookups = { workflows: listOf('deploy.yml') }
        await reach('Repository')
        await reach('Workflow')
        expect(suggested('Workflow')).toEqual(['deploy.yml'])
        expect(helpOf('Workflow')).not.toContain('No suggestions')

        const before = lookups().length
        await reach('Repository')
        await reach('Workflow')
        expect(lookups().filter((url) => url.includes('workflows')).length).toBe(2)
        whileLater()
        await reach('Repository')
        await reach('Workflow')
        expect(
            lookups()
                .slice(before)
                .filter((url) => url.includes('workflows')).length
        ).toBe(1)
    })

    it('does not ask again for a list that is on its way', async () => {
        server.lookups = { workflows: new Promise(() => {}) as never }
        await open()

        await reach('Workflow')
        await reach('Repository')
        await reach('Workflow')

        expect(lookups().filter((url) => url.includes('workflows')).length).toBe(1)
    })

    it('reads nothing for a return to the tab, or to the network', async () => {
        server.lookups = { workflows: listOf('deploy.yml') }
        await open()
        await reach('Workflow')
        const before = lookups().length
        whileLater()
        onTestFinished(() => focusManager.setFocused(undefined))

        await act(async () => {
            focusManager.setFocused(false)
            focusManager.setFocused(true)
            onlineManager.setOnline(false)
            onlineManager.setOnline(true)
        })
        await settle()

        expect(lookups().slice(before)).toEqual([])
    })

    it('reads nothing again for a window that was left and come back to', async () => {
        server.lookups = { workflows: listOf('deploy.yml') }
        await open()
        await reach('Workflow')
        const before = lookups().length
        whileLater()
        const away = vi.spyOn(document, 'hasFocus').mockReturnValue(false)

        // Leaving the window blurs the box with nowhere it went; coming back focuses it again.
        await act(async () => field('Workflow').blur())
        away.mockRestore()
        await reach('Workflow')

        expect(lookups().slice(before)).toEqual([])
    })

    it('keeps an earlier list that could not be read again, and says so', async () => {
        server.lookups = { workflows: listOf('deploy.yml') }
        await open()
        await reach('Workflow')
        server.lookups = { workflows: { code: 'lookup.unavailable', detail: 'It did not answer.' } }
        whileLater()

        await reach('Repository')
        await reach('Workflow')

        expect(suggested('Workflow')).toEqual(['deploy.yml'])
        expect(helpOf('Workflow')).toContain('The list could not be read again. It did not answer.')
        expect(helpOf('Workflow')).not.toContain('No suggestions')
    })

    it('has the server narrow a list that is not whole, by what is typed once typing stops', async () => {
        const part = (...values: string[]) => ({ ...listOf(...values), incomplete: true })
        const asks = () => lookups().map((url) => new URL(url, 'http://x').searchParams.get('q'))
        server.lookups = { workflows: part('a.yml') }
        await open({ executor: { ...ran, config: { repo: 'acme/web' } } })
        await reach('Workflow')
        expect(asks()).toEqual([null])

        server.lookups = { workflows: listOf('release.yml') }
        // Keys that follow each other: each sooner than the moment waited for.
        for (const typed of ['r', 're', 'rel']) {
            await type(field('Workflow'), typed)
            await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 50)))
        }
        expect(suggested('Workflow')).toEqual(['a.yml'])
        await pause()
        expect(asks()).toEqual([null, 'rel'])
        expect(suggested('Workflow')).toEqual(['release.yml'])

        // The last list stays while the next is read, and an emptied box has the first one again.
        server.lookups = { workflows: new Promise(() => {}) as never }
        await type(field('Workflow'), 'rele')
        await pause()
        expect(suggested('Workflow')).toEqual(['release.yml'])
        await type(field('Workflow'), '')
        await pause()
        expect(suggested('Workflow')).toEqual(['a.yml'])
    })

    it('does not have a whole list narrowed', async () => {
        server.lookups = { workflows: listOf('deploy.yml') }
        await open()
        await reach('Workflow')

        await type(field('Workflow'), 'dep')
        await pause()

        expect(lookups().length).toBe(1)
    })

    it('writes what is stored beside its label where the two differ', async () => {
        server.lookups = {
            workflows: {
                items: [
                    { value: 'deploy.yml', label: 'Deploy' },
                    { value: 'release.yml', label: 'release.yml' }
                ],
                incomplete: false
            }
        }
        await open()

        await reach('Workflow')

        const texts = [...(field('Workflow').list?.options ?? [])].map((each) => each.textContent)
        expect(texts).toEqual(['deploy.yml (Deploy)', 'release.yml'])
    })

    it('asks nothing where what a list is of is not known', async () => {
        await open({ executor: { ...ran, config: { repo: '{{ project.vars.REPO }}' } } })
        await reach('Workflow')

        expect(lookups()).toEqual([])
    })

    it('shows a connection and a kind that are not there as what is written', async () => {
        await open({ executor: { connection: 'gone', kind: 'gitlab.pipeline', config: { project: 'a' } } })

        expect(options('Connection')).toContain('missing: gone')
        expect(options('What it runs')).toContain('gitlab.pipeline (not offered here)')
        expect(section().textContent).toContain('Its settings are changed in the JSON of the configuration.')
    })

    it('says what the server’s check found at the setting it is of', async () => {
        await open()
        const pointer = ['actions', 0, 'executor', 'config', 'workflow']
        server.check = {
            valid: false,
            errors: [{ code: 'CFG-502', severity: 'error', path: 'x', pointer, message: 'No such file.' }],
            warnings: []
        }

        await click(
            [...document.querySelectorAll('button')].find(
                (each) => each.textContent === 'Check'
            ) as HTMLElement
        )

        expect(field('Workflow').closest('.control')?.textContent).toContain('No such file.')
    })

    it('says that an executor written as something else is changed in the JSON', async () => {
        await open({ executor: 'later' })

        expect(section().textContent).toContain('is not written as the builder can show it')
    })
})
