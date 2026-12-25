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

    it('refuses a tag no release type takes, and posts nothing', async () => {
        const project = await server.install('acme-shop')
        const refused = await project.announce({ tag: 'v1.4.2' })
        const problem = await json(refused)

        await server.postCards()

        expect(refused.status).toBe(422)
        expect(problem.code).toBe('release.no_matching_type')
        // What to do about it: the tags the project takes.
        expect(JSON.stringify(problem)).toContain('web-v')
        expect(JSON.stringify(problem)).toContain('mobile-v')
        expect(server.messages).toEqual([])
    })

    it.each([
        ['web-v1.4.2', 'web', 'A web build is ready'],
        ['mobile-v1.4.2', 'mobile', 'A mobile release is ready']
    ])('takes %s of one repository to its %s release type', async (tag, type, title) => {
        const { release } = await released('acme-shop', { tag })

        expect(release.type).toBe(type)
        expect(shown(server.messages[0])).toMatchObject({ title, subtitle: `acme/shop · ${tag}` })
    })

    it.each<[Example, string, string | null]>([
        ['acme-app', 'v1.3.0', 'build'],
        ['acme-app', 'v1.3.1', 'update'],
        ['acme-shop', 'mobile-v2.0.0', 'build'],
        ['acme-shop', 'mobile-v2.0.1', 'update'],
        ['acme-shop', 'web-v2.0.0', null]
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

    it.each<[Example, string, string | undefined]>([
        ['acme-app', 'v1.3.0', 'Build and submit to the stores · Production'],
        ['acme-app', 'v1.3.1', 'Send an over-the-air update · Production'],
        ['acme-shop', 'mobile-v2.0.0', 'Build and submit to the stores · Production'],
        ['acme-shop', 'mobile-v2.0.1', 'Send an over-the-air update · Production'],
        // No rule speaks of the web: the card says nothing of it.
        ['acme-shop', 'web-v2.0.0', undefined]
    ])('names on the ready card of %s %s what its rules recommend: %s', async (name, tag, suggested) => {
        await released(name, { tag })

        expect(shown(server.messages[0]).facts.Suggested).toBe(suggested)
    })

    it.todo('offers a button for each action on the ready card, the recommended one first')
    it.todo('lists who made a release and what changed')
    it.todo('links the build')
})
