// SPDX-License-Identifier: Apache-2.0

import { REVISION_STATUSES } from '@grantgate/db'
import { z } from 'zod'
import { type Errors, ifMatch, merged, paging, type RefusalHeader, type RouteDoc } from './api-docs.ts'
import { joinedWords, words } from './words.docs.ts'

/** A configuration document: its own shape is the JSON Schema at /api/v1/schema/project-config.json. */
export const document = z
    .custom<unknown>((value) => typeof value === 'object' && value !== null && !Array.isArray(value))
    .meta({ type: 'object' })

export const issue = z.strictObject({
    code: z.string(),
    severity: z.enum(['error', 'warning']),
    path: z.string(),
    pointer: z.array(z.union([z.string(), z.number()])),
    message: z.string(),
    params: z.record(z.string(), z.unknown()).optional(),
    words: z.union([words, joinedWords]).optional()
})

export const issues = z.array(issue)

export const summary = z.strictObject({
    added: z.int(),
    removed: z.int(),
    changed: z.int(),
    touchesProtected: z.boolean()
})

/** Someone who wrote a draft: the name is null where Grant could not read one. */
const writer = z.strictObject({ id: z.string(), name: z.string().nullable() })

export const draftState = z.strictObject({
    id: z.string(),
    status: z.enum(REVISION_STATUSES),
    draftVersion: z.int(),
    baseRevisionId: z.string().nullable(),
    editors: z
        .array(z.string())
        .describe('Who may not approve it: everyone who opened, saved or submitted it.'),
    savedAt: z.iso
        .datetime()
        .nullable()
        .describe(
            'When the draft was opened or its document last saved. Null while it waits for approval, and after it is sent back or withdrawn until it is saved again.'
        ),
    savedBy: writer
        .nullable()
        .describe(
            'Who did that. Also null where Grant cannot tell: a draft saved before it kept who wrote last, or saved since by a server not yet upgraded.'
        ),
    submittedAt: z.iso.datetime().nullable().describe('While it waits for approval, when it was submitted.'),
    submittedBy: writer
        .nullable()
        .describe(
            'Who submitted it. Null unless it waits for approval, and where it was submitted before Grant kept who did, or by a server not yet upgraded.'
        ),
    changeSummary: summary.nullable(),
    // Why it came back from approval, until it is submitted again.
    rejection: z.strictObject({ reason: z.string(), by: z.string(), at: z.iso.datetime() }).nullable(),
    document
})

/** A restored draft also says when the project kept its slug. */
export const restored = draftState.extend({
    slugKept: z.strictObject({ slug: z.string(), inRevision: z.string() }).optional()
})

const listed = {
    revisionId: z.string(),
    number: z.int(),
    status: z.enum(['published', 'superseded']),
    publishedAt: z.iso.datetime().nullable()
}

export const publishedConfig = z.strictObject({
    revisionId: z.string(),
    number: z.int(),
    publishedBy: z.string().nullable(),
    publishedAt: z.iso.datetime().nullable(),
    document
})

export const history = z.strictObject({
    items: z.array(z.strictObject(listed)),
    nextCursor: z.string().nullable()
})

export const oneRevision = z.strictObject({ ...listed, document })

/** A revision that was compared; null where nothing is published. */
export const comparedSide = z
    .strictObject({
        revisionId: z.string(),
        status: z.enum(REVISION_STATUSES),
        number: z.int().nullable(),
        /** Of the draft: the version that was compared, as GET …/config/draft answers it. */
        draftVersion: z.int().optional()
    })
    .nullable()

/** A change as 03 §19.4 writes it. `path` names list items by identity, such as `actions[ship].label`. */
export const change = z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('add'), path: z.string(), value: z.unknown() }),
    z.strictObject({ op: z.literal('remove'), path: z.string() }),
    z.strictObject({ op: z.literal('replace'), path: z.string(), from: z.unknown(), to: z.unknown() }),
    z.strictObject({
        op: z.literal('reorder'),
        path: z.string(),
        from: z.array(z.string()),
        to: z.array(z.string())
    })
])

export const compared = z.strictObject({ from: comparedSide, to: comparedSide, changes: z.array(change) })

