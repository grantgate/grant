// SPDX-License-Identifier: Apache-2.0
// Config revisions and their read model (.plan/10 §7, 03 §19). The store keeps documents and enforces the
// lifecycle; validation, diff and projections come from @grantgate/config-model and are passed in.

import {
    type Action,
    type ChangeSummary,
    canonicalJson,
    type Projections,
    parseConfig,
    parseDuration
} from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import type { RevisionStatus } from './schema/shared.ts'

export interface NewProject {
    id: string
    orgId: string
    slug: string
    name: string
    now: Date
    /** Who creates it: it is made only while they are a member of the organization. */
    createdBy?: string
    /**
     * Its first draft (an import, 03 §21.3), written with the project in one atomic group: a project is never
     * left behind without the draft it was created for.
     */
    draft?: { id: string; document: unknown; schemaVersion: number; authorId: string }
    /**
     * A member who creates a project becomes its `project_admin` (.plan/12 §12.3 P2): the binding is written in
     * the same atomic group, so the project is never left with nobody of theirs to run it.
     */
    admin?: { bindingId: string; userId: string }
}

export interface ProjectRow {
    id: string
    orgId: string
    slug: string
    name: string
    publishedRevisionId: string | null
    revisionSeq: number
    /** An archived project starts nothing new. What was already sent still ends. */
    archived: boolean
}

export interface ConnectionChannel {
    projectId: string
    projectSlug: string
    channelId: string
    mode: string
    target: string
}

export interface RevisionRow {
    id: string
    projectId: string
    number: number | null
    status: RevisionStatus
    schemaVersion: number
    document: unknown
    documentHash: string | null
    baseRevisionId: string | null
    draftVersion: number
    changeSummary: ChangeSummary | null
    requiresApproval: boolean
    authorId: string | null
    /**
     * Who opened, saved or submitted it, each once, in the order of their last such write: none of them may
     * approve it (12 §17.3).
     */
    editors: string[]
    /**
     * Of a draft, when its document was opened or last saved, and by whom; of a revision waiting for
     * approval, when it was submitted, and by whom. Null where the row does not tell, and of a closed one.
     */
    savedAt: Date | null
    savedBy: string | null
    submittedAt: Date | null
    submittedBy: string | null
    /** Why it came back from approval, until it is submitted again (12 §17.2). */
    rejection: RevisionRejection | null
    publishedBy: string | null
    publishedAt: Date | null
}

/** Published history deliberately omits document, draft and approval details. */
export interface RevisionHistoryRow {
    id: string
    number: number
    status: 'published' | 'superseded'
    publishedAt: Date | null
}

export interface RevisionRejection {
    reason: string
    /** The user who rejected it. */
    by: string
    at: Date
}

export interface OpenDraft {
    id: string
    orgId: string
    projectId: string
    /** Usually a copy of the published document; a revert passes an older revision's document. */
    document: unknown
    /**
     * The published revision the caller read before building `document` (null before the first publish).
     * The draft is only opened while that revision is still the published one, so a publish in between
     * cannot be undone silently by a draft built from the older document.
     */
    baseRevisionId: string | null
    schemaVersion: number
    authorId: string
    now: Date
}

/**
 * What a write of an open revision leaves in `op_token`: its kind, and the time it gives the row. A server
 * that predates the mark writes the row and leaves the one before, as during a rolling upgrade, so a mark
 * counts only for the row as that write left it. Either kind also says that `editors` ends with who wrote
 * last. `written` is a save or a submission, `sent_back` a rejection or a withdrawal.
 */
export const draftMark = (kind: 'written' | 'sent_back', at: Date) => `${kind}@${at.getTime()}`

