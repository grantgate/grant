// SPDX-License-Identifier: Apache-2.0
// Release ingest (.plan/09 §7.1, .plan/10 §13–§14): a tag from a source becomes a release of the one type
// that takes it, with its version and custom fields, and a re-announce of the same tag either changes
// nothing, moves the status, or makes a new revision of the same release.

import {
    canonicalJson,
    type ReleaseSourceKind,
    type ReleaseStatus,
    type ReleaseType
} from '@grantgate/config-model'
import type {
    Clock,
    IdGenerator,
    NewJob,
    NewReleaseEvent,
    ReleaseChanges,
    ReleaseRecord,
    ReleaseRepository,
    ReleaseWrite
} from './ports.ts'
import { type FieldIssue, matchReleaseType, resolveFields } from './release-type.ts'
import { versionSortKey } from './release-version.ts'

export interface AnnouncePorts {
    releases: ReleaseRepository
    clock: Clock
    ids: IdGenerator
}

export interface AnnounceInput {
    orgId: string
    projectId: string
    /** The published revision the release is read against. */
    configRevisionId: string
    releaseTypes: readonly ReleaseType[]
    source: ReleaseSourceKind
    tag: string
    /** CLI `--type`: the tag must then match this type. */
    typeId?: string
    commitSha?: string | null
    ref?: string | null
    url?: string | null
    /** What the source says: a build in progress, done, or failed (03 §7.2 `conclusion`). */
    status?: 'building' | 'ready' | 'failed'
    /** The announce body, read by each field's `from` path. */
    payload: Record<string, unknown>
    /** `token:<id>`, `user:<id>` or `connection:<id>`. */
    actor: string
}

export type AnnounceOutcome = 'created' | 'unchanged' | 'status_changed' | 'reannounced'

export interface AnnounceError {
    code:
        | 'release.no_matching_type'
        | 'release.ambiguous_type'
        | 'release.invalid_commit'
        | 'release.invalid_url'
        | 'release.invalid_fields'
        | 'release.missing_fields'
        | 'release.reannounce_rejected'
        | 'release.withdrawn'
        | 'release.contended'
    status: 409 | 422 | 503
    message: string
    hint?: string
    details?: unknown
}

export type AnnounceResult =
    | { ok: true; outcome: AnnounceOutcome; release: ReleaseRecord; warnings: FieldIssue[] }
    | { ok: false; error: AnnounceError }

/** A re-announce that loses a race reads the release again; past this, the caller retries later. */
export const MAX_ANNOUNCE_ATTEMPTS = 5

