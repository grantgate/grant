// SPDX-License-Identifier: Apache-2.0
import { renderCard } from '@grantgate/card-model'
import { runCardInput, runCardPlacements, selectCardTemplate } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readRunCard, UnreadableConfig } from './run-card-facts.ts'
import {
    answer,
    appFor,
    approve,
    approver,
    BASE,
    clock,
    exec,
    ids,
    orgId,
    person,
    post,
    projectId,
    publish,
    releaseId,
    requester,
    setUp,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'

const logged: object[] = []
const log = { error: (fields: object) => logged.push(fields) }
const read = (runId: string) => readRunCard(store, log, orgId, runId)

beforeEach(async () => {
    await setUp()
    logged.length = 0
})

afterEach(tearDown)

/** As the decision routes record it. */
async function decide(user: string, runId: string, verb: 'approve' | 'reject' | 'cancel') {
    const app = appFor({ runDecisions: { store, clock, ids, log } })
    const body = verb === 'reject' ? { comment: 'Not today' } : {}

    expect(await answer(post(app, user, `/${runId}/${verb}`, body))).toMatchObject({ http: 200 })
}

/** The card the run's approval placement shows, as its header and status say it. */
async function approvalCard(runId: string) {
    const found = await read(runId)
    if (!found) throw new Error('nothing to show')
    const placement = runCardPlacements(found.facts.run).find((each) => each.card === 'approval')
    const channel = {
        id: 'releases',
        kind: 'google_chat' as const,
        target: 'spaces/AAA',
        locale: 'en' as const
    }
    if (!placement) throw new Error('no approval card')
    const { input } = runCardInput({
        ...found.facts,
        placement,
        channel,
        revision: found.published.number,
        baseUrl: BASE,
        now: clock.now()
    })
    const template = selectCardTemplate(found.facts.config, placement.event, channel, 'web')

    return JSON.stringify(renderCard(template, input).blocks)
}

describe('what a run’s card is read from', () => {
    it('holds a run that waits, with its release, its configuration and who asked', async () => {
        const runId = await waiting()

        const found = await read(runId)

        expect(found?.facts).toMatchObject({
            run: {
                id: runId,
                number: 1,
                status: 'awaiting_approval',
                source: 'web',
                actionId: 'ship',
                environmentId: 'staging',
                releaseRevision: 1,
                approvalsRequired: 1,
                queued: false,
                sent: false,
                externalUrl: null,
                startedAt: null,
                finishedAt: null
            },
            people: {
                // The address is not proved, so a card has none to show.
                requester: { id: requester, name: 'A', email: null },
                decisions: [],
                endedBy: null
            },
            release: { id: releaseId, tag: 'v1.2.0' },
            snapshot: { v: 1, commitSha: null, fields: {} },
            project: { id: projectId, slug: 'web', name: 'Web' }
        })
        expect(found?.facts.admitted.actions[0]?.id).toBe('ship')
        expect(found?.published.number).toBe(1)
        expect(found?.newsAt).toBeInstanceOf(Date)
        expect(await approvalCard(runId)).toContain('Approval needed')
    })

    it('holds a proved address, to name an account that has no name by it', async () => {
        exec("UPDATE auth_user SET name = '', email_verified = 1 WHERE id = ?", requester)
        const runId = await waiting()

        expect((await read(runId))?.facts.people.requester).toEqual({
            id: requester,
            name: '',
            email: `${requester}@acme.test`
        })
    })

    it('holds who rejected it, and when it ended', async () => {
        const runId = await waiting()
        await decide(approver, runId, 'reject')

        const found = await read(runId)

        expect(found?.facts.run.status).toBe('rejected')
        expect(found?.facts.people).toMatchObject({
            decisions: [{ id: approver, decision: 'rejected', at: expect.any(Date) }],
            endedBy: { id: approver }
        })
        expect(found?.newsAt).toEqual(found?.facts.run.finishedAt)
        expect(await approvalCard(runId)).toContain('Rejected by A')
    })

    it('holds that it was queued, once it had its approvals', async () => {
        const runId = await waiting()
        await decide(approver, runId, 'approve')

        const found = await read(runId)

        expect(found?.facts.run).toMatchObject({ status: 'queued', queued: true, sent: false })
        expect(found?.facts.people.decisions).toMatchObject([{ id: approver, counts: true }])
    })

    it('counts an approval only while its approver may still give it', async () => {
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        person('admin')
        const runId = await waiting()
        await approve(approver, runId)
        expect((await read(runId))?.facts.people.decisions).toMatchObject([{ counts: true }])

        exec('DELETE FROM auth_member WHERE user_id = ?', approver)

        expect((await read(runId))?.facts.people.decisions).toMatchObject([
            { id: approver, decision: 'approved', counts: false }
        ])
    })

    it('holds who cancelled it', async () => {
        const runId = await waiting()
        await decide(requester, runId, 'cancel')

        const found = await read(runId)

        expect(found?.facts.run.status).toBe('cancelled')
        expect(found?.facts.people.endedBy).toMatchObject({ id: requester })
        expect(await approvalCard(runId)).toContain('Cancelled by A')
    })

    it('finds who ended a run however many events came after', async () => {
        const runId = await waiting()
        await decide(requester, runId, 'cancel')
        for (let at = 0; at < 60; at++) {
            await store.appendRunEvent(runId, { type: 'note', actor: 'system', payload: {} }, clock.now())
        }

        expect((await read(runId))?.facts.people.endedBy).toMatchObject({ id: requester })
    })

    it('holds the runs of its release that say where it is deployed', async () => {
        const runId = await waiting()
        expect((await read(runId))?.facts.deploymentRuns).toEqual([])

        const finishedAt = '2026-01-05T09:30:00.000Z'
        exec(
            "UPDATE run SET status = 'succeeded', callback_token_hash = 'h', finished_at = ? WHERE id = ?",
            finishedAt,
            runId
        )

        expect((await read(runId))?.facts.deploymentRuns).toMatchObject([
            { environmentId: 'staging', actionId: 'ship', status: 'succeeded', number: 1 }
        ])
    })

    it('reads the list of changes only to draw a card of the present build', async () => {
        const runId = await waiting()
        const scope = { orgId }
        const change = (set: object) => async () => {
            const current = await store.getRelease(scope, releaseId)
            const expected = { rowVersion: current?.rowVersion as number }
            await store.updateRelease(
                scope,
                { id: releaseId, expected, set, now: clock.now() },
                { events: [], jobs: [] }
            )
        }
        const told = {
            sha: 'b'.repeat(40),
            message: 'Fix checkout',
            authorName: null,
            authorLogin: null,
            prNumber: null,
            prUrl: null,
            issueKeys: [],
            committedAt: null
        }
        const drawn = async () => (await readRunCard(store, log, orgId, runId, { draw: true }))?.facts.release
        await change({ changes: [told], changesCount: 1 })()

        expect((await read(runId))?.facts.release).toMatchObject({ changes: [], changesCount: 1 })
        expect(await drawn()).toMatchObject({ changes: [{ message: 'Fix checkout' }], changesCount: 1 })

        // Built again: that build's list is not the run's.
        await change({ revision: 2 })()

        expect(await drawn()).toMatchObject({ revision: 2, changes: [] })
    })

    it('has nothing to show of a run that is not there, or of another organization’s', async () => {
        const runId = await waiting()

        expect(await read(ids.next())).toBeUndefined()
        expect(await readRunCard(store, log, ids.next(), runId)).toBeUndefined()
    })

    it('says that the published configuration cannot be read, rather than show a card without it', async () => {
        const runId = await waiting()
        exec("UPDATE config_revision SET document = '{}' WHERE project_id = ?", projectId)

        await expect(read(runId)).rejects.toBeInstanceOf(UnreadableConfig)
    })
})
