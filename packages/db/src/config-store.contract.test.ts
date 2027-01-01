// SPDX-License-Identifier: Apache-2.0
// ConfigStore contract (.plan/10 §7, 03 §19): the same scenarios on SQLite, D1 and Postgres.

import {
    diffConfig,
    documentHash,
    type ProjectConfig,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { type SQL, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OpenDraftResult, PublishRevision, RevisionRow } from './config-store.ts'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { Store } from './store.ts'

const GITHUB = '0193f2c4-0000-7000-8000-00000000c0de'
const org = `a${ids.next().slice(1)}`

/** A small valid project: one environment per entry in `envs`, one action per entry in `actions`. */
function documentOf({
    slug = 'shop',
    name = 'Shop',
    envs = ['staging', 'production'],
    actions = ['deploy']
} = {}) {
    return {
        schemaVersion: SCHEMA_VERSION,
        project: { slug, name, defaultChannel: 'releases' },
        sources: [{ id: 'repo', connection: GITHUB, kind: 'github', repo: 'acme/shop' }],
        environments: envs.map((id, index) => ({
            id,
            name: id.toUpperCase(),
            protected: index === envs.length - 1
        })),
        releaseTypes: [
            {
                id: 'image',
                name: 'Image',
                detection: { sources: [{ kind: 'scm_tag', source: 'repo' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ],
        actions: actions.map((id) => ({
            id,
            label: id,
            availability: { releaseTypes: ['image'], environments: envs },
            executor: {
                connection: GITHUB,
                kind: 'github.workflow_dispatch',
                config: { workflow: 'deploy.yml' }
            },
            mapping: { tag: '{{ release.tag }}' }
        })),
        channels: [{ id: 'releases', kind: 'webhook', target: 'RELEASES_WEBHOOK_URL' }]
    }
}

const parse = (document: unknown) => {
    const { config, issues } = parseConfig(document)
    if (!config) {
        throw new Error(JSON.stringify(issues))
    }
    return config
}

describe.each(harnesses)('ConfigStore on %s', (_name, make) => {
    let harness: Harness
    let store: Store
    let projectId: string

    /** A document for the current project: slugs are unique per organization. */
    const doc = (options: Parameters<typeof documentOf>[0] = {}) =>
        documentOf({ slug: `p-${projectId.slice(-6)}`, ...options })

    /** Everything publish needs, computed the way core's publish pipeline will. */
    async function publishInput(
        id: string,
        expectedVersion: number,
        document: unknown,
        before?: ProjectConfig
    ): Promise<PublishRevision> {
        const config = parse(document)
        return {
            id,
            expectedStatus: 'draft',
            expectedVersion,
            document: config,
            documentHash: await documentHash(config),
            schemaVersion: SCHEMA_VERSION,
            changeSummary: summarizeChanges(diffConfig(before ?? {}, config), before, config),
            projections: projectConfig(config),
            project: {
                slug: config.project.slug,
                name: config.project.name,
                icon: config.project.icon,
                color: config.project.color,
                description: config.project.description
            },
            publishedBy: 'alice',
            now: clock.now()
        }
    }

    /** Opens a draft based on the currently published revision, as the API will. */
    const openDraft = async (document: unknown = doc(), base?: string | null) =>
        store.openDraft({
            id: ids.next(),
            orgId: org,
            projectId,
            document,
            baseRevisionId:
                base === undefined
                    ? ((await store.getProject(projectId))?.publishedRevisionId ?? null)
                    : base,
            schemaVersion: SCHEMA_VERSION,
            authorId: 'alice',
            now: clock.now()
        })

    const draftOf = (result: OpenDraftResult): RevisionRow => {
        if (result.created) {
            return result.draft
        }
        if (result.reason === 'open') {
            return result.existing
        }
        throw new Error('expected a draft')
    }

    /** Opens, saves and publishes a document; returns the revision id. */
    async function publishDocument(document: unknown) {
        const opened = await openDraft(document)
        const draft = draftOf(opened)
        const before = (await store.getPublished(projectId))?.document as ProjectConfig | undefined
        const result = await store.publish(await publishInput(draft.id, draft.draftVersion, document, before))
        expect(result.published).toBe(true)
        return draft.id
    }

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
        // A published usage needs its connection (D-10.31).
        await store.createConnection({
            id: GITHUB,
            orgId: org,
            kind: 'github',
            name: 'GitHub',
            config: {},
            connectorVersion: '0.0.0',
            createdBy: ids.next(),
            now: clock.now(),
            secrets: []
        })
    })

    afterAll(async () => {
        await store?.close()
        await harness.dispose()
    })

    beforeEach(async () => {
        projectId = ids.next()
        await store.createProject({
            id: projectId,
            orgId: org,
            slug: `p-${projectId.slice(-6)}`,
            name: 'P',
            now: clock.now()
        })
    })

    it('creates a project with its first draft, or neither', async () => {
        const id = ids.next()
        const draftId = ids.next()
        const author = 'u-importer'

        await store.createProject({
            id,
            orgId: org,
            slug: `i-${id.slice(-6)}`,
            name: 'Imported',
            now: clock.now(),
            draft: { id: draftId, document: { imported: true }, schemaVersion: 1, authorId: author }
        })
        expect(await store.getOpenRevision(id)).toMatchObject({
            id: draftId,
            status: 'draft',
            draftVersion: 1,
            baseRevisionId: null,
            editors: [author],
            document: { imported: true }
        })

        // The draft cannot be written (its id is taken): the project is not created either.
        const other = ids.next()
        await expect(
            store.createProject({
                id: other,
                orgId: org,
                slug: `i-${other.slice(-6)}`,
                name: 'Imported again',
                now: clock.now(),
                draft: { id: draftId, document: {}, schemaVersion: 1, authorId: author }
            })
        ).rejects.toThrow()
        expect(await store.findProject(org, `i-${other.slice(-6)}`)).toBeUndefined()
        // Postgres cannot compare U+0000, and no slug holds one.
        expect(await store.findProject(org, 'web\u0000')).toBeUndefined()
    })

    it.runIf(_name === 'postgres')(
        'does not open a draft on a base changed by a pending publish',
        async () => {
            const first = await publishDocument(doc({ name: 'Published' }))
            const next = draftOf(await openDraft(doc({ name: 'Next' }), first))
            const pool = (store.authDatabase.db as { $client: Pool }).$client
            const publishing = await pool.connect()
            let attempted: Promise<OpenDraftResult> | undefined
            try {
                await publishing.query('BEGIN')
                // Mirror the relevant publish writes, while holding the project lock and the old slot.
                await publishing.query(
                    'UPDATE project SET published_revision_id = $1, revision_seq = 2 WHERE id = $2',
                    [next.id, projectId]
                )
                await publishing.query("UPDATE config_revision SET status = 'superseded' WHERE id = $1", [
                    first
                ])
                await publishing.query(
                    "UPDATE config_revision SET status = 'published', number = 2 WHERE id = $1",
                    [next.id]
                )
                const { rows } = await publishing.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
                const pid = rows[0]?.pid
                if (!pid) throw new Error('test publisher has no backend pid')
                attempted = openDraft(doc({ name: 'Stale' }), first)
                const observation = vi.waitFor(
                    async () => {
                        const waiting = await pool.query(
                            'SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))',
                            [pid]
                        )
                        expect(waiting.rowCount).toBeGreaterThan(0)
                    },
                    { timeout: 3000 }
                )
                // Observe the wait without guessing scheduling; surface an early failure directly.
                await Promise.race([
                    observation,
                    attempted.then(() => {
                        throw new Error('openDraft returned before publication released the locks')
                    })
                ])
                await publishing.query('COMMIT')
                expect(await attempted).toEqual({
                    created: false,
                    reason: 'rebase',
                    publishedRevisionId: next.id
                })
                expect(await store.getOpenRevision(projectId)).toBeUndefined()
            } finally {
                try {
                    await publishing.query('ROLLBACK')
                    await attempted?.catch(() => undefined)
                } finally {
                    publishing.release()
                }
            }
        }
    )

    it('returns the exact inserted draft even when the revision UUID is supplied in uppercase', async () => {
        const id = 'aaaaaaaa-0000-7000-8000-000000000005'
        const document = doc({ name: 'Initial content' })
        const result = await store.openDraft({
            id: id.toUpperCase(),
            orgId: org,
            projectId,
            baseRevisionId: null,
            document,
            schemaVersion: SCHEMA_VERSION,
            authorId: 'editor',
            now: clock.now()
        })
        expect(result).toEqual({
            created: true,
            draft: {
                id: _name === 'postgres' ? id : id.toUpperCase(),
                projectId,
                number: null,
                status: 'draft',
                schemaVersion: SCHEMA_VERSION,
                document,
                documentHash: null,
                baseRevisionId: null,
                draftVersion: 1,
                changeSummary: null,
                requiresApproval: false,
                authorId: 'editor',
                editors: ['editor'],
                savedAt: clock.now(),
                savedBy: 'editor',
                submittedAt: null,
                submittedBy: null,
                rejection: null,
                publishedBy: null,
                publishedAt: null
            }
        })
    })

    it('does not open a draft or disclose an existing draft to the wrong organization', async () => {
        const otherOrg = ids.next()
        const wrongScope = () =>
            store.openDraft({
                id: ids.next(),
                orgId: otherOrg,
                projectId,
                baseRevisionId: null,
                document: doc(),
                schemaVersion: SCHEMA_VERSION,
                authorId: 'other',
                now: clock.now()
            })
        await expect(wrongScope()).rejects.toThrow('Project does not exist in this organization')
        expect(await store.getOpenRevision(projectId)).toBeUndefined()
        const original = draftOf(await openDraft())
        await expect(wrongScope()).rejects.toThrow('Project does not exist in this organization')
        expect(await store.getOpenRevision(projectId)).toEqual(original)
    })

    it('accepts a matching organization with different UUID casing', async () => {
        const mixedOrg = 'aaaaaaaa-0000-7000-8000-000000000004'
        const mixedProject = ids.next()
        await store.createProject({
            id: mixedProject,
            orgId: mixedOrg.toUpperCase(),
            slug: 'mixed-draft',
            name: 'Mixed',
            now: clock.now()
        })
        expect(
            await store.openDraft({
                id: ids.next(),
                orgId: mixedOrg,
                projectId: mixedProject,
                baseRevisionId: null,
                document: doc(),
                schemaVersion: SCHEMA_VERSION,
                authorId: 'editor',
                now: clock.now()
            })
        ).toMatchObject({ created: true, draft: { projectId: mixedProject } })
    })

    it('renames a project of the organization until something is published', async () => {
        const nameNow = async () => (await store.getProject(projectId))?.name

        expect(await store.renameProject(org, projectId, 'Renamed', clock.now())).toBe(true)
        expect(await nameNow()).toBe('Renamed')

        for (const [orgId, id] of [
            [ids.next(), projectId],
            [org, ids.next()],
            [org, 'not-an-id']
        ] as const) {
            expect(await store.renameProject(orgId, id, 'Theirs', clock.now())).toBe(false)
        }
        expect(await nameNow()).toBe('Renamed')

        await publishDocument(doc({ name: 'Published' }))
        expect(await store.renameProject(org, projectId, 'Too late', clock.now())).toBe(false)
        expect(await nameNow()).toBe('Published')
    })

    it('archives and restores a project of the organization, saying which call changed it', async () => {
        const archivedNow = async () => (await store.getProject(projectId))?.archived
        const set = (archived: boolean, orgId = org, id = projectId) =>
            store.setProjectArchived(orgId, id, archived, clock.now())

        expect(await archivedNow()).toBe(false)
        expect(await set(false)).toBe(false)
        for (const [orgId, id] of [
            [ids.next(), projectId],
            [org, ids.next()],
            [org, 'not-an-id']
        ] as const) {
            expect(await set(true, orgId, id)).toBe(false)
        }
        expect(await archivedNow()).toBe(false)

        expect(await set(true)).toBe(true)
        expect(await set(true)).toBe(false)
        expect(await archivedNow()).toBe(true)
        expect((await store.findProject(org, projectId))?.archived).toBe(true)
        const listed = async (unarchived?: boolean) =>
            (await store.listProjects(org, { limit: 100, ...(unarchived && { unarchived }) })).map(
                ({ id }) => id
            )
        expect(await listed()).toContain(projectId)
        expect(await listed(true)).not.toContain(projectId)

        expect(await set(false, ids.next())).toBe(false)
        expect(await set(false)).toBe(true)
        expect(await archivedNow()).toBe(false)
    })

    it('lists the revisions that wait for approval, but none of an archived project', async () => {
        const draft = draftOf(await openDraft())
        const listed = (orgId: string) => store.listPendingRevisions({ orgId })
        expect(await listed(org)).toEqual([])
        const summary = { added: 0, changed: 0, removed: 0, touchesProtected: true, items: [] }
        const sent = clock.now()
        expect(await store.requestApproval(draft.id, 1, summary as never, sent, 'bob')).toBe(true)

        expect(await listed(org)).toEqual([
            {
                id: draft.id,
                project: { id: projectId, slug: expect.any(String), name: expect.any(String) },
                editors: ['alice', 'bob'],
                submittedAt: sent,
                submittedBy: 'bob'
            }
        ])
        expect(await listed(ids.next())).toEqual([])
        await store.setProjectArchived(org, projectId, true, clock.now())
        expect(await listed(org)).toEqual([])
    })

    it('tells of a waiting revision it cannot read rather than failing the list', async () => {
        // D1 takes no PRAGMA that would let such a row be written.
        if (_name === 'd1') return
        const draft = draftOf(await openDraft())
        const summary = { added: 0, changed: 0, removed: 0, touchesProtected: true, items: [] }
        await store.requestApproval(draft.id, 1, summary as never, clock.now(), 'bob')
        const { db, provider } = store.authDatabase
        const run = async (statement: SQL) => {
            await (provider === 'pg' ? (db as PgDb).execute(statement) : (db as SqliteDb).run(statement))
        }
        if (provider === 'sqlite') await run(sql`PRAGMA ignore_check_constraints = 1`)
        await run(sql`UPDATE config_revision SET editors = '{}' WHERE id = ${draft.id}`)
        // The connection is the next test's too.
        if (provider === 'sqlite') await run(sql`PRAGMA ignore_check_constraints = 0`)

        expect(await store.listPendingRevisions({ orgId: org })).toEqual([
            expect.objectContaining({ id: draft.id, editors: null, submittedBy: null })
        ])
    })

    it('lists the published environments of the organization’s projects, each in its order', async () => {
        await publishDocument(doc({ envs: ['zulu', 'alpha'] }))
        const listed = (orgId: string, projectIds: string[]) => store.listEnvironments({ orgId }, projectIds)
        const of = { projectId, color: expect.any(String) }

        expect(await listed(org, [projectId, ids.next()])).toEqual([
            { ...of, id: 'zulu', name: 'ZULU', protected: false },
            { ...of, id: 'alpha', name: 'ALPHA', protected: true }
        ])
        expect(await listed(ids.next(), [projectId])).toEqual([])
        expect(await listed(org, [])).toEqual([])
    })

    it('reports a stale base before returning a draft based on a later publication', async () => {
        const first = await publishDocument(doc({ name: 'First' }))
        const current = await publishDocument(doc({ name: 'Current' }))
        expect(await openDraft(doc(), current)).toMatchObject({
            created: true,
            draft: { baseRevisionId: current }
        })
        expect(await openDraft(doc(), first)).toEqual({
            created: false,
            reason: 'rebase',
            publishedRevisionId: current
        })
    })

    it('opens one draft per project and saves it with compare-and-set', async () => {
        const opened = await openDraft({ schemaVersion: 1, half: 'written' })
        expect(opened).toMatchObject({
            created: true,
            draft: { status: 'draft', draftVersion: 1, baseRevisionId: null, number: null }
        })
        const draft = draftOf(opened)

        // A second editor gets the same draft (D-03.1).
        expect(await openDraft()).toMatchObject({ created: false, existing: { id: draft.id } })

        const saved = await store.saveDraft({
            id: draft.id,
            document: { v: 2 },
            schemaVersion: 1,
            expectedVersion: 1,
            editorId: 'bob',
            now: clock.now()
        })
        // Everyone who touched it, once each, in the order of their last write (12 §17.3).
        expect(saved).toMatchObject({ draftVersion: 2, document: { v: 2 }, editors: ['alice', 'bob'] })
        expect(
            await store.saveDraft({
                id: draft.id,
                document: { v: 3 },
                schemaVersion: 1,
                expectedVersion: 2,
                editorId: 'bob',
                now: clock.now()
            })
        ).toMatchObject({ draftVersion: 3, editors: ['alice', 'bob'] })

        // An editor still on version 1 loses (HTTP 412) and the winner's document stays.
        expect(
            await store.saveDraft({
                id: draft.id,
                document: { v: 'old' },
                schemaVersion: 1,
                expectedVersion: 1,
                editorId: 'carol',
                now: clock.now()
            })
        ).toBeUndefined()
        expect(await store.getRevision(draft.id)).toMatchObject({
            document: { v: 3 },
            editors: ['alice', 'bob']
        })
    })

    describe('who wrote an open revision', () => {
        const summary = { added: 1, removed: 0, changed: 0, touchesProtected: true }
        const unsaid = { savedAt: null, savedBy: null, submittedAt: null, submittedBy: null }
        let id: string

        beforeEach(async () => {
            id = draftOf(await openDraft({ v: 1 })).id
        })

        const later = () => {
            clock.advance(1_000)
            return clock.now()
        }
        const version = async () => (await store.getRevision(id))?.draftVersion as number
        const save = async (editorId: string) =>
            store.saveDraft({
                id,
                document: { by: editorId },
                schemaVersion: 1,
                expectedVersion: await version(),
                editorId,
                now: later()
            })
        const submit = async (by: string) =>
            expect(await store.requestApproval(id, await version(), summary, later(), by)).toBe(true)
        const sendBack = async (rejection: { reason: string; by: string } | null) =>
            expect(await store.rejectApproval(id, await version(), rejection, later())).toBe(true)

        const writes = async () => {
            const row = (await store.getRevision(id)) as RevisionRow
            const { editors, savedAt, savedBy, submittedAt, submittedBy } = row
            return { editors, said: { savedAt, savedBy, submittedAt, submittedBy } }
        }

        /** The row as it was before writes were marked: `editors` in the order of each one's first write. */
        const unmarked = async (editors: string[]) => {
            const { db, provider } = store.authDatabase
            const statement = sql`UPDATE config_revision SET op_token = NULL, editors = ${JSON.stringify(editors)}
                WHERE id = ${id}`
            await (provider === 'pg' ? (db as PgDb).execute(statement) : (db as SqliteDb).run(statement))
        }

        it('is who saved last, at the time of that save', async () => {
            expect(await writes()).toEqual({
                editors: ['alice'],
                said: { ...unsaid, savedAt: clock.now(), savedBy: 'alice' }
            })

            const saved = await save('bob')
            expect(saved).toMatchObject({ savedAt: clock.now(), savedBy: 'bob' })
            expect(await writes()).toEqual({
                editors: ['alice', 'bob'],
                said: { ...unsaid, savedAt: clock.now(), savedBy: 'bob' }
            })

            // Who saves again moves to the end, and is there once.
            await save('alice')
            expect(await writes()).toEqual({
                editors: ['bob', 'alice'],
                said: { ...unsaid, savedAt: clock.now(), savedBy: 'alice' }
            })
        })

        it('is who submitted while it waits, and nothing once sent back until it is saved', async () => {
            await save('bob')
            await submit('alice')
            expect(await writes()).toEqual({
                editors: ['bob', 'alice'],
                said: { ...unsaid, submittedAt: clock.now(), submittedBy: 'alice' }
            })

            await sendBack({ reason: 'No', by: 'erin' })
            // Who sends it back did not write it, and may still approve it later.
            expect(await writes()).toEqual({ editors: ['bob', 'alice'], said: unsaid })

            await save('bob')
            expect((await writes()).said).toEqual({ ...unsaid, savedAt: clock.now(), savedBy: 'bob' })

            await submit('bob')
            await sendBack(null)
            // A withdrawal leaves no rejection, and saves nothing either.
            expect((await writes()).said).toEqual(unsaid)
        })

        it('is left unsaid for a row written before writes were marked, unless it is as it was opened', async () => {
            await unmarked(['alice'])
            expect((await writes()).said).toMatchObject({ savedBy: 'alice' })

            await unmarked(['alice', 'bob'])
            expect((await writes()).said).toMatchObject({ savedAt: expect.any(Date), savedBy: null })

            // The next write puts the order right from there on.
            await save('alice')
            expect(await writes()).toMatchObject({ editors: ['bob', 'alice'], said: { savedBy: 'alice' } })
        })

        /** A write by a server that predates the mark, which leaves `op_token` as it finds it. */
        const older = async (change: 'save' | 'submit' | 'reject') => {
            const at = later()
            const { db, provider } = store.authDatabase
            const time = provider === 'pg' ? sql`${at.toISOString()}::timestamptz` : sql`${at.toISOString()}`
            const rejection = JSON.stringify({ reason: 'No', by: 'erin', at: at.toISOString() })
            const set = {
                save: sql`draft_version = draft_version + 1, updated_at = ${time}`,
                submit: sql`status = 'pending_approval', rejection = NULL, updated_at = ${time}`,
                reject: sql`status = 'draft', draft_version = draft_version + 1, rejection = ${rejection},
                    updated_at = ${time}`
            }[change]
            const statement = sql`UPDATE config_revision SET ${set} WHERE id = ${id}`
            await (provider === 'pg' ? (db as PgDb).execute(statement) : (db as SqliteDb).run(statement))
        }

        it('takes no word of who wrote from a mark left by an earlier write', async () => {
            await save('bob')
            await older('save')
            // Whoever saved may have been either: the mark is of the save before.
            expect((await writes()).said).toEqual({ ...unsaid, savedAt: clock.now() })

            await save('alice')
            await older('submit')
            expect((await writes()).said).toEqual({ ...unsaid, submittedAt: clock.now() })

            // The next write of a server that marks is believed again.
            await sendBack(null)
            await save('bob')
            expect((await writes()).said).toEqual({ ...unsaid, savedAt: clock.now(), savedBy: 'bob' })
        })

        it('reads a rejection or a save by an earlier server for what it is, whatever mark is left', async () => {
            await save('bob')
            await submit('alice')
            await older('reject')
            expect((await writes()).said).toEqual(unsaid)

            await save('bob')
            await submit('alice')
            await sendBack(null)
            await older('save')
            // The mark says sent back, and the row has been saved since.
            expect((await writes()).said).toEqual({ ...unsaid, savedAt: clock.now() })
        })

        // Postgres has one step here too: its row has always been taken from the UPDATE.
        describe.runIf(_name !== 'postgres')('a write that lands as the save does', () => {
            it.each([
                ['submits', `status = 'pending_approval', requires_approval = 1, change_summary = '{}'`],
                [
                    'saves again and submits',
                    `status = 'pending_approval', requires_approval = 1, change_summary = '{}',
                        draft_version = 3, document = '{}', editors = '["alice","bob","carol"]'`
                ]
            ])('is no part of its answer, when it %s', async (_case, set) => {
                // A trigger's changes are not in what RETURNING gives, and are in what a later read gives.
                const db = store.authDatabase.db as SqliteDb
                await db.run(
                    sql.raw(`CREATE TRIGGER followed AFTER UPDATE OF document ON config_revision
                        WHEN NEW.id = '${id}' AND NEW.draft_version = 2
                        BEGIN UPDATE config_revision SET ${set} WHERE id = NEW.id; END`)
                )

                try {
                    expect(await save('bob')).toMatchObject({
                        status: 'draft',
                        draftVersion: 2,
                        document: { by: 'bob' },
                        editors: ['alice', 'bob'],
                        changeSummary: null,
                        requiresApproval: false,
                        savedAt: clock.now(),
                        savedBy: 'bob',
                        submittedAt: null,
                        submittedBy: null
                    })
                    expect((await store.getRevision(id))?.status).toBe('pending_approval')
                } finally {
                    // The D1 harness keeps its schema from one test to the next.
                    await db.run(sql`DROP TRIGGER followed`)
                }
            })
        })

        it('names nobody for one listed name alone, where another may have written the row', async () => {
            // The migration that added `editors` wrote the author there, whoever had saved since.
            await save('bob')
            await unmarked(['alice'])
            expect((await writes()).said).toEqual({ ...unsaid, savedAt: clock.now() })

            // A submission raises no version: the author need not have made it.
            const [other, opened] = [ids.next(), ids.next()]
            await store.createProject({
                id: other,
                orgId: org,
                slug: `o-${other.slice(-6)}`,
                name: 'Other',
                now: clock.now(),
                draft: { id: opened, document: {}, schemaVersion: SCHEMA_VERSION, authorId: 'alice' }
            })
            expect(await store.requestApproval(opened, 1, summary, later(), 'bob')).toBe(true)
            id = opened
            await unmarked(['alice'])
            expect((await writes()).said).toEqual({ ...unsaid, submittedAt: clock.now() })
        })

        it('leaves unsaid who submitted such a row, and that a rejected one was saved then', async () => {
            await save('bob')
            await submit('alice')
            await unmarked(['alice', 'bob'])
            expect((await writes()).said).toEqual({ ...unsaid, submittedAt: clock.now() })

            await sendBack({ reason: 'No', by: 'erin' })
            await unmarked(['alice', 'bob'])
            expect((await writes()).said).toEqual(unsaid)
        })
    })

    it('lets only one of many simultaneous editors open the draft', async () => {
        const results = await Promise.all(Array.from({ length: 5 }, () => openDraft()))
        const ids = new Set(results.map((result) => draftOf(result).id))
        expect(results.filter((result) => result.created)).toHaveLength(1)
        expect(ids.size).toBe(1)
    })

    it('publishes a draft: numbers it, moves the pointer, mirrors the project and writes projections', async () => {
        const document = doc({ name: 'Shop web' })
        const id = await publishDocument(document)
        const config = parse(document)

        expect(await store.getProject(projectId)).toMatchObject({
            publishedRevisionId: id,
            revisionSeq: 1,
            name: 'Shop web',
            slug: config.project.slug
        })

        const published = await store.getPublished(projectId)
        expect(published).toMatchObject({
            id,
            number: 1,
            status: 'published',
            publishedBy: 'alice',
            baseRevisionId: null
        })
        expect(published?.document).toEqual(config)
        expect(published?.documentHash).toBe(await documentHash(config))
        expect(published?.publishedAt).toEqual(clock.now())
        expect(published?.changeSummary).toMatchObject({ touchesProtected: true })

        const { rules: _rules, secretRefs: _secrets, ...expected } = projectConfig(config)
        const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path)
        expect(await store.readProjections(projectId)).toEqual({
            ...expected,
            connectionUsages: expected.connectionUsages.sort(byPath),
            revisionIds: [id]
        })
        expect(await store.getOpenRevision(projectId)).toBeUndefined()
    })

    it('replaces the read model and supersedes the old revision on the next publish', async () => {
        const first = await publishDocument(doc({ actions: ['deploy', 'rollback'] }))
        const second = await publishDocument(doc({ envs: ['production'], actions: ['deploy'] }))

        expect((await store.getRevision(first))?.status).toBe('superseded')
        expect((await store.getRevision(second))?.baseRevisionId).toBe(first)
        expect(
            (await store.listRevisions(projectId)).map((revision) => [revision.number, revision.status])
        ).toEqual([
            [2, 'published'],
            [1, 'superseded']
        ])

        const projections = await store.readProjections(projectId)
        expect(projections.actions.map((action) => [action.actionId, action.environmentIds])).toEqual([
            ['deploy', ['production']]
        ])
        expect(projections.environments.map((env) => env.environmentId)).toEqual(['production'])
        expect(projections.revisionIds).toEqual([second])
    })

    it('pages only scoped published revision metadata, without draft content', async () => {
        const first = await publishDocument(doc({ name: 'One' }))
        const second = await publishDocument(doc({ name: 'Two' }))
        const open = await store.openDraft({
            id: ids.next(),
            orgId: org,
            projectId,
            baseRevisionId: second,
            document: doc({ name: 'Unpublished' }),
            schemaVersion: SCHEMA_VERSION,
            authorId: 'editor',
            now: clock.now()
        })
        expect(open.created).toBe(true)
        expect(await store.pageRevisionHistory({ orgId: org }, projectId, { limit: 1 })).toEqual([
            { id: second, number: 2, status: 'published', publishedAt: clock.now() }
        ])
        expect(await store.pageRevisionHistory({ orgId: org }, projectId, { limit: 1, before: 2 })).toEqual([
            { id: first, number: 1, status: 'superseded', publishedAt: clock.now() }
        ])
        expect(await store.pageRevisionHistory({ orgId: org }, projectId, { limit: 1, before: 1 })).toEqual(
            []
        )
        expect(
            await store.pageRevisionHistory({ orgId: org.toUpperCase() }, projectId.toUpperCase(), {
                limit: 1
            })
        ).toEqual([{ id: second, number: 2, status: 'published', publishedAt: clock.now() }])
        expect(await store.pageRevisionHistory({ orgId: ids.next() }, projectId, { limit: 1 })).toEqual([])
        expect(await store.pageRevisionHistory({ orgId: 'invalid' }, projectId, { limit: 1 })).toEqual([])
    })

    it.runIf(_name !== 'postgres')('omits history entries whose stored owner differs by case', async () => {
        const valid = await publishDocument(doc({ name: 'One' }))
        const invalid = await publishDocument(doc({ name: 'Two' }))
        const statement = sql`UPDATE config_revision SET org_id = ${org.toUpperCase()} WHERE id = ${invalid}`
        await (store.authDatabase.db as { run(query: typeof statement): unknown }).run(statement)
        const scope = { orgId: org }
        const page = { limit: 1, exactIds: true }
        expect(await store.pageRevisionHistory(scope, projectId, page)).toEqual([
            { id: valid, number: 1, status: 'superseded', publishedAt: clock.now() }
        ])
        expect(await store.pageRevisionHistory({ orgId: org.toUpperCase() }, projectId, page)).toEqual([])
        expect(await store.getRevision(valid, { ...scope, projectId, exactId: true })).toBeDefined()
        expect(await store.getRevision(invalid, { ...scope, projectId, exactId: true })).toBeUndefined()
    })

    it('reads revisions only within the organization and project when a scope is supplied', async () => {
        const revision = await publishDocument(doc())
        expect(await store.getRevision(revision, { orgId: org, projectId })).toMatchObject({ id: revision })
        expect(await store.getRevision(revision, { orgId: ids.next(), projectId })).toBeUndefined()
        const anotherProject = ids.next()
        await store.createProject({
            id: anotherProject,
            orgId: org,
            slug: `other-${anotherProject.slice(-6)}`,
            name: 'Other',
            now: clock.now()
        })
        expect(await store.getRevision(revision, { orgId: org, projectId: anotherProject })).toBeUndefined()
        expect(await store.getRevision(revision, { orgId: 'invalid', projectId })).toBeUndefined()
        expect(await store.getRevision('invalid', { orgId: org, projectId })).toBeUndefined()
        expect(await store.getRevision(revision, null as never)).toBeUndefined()
    })

    it('compares stored keys exactly only when requested on SQLite and D1', async () => {
        const casefulId = () => `A${ids.next().slice(1).toUpperCase()}`
        const mixedOrg = casefulId()
        const mixedProject = casefulId()
        const mixedRevision = casefulId()
        await store.createProject({
            id: mixedProject,
            orgId: mixedOrg,
            slug: 'mixed-case',
            name: 'Mixed case',
            now: clock.now(),
            draft: {
                id: mixedRevision,
                document: doc(),
                schemaVersion: SCHEMA_VERSION,
                authorId: 'editor'
            }
        })
        expect(
            await store.getRevision(mixedRevision.toLowerCase(), {
                orgId: mixedOrg.toLowerCase(),
                projectId: mixedProject.toLowerCase()
            })
        ).toMatchObject({ status: 'draft' })
        const exactScope = { orgId: mixedOrg, projectId: mixedProject, exactId: true }
        expect(await store.getRevision(mixedRevision, exactScope)).toMatchObject({ status: 'draft' })
        for (const [id, scope] of [
            [mixedRevision.toLowerCase(), exactScope],
            [mixedRevision, { ...exactScope, orgId: mixedOrg.toLowerCase() }],
            [mixedRevision, { ...exactScope, projectId: mixedProject.toLowerCase() }]
        ] as const) {
            const revision = await store.getRevision(id, scope)
            if (_name === 'postgres') expect(revision).toMatchObject({ status: 'draft' })
            else expect(revision).toBeUndefined()
        }
        if (_name !== 'postgres') {
            const statement = sql`UPDATE project SET org_id = ${mixedOrg.toLowerCase()} WHERE id = ${mixedProject}`
            await (store.authDatabase.db as { run(query: typeof statement): unknown }).run(statement)
            expect(await store.getRevision(mixedRevision, exactScope)).toBeUndefined()
        }
    })

    it('does not trust a revision organization that disagrees with the project owner', async () => {
        const otherOrg = ids.next()
        const draft = draftOf(await openDraft())
        // Seed an inconsistent legacy row directly; current draft creation must not make one.
        const statement = sql`UPDATE config_revision SET org_id = ${otherOrg} WHERE id = ${draft.id}`
        if (_name === 'postgres') {
            await (store.authDatabase.db as { execute(query: typeof statement): Promise<unknown> }).execute(
                statement
            )
        } else {
            await (store.authDatabase.db as { run(query: typeof statement): unknown }).run(statement)
        }
        expect(await store.getRevision(draft.id)).toBeDefined()
        expect(await store.getRevision(draft.id, { orgId: org, projectId })).toBeUndefined()
        expect(await store.getRevision(draft.id, { orgId: otherOrg, projectId })).toBeUndefined()
        expect(
            await store.getRevision(draft.id, { orgId: otherOrg, projectId, exactId: true })
        ).toBeUndefined()
    })

    it('reverts by publishing an old document again as a new revision', async () => {
        await publishDocument(doc({ name: 'One' }))
        await publishDocument(doc({ name: 'Two' }))
        const [, oldest] = await store.listRevisions(projectId)

        await publishDocument(oldest?.document)

        expect(await store.getPublished(projectId)).toMatchObject({
            number: 3,
            document: { project: { name: 'One' } }
        })
    })

    it('refuses a stale publish and leaves everything as it was', async () => {
        const opened = await openDraft(doc())
        const draft = draftOf(opened)
        await store.saveDraft({
            id: draft.id,
            document: doc(),
            schemaVersion: 1,
            expectedVersion: 1,
            editorId: 'alice',
            now: clock.now()
        })

        expect(await store.publish(await publishInput(draft.id, 1, doc()))).toEqual({
            published: false,
            reason: 'stale'
        })
        expect(await store.publish(await publishInput(ids.next(), 1, doc()))).toEqual({
            published: false,
            reason: 'not_found'
        })
        expect(await store.getProject(projectId)).toMatchObject({ publishedRevisionId: null, revisionSeq: 0 })
        expect((await store.readProjections(projectId)).actions).toEqual([])

        expect(await store.publish(await publishInput(draft.id, 2, doc()))).toEqual({
            published: true,
            number: 1
        })
        expect(await store.publish(await publishInput(draft.id, 2, doc()))).toEqual({
            published: false,
            reason: 'stale'
        })
    })

    it('lets exactly one of many simultaneous publishes of a draft win', async () => {
        const opened = await openDraft(doc())
        const draft = draftOf(opened)
        const input = await publishInput(draft.id, 1, doc())

        const results = await Promise.all(Array.from({ length: 5 }, () => store.publish(input)))

        expect(results.filter((result) => result.published)).toEqual([{ published: true, number: 1 }])
        expect(results.filter((result) => !result.published)).toEqual(
            Array(4).fill({ published: false, reason: 'stale' })
        )
        expect(await store.getProject(projectId)).toMatchObject({
            revisionSeq: 1,
            publishedRevisionId: draft.id
        })
        expect((await store.readProjections(projectId)).actions).toHaveLength(1)
    })

    it('publishes only from the revision state the caller authorized', async () => {
        const draft = draftOf(await openDraft(doc()))
        const input = await publishInput(draft.id, 1, doc())
        expect(await store.publish({ ...input, expectedStatus: 'pending_approval' })).toEqual({
            published: false,
            reason: 'stale'
        })
        expect(await store.requestApproval(draft.id, 1, input.changeSummary, clock.now(), 'alice')).toBe(true)
        expect(await store.publish(input)).toEqual({ published: false, reason: 'stale' })
        expect(await store.getRevision(draft.id)).toMatchObject({
            status: 'pending_approval',
            draftVersion: 1
        })
        expect(await store.getPublished(projectId)).toBeUndefined()
        expect(await store.readProjections(projectId)).toMatchObject({ actions: [], revisionIds: [] })
        expect(await store.publish({ ...input, expectedStatus: 'pending_approval' })).toEqual({
            published: true,
            number: 1
        })
    })

    it('holds edits while a revision awaits approval, then publishes or returns it', async () => {
        const opened = await openDraft(doc())
        const draft = draftOf(opened)
        const summary = { added: 1, removed: 0, changed: 0, touchesProtected: true }

        expect(await store.requestApproval(draft.id, 1, summary, clock.now(), 'dave')).toBe(true)
        expect((await store.getRevision(draft.id))?.editors).toEqual(['alice', 'dave'])
        expect(
            await store.saveDraft({
                id: draft.id,
                document: {},
                schemaVersion: 1,
                expectedVersion: 1,
                editorId: 'alice',
                now: clock.now()
            })
        ).toBeUndefined()
        expect(await openDraft()).toMatchObject({
            created: false,
            existing: { id: draft.id, status: 'pending_approval', requiresApproval: true }
        })

        // Only the version the rejecter reviewed; the reason stays with the draft, the old summary does not.
        expect(await store.rejectApproval(draft.id, 2, { reason: 'No', by: 'erin' }, clock.now())).toBe(false)
        expect(
            await store.rejectApproval(
                draft.id.toUpperCase(),
                1,
                { reason: 'Two approvals', by: 'erin' },
                clock.now()
            )
        ).toBe(true)
        expect(await store.getRevision(draft.id)).toMatchObject({
            status: 'draft',
            draftVersion: 2,
            rejection: { reason: 'Two approvals', by: 'erin', at: clock.now() },
            changeSummary: null,
            requiresApproval: false
        })

        expect(await store.requestApproval(draft.id, 2, summary, clock.now(), 'dave')).toBe(true)
        expect(await store.getRevision(draft.id)).toMatchObject({
            editors: ['alice', 'dave'],
            rejection: null
        })

        // Withdrawn by its author: back to draft with no rejection to show.
        expect(await store.rejectApproval(draft.id, 2, null, clock.now())).toBe(true)
        expect(await store.getRevision(draft.id)).toMatchObject({
            status: 'draft',
            draftVersion: 3,
            rejection: null
        })
        expect(await store.rejectApproval(draft.id, 3, { reason: 'Later', by: 'erin' }, clock.now())).toBe(
            false
        )
        expect(await store.requestApproval(draft.id, 3, summary, clock.now(), 'dave')).toBe(true)
        expect(await store.rejectApproval(draft.id, 3, { reason: 'Stale', by: 'erin' }, clock.now())).toBe(
            true
        )

        // Ids in capitals reach the same revision on every dialect; published straight from the draft it came
        // back as, it no longer carries that rejection.
        expect(await store.publish(await publishInput(draft.id.toUpperCase(), 4, doc()))).toEqual({
            published: true,
            number: 1
        })
        expect((await store.getRevision(draft.id))?.rejection).toBeNull()
    })

    it('lets a discarded draft make way for a new one', async () => {
        const opened = await openDraft()
        const draft = draftOf(opened)

        // An id in capitals is the same revision on every dialect.
        expect((await store.getRevision(draft.id.toUpperCase()))?.id).toBe(draft.id)

        // A save made since the caller looked is not thrown away.
        await store.saveDraft({
            id: draft.id,
            document: { v: 2 },
            schemaVersion: 1,
            expectedVersion: 1,
            editorId: 'bob',
            now: clock.now()
        })
        expect(await store.discardDraft(draft.id, 1, clock.now())).toBe(false)
        expect(await store.discardDraft(draft.id, 2, clock.now())).toBe(true)
        expect(await store.discardDraft(draft.id, 2, clock.now())).toBe(false)
        expect(await openDraft()).toMatchObject({ created: true })
    })

    it('refuses a slug another project in the organization uses', async () => {
        const other = ids.next()
        await store.createProject({
            id: other,
            orgId: org,
            slug: `taken-${other.slice(-6)}`,
            name: 'Other',
            now: clock.now()
        })
        const opened = await openDraft()
        const draft = draftOf(opened)

        expect(
            await store.publish(
                await publishInput(draft.id, 1, documentOf({ slug: `taken-${other.slice(-6)}` }))
            )
        ).toEqual({
            published: false,
            reason: 'slug_taken'
        })
        expect((await store.getRevision(draft.id))?.status).toBe('draft')
    })

    it('lists the organization’s projects with a channel of a connection to a space', async () => {
        const [chat, other, tail] = [ids.next(), ids.next(), ids.next().slice(-6)]

        for (const id of [chat, other]) {
            await store.createConnection({
                id,
                orgId: org,
                kind: 'google_chat',
                name: `Chat ${id}`,
                config: {},
                connectorVersion: '0.0.0',
                createdBy: ids.next(),
                now: clock.now(),
                secrets: []
            })
        }

        /** A project that posts to these spaces through `connection`. */
        const posting = async (slug: string, targets: string[], connection = chat) => {
            projectId = ids.next()
            await store.createProject({ id: projectId, orgId: org, slug, name: slug, now: clock.now() })
            await publishDocument({
                ...documentOf({ slug }),
                channels: targets.map((target, at) => ({
                    id: at === 0 ? 'releases' : `more-${at}`,
                    kind: 'google_chat',
                    connection,
                    target
                }))
            })
        }

        await posting(`b-${tail}`, ['spaces/A', 'spaces/A'])
        await posting(`a-${tail}`, ['spaces/B', 'spaces/A'])
        await posting(`c-${tail}`, ['spaces/B'])
        await posting(`d-${tail}`, ['spaces/A'], other)

        const listed = async (orgId: string, target: string, limit = 10, connectionId = chat) =>
            (await store.listProjectsByChannel(orgId, { connectionId, target }, limit)).map((p) => p.slug)

        expect(await listed(org, 'spaces/A')).toEqual([`a-${tail}`, `b-${tail}`])
        expect(await listed(org, 'spaces/A', 1)).toEqual([`a-${tail}`])
        expect(await listed(org, 'spaces/A', 10, other)).toEqual([`d-${tail}`])
        expect(await listed(org, 'spaces/Z')).toEqual([])
        const first = await store.findProject(org, `a-${tail}`)
        await store.setProjectArchived(org, first?.id ?? '', true, clock.now())
        expect(await listed(org, 'spaces/A', 1)).toEqual([`b-${tail}`])
        expect(await listed(ids.next(), 'spaces/A')).toEqual([])
        expect(await listed('not-an-id', 'spaces/A')).toEqual([])
    })

    it('lists the channels that send through a connection, but those of archived projects', async () => {
        const [chat, other, tail] = [ids.next(), ids.next(), ids.next().slice(-6)]

        for (const id of [chat, other]) {
            await store.createConnection({
                id,
                orgId: org,
                kind: 'google_chat',
                name: `Chat ${id}`,
                config: {},
                connectorVersion: '0.0.0',
                createdBy: ids.next(),
                now: clock.now(),
                secrets: []
            })
        }

        const posting = async (slug: string, connection = chat) => {
            projectId = ids.next()
            await store.createProject({ id: projectId, orgId: org, slug, name: slug, now: clock.now() })
            await publishDocument({
                ...documentOf({ slug }),
                channels: [
                    { id: 'releases', kind: 'google_chat', connection, target: 'spaces/A' },
                    { id: 'hook', kind: 'google_chat', connection, target: 'HOOK', mode: 'webhook' }
                ]
            })
        }

        await posting(`b-${tail}`)
        await posting(`a-${tail}`)
        await posting(`c-${tail}`, other)

        const listed = async (orgId: string, limit = 10, connectionId = chat) =>
            (await store.connectionChannels({ orgId }, connectionId, limit)).map(
                ({ projectSlug, channelId, mode, target }) => `${projectSlug}/${channelId} ${mode} ${target}`
            )
        const of = (project: string) => [
            `${project}-${tail}/hook webhook HOOK`,
            `${project}-${tail}/releases app spaces/A`
        ]

        expect(await listed(org)).toEqual([...of('a'), ...of('b')])
        expect(await listed(org, 3)).toEqual([...of('a'), of('b')[0]])
        expect(await listed(org, 10, chat.toUpperCase())).toEqual([...of('a'), ...of('b')])
        expect(await listed(ids.next())).toEqual([])
        expect(await listed(org, 10, 'not-an-id')).toEqual([])
        const first = await store.findProject(org, `a-${tail}`)
        // Each row says whose it is: a project keeps values of its own.
        const [row] = await store.connectionChannels({ orgId: org }, chat, 1)
        expect(row?.projectId).toBe(first?.id)
        // Of the projects named only, before the limit is counted.
        const second = await store.findProject(org, `b-${tail}`)
        const theirs = async (projectIds: string[]) =>
            (await store.connectionChannels({ orgId: org }, chat, 2, projectIds)).map(
                (row) => row.projectSlug
            )
        expect(await theirs([second?.id.toUpperCase() ?? ''])).toEqual([`b-${tail}`, `b-${tail}`])
        expect(await theirs([first?.id ?? '', second?.id ?? ''])).toEqual([`a-${tail}`, `a-${tail}`])
        expect(await theirs([])).toEqual([])
        await store.setProjectArchived(org, first?.id ?? '', true, clock.now())
        expect(await listed(org)).toEqual(of('b'))
    })

    it('rolls the whole publish back when one projection row fails', async () => {
        const opened = await openDraft()
        const draft = draftOf(opened)
        const input = await publishInput(draft.id, 1, doc())
        input.projections.channels = [
            { channelId: 'x', kind: 'slack', connectionId: null, target: 'C1', mode: 'smoke' as 'app' }
        ]

        await expect(store.publish(input)).rejects.toThrow()

        expect(await store.getRevision(draft.id)).toMatchObject({ status: 'draft', number: null })
        expect(await store.getProject(projectId)).toMatchObject({ publishedRevisionId: null, revisionSeq: 0 })
        expect((await store.readProjections(projectId)).environments).toEqual([])
    })

    it('stores large read models in one statement per table (D1 allows 100 parameters)', async () => {
        const actions = Array.from({ length: 50 }, (_, index) => `a${index}`)
        const envs = Array.from({ length: 20 }, (_, index) => `e${index}`)
        await publishDocument(doc({ envs, actions }))

        const projections = await store.readProjections(projectId)
        expect(projections.actions).toHaveLength(50)
        expect(projections.environments).toHaveLength(20)
        expect(projections.connectionUsages).toHaveLength(51)
        expect(projections.actions[49]?.environmentIds).toHaveLength(20)
    })

    it('finds where a connection is used', async () => {
        await publishDocument(doc({ actions: ['deploy'] }))
        const usages = await store.connectionUsages({ orgId: org }, GITHUB)
        expect(usages.filter((usage) => usage.projectId === projectId).map((usage) => usage.path)).toEqual(
            expect.arrayContaining(['sources[repo].connection', 'actions[deploy].executor.connection'])
        )
        // An id in capitals is the same id, as on Postgres.
        expect(await store.connectionUsages({ orgId: org }, GITHUB.toUpperCase())).toEqual(usages)
        // Another organization sees none of them.
        expect(await store.connectionUsages({ orgId: ids.next() }, GITHUB)).toEqual([])
        // At most as many as asked, in a stable order.
        expect(await store.connectionUsages({ orgId: org }, GITHUB, 1)).toEqual([usages[0]])
    })

    it('refuses a draft built from a revision that is no longer published', async () => {
        const first = await publishDocument(doc({ name: 'One' }))
        const staleCopy = (await store.getPublished(projectId))?.document

        await publishDocument(doc({ name: 'Two' }))
        const second = (await store.getProject(projectId))?.publishedRevisionId

        expect(await openDraft(staleCopy, first)).toEqual({
            created: false,
            reason: 'rebase',
            publishedRevisionId: second
        })
        expect(await store.getOpenRevision(projectId)).toBeUndefined()
        expect(await openDraft(doc({ name: 'Three' }), second)).toMatchObject({
            created: true,
            draft: { baseRevisionId: second }
        })
    })

    it('answers slug_taken when two projects publish the same slug at once', async () => {
        const other = ids.next()
        await store.createProject({
            id: other,
            orgId: org,
            slug: `o-${other.slice(-6)}`,
            name: 'Other',
            now: clock.now()
        })
        const slug = `same-${projectId.slice(-6)}`
        const mine = draftOf(await openDraft())
        const theirs = draftOf(
            await store.openDraft({
                id: ids.next(),
                orgId: org,
                projectId: other,
                document: {},
                baseRevisionId: null,
                schemaVersion: SCHEMA_VERSION,
                authorId: 'bob',
                now: clock.now()
            })
        )

        const results = await Promise.all([
            store.publish(await publishInput(mine.id, 1, documentOf({ slug }))),
            store.publish(await publishInput(theirs.id, 1, documentOf({ slug })))
        ])

        expect(results.filter((result) => result.published)).toHaveLength(1)
        expect(results.filter((result) => !result.published)).toEqual([
            { published: false, reason: 'slug_taken' }
        ])
    })

    it('treats ids that are not UUIDs as not found on every dialect', async () => {
        expect(await store.getRevision('abc')).toBeUndefined()
        expect(await store.getProject('abc')).toBeUndefined()
        expect(await store.getOpenRevision('abc')).toBeUndefined()
        expect(await store.getPublished('abc')).toBeUndefined()
        expect(await store.listRevisions('abc')).toEqual([])
        expect(await store.connectionUsages({ orgId: org }, 'abc')).toEqual([])
        expect((await store.readProjections('abc')).actions).toEqual([])
        expect(
            await store.saveDraft({
                id: 'abc',
                document: {},
                schemaVersion: 1,
                expectedVersion: 1,
                editorId: 'alice',
                now: clock.now()
            })
        ).toBeUndefined()
        expect(await store.discardDraft('abc', 1, clock.now())).toBe(false)
        expect(await store.rejectApproval('abc', 1, { reason: 'x', by: 'erin' }, clock.now())).toBe(false)
        expect(await store.publish(await publishInput('abc', 1, doc()))).toEqual({
            published: false,
            reason: 'not_found'
        })
        await expect(
            store.openDraft({
                id: ids.next(),
                orgId: org,
                projectId: 'abc',
                document: {},
                baseRevisionId: null,
                schemaVersion: 1,
                authorId: 'a',
                now: clock.now()
            })
        ).rejects.toThrow(/does not exist/)
    })
})