/** The times and people of an open revision's writes, as far as its row tells them. */
export function writesOf(row: {
    status: string
    editors: readonly string[]
    rejection: { at: Date } | null
    updatedAt: Date
    opToken: string | null
    draftVersion: number
}): Pick<RevisionRow, 'savedAt' | 'savedBy' | 'submittedAt' | 'submittedBy'> {
    const unsaid = { savedAt: null, savedBy: null, submittedAt: null, submittedBy: null }
    const written = row.opToken === draftMark('written', row.updatedAt)
    const markedBack = row.opToken === draftMark('sent_back', row.updatedAt)
    const marked = written || markedBack
    // Unmarked, only a draft still as it was opened says who wrote it, its author. One name alone says no
    // more: the migration that added `editors` wrote the author there whoever had saved since, and a
    // submission raises no version.
    const asOpened = row.status === 'draft' && row.draftVersion === 1 && row.editors.length === 1
    const last = marked || asOpened ? (row.editors.at(-1) ?? null) : null

    if (row.status === 'pending_approval') return { ...unsaid, submittedAt: row.updatedAt, submittedBy: last }

    // A rejection or a withdrawal writes the row and saves nothing. Unmarked, a rejection says so by its
    // time, and a withdrawal cannot be told from a save.
    const sentBack = markedBack || (!marked && row.rejection?.at.getTime() === row.updatedAt.getTime())

    return row.status === 'draft' && !sentBack ? { ...unsaid, savedAt: row.updatedAt, savedBy: last } : unsaid
}

/** The draft as it was inserted, not an observation made after another writer could edit it. */
export function openedDraftView(
    row: {
        id: string
        project_id: string
        base_revision_id: string | null
        document: unknown
        author_id: string
        schema_version: number
    },
    now: Date
): RevisionRow {
    return {
        id: row.id,
        projectId: row.project_id,
        baseRevisionId: row.base_revision_id,
        document: row.document,
        authorId: row.author_id,
        schemaVersion: row.schema_version,
        status: 'draft',
        number: null,
        documentHash: null,
        draftVersion: 1,
        changeSummary: null,
        requiresApproval: false,
        editors: [row.author_id],
        savedAt: now,
        savedBy: row.author_id,
        submittedAt: null,
        submittedBy: null,
        rejection: null,
        publishedBy: null,
        publishedAt: null
    }
}

export type OpenDraftResult =
    | { created: true; draft: RevisionRow }
    /** Someone already has the project's draft open (D-03.1). */
    | { created: false; reason: 'open'; existing: RevisionRow }
    /** Another revision was published since the caller read `baseRevisionId`: read it again and retry. */
    | { created: false; reason: 'rebase'; publishedRevisionId: string | null }

/** The unique project slug per organization, by the name each dialect reports it with. */
export function isSlugClash(error: unknown): boolean {
    let current = error

    for (let depth = 0; current && depth < 5; depth++) {
        const {
            message = '',
            constraint,
            cause
        } = current as { message?: string; constraint?: string; cause?: unknown }

        if (
            constraint === 'project_org_slug' ||
            /project_org_slug|project\.org_id, project\.slug/.test(message)
        ) {
            return true
        }

        current = cause
    }

    return false
}

/**
 * A write that would leave a published usage naming no connection: a publish recording a usage of a
 * connection deleted since its check, or (Postgres) a delete under a usage just committed (D-10.31).
 */
