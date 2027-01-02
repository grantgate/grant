// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CardDocument } from '@grantgate/card-model'
import {
    diffConfig,
    documentHash,
    type ProjectConfig,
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
    type DeploymentRun,
    type NewRelease,
    newCardJobKey,
    parseVersion,
    RELEASE_CARD_JOB,
    type ReleaseRecord,
    type ReleaseVersion,
    uuidv7Generator,
    versionSortKey
} from '@grantgate/core'
import { type CardLease, type CardRecord, type JobRow, openSqlite, type ProjectRow } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { channelPace } from './card-delivery.ts'
import { cardJudgement } from './card-judgement.ts'
import { watchedPace } from './channel-pace.fixtures.ts'
import { createJobRunner, DeferJob } from './jobs.ts'
import { capturedLog, DRIVER, driverError, SECRET } from './leak.fixtures.ts'
import {
    type CardNotifier,
    feasibleMode,
    mayHaveArrived,
    type ReleaseCardOptions,
    releaseCardHandler
} from './release-cards.ts'
import { expectAdviceTaken } from './target-advice.fixtures.ts'
import { budget, COSTLY } from './work-budget.fixtures.ts'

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

vi.mock('@grantgate/core', async (original) =>
    (await import('./work-budget.fixtures.ts')).budgetedCore(original)
)

