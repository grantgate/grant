// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// New action, from the list: what it asks, and what it writes into the draft.
import { focusManager } from '@tanstack/react-query'
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import {
    connectionAt,
    draftAt,
    press,
    queries,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

const CONNECTION = '0193a0c4-7e2a-7000-8000-000000000001'
const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const guarded = { ...starter, environments: [{ ...starter.environments[0], protected: true }] }
const text = (key: string, label: string, over: Record<string, unknown> = {}) => ({
    key,
    label,
    help: `The ${key}.`,
    type: 'text' as const,
    required: true,
    ...over
})
const workflow = {
    kind: 'github.workflow_dispatch',
    name: 'CI workflow',
    settings: [
        text('repo', 'Repository', { fromSource: { kind: 'github', field: 'repo' }, example: 'acme/web' }),
        text('workflow', 'Workflow'),
        text('ref', 'Branch', { required: false })
    ]
}

const published = (document: unknown) => {
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}
const open = async (document: unknown = guarded, from = () => press('New action')) => {
    server.connections = [connectionAt({ id: CONNECTION, kind: 'github', name: 'Acme CI' })]
    server.connectorKinds = [
        {
            kind: 'github',
            name: 'CI',
            version: '0.0.0',
            capabilities: ['executor'],
            executorKinds: [workflow.kind],
            executors: [workflow],
            connection: null
        }
    ]
    server.localExecutors = [{ kind: 'manual.checklist', name: 'A checklist', settings: [] }]
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/actions')
    await from()
}

const dialog = () => window.document.querySelector('dialog')
const labelled = (label: string) => {
    const found = [...(dialog()?.querySelectorAll('label') ?? [])].find((each) => each.textContent === label)
    if (!found) throw new Error(`No field "${label}" in: ${dialog()?.textContent}`)

    return (found.querySelector('input') ?? window.document.getElementById(found.htmlFor)) as HTMLInputElement
}
const fields = () => [...(dialog()?.querySelectorAll('.label') ?? [])].map((each) => each.textContent)
const write = (label: string, value: string) => type(labelled(label), value)
const tick = async (label: string) => {
    await act(async () => labelled(label).click())
    await settle()
}
const choose = async (label: string, option: string) => {
    const select = labelled(label) as unknown as HTMLSelectElement
    const value = [...select.options].find((each) => each.textContent === option)?.value as string
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, value)
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}
const readKinds = async () => {
    await act(async () => void queries.invalidateQueries({ queryKey: ['executor-kinds'] }))
    await settle()
}
const actions = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { actions: unknown[] } } | undefined)?.document.actions

