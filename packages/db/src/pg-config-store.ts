// SPDX-License-Identifier: Apache-2.0
// ConfigStore on Postgres. Publishing is one transaction that locks the project row, so revision numbers
// and the published pointer move together; the draft update's RETURNING decides whether this call won.

import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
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
    type ProjectRow,
    type PublishResult,
    type PublishRevision,
    type RevisionRow,
    type SaveDraft,
    type StoredProjections,
    sameId,
    writesOf
} from './config-store.ts'
import { pgRedraws } from './pg-card-message-store.ts'
import { holdPgMember } from './pg-member-writes.ts'
import { expireApprovals, type PgDb } from './pg-store.ts'
import {
    configRevision,
    project,
    projectAction,
    projectChannel,
    projectConnectionUsage,
    projectEnvironment,
    projectReleaseType
} from './schema/pg.ts'

type RevisionRecord = typeof configRevision.$inferSelect

const toRevision = (row: RevisionRecord): RevisionRow => {
    const rejection = row.rejection ? { ...row.rejection, at: new Date(row.rejection.at) } : null

    return {
        id: row.id,
        projectId: row.projectId,
        number: row.number,
        status: row.status as RevisionRow['status'],
        schemaVersion: row.schemaVersion,
        document: row.document,
        documentHash: row.documentHash,
        baseRevisionId: row.baseRevisionId,
        draftVersion: row.draftVersion,
        changeSummary: (row.changeSummary as RevisionRow['changeSummary']) ?? null,
        requiresApproval: row.requiresApproval,
        authorId: row.authorId,
        editors: row.editors,
        ...writesOf({ ...row, rejection }),
        rejection,
        publishedBy: row.publishedBy,
        publishedAt: row.publishedAt
    }
}

const environmentColumns = {
    projectId: projectEnvironment.projectId,
    id: projectEnvironment.environmentId,
    name: projectEnvironment.name,
    color: projectEnvironment.color,
    protected: projectEnvironment.protected
}

const OPEN = ['draft', 'pending_approval']

/** The revision's editors with `id` once, at the end. */
const withEditor = (id: string) => sql`(editors - ${id}::text) || jsonb_build_array(${id}::text)`

const readCommitted = { isolationLevel: 'read committed' } as const

