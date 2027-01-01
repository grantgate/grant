// SPDX-License-Identifier: Apache-2.0
// The templates Grant ships with: listed, read, and each made into a project as a person makes it, on SQLite.

import { randomUUID } from 'node:crypto'
import { exportEnvelopeSchema } from '@grantgate/config-model'
import { templates } from '@grantgate/templates'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BASE, type ExampleServer, json, OWNER_EMAIL, startServer } from './examples.fixtures.ts'
import { appFor, clock, ids, person, setUp, store, tearDown } from './run-decision.fixtures.ts'

/** What each file says it is, as far as a test needs it. */
type Template = { kind: string; metadata: { id: string }; docs: { readme: string } }

const all = templates as readonly Template[]
const byId = (id: string) => all.find(({ metadata }) => metadata.id === id) as Template

/**
 * The steps of a new project's setup checklist that a template leaves not done, where the people it needs are
 * there: the first release, and what the template has no use for. A channel is added afterwards to every one.
 */
const LEFT: Record<string, string[]> = {
    'container-web-app': ['channels', 'first_release'],
    'static-site': ['channels', 'first_release'],
    'mobile-expo': ['channels', 'first_release'],
    'manual-checklist': ['source', 'channels', 'first_release']
}

/** A template with a protected environment takes two people: one to publish, and another to approve. */
const PROTECTED = ['container-web-app', 'mobile-expo']

/** What a person is asked for to make a project from a template, by template. */
const asked = (id: string): Record<string, string> =>
    id === 'manual-checklist'
        ? {}
        : { CONNECTION_GITHUB: server.connections.CONNECTION_GITHUB, REPO: 'acme/web' }

let server: ExampleServer

/** One person alone, unless the template takes two. */
async function serve(template?: string) {
    server = await startServer({ colleague: PROTECTED.includes(template ?? '') })
}

/**
 * A project made from a template under its own id, as a page makes it: with what the API gives, and
 * published. Nothing is wrong with it, and all that is warned of is that no channel hears of it yet: a channel
 * takes a connection, so no template has one.
 */
async function made(id: string, bindings = asked(id)) {
    const imported = await server.asOwner('POST', '/projects/import', {
        envelope: await json(await server.asOwner('GET', `/templates/${id}`)),
        project: { slug: id, name: id },
        bindings,
        reviewedRisks: true
    })
    const project = await json(imported)
    const warned = project.warnings.map((warning: { code: string }) => warning.code)

    expect([imported.status, project.errors, warned]).toEqual([201, [], ['CFG-711']])

    const published = await server.asOwner(
        'POST',
        `/projects/${id}/config/publish`,
        { acknowledgeWarnings: true },
        { 'if-match': imported.headers.get('etag') as string }
    )

    let answered = await json(published)

    expect(answered.status).toBe(PROTECTED.includes(id) ? 'pending_approval' : 'published')
    if (PROTECTED.includes(id)) {
        const draft = await server.asColleague('GET', `/projects/${id}/config/draft`)
        const approved = await server.asColleague(
            'POST',
            `/projects/${id}/config/revisions/${answered.revisionId}/approve`,
            { acknowledgeWarnings: true },
            { 'if-match': draft.headers.get('etag') as string }
        )
        answered = await json(approved)
        expect(answered).toMatchObject({ status: 'published' })
    }

    return project.project.id as string
}

async function notDone(slug: string) {
    const { items } = await json(await server.asOwner('GET', `/projects/${slug}/setup-checklist`))

    return (items as Array<{ key: string; state: string }>)
        .filter(({ state }) => state === 'not_done')
        .map(({ key }) => key)
}

