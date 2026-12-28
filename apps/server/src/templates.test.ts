// SPDX-License-Identifier: Apache-2.0
// The templates Grant ships with: listed, read, and each made into a project as a person makes it, on SQLite.

import { randomUUID } from 'node:crypto'
import { exportEnvelopeSchema } from '@grantgate/config-model'
import { templates } from '@grantgate/templates'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BASE, type ExampleServer, json, startServer } from './examples.fixtures.ts'
import { appFor, clock, ids, person, setUp, store, tearDown } from './run-decision.fixtures.ts'

/** What each file says it is, as far as a test needs it. */
type Template = { kind: string; metadata: { id: string } }

const all = templates as readonly Template[]
const byId = (id: string) => all.find(({ metadata }) => metadata.id === id) as Template

/**
 * The steps of a new project's setup checklist that a template leaves not done, where one person made it: the
 * first release, and what the template has no use for. A channel is added afterwards to every one.
 */
const LEFT: Record<string, string[]> = {
    'manual-checklist': ['source', 'channels', 'first_release']
}

let server: ExampleServer

/**
 * A project made from a template under its own id, as a page makes it: with what the API gives, and
 * published. Nothing is wrong with it, and all that is warned of is that no channel hears of it yet: a channel
 * takes a connection, so no template has one.
 */
async function made(id: string, bindings: Record<string, string> = {}) {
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

    expect(await json(published)).toMatchObject({ status: 'published', number: 1 })

    return project.project.id as string
}

async function notDone(slug: string) {
    const { items } = await json(await server.asOwner('GET', `/projects/${slug}/setup-checklist`))

    return (items as Array<{ key: string; state: string }>)
        .filter(({ state }) => state === 'not_done')
        .map(({ key }) => key)
}

describe('the built-in templates', () => {
    beforeEach(async () => {
        server = await startServer()
    })

    afterEach(() => server.close())

    it('lists them with what each says of itself', async () => {
        const listed = await server.asOwner('GET', '/templates')
        const { items } = await json(listed)

        expect(listed.status).toBe(200)
        expect(items.map((item: { id: string }) => item.id)).toEqual(all.map(({ metadata }) => metadata.id))
        expect(items[0]).toEqual({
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
        const one = await server.asOwner('GET', '/templates/manual-checklist')
        const parsed = exportEnvelopeSchema.parse(byId('manual-checklist'))

        expect([one.status, await json(one)]).toEqual([200, parsed])
        expect(parsed).toMatchObject({ placeholders: {}, secrets: [] })

        const none = await server.asOwner('GET', '/templates/acme-web')

        expect([none.status, (await json(none)).code]).toEqual([404, 'template.not_found'])
    })

    it.each(all.map(({ metadata }) => metadata.id))(
        '%s names nobody and is made into a project that leaves only releases and channels to set up',
        async (id) => {
            expect(byId(id).kind).toBe('grant.template')
            expect(JSON.stringify(byId(id))).not.toMatch(/[\w.+-]+@[\w-]+\.\w+/)

            await made(id)

            expect(await notDone(id)).toEqual(LEFT[id])
        }
    )

    it('lets one person take a release made by hand through its checklist', async () => {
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