export const checked = z.union([
    z.strictObject({
        valid: z.literal(true),
        errors: issues,
        warnings: issues,
        summary,
        requiresApproval: z.boolean(),
        confirmProductionValues: z
            .string()
            .optional()
            .describe('With a CFG-719 warning: what publishing or approving takes to confirm it.')
    }),
    z.strictObject({ valid: z.literal(false), errors: issues, warnings: issues })
])

export const nowPublished = z.strictObject({
    status: z.literal('published'),
    revisionId: z.string(),
    number: z.int()
})

export const awaiting = z.strictObject({
    status: z.literal('pending_approval'),
    revisionId: z.string(),
    detail: z.string(),
    words: words.optional()
})

export const sentBack = z.strictObject({
    status: z.literal('draft'),
    revisionId: z.string(),
    withdrawn: z.boolean()
})

/** Of a write naming a revision that is not open as it was read. */
const conflicts = ['config.draft_conflict', 'config.draft_discarded', 'config.draft_published']
/** The ETag of the revision open now: none once no revision is. */
const changedTags: RefusalHeader[] = conflicts.map((code) => ({
    status: 412,
    code,
    name: 'ETag',
    sometimes: true
}))
/** The ETag to send, when the request named none. */
const neededTag: RefusalHeader = { status: 428, code: 'config.draft_conflict', name: 'ETag' }

/** Of a check asked for too often. */
const waitFirst: RefusalHeader = { status: 429, code: 'rate_limited', name: 'Retry-After' }

/** Of a write on the revision the caller names by its ETag. */
const ifMatched: Errors = {
    400: ['validation.failed'],
    403: ['auth.forbidden'],
    412: conflicts,
    428: ['config.draft_conflict']
}

/** Of publishing a revision, directly or by approving it. */
const publishing = merged(ifMatched, {
    403: ['auth.passkey_required', 'auth.passkey_unavailable', 'auth.step_up_required'],
    404: ['not_found'],
    409: [
        'config.base_unavailable',
        'config.connection_missing',
        'config.rebase_required',
        'project.slug_taken'
    ],
    422: ['config.invalid', 'config.unacknowledged_warnings', 'config.unconfirmed_values'],
    429: ['rate_limited'],
    503: ['config.base_read_unavailable', 'config.connections_unavailable', 'config.members_unavailable']
})

/** What the organization holds every project to, whatever its document says (12 §16). */
export const guardrailValues = z.strictObject({
    minApprovalsOnProtected: z.int().describe('The fewest approvals a protected environment may require.'),
    preventSelfApprovalOnProtected: z
        .boolean()
        .describe('Whether a protected environment may not let people approve their own runs.'),
    requireApprovalForProtectedScope: z
        .boolean()
        .describe(
            'Whether publishing a change that can affect a protected environment waits for another person.'
        )
})

export const guardrails: RouteDoc = {
    id: 'getConfigGuardrails',
    summary: 'What the organization holds every configuration to.',
    caller: 'member',
    answers: { 200: guardrailValues },
    errors: { 404: ['not_found'] }
}

export const published: RouteDoc = {
    id: 'getPublishedConfig',
    summary: 'The published configuration.',
    caller: 'member',
    answers: { 200: publishedConfig },
    errors: { 404: ['not_found', 'project.not_published'] }
}

export const revisions: RouteDoc = {
    id: 'listConfigRevisions',
    summary: 'The published and superseded revisions, newest first.',
    caller: 'member',
    answers: { 200: history },
    query: paging,
    errors: { 404: ['not_found'], 503: ['config.history_unavailable'] }
}

export const revision: RouteDoc = {
    id: 'getConfigRevision',
    summary: 'One published or superseded revision.',
    caller: 'member',
    answers: { 200: oneRevision },
    errors: { 403: ['auth.forbidden'], 404: ['not_found'], 503: ['config.revision_unavailable'] }
}

const sideNames = '"published", "draft", or the revisionId of a published or superseded revision'

export const diff: RouteDoc = {
    id: 'diffConfig',
    summary: 'What changes from one configuration to another: by default, what publishing the draft would.',
    caller: 'member',
    answers: { 200: compared },
    query: [
        { name: 'from', description: `${sideNames}. "published" unless given.` },
        { name: 'to', description: `${sideNames}. "draft" unless given.` }
    ],
    errors: {
        403: ['auth.forbidden'],
        404: ['config.no_draft', 'not_found'],
        409: ['config.unreadable'],
        422: ['config.invalid'],
        503: ['config.revision_unavailable']
    }
}

