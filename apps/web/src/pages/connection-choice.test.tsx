// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What the builder's choices of connection say of the limits on them (CFG-215, CFG-216): of an action, of a
// new action and of a channel.

import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConnectionView, ConnectorKindView, ExecutorKindView } from '../api.ts'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import {
    connectionAt,
    draftAt,
    press,
    render,
    scriptedPages,
    sent,
    server,
    settle
} from './project-pages.fixtures.tsx'

scriptedPages()

afterEach(async () => {
    await chooseLocale('en', false)
})

const OPEN = '0193a0c4-7e2a-7000-8000-000000000001'
const SHUT = '0193a0c4-7e2a-7000-8000-000000000002'
const GUARDED = '0193a0c4-7e2a-7000-8000-000000000003'
const run: ExecutorKindView = { kind: 'github.workflow_dispatch', name: 'CI workflow', settings: [] }

const kind: ConnectorKindView = {
    kind: 'github',
    name: 'GitHub',
    version: '0.0.0',
    capabilities: ['executor', 'notifier'],
    executorKinds: [run.kind],
    executors: [run],
    connection: null
}
const chatKind: ConnectorKindView = {
    kind: 'google_chat',
    name: 'Google Chat',
    version: '0.0.0',
    capabilities: ['notifier'],
    executorKinds: [],
    executors: [],
    connection: null
}

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const environments = [
    { id: 'staging', name: 'Staging', color: 'teal' },
    { id: 'production', name: 'Production', color: 'orange', protected: true }
]
const action = (connection: string, on: string[] = []) => ({
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: on },
    lock: { scope: 'release' },
    executor: { connection, kind: run.kind, config: {} }
})

const rows = (of = 'github'): ConnectionView[] => [
    connectionAt({ id: OPEN, kind: of, name: 'Open', status: 'ok', projectMayUse: true }),
    connectionAt({ id: SHUT, kind: of, name: 'Shut', status: 'ok', projectMayUse: false }),
    connectionAt({
        id: GUARDED,
        kind: of,
        name: 'Guarded',
        status: 'ok',
        projectMayUse: true,
        protectedOnly: true
    })
]

async function open(
    path: string,
    document: Record<string, unknown> = {},
    { connections = rows(), published }: { connections?: ConnectionView[]; published?: unknown } = {}
) {
    server.connectorKinds = [kind, chatKind]
    server.connections = connections
    server.draft = draftAt(1, { ...starter, environments, ...document })
    if (published) {
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: { ...starter, environments, ...published }
        }
    }
    await render(`/projects/web/configure/${path}`)
    await settle()
}

const executor = (connection: string, on = ['production'], more: Parameters<typeof open>[2] = {}) =>
    open('actions/deploy?section=executor', { actions: [action(connection, on)] }, more)

/** The select under a label, in the dialog where one is open. */
const select = (words = 'Connection') => {
    const within = document.querySelector('dialog') ?? document.body
    const label = [...within.querySelectorAll('label')].find((each) => each.textContent === words)

    return document.getElementById(label?.htmlFor ?? '') as HTMLSelectElement
}
const choices = (words?: string) =>
    [...select(words).options].map((each) => `${each.textContent}${each.disabled ? ' ✕' : ''}`)
