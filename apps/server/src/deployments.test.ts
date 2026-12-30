// SPDX-License-Identifier: Apache-2.0
// Which environments a release has reached, as the server says it: the real SQLite store.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    answer,
    appFor,
    approver,
    BASE,
    clock,
    exec,
    ids,
    oneApproval,
    post,
    projectId,
    publish,
    releaseId,
    requester,
    rev,
    rows,
    setUp,
    start,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'
import { actionFor, connect, deliver, run, sends, startProviders } from './run-dispatch-job.fixtures.ts'

const production = { id: 'production', name: 'Production' }
const nowhere = { status: null, runNumber: null, finishedAt: null }

beforeEach(setUp)
afterEach(tearDown)

const release = async () => {
    const app = appFor({ projects: { store, clock, ids, releases: store } })
    const response = await app.request(`${BASE}/api/v1/releases/${releaseId}`, {
        headers: { cookie: `__Host-grant_session=${requester}` }
    })
    expect(response.status).toBe(200)

    return (await response.json()) as { deployments: Record<string, unknown> }
}

describe('a release read', () => {
    it('says where the release has been deployed, by the environments that are published', async () => {
        expect((await release()).deployments).toEqual({ staging: nowhere })

        await publish({ environments: [production] })
        const run = await waiting()
        expect((await release()).deployments).toEqual({ staging: nowhere, production: nowhere })

        const finishedAt = '2026-01-05T09:30:00.000Z'
        exec(
            "UPDATE run SET status = 'succeeded', callback_token_hash = 'h', finished_at = ? WHERE id = ?",
            finishedAt,
            run
        )

        expect((await release()).deployments).toEqual({
            staging: { status: 'succeeded', runNumber: 1, finishedAt },
            production: nowhere
        })
    })
})

/** A rule that reads where the release is, and holds nothing back. */
const staged = {
    id: 'staged',
    name: 'Staging first',
    when: "release.deployments.staging.status != 'succeeded'",
    // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then`
    then: { recommend: 'ship' },
    reason: 'Read where the release is.'
}

describe('a rule that holds production back until staging has succeeded', () => {
    const gate = {
        id: 'gate',
        name: 'Staging first',
        when: "environment.id == 'production' && release.deployments.staging.status != 'succeeded'",
        // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then`
        then: { disable: ['ship'] },
        reason: 'Ship it to staging first.'
    }

    it('holds at every place it is judged, and lets go once staging has', async () => {
        await publish({
            environments: [production],
            action: { availability: { releaseTypes: ['web'], environments: ['staging', 'production'] } },
            rules: [gate]
        })
        const app = appFor({
            runStart: { store, clock, ids },
            releaseActions: { store, clock },
            ruleTest: { store, roles: store, clock },
            dryRun: { store, roles: store, clock, baseUrl: BASE, privateAccess: { cidrs: [], hostnames: [] } }
        })
        const headers = {
            origin: BASE,
            'content-type': 'application/json',
            cookie: `__Host-grant_session=${requester}`
        }
        const asked = async (path: string, body?: object) => {
            const response = await app.request(`${BASE}/api/v1${path}`, {
                headers,
                ...(body && { method: 'POST', body: JSON.stringify(body) })
            })
            expect(response.status).toBe(200)

            return response.json()
        }
        /** Whether production is held back: as listed, as a dry run says, and as a test of the rules says. */
        const held = async () => {
            const listed = (await asked(`/releases/${releaseId}/actions`)) as {
                places: { environment: { id: string }; actions: { blocked: { code: string } | null }[] }[]
            }
            const dry = (await asked('/projects/web/actions/ship/dry-run', {
                release: { id: releaseId },
                environment: 'production'
            })) as { checks: { check: string; outcome: string }[] }
            const tested = (await asked('/projects/web/rules/test', {
                document: (await store.getPublished(projectId))?.document
            })) as { releases: { rules: { judged: { result: string; environments: string[] }[] }[] }[] }
            const inProduction = tested.releases[0]?.rules[0]?.judged.find(({ environments }) =>
                environments.includes('production')
            )

            return {
                listed: listed.places.find(({ environment }) => environment.id === 'production')?.actions[0]
                    ?.blocked?.code,
                dry: dry.checks.find(({ check }) => check === 'rules')?.outcome,
                tested: inProduction?.result
            }
        }
        const press = () =>
            answer(
                post(
                    app,
                    requester,
                    '',
                    { releaseId, releaseRevision: 1, rev, actionId: 'ship', environmentId: 'production' },
                    { 'idempotency-key': ids.next(), 'x-grant-confirm': 'yes' }
                )
            )
        const staged = await waiting()

        expect(await held()).toEqual({ listed: 'run.rule_blocked', dry: 'blocks', tested: 'matched' })
        expect(await press()).toMatchObject({ http: 409, code: 'run.rule_blocked' })

        exec(
            "UPDATE run SET status = 'succeeded', callback_token_hash = 'h', finished_at = ? WHERE id = ?",
            '2026-01-05T09:30:00.000Z',
            staged
        )

        expect(await held()).toEqual({ listed: undefined, dry: 'passes', tested: 'not_matched' })
        expect(await press()).toMatchObject({ http: 201 })
    })
})