const COMMIT = /^[0-9a-f]{7,64}$/i
const HTTPS = /^https:\/\/[^\s<>"]{1,2040}$/

const fail = (error: AnnounceError): AnnounceResult => ({ ok: false, error })

/** The card for a status, if the status has one (`building`: none, 10 §13). */
const cardEvent = (status: ReleaseStatus) =>
    status === 'ready' ? 'release.ready' : status === 'failed' ? 'release.failed' : undefined

function jobsFor(
    ports: AnnouncePorts,
    release: { id: string; orgId: string },
    status: ReleaseStatus,
    revision: number,
    now: Date
) {
    const jobs: NewJob[] = []
    const event = cardEvent(status)

    if (event) {
        // One pending card job per release is enough: it renders the release as it is when it runs.
        jobs.push({
            id: ports.ids.next(),
            orgId: release.orgId,
            type: 'notify.card',
            payload: { releaseId: release.id, event, revision },
            runAt: now,
            dedupeKey: `notify.card:release:${release.id}`,
            onDuplicate: 'skip'
        })
    }

    if (status !== 'failed') {
        jobs.push({
            id: ports.ids.next(),
            orgId: release.orgId,
            type: 'release.enrich',
            payload: { releaseId: release.id, revision },
            runAt: now,
            dedupeKey: `release.enrich:${release.id}:${revision}`,
            onDuplicate: 'skip'
        })
    }

    return jobs
}

export async function announceRelease(ports: AnnouncePorts, input: AnnounceInput): Promise<AnnounceResult> {
    const commitSha = input.commitSha?.trim() || null
    const url = input.url?.trim() || null

    if (commitSha && !COMMIT.test(commitSha)) {
        return fail({
            code: 'release.invalid_commit',
            status: 422,
            message: `${commitSha} is not a commit SHA.`,
            hint: 'Send the full or short hexadecimal SHA of the commit the release was built from.'
        })
    }

    if (url && !HTTPS.test(url)) {
        return fail({
            code: 'release.invalid_url',
            status: 422,
            message: 'The release URL must be an https:// URL.',
            hint: 'Send the link to the release or build page, or leave it out.'
        })
    }

    const match = matchReleaseType(input.releaseTypes, input.tag, input.source, input.typeId)

    if (!match.ok) {
        return match.reason === 'ambiguous'
            ? fail({
                  code: 'release.ambiguous_type',
                  status: 422,
                  message: `${input.tag} matches more than one release type: ${match.types.join(', ')}.`,
                  hint: 'Make the tag patterns of these release types not overlap, or pass the type.',
                  details: { types: match.types }
              })
            : fail({
                  code: 'release.no_matching_type',
                  status: 422,
                  message: `${input.tag} does not match any release type that takes releases from ${input.source}.`,
                  hint:
                      match.expected.length > 0
                          ? `Expected a tag like ${match.expected.map((expected) => expected.pattern).join(' or ')}.`
                          : `No release type lists ${input.source} under detection sources.`,
                  details: { expected: match.expected }
              })
    }

    const { type, version } = match
    const resolved = resolveFields(type.fields, input.payload, {
        tag: input.tag,
        type: type.id,
        version,
        ...(commitSha && { commit: { sha: commitSha } }),
        ...(input.ref && { ref: input.ref }),
        ...(url && { url })
    })

    if (resolved.issues.length > 0) {
        return fail({
            code: 'release.invalid_fields',
            status: 422,
            message: resolved.issues.map((issue) => issue.message).join('; '),
            hint: 'Fix the field values and announce again.',
            details: { issues: resolved.issues }
        })
    }

    let status: ReleaseStatus = input.status ?? 'ready'

    // A failed build is failed whatever its fields. Otherwise a missing required field either waits
    // (`readyOn: fields_complete`, building until a re-announce fills it) or refuses the announce.
    if (status !== 'failed' && resolved.missing.length > 0) {
        if (type.lifecycle.readyOn !== 'fields_complete') {
            return fail({
                code: 'release.missing_fields',
                status: 422,
                message: `Required fields are missing: ${resolved.missing.join(', ')}.`,
                hint: `Send them, for example --field ${resolved.missing[0]}=…, or set the release type to become ready when its fields are complete.`,
                details: { missing: resolved.missing }
            })
        }

        status = 'building'
    }

    const { fields, warnings } = resolved
    const supersede = status === 'ready' && type.lifecycle.supersede

    for (let attempt = 0; attempt < MAX_ANNOUNCE_ATTEMPTS; attempt += 1) {
        const now = ports.clock.now()
        const existing = await ports.releases.findRelease(input.projectId, type.id, input.tag)

        if (!existing) {
            const id = ports.ids.next()
            const event: NewReleaseEvent = {
                type: status === 'failed' ? 'failed' : 'announced',
                payload: { status, revision: 1, source: input.source },
                actor: input.actor
            }
            const result = await ports.releases.createRelease(
                {
                    id,
                    orgId: input.orgId,
                    projectId: input.projectId,
                    releaseTypeId: type.id,
                    tag: input.tag,
                    version,
                    versionSort: versionSortKey(version, now),
                    commitSha,
                    ref: input.ref ?? null,
                    url,
                    status,
                    source: input.source,
                    fields,
                    revision: 1,
                    configRevisionId: input.configRevisionId,
                    announcedBy: input.actor,
                    readyAt: status === 'ready' ? now : null,
                    createdAt: now
                },
                {
                    events: [event],
                    jobs: jobsFor(ports, { id, orgId: input.orgId }, status, 1, now),
                    supersede
                }
            )

            if (result.created) {
                return { ok: true, outcome: 'created', release: result.release, warnings }
            }

            // Another announce created it first: decide again against that one.
            continue
        }

        if (existing.status === 'withdrawn') {
            return fail({
                code: 'release.withdrawn',
                status: 409,
                message: `${input.tag} was withdrawn and cannot be announced again.`,
                hint: 'Tag a new version instead.'
            })
        }

        const sameContent =
            existing.commitSha === commitSha && canonicalJson(existing.fields) === canonicalJson(fields)

        if (sameContent && existing.status === status) {
            // Same tag, commit, fields and status: nothing to do, no new card (10 §14).
            return { ok: true, outcome: 'unchanged', release: existing, warnings }
        }

        if (!sameContent && type.lifecycle.reannounce === 'reject') {
            return fail({
                code: 'release.reannounce_rejected',
                status: 409,
                message: `${input.tag} was already announced with a different commit or fields.`,
                hint: 'This release type does not take re-announcements: tag a new version.',
                details: { commitSha: existing.commitSha }
            })
        }

        const revision = sameContent ? existing.revision : existing.revision + 1
        const set: ReleaseChanges = sameContent
            ? { status, readyAt: status === 'ready' ? now : existing.readyAt }
            : {
                  status,
                  commitSha,
                  ref: input.ref ?? null,
                  url,
                  fields,
                  revision,
                  configRevisionId: input.configRevisionId,
                  announcedBy: input.actor,
                  enrichedAt: null,
                  readyAt: status === 'ready' ? now : null
              }
        const event: NewReleaseEvent = sameContent
            ? {
                  type: status === 'failed' ? 'failed' : 'announced',
                  payload: { from: existing.status, to: status, revision },
                  actor: input.actor
              }
            : {
                  type: 'reannounced',
                  payload: { revision, previousCommitSha: existing.commitSha, status },
                  actor: input.actor
              }
        const write: ReleaseWrite = {
            events: [event],
            // A status change needs a card, not another enrich of the same commit.
            jobs: jobsFor(ports, existing, status, revision, now).filter(
                (job) => !sameContent || job.type === 'notify.card'
            ),
            supersede
        }
        const updated = await ports.releases.updateRelease(
            {
                id: existing.id,
                expected: { revision: existing.revision, status: existing.status },
                set,
                expireOpenRuns: !sameContent,
                now
            },
            write
        )

        if (updated) {
            return {
                ok: true,
                outcome: sameContent ? 'status_changed' : 'reannounced',
                release: updated,
                warnings
            }
        }

        // Someone else wrote the release since it was read: read it again and decide again.
    }

    return fail({
        code: 'release.contended',
        status: 503,
        message: `${input.tag} is being announced by several requests at once.`,
        hint: 'Retry in a few seconds.'
    })
}
