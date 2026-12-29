// SPDX-License-Identifier: Apache-2.0
// The wrapped store on every database: what a run of real writes tells, and that what it tells of is there
// for whoever hears it to read.
import {
    diffConfig,
    documentHash,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { type Change, createChangeFeed, parseVersion, runLocks, versionSortKey } from '@grantgate/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { RunDecisionStore } from './run-decision.ts'
import type { RunWorkStore } from './run-work.ts'
import type { GuardedCallbackResultStore, Store } from './store.ts'
import { telling } from './telling.ts'

type Stores = Store & GuardedCallbackResultStore & RunDecisionStore & RunWorkStore

const orgId = `b${ids.next().slice(1)}`
const scope = { orgId }
const version = parseVersion('v1.0.0', { scheme: 'semver' })
if (!version) throw new Error('test tag is not valid semver')

describe.each(harnesses)('what a store tells on %s', (_, make) => {
    let harness: Harness
    let plain: Stores
    let store: Stores
    const heard: Change[] = []
    /** What a read found, started as each change was told. */
    const found: Promise<unknown>[] = []
    let look: (change: Change) => Promise<unknown> = async () => undefined

    beforeAll(async () => {
        harness = make()
        plain = (await harness.open()) as Stores
        const feed = createChangeFeed()
        feed.listen((change) => {
            heard.push(change)
            found.push(look(change))
        })
        store = telling(plain, feed)
        // biome-ignore lint/suspicious/noExplicitAny: the auth tables are typed per dialect.
        const db = plain.authDatabase.db as any
        await db
            .insert(plain.authDatabase.schema.auth_organization as never)
            .values({ id: orgId, name: 'Acme', slug: 'acme', createdAt: clock.now() })
    })
    afterAll(async () => {
        await plain.close()
        await harness.dispose()
    })

    /** What was told by `write`, each with what a reader found when told. */
    async function told(write: () => Promise<unknown>, read: (change: Change) => Promise<unknown>) {
        heard.length = 0
        found.length = 0
        look = read
        await write()

        return { heard: [...heard], found: await Promise.all(found) }
    }

    it('tells a run, its release and its configuration once each is there to read', async () => {
        const projectId = ids.next()
        const releaseId = ids.next()
        const revisionId = ids.next()
        const runId = ids.next()
        const userId = ids.next()
        const now = clock.now()
        const { config, issues } = parseConfig({
            schemaVersion: SCHEMA_VERSION,
            project: { slug: 'web', name: 'Web' },
            environments: [{ id: 'staging', name: 'Staging' }],
            releaseTypes: [
                {
                    id: 'web',
                    name: 'Web',
                    detection: { sources: [{ kind: 'api' }] },
                    matching: { tagPattern: { value: 'v*' } }
                }
            ]
        })
        if (!config) throw new Error(JSON.stringify(issues))
        const draft = { id: revisionId, document: config, schemaVersion: SCHEMA_VERSION, authorId: 'alice' }
        const state = async () => (await plain.getRevision(revisionId))?.status

        const made = await told(
            () => store.createProject({ id: projectId, orgId, slug: 'web', name: 'Web', now, draft }),
            state
        )
        expect(made.heard).toEqual([])

        const saved = await told(
            () =>
                store.saveDraft({
                    id: revisionId,
                    document: config,
                    schemaVersion: SCHEMA_VERSION,
                    expectedVersion: 1,
                    editorId: 'alice',
                    now
                }),
            async () => (await plain.getRevision(revisionId))?.draftVersion
        )
        expect(saved).toEqual({ heard: [{ kind: 'draft', revisionId }], found: [2] })

        const hash = await documentHash(config)
        const published = await told(
            () =>
                store.publish({
                    id: revisionId,
                    expectedStatus: 'draft',
                    expectedVersion: 2,
                    document: config,
                    documentHash: hash,
                    schemaVersion: SCHEMA_VERSION,
                    changeSummary: summarizeChanges(diffConfig({}, config), undefined, config),
                    projections: projectConfig(config),
                    project: config.project,
                    publishedBy: 'alice',
                    now
                }),
            state
        )
        expect(published).toEqual({ heard: [{ kind: 'config', revisionId }], found: ['published'] })

        const release = {
            id: releaseId,
            orgId,
            projectId,
            configRevisionId: revisionId,
            releaseTypeId: 'web',
            tag: 'v1.0.0',
            version,
            versionSort: versionSortKey(version, now),
            commitSha: null,
            ref: null,
            url: null,
            status: 'ready' as const,
            source: 'api' as const,
            fields: {},
            revision: 1,
            announcedBy: 'token:ci',
            readyAt: now,
            createdAt: now
        }
        const announced = await told(
            () => store.createRelease(release, { events: [], jobs: [] }),
            async () => (await plain.getRelease(scope, releaseId))?.status
        )
        expect(announced).toEqual({ heard: [{ kind: 'release', orgId, releaseId }], found: ['ready'] })

        const target = { projectId, releaseId, actionId: 'check', environmentId: null }
        const status = async () => (await plain.getRun(runId))?.status
        const queued = await told(
            () =>
                store.createRun({
                    id: runId,
                    orgId,
                    ...target,
                    ...runLocks({ scope: 'none' }, target),
                    status: 'queued',
                    actorId: `user:${userId}`,
                    source: 'web',
                    now
                }),
            status
        )
        expect(queued).toEqual({ heard: [{ kind: 'run', runId }], found: ['queued'] })

        const started = await told(
            () => store.transition({ id: runId, from: ['queued'], to: 'running', now }),
            status
        )
        expect(started).toEqual({ heard: [{ kind: 'run', runId }], found: ['running'] })

        const lost = await told(
            () => store.transition({ id: runId, from: ['queued'], to: 'running', now }),
            status
        )
        expect(lost.heard).toEqual([])
    })
})
