// SPDX-License-Identifier: Apache-2.0
import { howToApprove, renderGoogleChat, strings } from '@grantgate/card-model'
import { ConnectorError, type Notifier, type NotifierManifest } from '@grantgate/connector-sdk'
import {
    channelCardJobKey,
    joinReportedWords,
    newCardJobKey,
    RELEASE_CARD_JOB,
    RUN_CARD_JOB,
    releaseCardKey,
    runCardKey
} from '@grantgate/core'
import type { CardRecord, JobRow } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchedPace } from './channel-pace.fixtures.ts'
import { createJobRunner, DeferJob, PermanentJobError } from './jobs.ts'
import { capturedLog } from './leak.fixtures.ts'
import { releaseCardHandler } from './release-cards.ts'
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
    rev,
    scope,
    setUp,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'
import { budget, COSTLY } from './work-budget.fixtures.ts'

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

vi.mock('@grantgate/core', async (original) =>
    (await import('./work-budget.fixtures.ts')).budgetedCore(original)
)

const configured = (mode: 'app' | 'webhook' = 'app') =>
    publish({
        project: { defaultChannel: 'releases' },
        // A webhook channel's target names the secret that holds its URL.
        channels: [
            {
                id: 'releases',
                kind: 'google_chat',
                connection,
                target: mode === 'webhook' ? 'ROOM_HOOK' : 'spaces/AAA',
                mode
            }
        ]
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

/** As the dispatch and the callback leave a run that started, and then ended. */
const started = (runId: string, at = after(1)) =>
    exec(
        "UPDATE run SET status = 'running', started_at = ?, callback_token_hash = 'h' WHERE id = ?",
        at.toISOString(),
        runId
    )
const succeeded = (runId: string, at = after(2)) =>
    exec("UPDATE run SET status = 'succeeded', finished_at = ? WHERE id = ?", at.toISOString(), runId)

async function approved() {
    const runId = await waiting()
    await show(runId)
    await decide(approver, runId, 'approve')
    await show(runId)

    return runId
}

const card = (key: string) => store.listCardMessages(scope, projectId, key)

/** An event that gave the release its status or revision, as an announce writes it. */
const releaseNews = (at: Date) =>
    exec(
        "INSERT INTO release_event (org_id, release_id, type, payload, actor, created_at) VALUES (?, ?, 'announced', '{}', 'token:ci', ?)",
        orgId,
        releaseId,
        at.toISOString()
    )

/** Ends a run with `status`, as a callback or the reconciler does. */
const ended = (runId: string, status: string, at: Date) =>
    exec('UPDATE run SET status = ?, finished_at = ? WHERE id = ?', status, at.toISOString(), runId)

const release = (updateMode: 'thread' | 'new') => ({
    event: 'release.ready',
    channel: null,
    releaseTypes: [],
    updateMode,
    blocks: [{ type: 'header', title: 'Ready' }]
})

/** Two channels: `oncall` hears of a run's start and not of its end. */
const startsToOncall = () =>
    publish({
        action: { notify: [{ events: ['run.started'], channels: ['oncall'] }] },
        project: { defaultChannel: 'releases' },
        channels: [
            { id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA' },
            { id: 'oncall', kind: 'google_chat', connection, target: 'spaces/BBB' }
        ]
    })
const at = (channel: string) => sent.filter(({ target }) => target === channel).map(({ title }) => title)

/** A release's card as another job left it, sent `seconds` from now. */
async function releaseCard(
    news: Pick<CardRecord, 'lastEvent'> & { runId?: string; releaseRevision?: number },
    channelId = 'releases'
) {
    const holder = 'another job'
    const now = clock.now()
    const leased = await store.leaseCardMessage(scope, {
        id: ids.next(),
        projectId,
        channelId,
        cardKey: releaseCardKey(releaseId),
        connectionId: connection,
        updateMode: 'in_place',
        releaseId,
        holder,
        now,
        until: after(60)
    })
    await store.recordCardMessage(scope, {
        id: leased?.id as string,
        holder,
        connectionId: connection,
        updateMode: 'in_place',
        target: channelId === 'releases' ? 'spaces/AAA' : 'spaces/BBB',
        channelMode: 'app',
        platformRef: { name: 'spaces/AAA/messages/there' },
        threadKey: null,
        releaseVersion: 1,
        releaseRevision: 1,
        configRevisionId: rev,
        now,
        ...news
    })
}

describe('a run that waits for approval', () => {
    /** What each button of the card sent last opens, and whether any of them is a press. */
    const links = () =>
        [...(sent.at(-1)?.card ?? '').matchAll(/intent=([a-z]+)/g)].map(([, intent]) => intent)

    it('gets a card of its own, with buttons that open its page to decide', async () => {
        const runId = await waiting()

        await show(runId)
        await show(runId)

        expect(sent).toMatchObject([{ op: 'post', title: 'Approval needed: Ship' }])
        expect(sent[0]?.card).toContain('0 of 1')
        const number = (await store.getRunDetail(runId))?.number
        const page = `${BASE}/projects/web/runs/${number}?org=${orgId}`
        for (const intent of ['approve', 'reject']) {
            expect(sent[0]?.card).toContain(`"payload":null,"url":"${page}&intent=${intent}"`)
        }
        expect(links()).toEqual(['approve', 'reject'])
        expect(sent[0]?.card).not.toContain('/api/v1/')
        expect(await card(runCardKey(runId))).toMatchObject([
            { runId, lastEvent: 'run.awaiting_approval', releaseId }
        ])
    })

    it('has that card edited as it is approved, and gets no other', async () => {
        await approved()

        expect(sent.map(({ op }) => op)).toEqual(['post', 'update'])
        expect(sent[1]?.card).toContain('Queued')
        // Nothing is left to decide.
        expect(links()).toEqual([])
    })

    it('asks the pace of a chat for the channel of its own project, as a webhook card is sent', async () => {
        const { pace, asked } = watchedPace()
        const of = (call: string) => asked.filter(([name]) => name === call).map(([, id]) => id)
        await configured('webhook')
        const runId = await waiting()

        failPost = new ConnectorError('rate_limited', 'Chat asked to wait', {
            retryable: true,
            sentToProvider: 'no',
            retryAfterMs: 30_000
        })
        // Held, the channel is moved to a job of its own.
        await show(runId, { pace })
        const held = (await store.listJobs()).find((item) => 'limitedSince' in (item.payload as object))
        // Run before its time, it waits without asking the chat.
        await expect(run(held as JobRow, { pace })).rejects.toBeInstanceOf(DeferJob)
        expect(sent).toEqual([])

        const later = vi.spyOn(clock, 'now').mockReturnValue(after(60))
        await run(held as JobRow, { pace })
        later.mockRestore()
        expect(sent).toMatchObject([{ op: 'post' }])

        expect(of('limited')).toEqual([projectId])
        expect(of('sent')).toEqual([projectId])
        expect(new Set(of('left'))).toEqual(new Set([projectId]))
    })

    it.each([
        ['a webhook channel, with its project and the name of its address', 'webhook'],
        ['an app channel, with neither', 'app']
    ] as const)('asks for the notifier of %s', async (_what, mode) => {
        const asked: unknown[] = []
        await configured(mode)
        const runId = await waiting()

        await show(runId, {
            notifierFor: (_connection, _signal, webhook) => {
                asked.push(webhook)
                return { notifier, manifest }
            }
        })

        expect(asked).toEqual([mode === 'webhook' ? { projectId, name: 'ROOM_HOOK' } : undefined])
    })

    it.each([
        ['on a webhook channel', 'webhook', true],
        ['where runs are not turned on, which deciding does not ask', 'app', undefined]
    ] as const)('has the buttons %s', async (_where, mode, runActions) => {
        await configured(mode)
        const runId = await waiting()

        await show(runId, { runActions })

        expect(links()).toEqual(['approve', 'reject'])
    })

    it.each([
        ['gets no card', false],
        ['has its card edited no more', true]
    ])('%s once its project may not use the channel’s connection', async (_what, posted) => {
        const runId = await waiting()
        if (posted) await show(runId)
        await store.updateConnection(
            { orgId },
            { id: connection, expectedRowVersion: 1, projectIds: [], by: 'u-1', now: clock.now() }
        )
        // Something new for a card that is there to say.
        if (posted) await decide(approver, runId, 'approve')

        await expect(show(runId)).rejects.toMatchObject({
            code: 'card_not_sent',
            message: expect.stringContaining('The project may not use the connection of channel releases')
        })
        expect(sent.map(({ op }) => op)).toEqual(posted ? ['post'] : [])
    })

    it('has no button once its deadline has passed, though nothing has expired it yet', async () => {
        const runId = await waiting()
        exec('UPDATE run SET expires_at = ? WHERE id = ?', after(-1).toISOString(), runId)

        await show(runId)

        expect(sent).toMatchObject([{ op: 'post' }])
        expect(links()).toEqual([])
    })

    it('offers no vote from the card once its release has been built again', async () => {
        const runId = await waiting()
        exec('UPDATE release SET revision = 2, row_version = row_version + 1 WHERE id = ?', releaseId)

        await show(runId)

        expect(sent).toMatchObject([{ op: 'post' }])
        expect(links()).toEqual([])
    })

    it('can only be rejected from the card once its release is superseded', async () => {
        const runId = await waiting()
        exec(
            "UPDATE release SET status = 'superseded', row_version = row_version + 1 WHERE id = ?",
            releaseId
        )

        await show(runId)

        expect(links()).toEqual(['reject'])
    })

    it('has the button to cancel where its card lists it', async () => {
        await publish({
            project: { defaultChannel: 'releases' },
            channels: [{ id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA' }],
            cards: [
                {
                    event: 'run.awaiting_approval',
                    blocks: [
                        { type: 'header', title: 'Approve' },
                        { type: 'actions', items: [{ op: 'cancel' }, { op: 'approve' }] }
                    ]
                }
            ]
        })
        const runId = await waiting()

        await show(runId)

        expect(links()).toEqual(['cancel', 'approve'])
    })

    it('takes the line on how to approve off a card written in the other language than the channel’s', async () => {
        await publish({
            project: { defaultChannel: 'releases' },
            channels: [
                { id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA', locale: 'th' }
            ],
            cards: [
                {
                    event: 'run.awaiting_approval',
                    blocks: [
                        { type: 'header', title: 'Approve' },
                        { type: 'context', text: howToApprove('en') }
                    ]
                }
            ]
        })

        const runId = await waiting()
        await show(runId)

        expect(sent).toMatchObject([{ op: 'post', title: 'Approve' }])
        expect(sent[0]?.card).not.toContain('/api/v1/')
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

    it('has that card say why, when it expired with nothing run', async () => {
        const runId = await waiting()
        await show(runId)
        exec('UPDATE run SET expires_at = ? WHERE id = ?', after(-1).toISOString(), runId)
        await store.expireDueApprovals(clock.now(), 10)

        await show(runId)

        expect(sent.map(({ op }) => op)).toEqual(['post', 'update'])
        expect(sent[1]?.card).toContain('Expired')
        expect(sent[1]?.card).toContain('It did not get enough approvals in time, so nothing was run.')
    })

    it('gets no card for having ended, when none was ever posted', async () => {
        const runId = await waiting()
        await decide(approver, runId, 'reject')

        await show(runId)

        expect(sent).toEqual([])
    })
})

describe('a run that was sent', () => {
    it('is posted on its release’s card as it starts, and as it ends in that card’s place', async () => {
        const runId = await approved()
        started(runId)
        await show(runId)
        succeeded(runId)
        await show(runId)
        await show(runId)

        expect(sent.map(({ op, title }) => [op, title])).toEqual([
            ['post', 'Approval needed: Ship'],
            ['update', 'Approval needed: Ship'],
            ['post', 'Ship: v1.2.0'],
            ['update', 'Ship succeeded: v1.2.0']
        ])
        expect(await card(releaseCardKey(releaseId))).toMatchObject([
            { runId, lastEvent: 'run.finished/succeeded' }
        ])
    })

    it('leaves the release’s card to news of the release that came later', async () => {
        const runId = await approved()
        started(runId)
        await releaseCard({ lastEvent: 'release.ready' })
        releaseNews(after(5))
        sent = []

        await show(runId)

        expect(sent).toEqual([])

        // The end comes after that news, and takes the card.
        succeeded(runId, after(10))
        await show(runId)

        expect(sent.map(({ op, title }) => [op, title])).toEqual([['update', 'Ship succeeded: v1.2.0']])
    })

    it('times the release’s news by its events, not by a later write or the time it was first ready', async () => {
        const runId = await approved()
        started(runId)
        await releaseCard({ lastEvent: 'release.ready' })
        const later = after(5).toISOString()
        exec('UPDATE release SET ready_at = ?, updated_at = ? WHERE id = ?', later, later, releaseId)
        sent = []

        await show(runId)

        expect(sent.map(({ op, title }) => [op, title])).toEqual([['update', 'Ship: v1.2.0']])
    })

    it('says how it ended where its start was told, routed there or not', async () => {
        await startsToOncall()
        const runId = await approved()
        started(runId)
        await show(runId)
        succeeded(runId)
        await show(runId)

        expect(at('spaces/BBB').at(-1)).toBe('Ship succeeded: v1.2.0')
        expect(at('spaces/AAA').at(-1)).toBe('Ship succeeded: v1.2.0')
    })

    // What the Cards page says of which channel hears of the end goes by this.
    it.each([
        ['run.started', 'new'],
        ['run.finished', 'thread']
    ] as const)(
        'says nothing of the end where the card of %s is posted anew: %s',
        async (event, updateMode) => {
            await publish({
                action: { notify: [{ events: ['run.started'], channels: ['oncall'] }] },
                project: { defaultChannel: 'releases' },
                channels: [
                    { id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA' },
                    { id: 'oncall', kind: 'google_chat', connection, target: 'spaces/BBB' }
                ],
                cards: [{ event, updateMode, blocks: [{ type: 'header', title: 'Ours: {{ run.status }}' }] }]
            })
            const runId = await approved()
            started(runId)
            await show(runId)
            const told = at('spaces/BBB')
            succeeded(runId)
            await show(runId)

            expect(told).toHaveLength(1)
            expect(at('spaces/BBB')).toEqual(told)
        }
    )

    it('keeps the newest news where a run that ended later is told of after one that started', async () => {
        await startsToOncall()
        const second = await waiting()
        await decide(approver, second, 'reject')
        const first = await approved()
        started(first)
        await show(first)
        // The second starts, then the first ends, and the second’s job runs before the first’s.
        exec('UPDATE run SET lock_key = NULL WHERE id = ?', second)
        started(second, after(5))
        succeeded(first, after(10))
        await show(second)
        await show(first)

        expect(at('spaces/BBB').at(-1)).toBe('Ship succeeded: v1.2.0')
        expect(await card(releaseCardKey(releaseId))).toMatchObject([
            { runId: first, lastEvent: 'run.finished/succeeded' },
            { runId: first, lastEvent: 'run.finished/succeeded' }
        ])
    })

    it('is told on a card of its own where the release’s card is not one that is edited', async () => {
        await publish({
            project: { defaultChannel: 'releases' },
            channels: [{ id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA' }],
            cards: [release('thread')]
        })
        const runId = await approved()
        started(runId)
        await show(runId)
        succeeded(runId)
        await show(runId)

        expect(await card(releaseCardKey(releaseId))).toEqual([])
        expect(await card(`${releaseCardKey(releaseId)}/run:${runId}`)).toMatchObject([
            { runId, lastEvent: 'run.finished/succeeded' }
        ])
        expect(sent.slice(-2).map(({ op }) => op)).toEqual(['post', 'update'])
    })

    it.each(['timed_out', 'dispatch_failed'])(
        'posts the result that came after it was %s, where a card cannot be edited',
        async (first) => {
            await configured('webhook')
            const runId = await approved()
            started(runId)
            ended(runId, first, after(2))
            await show(runId)
            await show(runId)
            ended(runId, 'succeeded', after(3))
            sent = []

            await show(runId)
            await show(runId)

            expect(sent.map(({ op, title }) => [op, title])).toEqual([['post', 'Ship succeeded: v1.2.0']])
        }
    )

    it('says why a run did not succeed, in the words stored of it', async () => {
        const runId = await approved()
        started(runId)
        const error = { code: 'run_timed_out', message: 'Grant ended it.', hint: 'Check the provider.' }
        ended(runId, 'timed_out', after(2))
        exec('UPDATE run SET result = ? WHERE id = ?', JSON.stringify({ error }), runId)

        await show(runId)

        expect(sent.at(-1)?.title).toBe('Ship timed out: v1.2.0')
        expect(sent.at(-1)?.card).toContain('Grant ended it. Check the provider.')
    })

    it('posts a late result where the post before it did not say where it went', async () => {
        const runId = await approved()
        started(runId)
        ended(runId, 'timed_out', after(2))
        failPost = new ConnectorError('timeout', 'No answer.', {
            retryable: true,
            sentToProvider: 'unknown'
        })
        await show(runId)
        ended(runId, 'succeeded', after(3))
        sent = []

        await show(runId)

        expect(sent.map(({ op, title }) => [op, title])).toEqual([['post', 'Ship succeeded: v1.2.0']])
    })

    it('waits where a new card for its release is asked for while it holds the card', async () => {
        const runId = await approved()
        started(runId)
        const asking: RunCardOptions['store'] = {
            ...store,
            async leaseCardMessage(org, lease) {
                const id = ids.next()
                await store.enqueue({
                    id,
                    orgId,
                    type: 'notify.card',
                    payload: { releaseId, newCard: true },
                    runAt: clock.now(),
                    dedupeKey: newCardJobKey(releaseId, id)
                })
                return store.leaseCardMessage(org, lease)
            }
        }
        sent = []

        await expect(show(runId, { store: asking })).rejects.toBeInstanceOf(DeferJob)

        expect(sent).toEqual([])
    })

    it('looks again where the card it was to take over stopped being one that is edited', async () => {
        const runId = await approved()
        started(runId)
        const changing: RunCardOptions['store'] = {
            ...store,
            async leaseCardMessage(org, lease) {
                if (lease.cardKey === releaseCardKey(releaseId)) {
                    await publish({
                        project: { defaultChannel: 'releases' },
                        channels: [{ id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA' }],
                        cards: [release('new')]
                    })
                }
                return store.leaseCardMessage(org, lease)
            }
        }
        sent = []

        await expect(show(runId, { store: changing })).rejects.toBeInstanceOf(DeferJob)
        expect(sent).toEqual([])

        await show(runId)
        expect(sent.map(({ op }) => op)).toEqual(['post'])
    })

    it('leaves the release’s card to another run’s news that came later', async () => {
        // One run at a time: the other one is over before this one is asked for.
        const second = await waiting()
        await decide(approver, second, 'reject')
        const first = await approved()
        started(first)
        succeeded(second, after(20))
        await releaseCard({ lastEvent: 'run.finished', runId: second })
        sent = []

        await show(first)

        expect(sent).toEqual([])
    })

    it('is posted anew when a new card of the release may be out and unrecorded', async () => {
        const runId = await approved()
        await releaseCard({ lastEvent: 'release.ready' })
        // A job for a new card stopped while it posted: the card in the row may not be the newest.
        const stopped = await store.leaseCardMessage(scope, {
            id: ids.next(),
            projectId,
            channelId: 'releases',
            cardKey: releaseCardKey(releaseId),
            connectionId: connection,
            updateMode: 'in_place',
            releaseId,
            holder: 'a new card',
            now: clock.now(),
            until: after(60)
        })
        await store.markCardSend(scope, stopped?.id as string, 'a new card', 'new release.ready', after(-1))
        started(runId)
        sent = []

        await show(runId)

        expect(sent.map(({ op }) => op)).toEqual(['post'])
    })

    it('is posted once for each of its events where a card cannot be edited', async () => {
        await configured('webhook')
        const runId = await approved()
        started(runId)
        await show(runId)
        await show(runId)
        succeeded(runId)
        await show(runId)
        await show(runId)

        expect(sent.map(({ op, title }) => [op, title])).toEqual([
            ['post', 'Approval needed: Ship'],
            ['post', 'Ship: v1.2.0'],
            ['post', 'Ship succeeded: v1.2.0']
        ])
        // In the release's thread, all of them.
        expect(new Set(sent.map(({ threadKey }) => threadKey)).size).toBe(1)
    })

    it('waits while a new card for its release is on the way', async () => {
        const runId = await approved()
        started(runId)
        const id = ids.next()
        await store.enqueue({
            id,
            orgId,
            type: 'notify.card',
            payload: { releaseId, newCard: true },
            runAt: clock.now(),
            dedupeKey: newCardJobKey(releaseId, id)
        })
        sent = []

        await expect(show(runId)).rejects.toBeInstanceOf(DeferJob)

        expect(sent).toEqual([])
    })

    it('waits for a new card on its way to one channel in that channel alone', async () => {
        await startsToOncall()
        const runId = await approved()
        started(runId)
        const id = ids.next()
        await store.enqueue({
            id,
            orgId,
            type: 'notify.card',
            payload: { releaseId, newCard: true, channels: ['releases'] },
            runAt: clock.now(),
            dedupeKey: channelCardJobKey(releaseId, 'releases', id)
        })
        sent = []

        await expect(show(runId)).rejects.toBeInstanceOf(DeferJob)

        // Told where nothing is on its way.
        expect(sent.map(({ op, target }) => [op, target])).toEqual([['post', 'spaces/BBB']])
        expect(await card(releaseCardKey(releaseId))).toMatchObject([{ channelId: 'oncall' }])
    })

    it('fails the channel that cannot get the card, and queues the one that has to look again', async () => {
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
            action: { notify: [{ events: ['run.started'], channels: ['elsewhere'] }] },
            project: { defaultChannel: 'releases' },
            channels: [
                { id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA' },
                { id: 'elsewhere', kind: 'slack', connection: other, target: 'C1' }
            ]
        })
        const runId = await approved()
        started(runId)
        const asking: RunCardOptions['store'] = {
            ...store,
            // A new card for one channel is queued while the job takes that channel’s release card.
            async leaseCardMessage(org, lease) {
                if (lease.channelId === 'releases' && lease.cardKey === releaseCardKey(releaseId)) {
                    const id = ids.next()
                    await store.enqueue({
                        id,
                        orgId,
                        type: 'notify.card',
                        payload: { releaseId, newCard: true, channels: ['releases'] },
                        runAt: clock.now(),
                        dedupeKey: channelCardJobKey(releaseId, 'releases', id)
                    })
                }
                return store.leaseCardMessage(org, lease)
            }
        }
        const notifierFor: RunCardOptions['notifierFor'] = ({ id }) =>
            id === other ? undefined : { notifier, manifest }

        await expect(show(runId, { notifierFor, store: asking })).rejects.toMatchObject({
            code: 'card_not_sent'
        })

        expect((await store.listJobs()).filter((item) => item.type === RUN_CARD_JOB)).toContainEqual(
            expect.objectContaining({ payload: { runId, channels: ['releases'] }, runAt: after(5) })
        )
    })
})

describe('a run whose release has been built again', () => {
    /** A newer build as an announce leaves it: ready, or still being built at the same revision. */
    const rebuild = (status: 'ready' | 'building', at = after(5)) => {
        const revision = status === 'ready' ? 2 : 1
        exec(
            'UPDATE release SET revision = ?, status = ?, row_version = row_version + 1 WHERE id = ?',
            revision,
            status,
            releaseId
        )
        releaseNews(at)
    }
    const taken = (channelId?: string) =>
        releaseCard({ lastEvent: 'release.ready', releaseRevision: 2 }, channelId)
    /** What was sent of the run’s end; its approval card is redrawn beside it, as the release changed. */
    const news = () => sent.filter(({ title }) => !title.startsWith('Approval'))

    it.each([
        ['ready', 'after'],
        ['ready', 'before'],
        ['building', 'after']
    ] as const)(
        'is told on a card of its own, the newer build being %s and posted %s the run’s end',
        async (status, order) => {
            const runId = await approved()
            started(runId)
            await show(runId)
            rebuild(status)
            if (order === 'before') await taken()
            succeeded(runId, after(10))
            sent = []

            await show(runId, { runActions: true })
            if (order === 'after' && status === 'ready') await taken()
            await show(runId, { runActions: true })

            expect(news().map(({ op, title }) => [op, title])).toEqual([['post', 'Ship succeeded: v1.2.0']])
            expect(news()[0]?.card).toContain('Of an earlier build')
            expect(news()[0]?.card).not.toContain('"op":')
            expect(await card(`${releaseCardKey(releaseId)}/run:${runId}`)).toMatchObject([
                { runId, lastEvent: 'run.finished/succeeded' }
            ])
            expect((await card(releaseCardKey(releaseId)))[0]?.lastEvent).not.toBe('run.finished/succeeded')
        }
    )

    it('tells a channel that heard of the start, whose card the newer build has taken since', async () => {
        await startsToOncall()
        const runId = await approved()
        started(runId)
        await show(runId)
        rebuild('ready')
        await taken()
        await taken('oncall')
        succeeded(runId, after(10))
        sent = []

        await show(runId)

        expect(news().map(({ op, target }) => [op, target])).toEqual([
            ['post', 'spaces/AAA'],
            ['post', 'spaces/BBB']
        ])
    })

    it('leaves the release’s card to a run of the present build, though the earlier one ended later', async () => {
        const second = await waiting()
        await decide(approver, second, 'reject')
        const first = await approved()
        started(first)
        await show(first)
        rebuild('ready')
        exec('UPDATE run SET lock_key = NULL, release_revision = 2 WHERE id = ?', second)
        started(second, after(8))
        succeeded(first, after(10))
        sent = []

        await show(second)

        expect(sent.map(({ op }) => op)).toEqual(['update'])
        expect(await card(releaseCardKey(releaseId))).toMatchObject([{ runId: second }])
    })
})

describe('a finished run’s card', () => {
    it('has the release’s buttons where runs are turned on, and the started card has none', async () => {
        const runId = await approved()
        started(runId)
        await show(runId, { runActions: true })
        expect(sent.at(-1)?.card).not.toContain('"op":')
        succeeded(runId)

        await show(runId, { runActions: true })

        expect(sent.at(-1)).toMatchObject({ op: 'update', title: 'Ship succeeded: v1.2.0' })
        expect(sent.at(-1)?.card).toContain(
            `"releaseId":"${releaseId}","releaseRevision":1,"actionId":"ship"`
        )
    })

    it.each([
        ['its routing asks nothing', 'true', true],
        ['its routing leaves no room for it', COSTLY, false]
    ] as const)('offers a next step with a costly condition where %s', async (_case, when, offered) => {
        const availability = { releaseTypes: ['web'], environments: ['staging'], visibleWhen: COSTLY }
        await publish({
            action: { availability },
            project: { defaultChannel: 'releases' },
            channels: [{ id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA' }],
            routing: [{ id: 'all', when, channels: ['releases'] }]
        })
        const runId = await approved()
        started(runId)
        succeeded(runId)
        budget.units = 1500

        await show(runId, { runActions: true })

        expect(sent.at(-1)?.card.includes('"actionId":"ship"')).toBe(offered)
        // Said in the log, as the card says nothing of what it lacks.
        expect(warnings.filter((line) => line.startsWith('a card may lack buttons'))).toHaveLength(
            offered ? 0 : 1
        )
    })

    it('asks the conditions once for all the channels of a run’s card', async () => {
        await publish({
            project: { defaultChannel: 'releases' },
            channels: ['releases', 'oncall', 'audit'].map((id) => ({
                id,
                kind: 'google_chat',
                connection,
                target: `spaces/${id}`
            })),
            routing: [{ id: 'all', when: 'true', channels: ['releases', 'oncall', 'audit'] }]
        })
        const runId = await approved()
        started(runId)
        succeeded(runId)
        budget.made = 0

        await show(runId, { runActions: true })

        expect(sent.filter((each) => each.card.includes('"actionId":"ship"'))).toHaveLength(3)
        // One to the routing of each of its two placements, and one that the three cards have the answers of.
        expect(budget.made).toBe(3)
    })

    it.each([
        ['runs are not turned on', 'app', undefined],
        ['its channel is a webhook', 'webhook', true]
    ] as const)('has no button where %s', async (_why, mode, runActions) => {
        await configured(mode)
        const runId = await approved()
        started(runId)
        succeeded(runId)
        sent = []

        await show(runId, { runActions })

        expect(sent.at(-1)?.card).not.toContain('"op":')
    })

    it('still says how a run of an archived project ended, with nothing to press', async () => {
        const runId = await approved()
        started(runId)
        await store.setProjectArchived(orgId, projectId, true, new Date())
        succeeded(runId)
        sent = []

        await show(runId, { runActions: true })

        expect(sent.at(-1)?.title).toBe('Ship succeeded: v1.2.0')
        expect(sent.at(-1)?.card).not.toContain('"op":')
    })

    it('goes without buttons where its connection cannot take a press', async () => {
        const runId = await approved()
        started(runId)
        succeeded(runId)
        const posting: Notifier = {
            ...notifier,
            render: (document) => {
                if (document.blocks.some((block) => block.type === 'actions')) {
                    throw new ConnectorError('invalid_request', 'This connection only posts.', {
                        retryable: false,
                        sentToProvider: 'no'
                    })
                }
                return { body: document, warnings: [], buttons: [] }
            }
        }
        sent = []

        await show(runId, { runActions: true, notifierFor: () => ({ notifier: posting, manifest }) })

        expect(sent.at(-1)).toMatchObject({ title: 'Ship succeeded: v1.2.0' })
        expect(warnings).toContain('a run card has no buttons: its connection cannot take a press')
    })
})

describe('why a run did not succeed, on a card of a Thai channel', () => {
    const OFF = 'ปิดอยู่ จึงยังไม่ได้ส่ง Run'
    const inChannel = (locale: 'en' | 'th') =>
        publish({
            project: { defaultChannel: 'releases' },
            channels: [{ id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA', locale }]
        })
    /** The reason of a connection that is turned off, as it is stored of a run that was not sent. */
    const off = (name: string) => ({
        code: 'dispatch_connection_disabled',
        message: `The connection \`${name}\` is turned off.`,
        words: { id: 'failure.connection_off', params: { name } }
    })
    const unsent = (runId: string, error: object) =>
        exec(
            "UPDATE run SET status = 'dispatch_failed', finished_at = ?, result = ?, version = version + 1 WHERE id = ?",
            after(2).toISOString(),
            JSON.stringify({ error }),
            runId
        )
    async function failed(error: object, locale: 'en' | 'th' = 'th') {
        await inChannel(locale)
        const runId = await waiting()
        await show(runId)
        await decide(approver, runId, 'approve')
        unsent(runId, error)
        await show(runId)

        return runId
    }
    /** What Google Chat would be sent of the last card. */
    const chat = () =>
        JSON.stringify(
            renderGoogleChat(JSON.parse(sent.at(-1)?.card ?? ''), { mode: 'app', buttonFunction: 'grant' })
                .message
        )

    it('is said in Thai, and in an English channel stays as it was stored', async () => {
        await failed(off('CI'))
        expect(sent.at(-1)?.card).toContain(`Connection CI ${OFF}`)
        expect(sent.at(-1)?.card).not.toContain('is turned off')

        sent = []
        await failed(off('CI'), 'en')
        expect(sent.at(-1)?.card).toContain('The connection CI is turned off.')
        expect(sent.at(-1)?.card).not.toContain(OFF)
    })

    it('takes a value of the sentence as text, and cuts it where the stored reason is cut', async () => {
        await failed(off('<users/all> [here](https://evil.example)'))
        expect(chat()).toContain('&lt;users/all&gt; [here](https://evil.example)')
        expect(chat()).not.toContain('<users/all>')

        sent = []
        await failed(off('ก'.repeat(2000)))
        const [reason] = /Connection ก+/.exec(sent.at(-1)?.card ?? '') ?? []
        expect(Array.from(reason ?? '')).toHaveLength(1000)
    })

    it('is as stored where it was stored without words', async () => {
        const { words: _words, ...error } = off('CI')
        await failed(error)

        expect(sent.at(-1)?.card).toContain('The connection CI is turned off.')
    })

    it('is said on a card whose connection cannot take its buttons, and hashed as that card', async () => {
        await inChannel('th')
        const runId = await approved()
        started(runId)
        exec(
            "UPDATE run SET status = 'failed', finished_at = ?, result = ? WHERE id = ?",
            after(2).toISOString(),
            JSON.stringify({ error: off('CI') }),
            runId
        )
        const posting: Notifier = {
            ...notifier,
            render: (document) => {
                if (document.blocks.some((block) => block.type === 'actions')) {
                    throw new ConnectorError('invalid_request', 'This connection only posts.', {
                        retryable: false,
                        sentToProvider: 'no'
                    })
                }
                return { body: document, warnings: [], buttons: [] }
            }
        }
        sent = []

        await show(runId, { runActions: true, notifierFor: () => ({ notifier: posting, manifest }) })

        expect(warnings).toContain('a run card has no buttons: its connection cannot take a press')
        expect(sent.at(-1)?.card).toContain(`Connection CI ${OFF}`)
    })

    it('does not have a card edited that says the stored reason, until something else of it changes', async () => {
        const { words, ...stored } = off('CI')
        // As a card that was posted before the reason could be said in Thai.
        const runId = await failed(stored)
        const posted = sent.length

        unsent(runId, { ...stored, words })
        await show(runId)
        expect(sent).toHaveLength(posted)

        unsent(runId, off('Deploys'))
        await show(runId)
        expect(sent.length).toBeGreaterThan(posted)
        expect(sent.at(-1)?.card).toContain(`Connection Deploys ${OFF}`)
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

    // A card of a Thai channel posted before the catalog took the dashboard's words.
    it('takes the new words of its language once, and is not edited again for them', async () => {
        await publish({
            project: { defaultChannel: 'releases' },
            channels: [
                { id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA', locale: 'th' }
            ]
        })
        const { defaults } = strings('th')
        const now = defaults.outcomeReplaces
        const runId = await approved()
        started(runId)

        defaults.outcomeReplaces = 'ผลลัพธ์จะแทนที่ card นี้'
        try {
            await show(runId)
        } finally {
            defaults.outcomeReplaces = now
        }
        expect(sent.at(-1)?.card).toContain('ผลลัพธ์จะแทนที่ card นี้')
        sent = []
        // As a tick of a checklist does: the run has changed, and nothing else of its card.
        const ticked = () => exec('UPDATE run SET version = version + 1 WHERE id = ?', runId)

        ticked()
        await show(runId)
        expect(sent.map(({ op }) => op)).toEqual(['update'])
        expect(sent.at(-1)?.card).toContain(now)

        ticked()
        await show(runId)
        expect(sent).toHaveLength(1)
    })

    // A warning was hashed before it had words: the same hash, so an upgrade edits no card.
    it('is left alone where only the words of a warning are new, which no channel shows', async () => {
        await titled('Waits')
        const runId = await waiting()
        const warned = (words?: { id: string }): Partial<RunCardOptions> => ({
            notifierFor: () => ({
                manifest,
                notifier: {
                    ...notifier,
                    render: (card) => ({
                        body: card,
                        warnings: [{ code: 'CARD-206', message: 'Cut', ...(words && { words }) }],
                        buttons: []
                    })
                }
            })
        })

        await show(runId, warned())
        await show(runId, warned({ id: 'CARD-206.chat_cut' }))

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

/** The card job of the release, on the same store. */
const releaseJob = (
    options: Pick<RunCardOptions, 'pace'> & { runActions?: boolean } = {},
    payload: unknown = { releaseId }
) =>
    releaseCardHandler({
        ...options,
        store,
        notifierFor: () => ({ notifier, manifest }),
        baseUrl: BASE,
        clock,
        ids,
        wait: async () => {},
        log: { warn: (_fields, message) => warnings.push(message) }
    })(
        {
            id: ids.next(),
            orgId,
            type: 'notify.card',
            payload,
            attempts: 1,
            createdAt: clock.now()
        } as unknown as JobRow,
        { signal: new AbortController().signal }
    )

describe('the release’s card job, on a card that shows a run', () => {
    /** The release's card posted, and then taken by a run that started after that. */
    async function shown() {
        await releaseJob()
        const runId = await approved()
        started(runId)
        await show(runId)
        sent = []

        return runId
    }

    it('leaves the run’s news there, which came later', async () => {
        const runId = await shown()

        await releaseJob()

        expect(sent).toEqual([])
        expect(await card(releaseCardKey(releaseId))).toMatchObject([{ runId, lastEvent: 'run.started' }])
    })

    it('judges its conditions once for a card that keeps the run’s news', async () => {
        const runId = await shown()
        succeeded(runId)
        await show(runId, { runActions: true })
        sent = []
        budget.made = 0

        await releaseJob({ runActions: true }, { releaseId, channels: ['releases'], redraw: true })

        expect(sent).toMatchObject([{ op: 'update', title: 'Ship succeeded: v1.2.0' }])
        expect(sent[0]?.card).toContain('"op":')
        // The routing’s own, and one for what the card is drawn with: none for a card that is not sent.
        expect(budget.made).toBe(2)
    })

    it('draws the run’s card again as things are now', async () => {
        const runId = await shown()
        await publish({
            project: { defaultChannel: 'releases' },
            channels: [{ id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA' }],
            cards: [
                {
                    event: 'run.started',
                    channel: null,
                    releaseTypes: [],
                    updateMode: 'in_place',
                    blocks: [{ type: 'header', title: 'Shipping {{ release.tag }}' }]
                }
            ]
        })

        await releaseJob()

        expect(sent.map(({ op, title }) => [op, title])).toEqual([['update', 'Shipping v1.2.0']])
        expect(await card(releaseCardKey(releaseId))).toMatchObject([{ runId, lastEvent: 'run.started' }])
    })

    /** A newer build, announced `seconds` from now. */
    const rebuilt = (seconds: number) => {
        exec('UPDATE release SET revision = 2, row_version = row_version + 1 WHERE id = ?', releaseId)
        releaseNews(after(seconds))
    }

    it('takes the card back for a build that is ready later than that', async () => {
        await shown()
        rebuilt(30)

        await releaseJob()

        expect(sent.map(({ op, title }) => [op, title])).toEqual([['update', 'Release ready']])
        expect(await card(releaseCardKey(releaseId))).toMatchObject([
            { runId: null, lastEvent: 'release.ready' }
        ])
    })

    it('does not bring back news of a run of the earlier build, however late that run ended', async () => {
        const runId = await shown()
        rebuilt(5)
        // Ended after the newer build was announced, its job not yet run.
        succeeded(runId, after(10))

        await releaseJob()
        await show(runId)
        await releaseJob()

        expect(sent.map(({ op, title }) => [op, title])).toEqual([
            ['update', 'Release ready'],
            ['update', 'Approval needed: Ship'],
            ['post', 'Ship succeeded: v1.2.0']
        ])
        expect(await card(releaseCardKey(releaseId))).toMatchObject([
            { runId: null, lastEvent: 'release.ready' }
        ])
    })

    it('has the next steps on the finished card it draws again, where runs are turned on', async () => {
        const runId = await shown()
        succeeded(runId)
        await show(runId, { runActions: true })
        await publish({
            project: { defaultChannel: 'releases' },
            channels: [{ id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA' }]
        })
        sent = []

        await releaseJob({ runActions: true })

        expect(sent.map(({ op, title }) => [op, title])).toEqual([['update', 'Ship succeeded: v1.2.0']])
        expect(sent[0]?.card).toContain('"actionId":"ship"')
    })

    it('posts no older news beside a run’s card that may be there', async () => {
        const runId = await approved()
        started(runId)
        failPost = new ConnectorError('timeout', 'No answer.', { retryable: true, sentToProvider: 'unknown' })
        await show(runId)
        sent = []

        await releaseJob()

        expect(sent).toEqual([])
    })
})

describe('a run that a deploy result of the older release route spoke of', () => {
    /** A report as the run's history keeps it. */
    const reported = (
        runId: string,
        words: { status?: string; title?: string; note?: string },
        actor = 'system:legacy_shim'
    ) => {
        const { status = 'succeeded', title, note } = words
        const kept = joinReportedWords({ title, note })
        const payload = {
            source: 'legacy_shim',
            report: ids.next(),
            status,
            title,
            ...(kept && { note: kept })
        }
        exec(
            "INSERT INTO run_event (org_id, run_id, type, payload, actor, created_at) VALUES (?, ?, 'callback_event', ?, ?, ?)",
            orgId,
            runId,
            JSON.stringify(payload),
            actor,
            clock.now().toISOString()
        )
    }
    const redraw = (runId: string, over: Partial<RunCardOptions> = {}) =>
        run(job({ runId, redraw: true }), over)
    /** A run whose finished card is out. */
    async function finishedCard() {
        const runId = await approved()
        started(runId)
        await show(runId)
        succeeded(runId)
        await show(runId)
        sent = []

        return runId
    }

    it('says the title and note of the last report of how the run ended', async () => {
        const runId = await approved()
        started(runId)
        await show(runId)
        reported(runId, { title: 'Deployed', note: 'Smoke test passed' })
        reported(runId, { title: 'Deployed again', note: 'Twice' })
        reported(runId, { status: 'failed', title: 'Broken' })
        reported(runId, { title: 'Not this route’s' }, 'run_token')
        succeeded(runId)

        await show(runId)

        expect(sent.at(-1)).toMatchObject({ op: 'update', title: 'Deployed again: v1.2.0' })
        expect(sent.at(-1)?.card).toContain('Twice')
        expect(sent.at(-1)?.card).not.toContain('Smoke test passed')
    })

    it('keeps to the action’s own words where the run ended otherwise than the report says', async () => {
        const runId = await approved()
        started(runId)
        reported(runId, { title: 'Deployed', note: 'Smoke test passed' })
        ended(runId, 'failed', after(2))

        await show(runId)

        expect(sent.at(-1)?.title).toBe('Ship failed: v1.2.0')
        expect(sent.at(-1)?.card).not.toContain('Deployed')
        expect(sent.at(-1)?.card).not.toContain('Smoke test passed')
    })

    it('has its card changed once by a report that comes after it', async () => {
        const runId = await finishedCard()
        reported(runId, { title: 'Deployed' })

        await redraw(runId)
        await redraw(runId)

        expect(sent.map(({ op, title }) => [op, title])).toEqual([['update', 'Deployed: v1.2.0']])
    })

    /** Each end of a run is told in a message of its own. */
    const toldAnew = () =>
        publish({
            project: { defaultChannel: 'releases' },
            channels: [{ id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA' }],
            cards: [
                {
                    event: 'run.finished',
                    channel: null,
                    releaseTypes: [],
                    updateMode: 'new',
                    blocks: [{ type: 'header', title: '{{ result.title }}' }]
                }
            ]
        })

    it('says them in the new message of the end', async () => {
        await toldAnew()
        const runId = await approved()
        started(runId)
        reported(runId, { title: 'Deployed' })
        succeeded(runId)

        await show(runId)

        expect(sent.at(-1)).toMatchObject({ op: 'post', title: 'Deployed' })
    })

    it('posts nothing for a report that comes after such a message', async () => {
        await toldAnew()
        const runId = await finishedCard()
        reported(runId, { title: 'Deployed' })

        await redraw(runId)

        expect(sent).toEqual([])
    })

    it('leaves a card that does not show its end yet to the job of the end', async () => {
        const runId = await approved()
        started(runId)
        await show(runId)
        succeeded(runId)
        reported(runId, { title: 'Deployed' })
        sent = []

        await redraw(runId)
        expect(sent).toEqual([])
        await show(runId)

        expect(sent.map(({ op, title }) => [op, title])).toContainEqual(['update', 'Deployed: v1.2.0'])
    })

    it('leaves the release’s card to the newer news that took it', async () => {
        const runId = await finishedCard()
        await releaseCard({ lastEvent: 'release.ready' })
        reported(runId, { title: 'Deployed' })

        await redraw(runId)

        expect(sent).toEqual([])
    })

    it('posts no other card where the one it had is gone', async () => {
        const runId = await finishedCard()
        reported(runId, { title: 'Deployed' })
        failUpdate = new ConnectorError('not_found', 'No such message.', {
            retryable: false,
            sentToProvider: 'no'
        })

        await redraw(runId).catch(() => {})

        expect(sent).toEqual([])
    })

    it('is still to be changed by the job that takes over from one the chat held back', async () => {
        const runId = await finishedCard()
        reported(runId, { title: 'Deployed' })
        failUpdate = new ConnectorError('rate_limited', 'Slow down.', {
            retryable: true,
            sentToProvider: 'no',
            retryAfterMs: 30_000
        })

        await redraw(runId)

        expect((await store.listJobs()).filter((item) => item.type === RUN_CARD_JOB)).toContainEqual(
            expect.objectContaining({ payload: expect.objectContaining({ runId, redraw: true }) })
        )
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

    it.each(['app', 'webhook'])(
        'sends nothing to a %s channel with an address as its target, and quotes it nowhere',
        async (mode) => {
            const target = 'https://chat.googleapis.com/v1/spaces/AAA/messages?key=k-31&token=t-31'
            await publish({
                project: { defaultChannel: 'releases' },
                channels: [{ id: 'releases', kind: 'google_chat', connection, target, mode }]
            })
            const runId = await waiting()
            const captured = capturedLog()
            const jobs = createJobRunner({
                store,
                handlers: { [RUN_CARD_JOB]: handler({ log: captured.log }) },
                worker: 'w1',
                concurrency: 1,
                pollMs: 10,
                clock,
                log: captured.log,
                random: () => 0
            })
            const id = ids.next()
            await store.enqueue({ id, orgId, type: RUN_CARD_JOB, payload: { runId }, runAt: clock.now() })

            await jobs.poll()
            await jobs.idle()

            const row = (await store.listJobs()).find((each) => each.id === id)
            expect(row?.lastError?.message).toContain('Channel releases has a URL written as its target')
            expect(sent).toEqual([])
            expect(JSON.stringify(row) + captured.text()).not.toMatch(/k-31|t-31/)
        }
    )

    it('fails for good when the published configuration cannot be read', async () => {
        const runId = await waiting()
        exec("UPDATE config_revision SET document = '{}' WHERE project_id = ?", projectId)

        await expect(show(runId)).rejects.toBeInstanceOf(PermanentJobError)
        await expect(show(runId)).rejects.toMatchObject({ code: 'invalid_config' })
    })
})

describe('a project that is restored', () => {
    const set = (archived: boolean, at = clock.now()) =>
        store.setProjectArchived(orgId, projectId, archived, at, ids.next())
    const seen = new Set<string>()
    /** The card jobs queued since the last look, the release's before the runs'. */
    async function queued() {
        const jobs = (await store.listJobs()).filter(
            ({ id, type }) => (type === RELEASE_CARD_JOB || type === RUN_CARD_JOB) && !seen.has(id)
        )
        for (const { id } of jobs) seen.add(id)

        return jobs.sort((one, two) => one.type.localeCompare(two.type))
    }
    /** Restores the project, and gives the card jobs that the restore queued. */
    async function restore() {
        await queued()
        expect(await set(false)).toBe(true)

        return queued()
    }
    /** Runs a queued card job, as its worker would. */
    const work = (next: JobRow | undefined, runActions = true) =>
        next?.type === RELEASE_CARD_JOB
            ? releaseJob({ runActions }, next.payload)
            : run(job(next?.payload as object), { runActions })

    beforeEach(() => seen.clear())

    it('has the card written while it was archived drawn again, with its buttons', async () => {
        const runId = await approved()
        started(runId)
        await set(true)
        succeeded(runId)
        await show(runId, { runActions: true })
        expect(sent.at(-1)?.card).not.toContain('"op":')
        sent = []

        const jobs = await restore()

        // The release's card shows the run, so it is the run's to draw.
        expect(jobs).toMatchObject([
            { type: RUN_CARD_JOB, payload: { runId, channels: ['releases'], redraw: true } }
        ])
        await work(jobs[0])
        expect(sent).toMatchObject([{ op: 'update', title: 'Ship succeeded: v1.2.0' }])
        expect(sent[0]?.card).toContain('"op":')
        // Restored already: nothing is queued again.
        expect(await set(false)).toBe(false)
        expect(await queued()).toEqual([])
    })

    it('draws a run’s result again where the release’s own news is not routed', async () => {
        await publish({
            action: { notify: [{ events: ['run.finished'], channels: ['oncall'] }] },
            project: { defaultChannel: 'releases' },
            channels: [
                { id: 'releases', kind: 'google_chat', connection, target: 'spaces/AAA' },
                { id: 'oncall', kind: 'google_chat', connection, target: 'spaces/BBB' }
            ]
        })
        const runId = await approved()
        started(runId)
        await set(true)
        succeeded(runId)
        await show(runId, { runActions: true })
        expect(at('spaces/BBB')).toEqual(['Ship succeeded: v1.2.0'])
        sent = []

        for (const next of await restore()) await work(next)

        const there = sent.filter(({ target }) => target !== 'spaces/AAA')
        expect(there).toMatchObject([{ op: 'update', title: 'Ship succeeded: v1.2.0' }])
        expect(there[0]?.card).toContain('"op":')
    })

    it('has a release’s card written while it was archived offer its actions, and posts none', async () => {
        await set(true)
        await releaseJob({ runActions: true })
        expect(sent).toMatchObject([{ op: 'post' }])
        expect(sent[0]?.card).not.toContain('"op":')
        sent = []

        const jobs = await restore()

        expect(jobs).toMatchObject([
            { type: RELEASE_CARD_JOB, payload: { releaseId, channels: ['releases'], redraw: true } }
        ])
        await work(jobs[0])
        expect(sent).toMatchObject([{ op: 'update' }])
        expect(sent[0]?.card).toContain('"op":')
    })

    it.each(['the release’s card', 'a run’s card'])(
        'queues %s again when it was sent for the archived project and recorded after the restore',
        async (which) => {
            let runId = ''
            if (which === 'a run’s card') {
                runId = await approved()
                started(runId)
                succeeded(runId)
            }
            await set(true)
            await queued()
            const post = notifier.post
            // Restored while the card is on its way.
            notifier.post = async (...args) => {
                expect(await set(false)).toBe(true)
                return post(...args)
            }
            const edit = notifier.update
            notifier.update = async (...args) => {
                await set(false)
                return edit?.(...args)
            }

            if (runId) await show(runId, { runActions: true })
            else await releaseJob({ runActions: true })
            notifier.post = post
            notifier.update = edit
            const jobs = await queued()

            expect(jobs.length).toBeGreaterThan(0)
            sent = []
            for (const next of jobs) await work(next)
            expect(sent.map(({ op }) => op)).toContain('update')
            expect(sent.map(({ card }) => card).join()).toContain('"op":')
        }
    )

    it.each([
        ['the release’s own news', false],
        ['a run’s news', true]
    ])('posts no new card where the one that shows %s is gone from the chat', async (_what, ran) => {
        await releaseJob()
        if (ran) {
            const runId = await approved()
            started(runId)
            await show(runId)
        }
        sent = []
        failUpdate = new ConnectorError('not_found', 'The message is gone.', {
            retryable: false,
            sentToProvider: 'yes'
        })

        // The job a restore queued, which finds what the card shows when it runs.
        await releaseJob({}, { releaseId, channels: ['releases'], redraw: true })

        expect(sent).toEqual([])
        expect(failUpdate).toBeUndefined()
        expect(warnings).toContain('a release card could not be updated, and none is posted for this')
        expect(await card(releaseCardKey(releaseId))).toMatchObject([{ platformRef: null }])
    })

    it('asks the pace of a chat for its own project where a release card takes a run’s news', async () => {
        const { pace, asked } = watchedPace()
        await releaseJob({ pace })
        const runId = await approved()
        started(runId)
        await show(runId, { pace })
        asked.length = 0
        sent = []

        await releaseJob({ pace }, { releaseId, channels: ['releases'], redraw: true })

        expect(sent).toMatchObject([{ op: 'update' }])
        expect(asked.map(([call]) => call)).toEqual(['left', 'sent'])
        expect(new Set(asked.map(([, id]) => id))).toEqual(new Set([projectId]))
    })

    it('posts nothing where the card can no longer be edited where it is', async () => {
        await set(true)
        await releaseJob({ runActions: true })
        const jobs = await restore()
        // Its channel points elsewhere since.
        await configured('app')
        await publish({
            project: { defaultChannel: 'releases' },
            channels: [{ id: 'releases', kind: 'google_chat', connection, target: 'spaces/CCC' }]
        })
        sent = []

        await work(jobs[0])

        expect(sent).toEqual([])
    })

    it('sends the card all the same, and says so, where it cannot ask about a restore', async () => {
        await set(true)
        const ask = vi
            .spyOn(store, 'redrawIfRestored')
            .mockRejectedValueOnce(new Error('the database is gone'))

        await releaseJob({ runActions: true })
        ask.mockRestore()

        expect(sent).toMatchObject([{ op: 'post' }])
        expect(warnings).toContain(
            'a release card drawn for an archived project could not be checked for a restore made meanwhile'
        )
    })

    it('gives an approval card written while it was archived its buttons', async () => {
        const runId = await waiting()
        await set(true)
        await show(runId)
        expect(sent).toMatchObject([{ op: 'post', title: 'Approval needed: Ship' }])
        expect(sent[0]?.card).not.toContain('intent=')

        const jobs = await restore()

        expect(jobs).toMatchObject([{ type: RUN_CARD_JOB, payload: { runId, channels: ['releases'] } }])
        sent = []
        await work(jobs[0])
        expect(sent).toMatchObject([{ op: 'update' }])
        expect(sent[0]?.card).toContain('intent=approve')
    })

    it('leaves the cards from before it was archived as they are', async () => {
        const runId = await waiting()
        await show(runId)
        await set(true, after(60))

        expect(await restore()).toEqual([])
    })
})
