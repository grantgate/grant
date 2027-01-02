// SPDX-License-Identifier: Apache-2.0
// A project's configuration over HTTP (.plan/09 §13.3, 03 §19): the published document, the one shared
// draft (D-03.1) written with `If-Match`, checks, and publishing, which goes through approval when the
// change can affect a protected environment (12 §17). An older revision is taken back by restoring it as the
// draft, which is then published like any other. Project roles arrive in Phase 2: until then the
// organization role decides (owners and admins configure and publish).

import { createHash } from 'node:crypto'
import { type AuthSession, isFresh, SESSION } from '@grantgate/auth'
import {
    type Change,
    type ChangeSummary,
    type ConfigIssue,
    canonicalJson,
    configIssue,
    DEFAULT_GUARDRAILS,
    diffConfig,
    documentHash,
    headerNameHider,
    LIMITS,
    migrate,
    type OrgConnection,
    type Permission,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    targetIssues,
    walkJson
} from '@grantgate/config-model'
import {
    type Clock,
    type IdGenerator,
    type PreparedPublish,
    preparePublish,
    storedText
} from '@grantgate/core'
import type { ConfigStore, ProjectRoleStore, ProjectRow, RevisionRow, RunReadStore } from '@grantgate/db'
import { type ParamsOf, said, type Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { consoleLog, type ErrorLog } from './app-error.ts'
import { readBody, readOptional } from './body.ts'
import { tooManyChecks } from './check-limit.ts'
import { type Caller, type ClientIp, callerOf } from './client-ip.ts'
import { configMembers } from './config-members.ts'
import { EXECUTOR_CHECKS, type OrgConnections, RUNNABLE_EXECUTORS } from './connectors.ts'
import { errorFields } from './error-text.ts'
import type { KeptSecretNames, OwnSecretValues } from './kept-secret-names.ts'
import {
    forbidden,
    inProject,
    type OrgAccess,
    type OrgAuth,
    orgAccess,
    type ProjectRoles,
    stepUpRefusal
} from './org-access.ts'
import { cursorUuid, readPage, writeCursor } from './paging.ts'
import { problem } from './problem.ts'
import * as api from './project-config.docs.ts'
import type { RateLimit } from './rate-limit.ts'
import { matchesRevisionHash } from './revision-hash.ts'
import { UNSTORABLE } from './unstorable.ts'

/** 12 §18; `discarded` and `withdrawn` (12 D-12.30) and `restored` are Grant's own additions. */
export type ConfigEvent = {
    type:
        | 'config.revision.discarded'
        | 'config.revision.withdrawn'
        | 'config.revision.submitted'
        | 'config.revision.approved'
        | 'config.revision.changes_requested'
        | 'config.revision.published'
        | 'config.revision.restored'
    projectId: string
    orgId: string
    revisionId: string
    actor: string
    /** Published: the revision's number. */
    number?: number
    /** Submitted and published: what the change touches. */
    summary?: ChangeSummary
    /** Changes requested: the comment. */
    reason?: string
    /** Restored: the published revision that the new draft was made from. */
    source?: { revisionId: string; number: number }
} & Caller

export interface ConfigRouteOptions {
    auth: OrgAuth
    store: Pick<
        ConfigStore,
        | 'findProject'
        | 'getPublished'
        | 'getOpenRevision'
        | 'getRevision'
        | 'pageRevisionHistory'
        | 'openDraft'
        | 'saveDraft'
        | 'discardDraft'
        | 'requestApproval'
        | 'rejectApproval'
        | 'publish'
    > &
        Pick<RunReadStore, 'listUserNames'>
    /**
     * The project roles of the caller, which add to what their organization role allows (12 §12.4), and of
     * every member, whom publishing asks who may run and approve.
     */
    roles: ProjectRoles & Pick<ProjectRoleStore, 'listApprovalCandidates'>
    clock: Clock
    ids: IdGenerator
    /** A person's checks, shared with the import routes. */
    checks: RateLimit
    /** The organization's connections, which a document's connection ids must name (03 §8, CFG-200). */
    connections: OrgConnections
    /** The secret names kept for a project, by connection: a name read and not among them is warned of. */
    keptSecrets: KeptSecretNames
    /** The values the project keeps of its own: one a protected action would newly send is warned of. */
    ownSecrets: OwnSecretValues
    /** GRANT_TRUST_PROXY's address of the caller, kept with each event. */
    clientIp: ClientIp
    onEvent?: (event: ConfigEvent) => void
    log?: ErrorLog
}

/** `GRANT_MAX_BODY_KB` default (09 §16): a document is at most 256 KB, with room for escaping. */
export const CONFIG_BODY_LIMIT = 512 * 1024

/**
 * What a document is checked against. Guardrails are what Grant starts with until organizations store their
 * own (12 §16); connections are none unless the organization's are given, so every connection id is unknown.
 */
export const CHECK_CONTEXT = {
    connections: new Map<string, OrgConnection>() as ReadonlyMap<string, OrgConnection>,
    guardrails: DEFAULT_GUARDRAILS,
    requireApprovalForProtectedScope: DEFAULT_GUARDRAILS.requireApprovalForProtectedScope,
    executorChecks: EXECUTOR_CHECKS,
    executorKinds: RUNNABLE_EXECUTORS
}

const draftBody = z.strictObject({
    document: z.record(z.string(), z.unknown()),
    /**
     * Opening a draft: the published revision the document was built from (`revisionId` of GET …/config),
     * or null when the project has none. A later publish would otherwise undo it unseen (03 §19.2).
     */
    baseRevisionId: z
        .string()
        .min(1)
        .max(100)
        .nullable()
        .optional()
        .describe(
            'Needed to open a draft: the revisionId that GET …/config answered, or null when nothing is published. Not read when saving over an open draft.'
        )
})
const restoreBody = z.strictObject({
    /** The published revision the caller read: restoring over a later one would undo that one unseen. */
    baseRevisionId: z.string().min(1).max(100)
})
const validateBody = z.strictObject({ document: z.record(z.string(), z.unknown()).optional() })
const publishBody = z.strictObject({
    acknowledgeWarnings: z
        .boolean()
        .optional()
        .describe(
            'Needed where there are warnings other than CFG-719, which have a confirmation of their own.'
        ),
    confirmProductionValues: z
        .string()
        .max(64)
        .optional()
        .describe(
            'Where a project’s own value would newly be used for a protected environment, sent by an action or posted to by a webhook channel (CFG-719): the code given with those warnings. Refused again when they are others by now.'
        )
})

/** A warning that a value of the project's own would newly be used: it is confirmed by itself. */
const isProductionValue = ({ code }: ConfigIssue) => code === 'CFG-719'

/** What confirms exactly the values of a project's own told as newly sent (CFG-719); none where none is. */
function productionValues(warnings: readonly ConfigIssue[]) {
    // Each message names the value, who set it, when and which, so a yes is to those and no others.
    const told = warnings
        .filter(isProductionValue)
        .map(({ path, message }) => JSON.stringify([path, message]))
        .sort()

    return told.length > 0
        ? createHash('sha256').update(JSON.stringify(told)).digest('hex').slice(0, 32)
        : undefined
}
const MAX_SCHEMA_VERSION = 2_147_483_647
const MAX_REJECT_REASON = 2000
const rejectBody = z.strictObject({
    reason: z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .refine((reason) => !UNSTORABLE.test(reason), 'The reason has U+0000 or half of a surrogate pair')
        // Free text can hold a credential pasted by mistake, and others read it. Hiding one can lengthen
        // it, so it is cut again after the hiding.
        .transform((reason) => storedText(reason, MAX_REJECT_REASON))
        .optional()
        .describe(
            'Required, unless you wrote the revision (you opened, saved or submitted it): you then withdraw it, with or without one.'
        )
})

/**
 * The ETag of a revision: its id and version. A new draft starts again at version 1, so the version alone
 * would let an ETag of a discarded or published draft match the next one (03 §19.2).
 */
export const etagOf = (revision: Pick<RevisionRow, 'id' | 'draftVersion'>) =>
    `"${revision.id}.${revision.draftVersion}"`

/** What a write is told of a draft that was discarded or published, and whether another is open since. */
const CLOSED = {
    discarded: {
        code: 'config.draft_discarded',
        title: 'The draft was discarded',
        none: 'The draft you read was discarded, so nothing was done. Load the configuration again and, if the change is still wanted, write it in a new draft.',
        another:
            'The draft you read was discarded, so nothing was done, and another one has been opened since. Load that one and check all of your change in it, not only your last edit.'
    },
    published: {
        code: 'config.draft_published',
        title: 'The draft was published',
        none: 'The draft you read was published, so it is no longer a draft. Load the configuration again, and write what is still missing in a new draft.',
        another:
            'The draft you read was published, so nothing was done, and another one has been opened since. Load that one and add only what the published configuration still lacks.'
    }
}

const UNSTORED = 'The draft cannot be stored'

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

/** The revision and version an `If-Match` names; undefined when none is sent, null when it is not ours. */
function readIfMatch(c: Context): { id: string; version: number } | null | undefined {
    const header = c.req.header('if-match')

    if (header === undefined) {
        return undefined
    }

    // Strong comparison only (RFC 9110 §13.1.1): exactly the ETag Grant gave, no `W/`, no `*`.
    const match = /^"([0-9a-f-]{36})\.(0|[1-9]\d{0,8})"$/i.exec(header.trim())

    return match ? { id: (match[1] as string).toLowerCase(), version: Number(match[2]) } : null
}

/**
 * What a draft has that the database cannot store, and where: a bad character, or more nesting than any
 * document has. One walk, with no path copied but the one returned.
 */
export function unstorable(
    document: unknown
): { reason: 'character' | 'depth'; pointer: Array<string | number> } | undefined {
    let found: { reason: 'character' | 'depth'; pointer: Array<string | number> } | undefined

    walkJson(document, (value, path) => {
        const key = path[path.length - 1]

        if (
            (typeof key === 'string' && UNSTORABLE.test(key)) ||
            (typeof value === 'string' && UNSTORABLE.test(value))
        ) {
            found = { reason: 'character', pointer: [...path] }
            return 'stop'
        }

        // An object or list deeper than LIMITS.depth is refused at publish anyway (CFG-407), as parseConfig
        // counts it; deeper still overflows the stack.
        if (value !== null && typeof value === 'object' && path.length > LIMITS.depth) {
            found = { reason: 'depth', pointer: [...path] }
            return 'stop'
        }

        return undefined
    })

    return found
}

export function draftView(revision: RevisionRow, names: ReadonlyMap<string, string>) {
    const person = (id: string | null) => (id === null ? null : { id, name: names.get(id) ?? null })

    return {
        id: revision.id,
        status: revision.status,
        draftVersion: revision.draftVersion,
        baseRevisionId: revision.baseRevisionId,
        editors: revision.editors,
        savedAt: revision.savedAt?.toISOString() ?? null,
        savedBy: person(revision.savedBy),
        submittedAt: revision.submittedAt?.toISOString() ?? null,
        submittedBy: person(revision.submittedBy),
        changeSummary: revision.changeSummary,
        rejection: revision.rejection && { ...revision.rejection, at: revision.rejection.at.toISOString() },
        document: revision.document
    }
}

/** A change as 03 §19.4 writes it: without what only applying it needs. */
function listedChange(change: Change): z.infer<typeof api.change> {
    const { path } = change

    switch (change.op) {
        case 'add':
            return { op: 'add', path, value: change.value }
        case 'remove':
            return { op: 'remove', path }
        case 'replace':
            return { op: 'replace', path, from: change.from, to: change.to }
        case 'reorder':
            return { op: 'reorder', path, from: change.from, to: change.to }
    }
}

/** What the draft says it is written in, when the column can hold it; checked properly at publish. */
export const schemaVersionOf = ({ schemaVersion }: Record<string, unknown>) =>
    Number.isInteger(schemaVersion) &&
    (schemaVersion as number) >= 1 &&
    (schemaVersion as number) <= MAX_SCHEMA_VERSION
        ? (schemaVersion as number)
        : SCHEMA_VERSION

export function configRoutes(options: ConfigRouteOptions): Hono {
    const app = new Hono()
    const { store } = options

    const limit = bodyLimit({
        maxSize: CONFIG_BODY_LIMIT,
        onError: (c) =>
            problem(c, {
                status: 413,
                code: 'request.too_large',
                ...said('request.too_large.config', {
                    params: { kb: CONFIG_BODY_LIMIT / 1024 },
                    title: 'Body too large',
                    detail: `A configuration request can be at most ${CONFIG_BODY_LIMIT / 1024} KB.`
                })
            })
    })

    /** A draft as it is answered. A name that cannot be read is left out: the write behind it has been made. */
    async function shown(revision: RevisionRow) {
        const writers = [revision.savedBy, revision.submittedBy].filter((id) => id !== null)
        let names = new Map<string, string>()

        try {
            names = new Map((await store.listUserNames(writers)).map(({ id, name }) => [id, name]))
        } catch (error) {
            const fields = { revisionId: revision.id, ...errorFields(error) }
            ;(options.log ?? consoleLog).error(fields, 'could not read the names of who wrote a draft')
        }

        return draftView(revision, names)
    }

    /** Whoever a check is made for, and the project it is of. */
    type CheckReader = { access: OrgAccess; project: ProjectRow }

    /** The caller, the project they name in their organization, and whether they hold `permission`. */
    async function projectFor(
        c: Context,
        permission?: Permission
    ): Promise<{ ok: true; access: OrgAccess; project: ProjectRow } | { ok: false; response: Response }> {
        const allowed = await orgAccess(c, options.auth)

        if (!allowed.ok) {
            return allowed
        }

        const ref = c.req.param('project') ?? ''
        const project = await store.findProject(allowed.access.orgId, ref)

        if (!project) {
            return {
                ok: false,
                response: problem(c, {
                    status: 404,
                    code: 'not_found',
                    ...said('not_found.config_project', {
                        params: { ref },
                        title: 'Project not found',
                        detail: `There is no project ${ref} in this organization.`
                    })
                })
            }
        }

        if (!permission) return { ok: true, access: allowed.access, project }

        const access = await inProject(allowed.access, options.roles, project.id, options.clock.now())

        if (!access.permissions.has(permission)) {
            const publishing = permission === 'project.publish'
            const { detail, words } = said(
                publishing ? 'auth.forbidden.config_publish' : 'auth.forbidden.config_change',
                {
                    params: { project: project.slug },
                    title: `Needs ${permission}`,
                    detail: `Your roles in this organization and in project ${project.slug} cannot ${publishing ? 'publish' : 'change'} its configuration. Ask a project admin for the builder role.`
                }
            )

            return { ok: false, response: forbidden(c, permission, detail, words) }
        }

        return { ok: true, access, project }
    }

    async function refreshConfigAccess(
        c: Context,
        initial: Extract<Awaited<ReturnType<typeof projectFor>>, { ok: true }>
    ): ReturnType<typeof projectFor> {
        let current: Awaited<ReturnType<typeof projectFor>>
        try {
            current = await projectFor(c, 'project.configure')
        } catch {
            return {
                ok: false,
                response: problem(c, {
                    status: 503,
                    code: 'config.access_unavailable',
                    ...said('config.access_unavailable', {
                        title: 'Could not recheck configuration access',
                        detail: 'Try again after the configuration service is available.'
                    })
                })
            }
        }
        if (!current.ok) return current
        if (
            current.access.session.user.id !== initial.access.session.user.id ||
            current.access.orgId !== initial.access.orgId ||
            current.project.id !== initial.project.id
        ) {
            const { detail, words } = said('auth.forbidden.config_continue', {
                title: 'Needs project.configure',
                detail: 'Reload the project and sign in again before continuing.'
            })

            return { ok: false, response: forbidden(c, 'project.configure', detail, words) }
        }
        return current
    }

    const noDraft = (c: Context, project: ProjectRow) =>
        problem(c, {
            status: 404,
            code: 'config.no_draft',
            title: 'No draft',
            detail: `Project ${project.slug} has no draft configuration.`,
            hint: 'Write one with PUT …/config/draft.'
        })

    /**
     * A write on a revision that is not open as it was read; `current` is the one open now, if any. A
     * revision of another id was discarded or published, and the two are told apart: only a published one
     * left the change in the published configuration.
     */
    async function conflict(
        c: Context,
        orgId: string,
        named: Pick<RevisionRow, 'id' | 'projectId'>,
        current: RevisionRow | undefined
    ) {
        const status =
            named.id === current?.id
                ? undefined
                : (
                      await store.getRevision(named.id, {
                          orgId,
                          projectId: named.projectId,
                          exactId: true
                      })
                  )?.status
        const closed =
            status === 'discarded'
                ? CLOSED.discarded
                : status === 'published' || status === 'superseded'
                  ? CLOSED.published
                  : undefined
        const open = current
            ? `The draft is now ${etagOf(current)}, not the one you read. Load it again and reapply your change.`
            : 'The draft you read is not open in this project. Load the configuration again.'

        return problem(
            c,
            {
                status: 412,
                code: closed?.code ?? 'config.draft_conflict',
                title: closed?.title ?? 'The draft changed',
                detail: closed ? closed[current ? 'another' : 'none'] : open,
                ...(current && { draftVersion: current.draftVersion })
            },
            current ? { etag: etagOf(current) } : {}
        )
    }

    /** No draft is open: a write that names one is told what became of it, and one that names none, 404. */
    function noOpenDraft(c: Context, orgId: string, project: ProjectRow) {
        const tag = readIfMatch(c)

        return tag
            ? conflict(c, orgId, { id: tag.id, projectId: project.id }, undefined)
            : noDraft(c, project)
    }

    const rebaseRequired = (
        c: Context,
        hint = 'Read GET …/config again, reapply your change, and write it as a new draft.'
    ) =>
        problem(c, {
            status: 409,
            code: 'config.rebase_required',
            title: 'Published since you read it',
            detail: 'Another revision was published after the document was read, so writing or publishing it would undo that one unseen.',
            hint
        })

    const approvalRebaseRequired = (c: Context) =>
        problem(c, {
            status: 409,
            code: 'config.rebase_required',
            title: 'Published since it was submitted',
            detail: 'Another revision was published after this one was written, so approving it would undo that one unseen.',
            hint: 'Reject the revision so its author can start again from the published configuration.'
        })

    /** A write that lost a race: the revision moved on, was closed, or was submitted for approval meanwhile. */
    async function lostRace(c: Context, orgId: string, revision: RevisionRow) {
        const now = await store.getOpenRevision(revision.projectId)

        return now?.id === revision.id && now.status === 'pending_approval'
            ? pendingApproval(c)
            : conflict(c, orgId, revision, now)
    }

    const pendingApproval = (c: Context) =>
        problem(c, {
            status: 409,
            code: 'config.pending_approval',
            title: 'Waiting for approval',
            detail: 'The revision was submitted for approval and cannot change until someone who can publish approves or rejects it.'
        })

    const badIfMatch = (c: Context) =>
        problem(c, {
            status: 400,
            code: 'validation.failed',
            ...said('validation.failed.if_match', {
                title: 'If-Match not understood',
                detail: 'Send If-Match with exactly the ETag Grant answered for the revision, such as "0193….3": not a weak (W/) one, and not *, which would act on an edit nobody read.'
            })
        })

    /**
     * The caller must name the revision and version they read: none sent is 428, one that is not ours is
     * 400, another revision or version is 412. Undefined when it matches.
     */
    async function precondition(
        c: Context,
        orgId: string,
        current: RevisionRow
    ): Promise<Response | undefined> {
        const tag = readIfMatch(c)

        if (tag === undefined) {
            return problem(
                c,
                {
                    status: 428,
                    code: 'config.draft_conflict',
                    title: 'If-Match required',
                    detail: `Send If-Match with the ETag you read (now ${etagOf(current)}), so nobody acts on an edit they have not seen.`,
                    draftVersion: current.draftVersion
                },
                { etag: etagOf(current) }
            )
        }

        if (tag === null) {
            return badIfMatch(c)
        }

        return tag.id === current.id && tag.version === current.draftVersion
            ? undefined
            : conflict(c, orgId, { id: tag.id, projectId: current.projectId }, current)
    }

    /** Why warnings that were not said to be read stop a publish; nothing where each was. */
    function unread(
        c: Context,
        { warnings }: Extract<PreparedPublish, { ok: true }>,
        body: z.infer<typeof publishBody>,
        what: string
    ) {
        const values = productionValues(warnings)
        const told = { warnings, ...(values && { confirmProductionValues: values }) }

        // The values have a confirmation of their own, and this yes is not to them.
        if (warnings.some((warning) => !isProductionValue(warning)) && !body.acknowledgeWarnings) {
            return problem(c, {
                status: 422,
                code: 'config.unacknowledged_warnings',
                title: 'Warnings to acknowledge',
                detail: `The configuration has warnings. Read them, then ${what} again with "acknowledgeWarnings": true.`,
                ...told
            })
        }
        // It names the values as they were told, so it is no yes to others.
        if (!values || body.confirmProductionValues === values) return undefined

        return problem(c, {
            status: 422,
            code: 'config.unconfirmed_values',
            ...said('config.unconfirmed_values', {
                params: { confirm: values },
                title: 'Values to confirm',
                detail: 'This would newly use, for a protected environment, values that the project set itself (CFG-719), so nothing was done. Read those warnings, then send the request again.',
                hint: `Send "confirmProductionValues": "${values}" with it.`
            }),
            ...told
        })
    }

    const badPublishBody = (c: Context, errors: object[]) =>
        problem(c, {
            status: 422,
            code: 'validation.failed',
            ...said('validation.failed.publish_body', {
                title: 'The request is not valid',
                detail: 'Send {} or {"acknowledgeWarnings": true}.'
            }),
            errors
        })

    const invalid = (c: Context, prepared: Extract<PreparedPublish, { ok: false }>) =>
        problem(c, {
            status: 422,
            code: 'config.invalid',
            ...said('config.invalid.publish', {
                params: { n: prepared.errors.length },
                title: 'The configuration has errors',
                detail: `${prepared.errors.length} error${prepared.errors.length === 1 ? '' : 's'} must be fixed before it can be published.`
            }),
            errors: prepared.errors,
            warnings: prepared.warnings
        })

    /** Publishes a checked revision; answers what came of it. */
    async function publishRevision(
        c: Context,
        project: ProjectRow,
        revision: RevisionRow,
        prepared: Extract<PreparedPublish, { ok: true }>,
        actor: { orgId: string; userId: string; session: AuthSession },
        approved: boolean
    ) {
        const { config } = prepared
        const hash = await documentHash(config)
        const slugTaken = () => {
            const { slug } = config.project

            return problem(c, {
                status: 409,
                code: 'project.slug_taken',
                ...said(approved ? 'project.slug_taken.approve' : 'project.slug_taken.publish', {
                    params: { slug },
                    title: 'Slug taken',
                    detail: `Another project in this organization is ${slug}.`,
                    hint: approved
                        ? 'Reject the revision with that reason, so its author changes project.slug and submits it again.'
                        : 'Change project.slug in the draft.'
                })
            })
        }

        // 12 §6.1, §17.2: published directly or approved, a protected change needs a passkey confirmation. The
        // session is the one read after the body, and the write does not check it: one revoked since still
        // publishes, as no configuration write checks its session.
        if (prepared.summary.touchesProtected && !isFresh(actor.session, options.clock.now())) {
            // Confirming would not free a slug that is taken, so that is said first. A request that goes on
            // has it checked by the write, which also sees one taken meanwhile.
            const holder = await store.findProject(actor.orgId, config.project.slug)
            if (holder && holder.id !== project.id && holder.slug === config.project.slug) return slugTaken()

            const what = 'Publishing a change that can affect a protected environment'
            const refusal = await stepUpRefusal(
                options.auth,
                actor.userId,
                what,
                'send the request again',
                true,
                'config'
            )
            // The other refusals of step-up are worded where they are shown, or name what the server lacks.
            if (refusal.code !== 'auth.passkey_required') return problem(c, refusal)

            return problem(c, {
                ...refusal,
                ...said('auth.passkey_required.config', {
                    params: { minutes: SESSION.freshSeconds / 60 },
                    title: refusal.title,
                    detail: refusal.detail
                })
            })
        }

        const result = await store.publish({
            id: revision.id,
            expectedStatus: approved ? 'pending_approval' : 'draft',
            expectedVersion: revision.draftVersion,
            document: config,
            documentHash: hash,
            schemaVersion: SCHEMA_VERSION,
            changeSummary: prepared.summary,
            projections: projectConfig(config),
            project: {
                slug: config.project.slug,
                name: config.project.name,
                icon: config.project.icon,
                color: config.project.color,
                description: config.project.description
            },
            publishedBy: actor.userId,
            now: options.clock.now()
        })

        if (result.published) {
            const event = {
                projectId: project.id,
                orgId: actor.orgId,
                revisionId: revision.id,
                actor: `user:${actor.userId}`,
                ...callerOf(c, options.clientIp)
            }

            if (approved) {
                options.onEvent?.({
                    type: 'config.revision.approved',
                    ...event,
                    number: result.number,
                    summary: prepared.summary
                })
            }

            options.onEvent?.({
                type: 'config.revision.published',
                ...event,
                number: result.number,
                summary: prepared.summary
            })
            return c.json({
                status: 'published',
                revisionId: revision.id,
                number: result.number
            } satisfies z.infer<typeof api.nowPublished>)
        }

        switch (result.reason) {
            case 'slug_taken':
                return slugTaken()
            case 'connection_missing':
                return problem(c, {
                    status: 409,
                    code: 'config.connection_missing',
                    ...said(
                        approved ? 'config.connection_missing.approve' : 'config.connection_missing.publish',
                        {
                            title: 'Connection deleted',
                            detail: 'A connection this configuration uses was deleted while it was being published, so nothing was published.',
                            hint: approved
                                ? 'Reject the revision with that reason, so its author chooses another connection.'
                                : 'Choose another connection in the draft, then publish again.'
                        }
                    )
                })
            case 'rebase':
                return approved ? approvalRebaseRequired(c) : rebaseRequired(c)
            default: {
                const current = await store.getOpenRevision(project.id)
                if (!approved && current?.id === revision.id && current.status === 'pending_approval')
                    return pendingApproval(c)
                return conflict(c, actor.orgId, revision, current)
            }
        }
    }

    /** A revision in this project's history: one that is published, or was. */
    async function historyRevision(orgId: string, projectId: string, id: string) {
        if (!cursorUuid(id)) return undefined
        const revision = await store.getRevision(id, { orgId, projectId, exactId: true })
        if (revision?.status !== 'published' && revision?.status !== 'superseded') return undefined
        return revision.number === null
            ? undefined
            : { ...revision, status: revision.status, number: revision.number }
    }

    const revisionMissing = (c: Context) =>
        problem(c, {
            status: 404,
            code: 'not_found',
            ...said('not_found.published_revision', {
                title: 'Published revision not found',
                detail: 'Choose a revision from this project’s published history.'
            })
        })

    const revisionUnavailable = (c: Context) =>
        problem(c, {
            status: 503,
            code: 'config.revision_unavailable',
            ...said('config.revision_unavailable', {
                title: 'Could not load the published revision',
                detail: 'Retry the request. If the problem persists, ask an administrator to check the server.'
            })
        })

    // For a builder to say beside a field what it may not be weakened to.
    app.get('/:project/config/guardrails', describe(api.guardrails))
    app.get('/:project/config/guardrails', async (c) => {
        const found = await projectFor(c)

        if (!found.ok) {
            return found.response
        }

        const { guardrails, requireApprovalForProtectedScope } = CHECK_CONTEXT

        return c.json({
            minApprovalsOnProtected: guardrails.minApprovalsOnProtected ?? 0,
            preventSelfApprovalOnProtected: guardrails.preventSelfApprovalOnProtected ?? false,
            requireApprovalForProtectedScope
        } satisfies z.infer<typeof api.guardrailValues>)
    })

    app.get('/:project/config', describe(api.published))
    app.get('/:project/config', async (c) => {
        const found = await projectFor(c)

        if (!found.ok) {
            return found.response
        }

        const published = found.project.publishedRevisionId
            ? await store.getPublished(found.project.id)
            : undefined

        if (!published) {
            return problem(c, {
                status: 404,
                code: 'project.not_published',
                title: 'Project not published',
                detail: `Project ${found.project.slug} has no published configuration yet.`
            })
        }

        return c.json({
            revisionId: published.id,
            // A published revision has its number.
            number: published.number as number,
            publishedBy: published.publishedBy,
            publishedAt: published.publishedAt?.toISOString() ?? null,
            document: published.document
        } satisfies z.infer<typeof api.publishedConfig>)
    })

    /**
     * The revisions the two sides of a comparison name, as stored: the open draft, what is published, or a
     * revision of this project's history. Null where nothing is published.
     */
    async function storedSides(
        c: Context,
        orgId: string,
        project: ProjectRow,
        refs: readonly string[]
    ): Promise<{ response: Response } | { rows: Array<RevisionRow | null> }> {
        // Read once, so that two sides asking for the draft see the same one.
        let draft: RevisionRow | undefined
        const rows: Array<RevisionRow | null> = []

        for (const ref of refs) {
            if (ref === 'draft') {
                draft ??= await store.getOpenRevision(project.id)
                if (!draft) return { response: noDraft(c, project) }
                rows.push(draft)
                continue
            }
            const id = ref === 'published' ? project.publishedRevisionId : ref
            const revision = id === null ? null : await historyRevision(orgId, project.id, id)
            if (revision === undefined) return { response: revisionMissing(c) }
            rows.push(revision)
        }

        return { rows }
    }

    /** Whether the draft was opened from another revision than the one it is compared with as published. */
    function openedFromAnother(refs: readonly string[], rows: ReadonlyArray<RevisionRow | null>) {
        const draft = rows[refs.indexOf('draft')]
        const published = rows[refs.indexOf('published')]

        return !!draft && published !== undefined && draft.baseRevisionId !== (published?.id ?? null)
    }

    /**
     * One side of a comparison, read as publishing reads it (migrated, every default filled in). Nothing
     * published is an empty document.
     */
    function comparedSide(
        c: Context,
        ref: string,
        row: RevisionRow | null
    ): { response: Response } | { side: z.infer<typeof api.comparedSide>; document: unknown } {
        if (!row) return { side: null, document: {} }

        const { id, status, number, draftVersion } = row
        const { config, issues } = parseConfig(row.document)

        if (config) {
            const open = ref === 'draft' && { draftVersion }
            return { side: { revisionId: id, status, number, ...open }, document: config }
        }

        if (ref === 'draft') {
            return {
                response: problem(c, {
                    status: 422,
                    code: 'config.invalid',
                    ...said('config.invalid.compare', {
                        title: 'The configuration has errors',
                        detail: 'The draft cannot be read as a configuration, so it cannot be compared. Fix these errors first.'
                    }),
                    errors: issues
                })
            }
        }

        const newer = issues.find(({ code }) => code === 'CFG-107')
        const title = 'The revision cannot be read'
        // A newer Grant adds fields without a new schemaVersion (03 §20), which looks like damage here.
        const text = newer
            ? said('config.unreadable.compare_newer', {
                  params: newer.params as ParamsOf<'config.unreadable.compare_newer'>,
                  title,
                  detail: newer.message,
                  hint: 'Upgrade Grant, or compare other revisions.'
              })
            : said('config.unreadable.compare', {
                  title,
                  detail: 'This server cannot read what is stored for this revision as a project configuration, so it cannot be compared.',
                  hint: 'A newer Grant may have written it: upgrade Grant. If not, ask a Grant administrator to check the stored revision.'
              })

        return { response: problem(c, { status: 409, code: 'config.unreadable', ...text }) }
    }

    // What changes from one configuration to another, field by field (03 §19.4): by default, what publishing
    // the draft would change. It shows parts of whole documents, so it asks for what reading those asks for.
    app.use('/:project/config/diff', async (c, next) => {
        await next()
        c.res.headers.set('cache-control', 'no-store')
    })

    app.get('/:project/config/diff', describe(api.diff))
    app.get('/:project/config/diff', async (c) => {
        const refs = [c.req.query('from') ?? 'published', c.req.query('to') ?? 'draft'] as const
        let found: Awaited<ReturnType<typeof projectFor>> | undefined
        let stored: Awaited<ReturnType<typeof storedSides>>

        // Only the reads: a fault in comparing what was read is not one to try again.
        try {
            found = await projectFor(c, 'project.configure')
            if (!found.ok) return found.response
            const { orgId } = found.access
            stored = await storedSides(c, orgId, found.project, refs)

            // A publish between reading the project and the draft pairs the draft with what was published
            // before the revision it was opened from. Read again, once: a draft that really is older than
            // what is published is compared as it is.
            if ('rows' in stored && openedFromAnother(refs, stored.rows)) {
                const project = await store.findProject(orgId, found.project.id)
                if (project) stored = await storedSides(c, orgId, project, refs)
            }
        } catch (error) {
            const ids = found?.ok && { orgId: found.access.orgId, projectId: found.project.id }
            const fields = { ...ids, ...errorFields(error) }
            ;(options.log ?? consoleLog).error(fields, 'what to compare could not be read')
            // Either side may be the draft, so this does not say which read failed.
            return problem(c, {
                status: 503,
                code: 'config.revision_unavailable',
                ...said('config.compare_unavailable', {
                    title: 'Could not load what to compare',
                    detail: 'Retry the request. If the problem persists, ask an administrator to check the server.'
                })
            })
        }

        if ('response' in stored) return stored.response
        const [fromRow = null, toRow = null] = stored.rows
        const from = comparedSide(c, refs[0], fromRow)
        if ('response' in from) return from.response
        const to = comparedSide(c, refs[1], toRow)
        if ('response' in to) return to.response

        return c.json({
            from: from.side,
            to: to.side,
            changes: diffConfig(from.document, to.document).map(listedChange)
        } satisfies z.infer<typeof api.compared>)
    })

    app.get('/:project/config/revisions', describe(api.revisions))
    app.get('/:project/config/revisions', async (c) => {
        c.header('cache-control', 'no-store')
        const unavailable = () =>
            problem(c, {
                status: 503,
                code: 'config.history_unavailable',
                ...said('config.history_unavailable', {
                    title: 'Could not load configuration history',
                    detail: 'Try again with the same page parameters.'
                })
            })
        let found: Awaited<ReturnType<typeof projectFor>>
        try {
            found = await projectFor(c)
        } catch {
            return unavailable()
        }
        if (!found.ok) return found.response
        const cursor = c.req.query('cursor')
        const page = readPage(c, ([projectId, number, ...rest]) =>
            rest.length === 0 &&
            projectId === found.project.id &&
            typeof number === 'number' &&
            Number.isSafeInteger(number) &&
            number >= 1 &&
            cursor === writeCursor([found.project.id, number])
                ? number
                : null
        )
        if (!page.ok) return page.response
        try {
            const rows = await store.pageRevisionHistory({ orgId: found.access.orgId }, found.project.id, {
                limit: page.limit + 1,
                before: page.after,
                exactIds: true
            })
            const revisions = rows.slice(0, page.limit)
            const last = revisions.at(-1)
            return c.json({
                items: revisions.map(({ id, number, status, publishedAt }) => ({
                    revisionId: id,
                    number,
                    status,
                    publishedAt: publishedAt?.toISOString() ?? null
                })),
                nextCursor:
                    last && rows.length > page.limit ? writeCursor([found.project.id, last.number]) : null
            } satisfies z.infer<typeof api.history>)
        } catch {
            return unavailable()
        }
    })

    app.use('/:project/config/revisions/:revisionId', async (c, next) => {
        await next()
        c.res.headers.set('cache-control', 'no-store')
    })

    app.get('/:project/config/revisions/:revisionId', describe(api.revision))
    app.get('/:project/config/revisions/:revisionId', async (c) => {
        try {
            // Older documents can contain settings since removed from the current public project view.
            const found = await projectFor(c, 'project.configure')
            if (!found.ok) return found.response
            const revision = await historyRevision(
                found.access.orgId,
                found.project.id,
                c.req.param('revisionId')
            )
            if (!revision) return revisionMissing(c)
            return c.json({
                revisionId: revision.id,
                number: revision.number,
                status: revision.status,
                publishedAt: revision.publishedAt?.toISOString() ?? null,
                document: revision.document
            } satisfies z.infer<typeof api.oneRevision>)
        } catch {
            return revisionUnavailable(c)
        }
    })

    // An older configuration taken back as the draft (03 §19.1, 04 D-04.10). Publishing it is a publish like
    // any other, so there is no second way past the checks and the approval there.
    app.post('/:project/config/revisions/:revisionId/restore-draft', describe(api.restoreDraft, restoreBody))
    app.post('/:project/config/revisions/:revisionId/restore-draft', async (c) => {
        const found = await projectFor(c, 'project.configure')
        if (!found.ok) return found.response

        const tooLarge = await limit(c, async () => {})
        if (tooLarge) return tooLarge
        const body = await readBody(c, restoreBody)
        if (!body.ok)
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                ...said('validation.failed.restore_body', {
                    title: 'The request is not valid',
                    detail: 'Send {"baseRevisionId": "…"}: the revisionId that GET …/config answered.'
                }),
                errors: body.issues
            })

        // Asked again before anything is said of the draft: the caller may have lost access meanwhile.
        const refreshed = await refreshConfigAccess(c, found)
        if (!refreshed.ok) return refreshed.response
        const { project, access } = refreshed

        let source: Awaited<ReturnType<typeof historyRevision>>
        try {
            source = await historyRevision(access.orgId, project.id, c.req.param('revisionId'))
        } catch {
            return revisionUnavailable(c)
        }
        if (!source) return revisionMissing(c)

        const published = project.publishedRevisionId
        const stale = () =>
            rebaseRequired(
                c,
                'Read GET …/config again, then restore with its revisionId if you still want to.'
            )
        if (body.value.baseRevisionId.toLowerCase() !== published) return stale()

        const unreadable = (text: { detail: string; hint: string; words?: Words }) =>
            problem(c, {
                status: 409,
                code: 'config.unreadable',
                title: 'The revision cannot be read',
                ...text
            })
        if (!matchesRevisionHash(source)) {
            const ids = { orgId: access.orgId, projectId: project.id, revisionId: source.id }
            ;(options.log ?? consoleLog).error(ids, 'a stored revision does not match its hash')
            return unreadable(
                said('config.unreadable.changed', {
                    title: 'The revision cannot be read',
                    detail: 'What is stored for this revision is not what was published, so it was not restored.',
                    hint: 'Ask a Grant administrator to check the stored revision.'
                })
            )
        }
        // Found before the write: a draft opened from such a document could not be answered with.
        const notConfiguration = () =>
            unreadable(
                said('config.unreadable.not_configuration', {
                    title: 'The revision cannot be read',
                    detail: 'What is stored for this revision is not a project configuration, so it was not restored.',
                    hint: 'Ask a Grant administrator to check the stored revision.'
                })
            )
        if (!isObject(source.document)) return notConfiguration()
        const migrated = migrate(source.document)
        if (migrated.issue) {
            const { code, message, params } = migrated.issue
            const text = { detail: message, hint: 'Upgrade Grant, or restore another revision.' }
            // What else is wrong with a version cannot be in a revision that was published.
            if (code !== 'CFG-107') return unreadable(text)

            return unreadable(
                said('config.unreadable.newer', {
                    params: params as ParamsOf<'config.unreadable.newer'>,
                    title: 'The revision cannot be read',
                    ...text
                })
            )
        }
        const old = migrated.document.project
        if (!isObject(old)) return notConfiguration()

        // The slug is the project's address, so it stays as it is now.
        const document = { ...migrated.document, project: { ...old, slug: project.slug } }
        // What was published has a slug of its own.
        const slugKept =
            old.slug === project.slug ? undefined : { slug: project.slug, inRevision: old.slug as string }
        const userId = access.session.user.id
        const view = async (draft: RevisionRow) =>
            ({ ...(await shown(draft)), ...(slugKept && { slugKept }) }) satisfies z.infer<
                typeof api.restored
            >
        const restored = (draft: Pick<RevisionRow, 'id'>) =>
            options.onEvent?.({
                type: 'config.revision.restored',
                projectId: project.id,
                orgId: access.orgId,
                revisionId: draft.id,
                actor: `user:${userId}`,
                source: { revisionId: source.id, number: source.number },
                ...callerOf(c, options.clientIp)
            })

        const draft = {
            id: options.ids.next(),
            orgId: access.orgId,
            projectId: project.id,
            document,
            baseRevisionId: published,
            schemaVersion: SCHEMA_VERSION,
            authorId: userId,
            now: options.clock.now()
        }
        let opened = await store.openDraft(draft)
        // A draft in the way may be gone by the time it is read: nothing was published, so ask once more.
        if (!opened.created && opened.reason === 'rebase' && opened.publishedRevisionId === published)
            opened = await store.openDraft(draft)

        if (opened.created) {
            restored(opened.draft)
            return c.json(await view(opened.draft), 201, { etag: etagOf(opened.draft) })
        }
        if (opened.reason === 'rebase') return stale()

        const { existing } = opened
        if (existing.status === 'pending_approval') return pendingApproval(c)

        // This request again, its first answer lost: the draft it opened, while nobody has touched it.
        const untouched =
            existing.draftVersion === 1 &&
            existing.editors.length === 1 &&
            existing.editors[0] === userId &&
            existing.baseRevisionId === published &&
            canonicalJson(existing.document) === canonicalJson(document)
        if (untouched) {
            // The first answer may have been lost before the event was emitted, so it is emitted here too:
            // it can then appear twice.
            restored(existing)
            return c.json(await view(existing), 200, { etag: etagOf(existing) })
        }

        return problem(
            c,
            {
                status: 409,
                code: 'config.draft_open',
                ...said('config.draft_open', {
                    params: { project: project.slug },
                    title: 'A draft is already open',
                    detail: `Project ${project.slug} has a draft, and restoring would throw its edits away.`,
                    hint: 'Publish it, or discard it with DELETE …/config/draft and its ETag, then restore again.'
                }),
                draftVersion: existing.draftVersion
            },
            { etag: etagOf(existing) }
        )
    })

    app.get('/:project/config/draft', describe(api.draft))
    app.get('/:project/config/draft', async (c) => {
        const found = await projectFor(c, 'project.configure')

        if (!found.ok) {
            return found.response
        }

        const draft = await store.getOpenRevision(found.project.id)

        return draft ? c.json(await shown(draft), 200, { etag: etagOf(draft) }) : noDraft(c, found.project)
    })

    app.put('/:project/config/draft', describe(api.saveDraft, draftBody))
    app.put('/:project/config/draft', async (c) => {
        const found = await projectFor(c, 'project.configure')

        if (!found.ok) {
            return found.response
        }

        const tag = readIfMatch(c)

        if (tag === null) {
            return badIfMatch(c)
        }

        const tooLarge = await limit(c, async () => {})
        if (tooLarge) return tooLarge
        const body = await readBody(c, draftBody)

        if (!body.ok) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'The draft is not valid',
                detail: 'Send {"document": {…}} with the whole configuration document.',
                errors: body.issues
            })
        }

        const refreshed = await refreshConfigAccess(c, found)
        if (!refreshed.ok) return refreshed.response
        const { project, access } = refreshed
        const { document } = body.value

        const cannot = unstorable(document)

        if (cannot) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                ...(cannot.reason === 'depth'
                    ? said('validation.failed.draft_depth', {
                          params: { max: LIMITS.depth },
                          title: UNSTORED,
                          detail: `The document is nested more than ${LIMITS.depth} levels deep. Flatten it and save again.`
                      })
                    : said('validation.failed.draft_unstorable', {
                          title: UNSTORED,
                          detail: 'The document has the character U+0000 or half of a surrogate pair in a value or key. Remove it and save again.'
                      }))
            })
        }

        let nonFinite = false
        walkJson(document, (value) => {
            if (typeof value === 'number' && !Number.isFinite(value)) {
                nonFinite = true
                return 'stop'
            }
        })
        if (nonFinite)
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                ...said('validation.failed.draft_number', {
                    title: UNSTORED,
                    detail: 'The document has a number outside the supported JSON range. Use a finite number and save again.'
                })
            })

        const now = options.clock.now()
        const current = await store.getOpenRevision(project.id)

        /** Refuses a target this save newly writes: once stored, its token is in the system. */
        const targetRefused = async () => {
            if (targetIssues(document, { refuse: true }).length === 0) return
            const published = project.publishedRevisionId ? await store.getPublished(project.id) : undefined
            // What the caller can read already stands: else a project that has one could save nothing.
            const standing = [current?.document, published?.document]
            const errors = targetIssues(document, { refuse: true, standing })
            if (errors.length === 0) return

            return problem(c, {
                status: 422,
                code: 'config.target_refused',
                ...said('config.target_refused', {
                    title: 'A target cannot be saved',
                    detail: 'Nothing was saved. Write the target of each channel listed in errors as its entry says, then save again.'
                }),
                errors
            })
        }

        if (current) {
            const refused = await precondition(c, access.orgId, current)

            if (refused) {
                return refused
            }

            if (current.status === 'pending_approval') {
                return problem(c, {
                    status: 409,
                    code: 'config.pending_approval',
                    title: 'Waiting for approval',
                    detail: 'The draft was submitted for approval and cannot change until it is approved or rejected.'
                })
            }

            const unfit = await targetRefused()
            if (unfit) return unfit

            const saved = await store.saveDraft({
                id: current.id,
                document,
                schemaVersion: schemaVersionOf(document),
                expectedVersion: current.draftVersion,
                editorId: access.session.user.id,
                now
            })

            return saved
                ? c.json(await shown(saved), 200, { etag: etagOf(saved) })
                : lostRace(c, access.orgId, current)
        }

        if (tag !== undefined) {
            // The draft the caller edited is gone.
            return conflict(c, access.orgId, { id: tag.id, projectId: project.id }, undefined)
        }

        const base = body.value.baseRevisionId

        if (base === undefined) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'Say what the draft starts from',
                detail: 'Opening a draft needs "baseRevisionId": the revisionId GET …/config answered, or null when nothing is published.',
                errors: [
                    { pointer: '/baseRevisionId', code: 'required', message: 'Required to open a draft' }
                ]
            })
        }

        if ((base?.toLowerCase() ?? null) !== project.publishedRevisionId) {
            return rebaseRequired(c)
        }

        const unfit = await targetRefused()
        if (unfit) return unfit

        const opened = await store.openDraft({
            id: options.ids.next(),
            orgId: access.orgId,
            projectId: project.id,
            document,
            baseRevisionId: project.publishedRevisionId,
            schemaVersion: schemaVersionOf(document),
            authorId: access.session.user.id,
            now
        })

        if (opened.created) {
            return c.json(await shown(opened.draft), 201, { etag: etagOf(opened.draft) })
        }

        // Someone opened one in between: like any write over an open draft, it needs its ETag.
        if (opened.reason === 'open') {
            return (await precondition(c, access.orgId, opened.existing)) as Response
        }

        // Someone published in between: the caller reads the configuration again.
        return rebaseRequired(c)
    })

    app.delete('/:project/config/draft', describe(api.discardDraft))
    app.delete('/:project/config/draft', async (c) => {
        const found = await projectFor(c, 'project.configure')

        if (!found.ok) {
            return found.response
        }

        const draft = await store.getOpenRevision(found.project.id)

        if (!draft) {
            return noOpenDraft(c, found.access.orgId, found.project)
        }

        if (draft.status === 'pending_approval') {
            return problem(c, {
                status: 409,
                code: 'config.pending_approval',
                title: 'Waiting for approval',
                detail: 'Reject the submitted revision first; it then becomes a draft that can be discarded.'
            })
        }

        // Discarding drops everyone's edits: only the version the caller saw.
        const refused = await precondition(c, found.access.orgId, draft)

        if (refused) {
            return refused
        }

        if (!(await store.discardDraft(draft.id, draft.draftVersion, options.clock.now()))) {
            return lostRace(c, found.access.orgId, draft)
        }

        options.onEvent?.({
            type: 'config.revision.discarded',
            projectId: found.project.id,
            orgId: found.access.orgId,
            revisionId: draft.id,
            actor: `user:${found.access.session.user.id}`,
            ...callerOf(c, options.clientIp)
        })
        return c.body(null, 204)
    })

    app.post('/:project/config/validate', describe(api.validate, validateBody))
    app.post('/:project/config/validate', async (c) => {
        const found = await projectFor(c, 'project.configure')

        if (!found.ok) {
            return found.response
        }

        if (!options.checks.take(found.access.session.user.id)) return tooManyChecks(c)

        // No body checks the draft; a body brings its own document.
        const tooLarge = await limit(c, async () => {})
        if (tooLarge) return tooLarge
        const body = await readOptional(c, validateBody)

        if (!body.ok) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'Not a document to check',
                detail: 'Send {"document": {…}}, or nothing to check the draft.',
                errors: body.issues
            })
        }

        const refreshed = await refreshConfigAccess(c, found)
        if (!refreshed.ok) return refreshed.response
        if (body.value.document && c.req.header('if-match') !== undefined) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'Choose which configuration to check',
                detail: 'Send a document without If-Match, or send an empty body with the stored draft ETag.'
            })
        }
        const draft = body.value.document ? undefined : await store.getOpenRevision(refreshed.project.id)
        if (draft && c.req.header('if-match') !== undefined) {
            const refused = await precondition(c, refreshed.access.orgId, draft)
            if (refused) return refused
        }
        const document = body.value.document ?? draft?.document

        if (document === undefined) {
            return noDraft(c, refreshed.project)
        }

        const base = await readPublishBase(
            c,
            refreshed.project,
            refreshed.access.orgId,
            draft ? draft.baseRevisionId : refreshed.project.publishedRevisionId,
            draft?.status === 'pending_approval'
        )
        if (!base.ok) return base.response
        const checks = await readCheckContext(c, refreshed)
        if (!checks.ok) return checks.response
        const prepared = preparePublish(document, base.document, checks.context)

        const cannot = unstorable(document)
        if (cannot?.reason === 'character') {
            // A bad key has no safe field pointer; point to its containing object instead.
            const badKey = cannot.pointer.findIndex(
                (part) => typeof part === 'string' && UNSTORABLE.test(part)
            )
            const pointer = badKey < 0 ? cannot.pointer : cannot.pointer.slice(0, badKey)
            const issue = configIssue(
                null,
                'CFG-103',
                pointer,
                badKey < 0
                    ? said('CFG-103.unstorable', {
                          message:
                              'Text has U+0000 or an unpaired surrogate, which cannot be stored. Remove it and try again.'
                      })
                    : said('CFG-103.unstorable_key', {
                          message:
                              'This object contains a key with U+0000 or an unpaired surrogate. Rename the key and try again.'
                      })
            )
            const errors = prepared.ok ? [] : prepared.errors
            if (!errors.some(({ code, params }) => code === 'CFG-407' && params?.normalized !== true)) {
                // A schema diagnostic can contain the malformed key or a malformed identity in its path.
                const safe = (item: ReturnType<typeof configIssue>) =>
                    !UNSTORABLE.test(item.path) &&
                    !UNSTORABLE.test(item.message) &&
                    !item.pointer.some((part) => typeof part === 'string' && UNSTORABLE.test(part))
                return c.json({
                    valid: false,
                    errors: [
                        ...errors
                            .filter(
                                (item) =>
                                    safe(item) &&
                                    // Said once: a connector's finding there is about the same text.
                                    !(
                                        (item.code === issue.code || item.code.startsWith('executor.')) &&
                                        item.pointer.length === pointer.length &&
                                        item.pointer.every((part, index) => part === pointer[index])
                                    )
                            )
                            .map(({ params: _params, ...item }) => item),
                        headerNameHider(document)(issue)
                    ],
                    warnings: prepared.warnings.filter(safe).map(({ params: _params, ...item }) => item)
                } satisfies z.infer<typeof api.checked>)
            }
        }

        return c.json(
            (prepared.ok
                ? {
                      valid: true,
                      errors: [],
                      warnings: prepared.warnings,
                      summary: prepared.summary,
                      requiresApproval: prepared.requiresApproval,
                      confirmProductionValues: productionValues(prepared.warnings)
                  }
                : { valid: false, errors: prepared.errors, warnings: prepared.warnings }) satisfies z.infer<
                typeof api.checked
            >
        )
    })

    /** What publishing checks a project's document against, as it is now. */
    async function readCheckContext(c: Context, { access, project: { id: projectId } }: CheckReader) {
        const { orgId } = access
        // Who is told may see the addresses of the accounts named to them, or may not.
        const addresses = access.permissions.has('project.access.manage')
        // Validate, publish and approve all ask: the words are true of each.
        const unavailable = (
            error: unknown,
            what: 'connections' | 'members',
            code: 'config.connections_unavailable' | 'config.members_unavailable'
        ) => {
            const fields = { orgId, projectId, ...errorFields(error) }
            ;(options.log ?? consoleLog).error(
                fields,
                `the ${what} to check a project with could not be read`
            )
            return {
                ok: false as const,
                response: problem(c, {
                    status: 503,
                    code,
                    ...said(code, {
                        title: `Could not load the ${what}`,
                        detail: `Nothing was changed. Try again after the store of ${what} is available.`
                    })
                })
            }
        }
        let connections: Awaited<ReturnType<OrgConnections>>
        let keptSecrets: Awaited<ReturnType<KeptSecretNames>>
        let ownSecrets: Awaited<ReturnType<OwnSecretValues>>
        try {
            connections = await options.connections(orgId)
            keptSecrets = await options.keptSecrets(orgId, projectId)
            ownSecrets = await options.ownSecrets(orgId, projectId, addresses)
        } catch (error) {
            return unavailable(error, 'connections', 'config.connections_unavailable')
        }
        let candidates: Awaited<ReturnType<ProjectRoleStore['listApprovalCandidates']>>
        try {
            const now = options.clock.now()
            candidates = await options.roles.listApprovalCandidates({ orgId }, projectId, now)
        } catch (error) {
            return unavailable(error, 'members', 'config.members_unavailable')
        }
        const members = configMembers(candidates)

        const project = { id: projectId }
        const context = { ...CHECK_CONTEXT, connections, project, keptSecrets, ownSecrets, members }

        return { ok: true as const, context }
    }

    async function readPublishBase(
        c: Context,
        project: ProjectRow,
        orgId: string,
        baseRevisionId: string | null,
        pending = false
    ): Promise<{ ok: true; document: unknown } | { ok: false; response: Response }> {
        if (baseRevisionId !== project.publishedRevisionId)
            return { ok: false, response: pending ? approvalRebaseRequired(c) : rebaseRequired(c) }
        if (baseRevisionId === null) return { ok: true, document: undefined }
        let published: RevisionRow | undefined
        try {
            published = await store.getRevision(baseRevisionId, { orgId, projectId: project.id })
        } catch {
            return {
                ok: false,
                response: problem(c, {
                    status: 503,
                    code: 'config.base_read_unavailable',
                    ...said('config.base_read_unavailable', {
                        title: 'Could not load the draft base',
                        detail: 'Try again after the configuration store is available.'
                    })
                })
            }
        }
        if (
            !published ||
            published.id !== baseRevisionId ||
            published.projectId !== project.id ||
            published.document === undefined ||
            (published.status !== 'published' && published.status !== 'superseded')
        ) {
            return {
                ok: false,
                response: problem(c, {
                    status: 409,
                    code: 'config.base_unavailable',
                    ...said('config.base_unavailable', {
                        title: 'The draft base cannot be read',
                        detail: 'Load the published configuration again. Ask a project admin to investigate if it is still unavailable.'
                    })
                })
            }
        }
        return { ok: true, document: published.document }
    }

    app.post('/:project/config/publish', describe(api.publish, publishBody))
    app.post('/:project/config/publish', async (c) => {
        const found = await projectFor(c, 'project.configure')

        if (!found.ok) {
            return found.response
        }

        const { project, access } = found
        if (!options.checks.take(access.session.user.id)) return tooManyChecks(c)
        const tooLarge = await limit(c, async () => {})
        if (tooLarge) return tooLarge
        const body = await readOptional(c, publishBody)

        if (!body.ok) return badPublishBody(c, body.issues)

        const current = await projectFor(c, 'project.configure')
        if (!current.ok) return current.response
        if (
            current.access.session.user.id !== access.session.user.id ||
            current.access.orgId !== access.orgId ||
            current.project.id !== project.id
        ) {
            const { detail, words } = said('auth.forbidden.config_before_publish', {
                title: 'Needs project.configure',
                detail: 'Reload the project and sign in again before publishing the revision.'
            })

            return forbidden(c, 'project.configure', detail, words)
        }

        const draft = await store.getOpenRevision(project.id)

        if (!draft) {
            return noOpenDraft(c, access.orgId, project)
        }

        if (draft.status === 'pending_approval') {
            return problem(c, {
                status: 409,
                code: 'config.pending_approval',
                title: 'Waiting for approval',
                detail: 'This revision is waiting for approval: someone who can publish approves or rejects it.'
            })
        }

        // Publishing what the caller has not seen would publish someone else's edit in their name.
        const refused = await precondition(c, access.orgId, draft)

        if (refused) {
            return refused
        }

        const base = await readPublishBase(c, current.project, access.orgId, draft.baseRevisionId)
        if (!base.ok) return base.response
        const checks = await readCheckContext(c, current)
        if (!checks.ok) return checks.response
        const prepared = preparePublish(draft.document, base.document, checks.context)

        if (!prepared.ok) {
            return invalid(c, prepared)
        }

        const stopped = unread(c, prepared, body.value, 'publish')
        if (stopped) return stopped

        const userId = access.session.user.id

        // 12 §17.2: a protected change, or one by someone who cannot publish, waits for someone who can.
        if (prepared.requiresApproval || !current.access.permissions.has('project.publish')) {
            const submitted = await store.requestApproval(
                draft.id,
                draft.draftVersion,
                prepared.summary,
                options.clock.now(),
                userId
            )

            if (!submitted) {
                return lostRace(c, access.orgId, draft)
            }

            options.onEvent?.({
                type: 'config.revision.submitted',
                projectId: project.id,
                orgId: access.orgId,
                revisionId: draft.id,
                actor: `user:${userId}`,
                summary: prepared.summary,
                ...callerOf(c, options.clientIp)
            })
            const why = prepared.requiresApproval
                ? said('config.submitted.protected', {
                      detail: 'It can affect a protected environment, so someone else who can publish must approve it.'
                  })
                : said('config.submitted.publisher', { detail: 'Someone who can publish must approve it.' })

            return c.json(
                { status: 'pending_approval', revisionId: draft.id, ...why } satisfies z.infer<
                    typeof api.awaiting
                >,
                202
            )
        }

        const actor = { orgId: access.orgId, userId, session: current.access.session }
        return publishRevision(c, project, draft, prepared, actor, false)
    })

    /** A revision waiting for approval, for someone who may decide on it. */
    async function pendingFor(c: Context, permission: Permission = 'project.publish') {
        const found = await projectFor(c, permission)

        if (!found.ok) {
            return found
        }

        const revision = await store.getRevision(c.req.param('revisionId') ?? '')

        if (!revision || revision.projectId !== found.project.id || revision.status !== 'pending_approval') {
            return {
                ok: false as const,
                response: problem(c, {
                    status: 404,
                    code: 'not_found',
                    ...said('not_found.nothing_to_approve', {
                        title: 'Nothing to approve',
                        detail: 'This project has no revision with that id waiting for approval.'
                    })
                })
            }
        }

        return { ...found, revision }
    }

    app.post('/:project/config/revisions/:revisionId/approve', describe(api.approve, publishBody))
    app.post('/:project/config/revisions/:revisionId/approve', async (c) => {
        const found = await pendingFor(c)

        if (!found.ok) {
            return found.response
        }

        const { project, access, revision } = found
        const userId = access.session.user.id

        // What is approved is the version the approver reviewed, not whatever is pending now.
        const refused = await precondition(c, access.orgId, revision)

        if (refused) {
            return refused
        }

        // No option turns this off (12 §17.3).
        if (revision.editors.includes(userId)) {
            return problem(c, {
                status: 403,
                code: 'approval.self_approval',
                ...said('approval.self_approval.config', {
                    title: 'Cannot approve your own change',
                    detail: 'You wrote or submitted this revision. Someone else who can publish must approve it.'
                })
            })
        }

        if (!options.checks.take(userId)) return tooManyChecks(c)
        const tooLarge = await limit(c, async () => {})
        if (tooLarge) return tooLarge
        const body = await readOptional(c, publishBody)

        if (!body.ok) return badPublishBody(c, body.issues)

        const current = await projectFor(c, 'project.publish')
        if (!current.ok) return current.response
        if (
            current.access.session.user.id !== userId ||
            current.access.orgId !== access.orgId ||
            current.project.id !== project.id
        ) {
            const { detail, words } = said('auth.forbidden.config_before_approve', {
                title: 'Needs project.publish',
                detail: 'Reload the project and sign in again before approving the revision.'
            })

            return forbidden(c, 'project.publish', detail, words)
        }

        const base = await readPublishBase(c, current.project, access.orgId, revision.baseRevisionId, true)
        if (!base.ok) return base.response
        const checks = await readCheckContext(c, current)
        if (!checks.ok) return checks.response
        const prepared = preparePublish(revision.document, base.document, checks.context)

        if (!prepared.ok) {
            return invalid(c, prepared)
        }

        const stopped = unread(c, prepared, body.value, 'approve')
        if (stopped) return stopped

        const actor = { orgId: access.orgId, userId, session: current.access.session }
        return publishRevision(c, project, revision, prepared, actor, true)
    })

    const rejectLimit = bodyLimit({
        // 2,000 characters, each up to 12 bytes when a client escapes it as a `\uXXXX` pair.
        maxSize: 24 * 1024,
        onError: (c) =>
            problem(c, {
                status: 413,
                code: 'request.too_large',
                ...said('request.too_large.rejection', {
                    title: 'Body too large',
                    detail: 'A rejection can be at most 24 KB: say what to change in up to 2,000 characters.'
                })
            })
    })

    // Someone who can publish sends it back with a reason; someone who wrote it may withdraw it instead.
    app.post('/:project/config/revisions/:revisionId/reject', describe(api.reject, rejectBody))
    app.post('/:project/config/revisions/:revisionId/reject', async (c) => {
        const found = await pendingFor(c, 'project.configure')

        if (!found.ok) {
            return found.response
        }

        const withdrawn = found.revision.editors.includes(found.access.session.user.id)

        if (!withdrawn && !found.access.permissions.has('project.publish')) {
            const { detail, words } = said('auth.forbidden.config_reject', {
                title: 'Needs project.publish',
                detail: 'Only someone who can publish, or who wrote the revision, can send it back.'
            })

            return forbidden(c, 'project.publish', detail, words)
        }

        const refused = await precondition(c, found.access.orgId, found.revision)

        if (refused) {
            return refused
        }

        const tooLarge = await rejectLimit(c, async () => {})
        if (tooLarge) return tooLarge
        const body = await readOptional(c, rejectBody)

        if (!body.ok || (!withdrawn && body.value.reason === undefined)) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                ...said('validation.failed.rejection_reason', {
                    title: 'A reason is needed',
                    detail: 'Say what to change: {"reason": "…"} (up to 2,000 characters, without U+0000).'
                }),
                errors: body.ok
                    ? [{ pointer: '/reason', code: 'required', message: 'Required to reject' }]
                    : body.issues
            })
        }

        const { project, access, revision } = found
        const { reason } = body.value

        const current = await projectFor(c, withdrawn ? 'project.configure' : 'project.publish')
        if (!current.ok) return current.response
        if (
            current.access.session.user.id !== access.session.user.id ||
            current.access.orgId !== access.orgId ||
            current.project.id !== project.id
        ) {
            const { detail, words } = said('auth.forbidden.config_decide', {
                title: 'Needs project.configure',
                detail: 'Sign in again before deciding the revision.'
            })

            return forbidden(c, 'project.configure', detail, words)
        }

        // A withdrawal is not a review: the draft carries no rejection, and the event says what happened.
        const rejected = await store.rejectApproval(
            revision.id,
            revision.draftVersion,
            withdrawn ? null : { reason: reason as string, by: access.session.user.id },
            options.clock.now()
        )

        if (!rejected) {
            return conflict(c, access.orgId, revision, await store.getOpenRevision(project.id))
        }

        options.onEvent?.({
            type: withdrawn ? 'config.revision.withdrawn' : 'config.revision.changes_requested',
            projectId: project.id,
            orgId: access.orgId,
            revisionId: revision.id,
            actor: `user:${access.session.user.id}`,
            ...(reason !== undefined && { reason }),
            ...callerOf(c, options.clientIp)
        })
        return c.json({
            status: 'draft',
            revisionId: revision.id,
            withdrawn
        } satisfies z.infer<typeof api.sentBack>)
    })

    return app
}
