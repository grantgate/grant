// SPDX-License-Identifier: Apache-2.0
// The projects under examples/, from their import to the cards their releases are told of with. What they
// show of a release is what a team moving here from a chat release bot goes by.
// PV numbers in test names are the parity checklist for teams moving from a chat release bot.

import { parseConfig } from '@grantgate/config-model'
import { type CalendarState, evaluateActionRules, runRuleContext } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    EXAMPLES,
    type Example,
    type ExampleServer,
    json,
    OWNER_EMAIL,
    pressable,
    SPACE,
    shown,
    startServer
} from './examples.fixtures.ts'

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

    it('posts a ready card that names the repository and tag, with the commit’s first nine characters (PV-01, PV-03)', async () => {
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

    it('shows a dash for what a release has none of, and no link without an address (PV-02, PV-06)', async () => {
        await released('acme-web', { tag: 'v1.4.2' })

        expect(shown(server.messages[0])).toMatchObject({ facts: { Image: '-', Commit: '-' }, buttons: [] })
    })

    it('escapes what the pipeline sent', async () => {
        await released('acme-app', { tag: 'v1.4.2', fields: { runtime_version: '<b>14</b>&latest' } })

        expect(shown(server.messages[0]).facts['Runtime version']).toBe('&lt;b&gt;14&lt;/b&gt;&amp;latest')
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
        ['web-v1.4.2', 'web', 'บิลด์เว็บพร้อมแล้ว'],
        ['mobile-v1.4.2', 'mobile', 'release ของแอปมือถือพร้อมแล้ว']
    ])('takes %s of one repository to its %s release type (PV-12)', async (tag, type, title) => {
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
    ])('recommends for %s %s by its published rules: %s (PV-09)', async (name, tag, recommended) => {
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
        ['acme-shop', 'mobile-v2.0.0', 'บิลด์และส่งขึ้น store · Production'],
        ['acme-shop', 'mobile-v2.0.1', 'ส่ง OTA update · Production'],
        // No rule speaks of the web: the card says nothing of it.
        ['acme-shop', 'web-v2.0.0', undefined]
    ])(
        'names on the ready card of %s %s what its rules recommend: %s (PV-08)',
        async (name, tag, suggested) => {
            await released(name, { tag })

            // The Thai example labels it in Thai.
            const label = name === 'acme-shop' ? 'แนะนำ' : 'Suggested'
            expect(shown(server.messages[0]).facts[label]).toBe(suggested)
        }
    )

    it.each<[Example, string]>([
        ['acme-web', 'v1.4.2'],
        ['acme-app', 'v1.3.0'],
        ['acme-shop', 'mobile-v2.0.0']
    ])('posts %s’s ready card as it is where runs are not turned on', async (name, tag) => {
        const { release } = await released(name, {
            tag,
            commit: COMMIT,
            url: 'https://ci.acme.example/builds/7'
        })
        // All of the message, with what differs from run to run named. It has no button to press.
        const sent = JSON.stringify(server.messages[0]?.body, null, 2)
            .replaceAll(release.id, '<release>')
            .replace(/"cardId": "[^"]*"/, '"cardId": "<card>"')
            .replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g, '<time>')

        await expect(`${sent}\n`).toMatchFileSnapshot(`../__snapshots__/examples/${name}.ready.json`)
    })

    it('writes the Thai example’s ready card in Thai, with when it was first announced in Bangkok', async () => {
        const { release } = await released('acme-shop', {
            tag: 'web-v1.4.2',
            commit: COMMIT,
            authors: [{ name: 'Kim Park', commits: 1 }]
        })
        const stored = await server.store.getRelease({ orgId: server.orgId }, release.id)
        // Bangkok is seven hours ahead of UTC all year.
        const bangkok = new Date((stored?.createdAt.getTime() ?? 0) + 7 * 3_600_000)

        expect(shown(server.messages[0])).toMatchObject({
            title: 'บิลด์เว็บพร้อมแล้ว',
            subtitle: 'acme/shop · web-v1.4.2',
            facts: {
                Commit: 'a1b2c3d4e',
                ประกาศครั้งแรกเมื่อ: bangkok.toISOString().slice(0, 16).replace('T', ' ')
            }
        })
        expect(JSON.stringify(server.messages[0]?.body)).toContain('ผู้เขียน')
    })

    it('lists who made a release and what changed (PV-04, PV-05, PV-07)', async () => {
        await released('acme-web', {
            tag: 'v1.4.2',
            authors: [
                { name: 'Lee Cho', commits: 0 },
                { name: 'Kim Park', commits: 1 },
                { name: 'Sam Ito', commits: 2 }
            ],
            changes: [{ message: 'fix: <b>the</b> login' }, { message: 'feat: a new page\nand more' }]
        })

        // biome-ignore lint/suspicious/noExplicitAny: a posted card, read loosely.
        const posted = server.messages[0]?.body as any
        const { sections } = posted.cardsV2[0].card
        const under = (header: string) =>
            sections.find((section: { header?: string }) => section.header?.startsWith(header))

        // Never folded away, the most commits first; an author with none is a name alone.
        expect(under('Who made it')).toEqual({
            header: 'Who made it',
            widgets: [{ textParagraph: { text: 'Sam Ito · 2 commits<br>Kim Park · 1 commit<br>Lee Cho' } }]
        })
        // Every change is folded, under a heading that says how many, a line each as it was sent.
        expect(under('What changed')).toEqual({
            header: 'What changed (2)',
            collapsible: true,
            uncollapsibleWidgetsCount: 0,
            widgets: [{ textParagraph: { text: 'fix: &lt;b&gt;the&lt;/b&gt; login<br>feat: a new page' } }]
        })
    })

    it('links the build', async () => {
        await released('acme-web', { tag: 'v1.4.2', buildUrl: 'https://ci.acme.example/builds/7' })

        const card = JSON.stringify(server.messages[0]?.body)
        expect(card).toContain('"url":"https://ci.acme.example/builds/7"')
        expect(shown(server.messages[0]).buttons).toEqual(['Build log'])
    })
})

