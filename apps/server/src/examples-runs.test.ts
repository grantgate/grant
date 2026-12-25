// SPDX-License-Identifier: Apache-2.0
// The buttons of the projects under examples/, from a press to the end of the workflow run: POST /api/v1/runs,
// the run jobs and the reconciler wired as a server wires them, against a fake GitHub.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type Example, type ExampleServer, json, OWNER_EMAIL, startServer } from './examples.fixtures.ts'

let server: ExampleServer

beforeEach(async () => {
    server = await startServer()
})

afterEach(() => server.close())

/** An installed example with a release announced to it, ready for its buttons. */
async function ready(name: Example, tag: string) {
    const project = await server.install(name)
    const answered = await project.announce({ tag })

    expect(answered.status).toBe(201)

    const release = (await json(answered)).release as { id: string; revision: number }

    return {
        async press(actionId: string): ReturnType<typeof json> {
            const response = await project.press(release, actionId)

            return { http: response.status, ...(await json(response)) }
        }
    }
}

const statusOf = async (runId: string) => (await server.store.getRunDetail(runId))?.status

describe('the buttons of the example projects', () => {
    it('starts one run for two presses at once, and tells the second who holds it (PV-15)', async () => {
        const { press } = await ready('acme-web', 'v1.4.2')
        const answers = await Promise.all([press('deploy'), press('deploy')])
        const [started, refused] = answers.sort((a, b) => a.http - b.http)

        expect(started).toMatchObject({ http: 201, run: { status: 'queued' } })
        expect(refused).toMatchObject({
            http: 409,
            code: 'run.lock_conflict',
            holder: { id: started?.run.id }
        })

        await server.work()

        expect(server.github.runs).toHaveLength(1)
    })

    it('does not run two different buttons of one release together', async () => {
        const { press } = await ready('acme-app', 'v1.3.1')
        const update = await press('update')

        expect(update).toMatchObject({ http: 201 })
        expect(await press('build')).toMatchObject({
            http: 409,
            code: 'run.lock_conflict',
            holder: { id: update.run.id }
        })
        await server.work()
        // Still held while the workflow works.
        expect(await press('build')).toMatchObject({ http: 409, code: 'run.lock_conflict' })
        expect(server.github.runs).toHaveLength(1)
    })

    it.each<[Example, string, string, string, string, string]>([
        ['acme-app', 'v1.3.1', 'update', 'acme/app', 'ship.yml', 'main'],
        ['acme-app', 'v1.3.0', 'build', 'acme/app', 'ship.yml', 'main'],
        ['acme-shop', 'mobile-v2.0.1', 'update', 'acme/shop', 'ship-mobile.yml', 'trunk'],
        ['acme-shop', 'mobile-v2.0.0', 'build', 'acme/shop', 'ship-mobile.yml', 'trunk']
    ])(
        'sends for %s %s the tag, the requester and the chosen action (%s), on the branch and not the tag (PV-18, PV-20)',
        async (name, tag, actionId, repo, workflow, ref) => {
            const { press } = await ready(name, tag)

            expect(await press(actionId)).toMatchObject({ http: 201 })
            await server.work()

            expect(server.github.runs.map((run) => [run.repo, run.workflow, run.ref, run.inputs])).toEqual([
                [repo, workflow, ref, { release_tag: tag, requested_by: OWNER_EMAIL, action: actionId }]
            ])
        }
    )

    it.each<[Example, string, string]>([
        ['acme-web', 'v1.4.2', 'deploy'],
        ['acme-shop', 'web-v2.0.0', 'deploy-web']
    ])('sends for %s %s no `action` input, as there is one button (PV-19)', async (name, tag, actionId) => {
        const { press } = await ready(name, tag)

        expect(await press(actionId)).toMatchObject({ http: 201 })
        await server.work()

        expect(server.github.runs.map((run) => run.inputs)).toStrictEqual([
            { release_tag: tag, requested_by: OWNER_EMAIL }
        ])
    })

    it('frees the lock when the provider refuses the send, so it can be pressed again (PV-17)', async () => {
        const { press } = await ready('acme-web', 'v1.4.2')
        server.github.failNext('dispatch', {
            status: 422,
            body: { message: 'Workflow does not have a workflow_dispatch trigger' }
        })
        const first = await press('deploy')

        expect(first).toMatchObject({ http: 201 })
        await server.work()
        expect(await statusOf(first.run.id)).toBe('dispatch_failed')
        expect(server.github.runs).toEqual([])

        const second = await press('deploy')

        expect(second).toMatchObject({ http: 201 })
        await server.work()
        expect(await statusOf(second.run.id)).toBe('running')
        expect(server.github.runs).toHaveLength(1)
    })

    it.each([
        ['success', 'succeeded', { http: 409, code: 'run.rerun_not_allowed' }],
        ['failure', 'failed', { http: 201 }],
        ['cancelled', 'cancelled', { http: 201 }]
    ])('ends the run as the workflow run ends: %s', async (conclusion, status, again) => {
        const { press } = await ready('acme-web', 'v1.4.2')
        const started = await press('deploy')
        await server.work()
        const [workflow] = server.github.runs

        if (!workflow) throw new Error('nothing was sent')

        server.github.updateRun(workflow.id, { status: 'in_progress' })
        await server.look()
        expect(await statusOf(started.run.id)).toBe('running')

        server.github.updateRun(workflow.id, { status: 'completed', conclusion })
        await server.look()

        expect(await statusOf(started.run.id)).toBe(status)
        expect(await press('deploy')).toMatchObject(again)
    })
})
