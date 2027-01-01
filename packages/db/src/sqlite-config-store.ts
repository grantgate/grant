// SPDX-License-Identifier: Apache-2.0
// ConfigStore on SQLite and D1. Publishing is one atomic group (a transaction, or batch() on D1): the
// first statement decides the winner by moving the draft to `published` with this call's op token, and
// every later statement only acts while that token is on the row (.plan/10 §12.2). Projection rows travel
// as one JSON parameter expanded with json_each, because D1 allows 100 bound parameters per statement.

import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, type SQL, sql } from 'drizzle-orm'
import {
    CLOCK_SKEW_SECONDS,
    type ConfigStore,
    changedRunTargets,
    draftMark,
    isMissingConnection,
    isSlugClash,
    isUuid,
    type NewProject,
    type OpenDraft,
    openedDraftView,
    type ProjectEnvironmentRow,
    type ProjectRow,
    type PublishResult,
    type PublishRevision,
    type RevisionRow,
    type SaveDraft,
    type StoredProjections,
    sameId,
    writesOf
} from './config-store.ts'
import {
    configRevision,
    project,
    projectAction,
    projectChannel,
    projectConnectionUsage,
    projectEnvironment,
    projectReleaseType
} from './schema/sqlite.ts'
import { sqliteRedraws } from './sqlite-card-message-store.ts'
import { sqliteIsMember } from './sqlite-member-writes.ts'
import { expireApprovals, type SqliteDriver, type Statement } from './sqlite-store.ts'

const iso = (date: Date) => date.toISOString()

const rejectionOf = ({ reason, by, at }: { reason: string; by: string; at: string }) => ({
    reason,
    by,
    at: new Date(at)
})

/** The revision's editors with `id` once, at the end. */
const withEditor = (id: string) =>
    sql`json_insert((SELECT json_group_array(value) FROM
        (SELECT value FROM json_each(editors) WHERE value <> ${id} ORDER BY key)), '$[#]', ${id})`
const json = (value: unknown) => JSON.stringify(value)

type RevisionRecord = typeof configRevision.$inferSelect

const toRevision = (row: RevisionRecord): RevisionRow => {
    const editors = JSON.parse(row.editors) as string[]
    const rejection = row.rejection ? rejectionOf(JSON.parse(row.rejection)) : null
    const updatedAt = new Date(row.updatedAt)

    return {
        id: row.id,
        projectId: row.projectId,
        number: row.number,
        status: row.status as RevisionRow['status'],
        schemaVersion: row.schemaVersion,
        document: JSON.parse(row.document),
        documentHash: row.documentHash,
        baseRevisionId: row.baseRevisionId,
        draftVersion: row.draftVersion,
        changeSummary: row.changeSummary ? JSON.parse(row.changeSummary) : null,
        requiresApproval: row.requiresApproval,
        authorId: row.authorId,
        editors,
        ...writesOf({ ...row, editors, rejection, updatedAt }),
        rejection,
        publishedBy: row.publishedBy,
        publishedAt: row.publishedAt ? new Date(row.publishedAt) : null
    }
}

/** Projection tables and the JSON field each column comes from. */
const PROJECTIONS = [
    {
        table: 'project_environment',
        rows: (p: PublishRevision['projections']) => p.environments,
        columns: {
            environment_id: 'environmentId',
            name: 'name',
            order_index: 'orderIndex',
            color: 'color',
            protected: 'protected'
        }
    },
    {
        table: 'project_release_type',
        rows: (p: PublishRevision['projections']) => p.releaseTypes,
        columns: {
            release_type_id: 'releaseTypeId',
            name: 'name',
            source_kinds: 'sourceKinds',
            tag_pattern: 'tagPattern',
            tag_syntax: 'tagSyntax',
            version_scheme: 'versionScheme'
        }
    },
    {
        table: 'project_action',
        rows: (p: PublishRevision['projections']) => p.actions,
        columns: {
            action_id: 'actionId',
            label: 'label',
            style: 'style',
            order_index: 'orderIndex',
            executor_kind: 'executorKind',
            connection_id: 'connectionId',
            environment_ids: 'environmentIds',
            release_type_ids: 'releaseTypeIds',
            lock_scope: 'lockScope',
            lock_group: 'lockGroup'
        }
    },
    {
        table: 'project_channel',
        rows: (p: PublishRevision['projections']) => p.channels,
        columns: {
            channel_id: 'channelId',
            kind: 'kind',
            connection_id: 'connectionId',
            target: 'target',
            mode: 'mode'
        }
    },
    {
        table: 'project_connection_usage',
        rows: (p: PublishRevision['projections']) => p.connectionUsages,
        columns: { connection_id: 'connectionId', path: 'path' }
    }
] as const

