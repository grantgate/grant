// SPDX-License-Identifier: Apache-2.0
// Where the listed releases ran, over the API. Which runs the query takes is in the store contract tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMITTED_READ } from './release-ran.ts'
import {
    answer,
    appFor,
    approver,
    BASE,
    clock,
    exec,
    ids,
    publish,
    releaseId,
    requester,
    rows,
    setUp,
    start,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'

let app: ReturnType<typeof appFor>

/** What the list says of the one release there is. */
async function ran() {
    const response = await app.request(`${BASE}/api/v1/projects/web/releases`, {
        headers: { cookie: `__Host-grant_session=${approver}` }
    })
    expect(response.status).toBe(200)
    const { items } = (await response.json()) as { items: { id: string; ran: unknown }[] }
    expect(items.map(({ id }) => id)).toEqual([releaseId])

    return items[0]?.ran
}

/** As a run that has ended and freed its lock. */
const succeeded = (runId: string) =>
    exec("UPDATE run SET status = 'succeeded', lock_key = NULL, env_key = NULL WHERE id = ?", runId)

const anywhere = {
    action: { availability: { releaseTypes: ['web'], environments: ['staging', 'production'] } },
    environments: [{ id: 'production', name: 'Production' }]
}

beforeEach(async () => {
    await setUp()
    app = appFor({ projects: { store, clock, ids, releases: store } })
})

afterEach(tearDown)

describe('where a listed release ran', () => {
    const none = { runs: [], onlyWithoutEnvironment: false, unfinished: false, olderRunsNotRead: false }

    it('is nowhere for a release with no run', async () => {
        expect(await ran()).toEqual(none)
    })

    it('is the newest run in each environment, named as the published configuration names it', async () => {
        await publish(anywhere)
        const first = await waiting()
        succeeded(first)
        const production = await answer(start(requester, { environmentId: 'production' }))
        const second = production.run?.id as string
        await publish({ ...anywhere, environment: { name: 'Pre-production' } })

        expect(await ran()).toEqual({
            ...none,
            runs: [
                {
                    id: second,
                    number: 2,
                    status: 'awaiting_approval',
                    releaseRevision: 1,
                    environment: { id: 'production', name: 'Production' }
                },
                {
                    id: first,
                    number: 1,
                    status: 'succeeded',
                    releaseRevision: 1,
                    environment: { id: 'staging', name: 'Pre-production' }
                }
            ],
            unfinished: true
        })
    })

    it('is said apart where the release ran in no environment only', async () => {
        const run = await waiting()
        succeeded(run)
        exec('UPDATE run SET environment_id = NULL WHERE id = ?', run)

        expect(await ran()).toEqual({ ...none, onlyWithoutEnvironment: true })
    })
})

describe('the names of the places a listed release ran in', () => {
    /** A run in each of these places, each admitted with a revision of its own; then none of them is left. */
    async function ranThenRemoved(places: string[]) {
        for (const id of places) {
            await publish({
                action: { availability: { releaseTypes: ['web'], environments: ['staging', id] } },
                environments: [{ id, name: `Named ${id}` }]
            })
            const started = await answer(start(requester, { environmentId: id }))
            succeeded(started.run?.id as string)
        }
        await publish()
    }

    const names = async () => {
        const { runs } = (await ran()) as { runs: { environment: { id: string; name: string } }[] }

        return runs.map(({ environment }) => environment.name)
    }

    /** How many revisions one answer reads. */
    async function revisionReads() {
        const read = vi.spyOn(store, 'getRevision')
        await ran()
        const reads = read.mock.calls.length
        read.mockRestore()

        return reads
    }

    it('are read once, from the published configuration, for places it still has', async () => {
        for (const name of ['One', 'Two', 'Three']) {
            await publish({ environment: { name } })
            // Failed, so that the action may be run there again.
            exec(
                "UPDATE run SET status = 'failed', lock_key = NULL, env_key = NULL WHERE id = ?",
                await waiting()
            )
        }

        expect(await revisionReads()).toBe(1)
        expect(await names()).toEqual(['Three'])
    })

    it('are those a run was admitted with where the place is no longer published', async () => {
        await ranThenRemoved(['old-a', 'old-b'])

        expect(await names()).toEqual(['Named old-b', 'Named old-a'])
        expect(await revisionReads()).toBe(3)
    })

    it('are ids past the number of older configurations one list reads', async () => {
        const places = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']
        await ranThenRemoved(places)

        // The newest runs' places are named first.
        expect(await names()).toEqual([
            'Named p7',
            'Named p6',
            'Named p5',
            'Named p4',
            'Named p3',
            'p2',
            'p1'
        ])
        expect(await revisionReads()).toBe(1 + ADMITTED_READ)
    })

    it('logs a published configuration that cannot be read as the published one, not as a run’s', async () => {
        await waiting()
        const [project] = rows(
            "SELECT id, published_revision_id AS published FROM project WHERE slug = 'web'"
        )
        exec("UPDATE config_revision SET document = '{}' WHERE id = ?", project?.published)
        const logged: [object, string][] = []
        app = appFor(
            { projects: { store, clock, ids, releases: store } },
            { log: { error: (fields, message) => void logged.push([fields, message]) } }
        )

        expect(await names()).toEqual(['staging'])
        expect(logged).toEqual([
            [
                { projectId: project?.id, revisionId: project?.published },
                'the published revision a list is named by could not be verified, so nothing is taken from it'
            ]
        ])
    })

    it('is the id where the revision a run was admitted with cannot be read', async () => {
        await ranThenRemoved(['old-a'])
        exec('UPDATE run SET config_revision_id = NULL')

        expect(await names()).toEqual(['old-a'])
    })
})