describe('the buttons on the ready cards, where runs are turned on', () => {
    beforeEach(async () => {
        await server.close()
        server = await startServer({ runActions: true })
    })

    const offered = () => pressable(server.messages[0]).map(({ parameters }) => parameters.actionId)

    it.each<[Example, string, string[], boolean]>([
        ['acme-app', 'v1.3.0', ['build', 'update'], true],
        ['acme-app', 'v1.3.1', ['update', 'build'], true],
        ['acme-shop', 'mobile-v2.0.0', ['build', 'update'], true],
        ['acme-shop', 'mobile-v2.0.1', ['update', 'build'], true],
        // No rule speaks of the web, so nothing is recommended there.
        ['acme-shop', 'web-v2.0.0', ['deploy-web'], false],
        ['acme-web', 'v1.4.2', ['deploy'], true]
    ])('offers for %s %s: %j (PV-08)', async (name, tag, actions, recommends) => {
        const { release } = await released(name, { tag })
        const buttons = pressable(server.messages[0])

        expect(offered()).toEqual(actions)
        // The recommended one is first and filled. The web’s deploy is filled by its own style.
        expect(buttons.map(({ filled }) => filled)).toEqual(
            actions.map((actionId, at) => (at === 0 && recommends) || actionId === 'deploy-web')
        )
        for (const [at, { parameters }] of buttons.entries()) {
            expect(parameters).toEqual({
                v: '1',
                op: 'run',
                releaseId: release.id,
                releaseRevision: '1',
                actionId: actions[at],
                environmentId: 'production',
                rev: '1'
            })
        }
    })

    it('posts a failed build’s card with no buttons to run anything (PV-10)', async () => {
        await released('acme-web', { tag: 'v1.4.2', status: 'failed', commit: COMMIT })

        expect(shown(server.messages[0])).toMatchObject({
            title: 'Release failed',
            buttons: ['Open in Grant']
        })
    })

    it('takes the buttons off the card of a build that fails, and puts the next one’s on', async () => {
        const { project } = await released('acme-web', { tag: 'v1.4.2', commit: COMMIT })
        const revisions = () =>
            pressable(server.messages[0]).map(({ parameters }) => parameters.releaseRevision)

        await project.announce({ tag: 'v1.4.2', commit: COMMIT, status: 'failed' })
        await server.postCards()
        expect(revisions()).toEqual([])

        await project.announce({ tag: 'v1.4.2', commit: `b${COMMIT.slice(1)}` })
        await server.postCards()
        expect(server.messages).toHaveLength(1)
        expect(revisions()).toEqual(['2'])
    })

    it('starts the run the recommended button names, and tells the next person who holds it', async () => {
        await released('acme-app', { tag: 'v1.3.0' })
        const [build] = pressable(server.messages[0])

        if (!build) throw new Error('the card has no button')

        const answer = await server.pressInChat(build)
        const link = /<(https:[^|>]+)\|/.exec(answer)?.[1] as string

        expect(answer).toContain('“Build and submit to the stores” for v1.3.0 on Production')

        const started = await server.confirm(link)

        expect(started).toMatchObject({ http: 201, run: { status: 'queued' } })

        const again = /<(https:[^|>]+)\|/.exec(await server.pressInChat(build))?.[1] as string

        expect(await server.confirm(again)).toMatchObject({
            http: 409,
            code: 'run.lock_conflict',
            holder: { id: started.run.id }
        })
        await server.work()
        expect(server.github.runs.map((run) => run.inputs)).toStrictEqual([
            { release_tag: 'v1.3.0', requested_by: OWNER_EMAIL, action: 'build' }
        ])
    })

    /** The nth button of the card pressed in Chat, and its link confirmed. */
    async function start(at = 0) {
        const button = pressable(server.messages[0])[at]

        if (!button) throw new Error(`the card has no button ${at}`)

        const answer = await server.pressInChat(button)

        return server.confirm(/<(https:[^|>]+)\|/.exec(answer)?.[1] as string)
    }

    const statusOf = async (id: string) => (await server.store.getRun(id))?.status

    it('does not run the two buttons of one release at once', async () => {
        await released('acme-app', { tag: 'v1.3.0' })
        const first = await start(0)

        expect(await start(1)).toMatchObject({
            http: 409,
            code: 'run.lock_conflict',
            holder: { id: first.run.id }
        })
    })

    it('sends a single button’s run on the branch, naming who asked and no action (PV-18, PV-19, PV-20)', async () => {
        await released('acme-web', { tag: 'v1.4.2' })
        await start()
        await server.work()

        expect(
            server.github.runs.map(({ workflow, ref, inputs }) => ({ workflow, ref, inputs }))
        ).toStrictEqual([
            {
                workflow: 'ship.yml',
                ref: 'main',
                inputs: { release_tag: 'v1.4.2', requested_by: OWNER_EMAIL }
            }
        ])
    })

    it('frees the release when GitHub refuses the send, and says why (PV-17)', async () => {
        await released('acme-web', { tag: 'v1.4.2' })
        server.github.failNext('dispatch', { status: 422, body: { message: 'Unexpected inputs provided' } })

        const refused = await start()
        await server.work()

        expect(await server.store.getRunDetail(refused.run.id)).toMatchObject({
            status: 'dispatch_failed',
            result: { error: { message: 'ship.yml does not declare every input Grant sends.' } }
        })
        expect(await start()).toMatchObject({ http: 201 })
    })

    it('ends a run as its workflow run ends', async () => {
        await released('acme-web', { tag: 'v1.4.2' })
        const { run } = await start()
        await server.work()
        expect(await statusOf(run.id)).toBe('running')

        server.github.updateRun(server.github.runs[0]?.id as number, {
            status: 'completed',
            conclusion: 'success'
        })
        await server.look()

        expect(await statusOf(run.id)).toBe('succeeded')
    })
})