describe('a new action', () => {
    it('asks what a run cannot do without, says what will guard it, and writes only that', async () => {
        await open()
        await write('What the button says', 'Deploy')
        await tick('Production')
        await choose('Runs', 'CI workflow · Acme CI')

        expect(fields()).toEqual([
            'What the button says',
            'Kinds of release it is for',
            'Where it can run',
            'Runs',
            'Repository',
            'Workflow'
        ])
        expect(dialog()?.textContent).toContain(
            'A run of it will start after a confirm, a passkey and 1 approval.'
        )

        await write('Repository', 'acme/web')
        await write('Workflow', 'deploy.yml')
        await press('Create')

        expect(dialog()).toBeNull()
        expect(actions()).toEqual([
            {
                id: 'deploy',
                label: 'Deploy',
                availability: { releaseTypes: ['release'], environments: ['production'] },
                executor: {
                    connection: CONNECTION,
                    kind: 'github.workflow_dispatch',
                    config: { repo: 'acme/web', workflow: 'deploy.yml' }
                }
            }
        ])
        expect([...window.document.querySelectorAll('.actrow h2')].map((each) => each.textContent)).toEqual([
            'Deploy'
        ])
    })

    it('leaves a setting at its default unless it is changed, and takes no published id again', async () => {
        const strict = {
            kind: 'manual.checklist',
            name: 'A checklist',
            settings: [
                {
                    key: 'sign',
                    label: 'Sign off',
                    help: '',
                    type: 'boolean' as const,
                    required: true,
                    default: true
                },
                { key: 'items', label: 'Items', help: '', type: 'list' as const, required: true, default: [] }
            ]
        }
        const tell = { id: 'tell-the-team', label: 'Tell the team' }
        published({ ...guarded, actions: [tell] })
        await open()
        server.localExecutors = [strict]
        await readKinds()
        await write('What the button says', 'Tell the team')
        await choose('Runs', 'A checklist')
        await press('Create')

        expect(actions()).toMatchObject([
            { id: 'tell-the-team-2', executor: { config: { sign: true, items: [] } } }
        ])
    })

    it('says that rules, and business hours where they do, may ask for more', async () => {
        const hours = { businessHours: { days: {}, outside: 'require_approval' } }
        await open({ ...starter, environments: [{ id: 'dev', name: 'Dev', policies: hours }] })
        await tick('Dev')

        expect(dialog()?.textContent).toContain(
            'Nobody will have to confirm or approve a run of it, though rules or business hours may ask for it.'
        )
    })

    it('names the places that ask the same as a sentence does', async () => {
        const place = (id: string, required: number) => ({
            id,
            name: id.toUpperCase(),
            policies: { approvals: { required } }
        })
        const environments = [place('a', 1), place('b', 1), place('c', 1), place('d', 0)]
        await open({ ...starter, environments })
        for (const name of ['A', 'B', 'C', 'D']) await tick(name)

        expect(dialog()?.textContent).toContain(
            'A run of it will start after 1 approval on A, B and C. Rules may ask for more.'
        )
    })

    it('opens a new connection in a tab of its own, and reads them again on return', async () => {
        await open()
        const link = [...(dialog()?.querySelectorAll('a') ?? [])].find(
            (each) => each.textContent === 'Add a connection'
        )
        expect(link?.target).toBe('_blank')
        expect(link?.rel).toContain('noopener')

        await write('What the button says', 'Deploy')
        server.connections = [
            ...server.connections,
            connectionAt({ id: CONNECTION.replace(/1$/, '2'), kind: 'github', name: 'Other CI' })
        ]
        await act(async () => {
            focusManager.setFocused(false)
            focusManager.setFocused(true)
        })
        await settle()
        focusManager.setFocused(undefined)

        const select = labelled('Runs') as unknown as HTMLSelectElement
        expect([...select.options].map((each) => each.textContent)).toContain('CI workflow · Other CI')
        expect(labelled('What the button says').value).toBe('Deploy')
    })

    it('keeps the keyboard on New action once the first is made from the empty list', async () => {
        const first = () => window.document.querySelector<HTMLButtonElement>('.empty button')
        await open(guarded, () => act(async () => first()?.click()))
        await write('What the button says', 'Tell the team')
        await choose('Runs', 'A checklist')
        await press('Create')

        expect(first()).toBeNull()
        expect(window.document.activeElement).toBe(window.document.querySelector('.toolbar button'))
    })

    it('does not ask for what a source of the project gives', async () => {
        const source = { id: 'code', connection: CONNECTION, kind: 'github', repo: 'acme/web' }
        await open({ ...guarded, sources: [source] })
        await choose('Runs', 'CI workflow · Acme CI')

        expect(fields()).not.toContain('Repository')
        expect(fields()).toContain('Workflow')
    })

    it('says what is missing, and writes nothing until it is there', async () => {
        await open()
        await press('Create')

        expect(dialog()?.textContent).toContain('Say what the button says.')
        expect(dialog()?.textContent).toContain('Choose what it runs.')

        await write('What the button says', 'Deploy')
        await choose('Runs', 'CI workflow · Acme CI')
        await press('Create')

        expect(dialog()?.textContent).toContain('Fill this in: a run cannot do without it.')
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('makes a checklist with no connection and no environment', async () => {
        await open()
        await write('What the button says', 'Tell the team')
        await choose('Runs', 'A checklist')
        await press('Create')

        expect(actions()).toEqual([
            {
                id: 'tell-the-team',
                label: 'Tell the team',
                availability: { releaseTypes: ['release'], environments: [] },
                executor: { kind: 'manual.checklist', config: {} },
                lock: { scope: 'release' }
            }
        ])
    })

    it('is not offered over a list of actions that cannot be read, which it would replace', async () => {
        server.draft = draftAt(1, { ...guarded, actions: [null] })
        await render('/projects/web/configure/actions')

        expect(window.document.body.textContent).toContain('not a list')
        expect(window.document.body.textContent).not.toContain('New action')
    })

    it('is not offered to someone who may only look', async () => {
        server.permissions = []
        published(starter)
        await render('/projects/web/configure/actions')

        expect(window.document.body.textContent).toContain('No buttons yet')
        expect(window.document.body.textContent).not.toContain('New action')
    })
})
