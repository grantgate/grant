// SPDX-License-Identifier: Apache-2.0
// The projects under examples/, from their import to the cards their releases are told of with. What they
// show of a release is what a team moving here from a chat release bot goes by.

import { parseConfig } from '@grantgate/config-model'
import { type CalendarState, evaluateActionRules } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    EXAMPLES,
    type Example,
    type ExampleServer,
    json,
    SPACE,
    shown,
    startServer
} from './examples.fixtures.ts'
import { runRuleContext } from './run-shared.ts'

const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
/** No freeze and no business hours, as the examples have none. */
const OPEN: CalendarState = {
    frozen: false,
    freezeReason: null,
    freezeEndsAt: null,
    withinBusinessHours: null,
    outsideHoursPolicy: null,
    validFrom: 0,
    validUntil: Number.MAX_SAFE_INTEGER
}

let server: ExampleServer

beforeEach(async () => {
    server = await startServer()
})

afterEach(() => server.close())

/** Announces to an installed example and posts what that queued. */
async function released(name: Example, body: Record<string, unknown>) {
    const project = await server.install(name)
    const answered = await project.announce(body)
    const release = (await json(answered)).release as Record<string, any>

    expect(answered.status).toBe(201)
    await server.postCards()
    return { project, release }
}

describe('the example projects', () => {
    it.each(EXAMPLES)('imports %s and publishes it with no error', async (name) => {
        await server.install(name)
    })

    it('posts a ready card that names the repository and tag, with the commit’s first nine characters', async () => {
        await released('acme-web', {
            tag: 'v1.4.2',
            commit: COMMIT,
            url: 'https://ci.acme.example/builds/7',
            fields: { image: 'registry.acme.example/web:1.4.2' }
        })

        expect(server.messages.map((message) => message.space)).toEqual([SPACE])
        expect(shown(server.messages[0])).toEqual({
            title: 'A web build is ready',
            subtitle: 'acme/web · v1.4.2',
            facts: { Image: 'registry.acme.example/web:1.4.2', Commit: 'a1b2c3d4e' },
            // The link to the release: there is no build link to show yet.
            buttons: ['Release notes']
        })
    })

    it('shows a dash for what a release has none of, and no link without an address', async () => {
        await released('acme-web', { tag: 'v1.4.2' })

        expect(shown(server.messages[0])).toMatchObject({ facts: { Image: '-', Commit: '-' }, buttons: [] })
    })

    it('escapes what the pipeline sent', async () => {
        await released('acme-app', { tag: 'v1.4.2', fields: { runtime_version: '<b>14</b>&latest' } })

        expect(shown(server.messages[0]).facts['Runtime version']).toBe('&lt;b&gt;14&lt;/b&gt;&amp;latest')
    })

    it('posts a failed build’s card with no buttons to run anything', async () => {
        await released('acme-web', { tag: 'v1.4.2', status: 'failed', commit: COMMIT })

        expect(shown(server.messages[0])).toMatchObject({
            title: 'Release failed',
            buttons: ['Open in Grant']
        })
    })

    it('changes the card where it stands when a ready build fails later', async () => {
        const { project } = await released('acme-web', { tag: 'v1.4.2', commit: COMMIT })

        await project.announce({ tag: 'v1.4.2', commit: COMMIT, status: 'failed' })
        await server.postCards()

        expect(server.messages.map((message) => [shown(message).title, message.updates])).toEqual([
            ['Release failed', 1]
        ])
    })

    it.each<[Example, string, string | null]>([
        ['acme-app', 'v1.3.0', 'build'],
        ['acme-app', 'v1.3.1', 'update']
    ])('recommends for %s %s by its published rules: %s', async (name, tag, recommended) => {
        const { project, release } = await released(name, { tag })
        const published = await server.store.getPublished(project.projectId)
        const { config } = parseConfig(published?.document)
        const row = await server.store.findProject(server.orgId, name)
        const found = await server.store.getRelease({ orgId: server.orgId }, release.id)

        if (!config || !row || !found) throw new Error('the example was not installed as expected')

        // As run start judges them.
        const context = runRuleContext({
            release: found,
            config,
            project: row,
            environment: config.environments[0] ?? null,
            calendar: OPEN,
            now: new Date()
        })

        expect(evaluateActionRules(config.rules, context).recommendedActionId).toBe(recommended)
    })

    it.todo('names the recommended action on the ready card')
    it.todo('offers a button for each action on the ready card, the recommended one first')
    it.todo('lists who made a release and what changed')
    it.todo('links the build')
})