export function createPgConfigStore(db: PgDb): ConfigStore {
    const getRevision = async (id: string, scope?: Parameters<ConfigStore['getRevision']>[1]) => {
        if (
            !isUuid(id) ||
            (scope !== undefined && (!scope || !isUuid(scope.orgId) || !isUuid(scope.projectId)))
        ) {
            return undefined
        }

        const [row] = await db
            .select()
            .from(configRevision)
            .where(
                and(
                    eq(configRevision.id, id),
                    scope
                        ? and(
                              eq(configRevision.orgId, scope.orgId),
                              eq(configRevision.projectId, scope.projectId),
                              sql`exists (select 1 from ${project} where ${project.id} = ${scope.projectId} and ${project.orgId} = ${scope.orgId})`
                          )
                        : undefined
                )
            )
            .limit(1)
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
        if (!isUuid(id)) {
            return undefined
        }

        const [row] = await db.select(projectColumns).from(project).where(eq(project.id, id)).limit(1)
        return row
    }

    const getOpenRevision = async (projectId: string) => {
        if (!isUuid(projectId)) {
            return undefined
        }

        const [row] = await db
            .select()
            .from(configRevision)
            .where(and(eq(configRevision.projectId, projectId), inArray(configRevision.status, OPEN)))
            .limit(1)
        return row ? toRevision(row) : undefined
    }

    return {
        async createProject({ id, orgId, slug, name, now, createdBy, draft, admin }: NewProject) {
            return db.transaction(async (tx) => {
                // Removed since the request was checked: they create nothing, and no role waits for them.
                for (const userId of new Set([createdBy, admin?.userId])) {
                    if (userId !== undefined && !(await holdPgMember(tx, orgId, userId))) return false
                }

                await tx.insert(project).values({ id, orgId, slug, name, createdAt: now, updatedAt: now })

                if (draft) {
                    await tx.execute(sql`
                        INSERT INTO config_revision (id, org_id, project_id, status, schema_version, document,
                                                     base_revision_id, draft_version, author_id, editors, created_at,
                                                     updated_at)
                        VALUES (${draft.id}::uuid, ${orgId}::uuid, ${id}::uuid, 'draft', ${draft.schemaVersion},
                                ${JSON.stringify(draft.document)}::jsonb, NULL, 1, ${draft.authorId},
                                ${JSON.stringify([draft.authorId])}::jsonb, ${now}::timestamptz, ${now}::timestamptz)`)
                }

                if (admin) {
                    await tx.execute(sql`
                        INSERT INTO role_binding (id, org_id, project_id, subject_type, subject_id, role, expires_at,
                                                  created_by, created_at)
                        VALUES (${admin.bindingId}::uuid, ${orgId}::uuid, ${id}::uuid, 'user', ${admin.userId},
                                'project_admin', NULL, ${admin.userId}, ${now}::timestamptz)`)
                }

                return true
            }, readCommitted)
        },

        getProject,

        async listProjects(
            orgId: string,
            { limit, after, unarchived }: { limit: number; after?: string; unarchived?: boolean }
        ) {
            // No slug holds U+0000, which Postgres cannot compare: nothing follows such a position.
            if (!isUuid(orgId) || after?.includes('\u0000')) {
                return []
            }

            // Byte order, as SQLite's: the database's own collation varies between installs.
            const slug = sql`${project.slug} COLLATE "C"`

            return db
                .select(projectColumns)
                .from(project)
                .where(
                    and(
                        eq(project.orgId, orgId),
                        after === undefined ? undefined : sql`${slug} > ${after}`,
                        unarchived ? isNull(project.archivedAt) : undefined
                    )
                )
                .orderBy(slug)
                .limit(limit)
        },

        async listPendingRevisions({ orgId }) {
            if (!isUuid(orgId)) return []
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
                const { id, editors, updatedAt: submittedAt } = revision
                // A damaged row, told of so that one does not take the others with it.
                if (!Array.isArray(editors)) {
                    return { id, project, editors: null, submittedAt, submittedBy: null }
                }
                const rejection = revision.rejection && { at: new Date(revision.rejection.at) }
                const { submittedBy } = writesOf({ ...revision, rejection })

                return { id, project, editors, submittedAt, submittedBy }
            })
        },

        async listEnvironments({ orgId }, projectIds) {
            const ids = projectIds.filter(isUuid)
            if (!isUuid(orgId) || !ids.length) return []

            return db
                .select(environmentColumns)
                .from(projectEnvironment)
                .where(and(eq(projectEnvironment.orgId, orgId), inArray(projectEnvironment.projectId, ids)))
                .orderBy(projectEnvironment.projectId, projectEnvironment.orderIndex)
        },

        async listProjectsByChannel(orgId: string, { connectionId, target }, limit: number) {
            if (!isUuid(orgId) || !isUuid(connectionId) || target.includes('\u0000')) {
                return []
            }

            const posting = db
                .select({ id: projectChannel.projectId })
                .from(projectChannel)
                .where(and(eq(projectChannel.connectionId, connectionId), eq(projectChannel.target, target)))

            return db
                .select(projectColumns)
                .from(project)
                .where(
                    and(eq(project.orgId, orgId), isNull(project.archivedAt), inArray(project.id, posting))
                )
                .orderBy(sql`${project.slug} COLLATE "C"`)
                .limit(limit)
        },

        async findProject(orgId: string, ref: string) {
            // Postgres refuses U+0000 in text, and no slug holds one: not found, as on SQLite.
            if (!isUuid(orgId) || ref.includes('\u0000')) {
                return undefined
            }

            const [row] = await db
                .select(projectColumns)
                .from(project)
                .where(
                    and(
                        eq(project.orgId, orgId),
                        isUuid(ref) ? or(eq(project.id, ref), eq(project.slug, ref)) : eq(project.slug, ref)
                    )
                )
                .limit(1)

            return row
        },

        async renameProject(orgId: string, projectId: string, name: string, now: Date) {
            if (!isUuid(orgId) || !isUuid(projectId)) return false

            const rows = await db
                .update(project)
                .set({ name, updatedAt: now })
                .where(
                    and(
                        eq(project.orgId, orgId),
                        eq(project.id, projectId),
                        isNull(project.publishedRevisionId)
                    )
                )
                .returning({ id: project.id })
            return rows.length === 1
        },

        async setProjectArchived(
            orgId: string,
            projectId: string,
            archived: boolean,
            now: Date,
            jobSeed: string = crypto.randomUUID()
        ) {
            if (!isUuid(orgId) || !isUuid(projectId)) {
                return false
            }

            return db.transaction(
                async (tx) => {
                    if (!archived) {
                        // Locked first: of two restores at once, one queues and one finds nothing to do.
                        const held = await tx.execute<{ id: string }>(sql`
                            SELECT id FROM project WHERE id = ${projectId}::uuid AND org_id = ${orgId}::uuid
                                AND archived_at IS NOT NULL FOR NO KEY UPDATE`)
                        if (!held.rows.length) return false
                        const written = sql`card_message.org_id = ${orgId}::uuid
                            AND card_message.project_id = ${projectId}::uuid
                            AND card_message.updated_at >= (SELECT archived_at FROM project
                                WHERE id = ${projectId}::uuid) - ${`${CLOCK_SKEW_SECONDS} seconds`}::interval`
                        await tx.execute(pgRedraws(written, jobSeed, now))
                    }
                    const changed = await tx
                        .update(project)
                        .set({ archivedAt: archived ? now : null, updatedAt: now })
                        .where(
                            and(
                                eq(project.orgId, orgId),
                                eq(project.id, projectId),
                                archived ? isNull(project.archivedAt) : isNotNull(project.archivedAt)
                            )
                        )
                        .returning({ id: project.id })

                    return changed.length === 1
                },
                // Behind another restore, the row is read anew and not refused.
                { isolationLevel: 'read committed' }
            )
        },

        async openDraft(input: OpenDraft) {
            if (!isUuid(input.projectId)) {
                throw new Error(`Project ${input.projectId} does not exist`)
            }

            // Share the project lock with run admission, but wait for an exclusive publish lock.
            // PostgreSQL rechecks the base predicate after waiting, before acquiring the draft slot.
            const inserted = await db.transaction(
                (tx) =>
                    tx.execute<{
                        id: string
                        project_id: string
                        base_revision_id: string | null
                        document: unknown
                        author_id: string
                        schema_version: number
                    }>(sql`
                INSERT INTO config_revision (id, org_id, project_id, status, schema_version, document, base_revision_id,
                                             draft_version, author_id, editors, created_at, updated_at)
                SELECT ${input.id}::uuid, org_id, id, 'draft', ${input.schemaVersion},
                       ${JSON.stringify(input.document)}::jsonb, published_revision_id, 1, ${input.authorId},
                       ${JSON.stringify([input.authorId])}::jsonb,
                       ${input.now}::timestamptz, ${input.now}::timestamptz
                FROM project
                WHERE id = ${input.projectId}::uuid
                  AND org_id = ${input.orgId}::uuid
                  AND published_revision_id IS NOT DISTINCT FROM ${input.baseRevisionId}::uuid
                FOR SHARE
                ON CONFLICT DO NOTHING
                RETURNING id, project_id, base_revision_id, document, author_id, schema_version`),
                { isolationLevel: 'read committed' }
            )

            const [written] = inserted.rows
            if (written) return { created: true, draft: openedDraftView(written, input.now) }

            const current = await getProject(input.projectId)
            if (!current || sameId(current.orgId) !== sameId(input.orgId)) {
                throw new Error('Project does not exist in this organization')
            }
            if (
                current.publishedRevisionId !==
                (input.baseRevisionId === null ? null : sameId(input.baseRevisionId))
            ) {
                return { created: false, reason: 'rebase', publishedRevisionId: current.publishedRevisionId }
            }
            const existing = await getOpenRevision(input.projectId)
            if (existing) return { created: false, reason: 'open', existing }

            return { created: false, reason: 'rebase', publishedRevisionId: current.publishedRevisionId }
        },

        async saveDraft({ id, document, schemaVersion, expectedVersion, editorId, now }: SaveDraft) {
            if (!isUuid(id)) {
                return undefined
            }

            const [row] = await db
                .update(configRevision)
                .set({
                    document,
                    schemaVersion,
                    draftVersion: sql`${configRevision.draftVersion} + 1`,
                    editors: withEditor(editorId),
                    opToken: draftMark('written', now),
                    updatedAt: now
                })
                .where(
                    and(
                        eq(configRevision.id, id),
                        eq(configRevision.status, 'draft'),
                        eq(configRevision.draftVersion, expectedVersion)
                    )
                )
                .returning()
            return row ? toRevision(row) : undefined
        },

        async discardDraft(id, expectedVersion, now) {
            if (!isUuid(id)) {
                return false
            }

            const rows = await db
                .update(configRevision)
                .set({ status: 'discarded', updatedAt: now })
                .where(
                    and(
                        eq(configRevision.id, id),
                        eq(configRevision.status, 'draft'),
                        eq(configRevision.draftVersion, expectedVersion)
                    )
                )
                .returning({ id: configRevision.id })
            return rows.length === 1
        },

        async requestApproval(id, expectedVersion, summary, now, submittedBy) {
            if (!isUuid(id)) {
                return false
            }

            const rows = await db
                .update(configRevision)
                .set({
                    status: 'pending_approval',
                    requiresApproval: true,
                    changeSummary: summary,
                    editors: withEditor(submittedBy),
                    opToken: draftMark('written', now),
                    rejection: null,
                    updatedAt: now
                })
                .where(
                    and(
                        eq(configRevision.id, id),
                        eq(configRevision.status, 'draft'),
                        eq(configRevision.draftVersion, expectedVersion)
                    )
                )
                .returning({ id: configRevision.id })
            return rows.length === 1
        },

        async rejectApproval(id, expectedVersion, rejection, now) {
            if (!isUuid(id)) {
                return false
            }

            const rows = await db
                .update(configRevision)
                .set({
                    status: 'draft',
                    draftVersion: sql`${configRevision.draftVersion} + 1`,
                    rejection: rejection && { ...rejection, at: now.toISOString() },
                    opToken: draftMark('sent_back', now),
                    changeSummary: null,
                    requiresApproval: false,
                    updatedAt: now
                })
                .where(
                    and(
                        eq(configRevision.id, id),
                        eq(configRevision.status, 'pending_approval'),
                        eq(configRevision.draftVersion, expectedVersion)
                    )
                )
                .returning({ id: configRevision.id })
            return rows.length === 1
        },

        async publish(input: PublishRevision): Promise<PublishResult> {
            if (input.expectedStatus !== 'draft' && input.expectedStatus !== 'pending_approval')
                return { published: false, reason: 'stale' }
            const revision = await getRevision(input.id)

            if (!revision) {
                return { published: false, reason: 'not_found' }
            }

            const projectId = revision.projectId

            try {
                return await db.transaction(
                    async (tx): Promise<PublishResult> => {
                        const [current] = await tx
                            .execute<{
                                org_id: string
                                published_revision_id: string | null
                                revision_seq: number
                            }>(
                                sql`SELECT org_id, published_revision_id, revision_seq FROM project WHERE id = ${projectId}::uuid FOR UPDATE`
                            )
                            .then((result) => result.rows)

                        if (!current) {
                            return { published: false, reason: 'not_found' } as const
                        }

                        const [clash] = await tx
                            .select({ id: project.id })
                            .from(project)
                            .where(
                                and(
                                    eq(project.orgId, current.org_id),
                                    eq(project.slug, input.project.slug),
                                    sql`${project.id} <> ${projectId}::uuid`
                                )
                            )
                            .limit(1)

                        if (clash) {
                            const [fresh] = await tx
                                .select({
                                    status: configRevision.status,
                                    version: configRevision.draftVersion
                                })
                                .from(configRevision)
                                .where(eq(configRevision.id, input.id))
                                .limit(1)
                            return {
                                published: false,
                                reason:
                                    fresh?.status === input.expectedStatus &&
                                    fresh.version === input.expectedVersion
                                        ? 'slug_taken'
                                        : 'stale'
                            } as const
                        }

                        const number = current.revision_seq + 1
                        const won = await tx
                            .update(configRevision)
                            .set({
                                status: 'published',
                                number,
                                document: input.document,
                                documentHash: input.documentHash,
                                schemaVersion: input.schemaVersion,
                                changeSummary: input.changeSummary,
                                publishedBy: input.publishedBy,
                                publishedAt: input.now,
                                rejection: null,
                                updatedAt: input.now
                            })
                            .where(
                                and(
                                    eq(configRevision.id, input.id),
                                    eq(configRevision.status, input.expectedStatus),
                                    eq(configRevision.draftVersion, input.expectedVersion),
                                    sql`${configRevision.baseRevisionId} IS NOT DISTINCT FROM ${current.published_revision_id}::uuid`
                                )
                            )
                            .returning({ id: configRevision.id })

                        if (won.length === 0) {
                            // Read again now that the project row is locked: a publish that won meanwhile is visible.
                            const [fresh] = await tx
                                .select({
                                    status: configRevision.status,
                                    draftVersion: configRevision.draftVersion,
                                    base: configRevision.baseRevisionId
                                })
                                .from(configRevision)
                                .where(eq(configRevision.id, input.id))
                            const stale =
                                !fresh ||
                                fresh.status !== input.expectedStatus ||
                                fresh.draftVersion !== input.expectedVersion
                            return {
                                published: false,
                                reason:
                                    stale || fresh.base === current.published_revision_id ? 'stale' : 'rebase'
                            } as const
                        }

                        await tx
                            .update(configRevision)
                            .set({ status: 'superseded', updatedAt: input.now })
                            .where(
                                and(
                                    eq(configRevision.projectId, projectId),
                                    eq(configRevision.status, 'published'),
                                    sql`${configRevision.id} <> ${input.id}::uuid`
                                )
                            )
                        await tx
                            .update(project)
                            .set({
                                revisionSeq: number,
                                publishedRevisionId: input.id,
                                ...input.project,
                                updatedAt: input.now
                            })
                            .where(eq(project.id, projectId))

                        let expired: string[] = []
                        if (current.published_revision_id) {
                            const [previous] = await tx
                                .select({ document: configRevision.document })
                                .from(configRevision)
                                .where(eq(configRevision.id, current.published_revision_id))
                            const changed = changedRunTargets(previous?.document ?? null, input.document)
                            if (changed.all || changed.actions.length || changed.environments.length) {
                                await expireApprovals(
                                    tx,
                                    null,
                                    sql`org_id = ${current.org_id}::uuid
                                AND project_id = ${projectId}::uuid
                                AND (${changed.all} OR (config_revision_id IS NOT NULL AND (action_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(changed.actions)}::jsonb))
                                  OR environment_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(changed.environments)}::jsonb)))))`,
                                    'config_changed',
                                    undefined,
                                    undefined,
                                    (ids) => {
                                        expired = ids
                                    }
                                )
                            }
                        }

                        const base = { projectId, orgId: current.org_id, revisionId: input.id }
                        const tables = [
                            [projectEnvironment, input.projections.environments],
                            [projectReleaseType, input.projections.releaseTypes],
                            [projectAction, input.projections.actions],
                            [projectChannel, input.projections.channels],
                            [projectConnectionUsage, input.projections.connectionUsages]
                        ] as const

                        for (const [table, rows] of tables) {
                            await tx.delete(table).where(eq(table.projectId, projectId))

                            if (rows.length > 0) {
                                await tx
                                    .insert(table)
                                    .values(rows.map((row) => ({ ...base, ...row })) as never)
                            }
                        }

                        return { published: true, number, ...(expired.length > 0 && { expired }) } as const
                    },
                    { isolationLevel: 'read committed' }
                )
            } catch (error) {
                // Another project took the slug after the check inside the transaction.
                if (isSlugClash(error)) {
                    return { published: false, reason: 'slug_taken' }
                }
                // A connection it uses was deleted after the check: nothing is published.
                if (isMissingConnection(error)) {
                    return { published: false, reason: 'connection_missing' }
                }
                throw error
            }
        },

        getRevision,
        getOpenRevision,

        async getPublished(projectId) {
            if (!isUuid(projectId)) {
                return undefined
            }

            const [row] = await db
                .select()
                .from(configRevision)
                .innerJoin(project, eq(project.publishedRevisionId, configRevision.id))
                .where(eq(project.id, projectId))
                .limit(1)
            return row ? toRevision(row.config_revision) : undefined
        },

        async listRevisions(projectId) {
            if (!isUuid(projectId)) {
                return []
            }

            const rows = await db
                .select()
                .from(configRevision)
                .where(and(eq(configRevision.projectId, projectId), isNotNull(configRevision.number)))
                .orderBy(desc(configRevision.number))
            return rows.map(toRevision)
        },

        async pageRevisionHistory({ orgId }, projectId, { limit, before }) {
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
                .innerJoin(project, eq(project.id, configRevision.projectId))
                .where(
                    and(
                        eq(project.id, projectId),
                        eq(project.orgId, orgId),
                        eq(configRevision.orgId, orgId),
                        isNotNull(configRevision.number),
                        inArray(configRevision.status, ['published', 'superseded']),
                        before === undefined ? undefined : sql`${configRevision.number} < ${before}::bigint`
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
            if (!isUuid(projectId)) {
                return {
                    environments: [],
                    releaseTypes: [],
                    actions: [],
                    channels: [],
                    connectionUsages: [],
                    revisionIds: []
                }
            }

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
            const strip = <T extends { projectId: string; orgId: string; revisionId: string }>({
                projectId: _p,
                orgId: _o,
                revisionId: _r,
                ...row
            }: T) => row

            return {
                environments: environments.map(strip),
                releaseTypes: releaseTypes.map((row) => ({
                    ...strip(row),
                    sourceKinds: row.sourceKinds as string[]
                })),
                actions: actions.map((row) => ({
                    ...strip(row),
                    environmentIds: row.environmentIds as string[],
                    releaseTypeIds: row.releaseTypeIds as string[]
                })),
                channels: channels.map((row) => ({ ...strip(row), mode: row.mode as 'app' | 'webhook' })),
                connectionUsages: usages.map(strip),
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
            if (!isUuid(scope.orgId) || !isUuid(connectionId)) {
                return []
            }

            const theirs =
                projectIds &&
                sql`${projectChannel.projectId} IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(projectIds.filter(isUuid))}::jsonb))`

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
                        eq(project.orgId, scope.orgId),
                        isNull(project.archivedAt),
                        eq(projectChannel.connectionId, connectionId),
                        theirs ?? undefined
                    )
                )
                .orderBy(sql`${project.slug} COLLATE "C"`, sql`${projectChannel.channelId} COLLATE "C"`)
                .limit(limit)
        },

        async connectionUsages(scope, connectionId, limit) {
            if (!isUuid(scope.orgId) || !isUuid(connectionId)) {
                return []
            }

            return db
                .select({ projectId: projectConnectionUsage.projectId, path: projectConnectionUsage.path })
                .from(projectConnectionUsage)
                .where(
                    and(
                        eq(projectConnectionUsage.orgId, scope.orgId),
                        eq(projectConnectionUsage.connectionId, connectionId)
                    )
                )
                .orderBy(projectConnectionUsage.projectId, projectConnectionUsage.path)
                .limit(limit ?? Number.MAX_SAFE_INTEGER)
        }
    }
}