export const restoreDraft: RouteDoc = {
    id: 'restoreConfigRevision',
    summary: 'Take a published or superseded revision back as the draft.',
    caller: 'member',
    answers: { 200: restored, 201: restored },
    answerHeaders: ['ETag'],
    errors: {
        403: ['auth.forbidden'],
        404: ['not_found'],
        409: ['config.draft_open', 'config.pending_approval', 'config.rebase_required', 'config.unreadable'],
        503: ['config.access_unavailable', 'config.revision_unavailable']
    },
    refusalHeaders: [{ status: 409, code: 'config.draft_open', name: 'ETag' }]
}

export const draft: RouteDoc = {
    id: 'getConfigDraft',
    summary: 'The open draft.',
    caller: 'member',
    answers: { 200: draftState },
    answerHeaders: ['ETag'],
    errors: { 403: ['auth.forbidden'], 404: ['config.no_draft', 'not_found'] }
}

export const saveDraft: RouteDoc = {
    id: 'saveConfigDraft',
    summary: 'Open a draft, or save over the open one.',
    caller: 'member',
    answers: { 200: draftState, 201: draftState },
    headers: [{ ...ifMatch, description: `${ifMatch.description} Required to save over an open draft.` }],
    answerHeaders: ['ETag'],
    errors: merged(ifMatched, {
        404: ['not_found'],
        409: ['config.pending_approval', 'config.rebase_required'],
        422: ['config.target_refused'],
        503: ['config.access_unavailable']
    }),
    refusalHeaders: [...changedTags, neededTag]
}

export const discardDraft: RouteDoc = {
    id: 'discardConfigDraft',
    summary: 'Discard the open draft.',
    caller: 'member',
    answers: { 204: null },
    headers: [{ ...ifMatch, required: true }],
    errors: merged(ifMatched, {
        404: ['config.no_draft', 'not_found'],
        409: ['config.pending_approval']
    }),
    refusalHeaders: [...changedTags, neededTag]
}

export const validate: RouteDoc = {
    id: 'validateConfig',
    summary: 'Check the open draft, or a document sent with the request.',
    caller: 'member',
    answers: { 200: checked },
    headers: [{ ...ifMatch, description: `${ifMatch.description} Only without a body.` }],
    bodyOptional: true,
    errors: {
        400: ['validation.failed'],
        403: ['auth.forbidden'],
        404: ['config.no_draft', 'not_found'],
        409: ['config.base_unavailable', 'config.rebase_required'],
        412: conflicts,
        503: [
            'config.access_unavailable',
            'config.base_read_unavailable',
            'config.connections_unavailable',
            'config.members_unavailable'
        ],
        429: ['rate_limited']
    },
    refusalHeaders: [...changedTags, waitFirst]
}

export const publish: RouteDoc = {
    id: 'publishConfig',
    summary: 'Publish the draft, or ask for approval of it.',
    caller: 'member',
    answers: { 200: nowPublished, 202: awaiting },
    headers: [{ ...ifMatch, required: true }],
    bodyOptional: true,
    errors: merged(publishing, {
        404: ['config.no_draft'],
        409: ['config.pending_approval']
    }),
    refusalHeaders: [...changedTags, neededTag, waitFirst]
}

export const approve: RouteDoc = {
    id: 'approveConfigRevision',
    summary: 'Approve a revision that awaits approval, which publishes it.',
    caller: 'member',
    answers: { 200: nowPublished },
    headers: [{ ...ifMatch, required: true }],
    bodyOptional: true,
    errors: merged(publishing, { 403: ['approval.self_approval'] }),
    refusalHeaders: [...changedTags, neededTag, waitFirst]
}

export const reject: RouteDoc = {
    id: 'rejectConfigRevision',
    summary: 'Reject a revision that awaits approval.',
    caller: 'member',
    answers: { 200: sentBack },
    headers: [{ ...ifMatch, required: true }],
    bodyOptional: true,
    errors: merged(ifMatched, { 404: ['not_found'] }),
    refusalHeaders: [...changedTags, neededTag]
}
