// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    diffConfig,
    documentHash,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { googleChat } from '@grantgate/connector-google-chat'
import {
    type ChannelTarget,
    ConnectorError,
    type MessageRef,
    type Notifier,
    type NotifierManifest
} from '@grantgate/connector-sdk'
import { createTestClock, createTestContext, fakeGoogleChat } from '@grantgate/connector-sdk/testing'
import {
    type NewRelease,
    parseVersion,
    RELEASE_CARD_JOB,
    type ReleaseVersion,
    uuidv7Generator,
    versionSortKey
} from '@grantgate/core'
import { type JobRow, openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createJobRunner, DeferJob } from './jobs.ts'
import { capturedLog, DRIVER, driverError, SECRET } from './leak.fixtures.ts'
import {
    type CardNotifier,
    feasibleMode,
    mayHaveArrived,
    type ReleaseCardOptions,
    releaseCardHandler
} from './release-cards.ts'

let now = new Date('2026-12-11T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)
const org = ids.next()
const CHAT = ids.next()
const OTHER_CHAT = ids.next()
const BASE = 'https://grant.example.com'

interface Sent {
    op: 'post' | 'update'
    connection: string
    target?: ChannelTarget
    ref?: MessageRef
    threadKey?: string
    title: string
}

describe('release cards', () => {
    let dir: string
    let store: Store
    let project: string
    let sent: Sent[]
    let failNext: Error | undefined
    let failUpdate: Error | undefined
    let manifest: NotifierManifest
    const warnings: string[] = []

    beforeEach(async () => {
        now = new Date('2026-12-11T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-cards-'))
        store = openSqlite(join(dir, 'grant.db'))
        sent = []
        warnings.length = 0
        failNext = undefined
        failUpdate = undefined
        manifest = {
            platform: 'google_chat',
            modes: ['app', 'webhook'],
            supportsUpdate: true,
            supportsThread: true,
            supportsDm: true,
            supportsEphemeral: true,
            buttonEncoding: 'payload'
        }

        for (const [id, name] of [
            [CHAT, 'Chat'],
            [OTHER_CHAT, 'Other chat']
        ] as const) {
            await store.createConnection({
                id,
                orgId: org,
                kind: 'google_chat',
                name,
                config: {},
                connectorVersion: '0.0.0',
                createdBy: 'u-1',
                now,
                secrets: []
            })
        }
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    /** A notifier that records what it was asked to send; the card's header title stands for the card. */
    const notifierOf = (connection: string): CardNotifier => {
        const notifier: Notifier = {
            render: (card) => ({ body: card, warnings: [], buttons: [] }),
            async post(target, message, options) {
                if (failNext) {
                    const error = failNext
                    failNext = undefined
                    throw error
                }

                sent.push({
                    op: 'post',
                    connection,
                    target,
                    threadKey: options?.threadKey,
                    title: titleOf(message.body)
                })
                return { name: `${target.address}/messages/${sent.length}` }
            },
            async update(ref, message) {
                if (failUpdate) {
                    const error = failUpdate
                    failUpdate = undefined
                    throw error
                }

                sent.push({ op: 'update', connection, ref, title: titleOf(message.body) })
            },
            reply: () => ({ status: 200, headers: {}, body: {} })
        }

        return { notifier, manifest }
    }

    const titleOf = (card: unknown) =>
        ((card as { blocks: Array<{ type: string; title?: string }> }).blocks.find(
            (block) => block.type === 'header'
        )?.title ?? '') as string

    async function publish(change: (document: Record<string, any>) => void = () => {}) {
        const document: Record<string, any> = {
            schemaVersion: SCHEMA_VERSION,
            project: { slug: 'web', name: 'Web', defaultChannel: 'releases' },
            environments: [{ id: 'production', name: 'Production' }],
            releaseTypes: [
                {
                    id: 'web',
                    name: 'Web',
                    detection: { sources: [{ kind: 'api' }] },
                    matching: { tagPattern: { value: 'v*' } }
                }
            ],
            channels: [{ id: 'releases', kind: 'google_chat', connection: CHAT, target: 'spaces/AAA' }]
        }

        change(document)
        const { config, issues } = parseConfig(document)

        if (!config) {
            throw new Error(JSON.stringify(issues))
        }

        const draft = ids.next()
        project ??= ids.next()

        if (!(await store.getProject(project))) {
            await store.createProject({
                id: project,
                orgId: org,
                slug: 'web',
                name: 'Web',
                now,
                draft: { id: draft, document, schemaVersion: SCHEMA_VERSION, authorId: 'u-1' }
            })
        } else {
            const published = await store.getPublished(project)

            await store.openDraft({
                id: draft,
                orgId: org,
                projectId: project,
                document,
                baseRevisionId: published?.id ?? null,
                schemaVersion: SCHEMA_VERSION,
                authorId: 'u-1',
                now
            })
        }

        expect(
            await store.publish({
                id: draft,
                expectedStatus: 'draft',
                expectedVersion: 1,
                document: config,
                documentHash: await documentHash(config),
                schemaVersion: SCHEMA_VERSION,
                changeSummary: summarizeChanges(diffConfig({}, config), undefined, config),
                projections: projectConfig(config),
                project: { slug: 'web', name: 'Web', icon: null, color: null, description: null },
                publishedBy: 'u-1',
                now
            })
        ).toMatchObject({ published: true })
    }

    async function announce(status: NewRelease['status'] = 'ready', tag = 'v1.4.2', more = {}) {
        const version = parseVersion(tag, { scheme: 'semver' }) as ReleaseVersion
        const release: NewRelease = {
            id: ids.next(),
            orgId: org,
            projectId: project,
            releaseTypeId: 'web',
            tag,
            version,
            versionSort: versionSortKey(version, now),
            commitSha: '9f2c1ab4e0',
            ref: 'main',
            url: null,
            status,
            source: 'api',
            fields: {},
            revision: 1,
            configRevisionId: ids.next(),
            announcedBy: 'token:ci',
            readyAt: status === 'ready' ? now : null,
            createdAt: now,
            ...more
        }

        await store.createRelease(release, { events: [{ type: 'announced', actor: 'token:ci' }], jobs: [] })
        return release.id
    }

    const setStatus = async (
        releaseId: string,
        status: 'ready' | 'failed' | 'building',
        more: { revision?: number } = {}
    ) => {
        const release = await store.getRelease({ orgId: org }, releaseId)

        const updated = await store.updateRelease(
            { orgId: org },
            {
                id: releaseId,
                expected: { rowVersion: release?.rowVersion as number },
                set: { status, ...more },
                now
            },
            { events: [], jobs: [] }
        )

        expect(updated?.status).toBe(status)
    }

    const handler = (
        notifierFor: (connection: { id: string }) => CardNotifier | undefined = (connection) =>
            notifierOf(connection.id)
    ) =>
        releaseCardHandler({
            store,
            notifierFor: (connection) => notifierFor(connection),
            baseUrl: BASE,
            clock,
            ids,
            log: {
                warn: (_fields, message) => warnings.push(message),
                info: (_fields, message) => warnings.push(message)
            }
        })

    const storeOver = (overrides: Partial<ReleaseCardOptions['store']>): ReleaseCardOptions['store'] => ({
        getRelease: (...args) => store.getRelease(...args),
        getProject: (...args) => store.getProject(...args),
        getPublished: (...args) => store.getPublished(...args),
        getConnection: (...args) => store.getConnection(...args),
        leaseCardMessage: (...args) => store.leaseCardMessage(...args),
        releaseCardMessage: (...args) => store.releaseCardMessage(...args),
        markCardSend: (...args) => store.markCardSend(...args),
        recordCardMessage: (...args) => store.recordCardMessage(...args),
        enqueue: (...args) => store.enqueue(...args),
        ...overrides
    })

    /** A handler over the store with some of its calls replaced. */
    const handlerOver = (overrides: Partial<ReleaseCardOptions['store']>) =>
        releaseCardHandler({
            store: storeOver(overrides),
            notifierFor: (connection) => notifierOf(connection.id),
            baseUrl: BASE,
            clock,
            ids,
            log: {
                warn: (_fields, message) => warnings.push(message),
                info: (_fields, message) => warnings.push(message)
            }
        })

    const job = (releaseId: string, attempts = 1): JobRow => ({
        id: ids.next(),
        orgId: org,
        type: RELEASE_CARD_JOB,
        status: 'running',
        attempts,
        maxAttempts: 5,
        payload: { releaseId },
        dedupeKey: null,
        runAt: now,
        createdAt: now,
        lastError: null
    })

    const run = (releaseId: string, notify = handler()) =>
        notify(job(releaseId), { signal: new AbortController().signal })

    const cards = async (releaseId: string) =>
        store.listCardMessages({ orgId: org }, project, `release:${releaseId}`)

    /** The card job on the real queue, with the log as the server's: its row and the log, read for leaks. */
    async function runLogged(
        releaseId: string,
        overrides: Partial<ReleaseCardOptions['store']> = {},
        card = notifierOf
    ) {
        const captured = capturedLog()
        const id = ids.next()
        const jobs = createJobRunner({
            store,
            handlers: {
                [RELEASE_CARD_JOB]: releaseCardHandler({
                    store: storeOver(overrides),
                    notifierFor: (connection) => card(connection.id),
                    baseUrl: BASE,
                    clock,
                    ids,
                    log: captured.log
                })
            },
            worker: 'w1',
            concurrency: 1,
            pollMs: 10,
            clock,
            log: captured.log,
            random: () => 0
        })

        await store.enqueue({ id, orgId: org, type: RELEASE_CARD_JOB, payload: { releaseId }, runAt: now })
        await jobs.poll()
        await jobs.idle()

        const row = (await store.listJobs()).find((each) => each.id === id) as JobRow

        expect(captured.text() + JSON.stringify(row)).not.toContain(SECRET)
        return { entries: captured.entries(), row }
    }

    /** A notifier whose post or update fails with `error`. */
    const failing =
        (call: 'post' | 'update', error: Error) =>
        (connection: string): CardNotifier => {
            const card = notifierOf(connection)

            card.notifier[call] = (): Promise<never> => Promise.reject(error)
            return card
        }

    it('logs by class a post that failed unexplained, and may have arrived', async () => {
        await publish()

        const { entries } = await runLogged(await announce(), {}, failing('post', driverError()))

        expect(entries).toMatchObject([{ channel: 'releases', thrown: DRIVER }])
    })

    it('logs both the connector’s code and the network’s for a post that may have arrived', async () => {
        await publish()
        const lost = new ConnectorError(
            'unavailable',
            'Google Chat did not answer.',
            { retryable: true, sentToProvider: 'unknown' },
            driverError()
        )

        const { entries } = await runLogged(await announce(), {}, failing('post', lost))

        expect(entries).toMatchObject([
            {
                code: 'unavailable',
                thrown: { errorName: 'ConnectorError', causeName: 'DrizzleQueryError', code: 'ECONNREFUSED' }
            }
        ])
    })

    it('stores and logs a fixed sentence when an edit fails unexplained', async () => {
        await publish()
        const release = await announce()
        await run(release)
        await setStatus(release, 'failed')

        const { entries, row } = await runLogged(release, {}, failing('update', driverError()))

        expect(row.lastError?.message).toMatch(
            /channel\(s\) yet: releases: The job failed unexpectedly.*ECONNREFUSED/
        )
        expect(entries).toMatchObject([
            { channel: 'releases', code: 'internal', thrown: DRIVER },
            { thrown: { errorName: 'ConnectorError', causeName: 'DrizzleQueryError', code: 'ECONNREFUSED' } }
        ])
    })

    it('says a card could not be recorded, with the code and without the driver’s words', async () => {
        await publish()

        const { row, entries } = await runLogged(await announce(), {
            recordCardMessage: () => Promise.reject(driverError())
        })

        expect(row.lastError).toEqual({
            code: 'card_not_recorded',
            message:
                'The card could not be sent or recorded: releases: The card was sent but could not be recorded; the next event posts a new card. Check the database. (code ECONNREFUSED)',
            retryable: false
        })
        expect(entries).toMatchObject([
            {
                thrown: {
                    errorName: 'PermanentJobError',
                    causeName: 'DrizzleQueryError',
                    code: 'ECONNREFUSED'
                }
            },
            {
                msg: 'a job failed for good',
                thrown: {
                    errorName: 'PermanentJobError',
                    causeName: 'PermanentJobError',
                    code: 'ECONNREFUSED'
                }
            }
        ])
    })

    it('keeps a connector’s words, and logs by class a card it could not give back', async () => {
        await publish()
        const refused = new ConnectorError('unavailable', 'Google Chat is down.', {
            retryable: true,
            sentToProvider: 'no'
        })

        const { row, entries } = await runLogged(
            await announce(),
            { releaseCardMessage: () => Promise.reject(driverError()) },
            failing('post', refused)
        )

        expect(row.lastError?.message).toContain('releases: Google Chat is down.')
        expect(entries[0]).toMatchObject({ ...DRIVER, msg: expect.stringContaining('give a card back') })
    }, 20_000)

    it('logs by class a route that fails with something other than an expression error', async () => {
        await publish((document) => {
            document.routing = [{ id: 'all', when: 'true', channels: ['releases'] }]
        })

        const { entries } = await runLogged(await announce(), {
            getRelease: async (scope, id) => {
                const release = await store.getRelease(scope, id)
                // Thrown while the engine measures what the condition may read, ahead of its own handling.
                const createdAt = new Proxy(new Date(), {
                    getPrototypeOf: () => {
                        throw new TypeError(SECRET)
                    }
                })

                return release && { ...release, createdAt }
            }
        })

        expect(entries).toMatchObject([{ route: 'all', errorName: 'TypeError' }])
    })

    it('logs another channel’s failure, once, when a stopped job had one channel cut short', async () => {
        await publish((document) => {
            document.channels.push({
                id: 'elsewhere',
                kind: 'google_chat',
                connection: OTHER_CHAT,
                target: 'spaces/CCC'
            })
            document.routing = [{ id: 'all', when: 'true', channels: ['elsewhere', 'releases'] }]
        })
        const release = await announce()
        const captured = capturedLog()
        const stopping = new AbortController()
        const stopped = new DOMException('The server is stopping.', 'AbortError')
        const notify = releaseCardHandler({
            store,
            notifierFor: (connection) => {
                if (connection.id === OTHER_CHAT) {
                    throw driverError()
                }

                // The job is stopped while this channel is being sent to.
                stopping.abort(stopped)
                failNext = new ConnectorError('cancelled', 'The request was cancelled.', {
                    retryable: false,
                    sentToProvider: 'no'
                })
                return notifierOf(connection.id)
            },
            baseUrl: BASE,
            clock,
            ids,
            log: captured.log
        })

        await expect(notify(job(release), { signal: stopping.signal })).rejects.toBe(stopped)

        // The channel cut short is not a failure; the other one is said once.
        expect(captured.entries()).toMatchObject([
            { channel: 'elsewhere', thrown: DRIVER, msg: 'a release card could not be sent to a channel' }
        ])
        expect(captured.text()).not.toContain(SECRET)
    })

    it('logs the code of a route that cannot be evaluated, not the value it read', async () => {
        await publish((document) => {
            document.routing = [
                { id: 'major', when: 'semver(event.release.commit.sha).major > 0', channels: ['releases'] }
            ]
        })

        const { entries } = await runLogged(await announce())

        expect(entries).toMatchObject([{ route: 'major', code: 'EXP-401' }])
        expect(JSON.stringify(entries)).not.toContain('9f2c1ab4e0')
    })

    it('logs every card warning whole, with the fix its sentence names', async () => {
        await publish()
        const fix =
            'The "Open in Grant" link was left out: its URL must be http or https; check GRANT_BASE_URL'
        const card = (connection: string) => {
            const made = notifierOf(connection)
            const render = made.notifier.render

            made.notifier.render = (document, options) => ({
                ...render(document, options),
                warnings: [{ code: 'CARD-208', message: fix, path: 'blocks[0]', detail: SECRET }]
            })
            return made
        }

        const { entries } = await runLogged(await announce(), {}, card)

        expect(entries).toMatchObject([{ code: 'CARD-208', message: fix, path: 'blocks[0]' }])
        expect(JSON.stringify(entries)).not.toContain(SECRET)
    })

    it('posts a card without a release notes link that carries a password, and says so', async () => {
        await publish()
        const url = 'https://ci:hunter2@git.example.com/acme/web/releases/v1.4.2'

        const { entries } = await runLogged(await announce('ready', 'v1.4.2', { url }))

        expect(sent).toHaveLength(1)
        expect(entries).toMatchObject([{ channel: 'releases', code: 'CARD-208' }])
        expect(JSON.stringify(entries)).not.toContain('hunter2')
    })

    it.each([
        ['ssh://git@git.example.com/acme/web', 'ssh://git@'],
        ['https://ci:hunter2@git.example.com/releases/1', 'https://']
    ])('routes by the url %s as it was announced, though the card does not carry it', async (url, start) => {
        await publish((document) => {
            document.project.defaultChannel = null
            document.routing = [
                { id: 'repo', when: `event.release.url.startsWith('${start}')`, channels: ['releases'] }
            ]
        })

        const { entries } = await runLogged(await announce('ready', 'v1.4.2', { url }))

        expect(sent).toHaveLength(1)
        expect(JSON.stringify(sent)).not.toContain(url)
        expect(JSON.stringify(entries)).not.toContain(url)
    })

    it('posts a ready release to its channel, and updates that card in place when it fails later', async () => {
        await publish()
        const release = await announce()

        await run(release)
        expect(sent).toEqual([
            {
                op: 'post',
                connection: CHAT,
                target: { mode: 'app', address: 'spaces/AAA' },
                threadKey: undefined,
                title: 'Release ready'
            }
        ])
        expect(await cards(release)).toMatchObject([
            {
                channelId: 'releases',
                connectionId: CHAT,
                updateMode: 'in_place',
                platformRef: { name: 'spaces/AAA/messages/1' },
                lastEvent: 'release.ready',
                seq: 1
            }
        ])

        // Again with nothing changed (a retry or a deferral of the job): not sent again.
        await run(release)
        expect(sent).toHaveLength(1)

        await setStatus(release, 'failed')
        await run(release)

        expect(sent[1]).toEqual({
            op: 'update',
            connection: CHAT,
            ref: { name: 'spaces/AAA/messages/1' },
            title: 'Release failed'
        })
        expect(await cards(release)).toMatchObject([{ lastEvent: 'release.failed', seq: 2 }])
    })

    it('posts nothing for a release still building, nor for a project with nothing published', async () => {
        await publish()
        const building = await announce('building')

        await run(building)
        expect(sent).toEqual([])
        expect(await cards(building)).toEqual([])
        await run(ids.next())
        expect(sent).toEqual([])
    })

    it('sends the card where the routes say, and to the default channel when none matches', async () => {
        await publish((document) => {
            document.channels.push({
                id: 'oncall',
                kind: 'google_chat',
                connection: CHAT,
                target: 'spaces/BBB'
            })
            document.routing = [
                { id: 'failures', when: "event.status == 'failed'", channels: ['oncall', 'releases'] }
            ]
        })
        const ready = await announce()
        const failed = await announce('failed', 'v1.4.3')

        await run(ready)
        await run(failed)

        expect(sent.map((item) => `${item.target?.address} ${item.title}`)).toEqual([
            'spaces/AAA Release ready',
            'spaces/BBB Release failed',
            'spaces/AAA Release failed'
        ])
    })

    it('replies in a thread where a card cannot be updated, once per event', async () => {
        await publish((document) => {
            document.channels[0].mode = 'webhook'
            document.channels[0].target = 'RELEASES_WEBHOOK'
        })
        const release = await announce()

        await run(release)
        await run(release)
        await setStatus(release, 'failed')
        await run(release)

        expect(sent.map((item) => [item.op, item.threadKey, item.title])).toEqual([
            ['post', `grant-releases-${release}`, 'Release ready'],
            ['post', `grant-releases-${release}`, 'Release failed']
        ])
        expect(await cards(release)).toMatchObject([
            { updateMode: 'thread', threadKey: `grant-releases-${release}`, seq: 2 }
        ])
    })

    it('chooses how a card is kept up to date from what the channel can do', () => {
        const card = notifierOf(CHAT)
        const noThreads = { ...card, manifest: { ...manifest, supportsThread: false } }

        expect(feasibleMode('in_place', 'app', card)).toBe('in_place')
        expect(feasibleMode('in_place', 'webhook', card)).toBe('thread')
        expect(feasibleMode('in_place', 'webhook', noThreads)).toBe('new')
        expect(feasibleMode('thread', 'app', card)).toBe('thread')
        expect(feasibleMode('new', 'app', card)).toBe('new')
        expect(
            feasibleMode('in_place', 'app', { ...card, manifest: { ...manifest, supportsUpdate: false } })
        ).toBe('thread')
    })

    it('waits for another card job holding the card, and posts nothing meanwhile', async () => {
        await publish()
        const release = await announce()

        await store.leaseCardMessage(
            { orgId: org },
            {
                id: ids.next(),
                projectId: project,
                channelId: 'releases',
                cardKey: `release:${release}`,
                connectionId: CHAT,
                updateMode: 'in_place',
                releaseId: release,
                holder: 'another-job',
                now,
                until: new Date(now.getTime() + 60_000)
            }
        )

        // Waited for, not failed: no attempt is used up.
        await expect(run(release)).rejects.toBeInstanceOf(DeferJob)
        expect(sent).toEqual([])
    })

    it('frees the card when posting fails before it reached Chat, so a retry posts it', async () => {
        await publish()
        const release = await announce()

        failNext = new ConnectorError('rate_limited', 'Chat asked to wait', {
            retryable: true,
            sentToProvider: 'no',
            retryAfterMs: 30_000
        })
        await expect(run(release)).rejects.toMatchObject({
            code: 'rate_limited',
            options: { retryable: true, sentToProvider: 'no', retryAfterMs: 30_000 }
        })
        expect(await cards(release)).toMatchObject([{ platformRef: null, seq: 0 }])

        await run(release)
        expect(sent).toMatchObject([{ op: 'post', title: 'Release ready' }])
    })

    it('tries every channel, and says which could not get the card', async () => {
        await publish((document) => {
            document.channels.push({
                id: 'elsewhere',
                kind: 'google_chat',
                connection: OTHER_CHAT,
                target: 'spaces/CCC'
            })
            document.routing = [{ id: 'all', when: 'true', channels: ['elsewhere', 'releases'] }]
        })
        const release = await announce()
        // No notifier for the other connection's kind: that channel cannot get cards.
        await expect(
            run(
                release,
                handler((connection) =>
                    connection.id === OTHER_CHAT ? undefined : notifierOf(connection.id)
                )
            )
        ).rejects.toMatchObject({
            code: 'card_not_sent',
            message: expect.stringContaining('elsewhere: google_chat connections cannot post cards yet')
        })
        expect(sent.map((item) => item.target?.address)).toEqual(['spaces/AAA'])
        expect(warnings).toContain('a release card could not be sent to a channel')
    })

    it('asks for a retry when a channel may get the card later, even if another never will', async () => {
        await publish((document) => {
            document.channels.push({
                id: 'elsewhere',
                kind: 'google_chat',
                connection: OTHER_CHAT,
                target: 'spaces/CCC'
            })
            document.routing = [{ id: 'all', when: 'true', channels: ['elsewhere', 'releases'] }]
        })
        const release = await announce()

        failNext = new ConnectorError('unavailable', 'Chat answered 503 before taking the message', {
            retryable: true,
            sentToProvider: 'no'
        })
        await expect(
            run(
                release,
                handler((connection) =>
                    connection.id === OTHER_CHAT ? undefined : notifierOf(connection.id)
                )
            )
        ).rejects.toMatchObject({ code: 'unavailable', options: { retryable: true } })
    })

    /** Leases a release's card on a channel to someone else, as a card job running elsewhere does. */
    const hold = (releaseId: string, channelId: string, holder = 'another-job') =>
        store.leaseCardMessage(
            { orgId: org },
            {
                id: ids.next(),
                projectId: project,
                channelId,
                cardKey: `release:${releaseId}`,
                connectionId: CHAT,
                updateMode: 'in_place',
                releaseId,
                holder,
                now,
                until: new Date(now.getTime() + 90_000)
            }
        )

    it('does not edit a card another job has taken over since it was leased', async () => {
        await publish()
        const release = await announce()
        await run(release)
        await setStatus(release, 'failed')

        // The job stalls past its lease after taking the card, and another takes it before the edit.
        let reads = 0
        const stalled = handlerOver({
            getRelease: async (...args) => {
                const read = await store.getRelease(...args)

                if (++reads === 2) {
                    now = new Date(now.getTime() + 90_000)
                    await hold(release, 'releases')
                }

                return read
            }
        })

        await expect(run(release, stalled)).rejects.toBeInstanceOf(DeferJob)
        expect(sent.map((item) => item.op)).toEqual(['post'])
    })

    it('holds the card for a full term from the moment it edits', async () => {
        await publish()
        const release = await announce()
        await run(release)
        await setStatus(release, 'failed')
        let taken: unknown = 'not tried'
        let reads = 0
        const slow = releaseCardHandler({
            store: storeOver({
                getRelease: async (...args) => {
                    const read = await store.getRelease(...args)

                    // Most of the first term is gone by the time of the edit.
                    if (++reads === 2) now = new Date(now.getTime() + 80_000)
                    return read
                }
            }),
            notifierFor: (connection) => {
                const card = notifierOf(connection.id)
                const update = card.notifier.update as NonNullable<Notifier['update']>
                card.notifier.update = async (ref, message) => {
                    now = new Date(now.getTime() + 89_000)
                    taken = await hold(release, 'releases')
                    await update(ref, message)
                }
                return card
            },
            baseUrl: BASE,
            clock,
            ids,
            log: { warn: (_fields, message) => warnings.push(message) }
        })

        await run(release, slow)

        expect(taken).toBeUndefined()
        expect(sent.map((item) => item.op)).toEqual(['post', 'update'])
    })

    it('asks a channel that refused no more while another channel’s card is held', async () => {
        await publish(twoChannels)
        const release = await announce()
        await hold(release, 'oncall')
        failNext = new ConnectorError('permission_denied', 'The app is not in the space', {
            retryable: false,
            sentToProvider: 'yes',
            providerStatus: 403
        })
        const first = job(release)
        await store.enqueue({
            id: first.id,
            orgId: org,
            type: RELEASE_CARD_JOB,
            payload: { releaseId: release },
            runAt: now
        })
        const jobs = createJobRunner({
            store,
            handlers: { [RELEASE_CARD_JOB]: handler() },
            worker: 'w1',
            concurrency: 2,
            pollMs: 10,
            clock,
            log: { warn: () => {}, error: () => {} }
        })
        const work = async () => {
            await jobs.poll()
            await jobs.idle()
            return store.listJobs()
        }

        // The refusal ends this job; the held channel is left to a job of its own.
        const after = await work()
        expect(after.find((item) => item.id === first.id)).toMatchObject({
            status: 'dead',
            lastError: { code: 'card_not_sent' }
        })
        const rest = after.find((item) => item.id !== first.id)
        expect(rest).toMatchObject({
            status: 'pending',
            payload: { releaseId: release, channels: ['oncall'] },
            runAt: new Date(now.getTime() + 5000)
        })

        // Still held: it waits, and asks nobody.
        now = new Date(now.getTime() + 5000)
        failNext = new Error('nothing may be sent')
        expect((await work()).find((item) => item.id === rest?.id)).toMatchObject({
            status: 'pending',
            attempts: 0
        })
        expect(sent).toEqual([])

        failNext = undefined
        const [held] = (await cards(release)).filter((card) => card.channelId === 'oncall')
        await store.releaseCardMessage({ orgId: org }, held?.id as string, 'another-job')
        now = new Date(now.getTime() + 5000)
        expect((await work()).find((item) => item.id === rest?.id)).toMatchObject({ status: 'succeeded' })
        expect(addresses()).toEqual(['spaces/BBB'])
    })

    it('posts a new card when the channel moved to another connection', async () => {
        await publish()
        const release = await announce()

        await run(release)
        await publish((document) => {
            document.channels[0].connection = OTHER_CHAT
        })
        await setStatus(release, 'failed')
        await run(release)

        expect(sent.map((item) => [item.op, item.connection])).toEqual([
            ['post', CHAT],
            ['post', OTHER_CHAT]
        ])
        expect(await cards(release)).toMatchObject([
            { connectionId: OTHER_CHAT, platformRef: { name: 'spaces/AAA/messages/2' } }
        ])
    })

    it('leaves a card to the next job when the event changed while it waited for it', async () => {
        await publish()
        const release = await announce()
        const changing = handlerOver({
            // The build failed while this job waited for the card.
            leaseCardMessage: async (...args) => {
                const leased = await store.leaseCardMessage(...args)

                await setStatus(release, 'failed')
                return leased
            }
        })

        await changing(job(release), { signal: new AbortController().signal })
        // Routed for `ready`, it sends nothing: the failure's own job routes and sends that event.
        expect(sent).toEqual([])
        expect(await cards(release)).toMatchObject([{ platformRef: null, seq: 0 }])

        await run(release)
        expect(sent).toMatchObject([{ op: 'post', title: 'Release failed' }])
    })

    it('posts a card that may have reached Chat only once, and posts the next event anew', async () => {
        await publish()
        const release = await announce()

        failNext = new ConnectorError('timeout', 'Chat did not answer', {
            retryable: true,
            sentToProvider: 'unknown'
        })
        await run(release)
        expect(await cards(release)).toMatchObject([
            { platformRef: null, lastEvent: 'release.ready', seq: 1 }
        ])
        expect(warnings).toContain(
            'a release card may have been posted without the platform saying where; it is not posted again'
        )

        // A retry of the same event sends nothing; the next event cannot edit it, so it is a new card.
        await run(release)
        expect(sent).toEqual([])
        await setStatus(release, 'failed')
        await run(release)
        expect(sent).toMatchObject([{ op: 'post', title: 'Release failed' }])
    })

    it('posts the card again when the one in Chat is gone or no longer Grant’s to edit', async () => {
        await publish()
        const release = await announce()

        await run(release)
        await setStatus(release, 'failed')
        failUpdate = new ConnectorError('not_found', 'The message is gone', {
            retryable: false,
            sentToProvider: 'yes'
        })
        await run(release)

        expect(sent.map((item) => [item.op, item.title])).toEqual([
            ['post', 'Release ready'],
            ['post', 'Release failed']
        ])
        expect(await cards(release)).toMatchObject([{ platformRef: { name: 'spaces/AAA/messages/2' } }])
    })

    it('posts a new card when the channel moved to another space or mode, rather than editing the old one', async () => {
        await publish()
        const release = await announce()

        await run(release)
        await publish((document) => {
            document.channels[0].target = 'spaces/BBB'
        })
        await setStatus(release, 'failed')
        await run(release)
        await publish((document) => {
            document.channels[0].target = 'RELEASES_WEBHOOK'
            document.channels[0].mode = 'webhook'
        })
        await setStatus(release, 'ready')
        await run(release)

        expect(sent.map((item) => [item.op, item.target?.address, item.threadKey])).toEqual([
            ['post', 'spaces/AAA', undefined],
            ['post', 'spaces/BBB', undefined],
            ['post', 'RELEASES_WEBHOOK', `grant-releases-${release}`]
        ])
        expect(await cards(release)).toMatchObject([
            { target: 'RELEASES_WEBHOOK', channelMode: 'webhook', updateMode: 'thread' }
        ])
    })

    it('does not post a card twice when recording it fails for a moment, and gives up rather than repost', async () => {
        await publish()
        const release = await announce()
        let refusals = 1
        const flaky = handlerOver({
            recordCardMessage: (...args) => {
                if (refusals > 0) {
                    refusals -= 1
                    return Promise.reject(new Error('database is locked'))
                }

                return store.recordCardMessage(...args)
            }
        })

        await run(release, flaky)
        expect(sent).toHaveLength(1)
        expect(await cards(release)).toMatchObject([
            { platformRef: { name: 'spaces/AAA/messages/1' }, seq: 1 }
        ])

        // Never recorded: the job fails for good instead of posting the card again.
        const second = await announce('ready', 'v1.4.3')
        const broken = handlerOver({
            recordCardMessage: () => Promise.reject(new Error('database is locked'))
        })

        await expect(run(second, broken)).rejects.toMatchObject({
            code: 'card_not_recorded',
            message: expect.stringContaining('could not be recorded')
        })
        expect(sent).toHaveLength(2)
    })

    it('skips a card job queued over a day ago', async () => {
        await publish()
        const release = await announce()
        const old = { ...job(release), createdAt: new Date(now.getTime() - 24 * 60 * 60_000 - 1) }

        await handler()(old, { signal: new AbortController().signal })
        expect(sent).toEqual([])
        expect(warnings).toContain(
            'skipped a release card job queued over a day ago; the card would be old news'
        )
    })

    it('keeps trying another channel when a card went out unrecorded, and never sends that card again', async () => {
        await publish((document) => {
            document.channels.push({
                id: 'oncall',
                kind: 'google_chat',
                connection: CHAT,
                target: 'spaces/BBB'
            })
            document.routing = [{ id: 'all', when: 'true', channels: ['releases', 'oncall'] }]
        })
        const release = await announce()
        const chat = notifierOf(CHAT)
        let refusedRecords = 5
        let limited = true
        // releases: posted, then its record fails every try. oncall: refused for now, before it reached Chat.
        const notify = releaseCardHandler({
            store: {
                getRelease: (...args) => store.getRelease(...args),
                getProject: (...args) => store.getProject(...args),
                getPublished: (...args) => store.getPublished(...args),
                getConnection: (...args) => store.getConnection(...args),
                leaseCardMessage: (...args) => store.leaseCardMessage(...args),
                releaseCardMessage: (...args) => store.releaseCardMessage(...args),
                markCardSend: (...args) => store.markCardSend(...args),
                enqueue: (...args) => store.enqueue(...args),
                recordCardMessage: (scope, entry) => {
                    if (entry.target === 'spaces/AAA' && refusedRecords > 0) {
                        refusedRecords -= 1
                        return Promise.reject(new Error('database is locked'))
                    }

                    return store.recordCardMessage(scope, entry)
                }
            },
            notifierFor: () => ({
                ...chat,
                notifier: {
                    ...chat.notifier,
                    post: async (target, message, postOptions) => {
                        if (target.address === 'spaces/BBB' && limited) {
                            limited = false
                            throw new ConnectorError('rate_limited', 'Chat asked to wait', {
                                retryable: true,
                                sentToProvider: 'no'
                            })
                        }

                        return chat.notifier.post(target, message, postOptions)
                    }
                }
            }),
            baseUrl: BASE,
            clock,
            ids,
            log: { warn: (_fields, message) => warnings.push(message) }
        })
        const first = job(release)
        const signal = new AbortController().signal

        // Retried for oncall's sake.
        await expect(notify(first, { signal })).rejects.toMatchObject({ options: { retryable: true } })
        // releases is still held by the first attempt: oncall gets its card, and the job waits.
        await expect(notify({ ...first, attempts: 2 }, { signal })).rejects.toBeInstanceOf(DeferJob)
        // Once that lease lapses, what it was sending is known: releases does not get it twice.
        now = new Date(now.getTime() + 90_000)
        await notify({ ...first, attempts: 2 }, { signal })

        expect(sent.map((item) => item.target?.address)).toEqual(['spaces/AAA', 'spaces/BBB'])
        expect(warnings).toContain(
            'a release card job stopped while sending this card and never recorded it; it is not sent again'
        )
    })

    it('sends what a lapsed job was sending elsewhere, or to a card since deleted', async () => {
        await publish()
        const release = await announce()
        const lapsedLease = async (send: string) => {
            const taken = await store.leaseCardMessage(
                { orgId: org },
                {
                    id: ids.next(),
                    projectId: project,
                    channelId: 'releases',
                    cardKey: `release:${release}`,
                    connectionId: CHAT,
                    updateMode: 'in_place',
                    releaseId: release,
                    holder: `dead-${send}`,
                    now,
                    until: new Date(now.getTime() + 90_000)
                }
            )
            await store.markCardSend(
                { orgId: org },
                taken?.id as string,
                `dead-${send}`,
                send,
                new Date(now.getTime() + 90_000)
            )
            now = new Date(now.getTime() + 90_000)
        }

        // It was sending to a space the channel has since left.
        await lapsedLease(`release.ready 1 ${CHAT} app spaces/OLD`)
        await run(release)
        expect(sent).toMatchObject([{ op: 'post', title: 'Release ready' }])

        // It was editing a card someone then deleted, which marks nothing: a new card is due.
        await setStatus(release, 'failed')
        await lapsedLease(`release.ready 1 ${CHAT} app spaces/AAA`)
        failUpdate = new ConnectorError('not_found', 'The message is gone', {
            retryable: false,
            sentToProvider: 'yes'
        })
        await run(release)
        expect(sent.map((item) => [item.op, item.title])).toEqual([
            ['post', 'Release ready'],
            ['post', 'Release failed']
        ])
    })

    it('tells a thread of a rebuild after a post that did not say where it went', async () => {
        await publish((document) => {
            document.channels[0].mode = 'webhook'
            document.channels[0].target = 'RELEASES_WEBHOOK'
        })
        const release = await announce()

        failNext = new ConnectorError('timeout', 'Chat did not answer', {
            retryable: true,
            sentToProvider: 'unknown'
        })
        await run(release)
        await run(release)
        expect(sent).toEqual([])

        await setStatus(release, 'building', { revision: 2 })
        await setStatus(release, 'ready')
        await run(release)
        expect(sent).toMatchObject([{ op: 'post', threadKey: `grant-releases-${release}` }])
    })

    it('does not retry an edit its connector says will not pass', async () => {
        await publish()
        const release = await announce()

        await run(release)
        await setStatus(release, 'failed')
        failUpdate = new ConnectorError('egress_blocked', 'Grant may not reach chat.googleapis.com', {
            retryable: false,
            sentToProvider: 'no'
        })
        await expect(run(release)).rejects.toMatchObject({ code: 'card_not_sent' })
    })

    const twoChannels: Parameters<typeof publish>[0] = (document) => {
        document.channels.push({ id: 'oncall', kind: 'google_chat', connection: CHAT, target: 'spaces/BBB' })
        document.routing = [{ id: 'all', when: 'true', channels: ['releases', 'oncall'] }]
    }
    const addresses = () => sent.map((item) => item.target?.address)

    it('tries a cut-short channel again, and does not post the unrecorded card twice', async () => {
        await publish(twoChannels)
        const release = await announce()
        const captured = capturedLog()
        const stopping = new AbortController()
        const stopped = new DOMException('The server is stopping.', 'AbortError')
        let first = true
        const notify = releaseCardHandler({
            store: storeOver({
                recordCardMessage: (scope, entry) =>
                    first && entry.target === 'spaces/AAA'
                        ? Promise.reject(driverError())
                        : store.recordCardMessage(scope, entry)
            }),
            notifierFor: (connection) => {
                const card = notifierOf(connection.id)
                const post = card.notifier.post

                card.notifier.post = async (target, message, options) => {
                    if (first && target.address === 'spaces/BBB') {
                        stopping.abort(stopped)
                        throw new ConnectorError('cancelled', 'The request was cancelled.', {
                            retryable: false,
                            sentToProvider: 'no'
                        })
                    }

                    return post(target, message, options)
                }
                return card
            },
            baseUrl: BASE,
            clock,
            ids,
            log: captured.log
        })
        const attempt = job(release)

        // Stopped, not failed for good, though one card went out and could not be recorded.
        await expect(notify(attempt, { signal: stopping.signal })).rejects.toBe(stopped)
        expect(captured.entries()).toMatchObject([{ channel: 'releases', code: 'card_not_recorded' }])
        expect(addresses()).toEqual(['spaces/AAA'])

        first = false
        const retry = { ...attempt, attempts: 2 }
        const { signal } = new AbortController()

        // The unrecorded card is still leased: the other goes out, and the job waits.
        await expect(notify(retry, { signal })).rejects.toBeInstanceOf(DeferJob)
        expect(addresses()).toEqual(['spaces/AAA', 'spaces/BBB'])
        // And once the lease has lapsed, what it was sending is known: it is not posted again.
        now = new Date(now.getTime() + 90_000)
        await notify(retry, { signal })
        expect(addresses()).toEqual(['spaces/AAA', 'spaces/BBB'])
        expect(captured.text()).toContain('never recorded it; it is not sent again')
    })

    it('does not post an unrecorded card twice when the job waits and keeps its attempt number', async () => {
        await publish(twoChannels)
        const release = await announce()
        // Another job holds the second channel's card.
        await store.leaseCardMessage(
            { orgId: org },
            {
                id: ids.next(),
                projectId: project,
                channelId: 'oncall',
                cardKey: `release:${release}`,
                connectionId: CHAT,
                updateMode: 'in_place',
                releaseId: release,
                holder: 'another-job:1',
                now,
                until: new Date(now.getTime() + 60_000)
            }
        )
        let lost = true
        const notify = handlerOver({
            recordCardMessage: (scope, entry) =>
                lost ? Promise.reject(driverError()) : store.recordCardMessage(scope, entry)
        })
        const waiting = job(release)
        const { signal } = new AbortController()

        await expect(notify(waiting, { signal })).rejects.toBeInstanceOf(DeferJob)
        lost = false
        // The same attempt again, as a deferred job is run: it may not take its earlier lease back.
        await expect(notify(waiting, { signal })).rejects.toBeInstanceOf(DeferJob)
        now = new Date(now.getTime() + 90_000)
        await notify(waiting, { signal })

        expect(addresses()).toEqual(['spaces/AAA', 'spaces/BBB'])
    })

    it('does not post again the card it posted for a deleted one and could not record', async () => {
        await publish()
        const release = await announce()
        await run(release)
        await setStatus(release, 'failed')
        let lost = true
        const notify = handlerOver({
            recordCardMessage: (scope, entry) =>
                lost ? Promise.reject(driverError()) : store.recordCardMessage(scope, entry)
        })
        const attempt = job(release)
        /** The old card is still the recorded one, so every try finds it deleted again. */
        const tryAs = (attempts: number) => {
            failUpdate = new ConnectorError('not_found', 'The message is gone', {
                retryable: false,
                sentToProvider: 'yes'
            })
            return notify({ ...attempt, attempts }, { signal: new AbortController().signal })
        }

        await expect(tryAs(1)).rejects.toMatchObject({ code: 'card_not_recorded' })
        expect(sent.map((item) => item.op)).toEqual(['post', 'post'])

        // The database is still down for the next try, and back for the one after.
        now = new Date(now.getTime() + 90_000)
        await expect(tryAs(2)).rejects.toMatchObject({ code: 'card_not_recorded' })
        lost = false
        now = new Date(now.getTime() + 90_000)
        await tryAs(3)

        expect(sent.map((item) => item.op)).toEqual(['post', 'post'])
        // Two runs wait through the record's retries.
    }, 20_000)

    const gone = () =>
        new ConnectorError('not_found', 'The message is gone', { retryable: false, sentToProvider: 'yes' })
    const lapse = () => {
        now = new Date(now.getTime() + 90_000)
    }
    const ops = () => sent.map((item) => item.op)
    /** A handler whose card records are lost while `lost` says so. */
    const forgetful = (lost: () => boolean) =>
        handlerOver({
            recordCardMessage: (scope, entry) =>
                lost() ? Promise.reject(driverError()) : store.recordCardMessage(scope, entry)
        })

    it.each(['first card', 'replacement'] as const)(
        'posts a rebuild after a %s went out unrecorded',
        async (kind) => {
            await publish()
            const release = await announce()

            if (kind === 'replacement') {
                await run(release)
                await setStatus(release, 'ready', { revision: 2 })
                failUpdate = gone()
            }

            let lost = true
            const notify = forgetful(() => lost)

            await expect(run(release, notify)).rejects.toMatchObject({ code: 'card_not_recorded' })
            const before = sent.length

            lost = false
            lapse()
            await setStatus(release, 'ready', { revision: 3 })

            if (kind === 'replacement') {
                failUpdate = gone()
            }

            await run(release, notify)
            expect(sent).toHaveLength(before + 1)
        },
        20_000
    )

    it.each(['first card', 'replacement'] as const)(
        'does not post a %s once another holder has the lease',
        async (kind) => {
            await publish()
            const release = await announce()

            if (kind === 'replacement') {
                await run(release)
                await setStatus(release, 'failed')
                failUpdate = gone()
            }

            const before = sent.length
            let reads = 0
            const notify = handlerOver({
                getRelease: async (scope, id) => {
                    // The read under the lease: the lease lapses there, and another job takes the card.
                    if (++reads === 2) {
                        lapse()
                        await store.leaseCardMessage(scope, {
                            id: ids.next(),
                            projectId: project,
                            channelId: 'releases',
                            cardKey: `release:${release}`,
                            connectionId: CHAT,
                            updateMode: 'in_place',
                            releaseId: release,
                            holder: 'another-job',
                            now,
                            until: new Date(now.getTime() + 90_000)
                        })
                    }

                    return store.getRelease(scope, id)
                }
            })

            await expect(run(release, notify)).rejects.toBeInstanceOf(DeferJob)
            expect(sent).toHaveLength(before)
        }
    )

    it('does not post a replacement again once it is known only as possibly sent', async () => {
        await publish()
        const release = await announce()
        await run(release)
        await setStatus(release, 'failed')
        failUpdate = gone()
        await expect(
            run(
                release,
                forgetful(() => true)
            )
        ).rejects.toMatchObject({ code: 'card_not_recorded' })
        lapse()
        failUpdate = gone()
        await run(release)

        // The release is written again without a new build: the row must not lead back to the deleted card.
        await setStatus(release, 'failed')
        failUpdate = gone()
        await run(release)

        expect(ops()).toEqual(['post', 'post'])
    }, 20_000)

    it('holds the card for a full term from the moment it posts', async () => {
        await publish()
        const release = await announce()
        let taken: unknown = 'not asked'
        let reads = 0
        const notify = releaseCardHandler({
            store: storeOver({
                // Most of the first term goes by before the card is posted.
                getRelease: async (scope, id) => {
                    if (++reads === 2) now = new Date(now.getTime() + 60_000)
                    return store.getRelease(scope, id)
                }
            }),
            notifierFor: (connection) => {
                const made = notifierOf(connection.id)
                const post = made.notifier.post

                made.notifier.post = async (...args) => {
                    now = new Date(now.getTime() + 60_000)
                    taken = await store.leaseCardMessage(
                        { orgId: org },
                        {
                            id: ids.next(),
                            projectId: project,
                            channelId: 'releases',
                            cardKey: `release:${release}`,
                            connectionId: CHAT,
                            updateMode: 'in_place',
                            releaseId: release,
                            holder: 'another-job',
                            now,
                            until: new Date(now.getTime() + 90_000)
                        }
                    )
                    return post(...args)
                }
                return made
            },
            baseUrl: BASE,
            clock,
            ids,
            log: { warn: () => {} }
        })

        await notify(job(release), { signal: new AbortController().signal })
        expect(taken).toBeUndefined()
        expect(sent).toHaveLength(1)
    })

    it('keeps what may be there through a run that dies right after taking the lease', async () => {
        await publish()
        const release = await announce()
        await run(release)
        await setStatus(release, 'failed')
        failUpdate = gone()
        await expect(
            run(
                release,
                forgetful(() => true)
            )
        ).rejects.toMatchObject({ code: 'card_not_recorded' })
        lapse()

        let leased = false
        const dead = () => Promise.reject(driverError())
        const dies = handlerOver({
            leaseCardMessage: async (scope, lease) => {
                if (leased) return dead()
                leased = true
                return store.leaseCardMessage(scope, lease)
            },
            getRelease: (scope, id) => (leased ? dead() : store.getRelease(scope, id)),
            releaseCardMessage: dead,
            recordCardMessage: dead
        })

        await expect(run(release, dies)).rejects.toThrow()
        lapse()
        failUpdate = gone()
        await run(release)

        expect(ops()).toEqual(['post', 'post'])
    }, 20_000)

    it.each(['first card', 'replacement'] as const)(
        'still sends a %s the platform refused when giving the card back failed once',
        async (kind) => {
            await publish()
            const release = await announce()
            const refused = new ConnectorError('invalid_request', 'Google Chat refused the card.', {
                retryable: false,
                sentToProvider: 'yes',
                providerStatus: 400
            })

            if (kind === 'replacement') {
                await run(release)
                await setStatus(release, 'failed')
                failUpdate = gone()
            }

            const before = sent.length
            let failures = 1
            const notify = handlerOver({
                releaseCardMessage: (...args) =>
                    failures-- > 0 ? Promise.reject(driverError()) : store.releaseCardMessage(...args)
            })

            failNext = refused
            await expect(run(release, notify)).rejects.toMatchObject({ code: 'card_not_sent' })
            lapse()

            if (kind === 'replacement') {
                failUpdate = gone()
            }

            await run(release, notify)
            expect(sent).toHaveLength(before + 1)
        }
    )

    it('gives a job that fails for good the failure that made it unrecorded as its cause', async () => {
        await publish((document) => {
            document.channels.push({
                id: 'oncall',
                kind: 'google_chat',
                connection: CHAT,
                target: 'spaces/BBB'
            })
            document.routing = [{ id: 'all', when: 'true', channels: ['oncall', 'releases'] }]
        })
        const notify = handlerOver({
            recordCardMessage: (scope, entry) =>
                entry.target === 'spaces/AAA'
                    ? Promise.reject(driverError())
                    : store.recordCardMessage(scope, entry)
        })

        failNext = new ConnectorError('invalid_request', 'Google Chat refused the card.', {
            retryable: false,
            sentToProvider: 'yes',
            providerStatus: 400
        })
        await expect(run(await announce(), notify)).rejects.toMatchObject({
            code: 'card_not_recorded',
            cause: { code: 'card_not_recorded' }
        })
    }, 20_000)

    it('stops as told when the job is stopped, so it is tried again rather than failed', async () => {
        await publish()
        const release = await announce()
        const stopping = new AbortController()
        const stopped = new DOMException('The server is stopping.', 'AbortError')

        failNext = new ConnectorError('cancelled', 'The request was cancelled.', {
            retryable: false,
            sentToProvider: 'no'
        })
        stopping.abort(stopped)
        await expect(handler()(job(release), { signal: stopping.signal })).rejects.toBe(stopped)
    })

    it('does not send beside an earlier attempt of the same job that still holds the card', async () => {
        await publish()
        const release = await announce()
        const first = job(release, 1)
        let release1 = () => {}
        const chat = notifierOf(CHAT)
        // The first attempt is stuck in its post (its claim lapsed meanwhile, so the job was claimed again).
        const stuck = handler(() => ({
            ...chat,
            notifier: {
                ...chat.notifier,
                post: async (target, message, postOptions) => {
                    await new Promise<void>((resolve) => {
                        release1 = resolve
                    })
                    return chat.notifier.post(target, message, postOptions)
                }
            }
        }))
        const running = stuck(first, { signal: new AbortController().signal })

        await expect.poll(async () => (await cards(release)).length).toBe(1)
        await expect(
            handler()({ ...first, attempts: 2 }, { signal: new AbortController().signal })
        ).rejects.toBeInstanceOf(DeferJob)
        expect(sent).toEqual([])

        release1()
        await running
        expect(sent).toHaveLength(1)
    })

    it('waits a little between tries to record a card', async () => {
        await publish()
        const release = await announce()
        const calls: number[] = []
        const slow = handlerOver({
            recordCardMessage: (...args) => {
                calls.push(performance.now())
                return calls.length < 3
                    ? Promise.reject(new Error('database is locked'))
                    : store.recordCardMessage(...args)
            }
        })

        await run(release, slow)
        expect(calls).toHaveLength(3)
        // 200 ms, then 400 ms: a timer never fires early.
        expect((calls[1] as number) - (calls[0] as number)).toBeGreaterThanOrEqual(190)
        expect((calls[2] as number) - (calls[1] as number)).toBeGreaterThanOrEqual(390)
    })

    it('says what was cut or left out of a card', async () => {
        await publish((document) => {
            document.cards = [
                {
                    event: 'release.ready',
                    blocks: [
                        { type: 'header', title: 'One' },
                        { type: 'header', title: 'Two' }
                    ]
                }
            ]
        })
        const release = await announce()

        await run(release)
        expect(warnings).toContain('a release card was rendered with a warning')
    })

    it('refuses a channel whose kind is not what its connection posts to', async () => {
        await publish((document) => {
            document.channels[0].kind = 'slack'
            document.channels[0].target = 'C0123ABCD'
        })
        const release = await announce()

        await expect(run(release)).rejects.toMatchObject({
            code: 'card_not_sent',
            message: expect.stringContaining(
                'releases is a slack channel, but its connection posts to google_chat'
            )
        })
        expect(sent).toEqual([])
    })

    it('tries an edit that may pass again, and gives up on one Chat refused', async () => {
        await publish()
        const release = await announce()

        await run(release)
        await setStatus(release, 'failed')
        failUpdate = new ConnectorError('unavailable', 'Chat answered 503', {
            retryable: true,
            sentToProvider: 'unknown',
            providerStatus: 503
        })
        await expect(run(release)).rejects.toMatchObject({ options: { retryable: true } })
        await run(release)
        expect(sent.map((item) => [item.op, item.title])).toEqual([
            ['post', 'Release ready'],
            ['update', 'Release failed']
        ])

        await setStatus(release, 'ready')
        failUpdate = new ConnectorError('invalid_request', 'Chat refused the card', {
            retryable: false,
            sentToProvider: 'yes',
            providerStatus: 400
        })
        await expect(run(release)).rejects.toMatchObject({ code: 'card_not_sent' })
    })

    it('does not send what a job that stopped mid-send may have sent, and sends the next event', async () => {
        await publish()
        const release = await announce()

        const taken = await store.leaseCardMessage(
            { orgId: org },
            {
                id: ids.next(),
                projectId: project,
                channelId: 'releases',
                cardKey: `release:${release}`,
                connectionId: CHAT,
                updateMode: 'in_place',
                releaseId: release,
                holder: 'dead-job:1',
                now,
                until: new Date(now.getTime() + 90_000)
            }
        )
        await store.markCardSend(
            { orgId: org },
            taken?.id as string,
            'dead-job:1',
            `release.ready 1 ${CHAT} app spaces/AAA`,
            new Date(now.getTime() + 90_000)
        )
        now = new Date(now.getTime() + 90_000)
        await run(release)
        expect(sent).toEqual([])
        expect(warnings).toContain(
            'a release card job stopped while sending this card and never recorded it; it is not sent again'
        )

        await setStatus(release, 'failed')
        await run(release)
        expect(sent).toMatchObject([{ op: 'post', title: 'Release failed' }])
    })

    it('records a post that failed in a way it cannot explain as possibly sent', async () => {
        await publish()
        const release = await announce()

        failNext = new TypeError('Cannot read properties of undefined')
        await run(release)
        expect(await cards(release)).toMatchObject([{ platformRef: null, lastEvent: 'release.ready' }])
        await run(release)
        expect(sent).toEqual([])
    })

    it('tells a thread of a rebuild of the same event', async () => {
        await publish((document) => {
            document.channels[0].mode = 'webhook'
            document.channels[0].target = 'RELEASES_WEBHOOK'
        })
        const release = await announce()

        await run(release)
        await setStatus(release, 'building', { revision: 2 })
        await setStatus(release, 'ready')
        await run(release)

        expect(sent.map((item) => [item.op, item.threadKey])).toEqual([
            ['post', `grant-releases-${release}`],
            ['post', `grant-releases-${release}`]
        ])
        expect(await cards(release)).toMatchObject([{ releaseRevision: 2 }])
    })

    it('finishes a job stopped only after every card went out', async () => {
        await publish()
        const release = await announce()
        const stopping = new AbortController()
        const chat = notifierOf(CHAT)
        const late = handler(() => ({
            ...chat,
            notifier: {
                ...chat.notifier,
                post: async (target, message, postOptions) => {
                    const ref = await chat.notifier.post(target, message, postOptions)

                    stopping.abort(new DOMException('The job ran out of time.', 'TimeoutError'))
                    return ref
                }
            }
        }))

        await late(job(release), { signal: stopping.signal })
        expect(sent).toHaveLength(1)
        expect(await cards(release)).toMatchObject([{ platformRef: { name: 'spaces/AAA/messages/1' } }])
    })

    it('does not warn of a duplicate when a record was written but its answer was lost', async () => {
        await publish()
        const release = await announce()
        let calls = 0
        const lost = handlerOver({
            recordCardMessage: async (...args) => {
                calls += 1

                if (calls === 1) {
                    await store.recordCardMessage(...args)
                    throw new Error('connection reset')
                }

                return store.recordCardMessage(...args)
            }
        })

        await run(release, lost)
        expect(warnings).not.toContain(
            'a release card was sent after its lease lapsed; another card job may send it again'
        )
        expect(warnings).toContain(
            'a release card was recorded on a try whose answer was lost, or after its lease lapsed'
        )
    })

    it('tells a post that may have arrived from one that certainly did not', () => {
        const error = (
            code:
                | 'unknown'
                | 'timeout'
                | 'invalid_request'
                | 'unavailable'
                | 'response_too_large'
                | 'rate_limited',
            sentToProvider: 'no' | 'yes' | 'unknown'
        ) => new ConnectorError(code, 'x', { retryable: false, sentToProvider })

        expect(mayHaveArrived(error('timeout', 'unknown'))).toBe(true)
        expect(mayHaveArrived(error('unknown', 'yes'))).toBe(true)
        // Chat answered, and the answer broke or was too large: the message is there.
        expect(mayHaveArrived(error('unavailable', 'yes'))).toBe(true)
        expect(mayHaveArrived(error('response_too_large', 'yes'))).toBe(true)
        expect(mayHaveArrived(error('invalid_request', 'yes'))).toBe(false)
        expect(mayHaveArrived(error('rate_limited', 'yes'))).toBe(false)
        // 413: Chat refused it as too large.
        expect(
            mayHaveArrived(
                new ConnectorError('response_too_large', 'x', {
                    retryable: false,
                    sentToProvider: 'yes',
                    providerStatus: 413
                })
            )
        ).toBe(false)
        // Signing in failed first: the message was never sent.
        expect(mayHaveArrived(error('timeout', 'no'))).toBe(false)
        // Anything else thrown is no proof it was not sent.
        expect(mayHaveArrived(new Error('x'))).toBe(true)
    })

    it('posts and updates a real Google Chat card, through the app and through an incoming webhook', async () => {
        const chatClock = createTestClock()
        const chat = await fakeGoogleChat({
            hookUrl: 'https://grant.example.com/hooks/c',
            spaces: ['spaces/AAA'],
            now: chatClock.now
        })
        const ctx = createTestContext({
            clock: chatClock,
            fakes: chat.servers,
            connection: { kind: 'google_chat', config: { signer: chat.addonSigner } },
            secrets: {
                SERVICE_ACCOUNT_KEY: chat.serviceAccount.json,
                WEBHOOK_OPS: chat.webhookUrl('spaces/OPS')
            }
        })
        const chatCards = handler(() => ({
            notifier: googleChat.create(ctx).notifier as Notifier,
            manifest: googleChat.manifest.notifier as NotifierManifest
        }))

        await publish((document) => {
            document.channels.push({
                id: 'ops',
                kind: 'google_chat',
                connection: CHAT,
                target: 'WEBHOOK_OPS',
                mode: 'webhook'
            })
            document.routing = [{ id: 'all', when: 'true', channels: ['releases', 'ops'] }]
        })
        const release = await announce()

        await chatCards(job(release), { signal: new AbortController().signal })
        await setStatus(release, 'failed')
        await chatCards(job(release), { signal: new AbortController().signal })

        // The app's card was edited in place; the webhook's got the failure as a reply in its thread.
        expect(chat.messages.map((message) => [message.name, message.updates])).toEqual([
            ['spaces/AAA/messages/m1', 1],
            ['spaces/OPS/messages/m2', 0],
            ['spaces/OPS/messages/m3', 0]
        ])
        expect(JSON.stringify(chat.messages[0]?.body)).toContain('Release failed')
        expect(JSON.stringify(chat.messages[2]?.body)).toContain('Release failed')
        expect(await cards(release)).toMatchObject([
            { channelId: 'ops', updateMode: 'thread', seq: 2 },
            { channelId: 'releases', updateMode: 'in_place', seq: 2 }
        ])
    })

    it('waits on the job queue for a held card without using up attempts', async () => {
        await publish()
        const release = await announce()
        const jobId = ids.next()

        await store.leaseCardMessage(
            { orgId: org },
            {
                id: ids.next(),
                projectId: project,
                channelId: 'releases',
                cardKey: `release:${release}`,
                connectionId: CHAT,
                updateMode: 'in_place',
                releaseId: release,
                holder: 'another-job',
                now,
                until: new Date(now.getTime() + 60_000)
            }
        )
        await store.enqueue({
            id: jobId,
            orgId: org,
            type: RELEASE_CARD_JOB,
            payload: { releaseId: release },
            runAt: now,
            maxAttempts: 1
        })
        const jobs = createJobRunner({
            store,
            handlers: { [RELEASE_CARD_JOB]: handler() },
            worker: 'w1',
            concurrency: 2,
            pollMs: 10,
            clock,
            log: { warn: () => {}, error: () => {} }
        })

        await jobs.poll()
        await jobs.idle()
        expect((await store.listJobs()).find((item) => item.id === jobId)).toMatchObject({
            status: 'pending',
            attempts: 0,
            runAt: new Date(now.getTime() + 5000)
        })

        // The holder finishes and gives the card back; the job's one attempt is still there.
        const held = await store.listCardMessages({ orgId: org }, project, `release:${release}`)

        await store.releaseCardMessage({ orgId: org }, held[0]?.id as string, 'another-job')
        now = new Date(now.getTime() + 5000)
        await jobs.poll()
        await jobs.idle()
        expect(sent).toHaveLength(1)
        expect((await store.listJobs()).find((item) => item.id === jobId)).toMatchObject({
            status: 'succeeded'
        })
    })

    it('runs from the job queue', async () => {
        await publish()
        const release = await announce()

        await store.enqueue({
            id: ids.next(),
            orgId: org,
            type: RELEASE_CARD_JOB,
            payload: { releaseId: release },
            runAt: now
        })
        const jobs = createJobRunner({
            store,
            handlers: { [RELEASE_CARD_JOB]: handler() },
            worker: 'w1',
            concurrency: 2,
            pollMs: 10,
            clock,
            log: { warn: () => {}, error: () => {} }
        })

        await jobs.poll()
        await jobs.idle()

        expect(sent).toHaveLength(1)
        expect((await store.listJobs()).filter((item) => item.type === RELEASE_CARD_JOB)).toMatchObject([
            { status: 'succeeded' }
        ])
    })
})
