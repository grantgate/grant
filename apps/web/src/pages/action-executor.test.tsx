// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What an action runs, on its page: the connection, the kind and the settings written into the draft.
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import type { ExecutorKindView } from '../api.ts'
import { starterDocument } from '../draft-data.ts'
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
        setting('repo', 'Repository', { required: true, fromSource: { kind: 'github', field: 'repo' } }),
        setting('workflow', 'Workflow', { required: true, example: 'deploy.yml' }),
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
        setting('accept', 'Accept', { default: '2xx' })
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
    server.localExecutors = [{ kind: 'manual.checklist', name: 'A checklist', settings: [] }]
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

    it('writes a choice and a number, and neither once left to the default', async () => {
        await open({ executor: { connection: HOOKS, kind: request.kind, config: {} } })
        expect(options('Method')).toEqual(['Left at POST', 'GET', 'POST'])

        await choose('Method', 'GET')
        await write('Timeout', '500')
        expect(saved()?.executor.config).toEqual({ method: 'GET', timeoutMs: 500 })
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

    it('draws a setting only while the choice it goes with says so, and keeps what it holds', async () => {
        await open({ executor: { connection: HOOKS, kind: request.kind, config: { query: 'all' } } })
        expect(section().textContent).not.toContain('Query')

        await choose('Method', 'GET')
        expect(field('Query').value).toBe('all')
        await choose('Method', '')

        expect(section().textContent).not.toContain('Query')
        expect(saved()?.executor.config).toEqual({ query: 'all' })
    })

    it('says what of the settings is changed in the JSON', async () => {
        const config = { extra: 1, path: ['a'] }
        await open({ executor: { connection: HOOKS, kind: request.kind, config } })

        expect(section().textContent).toContain('Headers: changed in the JSON of the configuration.')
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
    const press = (within: ParentNode, words: string) =>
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
        await press(document, 'Check')
        expect(section().textContent).toContain('The connections could not be read.')
        expect(onWide('Not there.')).toBe(1)

        server.connectionsDown = false
        await press(section(), 'Try again')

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
