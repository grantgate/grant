// SPDX-License-Identifier: Apache-2.0
import { ConnectorError, type Notifier, type NotifierManifest } from '@grantgate/connector-sdk'
import { RUN_CARD_JOB, releaseCardKey, runCardKey } from '@grantgate/core'
import type { JobRow } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DeferJob, PermanentJobError } from './jobs.ts'
import { type RunCardOptions, runCardHandler } from './run-cards.ts'
import {
    answer,
    appFor,
    approver,
    BASE,
    clock,
    exec,
    ids,
    orgId,
    post,
    projectId,
    publish,
    releaseId,
    scope,
    setUp,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'

interface Sent {
    op: 'post' | 'update'
    /** The space. */
    target?: string
    title: string
    /** The whole card, to look for a text in. */
    card: string
    threadKey?: string
}

const manifest: NotifierManifest = {
    platform: 'google_chat',
    modes: ['app', 'webhook'],
    supportsUpdate: true,
    supportsThread: true,
    supportsDm: true,
    supportsEphemeral: true,
    buttonEncoding: 'payload'
}

let connection: string
let sent: Sent[]
let failPost: Error | undefined
let failUpdate: Error | undefined
let warnings: string[]

const titleOf = (card: unknown) =>
    (card as { blocks: Array<{ type: string; title?: string }> }).blocks.find(({ type }) => type === 'header')
        ?.title ?? ''
const seen = (op: Sent['op'], card: unknown, target: string, threadKey?: string) =>
    sent.push({
        op,
        target,
        title: titleOf(card),
        card: JSON.stringify(card),
        ...(threadKey && { threadKey })
    })

const notifier: Notifier = {
    render: (card) => ({ body: card, warnings: [], buttons: [] }),
    async post(target, message, options) {
        const error = failPost
        failPost = undefined
        if (error) throw error
        seen('post', message.body, target.address, options?.threadKey)
        return { name: `${target.address}/messages/${sent.length}` }
    },
    async update(ref, message) {
        const error = failUpdate
        failUpdate = undefined
        if (error) throw error
        seen('update', message.body, String(ref.name).split('/messages/')[0] as string)
    },
    reply: () => ({ status: 200, headers: {}, body: {} })
}

const configured = (mode: 'app' | 'webhook' = 'app') =>
    publish({
        project: { defaultChannel: 'releases' },
        channels: [{ id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA', mode }]
    })

beforeEach(async () => {
    await setUp()
    sent = []
    warnings = []
    failPost = undefined
    failUpdate = undefined
    connection = ids.next()
    await store.createConnection({
        id: connection,
        orgId,
        kind: 'google_chat',
        name: 'Chat',
        config: {},
        connectorVersion: '0.0.0',
        createdBy: 'u-1',
        now: clock.now(),
        secrets: []
    })
    await configured()
})

afterEach(tearDown)

function handler(over: Partial<RunCardOptions> = {}) {
    return runCardHandler({
        store,
        notifierFor: () => ({ notifier, manifest }),
        baseUrl: BASE,
        clock,
        ids,
        wait: async () => {},
        log: {
            warn: (_fields, message) => warnings.push(message),
            error: (_fields, message) => warnings.push(message)
        },
        ...over
    })
}

const job = (payload: object, createdAt = clock.now()) =>
    ({ id: ids.next(), orgId, type: RUN_CARD_JOB, payload, attempts: 1, createdAt }) as unknown as JobRow

const run = (queued: JobRow, over: Partial<RunCardOptions> = {}) =>
    handler(over)(queued, { signal: new AbortController().signal })
const show = (runId: string, over: Partial<RunCardOptions> = {}) => run(job({ runId }), over)

/** As the decision routes record it. */
async function decide(user: string, runId: string, verb: 'approve' | 'reject') {
    const app = appFor({ runDecisions: { store, clock, ids, log: { error: () => {} } } })
    const body = verb === 'reject' ? { comment: 'Not today' } : {}

    expect(await answer(post(app, user, `/${runId}/${verb}`, body))).toMatchObject({ http: 200 })
}

const after = (seconds: number) => new Date(clock.now().getTime() + seconds * 1000)

async function approved() {
    const runId = await waiting()
    await show(runId)
    await decide(approver, runId, 'approve')
    await show(runId)

    return runId
}

const card = (key: string) => store.listCardMessages(scope, projectId, key)

describe('a run that waits for approval', () => {
    it('gets a card of its own, which says how it is approved today', async () => {
        const runId = await waiting()

        await show(runId)
        await show(runId)

        expect(sent).toMatchObject([{ op: 'post', title: 'Approval needed: Ship' }])
        expect(sent[0]?.card).toContain('0 of 1')
        expect(sent[0]?.card).toContain(`/api/v1/runs/${runId}/approve`)
        expect(await card(runCardKey(runId))).toMatchObject([
            { runId, lastEvent: 'run.awaiting_approval', releaseId }
        ])
    })

    it('has that card edited as it is approved, and gets no other', async () => {
        await approved()

        expect(sent.map(({ op }) => op)).toEqual(['post', 'update'])
        expect(sent[1]?.card).toContain('Queued')
        // How to approve it is no longer said.
        expect(sent[1]?.card).not.toContain('/approve')
    })

    it('has that card edited as it is rejected, and its release’s card says nothing', async () => {
        const runId = await waiting()
        await show(runId)
        await decide(approver, runId, 'reject')

        await show(runId)

        expect(sent.map(({ op }) => op)).toEqual(['post', 'update'])
        expect(sent[1]?.card).toContain('Rejected')
        expect(await card(releaseCardKey(releaseId))).toEqual([])
    })

    it('does not get that card posted anew once it has ended and the message is gone', async () => {
        const runId = await waiting()
        await show(runId)
        await decide(approver, runId, 'reject')
        failUpdate = new ConnectorError('not_found', 'The message is gone.', {
            retryable: false,
            sentToProvider: 'yes'
        })

        await show(runId)

        expect(sent.map(({ op }) => op)).toEqual(['post'])
        expect(warnings).toContain('a run card could not be updated, and none is posted for this')
        expect(await card(runCardKey(runId))).toMatchObject([{ platformRef: null }])

        // A later change of the run does not try the message again.
        warnings = []
        exec('UPDATE run SET version = version + 1 WHERE id = ?', runId)
        await show(runId)
        expect(sent.map(({ op }) => op)).toEqual(['post'])
        expect(warnings).toEqual([])
    })

    it('gets no card for having ended, when none was ever posted', async () => {
        const runId = await waiting()
        await decide(approver, runId, 'reject')

        await show(runId)

        expect(sent).toEqual([])
    })
})

describe('a card that says it already', () => {
    const titled = (title: string) =>
        publish({
            project: { defaultChannel: 'releases' },
            channels: [{ id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA' }],
            cards: [
                {
                    event: 'run.awaiting_approval',
                    channel: null,
                    releaseTypes: [],
                    updateMode: 'in_place',
                    blocks: [{ type: 'header', title }]
                }
            ]
        })

    it('is left alone, whatever the configuration’s number is', async () => {
        await titled('Waits')
        const runId = await waiting()
        await show(runId)
        await titled('Waits')

        await show(runId)

        expect(sent.map(({ op }) => op)).toEqual(['post'])
    })

    it('is sent again when an edit since was not recorded', async () => {
        await titled('Waits')
        const runId = await waiting()
        await show(runId)
        await titled('Still waits')
        failUpdate = new ConnectorError('timeout', 'No answer.', {
            retryable: true,
            sentToProvider: 'unknown'
        })
        await expect(show(runId)).rejects.toThrow()
        // Back to what was recorded last, which is no longer known to be there.
        await titled('Waits')

        await show(runId)

        expect(sent.map(({ op, title }) => [op, title])).toEqual([
            ['post', 'Waits'],
            ['update', 'Waits']
        ])
    })

    it.each([
        ['connection was changed', 'UPDATE connection SET row_version = row_version + 1'],
        ['release was built again', 'UPDATE release SET revision = 2, row_version = row_version + 1']
    ])('is sent again when its %s', async (_what, change) => {
        await titled('Waits')
        const runId = await waiting()
        await show(runId)
        exec(change)

        await show(runId)
        await show(runId)

        expect(sent.map(({ op }) => op)).toEqual(['post', 'update'])
    })

    it('fails its job each time the channel refuses it, and never ends as sent', async () => {
        const runId = await waiting()
        const invalid = () =>
            new ConnectorError('invalid_request', 'Google Chat refused the card.', {
                retryable: false,
                sentToProvider: 'yes',
                providerStatus: 400
            })

        for (const _ of [1, 2]) {
            failPost = invalid()
            await expect(show(runId)).rejects.toMatchObject({ code: 'card_not_sent' })
        }

        expect(sent).toEqual([])
    })
})

describe('a run card job', () => {
    it('waits for a chat that asks it to, and gives those it waits for a job behind all others', async () => {
        const other = ids.next()
        await store.createConnection({
            id: other,
            orgId,
            kind: 'slack',
            name: 'Elsewhere',
            config: {},
            connectorVersion: '0.0.0',
            createdBy: 'u-1',
            now: clock.now(),
            secrets: []
        })
        await publish({
            action: { notify: [{ events: ['run.awaiting_approval'], channels: ['elsewhere'] }] },
            project: { defaultChannel: 'releases' },
            channels: [
                { id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA' },
                { id: 'elsewhere', kind: 'slack', connection: other, target: 'C1' }
            ]
        })
        const runId = await waiting()
        failPost = new ConnectorError('rate_limited', 'Slow down.', {
            retryable: true,
            sentToProvider: 'no',
            retryAfterMs: 30_000
        })
        const notifierFor: RunCardOptions['notifierFor'] = ({ id }) =>
            id === other ? undefined : { notifier, manifest }

        await expect(show(runId, { notifierFor })).rejects.toMatchObject({ code: 'card_not_sent' })

        const limitedSince = clock.now().getTime()
        expect((await store.listJobs()).filter((item) => item.type === RUN_CARD_JOB)).toContainEqual(
            expect.objectContaining({
                payload: { runId, channels: ['releases'], limitedSince },
                runAt: after(30)
            })
        )
        // A release’s card that comes due later is still taken first.
        const release = ids.next()
        await store.enqueue({ id: release, orgId, type: 'notify.card', payload: {}, runAt: after(40) })
        const [first] = await store.claimJobs('w', 1, after(60), [RUN_CARD_JOB, 'notify.card'])
        expect(first?.id).toBe(release)
    })

    it('sends nothing the run has moved past since it was routed', async () => {
        const runId = await waiting()
        const moving: RunCardOptions['store'] = {
            ...store,
            async leaseCardMessage(org, lease) {
                exec(
                    "UPDATE run SET status = 'cancelled', finished_at = ? WHERE id = ?",
                    after(1).toISOString(),
                    runId
                )
                return store.leaseCardMessage(org, lease)
            }
        }

        await show(runId, { store: moving })

        expect(sent).toEqual([])
        // Given back: the job its change queues can take the card at once.
        await show(runId)
        expect(await card(runCardKey(runId))).toHaveLength(1)
    })

    it('waits for a card another job holds', async () => {
        const runId = await waiting()
        await store.leaseCardMessage(scope, {
            id: ids.next(),
            projectId,
            channelId: 'releases',
            cardKey: runCardKey(runId),
            connectionId: connection,
            updateMode: 'in_place',
            releaseId,
            holder: 'another job',
            now: clock.now(),
            until: after(60)
        })

        await expect(show(runId)).rejects.toBeInstanceOf(DeferJob)

        expect(sent).toEqual([])
    })

    it('is tried again when a channel could not take the card yet', async () => {
        const runId = await waiting()
        failPost = new ConnectorError('unavailable', 'Chat is down.', {
            retryable: true,
            sentToProvider: 'no'
        })

        await expect(show(runId)).rejects.toMatchObject({ options: { retryable: true } })
        await show(runId)

        expect(sent.map(({ op }) => op)).toEqual(['post'])
        expect(warnings).toContain('a run card could not be sent to a channel')
    })

    it('is skipped when it was queued over a day ago', async () => {
        const runId = await waiting()

        await run(job({ runId }, after(-25 * 3600)))

        expect(sent).toEqual([])
        expect(warnings).toEqual(['skipped a run card job queued over a day ago; the card would be old news'])
    })

    it('has nothing to send for a run that is not there', async () => {
        await show(ids.next())

        expect(sent).toEqual([])
    })

    it('fails for good when it names no run, or names its channels wrongly', async () => {
        for (const payload of [{}, { runId: 7 }, { runId: 'r', channels: 'releases' }]) {
            await expect(run(job(payload))).rejects.toMatchObject({ code: 'invalid_payload' })
        }
    })

    it('fails for good when the published configuration cannot be read', async () => {
        const runId = await waiting()
        exec("UPDATE config_revision SET document = '{}' WHERE project_id = ?", projectId)

        await expect(show(runId)).rejects.toBeInstanceOf(PermanentJobError)
        await expect(show(runId)).rejects.toMatchObject({ code: 'invalid_config' })
    })
})
