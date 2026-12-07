// SPDX-License-Identifier: Apache-2.0
// ConfigStore on Postgres. Publishing is one transaction that locks the project row, so revision numbers
// and the published pointer move together; the draft update's RETURNING decides whether this call won.

import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import type {
    ConfigStore,
    NewProject,
    OpenDraft,
    ProjectRow,
    PublishResult,
    PublishRevision,
    RevisionRow,
    SaveDraft,
    StoredProjections
} from './config-store.ts'
import type { PgDb } from './pg-store.ts'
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

const toRevision = (row: RevisionRecord): RevisionRow => ({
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
    publishedBy: row.publishedBy,
    publishedAt: row.publishedAt
})

const OPEN = ['draft', 'pending_approval']

export function createPgConfigStore(db: PgDb): ConfigStore {
    const getRevision = async (id: string) => {
        const [row] = await db.select().from(configRevision).where(eq(configRevision.id, id)).limit(1)
        return row ? toRevision(row) : undefined
    }

    const getProject = async (id: string): Promise<ProjectRow | undefined> => {
        const [row] = await db
            .select({
                id: project.id,
                orgId: project.orgId,
                slug: project.slug,
                name: project.name,
                publishedRevisionId: project.publishedRevisionId,
                revisionSeq: project.revisionSeq
            })
            .from(project)
            .where(eq(project.id, id))
            .limit(1)
        return row
    }

    const getOpenRevision = async (projectId: string) => {
        const [row] = await db
            .select()
            .from(configRevision)
            .where(and(eq(configRevision.projectId, projectId), inArray(configRevision.status, OPEN)))
            .limit(1)
        return row ? toRevision(row) : undefined
    }

    return {
        async createProject({ id, orgId, slug, name, now }: NewProject) {
            await db.insert(project).values({ id, orgId, slug, name, createdAt: now, updatedAt: now })
        },

        getProject,

        async openDraft(input: OpenDraft) {
            const inserted = await db.execute<{ id: string }>(sql`
                INSERT INTO config_revision (id, org_id, project_id, status, schema_version, document, base_revision_id,
                                             draft_version, author_id, created_at, updated_at)
                SELECT ${input.id}::uuid, ${input.orgId}::uuid, ${input.projectId}::uuid, 'draft', ${input.schemaVersion},
                       ${JSON.stringify(input.document)}::jsonb, published_revision_id, 1, ${input.authorId},
                       ${input.now}::timestamptz, ${input.now}::timestamptz
                FROM project WHERE id = ${input.projectId}::uuid
                ON CONFLICT DO NOTHING
                RETURNING id`)

            if (inserted.rows.length === 1) {
                return { created: true, draft: (await getRevision(input.id)) as RevisionRow }
            }

            const existing = await getOpenRevision(input.projectId)

            if (!existing) {
                throw new Error(`Project ${input.projectId} does not exist`)
            }

            return { created: false, existing }
        },

        async saveDraft({ id, document, schemaVersion, expectedVersion, now }: SaveDraft) {
            const [row] = await db
                .update(configRevision)
                .set({
                    document,
                    schemaVersion,
                    draftVersion: sql`${configRevision.draftVersion} + 1`,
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

        async discardDraft(id, now) {
            const rows = await db
                .update(configRevision)
                .set({ status: 'discarded', updatedAt: now })
                .where(and(eq(configRevision.id, id), eq(configRevision.status, 'draft')))
                .returning({ id: configRevision.id })
            return rows.length === 1
        },

        async requestApproval(id, expectedVersion, summary, now) {
            const rows = await db
                .update(configRevision)
                .set({
                    status: 'pending_approval',
                    requiresApproval: true,
                    changeSummary: summary,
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

        async rejectApproval(id, now) {
            const rows = await db
                .update(configRevision)
                .set({
                    status: 'draft',
                    draftVersion: sql`${configRevision.draftVersion} + 1`,
                    updatedAt: now
                })
                .where(and(eq(configRevision.id, id), eq(configRevision.status, 'pending_approval')))
                .returning({ id: configRevision.id })
            return rows.length === 1
        },

        async publish(input: PublishRevision): Promise<PublishResult> {
            const revision = await getRevision(input.id)

            if (!revision) {
                return { published: false, reason: 'not_found' }
            }

            const projectId = revision.projectId

            return db.transaction(async (tx) => {
                const [current] = await tx
                    .execute<{ org_id: string; published_revision_id: string | null; revision_seq: number }>(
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
                    return { published: false, reason: 'slug_taken' } as const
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
                        updatedAt: input.now
                    })
                    .where(
                        and(
                            eq(configRevision.id, input.id),
                            inArray(configRevision.status, OPEN),
                            eq(configRevision.draftVersion, input.expectedVersion),
                            sql`${configRevision.baseRevisionId} IS NOT DISTINCT FROM ${current.published_revision_id}::uuid`
                        )
                    )
                    .returning({ id: configRevision.id })

                if (won.length === 0) {
                    const stale =
                        !OPEN.includes(revision.status) || revision.draftVersion !== input.expectedVersion
                    return {
                        published: false,
                        reason:
                            stale || revision.baseRevisionId === current.published_revision_id
                                ? 'stale'
                                : 'rebase'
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
                        await tx.insert(table).values(rows.map((row) => ({ ...base, ...row })) as never)
                    }
                }

                return { published: true, number } as const
            })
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

        async connectionUsages(connectionId) {
            return db
                .select({ projectId: projectConnectionUsage.projectId, path: projectConnectionUsage.path })
                .from(projectConnectionUsage)
                .where(eq(projectConnectionUsage.connectionId, connectionId))
        }
    }
}