describe('a production run admitted after staging had succeeded, when it is sent', () => {
    beforeEach(startProviders)

    const came = (id: string, status: string) =>
        exec(
            "UPDATE run SET status = ?, callback_token_hash = 'h', finished_at = ? WHERE id = ?",
            status,
            status === 'running' ? null : '2026-01-05T09:30:00.000Z',
            id
        )
    const press = async (environmentId: string, status = 'queued') => {
        const started = await answer(start(requester, { environmentId }))
        expect(started).toMatchObject({ http: 201, run: { status } })
        return started.run?.id as string
    }

    it.each([
        ['is sent where staging is as it was', 'as it was', 1],
        // A run that has not gone out may yet be cancelled: it changes nothing of where the release is.
        ['is sent where another staging run has only been queued', 'queued', 1],
        ['is refused where staging has been started again', 'running', 0],
        ['is refused where staging has been run again and failed', 'failed', 0],
        ['is refused where it is approved after staging has failed', 'failed', 0, oneApproval]
    ])('%s', async (_case, staging, sent, guards: object = {}) => {
        const asked = 'approvals' in guards ? 'awaiting_approval' : 'queued'
        await publish({
            environments: [production],
            action: {
                ...actionFor('http', await connect('http')),
                guards,
                rerun: 'always',
                availability: { releaseTypes: ['web'], environments: ['staging', 'production'] }
            },
            rules: [
                {
                    ...staged,
                    when: `environment.id == 'production' && ${staged.when}`,
                    // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then`
                    then: { disable: ['ship'] }
                }
            ]
        })
        came(await press('staging', asked), 'succeeded')
        const admitted = await press('production', asked)
        if (staging !== 'as it was') {
            const again = await press('staging', asked)
            if (staging !== 'queued') came(again, staging)
        }
        if (asked === 'awaiting_approval') {
            const app = appFor({ runDecisions: { store, clock, ids } })
            const approved = await answer(post(app, approver, `/${admitted}/approve`, {}))
            expect(approved).toMatchObject({ http: 200 })
        }
        // Only production's job: staging's would be sent, or found to have ended.
        exec("DELETE FROM job WHERE json_extract(payload, '$.runId') != ?", admitted)

        await deliver()

        expect(sends('http')).toBe(sent)
        if (sent === 0) {
            expect(await run(admitted)).toMatchObject({
                status: 'dispatch_failed',
                result: { error: { code: 'dispatch_rule_blocked' } }
            })
        }
    })
})

describe('a press while runs of the release start and end', () => {
    /**
     * A press for production whose first `moves` writes each find that a staging run of the release has
     * ended otherwise since the press was judged.
     */
    async function press(moves: number, rules: object[] = [staged]) {
        await publish({
            environments: [production],
            action: { availability: { releaseTypes: ['web'], environments: ['staging', 'production'] } },
            rules
        })
        const other = await waiting()
        const came = (status: string) =>
            exec(
                "UPDATE run SET status = ?, callback_token_hash = 'h', finished_at = ? WHERE id = ?",
                status,
                '2026-01-05T09:30:00.000Z',
                other
            )
        came('failed')
        let writes = 0
        const app = appFor({
            runStart: {
                store: {
                    ...store,
                    createRun: (...write: Parameters<typeof store.createRun>) => {
                        writes += 1
                        if (writes <= moves) came(writes % 2 ? 'timed_out' : 'failed')
                        return store.createRun(...write)
                    }
                },
                clock,
                ids
            }
        })
        const answered = await answer(
            post(
                app,
                requester,
                '',
                { releaseId, releaseRevision: 1, rev, actionId: 'ship', environmentId: 'production' },
                { 'idempotency-key': ids.next(), 'x-grant-confirm': 'yes' }
            )
        )

        return { ...(answered as typeof answered & { detail?: string }), writes }
    }
    const runs = () => rows('SELECT id FROM run').length

    it('is judged again and gets through, however many runs started before it', async () => {
        expect(await press(2)).toMatchObject({ http: 201, writes: 3 })
        expect(runs()).toBe(2)
    })

    it('gives up after three judgements, saying what to do, and writes nothing', async () => {
        const answered = await press(100)

        expect(answered).toMatchObject({ http: 503, code: 'run.snapshot_unavailable', writes: 3 })
        expect(answered.detail).toContain('send the same request with the same idempotency key again')
        expect(runs()).toBe(1)
    })

    it('is not held to the runs where no condition reads them', async () => {
        expect(await press(100, [])).toMatchObject({ http: 201, writes: 1 })
    })
})