export function isMissingConnection(error: unknown): boolean {
    let current = error

    for (let depth = 0; current && depth < 5; depth++) {
        const {
            message = '',
            constraint,
            cause
        } = current as { message?: string; constraint?: string; cause?: unknown }

        if (
            constraint === 'project_connection_usage_connection_fkey' ||
            /connection_missing|project_connection_usage_connection_fkey/.test(message)
        ) {
            return true
        }

        current = cause
    }

    return false
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Ids are UUIDs everywhere; anything else is simply not found, on every dialect. */
export const isUuid = (value: string) => UUID.test(value)

export interface SaveDraft {
    id: string
    /** Drafts may be invalid while someone is editing; they are validated at publish. */
    document: unknown
    schemaVersion: number
    /** The `draftVersion` the editor started from: the save fails if someone saved in between (HTTP 412). */
    expectedVersion: number
    /** Who saves it: added to the revision's editors. */
    editorId: string
    now: Date
}

/** Publish invalidates waiting approvals for changed actions or changed environment approval or step-up settings. */
export function changedRunTargets(previous: unknown, document: unknown) {
    const before = previous === undefined ? undefined : parseConfig(previous).config
    const after = parseConfig(document).config
    const settings = ({
        availability,
        executor,
        guards,
        inputs,
        lock,
        mapping,
        rerun,
        result,
        style
    }: Action) =>
        canonicalJson({ availability, executor, guards, inputs, lock, mapping, rerun, result, style })
    const set = (values: readonly string[]) => [...new Set(values)].sort()
    // Any semantic change to the environment approval policy invalidates its waiting approvals,
    // even when an action overrides a default. A fresh request checks the entire current policy.
    const approvalSettings = (config: typeof before) =>
        new Map(
            config?.environments.map(({ id, protected: protectedTarget, policies }) => {
                const { approvers, expiresAfter, required, preventSelfApproval } = policies.approvals
                return [
                    id,
                    canonicalJson({
                        protected: protectedTarget,
                        stepUp: protectedTarget || policies.stepUp === true,
                        required: required ?? 0,
                        preventSelfApproval,
                        durationMs: parseDuration(expiresAfter),
                        approvers: {
                            roles: set(approvers?.roles ?? []),
                            users: set(approvers?.users.map((email) => email.toLowerCase()) ?? []),
                            groups: set(approvers?.groups ?? [])
                        }
                    })
                ]
            })
        )
    const oldEnvironments = approvalSettings(before)
    const newEnvironments = approvalSettings(after)
    const current = new Map(after?.actions.map((action) => [action.id, settings(action)]))
    return {
        all: previous !== undefined && before === undefined,
        actions:
            before?.actions
                .filter((action) => current.get(action.id) !== settings(action))
                .map(({ id }) => id) ?? [],
        environments: [...oldEnvironments]
            .filter(([id, value]) => newEnvironments.get(id) !== value)
            .map(([id]) => id)
    }
}

export interface PublishRevision {
    id: string
    /** A normal submission publishes only a draft; an approval publishes only a pending revision. */
    expectedStatus: 'draft' | 'pending_approval'
    expectedVersion: number
    /** The validated, normalized document (every default filled in). */
    document: unknown
    documentHash: string
    schemaVersion: number
    changeSummary: ChangeSummary
    projections: Projections
    /** Mirrored onto the project row (.plan/10 §7.1). */
    project: {
        slug: string
        name: string
        icon: string | null
        color: string | null
        description: string | null
    }
    publishedBy: string
    now: Date
}

export type PublishResult =
    /** `expired`: the waiting approvals the change ended. */
    | { published: true; number: number; expired?: string[] }
    | {
          published: false
          /** `stale`: the draft changed or left draft; `rebase`: another revision was published since it began. */
          reason: 'not_found' | 'stale' | 'rebase' | 'slug_taken' | 'connection_missing'
      }

/**
 * The projections kept as tables. Rules and secret references are read from the published document: the
 * rule tester needs the whole rule anyway, and secret names are few.
 */
export type StoredProjections = Omit<Projections, 'rules' | 'secretRefs'> & {
    /** Revision each row was written for; all equal to the published revision. */
    revisionIds: string[]
}

export const PROJECTION_TABLES = [
    'project_environment',
    'project_release_type',
    'project_action',
    'project_channel',
    'project_connection_usage'
] as const

/**
 * How far apart the clocks of two processes may be, as the job system allows (09 D-09.32). A restore picks
 * the cards written since the project was archived, by the clock of the worker that wrote each and of the
 * server that archived: one drawn again for nothing is harmless, one passed over stays without its buttons.
 */
export const CLOCK_SKEW_SECONDS = 15

/** A revision that waits for someone to approve it. */
export interface PendingRevision {
    id: string
    project: { id: string; slug: string; name: string }
    /** Everyone who opened, saved or submitted it: none of them may approve it. Null: the row cannot be read. */
    editors: string[] | null
    submittedAt: Date
    /** Null where the row does not say. */
    submittedBy: string | null
}

export interface ProjectEnvironmentRow {
    projectId: string
    id: string
    name: string
    color: string | null
    protected: boolean
}

export interface ConfigStore {
    /**
     * False, with nothing written, where `createdBy` or `admin` is no member of the organization as it would
     * be written.
     */
    createProject(project: NewProject): Promise<boolean>
    getProject(id: string): Promise<ProjectRow | undefined>
    /**
     * The organization's projects by slug, at most `limit`, after the slug `after`. Slugs compare byte by
     * byte on every dialect, so pages are the same everywhere. Archived ones too, unless `unarchived`.
     */
    listProjects(
        orgId: string,
        page: { limit: number; after?: string; unarchived?: boolean }
    ): Promise<ProjectRow[]>
    /**
     * The organization's projects that are not archived and have a published channel of this connection to
     * `target`, by slug, at most `limit`. Which of those channels anything routes to is for the caller, who
     * reads the configuration.
     */
    listProjectsByChannel(
        orgId: string,
        channel: { connectionId: string; target: string },
        limit: number
    ): Promise<ProjectRow[]>
    /** Those of the organization's projects that are not archived, the longest waiting first. */
    listPendingRevisions(scope: OrgScope): Promise<PendingRevision[]>
    /** The published environments of these projects of the organization, each project's in its order. */
    listEnvironments(scope: OrgScope, projectIds: readonly string[]): Promise<ProjectEnvironmentRow[]>
    /** A project of the organization, by id or slug (09 D-09.7). */
    findProject(orgId: string, ref: string): Promise<ProjectRow | undefined>
    /**
     * Only while the project has published nothing: from then its name is the one its configuration gives it
     * (10 §7.1). False when it has published, or the organization has no such project.
     */
    renameProject(orgId: string, projectId: string, name: string, now: Date): Promise<boolean>
    /**
     * Archives a project, or restores it, of this organization. True when this call changed it: false when it was
     * already so, or the organization has no such project. A restore queues, in the same write, a card job for
     * each card edited in place that was written since the project was archived, which offers nothing to press.
     * `jobSeed`, an id from the IdGenerator, names those jobs.
     */
    setProjectArchived(
        orgId: string,
        projectId: string,
        archived: boolean,
        now: Date,
        jobSeed?: string
    ): Promise<boolean>
    /** Opens the project's single draft (D-03.1), based on the published revision. */
    openDraft(draft: OpenDraft): Promise<OpenDraftResult>
    /** Compare-and-set on draftVersion. Undefined when another save won or the revision is not a draft. */
    saveDraft(save: SaveDraft): Promise<RevisionRow | undefined>
    /** Only at `expectedVersion`: a save made since is not thrown away. */
    discardDraft(id: string, expectedVersion: number, now: Date): Promise<boolean>
    /** draft → pending_approval when publishing needs approval (12). Edits are refused until it is decided. */
    requestApproval(
        id: string,
        expectedVersion: number,
        summary: ChangeSummary,
        now: Date,
        submittedBy: string
    ): Promise<boolean>
    /**
     * pending_approval → draft at `expectedVersion`, so the author can keep editing. A rejection is kept on
     * it until it is submitted again; a revision its author withdraws carries none.
     */
    rejectApproval(
        id: string,
        expectedVersion: number,
        rejection: { reason: string; by: string } | null,
        now: Date
    ): Promise<boolean>
    /**
     * Publishes a draft or an approved pending revision in one atomic group: numbers it, supersedes the
     * previous revision, moves the project pointer and rebuilds every projection.
     */
    publish(revision: PublishRevision): Promise<PublishResult>
    /** For externally scoped reads, both the revision and its project must belong to the organization.
     * With `exactId`, SQLite/D1 compare all three identifiers as stored, without case folding.
     */
    getRevision(
        id: string,
        scope?: OrgScope & { projectId: string; exactId?: boolean }
    ): Promise<RevisionRow | undefined>
    getOpenRevision(projectId: string): Promise<RevisionRow | undefined>
    getPublished(projectId: string): Promise<RevisionRow | undefined>
    listRevisions(projectId: string): Promise<RevisionRow[]>
    /** Published history in descending number order, scoped to the project's organization. Limit: 1–201.
     * Set `exactIds` for a stored SQLite/D1 organization and project to avoid case folding.
     */
    pageRevisionHistory(
        scope: OrgScope,
        projectId: string,
        page: { limit: number; before?: number; exactIds?: boolean }
    ): Promise<RevisionHistoryRow[]>
    /** Environments and actions by order, everything else by id or path. */
    readProjections(projectId: string): Promise<StoredProjections>
    /**
     * The channels that send through a connection, by the published configurations of the organization's
     * projects that are not archived, by project and channel; at most `limit`. With a list of projects, only
     * theirs: none for an empty one.
     */
    connectionChannels(
        scope: OrgScope,
        connectionId: string,
        limit: number,
        projectIds?: readonly string[] | null
    ): Promise<ConnectionChannel[]>
    /** Where the organization's published configuration uses a connection, to say what keeps it; at most `limit`. */
    connectionUsages(
        scope: OrgScope,
        connectionId: string,
        limit?: number
    ): Promise<{ projectId: string; path: string }[]>
}

/** Ids are stored lowercase; Postgres compares uuids without case, so SQLite and D1 must too. */
export const sameId = (value: string) => (isUuid(value) ? value.toLowerCase() : value)