const environmentColumns = {
    projectId: projectEnvironment.projectId,
    id: projectEnvironment.environmentId,
    name: projectEnvironment.name,
    color: projectEnvironment.color,
    protected: projectEnvironment.protected
}

export function createSqliteConfigStore(driver: SqliteDriver): ConfigStore {
    const { db } = driver

    const getRevision = async (id: string, scope?: Parameters<ConfigStore['getRevision']>[1]) => {
        if (
            scope !== undefined &&
            (!scope || !isUuid(id) || !isUuid(scope.orgId) || !isUuid(scope.projectId))
        )
            return undefined
        // An exact lookup compares stored keys without redirecting a case-distinct SQLite ID.
        const filter = scope?.exactId
            ? and(
                  eq(configRevision.id, id),
                  eq(configRevision.orgId, scope.orgId),
                  eq(configRevision.projectId, scope.projectId),
                  sql`exists (select 1 from ${project} where ${project.id} = ${scope.projectId} and ${project.orgId} = ${scope.orgId})`
              )
            : scope
              ? and(
                    sql`lower(${configRevision.id}) = ${sameId(id)}`,
                    sql`lower(${configRevision.orgId}) = ${sameId(scope.orgId)}`,
                    sql`lower(${configRevision.projectId}) = ${sameId(scope.projectId)}`,
                    sql`exists (select 1 from ${project} where lower(${project.id}) = ${sameId(scope.projectId)} and lower(${project.orgId}) = ${sameId(scope.orgId)})`
                )
              : eq(configRevision.id, sameId(id))
        const [row] = await db.select().from(configRevision).where(filter).limit(1)
        return row ? toRevision(row) : undefined
    }

    const projectColumns = {
        id: project.id,
        orgId: project.orgId,
        slug: project.slug,
        name: project.name,
        publishedRevisionId: project.publishedRevisionId,
        revisionSeq: project.revisionSeq,
        archived: sql<boolean>`${project.archivedAt} IS NOT NULL`.mapWith(Boolean)
    }

    const getProject = async (id: string): Promise<ProjectRow | undefined> => {
        const [row] = await db.select(projectColumns).from(project).where(eq(project.id, id)).limit(1)
        return row
    }

    const getOpenRevision = async (projectId: string) => {
        const [row] = await db
            .select()
            .from(configRevision)
            .where(
                and(
                    eq(configRevision.projectId, projectId),
                    inArray(configRevision.status, ['draft', 'pending_approval'])
                )
            )
            .limit(1)
        return row ? toRevision(row) : undefined
    }

    /** Why a publish did not win. */
    async function explain(input: PublishRevision): Promise<PublishResult> {
        const revision = await getRevision(input.id)

        if (!revision) {
            return { published: false, reason: 'not_found' }
        }

        if (revision.status !== input.expectedStatus || revision.draftVersion !== input.expectedVersion) {
            return { published: false, reason: 'stale' }
        }

        const current = await getProject(revision.projectId)
        return {
            published: false,
            reason: current?.publishedRevisionId === revision.baseRevisionId ? 'stale' : 'rebase'
        }
    }

    return {
        async createProject({ id, orgId, slug, name, now, createdBy, draft, admin }: NewProject) {
            const at = iso(now)
            // Removed since the request was checked: they create nothing, and no role waits for them.
            const theirs = [createdBy, admin?.userId].reduce<SQL>(
                (all, userId) =>
                    userId === undefined ? all : sql`${all} AND ${sqliteIsMember(orgId, userId)}`,
                sql`1 = 1`
            )

            const [made] = await driver.atomic([
                (db) =>
                    db.run(sql`
                        INSERT INTO project (id, org_id, slug, name, created_at, updated_at)
                        SELECT ${id}, ${orgId}, ${slug}, ${name}, ${at}, ${at} WHERE ${theirs}`),
                ...(draft
                    ? [
                          ((db) =>
                              db.run(sql`
                                  INSERT INTO config_revision (id, org_id, project_id, status, schema_version, document,
                                                               base_revision_id, draft_version, author_id, editors,
                                                               created_at, updated_at)
                                  SELECT ${draft.id}, ${orgId}, ${id}, 'draft', ${draft.schemaVersion}, ${json(draft.document)},
                                         NULL, 1, ${draft.authorId}, ${json([draft.authorId])}, ${at}, ${at}
                                  WHERE ${theirs}`)) as Statement
                      ]
                    : []),
                ...(admin
                    ? [
                          ((db) =>
                              db.run(sql`
                                  INSERT INTO role_binding (id, org_id, project_id, subject_type, subject_id, role,
                                                            expires_at, created_by, created_at)
                                  SELECT ${admin.bindingId}, ${orgId}, ${id}, 'user', ${admin.userId}, 'project_admin',
                                         NULL, ${admin.userId}, ${at}
                                  WHERE ${theirs}`)) as Statement
                      ]
                    : [])
            ])

            return made === 1
        },

        getProject,

        async listProjects(
            orgId: string,
            { limit, after, unarchived }: { limit: number; after?: string; unarchived?: boolean }
        ) {
            // As on Postgres, which cannot compare U+0000: no slug holds one, so nothing follows it.
            if (after?.includes('\u0000')) {
                return []
            }

            // SQLite compares text byte by byte (BINARY), as Postgres does with COLLATE "C".
            return db
                .select(projectColumns)
                .from(project)
                .where(
                    and(
                        eq(project.orgId, sameId(orgId)),
                        after === undefined ? undefined : gt(project.slug, after),
                        unarchived ? isNull(project.archivedAt) : undefined
                    )
                )
                .orderBy(asc(project.slug))
                .limit(limit)
        },

        async listPendingRevisions({ orgId }) {
            const rows = await db
                .select({
                    revision: {
                        id: configRevision.id,
                        status: configRevision.status,
                        editors: configRevision.editors,
                        rejection: configRevision.rejection,
                        updatedAt: configRevision.updatedAt,
                        opToken: configRevision.opToken,
                        draftVersion: configRevision.draftVersion
                    },
                    project: { id: project.id, slug: project.slug, name: project.name }
                })
                .from(project)
                .innerJoin(configRevision, eq(configRevision.projectId, project.id))
                .where(
                    and(
                        eq(project.orgId, orgId),
                        isNull(project.archivedAt),
                        // As the partial index of open revisions says it, so that it serves this.
                        sql`config_revision.status IN ('draft', 'pending_approval')`,
                        eq(configRevision.status, 'pending_approval')
                    )
                )
                .orderBy(configRevision.updatedAt, configRevision.id)

            return rows.map(({ revision, project }) => {
                const submittedAt = new Date(revision.updatedAt)
                const of = { id: revision.id, project, submittedAt }
                try {
                    const editors = JSON.parse(revision.editors) as unknown
                    if (!Array.isArray(editors)) return { ...of, editors: null, submittedBy: null }
                    const rejection = revision.rejection ? rejectionOf(JSON.parse(revision.rejection)) : null
                    const written = writesOf({ ...revision, editors, rejection, updatedAt: submittedAt })

                    return { ...of, editors: editors as string[], submittedBy: written.submittedBy }
                } catch (error) {
                    // A damaged row, told of so that one does not take the others with it.
                    if (!(error instanceof SyntaxError) && !(error instanceof TypeError)) throw error

                    return { ...of, editors: null, submittedBy: null }
                }
            })
        },

        async listEnvironments({ orgId }, projectIds) {
            const rows: ProjectEnvironmentRow[] = []

            // D1 takes 100 bound values in a query.
            for (let from = 0; from < projectIds.length; from += 90) {
                const ids = projectIds.slice(from, from + 90)
                rows.push(
                    ...(await db
                        .select(environmentColumns)
                        .from(projectEnvironment)
                        .where(
                            and(
                                eq(projectEnvironment.orgId, orgId),
                                inArray(projectEnvironment.projectId, ids)
                            )
                        )
                        .orderBy(projectEnvironment.projectId, projectEnvironment.orderIndex))
                )
            }

            return rows
        },

        async listProjectsByChannel(orgId: string, { connectionId, target }, limit: number) {
            const posting = db
                .select({ id: projectChannel.projectId })
                .from(projectChannel)
                .where(
                    and(
                        eq(projectChannel.connectionId, sameId(connectionId)),
                        eq(projectChannel.target, target)
                    )
                )

            return db
                .select(projectColumns)
                .from(project)
                .where(
                    and(
                        eq(project.orgId, sameId(orgId)),
                        isNull(project.archivedAt),
                        inArray(project.id, posting)
                    )
                )
                .orderBy(asc(project.slug))
                .limit(limit)
        },

        async findProject(orgId: string, ref: string) {
            const [row] = await db
                .select(projectColumns)
                .from(project)
                .where(
                    and(
                        eq(project.orgId, sameId(orgId)),
                        or(eq(project.id, sameId(ref)), eq(project.slug, ref))
                    )
                )
                .limit(1)

            return row
        },

        async renameProject(orgId: string, projectId: string, name: string, now: Date) {
            const [changes] = await driver.atomic([
                (db) =>
                    db
                        .update(project)
                        .set({ name, updatedAt: iso(now) })
                        .where(
                            and(
                                eq(project.orgId, sameId(orgId)),
                                eq(project.id, sameId(projectId)),
                                isNull(project.publishedRevisionId)
                            )
                        )
            ])
            return changes === 1
        },

        async setProjectArchived(
            orgId: string,
            projectId: string,
            archived: boolean,
            now: Date,
            jobSeed: string = crypto.randomUUID()
        ) {
            // Asked before the project says it is restored: it says since when it was archived.
            const written = sql`card_message.org_id = ${sameId(orgId)} AND card_message.project_id = ${sameId(projectId)}
                AND card_message.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', (SELECT archived_at FROM project
                    WHERE id = ${sameId(projectId)} AND org_id = ${sameId(orgId)}), ${`-${CLOCK_SKEW_SECONDS} seconds`})`
            const redraws: Statement[] = archived
                ? []
                : [(db) => db.run(sqliteRedraws(written, jobSeed, now))]
            const changes = await driver.atomic([
                ...redraws,
                (db) =>
                    db
                        .update(project)
                        .set({ archivedAt: archived ? iso(now) : null, updatedAt: iso(now) })
                        .where(
                            and(
                                eq(project.orgId, sameId(orgId)),
                                eq(project.id, sameId(projectId)),
                                archived ? isNull(project.archivedAt) : isNotNull(project.archivedAt)
                            )
                        )
            ])
            return changes.at(-1) === 1
        },

        async openDraft(input: OpenDraft) {
            const at = iso(input.now)
            const [written] = await db.all<{
                id: string
                project_id: string
                base_revision_id: string | null
                document: string
                author_id: string
                schema_version: number
            }>(sql`
                INSERT INTO config_revision (id, org_id, project_id, status, schema_version, document, base_revision_id,
                                             draft_version, author_id, editors, created_at, updated_at)
                SELECT ${input.id}, org_id, id, 'draft', ${input.schemaVersion}, ${json(input.document)},
                       published_revision_id, 1, ${input.authorId}, ${json([input.authorId])}, ${at}, ${at}
                FROM project WHERE id = ${input.projectId} AND lower(org_id) = ${sameId(input.orgId)}
                  AND published_revision_id IS ${input.baseRevisionId}
                ON CONFLICT DO NOTHING
                RETURNING id, project_id, base_revision_id, document, author_id, schema_version`)
            if (written)
                return {
                    created: true,
                    draft: openedDraftView({ ...written, document: JSON.parse(written.document) }, input.now)
                }

            const current = await getProject(input.projectId)
            if (!current || sameId(current.orgId) !== sameId(input.orgId)) {
                throw new Error('Project does not exist in this organization')
            }
            if (current.publishedRevisionId !== input.baseRevisionId) {
                return { created: false, reason: 'rebase', publishedRevisionId: current.publishedRevisionId }
            }
            const existing = await getOpenRevision(input.projectId)
            if (existing) return { created: false, reason: 'open', existing }

            return { created: false, reason: 'rebase', publishedRevisionId: current.publishedRevisionId }
        },

        async saveDraft({ id: given, document, schemaVersion, expectedVersion, editorId, now }: SaveDraft) {
            // The row as this write left it, taken from the write itself: a later one must not pass for it.
            const [row] = await db
                .update(configRevision)
                .set({
                    document: json(document),
                    schemaVersion,
                    draftVersion: sql`${configRevision.draftVersion} + 1`,
                    editors: withEditor(editorId),
                    opToken: draftMark('written', now),
                    updatedAt: iso(now)
                })
                .where(
                    and(
                        eq(configRevision.id, sameId(given)),
                        eq(configRevision.status, 'draft'),
                        eq(configRevision.draftVersion, expectedVersion)
                    )
                )
                .returning()

            return row ? toRevision(row) : undefined
        },

        async discardDraft(given, expectedVersion, now) {
            const id = sameId(given)
            const [changes] = await driver.atomic([
                (db) =>
                    db
                        .update(configRevision)
                        .set({ status: 'discarded', updatedAt: iso(now) })
                        .where(
                            and(
                                eq(configRevision.id, id),
                                eq(configRevision.status, 'draft'),
                                eq(configRevision.draftVersion, expectedVersion)
                            )
                        )
            ])
            return changes === 1
        },

        async requestApproval(given, expectedVersion, summary, now, submittedBy) {
            const id = sameId(given)
            const [changes] = await driver.atomic([
                (db) =>
                    db
                        .update(configRevision)
                        .set({
                            status: 'pending_approval',
                            requiresApproval: true,
                            changeSummary: json(summary),
                            editors: withEditor(submittedBy),
                            opToken: draftMark('written', now),
                            rejection: null,
                            updatedAt: iso(now)
                        })
                        .where(
                            and(
                                eq(configRevision.id, id),
                                eq(configRevision.status, 'draft'),
                                eq(configRevision.draftVersion, expectedVersion)
                            )
                        )
            ])
            return changes === 1
        },

        async rejectApproval(given, expectedVersion, rejection, now) {
            const id = sameId(given)
            const [changes] = await driver.atomic([
                (db) =>
                    db
                        .update(configRevision)
                        .set({
                            status: 'draft',
                            draftVersion: sql`${configRevision.draftVersion} + 1`,
                            rejection: rejection && json({ ...rejection, at: iso(now) }),
                            opToken: draftMark('sent_back', now),
                            changeSummary: null,
                            requiresApproval: false,
                            updatedAt: iso(now)
                        })
                        .where(
                            and(
                                eq(configRevision.id, id),
                                eq(configRevision.status, 'pending_approval'),
                                eq(configRevision.draftVersion, expectedVersion)
                            )
                        )
            ])
            return changes === 1
        },

        async publish(given: PublishRevision): Promise<PublishResult> {
            if (given.expectedStatus !== 'draft' && given.expectedStatus !== 'pending_approval')
                return { published: false, reason: 'stale' }
            // Ids compare without case, as on Postgres, in every statement below.
            const input = { ...given, id: sameId(given.id) }
            const revision = await getRevision(input.id)

            if (!revision) {
                return { published: false, reason: 'not_found' }
            }

            const projectId = revision.projectId
            const [current] = await db
                .select({ orgId: project.orgId })
                .from(project)
                .where(eq(project.id, projectId))
                .limit(1)
            const [clash] = await db
                .select({ id: project.id })
                .from(project)
                .where(
                    and(
                        eq(project.orgId, current?.orgId ?? ''),
                        eq(project.slug, input.project.slug),
                        sql`${project.id} <> ${projectId}`
                    )
                )
                .limit(1)

            if (clash) {
                const fresh = await getRevision(input.id)
                return {
                    published: false,
                    reason:
                        fresh?.status === input.expectedStatus && fresh.draftVersion === input.expectedVersion
                            ? 'slug_taken'
                            : 'stale'
                }
            }

            const at = iso(input.now)
            const token = crypto.randomUUID()
            const owned = sql`EXISTS (SELECT 1 FROM config_revision WHERE id = ${input.id} AND op_token = ${token})`

            const statements: Statement[] = [
                (db) =>
                    db.run(sql`
                        UPDATE config_revision
                        SET status = 'published',
                            number = (SELECT revision_seq + 1 FROM project WHERE id = ${projectId}),
                            document = ${json(input.document)}, document_hash = ${input.documentHash},
                            schema_version = ${input.schemaVersion}, change_summary = ${json(input.changeSummary)},
                            op_token = ${token}, published_by = ${input.publishedBy}, published_at = ${at}, rejection = NULL,
                            updated_at = ${at}
                        WHERE id = ${input.id} AND project_id = ${projectId}
                          AND status = ${input.expectedStatus} AND draft_version = ${input.expectedVersion}
                          AND base_revision_id IS (SELECT published_revision_id FROM project WHERE id = ${projectId})`),
                (db) =>
                    db.run(sql`
                        UPDATE config_revision SET status = 'superseded', updated_at = ${at}
                        WHERE project_id = ${projectId} AND status = 'published' AND id <> ${input.id} AND ${owned}`),
                (db) =>
                    db.run(sql`
                        UPDATE project
                        SET revision_seq = revision_seq + 1, published_revision_id = ${input.id},
                            slug = ${input.project.slug}, name = ${input.project.name}, icon = ${input.project.icon},
                            color = ${input.project.color}, description = ${input.project.description}, updated_at = ${at}
                        WHERE id = ${projectId} AND ${owned}`)
            ]

            // A winning publish must still have this immutable revision as its base (checked above).
            const previous = revision.baseRevisionId ? await getRevision(revision.baseRevisionId) : undefined
            const changed = changedRunTargets(
                revision.baseRevisionId ? (previous?.document ?? null) : undefined,
                input.document
            )
            // Where the expiry is in the group, to tell by its count whether there is anything to name.
            let expiryAt: number | undefined
            const expiredBy = crypto.randomUUID()
            if (changed.all || changed.actions.length || changed.environments.length) {
                expiryAt = statements.length
                statements.push(
                    ...expireApprovals(
                        null,
                        sql`org_id = ${current?.orgId ?? ''}
                    AND project_id = ${projectId} AND ${owned}
                    AND (${changed.all ? 1 : 0} OR (config_revision_id IS NOT NULL AND (action_id IN (SELECT value FROM json_each(${json(changed.actions)}))
                      OR environment_id IN (SELECT value FROM json_each(${json(changed.environments)})))))`,
                        'config_changed',
                        undefined,
                        undefined,
                        expiredBy
                    )
                )
            }

            for (const { table, rows, columns } of PROJECTIONS) {
                const names = Object.keys(columns)
                const values = Object.values(columns).map((field) =>
                    sql.raw(`json_extract(value, '$.${field}')`)
                )

                statements.push(
                    (db) =>
                        db.run(
                            sql`DELETE FROM ${sql.identifier(table)} WHERE project_id = ${projectId} AND ${owned}`
                        ),
                    (db) =>
                        db.run(sql`
                            INSERT INTO ${sql.identifier(table)} (project_id, org_id, revision_id, ${sql.raw(names.join(', '))})
                            SELECT ${projectId}, ${current?.orgId ?? ''}, ${input.id}, ${sql.join(values, sql`, `)}
                            FROM json_each(${json(rows(input.projections))})
                            WHERE ${owned}`)
                )
            }

            let changes: number[]

            try {
                changes = await driver.atomic(statements)
            } catch (error) {
                // Another project took the slug after the check above.
                if (isSlugClash(error)) {
                    return { published: false, reason: 'slug_taken' }
                }
                // A connection it uses was deleted after the check: nothing is published.
                if (isMissingConnection(error)) {
                    return { published: false, reason: 'connection_missing' }
                }
                throw error
            }

            if (changes[0] !== 1) {
                return explain(input)
            }

            const expired =
                expiryAt !== undefined && changes[expiryAt]
                    ? await db.all<{ id: string }>(sql`SELECT id FROM run
                          WHERE project_id = ${projectId} AND op_token = ${expiredBy} AND status = 'expired'`)
                    : []

            return {
                published: true,
                number: (await getRevision(input.id))?.number as number,
                ...(expired.length > 0 && { expired: expired.map((row) => row.id) })
            }
        },

        getRevision,
        getOpenRevision,

        async getPublished(projectId) {
            const [row] = await db
                .select()
                .from(configRevision)
                .innerJoin(project, eq(project.publishedRevisionId, configRevision.id))
                .where(eq(project.id, projectId))
                .limit(1)
            return row ? toRevision(row.config_revision) : undefined
        },

        async listRevisions(projectId) {
            const rows = await db
                .select()
                .from(configRevision)
                .where(and(eq(configRevision.projectId, projectId), isNotNull(configRevision.number)))
                .orderBy(desc(configRevision.number))
            return rows.map(toRevision)
        },

        async pageRevisionHistory({ orgId }, projectId, { limit, before, exactIds }) {
            if (!isUuid(orgId) || !isUuid(projectId)) return []
            if (!Number.isInteger(limit) || limit < 1 || limit > 201) return []
            if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) return []
            const rows = await db
                .select({
                    id: configRevision.id,
                    number: configRevision.number,
                    status: configRevision.status,
                    publishedAt: configRevision.publishedAt
                })
                .from(configRevision)
                .innerJoin(
                    project,
                    and(eq(project.id, configRevision.projectId), eq(project.orgId, configRevision.orgId))
                )
                .where(
                    and(
                        eq(project.id, exactIds ? projectId : sameId(projectId)),
                        eq(project.orgId, exactIds ? orgId : sameId(orgId)),
                        isNotNull(configRevision.number),
                        inArray(configRevision.status, ['published', 'superseded']),
                        before === undefined ? undefined : lt(configRevision.number, before)
                    )
                )
                .orderBy(desc(configRevision.number))
                .limit(limit)
            return rows.flatMap(({ id, number, status, publishedAt }) =>
                number === null || (status !== 'published' && status !== 'superseded')
                    ? []
                    : [{ id, number, status, publishedAt: publishedAt ? new Date(publishedAt) : null }]
            )
        },

        async readProjections(projectId): Promise<StoredProjections> {
            const [environments, releaseTypes, actions, channels, usages] = await Promise.all([
                db
                    .select()
                    .from(projectEnvironment)
                    .where(eq(projectEnvironment.projectId, projectId))
                    .orderBy(projectEnvironment.orderIndex),
                db
                    .select()
                    .from(projectReleaseType)
                    .where(eq(projectReleaseType.projectId, projectId))
                    .orderBy(projectReleaseType.releaseTypeId),
                db
                    .select()
                    .from(projectAction)
                    .where(eq(projectAction.projectId, projectId))
                    .orderBy(projectAction.orderIndex),
                db
                    .select()
                    .from(projectChannel)
                    .where(eq(projectChannel.projectId, projectId))
                    .orderBy(projectChannel.channelId),
                db
                    .select()
                    .from(projectConnectionUsage)
                    .where(eq(projectConnectionUsage.projectId, projectId))
                    .orderBy(projectConnectionUsage.path)
            ])

            return {
                environments: environments.map(
                    ({ environmentId, name, orderIndex, color, protected: isProtected }) => ({
                        environmentId,
                        name,
                        orderIndex,
                        color,
                        protected: isProtected
                    })
                ),
                releaseTypes: releaseTypes.map(
                    ({ releaseTypeId, name, sourceKinds, tagPattern, tagSyntax, versionScheme }) => ({
                        releaseTypeId,
                        name,
                        sourceKinds: JSON.parse(sourceKinds),
                        tagPattern,
                        tagSyntax,
                        versionScheme
                    })
                ),
                actions: actions.map(
                    ({
                        projectId: _p,
                        orgId: _o,
                        revisionId: _r,
                        environmentIds,
                        releaseTypeIds,
                        ...row
                    }) => ({
                        ...row,
                        environmentIds: JSON.parse(environmentIds),
                        releaseTypeIds: JSON.parse(releaseTypeIds)
                    })
                ),
                channels: channels.map(({ channelId, kind, connectionId, target, mode }) => ({
                    channelId,
                    kind,
                    connectionId,
                    target,
                    mode: mode as 'app' | 'webhook'
                })),
                connectionUsages: usages.map(({ connectionId, path }) => ({ connectionId, path })),
                revisionIds: [
                    ...new Set(
                        [...environments, ...releaseTypes, ...actions, ...channels, ...usages].map(
                            (row) => row.revisionId
                        )
                    )
                ]
            }
        },

        async connectionChannels(scope, connectionId, limit, projectIds) {
            const theirs =
                projectIds &&
                sql`${projectChannel.projectId} IN (SELECT value FROM json_each(${JSON.stringify(projectIds.map(sameId))}))`

            return db
                .select({
                    projectId: projectChannel.projectId,
                    projectSlug: project.slug,
                    channelId: projectChannel.channelId,
                    mode: projectChannel.mode,
                    target: projectChannel.target
                })
                .from(projectChannel)
                .innerJoin(project, eq(project.id, projectChannel.projectId))
                .where(
                    and(
                        eq(project.orgId, sameId(scope.orgId)),
                        isNull(project.archivedAt),
                        eq(projectChannel.connectionId, sameId(connectionId)),
                        theirs ?? undefined
                    )
                )
                .orderBy(asc(project.slug), asc(projectChannel.channelId))
                .limit(limit)
        },

        async connectionUsages(scope, connectionId, limit) {
            return db
                .select({ projectId: projectConnectionUsage.projectId, path: projectConnectionUsage.path })
                .from(projectConnectionUsage)
                .where(
                    and(
                        eq(projectConnectionUsage.orgId, sameId(scope.orgId)),
                        eq(projectConnectionUsage.connectionId, sameId(connectionId))
                    )
                )
                .orderBy(projectConnectionUsage.projectId, projectConnectionUsage.path)
                .limit(limit ?? Number.MAX_SAFE_INTEGER)
        }
    }
}