/** What is said under the select, as it is tied to it. */
const said = (words?: string) =>
    (select(words).getAttribute('aria-describedby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join('')
async function choose(value: string, words?: string) {
    await act(async () => {
        const field = select(words)

        field.value = value
        field.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}

const SHUT_HELP =
    'A connection marked “not for this project” is limited to other projects. An owner or admin of the organization can add this one on the connection’s page.'
const SHUT_CHOSEN = 'This project may not use the connection chosen, so nothing would go through it.'

describe('the connection of an action', () => {
    it('cannot be one the project may not use, which is named with why', async () => {
        await executor(OPEN)

        expect(sent('GET', '/connections?project=web')).toHaveLength(1)
        expect(choices()).toEqual(['Open', 'Shut (not for this project) ✕', 'Guarded'])
        expect(said()).toBe(SHUT_HELP)
    })

    it('keeps one that is chosen already, and says what follows', async () => {
        await executor(SHUT)

        expect(choices()).toContain('Shut (not for this project)')
        expect(select().value).toBe(SHUT)
        expect(said()).toContain(SHUT_CHOSEN)
    })

    it('can go back to the one that is published, which publishing only warns of', async () => {
        await executor(OPEN, ['production'], { published: { actions: [action(SHUT)] } })

        expect(choices()).toContain('Shut (not for this project)')
    })

    it('says nothing where the server does not say whether the project may', async () => {
        const unknown = rows().map(({ projectMayUse: _, ...row }) => row)
        await executor(OPEN, ['production'], { connections: unknown })

        expect(choices()).toEqual(['Open', 'Shut', 'Guarded'])
        expect(said()).toBe('')
    })

    it('says which environments of the action nothing is sent for through a protected-only one', async () => {
        await executor(GUARDED, ['staging', 'production'])

        expect(choices()).toContain('Guarded (protected environments only)')
        expect(said()).toBe(
            'This connection sends only to protected environments, so nothing is sent through it for Staging.'
        )
    })

    it('says that an action with no protected environment would not be sent at all', async () => {
        await executor(GUARDED, ['staging'])

        expect(said()).toContain('this action has none, so it would not be sent at all.')
    })

    it('says nothing of a protected-only one where every environment of the action is protected', async () => {
        await executor(GUARDED, ['production'])

        expect(choices()).toContain('Guarded')
        expect(said()).toBe(SHUT_HELP)
    })
})

describe('the connection of a new action', () => {
    it('cannot be one the project may not use, and says what a protected-only one leaves out', async () => {
        await open('actions')
        await press('New action')
        const staging = [...(document.querySelector('dialog')?.querySelectorAll('label') ?? [])].find(
            (each) => each.textContent === 'Staging'
        ) as HTMLLabelElement
        await act(async () => staging.querySelector('input')?.click())
        await settle()

        expect(choices('Runs').slice(1)).toEqual([
            'CI workflow · Open',
            'CI workflow · Shut (not for this project) ✕',
            'CI workflow · Guarded (protected environments only)'
        ])
        // Nothing is chosen yet: only why one cannot be.
        expect(said('Runs')).toBe(SHUT_HELP)

        await choose(`${GUARDED} ${run.kind}`, 'Runs')

        expect(said('Runs')).toContain('this action has none, so it would not be sent at all.')
    })
})

describe('the connection of a channel', () => {
    const channel = (connection: string) => ({
        id: 'releases',
        name: 'Releases',
        kind: 'google_chat',
        connection,
        target: 'spaces/AAAA'
    })

    it('cannot be one the project may not use; protected-only is nothing to a channel', async () => {
        await open('channels', { channels: [] }, { connections: rows('google_chat') })
        await press('Add a channel')

        expect(choices().slice(1)).toEqual(['Open', 'Shut (not for this project) ✕', 'Guarded'])
        expect(said()).toBe(SHUT_HELP)
    })

    it('keeps the one it was written with, to go back to', async () => {
        await open('channels', { channels: [channel(SHUT)] }, { connections: rows('google_chat') })
        const change = document.querySelector('[aria-label="Change Releases"]') as HTMLButtonElement
        await act(async () => change.click())
        await settle()

        expect(said()).toContain(SHUT_CHOSEN)
        await choose(OPEN)
        expect(choices()).toContain('Shut (not for this project)')
        expect(said()).toBe(SHUT_HELP)
    })

    it('can go back to the one that is published, after the draft has moved off it', async () => {
        await open(
            'channels',
            { channels: [channel(OPEN)] },
            { connections: rows('google_chat'), published: { channels: [channel(SHUT)] } }
        )
        const change = document.querySelector('[aria-label="Change Releases"]') as HTMLButtonElement
        await act(async () => change.click())
        await settle()

        expect(choices()).toContain('Shut (not for this project)')
    })

    it('says it in Thai', async () => {
        await chooseLocale('th', false)
        await open('actions/deploy?section=executor', { actions: [action(SHUT)] })

        expect(document.body.textContent).toContain('Shut (โปรเจกต์นี้ใช้ไม่ได้)')
    })
})