describe('the built-in templates', () => {
    afterEach(() => server.close())

    it('lists them with what each says of itself', async () => {
        await serve()
        const listed = await server.asOwner('GET', '/templates')
        const { items } = await json(listed)

        expect(listed.status).toBe(200)
        expect(items.map((item: { id: string }) => item.id)).toEqual(all.map(({ metadata }) => metadata.id))
        expect(items.find(({ id }: { id: string }) => id === 'manual-checklist')).toEqual({
            id: 'manual-checklist',
            name: 'Manual release checklist',
            version: '1.0.0',
            description: expect.any(String),
            tags: ['manual', 'checklist'],
            icon: 'list-checks',
            summary: expect.any(String),
            requires: { connectors: [], executorKinds: ['manual.checklist'] }
        })
    })

    it('gives one as the export its file is, with what the file leaves to defaults, and none other', async () => {
        await serve()
        const one = await server.asOwner('GET', '/templates/manual-checklist')
        const parsed = exportEnvelopeSchema.parse(byId('manual-checklist'))

        expect([one.status, await json(one)]).toEqual([200, parsed])
        expect(parsed).toMatchObject({ placeholders: {}, secrets: [] })

        const none = await server.asOwner('GET', '/templates/acme-web')

        const said = await json(none)
        expect([none.status, said.code, said.words]).toEqual([
            404,
            'template.not_found',
            { id: 'template.not_found' }
        ])
    })

    it.each(all.map(({ metadata }) => metadata.id))(
        '%s names nobody and is made into a project that leaves only releases and channels to set up',
        async (id) => {
            expect(byId(id).kind).toBe('grant.template')
            expect(JSON.stringify(byId(id))).not.toMatch(/[\w.+-]+@[\w-]+\.\w+/)

            await serve(id)
            await made(id)

            expect(await notDone(id)).toEqual(LEFT[id])
        }
    )

    /** A release of a made project, created by hand. */
    async function release(slug: string, tag: string, fields?: Record<string, string>) {
        const created = await server.asOwner('POST', `/projects/${slug}/releases`, { tag, fields })
        const body = await json(created)
        expect([created.status, body.detail]).toEqual([201, undefined])

        return body.release as { id: string; revision: number }
    }

    /** A button of a release pressed, and confirmed. */
    async function press(
        projectId: string,
        { id, revision }: { id: string; revision: number },
        actionId: string,
        environmentId: string
    ) {
        const published = await server.store.getPublished(projectId)
        const answered = await server.asOwner(
            'POST',
            '/runs',
            { releaseId: id, releaseRevision: revision, rev: published?.id, actionId, environmentId },
            { 'idempotency-key': randomUUID(), 'x-grant-confirm': 'yes' }
        )

        const { run, code } = await json(answered)

        return { http: answered.status, run, code }
    }

    /** What the workflow was started with the `count`th time, once the run jobs have run. */
    async function sent(count: number) {
        await server.work()
        expect(server.github.runs).toHaveLength(count)
        const last = server.github.runs.at(-1)

        return [last?.workflow, last?.inputs ?? {}] as const
    }

    /** The workflow run last started ends well, and Grant has looked. */
    async function succeeds() {
        const run = server.github.runs.at(-1)
        server.github.updateRun(run?.id as number, { status: 'completed', conclusion: 'success' })
        await server.look()
    }

    /**
     * The readme names each input its workflow has to take, and the address it prints gives the file that
     * takes them. The file is returned.
     */
    async function named(id: string, inputs: object) {
        const { readme } = byId(id).docs
        const printed = readme.match(/`GET \/api\/v1(\/[^`]+)`/)?.[1] as string
        const answered = await server.asOwner('GET', printed.replace('{project}', id))
        const { content } = await json(answered)

        expect(answered.status).toBe(200)
        for (const input of Object.keys(inputs)) {
            expect(readme).toContain(`\`${input}\``)
            expect(content).toContain(input)
        }
        return content as string
    }

    it('deploys a container image to staging, then to production once approved, and rolls back', async () => {
        await serve('container-web-app')
        const projectId = await made('container-web-app')
        const image = (tag: string) => ({ image: `registry.acme.example/web:${tag}` })
        const first = await release('container-web-app', 'v1.0.0', image('1.0.0'))

        expect(await press(projectId, first, 'deploy-staging', 'staging')).toMatchObject({ http: 201 })
        const [workflow, inputs] = await sent(1)
        expect([workflow, inputs]).toEqual([
            'deploy.yml',
            {
                release_tag: 'v1.0.0',
                image: 'registry.acme.example/web:1.0.0',
                target: 'staging',
                requested_by: OWNER_EMAIL,
                grant_context: expect.any(String)
            }
        ])
        await named('container-web-app', inputs)
        await succeeds()

        const second = await release('container-web-app', 'v1.0.1', image('1.0.1'))
        // The first again at the end: going back is deploying the earlier release once more.
        for (const [at, deployed] of [first, second, first].entries()) {
            const production = await press(projectId, deployed, 'deploy-production', 'production')
            expect(production.run).toMatchObject({ status: 'awaiting_approval' })
            const approved = await server.asColleague('POST', `/runs/${production.run.id}/approve`, {})
            expect(approved.status).toBe(200)
            expect((await sent(at + 2))[1]).toMatchObject({ target: 'production' })
            await succeeds()
        }
        expect(server.github.runs.map((run) => run.inputs.release_tag)).toEqual([
            'v1.0.0',
            'v1.0.0',
            'v1.0.1',
            'v1.0.0'
        ])
    })

    it('publishes a static site, and an earlier release of it again', async () => {
        await serve('static-site')
        const projectId = await made('static-site')
        const first = await release('static-site', 'site-v1.0.0')

        expect(await press(projectId, first, 'publish', 'production')).toMatchObject({ http: 201 })
        const [workflow, inputs] = await sent(1)
        expect([workflow, inputs]).toEqual([
            'publish-site.yml',
            { release_tag: 'site-v1.0.0', requested_by: OWNER_EMAIL, grant_context: expect.any(String) }
        ])
        const file = await named('static-site', inputs)
        // What the readme says to turn on, for a site built from the release itself.
        expect(file).toContain('#   ref: ${{ inputs.release_tag }}')
        await succeeds()

        await release('static-site', 'site-v1.0.1')
        expect(await press(projectId, first, 'publish', 'production')).toMatchObject({ http: 201 })
        expect((await sent(2))[1]).toMatchObject({ release_tag: 'site-v1.0.0' })
    })

    it('recommends the native build for a new runtime and an OTA update otherwise, and runs what is picked', async () => {
        await serve('mobile-expo')
        const projectId = await made('mobile-expo')
        const runtime = { runtime_version: '1.4' }
        /** What the release's page says of each button. */
        const offered = async (id: string) => {
            const { places } = await json(await server.asOwner('GET', `/releases/${id}/actions`))

            return places[0].actions.map(
                (offer: { id: string; recommended: boolean; warnings: unknown[] }) => [
                    offer.id,
                    offer.recommended,
                    offer.warnings.length
                ]
            )
        }
        const opens = await release('mobile-expo', 'v1.4.0', runtime)

        // The recommended one comes first.
        expect(await offered(opens.id)).toEqual([
            ['native', true, 0],
            ['ota', false, 1]
        ])
        const patches = await release('mobile-expo', 'v1.4.1', runtime)

        // A newer release takes no buttons from the older one: its native build can still be started.
        expect(await offered(opens.id)).toEqual([
            ['native', true, 0],
            ['ota', false, 1]
        ])
        expect(await offered(patches.id)).toEqual([
            ['ota', true, 0],
            ['native', false, 0]
        ])
        const pressed = await press(projectId, patches, 'ota', 'production')
        expect(pressed.run).toMatchObject({ status: 'awaiting_approval' })
        // One at a time on Production: not the other button, nor a button of another release.
        for (const other of [patches, opens]) {
            const refused = await press(projectId, other, 'native', 'production')
            expect([refused.http, refused.code]).toEqual([409, 'run.lock_conflict'])
        }
        const approve = async (id: string) =>
            expect((await server.asColleague('POST', `/runs/${id}/approve`, {})).status).toBe(200)

        await approve(pressed.run.id)
        const sentBy = { requested_by: OWNER_EMAIL, grant_context: expect.any(String) }
        const [workflow, inputs] = await sent(1)
        expect([workflow, inputs]).toEqual([
            'deploy-prod.yml',
            { ...sentBy, release_tag: 'v1.4.1', action: 'ota' }
        ])
        const file = await named('mobile-expo', inputs)
        // What the readme has the deploy step read.
        expect(file).toContain('GRANT_INPUT_ACTION: ${{ inputs.action }}')
        await succeeds()

        const built = await press(projectId, opens, 'native', 'production')
        await approve(built.run.id)
        expect(await sent(2)).toEqual([
            'deploy-prod.yml',
            { ...sentBy, release_tag: 'v1.4.0', action: 'native' }
        ])
        await succeeds()
        // Again after a success, for a build that failed at EAS.
        expect(await press(projectId, opens, 'native', 'production')).toMatchObject({ http: 201 })
    })

    it('makes a project whose connection is still to be chosen, and says that is what is missing', async () => {
        await serve()
        const imported = await server.asOwner('POST', '/projects/import', {
            envelope: byId('static-site'),
            project: { slug: 'later', name: 'Later' },
            bindings: { REPO: 'acme/web' },
            reviewedRisks: true
        })
        const project = await json(imported)

        expect([imported.status, project.unboundConnections]).toEqual([201, ['CONNECTION_GITHUB']])
        expect(await notDone('later')).toEqual(expect.arrayContaining(['source', 'first_action']))
        const published = await server.asOwner(
            'POST',
            '/projects/later/config/publish',
            { acknowledgeWarnings: true },
            { 'if-match': imported.headers.get('etag') as string }
        )
        expect(published.status).toBe(422)
    })

    it('lets one person take a release made by hand through its checklist', async () => {
        await serve()
        const projectId = await made('manual-checklist')
        // Any tag, one with a slash too.
        const tag = { tag: 'release/1.2' }
        const created = await server.asOwner('POST', '/projects/manual-checklist/releases', tag)
        const { release } = await json(created)
        const revision = await server.store.getPublished(projectId)
        const asked = await server.asOwner(
            'POST',
            '/runs',
            {
                releaseId: release.id,
                releaseRevision: release.revision,
                rev: revision?.id,
                actionId: 'run-checklist',
                environmentId: 'production'
            },
            { 'idempotency-key': randomUUID(), 'x-grant-confirm': 'yes' }
        )
        const { run } = await json(asked)

        expect([created.status, asked.status, run.status]).toEqual([201, 201, 'queued'])
        await server.work()

        for (const itemId of ['announce-window', 'backup', 'migrate', 'smoke-test', 'announce-done']) {
            const tick = { itemId, checked: true }
            expect((await server.asOwner('POST', `/runs/${run.id}/checklist`, tick)).status).toBe(200)
        }
        const finished = await server.asOwner('POST', `/runs/${run.id}/finish`, { status: 'succeeded' })

        expect([finished.status, (await json(finished)).run.status]).toEqual([200, 'succeeded'])
        expect(await notDone('manual-checklist')).toEqual(['source', 'channels'])
    })
})

describe('who may see the templates', () => {
    beforeEach(setUp)
    afterEach(tearDown)

    it.each(['', '/manual-checklist'])('is who may make a project from one (%s)', async (path) => {
        const app = appFor({ projects: { store, clock, ids } })
        const asked = async (by: string | null) => {
            const headers = { ...(by && { cookie: `__Host-grant_session=${by}` }) }
            const response = await app.request(`${BASE}/api/v1/templates${path}`, { headers })
            return [response.status, (await json(response)).code]
        }

        expect(await asked(null)).toEqual([401, 'auth.unauthenticated'])
        expect(await asked(person('member'))).toEqual([403, 'auth.forbidden'])
    })
})