describe('release cards', () => {
    let dir: string
    let store: ReturnType<typeof openSqlite>
    let project: string
    let sent: Sent[]
    let failNext: Error | undefined
    let failUpdate: Error | undefined
    let manifest: NotifierManifest
    /** What the card jobs of this test waited for, in place of the time itself. */
    let waits: number[]
    const warnings: string[] = []
    const logged: object[] = []

    beforeEach(async () => {
        now = new Date('2026-12-11T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-cards-'))
        store = openSqlite(join(dir, 'grant.db'))
        sent = []
        waits = []
        warnings.length = 0
        logged.length = 0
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

    const noWait = () => {
        const own = waits

        return async (ms: number) => {
            own.push(ms)
        }
    }

    const handler = (
        notifierFor: (connection: { id: string }) => CardNotifier | undefined = (connection) =>
            notifierOf(connection.id),
        more: Partial<ReleaseCardOptions> = {}
    ) =>
        releaseCardHandler({
            store,
            notifierFor: (connection) => notifierFor(connection),
            baseUrl: BASE,
            clock,
            wait: noWait(),
            ids,
            log: {
                warn: (fields, message) => {
                    warnings.push(message)
                    logged.push({ message, ...fields })
                },
                info: (_fields, message) => warnings.push(message)
            },
            ...more
        })

    const storeOver = (overrides: Partial<ReleaseCardOptions['store']>): ReleaseCardOptions['store'] => {
        const own = store

        return {
            ...own,
            getRelease: (...args) => own.getRelease(...args),
            getProject: (...args) => own.getProject(...args),
            getPublished: (...args) => own.getPublished(...args),
            getConnection: (...args) => own.getConnection(...args),
            leaseCardMessage: (...args) => own.leaseCardMessage(...args),
            releaseCardMessage: (...args) => own.releaseCardMessage(...args),
            markCardSend: (...args) => own.markCardSend(...args),
            recordCardMessage: (...args) => own.recordCardMessage(...args),
            enqueue: (...args) => own.enqueue(...args),
            hasOpenJob: (...args) => own.hasOpenJob(...args),
            amendJob: (...args) => own.amendJob(...args),
            ...overrides
        }
    }

    /** A handler over the store with some of its calls replaced. */
    const handlerOver = (
        overrides: Partial<ReleaseCardOptions['store']>,
        more: Partial<ReleaseCardOptions> = {}
    ) =>
        releaseCardHandler({
            store: storeOver(overrides),
            notifierFor: (connection) => notifierOf(connection.id),
            baseUrl: BASE,
            clock,
            wait: noWait(),
            ids,
            log: {
                warn: (_fields, message) => warnings.push(message),
                info: (_fields, message) => warnings.push(message)
            },
            ...more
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
                    wait: noWait(),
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

    it('posts no second card after a 408, which may answer a message that was passed on', async () => {
        await publish()
        const release = await announce()
        const late = new ConnectorError('invalid_request', 'Google Chat post failed.', {
            retryable: false,
            sentToProvider: 'yes',
            providerStatus: 408
        })

        const { entries } = await runLogged(release, {}, failing('post', late))
        await run(release)

        expect(entries).toMatchObject([{ channel: 'releases', code: 'invalid_request' }])
        expect(sent).toEqual([])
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

    it.each(['app', 'webhook', undefined] as const)(
        'sends nothing to a %s channel with an address as its target, and quotes it nowhere',
        async (mode) => {
            await publish((document) => {
                const address = 'https://chat.googleapis.com/v1/spaces/AAA/messages?key=k-31&token=t-31'
                Object.assign(document.channels[0], { ...(mode && { mode }), target: address })
            })
            const asked: string[] = []

            const { row, entries } = await runLogged(await announce(), {}, (connection) => {
                asked.push(connection)
                return notifierOf(connection)
            })

            expect(row.lastError).toMatchObject({ retryable: false })
            expect(row.lastError?.message).toContain(
                'releases: Channel releases has a URL written as its target, so nothing is sent to it.'
            )
            expectAdviceTaken(row.lastError?.message, mode)
            expect(asked).toEqual([])
            expect(JSON.stringify([row, entries])).not.toMatch(/k-31|t-31/)
        }
    )

    it.each([
        ['app', 'AbC-t-31', 'is not a Google Chat space name'],
        ['webhook', 'AbC-t-31', 'is not the name of a secret']
    ])('sends nothing to a %s channel with a target of the wrong shape', async (mode, target, says) => {
        await publish((document) => {
            Object.assign(document.channels[0], { mode, target })
        })
        const asked: string[] = []

        const { row, entries } = await runLogged(await announce(), {}, (connection) => {
            asked.push(connection)
            return notifierOf(connection)
        })

        expect(row.lastError).toMatchObject({ retryable: false })
        expect(row.lastError?.message).toContain(says)
        expect(asked).toEqual([])
        expect(JSON.stringify([row, entries])).not.toContain('t-31')
    })

    it.each([
        ['slack', undefined, 'where the channel posts, without a URL.'],
        ['slack', 'webhook', 'the name of the secret that holds the webhook URL.'],
        ['webhook', undefined, 'the name of the secret that holds the webhook URL.']
    ])('tells a %s channel (mode %s) with a URL of no space', async (kind, mode, instead) => {
        await publish((document) => {
            Object.assign(document.channels[0], {
                kind,
                ...(mode && { mode }),
                target: 'https://hooks.example.test/T0/k-31'
            })
        })

        const { row } = await runLogged(await announce())

        expect(row.lastError?.message).toContain(`Replace it with ${instead}`)
        expect(row.lastError?.message).not.toContain('space')
    })

    it('still sends a published project’s cards where another channel holds a URL', async () => {
        await publish((document) => {
            document.channels.push({
                id: 'leaked',
                kind: 'google_chat',
                connection: CHAT,
                target: 'https://chat.googleapis.com/v1/spaces/AAA/messages?key=k-31&token=t-31'
            })
            document.routing = [{ id: 'all', when: 'true', channels: ['leaked', 'releases'] }]
        })

        const { row } = await runLogged(await announce())

        expect(sent.map((item) => item.target?.address)).toEqual(['spaces/AAA'])
        expect(row.lastError?.message).toContain('Channel leaked has a URL written as its target')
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
        // Five tries, each wait twice the one before.
        expect(waits).toEqual([200, 400, 800, 1600])
    })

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
            wait: noWait(),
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

    it('posts a card without a build link that holds a credential, and says so', async () => {
        await publish()
        const secret = `ghp_${'a'.repeat(36)}`
        const buildUrl = `https://ci.acme.test/runs/1?token=${secret}`

        const { entries } = await runLogged(await announce('ready', 'v1.4.2', { buildUrl }))

        expect(sent).toHaveLength(1)
        expect(entries).toMatchObject([{ channel: 'releases', code: 'CARD-208' }])
        expect(JSON.stringify([entries, sent])).not.toContain(secret)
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

    /** Who may use the connection the channel posts through, as an owner or admin of the organization sets it. */
    const limit = async (projectIds: string[] | null, protectedOnly = false) => {
        const row = await store.getConnection({ orgId: org }, CHAT)

        expect(
            await store.updateConnection(
                { orgId: org },
                {
                    id: CHAT,
                    expectedRowVersion: row?.rowVersion as number,
                    projectIds,
                    protectedOnly,
                    by: 'u-1',
                    now
                }
            )
        ).toMatchObject({ status: 'updated' })
    }
    const refused = {
        code: 'card_not_sent',
        message: expect.stringContaining('The project may not use the connection of channel releases')
    }

    it('posts no card through a connection the project may not use, and says so', async () => {
        await publish()
        await limit([ids.next()])
        const release = await announce()

        await expect(run(release)).rejects.toMatchObject(refused)
        expect(sent).toEqual([])
        expect(await cards(release)).toEqual([])
    })

    it('edits no card once the project may no longer use its connection', async () => {
        await publish()
        const release = await announce()
        await run(release)
        await limit([])
        await setStatus(release, 'failed')

        await expect(run(release)).rejects.toMatchObject(refused)
        expect(sent.map(({ op }) => op)).toEqual(['post'])
        expect(await cards(release)).toMatchObject([{ lastEvent: 'release.ready', seq: 1 }])
    })

    // A channel is of no environment: a limit to protected ones says nothing of it.
    it('posts through a connection that lists the project, also one for protected environments only', async () => {
        await publish()
        await limit([project], true)

        await run(await announce())

        expect(sent.map(({ op }) => op)).toEqual(['post'])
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

    /** A run of the release that succeeded in production. */
    const reached = (releaseId: string): DeploymentRun => ({
        releaseId,
        environmentId: 'production',
        actionId: 'deploy',
        releaseRevision: 1,
        number: 1,
        status: 'succeeded',
        finishedAt: now
    })

    it('routes and draws by where the release has been deployed', async () => {
        await publish((document) => {
            // What deployed there: a success of an action the configuration has not says nothing.
            document.actions = [
                {
                    id: 'deploy',
                    label: 'Deploy',
                    availability: { releaseTypes: ['web'], environments: ['production'] },
                    executor: { kind: 'manual.checklist', config: { items: [{ id: 'done', text: 'Done' }] } }
                }
            ]
            document.channels.push({
                id: 'live',
                kind: 'google_chat',
                connection: CHAT,
                target: 'spaces/BBB'
            })
            const production = 'release.deployments.production.status'
            document.routing = [
                { id: 'there', when: `event.${production} == 'succeeded'`, channels: ['live'] }
            ]
            const title = `In production: {{ ${production} }}`
            document.cards = [{ event: 'release.ready', blocks: [{ type: 'header', title }] }]
        })
        const release = await announce()

        await run(release, handlerOver({ listDeploymentRuns: async () => [reached(release)] }))

        expect(sent.map((item) => `${item.target?.address} ${item.title}`)).toEqual([
            'spaces/BBB In production: succeeded'
        ])
    })

    it('judges a card again where the runs of its release have changed, not before', async () => {
        await publish()
        const release = (await store.getRelease({ orgId: org }, await announce())) as ReleaseRecord
        const config = (await store.getPublished(project))?.document as ProjectConfig
        const row = (await store.getProject(project)) as ProjectRow
        const judge = cardJudgement()
        const judged = (deploymentRuns: DeploymentRun[]) =>
            judge({ release, config, project: row, now, revision: 1, left: undefined, deploymentRuns })
        const first = judged([])

        expect(judged([])).toBe(first)
        expect(judged([reached(release.id)])).not.toBe(first)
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

    it('asks for the notifier of a webhook channel with the project and the name of its address', async () => {
        const asked: unknown[] = []
        await publish((document) => {
            document.channels.push({
                id: 'ops',
                kind: 'google_chat',
                connection: CHAT,
                target: 'OPS_HOOK',
                mode: 'webhook'
            })
            document.routing = [{ id: 'all', when: 'true', channels: ['releases', 'ops'] }]
        })
        const release = await announce()
        const recording = releaseCardHandler({
            store,
            notifierFor: (connection, _signal, webhook) => {
                asked.push(webhook)
                return notifierOf(connection.id)
            },
            baseUrl: BASE,
            clock,
            ids,
            log: { warn: () => {} }
        })

        await recording(job(release), { signal: new AbortController().signal })

        expect(asked).toHaveLength(2)
        expect(asked).toEqual(expect.arrayContaining([undefined, { projectId: project, name: 'OPS_HOOK' }]))
    })

    it.each(['post', 'update'] as const)(
        'keeps of a failed %s only what its notifier says may be kept',
        async (call) => {
            const quoted = new ConnectorError('invalid_request', 'Refused: https://hooks.example.com/T0KEN', {
                retryable: false,
                sentToProvider: 'yes',
                providerStatus: 400
            })
            const kept = new ConnectorError('invalid_request', 'Withheld.', {
                retryable: false,
                sentToProvider: 'yes',
                providerStatus: 400
            })
            await publish()
            const release = await announce()

            // A card is edited once it is out.
            if (call === 'update') {
                await run(release)
                await setStatus(release, 'failed')
            }

            const { entries, row } = await runLogged(release, {}, (connection) => ({
                ...failing(call, quoted)(connection),
                withheld: (error) => (error === quoted ? kept : error)
            }))

            expect(row.lastError?.message).toContain('releases: Withheld.')
            expect(JSON.stringify([entries, row])).not.toContain('T0KEN')
        }
    )

    it('asks the pace of a chat for the channel of its own project, as a webhook card is sent', async () => {
        const { pace, asked } = watchedPace()
        const notify = handler(undefined, { pace })
        const of = (call: string) => asked.filter(([name]) => name === call).map(([, id]) => id)

        await publish((document) => {
            document.channels[0] = { ...document.channels[0], mode: 'webhook', target: 'ROOM_HOOK' }
        })
        const first = await announce()
        failNext = asksToWait(30_000)
        await run(first, notify)
        const [own] = await movedOut()

        // Held now: another card of this project waits too, and the chat is not asked.
        await run(await announce('ready', 'v1.4.3'), notify)
        expect(sent).toEqual([])

        now = new Date(now.getTime() + 30_000)
        await notify(own as JobRow, signal())
        expect(sent).toMatchObject([{ op: 'post' }])

        expect(of('limited')).toEqual([project])
        expect(of('sent')).toEqual([project])
        expect(new Set(of('left'))).toEqual(new Set([project]))
    })

    it('holds a webhook channel for its own project only, and an app channel for every project', () => {
        const pace = channelPace()
        const channel = (mode: 'app' | 'webhook') =>
            ({ id: 'ops', kind: 'google_chat', connection: CHAT, target: 'OPS', mode, locale: 'en' }) as const
        const at = now.getTime()

        pace.limited('p-1', channel('webhook'), at, 10_000)
        expect(pace.left('p-1', channel('webhook'), at)).toBe(10_000)
        expect(pace.left('p-2', channel('webhook'), at)).toBe(0)
        pace.limited('p-1', channel('app'), at, 10_000)
        expect(pace.left('p-2', channel('app'), at)).toBe(10_000)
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

        failNext = new ConnectorError('unavailable', 'Chat could not be reached', {
            retryable: true,
            sentToProvider: 'no'
        })
        await expect(run(release)).rejects.toMatchObject({
            code: 'unavailable',
            options: { retryable: true, sentToProvider: 'no' }
        })
        expect(await cards(release)).toMatchObject([{ platformRef: null, seq: 0 }])

        await run(release)
        expect(sent).toMatchObject([{ op: 'post', title: 'Release ready' }])
    })

    /** A 429: with the wait the chat named, or none, as Google Chat answers. */
    const asksToWait = (retryAfterMs?: number) =>
        new ConnectorError('rate_limited', 'Chat asked to wait', {
            retryable: true,
            sentToProvider: 'no',
            ...(retryAfterMs !== undefined && { retryAfterMs })
        })

    const signal = () => ({ signal: new AbortController().signal })

    /** The jobs that channels which asked to wait were moved to. */
    const movedOut = async () =>
        (await store.listJobs()).filter((item) => 'limitedSince' in (item.payload as object))

    /** Notifiers whose next post fails with the connection's error. */
    const failingOnce = (errors: Map<string, Error>) => (connection: { id: string }) => {
        const card = notifierOf(connection.id)
        const post = card.notifier.post

        card.notifier.post = async (...args) => {
            const error = errors.get(connection.id)
            if (!error) return post(...args)
            errors.delete(connection.id)
            throw error
        }

        return card
    }

    const twoConnections = (document: Record<string, any>) => {
        document.channels.push({
            id: 'oncall',
            kind: 'google_chat',
            connection: OTHER_CHAT,
            target: 'spaces/BBB'
        })
        document.routing = [{ id: 'all', when: 'true', channels: ['releases', 'oncall'] }]
    }

    it('gives a channel that asks to wait a job of its own, which waits and uses up no attempt', async () => {
        await publish()
        const release = await announce()
        const notify = handler()
        const asked = now
        const until = new Date(asked.getTime() + 30_000)

        failNext = asksToWait(30_000)
        await run(release, notify)
        const [own] = await movedOut()

        expect(own).toMatchObject({
            payload: { releaseId: release, channels: ['releases'], limitedSince: asked.getTime() },
            runAt: until,
            attempts: 0
        })
        expect(await cards(release)).toMatchObject([{ platformRef: null, seq: 0, lapsedSend: null }])

        // Run before its time, it waits without asking the chat.
        now = new Date(asked.getTime() + 10_000)
        await expect(notify(own as JobRow, signal())).rejects.toMatchObject({ name: 'DeferJob', until })
        expect(sent).toEqual([])

        now = until
        await notify(own as JobRow, signal())
        expect(sent).toMatchObject([{ op: 'post', title: 'Release ready' }])
    })

    it('counts the hour from the first limit, however long the card’s job had waited to run', async () => {
        await publish()
        const release = await announce()
        const item = job(release)
        now = new Date(now.getTime() + 2 * 60 * 60_000)
        failNext = asksToWait(30_000)

        await handler()(item, signal())

        expect(await movedOut()).toMatchObject([{ payload: { limitedSince: now.getTime() } }])
    })

    it('gives up on a card whose chat still asks to wait an hour after it first did', async () => {
        await publish()
        const release = await announce()
        const limitedSince = now.getTime()
        const item = {
            ...job(release),
            payload: { releaseId: release, channels: ['releases'], limitedSince }
        }
        now = new Date(now.getTime() + 59 * 60_000)
        failNext = asksToWait(2 * 60_000)

        await expect(handler()(item, signal())).rejects.toMatchObject({
            code: 'card_not_sent',
            message: expect.stringContaining('over an hour after it first did')
        })
        expect(sent).toEqual([])
    })

    it('ends a card at once where the chat asks to wait for over an hour', async () => {
        await publish()
        const release = await announce()
        failNext = asksToWait(2 * 60 * 60_000)

        await expect(run(release)).rejects.toMatchObject({
            code: 'card_not_sent',
            message: expect.stringContaining('over an hour after it first did')
        })
        expect(await movedOut()).toEqual([])
    })

    it('waits longer for each limit in a row that names no time, and starts again after a send', async () => {
        await publish()
        const release = await announce()
        const notify = handler()

        failNext = asksToWait()
        await run(release, notify)
        const [own] = (await movedOut()) as [JobRow]
        const waited = [own.runAt.getTime() - now.getTime()]

        // Refused again each time it comes due.
        for (let times = 0; times < 7; times++) {
            now = new Date(now.getTime() + (waited.at(-1) as number))
            failNext = asksToWait()
            const until = await notify(own, signal()).catch((error: DeferJob) => error.until)
            waited.push((until as Date).getTime() - now.getTime())
        }
        expect(waited.map((ms) => ms / 1000)).toEqual([5, 10, 20, 40, 80, 160, 300, 300])

        now = new Date(now.getTime() + 300_000)
        await notify(own, signal())
        expect(sent).toHaveLength(1)

        await setStatus(release, 'failed')
        failUpdate = asksToWait()
        await run(release, notify)
        const next = (await movedOut()).find(({ id }) => id !== own.id)
        expect(next?.runAt).toEqual(new Date(now.getTime() + 5000))
    })

    it('keeps a limited channel’s wait and attempts out of the retry of another', async () => {
        await publish(twoConnections)
        const release = await announce()
        const errors = new Map<string, Error>([
            [CHAT, asksToWait(30 * 60_000)],
            [
                OTHER_CHAT,
                new ConnectorError('unavailable', 'Chat is down', { retryable: true, sentToProvider: 'no' })
            ]
        ])
        const notify = handler(failingOnce(errors))
        const item = job(release)

        const failed = await notify(item, signal()).catch((error: ConnectorError) => error)

        expect(failed).toMatchObject({ code: 'unavailable', options: { retryable: true } })
        expect((failed as ConnectorError).options).not.toHaveProperty('retryAfterMs')
        expect(await movedOut()).toMatchObject([
            { payload: { channels: ['releases'] }, runAt: new Date(now.getTime() + 30 * 60_000) }
        ])

        // The job's next attempt posts the other channel, and queues no second job for the limited one.
        await notify({ ...item, attempts: 2 }, signal())
        expect(sent.map(({ connection }) => connection)).toEqual([OTHER_CHAT])
        expect(await movedOut()).toHaveLength(1)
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

    it('gives a channel that asked to wait a job of its own, where another never gets the card', async () => {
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
        failNext = asksToWait(30_000)
        const failing = handler((connection) =>
            connection.id === OTHER_CHAT ? undefined : notifierOf(connection.id)
        )

        await expect(run(release, failing)).rejects.toMatchObject({ code: 'card_not_sent' })
        expect(await movedOut()).toMatchObject([
            {
                payload: { releaseId: release, channels: ['releases'], limitedSince: now.getTime() },
                runAt: new Date(now.getTime() + 30_000)
            }
        ])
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
            wait: noWait(),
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
        expect(waits).toEqual([200])
        expect(sent).toHaveLength(1)
        expect(await cards(release)).toMatchObject([
            { platformRef: { name: 'spaces/AAA/messages/1' }, seq: 1 }
        ])

        // Never recorded: the job fails for good instead of posting the card again.
        const second = await announce('ready', 'v1.4.3')
        let tries = 0
        const broken = handlerOver({
            recordCardMessage: () => {
                tries += 1
                return Promise.reject(new Error('database is locked'))
            }
        })
        waits.length = 0

        await expect(run(second, broken)).rejects.toMatchObject({
            code: 'card_not_recorded',
            message: expect.stringContaining('could not be recorded')
        })
        expect(sent).toHaveLength(2)
        expect(tries).toBe(5)
        expect(waits).toEqual([200, 400, 800, 1600])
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
            store: storeOver({
                recordCardMessage: (scope, entry) => {
                    if (entry.target === 'spaces/AAA' && refusedRecords > 0) {
                        refusedRecords -= 1
                        return Promise.reject(new Error('database is locked'))
                    }

                    return store.recordCardMessage(scope, entry)
                }
            }),
            notifierFor: () => ({
                ...chat,
                notifier: {
                    ...chat.notifier,
                    post: async (target, message, postOptions) => {
                        if (target.address === 'spaces/BBB' && limited) {
                            limited = false
                            throw new ConnectorError('unavailable', 'Chat could not be reached', {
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
            wait: noWait(),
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
            wait: noWait(),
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
    })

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
        }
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
    })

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
            wait: noWait(),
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
    })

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
    })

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
        const slow = handlerOver(
            {
                recordCardMessage: (...args) => {
                    calls.push(performance.now())
                    return calls.length < 3
                        ? Promise.reject(new Error('database is locked'))
                        : store.recordCardMessage(...args)
                }
            },
            // The timer the job uses when it is given no wait.
            { wait: undefined }
        )

        await run(release, slow)
        expect(calls).toHaveLength(3)
        // 200 ms, then 400 ms: a timer never fires early.
        expect((calls[1] as number) - (calls[0] as number)).toBeGreaterThanOrEqual(190)
        expect((calls[2] as number) - (calls[1] as number)).toBeGreaterThanOrEqual(390)
    })

    it('leaves no hash of what another job sent on a card that it sends to', async () => {
        await publish()
        const release = await announce()
        await run(release)
        // As the run card job records the card it shares with the release.
        const [card] = await cards(release)
        const other = { ...card, holder: 'run job', now, until: new Date(now.getTime() + 60_000) }
        await store.leaseCardMessage({ orgId: org }, other as unknown as CardLease)
        const record = { ...other, runId: ids.next(), renderHash: '1:of-the-run' }
        await store.recordCardMessage({ orgId: org }, record as unknown as CardRecord)

        // An edit that may have reached Chat, and is not recorded.
        await setStatus(release, 'failed')
        failUpdate = new ConnectorError('timeout', 'No answer.', {
            retryable: true,
            sentToProvider: 'unknown'
        })
        await expect(run(release)).rejects.toThrow()
        expect(await cards(release)).toMatchObject([{ renderHash: null }])

        await run(release)
        expect(ops()).toEqual(['post', 'update'])
        expect(await cards(release)).toMatchObject([{ renderHash: null, runId: null }])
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
        // What Chat refuses with, and what may answer after the message was passed on.
        const answered = (status: number, code: 'invalid_request' | 'conflict' = 'invalid_request') =>
            new ConnectorError(code, 'x', { retryable: false, sentToProvider: 'yes', providerStatus: status })
        for (const status of [400, 401, 403, 404, 429]) {
            expect(mayHaveArrived(answered(status))).toBe(false)
        }
        expect([408, 409, 425].map((status) => mayHaveArrived(answered(status)))).toEqual([true, true, true])
        expect(mayHaveArrived(answered(409, 'conflict'))).toBe(true)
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

    /** One action a ready release can be run with. */
    const withAction = (document: Record<string, any>) => {
        document.actions = [
            {
                id: 'deploy',
                label: 'Deploy',
                availability: { releaseTypes: ['web'], environments: ['production'] },
                executor: { connection: CHAT, kind: 'http.request', config: { path: '/go' } }
            }
        ]
    }

    describe('a job that asks for a new card', () => {
        const later = (ms = 1000) => {
            now = new Date(now.getTime() + ms)
        }
        const work = (item: JobRow, notify = handler()) =>
            notify(item, { signal: new AbortController().signal })
        const asking = (releaseId: string): JobRow => ({
            ...job(releaseId),
            payload: { releaseId, newCard: true }
        })
        /** A job that asks, run again: it is not on the queue here, and writes nothing on itself. */
        const retryOf = (item: JobRow): JobRow => ({ ...item, attempts: item.attempts + 1 })
        /** A refusal that uses up an attempt: the message never reached the chat. */
        const turnedAway = () =>
            new ConnectorError('unavailable', 'Try later.', { retryable: true, sentToProvider: 'no' })
        const queued = async () => (await store.listJobs()).filter((item) => item.type === RELEASE_CARD_JOB)
        /** Takes the card jobs that wait, as a worker does, but for those known. */
        const take = async (but = new Set<string>()) =>
            (await store.claimJobs('w1', 100, now, [RELEASE_CARD_JOB])).filter(({ id }) => !but.has(id))
        const channelOf = (item: JobRow) => (item.payload as { channels: string[] }).channels[0]
        /** Runs the asking job and the one it queues: the job then taken for each channel. */
        const fanOut = async (asked: JobRow) => {
            const before = new Set((await queued()).map(({ id }) => id))
            await work(asked)
            const [set] = await take(before)
            await work(set as JobRow)
            const children = await take(before.add((set as JobRow).id))

            return Object.fromEntries(children.map((item) => [channelOf(item), item])) as Record<
                'releases' | 'oncall',
                JobRow
            >
        }
        /** The job taken again, with what it noted: its attempt failed, or its process stopped. */
        const again = async (item: JobRow) => {
            const failure = { code: 'unavailable', message: 'Try later.', retryable: true }
            const claim = { id: item.id, worker: 'w1', attempts: item.attempts }
            await store.failJob(claim, failure, now, now)

            return (await take()).find(({ id }) => id === item.id) as JobRow
        }
        /** Posts, and cannot record it; then long enough that its lease has lapsed. */
        const forget = async (item: JobRow) => {
            const forgetful = handlerOver({ recordCardMessage: () => Promise.reject(driverError()) })
            await expect(work(item, forgetful)).rejects.toMatchObject({ code: 'card_not_recorded' })
            later(10 * 60_000)
        }
        const unrecorded = { code: 'card_not_recorded' }
        /** The runner's part, for what a test ran by hand: no job that was taken stays open. */
        const done = async () => {
            for (const { id, status, attempts } of await queued()) {
                if (status === 'running') await store.completeJob({ id, worker: 'w1', attempts }, now)
            }
        }
        /** A job that asks for none, once the jobs before it are closed. */
        const plain = async (releaseId: string, notify = handler()) => {
            await done()
            await run(releaseId, notify)
        }
        /** Two jobs for the release's card in one channel. */
        const twice = async (release: string) => ({
            first: (await fanOut(asking(release))).releases,
            second: (await fanOut(asking(release))).releases
        })
        /** The store's `amendJob`, failing in `how` way for the one note that writes `field`. */
        const unnoted = (field: string, how: () => Promise<boolean>) =>
            handlerOver({
                amendJob: (id, attempts, payload, at) =>
                    (payload as Record<string, unknown>)[field] === undefined
                        ? store.amendJob(id, attempts, payload, at)
                        : how()
            })
        const falsely = () => Promise.resolve(false)
        const broken = () => Promise.reject(driverError())

        it('gives a new card its buttons where runs are turned on, on a retry and after a wait too', async () => {
            await publish(withAction)
            const release = await announce()
            /** Each card as it is sent: what was done, and the build its one button is of. */
            const cards: Array<[string, number | undefined]> = []
            const offering = handler(
                (connection) => {
                    const card = notifierOf(connection.id)
                    const { post, update } = card.notifier
                    const sending = (op: string, body: unknown) => {
                        const actions = (body as CardDocument).blocks.flatMap((block) =>
                            block.type === 'actions' ? block.buttons : []
                        )

                        cards.push([op, actions[0]?.payload?.releaseRevision])
                    }

                    card.notifier.post = (target, message, options) => {
                        sending('post', message.body)
                        return post(target, message, options)
                    }
                    card.notifier.update = async (ref, message) => {
                        sending('update', message.body)
                        await update?.(ref, message)
                    }
                    return card
                },
                { runActions: true }
            )
            const { releases: child } = await fanOut(asking(release))

            failNext = turnedAway()
            await expect(work(child, offering)).rejects.toThrow('could not be sent')
            // A job that asks for none posts nothing meanwhile.
            await expect(run(release, offering)).rejects.toBeInstanceOf(DeferJob)
            await work(await again(child), offering)
            await done()
            await setStatus(release, 'ready', { revision: 2 })
            await run(release, offering)

            expect(cards).toEqual([
                ['post', 1],
                ['post', 1],
                ['update', 2]
            ])
            expect(sent.map(({ op }) => op)).toEqual(['post', 'update'])
        })

        it('lets a job that asks for none wait while a new card is on its way, so a build gets one', async () => {
            await publish()
            const release = await announce()
            const other = await announce('ready', 'v1.5.0')
            // As the announcement queued it.
            const asked = asking(release)
            await store.enqueue({
                id: asked.id,
                orgId: org,
                type: RELEASE_CARD_JOB,
                payload: asked.payload,
                runAt: now,
                dedupeKey: newCardJobKey(release, asked.id)
            })
            const waits = () => expect(run(release)).rejects.toBeInstanceOf(DeferJob)

            // Queued, then each step of it.
            await waits()
            for (let step = 0; step < 2; step += 1) {
                const [item] = await take()
                await work(item as JobRow)
                await done()
                await waits()
            }
            const [child] = await take()
            await waits()
            expect(sent).toEqual([])
            // Another release's card is not held up.
            await run(other)
            await work(child as JobRow)
            await done()

            await run(release)

            expect(sent.map((item) => item.op)).toEqual(['post', 'post'])
        })

        it('posts on a retry when the note before a post landed and its answer was lost', async () => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))
            const lost = handlerOver({
                amendJob: async (id, attempts, payload, at) => {
                    const noted = await store.amendJob(id, attempts, payload, at)
                    if ((payload as { refused?: number }).refused === undefined) throw driverError()
                    return noted
                }
            })
            await expect(work(releases, lost)).rejects.toThrow()
            expect(sent).toEqual([])

            await work(await again(releases))

            expect(sent).toHaveLength(1)
        })

        it.each(['in_place', 'thread'] as const)(
            'posts though the card is there, in a channel that updates %s',
            async (mode) => {
                manifest = { ...manifest, supportsUpdate: mode === 'in_place' }
                await publish()
                const release = await announce()
                await plain(release)
                later()

                await work((await fanOut(asking(release))).releases)

                expect(sent.map((item) => item.op)).toEqual(['post', 'post'])
                expect((await cards(release))[0]?.platformRef).toEqual({
                    name: expect.stringMatching(/messages\/2$/)
                })
                // A job that asks for none finds its event there.
                await plain(release)
                expect(sent).toHaveLength(2)
            }
        )

        it('updates the new card with a later event', async () => {
            await publish()
            const release = await announce()
            await plain(release)
            await work((await fanOut(asking(release))).releases)

            later()
            await setStatus(release, 'failed')
            await plain(release)

            expect(sent.at(-1)).toMatchObject({
                op: 'update',
                ref: { name: expect.stringMatching(/messages\/2$/) }
            })
        })

        it('posts nothing itself, and queues one job a channel', async () => {
            await publish(twoChannels)
            const release = await announce()
            await plain(release)
            sent.length = 0

            const channels = await fanOut(asking(release))

            expect(sent).toEqual([])
            // The one that holds the channels, and one a channel.
            expect(await queued()).toHaveLength(3)
            expect([channels.releases.payload, channels.oncall.payload]).toEqual([
                { releaseId: release, newCard: true, channels: ['releases'] },
                { releaseId: release, newCard: true, channels: ['oncall'] }
            ])
        })

        it('adds nothing when it runs again, after a channel’s job is done too', async () => {
            await publish(twoChannels)
            const release = await announce()
            const asked = asking(release)
            const { releases, oncall } = await fanOut(asked)
            await work(releases)
            await store.completeJob({ id: releases.id, worker: 'w1', attempts: releases.attempts }, now)
            const before = (await queued()).length

            // As when its completion was lost, or the process stopped before it.
            later()
            await work(retryOf(asked))

            expect(await queued()).toHaveLength(before)
            await work(oncall)
            expect(addresses()).toEqual(['spaces/AAA', 'spaces/BBB'])
        })

        it('posts once to each channel when one could not record its post', async () => {
            await publish(twoChannels)
            const release = await announce()
            const { releases, oncall } = await fanOut(asking(release))
            await forget(releases)
            await work(oncall)

            await expect(work(await again(releases))).rejects.toMatchObject(unrecorded)

            expect(addresses()).toEqual(['spaces/AAA', 'spaces/BBB'])
        })

        it('ends as unrecorded while another channel is held, and that one waits by itself', async () => {
            await publish(twoChannels)
            const release = await announce()
            await hold(release, 'oncall')
            const { releases, oncall } = await fanOut(asking(release))

            await forget(releases)
            now = new Date(now.getTime() - 10 * 60_000)
            await expect(work(oncall)).rejects.toBeInstanceOf(DeferJob)
            expect(await queued()).toHaveLength(3)

            later(10 * 60_000)
            await work(oncall)
            await expect(work(await again(releases))).rejects.toMatchObject(unrecorded)
            expect(addresses()).toEqual(['spaces/AAA', 'spaces/BBB'])
        })

        it.each([
            ['its status changed', (release: string) => setStatus(release, 'failed')],
            ['it was rebuilt', (release: string) => setStatus(release, 'ready', { revision: 2 })],
            [
                'its channel moved',
                () =>
                    publish((document) => {
                        document.channels[0].target = 'spaces/CCC'
                    })
            ]
        ])('does not post again what may be there, though %s since', async (_, change) => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))
            await forget(releases)
            await change(release)

            await expect(work(await again(releases))).rejects.toMatchObject(unrecorded)

            expect(sent).toHaveLength(1)
        })

        it('is done when it runs again after it recorded its card', async () => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))
            await work(releases)

            // As when its completion was lost, once and twice.
            const second = await again(releases)
            await work(second)
            later()
            await work(await again(second))

            expect(sent).toHaveLength(1)
        })

        it.each([
            ['answers false', falsely],
            ['fails', broken]
        ])('says the card may be there when the note that it recorded it %s', async (_, how) => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))

            await work(releases, unnoted('recorded', how))

            await expect(work(await again(releases))).rejects.toMatchObject(unrecorded)
            expect(sent).toHaveLength(1)
        })

        it('ends as unrecorded every time it runs, and holds no card', async () => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))
            await forget(releases)
            const second = await again(releases)
            await expect(work(second)).rejects.toMatchObject(unrecorded)

            // As when the process stopped before the job was ended.
            await expect(work(await again(second))).rejects.toMatchObject(unrecorded)
            // Nobody holds the card: the next one asked for does not wait.
            await work((await fanOut(asking(release))).releases)

            expect(sent).toHaveLength(2)
        })

        it('posts on a retry what never went out, though the card of before is there', async () => {
            await publish()
            const release = await announce()
            await plain(release)
            const { releases } = await fanOut(asking(release))
            failNext = turnedAway()
            await expect(work(releases)).rejects.toThrow('Try later.')

            await work(await again(releases))

            expect(sent.map((item) => item.op)).toEqual(['post', 'post'])
        })

        it('posts for each announcement, though another’s card went out after it asked', async () => {
            await publish()
            const release = await announce()
            const { first, second } = await twice(release)

            await work(first)
            await work(second)

            expect(sent).toHaveLength(2)
        })

        it.each(['leaseCardMessage', 'markCardSend'] as const)(
            'posts on a retry after %s failed, though another job’s card went out in between',
            async (call) => {
                await publish()
                const release = await announce()
                const { first, second } = await twice(release)
                await expect(work(first, handlerOver({ [call]: broken }))).rejects.toThrow()
                await work(second)

                await work(await again(first))

                expect(sent).toHaveLength(2)
            }
        )

        it('posts on a retry after a refusal whose lease was never given back', async () => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))
            failNext = turnedAway()
            // As when the process stopped between the refusal and giving the lease back.
            await expect(work(releases, handlerOver({ releaseCardMessage: broken }))).rejects.toThrow(
                'Try later.'
            )
            later(10 * 60_000)

            await work(await again(releases))

            expect(sent).toHaveLength(1)
        })

        it('posts once after its chat asked to wait, though the attempt number is the same', async () => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))
            // What it noted on itself, as its next run reads it from the queue.
            const read = async () => (await queued()).find(({ id }) => id === releases.id) as JobRow
            const notify = handler()
            failNext = new ConnectorError('rate_limited', 'Slow down.', {
                retryable: true,
                sentToProvider: 'no'
            })
            await expect(work(releases, notify)).rejects.toBeInstanceOf(DeferJob)
            later(10_000)

            // Posted, and stopped before it was recorded: the refusal before says nothing of this post.
            const forgetful = handlerOver({ recordCardMessage: () => Promise.reject(driverError()) })
            await expect(work(await read(), forgetful)).rejects.toMatchObject(unrecorded)
            later(10 * 60_000)

            await expect(work(await read(), notify)).rejects.toMatchObject(unrecorded)
            expect(sent).toHaveLength(1)
        })

        it('posts no more when two jobs in a row stopped before they could record', async () => {
            await publish()
            const release = await announce()
            const { first, second } = await twice(release)
            await forget(first)
            await forget(second)

            // Both claims have lapsed: the worker takes both again.
            const taken = await take()
            expect(taken.map(({ id }) => id)).toEqual(expect.arrayContaining([first.id, second.id]))
            for (const item of taken.filter(({ id }) => id === first.id || id === second.id)) {
                await expect(work(item)).rejects.toMatchObject(unrecorded)
            }

            expect(sent).toHaveLength(2)
        })

        it('counts a new card’s hour from the first limit its job met', async () => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))
            later(2 * 60 * 60_000)
            failNext = asksToWait(30_000)

            await expect(work(releases)).rejects.toMatchObject({ name: 'DeferJob' })

            const noted = (await queued()).find(({ id }) => id === releases.id) as JobRow
            expect(noted.payload).toMatchObject({ channels: ['releases'], limitedSince: now.getTime() })

            later(60 * 60_000)
            failNext = asksToWait(30_000)
            await expect(work(noted)).rejects.toMatchObject({ code: 'card_not_sent' })
            expect(sent).toEqual([])
        })

        it('keeps only the limited channel’s other jobs behind its new card', async () => {
            await publish(twoConnections)
            const release = await announce()
            await run(release)
            const { releases, oncall } = await fanOut(asking(release))
            const notify = handler(failingOnce(new Map([[CHAT, asksToWait(30_000)]])))
            await expect(work(releases, notify)).rejects.toBeInstanceOf(DeferJob)
            await work(oncall, notify)
            for (const { id, status, attempts } of await queued()) {
                if (status !== 'running' || id === releases.id) continue
                await store.completeJob({ id, worker: 'w1', attempts }, now)
            }
            sent = []
            await setStatus(release, 'failed')

            await expect(run(release, notify)).rejects.toBeInstanceOf(DeferJob)
            expect(sent).toMatchObject([{ op: 'update', connection: OTHER_CHAT }])

            later(30_000)
            await work(releases, notify)
            await store.completeJob({ id: releases.id, worker: 'w1', attempts: releases.attempts }, now)
            await run(release, notify)

            expect(sent.map(({ op, connection, title }) => [op, connection, title])).toEqual([
                ['update', OTHER_CHAT, 'Release failed'],
                ['post', CHAT, 'Release failed']
            ])
        })

        it.each([
            ['answers false', falsely],
            ['fails', broken]
        ])('posts nothing when the note before a post %s, and is tried again', async (_, how) => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))

            await expect(work(releases, unnoted('posting', how))).rejects.toMatchObject({
                options: { retryable: true }
            })

            expect(sent).toEqual([])
            expect(warnings).toContain('a release card could not be sent to a channel')
            await work(await again(releases))
            expect(sent).toHaveLength(1)
        })

        it.each([
            ['answers false', falsely],
            ['fails', broken]
        ])('keeps a refusal as the failure when its note %s, and then posts none', async (_, how) => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))
            failNext = turnedAway()

            await expect(work(releases, unnoted('refused', how))).rejects.toThrow('Try later.')

            expect(warnings).toContain('could not note that a card was refused, so no retry posts it')
            await expect(work(await again(releases))).rejects.toMatchObject(unrecorded)
            expect(sent).toEqual([])
        })

        it('asks for its own card though another job’s may be there', async () => {
            await publish()
            const release = await announce()
            await forget((await fanOut(asking(release))).releases)

            await work((await fanOut(asking(release))).releases)

            expect(sent).toHaveLength(2)
        })

        it('does not let a job that asks for none post what a new card may already show', async () => {
            await publish()
            const release = await announce()
            await forget((await fanOut(asking(release))).releases)

            await plain(release)

            expect(sent).toHaveLength(1)
        })

        it('posts a later event though a new card before it was never recorded, and updates that one', async () => {
            await publish()
            const release = await announce()
            await plain(release)
            await forget((await fanOut(asking(release))).releases)

            await setStatus(release, 'failed')
            await plain(release)
            later()
            await setStatus(release, 'ready', { revision: 2 })
            await plain(release)

            // Not an edit of the first card, which would leave the second saying "ready" for good.
            expect(sent.map((item) => item.op)).toEqual(['post', 'post', 'post', 'update'])
            expect(sent.at(-1)).toMatchObject({ ref: { name: expect.stringMatching(/messages\/3$/) } })
        })

        it('still leaves the older card alone when the post that followed was lost too', async () => {
            await publish()
            const release = await announce()
            await plain(release)
            await forget((await fanOut(asking(release))).releases)
            await setStatus(release, 'failed')
            const forgetful = handlerOver({ recordCardMessage: () => Promise.reject(driverError()) })
            await expect(plain(release, forgetful)).rejects.toMatchObject(unrecorded)
            later(10 * 60_000)
            await setStatus(release, 'ready', { revision: 2 })

            await plain(release)

            expect(sent.map((item) => item.op)).toEqual(['post', 'post', 'post', 'post'])
        })

        it('does not edit the older card when a new one before it was never recorded', async () => {
            await publish()
            const release = await announce()
            await plain(release)
            await forget((await fanOut(asking(release))).releases)
            // The same event of the same build, rendered by another configuration.
            await publish()

            await plain(release)

            expect(sent.map((item) => item.op)).toEqual(['post', 'post'])
        })

        it('routes again when the release changes before its card is read', async () => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))
            const moved = handlerOver({
                leaseCardMessage: async (...args) => {
                    await setStatus(release, 'failed')
                    return store.leaseCardMessage(...args)
                }
            })

            await expect(work(releases, moved)).rejects.toBeInstanceOf(DeferJob)
            expect(sent).toEqual([])

            // A deferral gives the attempt back.
            await work(releases)
            expect(sent).toHaveLength(1)
        })

        const noCard = 'a new release card was asked for, and the release has no card now: none is posted'

        it('says so when the release has lost its card before it is read', async () => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))
            const moved = handlerOver({
                leaseCardMessage: async (...args) => {
                    await setStatus(release, 'building')
                    return store.leaseCardMessage(...args)
                }
            })

            await work(releases, moved)

            expect(sent).toEqual([])
            expect(warnings).toContain(noCard)
        })

        it('says so when the release has no card when its job starts', async () => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))
            await setStatus(release, 'building')

            await work(releases)

            expect(sent).toEqual([])
            expect(logged).toContainEqual(
                expect.objectContaining({ message: noCard, jobId: releases.id, releaseId: release })
            )
        })

        it('keeps the channels of its first run, though the routing has changed since', async () => {
            await publish()
            const release = await announce()
            const asked = asking(release)
            await work(asked)
            await publish(twoChannels)

            // As when its completion was lost.
            later()
            await work(retryOf(asked))

            const splitOf = (item: JobRow) => (item.payload as { split?: string[] }).split
            const sets = (await take()).filter((item) => splitOf(item) !== undefined)
            expect(sets.map(splitOf)).toEqual([['releases']])
            await work(sets[0] as JobRow)
            await work(retryOf(sets[0] as JobRow))
            const children = (await take()).filter((item) => item.id !== sets[0]?.id)
            expect(children.map(channelOf)).toEqual(['releases'])
        })

        it('says so when the release is no longer routed to its channel', async () => {
            await publish(twoChannels)
            const release = await announce()
            const { oncall } = await fanOut(asking(release))
            await publish()

            await work(oncall)

            expect(sent).toEqual([])
            expect(logged).toContainEqual(
                expect.objectContaining({
                    message:
                        'a new release card was asked for, and the release is no longer routed to this channel: none is posted',
                    jobId: oncall.id,
                    releaseId: release,
                    channel: 'oncall'
                })
            )
        })

        it.each(['before its first attempt', 'between its attempts'])(
            'posts on a retry after a refusal, though another job’s card went out %s',
            async (when) => {
                await publish()
                const release = await announce()
                const { first, second } = await twice(release)

                if (when === 'before its first attempt') await work(first)
                failNext = turnedAway()
                await expect(work(second)).rejects.toThrow('Try later.')
                if (when === 'between its attempts') await work(first)
                await work(await again(second))

                expect(sent).toHaveLength(2)
            }
        )

        it('does not take an older refusal for its last attempt', async () => {
            await publish()
            const release = await announce()
            const { releases } = await fanOut(asking(release))
            failNext = turnedAway()
            await expect(work(releases)).rejects.toThrow('Try later.')
            const second = await again(releases)
            await forget(second)

            await expect(work(await again(second))).rejects.toMatchObject(unrecorded)

            expect(sent).toHaveLength(1)
        })

        it.each([
            { newCard: 'yes' },
            { newCard: true, channels: ['releases', 'oncall'] },
            { newCard: true, channels: [] },
            { split: ['releases'] },
            { newCard: true, split: 'releases' },
            { newCard: true, split: [1] },
            { newCard: true, channels: ['releases'], split: ['releases'] },
            { newCard: true, channels: ['releases'], posting: '1' },
            { newCard: true, channels: ['releases'], posting: 1, refused: '1' },
            { newCard: true, channels: ['releases'], recorded: 'yes' },
            { redraw: 'yes' },
            { newCard: true, redraw: true }
        ])('refuses a job that asks as %j', async (wrong) => {
            await expect(work({ ...job('r'), payload: { releaseId: 'r', ...wrong } })).rejects.toMatchObject({
                code: 'invalid_payload'
            })
        })
    })

    describe('where runs are turned on', () => {
        /** Posts and edits the release's card, and gives the buttons to press that each one had. */
        const buttons = () => {
            const rendered: CardDocument[] = []
            const notify = handler(
                (connection) => {
                    const card = notifierOf(connection.id)
                    const render = card.notifier.render

                    card.notifier.render = (document, options) => {
                        rendered.push(document)
                        return render(document, options)
                    }
                    return card
                },
                { runActions: true }
            )

            return async (releaseId: string) => {
                rendered.length = 0
                await run(releaseId, notify)
                return rendered.map((document) =>
                    document.blocks.flatMap((block) =>
                        block.type === 'actions' ? block.buttons.map(({ payload }) => payload) : []
                    )
                )
            }
        }

        it('says in the log, once, that a card lacks what there was no room to judge', async () => {
            budget.units = 100
            await publish((document) => {
                withAction(document)
                document.actions[0].availability.visibleWhen = COSTLY
                // The first is judged while there is room; what is left after the second is nothing.
                document.routing = [
                    { id: 'all', when: 'true', channels: ['releases'] },
                    { id: 'costly', when: COSTLY, channels: ['releases'] }
                ]
            })
            const release = await announce()

            await buttons()(release)

            const slug = (await store.getProject(project))?.slug
            expect(logged.filter((line) => JSON.stringify(line).includes('together take too much'))).toEqual([
                expect.objectContaining({ message: expect.stringContaining('a route of a release card') }),
                expect.objectContaining({
                    message: expect.stringContaining('a card may lack buttons'),
                    project: slug,
                    channel: 'releases'
                })
            ])
            expect(warnings.join()).not.toContain('check its condition')
        })

        it('names in the log the value of a release that is too large for a route to be read', async () => {
            await publish((document) => {
                document.routing = [{ id: 'sized', when: 'event.release.tag != ""', channels: ['releases'] }]
            })
            const release = await announce('ready', 'v1.4.2', { fields: { images: Array(1001).fill('x') } })

            await run(release)

            expect(logged).toContainEqual(
                expect.objectContaining({
                    route: 'sized',
                    code: 'EXP-203',
                    message:
                        'a route of a release card was left out. Something in this release is too large for the conditions to be read: `event.release.fields.images`. Send less in it when the release is announced.'
                })
            )
        })

        it.each([
            ['its routing asks nothing', 'true', 1],
            ['its routing leaves no room for it', COSTLY, 0]
        ] as const)('offers an action with a costly condition where %s', async (_case, when, offered) => {
            budget.units = 1500
            await publish((document) => {
                withAction(document)
                document.actions[0].availability.visibleWhen = COSTLY
                document.routing = [{ id: 'all', when, channels: ['releases'] }]
            })
            const release = await announce()

            expect((await buttons()(release))[0]).toHaveLength(offered)
        })

        /** Three channels that every release goes to, each with buttons to press. */
        const toThree = () =>
            publish((document) => {
                withAction(document)
                const channel = document.channels[0]
                document.channels = ['releases', 'oncall', 'audit'].map((id) => ({
                    ...channel,
                    id,
                    target: `spaces/${id}`
                }))
                document.routing = [{ id: 'all', when: 'true', channels: ['releases', 'oncall', 'audit'] }]
            })

        it('asks the conditions once for all the channels of a release’s card', async () => {
            await toThree()
            const release = await announce()
            budget.made = 0

            const offered = await buttons()(release)

            expect(offered.map((each) => each.length)).toEqual([1, 1, 1])
            // The routing’s own, and one that the three cards have the answers of.
            expect(budget.made).toBe(2)
        })

        it('offers nothing to press on the card of an archived project', async () => {
            await publish(withAction)
            const release = await announce()
            await store.setProjectArchived(org, project, true, clock.now())

            expect(await buttons()(release)).toEqual([[]])
        })

        it.each([false, true])('recommends what its rules say, unless archived (%s)', async (archived) => {
            await publish((document) => {
                withAction(document)
                const then = { recommend: 'deploy' }
                document.rules = [{ id: 'usual', name: 'Usual', when: 'true', then, reason: 'As usual.' }]
            })
            const release = await announce()
            if (archived) await store.setProjectArchived(org, project, true, clock.now())
            const rendered: CardDocument[] = []

            await run(
                release,
                handler((connection) => {
                    const card = notifierOf(connection.id)
                    const render = card.notifier.render

                    card.notifier.render = (document, options) => {
                        rendered.push(document)
                        return render(document, options)
                    }
                    return card
                })
            )

            expect(JSON.stringify(rendered).includes('Recommended')).toBe(!archived)
        })

        it('gives a ready card its buttons, a failed one none, and the next build its own', async () => {
            await publish(withAction)
            const release = await announce()
            const pressable = buttons()
            const payload = {
                op: 'run',
                releaseId: release,
                releaseRevision: 1,
                actionId: 'deploy',
                environmentId: 'production',
                rev: 1
            }

            expect(await pressable(release)).toEqual([[payload]])
            await setStatus(release, 'failed')
            expect(await pressable(release)).toEqual([[]])
            await setStatus(release, 'ready', { revision: 2 })
            expect(await pressable(release)).toEqual([[{ ...payload, releaseRevision: 2 }]])
            expect(sent.map(({ op }) => op)).toEqual(['post', 'update', 'update'])
        })

        /**
         * A handler that notes the labels of the buttons of each card it posts. Given a code, its notifier
         * cannot render a card that has a button, and fails with that code.
         */
        const posting = (posted: string[][], failing?: 'invalid_request' | 'unavailable') =>
            handler(
                (connection) => {
                    const card = notifierOf(connection.id)
                    const { render, post } = card.notifier

                    card.notifier.render = (document, options) => {
                        if (failing && document.blocks.some((block) => block.type === 'actions')) {
                            throw new ConnectorError(failing, 'The buttons cannot be rendered.', {
                                retryable: failing === 'unavailable',
                                sentToProvider: 'no'
                            })
                        }
                        return render(document, options)
                    }
                    card.notifier.post = (target, message, options) => {
                        posted.push(
                            (message.body as CardDocument).blocks.flatMap((block) =>
                                block.type === 'actions' ? block.buttons.map(({ label }) => label) : []
                            )
                        )
                        return post(target, message, options)
                    }
                    return card
                },
                { runActions: true }
            )

        it('posts a card without buttons, and says so, where the notifier refuses them', async () => {
            await publish(withAction)
            const posted: string[][] = []

            await run(await announce(), posting(posted, 'invalid_request'))

            expect(posted).toEqual([[]])
            expect(logged).toContainEqual(
                expect.objectContaining({
                    message: 'a release card has no buttons: its connection cannot take a press',
                    reason: 'The buttons cannot be rendered.'
                })
            )
        })

        it('posts nothing when rendering fails another way, and the retry has the buttons', async () => {
            await publish(withAction)
            const first = job(await announce())
            const { signal } = new AbortController()
            const posted: string[][] = []

            await expect(posting(posted, 'unavailable')(first, { signal })).rejects.toMatchObject({
                code: 'unavailable',
                options: { retryable: true }
            })
            expect(posted).toEqual([])

            await posting(posted)({ ...first, attempts: 2 }, { signal })

            expect(posted).toEqual([['Deploy']])
        })

        it('gives a webhook channel’s card none, as a press cannot come back from it', async () => {
            await publish((document) => {
                withAction(document)
                Object.assign(document.channels[0], { mode: 'webhook', target: 'ROOM_HOOK' })
            })

            expect(await buttons()(await announce())).toEqual([[]])
        })

        it.each<[string, boolean]>([
            ['takes presses', true],
            ['only posts', false]
        ])('posts through a Google Chat connection that %s', async (_how, takes) => {
            const chatClock = createTestClock()
            const chat = await fakeGoogleChat({
                hookUrl: 'https://grant.example.com/hooks/c',
                spaces: ['spaces/AAA'],
                now: chatClock.now
            })
            // A signer is what presses are checked by.
            const ctx = createTestContext({
                clock: chatClock,
                fakes: chat.servers,
                connection: { kind: 'google_chat', config: takes ? { signer: chat.addonSigner } : {} },
                secrets: { SERVICE_ACCOUNT_KEY: chat.serviceAccount.json }
            })

            await publish(withAction)
            await run(
                await announce(),
                handler(
                    () => ({
                        notifier: googleChat.create(ctx).notifier as Notifier,
                        manifest: googleChat.manifest.notifier as NotifierManifest
                    }),
                    { runActions: true }
                )
            )

            expect(chat.messages).toHaveLength(1)
            expect(JSON.stringify(chat.messages[0]?.body).includes('"Deploy"')).toBe(takes)
            expect(warnings).toEqual(
                takes ? [] : ['a release card has no buttons: its connection cannot take a press']
            )
        })
    })
})
