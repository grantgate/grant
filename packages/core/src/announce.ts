// SPDX-License-Identifier: Apache-2.0
// Release ingest (.plan/09 §7.1, .plan/10 §13–§14): a tag from a source becomes a release of the one type
// that takes it, with its version and custom fields. A re-announce of the same tag changes nothing, updates
// the release in place (status, link, a longer SHA, fields of a release still building), or makes a new
// revision when it is a different build: another commit, or other fields of a release already built.

import {
    type AnnounceStatus,
    canonicalJson,
    isSentKind,
    narrowedFields,
    type ReleaseStatus,
    type ReleaseType,
    takesSent
} from '@grantgate/config-model'
import { type Joined, joined, type Quoted, said, type Words } from '@grantgate/words'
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
import { keptAuthors, sameAuthors } from './release-authors.ts'
import { changeEntry, keptBuildUrl, keptChanges, sameChanges } from './release-changes.ts'
import { branchOf, releaseCardEvent } from './release-status.ts'
import {
    type BrokenType,
    decideMatch,
    type FieldIssue,
    type FieldValue,
    hasUnsafeChars,
    isHttpsUrl,
    MAX_TAG_LENGTH,
    matchReleaseType,
    resolveFields,
    type TagSource,
    type TypeMatch
} from './release-type.ts'
import { type ReleaseVersion, versionNamespace, versionSortKey } from './release-version.ts'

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
    source: TagSource
    tag: string
    /** CLI `--type`: the tag must then match this type. */
    typeId?: string
    commitSha?: string | null
    /** `refs/heads/<branch>`, `refs/tags/<tag>` or a branch name. */
    ref?: string | null
    url?: string | null
    /**
     * Who wrote the release, as the source lists them; left out, the same commit keeps who it has. Kept as
     * {@link keptAuthors} reads them.
     */
    authors?: readonly unknown[]
    /**
     * What is in the release, as the source lists it, newest first; left out, the same commit keeps what it
     * has. Kept as {@link keptChanges} reads it.
     */
    changes?: readonly unknown[]
    /** `changes` as read by a caller that may announce more than once, given in its place. */
    readChanges?: ReturnType<typeof keptChanges>
    /** The CI run that built it, an https URL; left out, the same commit keeps it. */
    buildUrl?: string | null
    /** What the source says: a build in progress, done, or failed. */
    status?: AnnounceStatus
    /** The announce body, read by each field's `from` path. */
    payload: Record<string, unknown>
    /** `token:<id>`, `user:<id>` or `connection:<id>`. */
    actor: string
    /** The write's card job posts a new card, though one is there to update. */
    newCard?: boolean
}

export type AnnounceOutcome = 'created' | 'unchanged' | 'updated' | 'status_changed' | 'reannounced'

export interface AnnounceError {
    code:
        | 'release.invalid_tag'
        | 'release.invalid_ref'
        | 'release.invalid_commit'
        | 'release.invalid_url'
        | 'release.invalid_attempt'
        | 'release.unknown_type'
        | 'release.source_not_accepted'
        | 'release.no_matching_type'
        | 'release.branch_not_allowed'
        | 'release.ambiguous_type'
        | 'release.version_unreadable'
        | 'release.invalid_pattern'
        | 'release.invalid_fields'
        | 'release.missing_fields'
        | 'release.reannounce_rejected'
        | 'release.exists'
        | 'release.withdrawn'
        | 'release.contended'
    status: 409 | 422 | 503
    message: string
    /** Of `message`, where it joins sentences that have ids. */
    words?: Joined
    hint?: string
    details?: unknown
}

export type AnnounceResult =
    | { ok: true; outcome: AnnounceOutcome; release: ReleaseRecord; warnings: FieldIssue[] }
    | { ok: false; error: AnnounceError }

/** A re-announce that loses a race reads the release again; past this, the caller retries later. */
export const MAX_ANNOUNCE_ATTEMPTS = 5

const COMMIT = /^[0-9a-f]{7,64}$/
const MAX_REF = 255
/** Fits the integer column; no CI re-runs a build anywhere near this often. */
const MAX_ATTEMPT = 2_147_483_647

const fail = (error: AnnounceError): AnnounceResult => ({ ok: false, error })
const refuse = (error: AnnounceError) => ({ ok: false as const, error })

/** `ci_run from repository web, workflow build.yml, with conclusion failure`. */
const describeSource = (source: TagSource) =>
    [
        source.kind,
        source.source && `from repository ${source.source}`,
        source.workflow && `workflow ${source.workflow}`,
        source.conclusion && `with conclusion ${source.conclusion}`
    ]
        .filter(Boolean)
        .join(', ')
        .replace(', from', ' from')

/** A field's stored value, read as data only: `constructor` must not find Object's own (03 D-03.31). */
const stored = (fields: Readonly<Record<string, FieldValue>> | undefined, key: string): FieldValue =>
    fields && Object.hasOwn(fields, key) ? (fields[key] as FieldValue) : null

/** Two SHAs of one commit: a short SHA is a prefix of the full one. An unknown SHA is no evidence of another. */
const sameCommit = (a: string | null, b: string | null) => !a || !b || a.startsWith(b) || b.startsWith(a)

/** The SHA to keep: the longer of two that agree, else the one given. */
const mergedCommit = (stored: string | null, given: string | null) =>
    !given ? stored : stored && sameCommit(stored, given) && stored.length > given.length ? stored : given

/** The job that renders a release's card; stores also queue it for releases a write supersedes or restores. */
export const RELEASE_CARD_JOB = 'notify.card'

/**
 * The dedupe key of a job for a new card of a release: its own, so it never joins another up. With no job's
 * id it is what every such key starts with: the release's other card jobs wait while one of them is open.
 */
export const newCardJobKey = (releaseId: string, jobId = '') => `notify.card:new:${releaseId}:${jobId}`

/**
 * The same for the job of one channel's new card, once the channels are known: only that channel's other card
 * jobs wait on it.
 */
export const channelCardJobKey = (releaseId: string, channelId: string, jobId = '') =>
    `notify.card:new-in:${releaseId}:${channelId}:${jobId}`

function cardJob(
    ports: AnnouncePorts,
    release: { id: string; orgId: string },
    now: Date,
    newCard?: boolean
): NewJob {
    // No dedupe: one job per write that changed the release, each rendering the release as it is when it
    // runs, so a change made while an earlier card job is running still reaches the card.
    const id = ports.ids.next()

    return {
        id,
        orgId: release.orgId,
        type: RELEASE_CARD_JOB,
        payload: { releaseId: release.id, ...(newCard && { newCard }) },
        runAt: now,
        ...(newCard && { dedupeKey: newCardJobKey(release.id, id) })
    }
}

type TagRead = Pick<AnnounceInput, 'releaseTypes' | 'source' | 'tag' | 'typeId' | 'ref'>

type RefusedTypes = Extract<TypeMatch, { reason: 'source_not_accepted' }>['types']

/**
 * What a sender that no release type takes can do about it. Only sources that something can send are offered,
 * the `api` and `manual` ones that name nothing: another takes nothing, or is of a kind nothing sends.
 */
/** A hint, with what names it where a person can meet it: who sends by hand or through the API. */
type Hint = { hint: string; words?: Words | Joined }

function sourceHint(sent: TagSource, types: RefusedTypes): Hint {
    const { kind } = sent
    const usable = (source: TagSource) => takesSent(source, 'api') || takesSent(source, 'manual')
    const offered = types.flatMap(({ type, sources }) => {
        const from = sources.filter(usable).map((source) =>
            // Nothing sent says how a build ended, unless this sender did.
            describeSource(
                sent.conclusion && source.kind === kind
                    ? { kind, conclusion: source.conclusion }
                    : { kind: source.kind }
            )
        )

        return from.length > 0 ? [`${type} from ${from.join(' or ')}`] : []
    })
    const taken = offered.length > 0 ? `They take: ${offered.join('; ')}. ` : ''

    // Adding a source of this kind would create nothing: Grant does not detect releases from it yet.
    if (!isSentKind(kind)) {
        const ways = [
            ['api', 'announce them through `api`'],
            ['manual', 'create them by hand']
        ] as const
        const open = ways.flatMap(([way, how]) =>
            types.some(({ sources }) => sources.some((source) => takesSent(source, way))) ? [how] : []
        )
        const instead =
            open.join(', or ') ||
            "add the source `api`, with no `source` or `workflow`, to a release type's detection sources to announce them, or `manual` to create them by hand"

        return { hint: `${taken}Grant does not detect releases from ${kind} yet: ${instead}.` }
    }

    // A source of the sender's own kind is likely the one meant to take it.
    const narrowed = types.flatMap(({ type, sources }) => {
        const fields = narrowedFields(sources, kind)
            .map((field) => `\`${field}\``)
            .join(' and ')

        return fields ? [{ type, fields }] : []
    })
    const [only, ...others] = narrowed
    const names = `${kind === 'api' ? 'an announcement' : 'a release made by hand'} names no repository or workflow`

    const listed = (type: string) =>
        narrowedFields(types.find((each) => each.type === type)?.sources ?? [], kind)

    if (only && others.length === 0) {
        return said('release.source_hint.narrowed', {
            params: { fields: listed(only.type), type: only.type, sender: kind },
            hint: `Remove ${only.fields} from the \`${kind}\` source of release type ${only.type}, and publish: ${names}.`
        })
    }
    if (only) {
        const choices = narrowed.map(({ type, fields }) => `${fields} from ${type}`).join(', or ')

        return {
            hint: `From the \`${kind}\` source of the release type meant to take it, remove what it names: ${choices}. Then publish: ${names}.`,
            words: {
                hint: [
                    { id: 'release.source_hint.choose', params: { sender: kind } },
                    ...narrowed.map(({ type }) => ({
                        id: 'release.source_hint.choice',
                        params: { fields: listed(type), type }
                    })),
                    { id: 'release.source_hint.publish', params: { sender: kind } }
                ]
            }
        }
    }

    const added = `the source \`${kind}\`, with no \`source\` or \`workflow\`,`

    return offered.length > 0
        ? said('release.source_hint.offered', {
              params: { types: offered.map((each) => each.slice(0, each.indexOf(' from '))), sender: kind },
              hint: `${taken}Send from one of these, or add ${added} to a release type's detection sources.`
          })
        : said('release.source_hint.add', {
              params: { sender: kind },
              hint: `Add ${added} to a release type's detection sources.`
          })
}

/** Why a release by a person's sender is not taken. A provider's event has no words: nobody reads it there. */
function notTaken(source: TagSource, typeId: string | undefined): { message: string; words?: Words } {
    const sent = describeSource(source)
    const message = typeId
        ? `Release type ${typeId} does not take releases from ${sent}.`
        : `No release type in this project takes releases from ${sent}.`

    if (!isSentKind(source.kind)) return { message }

    return typeId
        ? said('release.source_not_accepted.type', { params: { type: typeId, sender: source.kind }, message })
        : said('release.source_not_accepted.any', { params: { sender: source.kind }, message })
}

const INVALID_TAG = {
    long: 'release.invalid_tag.long',
    spaces: 'release.invalid_tag.spaces',
    unsafe: 'release.invalid_tag.unsafe'
} as const

function matchError(input: TagRead, match: Exclude<TypeMatch, { ok: true }>): AnnounceError {
    const base = { status: 422 } as const
    const kind = input.source.kind

    switch (match.reason) {
        case 'invalid_tag': {
            const message = `The tag ${match.message}.`

            return {
                ...base,
                code: 'release.invalid_tag',
                ...joined(
                    [
                        match.fault === 'long'
                            ? said(INVALID_TAG.long, { params: { max: MAX_TAG_LENGTH }, message })
                            : said(INVALID_TAG[match.fault], { message })
                    ],
                    [
                        said('release.invalid_tag.send', {
                            hint: 'Send the tag exactly as it is in the repository.'
                        })
                    ]
                )
            }
        }
        case 'unknown_type':
            return {
                ...base,
                code: 'release.unknown_type',
                ...joined(
                    [
                        said('release.unknown_type', {
                            params: { type: match.typeId },
                            message: `There is no release type ${match.typeId} in this project.`
                        })
                    ],
                    [
                        said('release.unknown_type_fix', {
                            hint: 'Use the id of a release type from the project settings, or leave the type out.'
                        })
                    ]
                ),
                details: { types: input.releaseTypes.map((type) => type.id) }
            }
        case 'source_not_accepted':
            return {
                ...base,
                code: 'release.source_not_accepted',
                ...joined([notTaken(input.source, input.typeId)], [sourceHint(input.source, match.types)]),
                details: { sent: input.source, types: match.types }
            }
        case 'no_match': {
            const patterns = match.expected.map((expected) => expected.pattern)
            const message = input.typeId
                ? `${input.tag} does not match the tag pattern of release type ${input.typeId}.`
                : `${input.tag} does not match any release type that takes releases from ${kind}.`

            return {
                ...base,
                code: 'release.no_matching_type',
                ...joined(
                    [
                        input.typeId
                            ? said('release.no_matching_type.type', {
                                  params: { tag: input.tag, type: input.typeId },
                                  message
                              })
                            : isSentKind(kind)
                              ? said('release.no_matching_type.any', {
                                    params: { tag: input.tag, sender: kind },
                                    message
                                })
                              : { message }
                    ],
                    [
                        said('release.no_matching_type.expected', {
                            params: { patterns },
                            hint: `Expected a tag like ${patterns.join(' or ')}.`
                        })
                    ]
                ),
                details: { expected: match.expected }
            }
        }
        case 'branch_not_allowed': {
            const branches = match.types.flatMap((type) => type.branches)

            return {
                ...base,
                code: 'release.branch_not_allowed',
                ...joined(
                    [
                        said('release.branch_not_allowed', {
                            params: { tag: input.tag, branch: match.branch },
                            message: `${input.tag} was built from ${match.branch}, a branch its release type does not take.`
                        })
                    ],
                    [
                        said('release.branch_not_allowed_fix', {
                            params: { branches },
                            hint: `Build it from ${branches.join(' or ')}, or add the branch to the release type.`
                        })
                    ]
                ),
                details: { branch: match.branch, types: match.types }
            }
        }
        case 'version_unreadable': {
            const types = match.types.map((type) => type.type)

            return {
                ...base,
                code: 'release.version_unreadable',
                ...joined(
                    [
                        said('release.version_unreadable', {
                            params: { tag: input.tag, types },
                            message: `${input.tag} matches release type ${types.join(', ')}, but has no ${match.types.map((type) => type.scheme).join(' or ')} version in it.`
                        })
                    ],
                    [
                        said('release.version_unreadable_fix', {
                            hint: "Put the version in the tag the way the release type's version scheme reads it, or change the scheme."
                        })
                    ]
                ),
                details: { types: match.types }
            }
        }
        case 'ambiguous':
            return {
                ...base,
                code: 'release.ambiguous_type',
                ...joined(
                    [
                        said('release.ambiguous_type', {
                            params: { tag: input.tag, types: match.types },
                            message: `${input.tag} matches more than one release type: ${match.types.join(', ')}.`
                        })
                    ],
                    [
                        said('release.ambiguous_type_fix', {
                            hint: 'Make the tag patterns of these release types not overlap, or pass the type.'
                        })
                    ]
                ),
                details: { types: match.types }
            }
        case 'invalid_pattern': {
            const each = match.types.map(unusable)
            const fix = said('release.invalid_pattern_fix', {
                hint: `Fix the ${[...new Set(match.types.map((type) => type.part))].join(' and ')} in the release type settings and publish.`
            })

            return {
                ...base,
                code: 'release.invalid_pattern',
                message: each.map(({ message }) => message).join('; '),
                words: { message: each.flatMap(({ words }) => words), hint: [fix.words] },
                hint: fix.hint,
                details: { types: match.types.map(({ words, ...type }) => type) }
            }
        }
    }
}

/** The parts as the saying picks among them. */
const PART_WORDS = { 'tag pattern': 'tag', 'version format': 'version', branches: 'branches' } as const

/** One type that cannot be used: which part of it, and then why, in the sentence that names that. */
function unusable({ type, part, message, words }: BrokenType) {
    const lead = `The ${part} of release type ${type} cannot be used:`
    const { words: named } = said('release.unusable_part', {
        params: { part: PART_WORDS[part], type },
        message: lead
    })

    return { message: [lead, message].join(' '), words: [named, words ?? { english: message }] }
}

type TagMatch = { ok: true; type: ReleaseType; version: ReleaseVersion } | { ok: false; error: AnnounceError }

/** A tag as the matcher reads it, or the refusal of a ref no announcement takes. */
function asMatched({ tag, source, typeId, ...input }: TagRead) {
    const ref = input.ref?.trim() || null

    if (ref && (ref.length > MAX_REF || hasUnsafeChars(ref))) {
        return refuse({
            code: 'release.invalid_ref',
            status: 422,
            ...joined(
                [
                    said('release.invalid_ref', {
                        params: { max: MAX_REF },
                        message: `The ref must be at most ${MAX_REF} characters, without control characters or broken Unicode.`
                    })
                ],
                [
                    said('release.invalid_ref_fix', {
                        hint: 'Send the branch or tag the release was built from, such as refs/heads/main.'
                    })
                ]
            )
        })
    }

    return { ok: true as const, tagInput: { tag, source, branch: branchOf(ref, tag), typeId } }
}

const worded = (input: TagRead, match: TypeMatch): TagMatch =>
    match.ok ? match : refuse(matchError(input, match))

/**
 * The release type that takes a tag and the version it reads, or the refusal an announcement of it gets:
 * what announcing and the tag tester both ask.
 */
export function matchTag(input: TagRead): TagMatch {
    const asked = asMatched(input)

    return asked.ok ? worded(input, matchReleaseType(input.releaseTypes, asked.tagInput)) : asked
}

/**
 * `matchTag` a release type at a time, for a caller that lets other work run before each: what they come to
 * (`taken`, as `matchTag` answers) and what each type makes of the tag on its own, in their order.
 */
export async function matchTagByType(
    input: TagRead,
    pace: () => Promise<void>
): Promise<{ taken: TagMatch; each: Array<{ id: string; match: TagMatch }> }> {
    const asked = asMatched(input)

    if (!asked.ok) {
        return { taken: asked, each: input.releaseTypes.map(({ id }) => ({ id, match: asked })) }
    }

    const matches: Array<{ id: string; match: TypeMatch }> = []

    for (const { id } of input.releaseTypes) {
        await pace()
        matches.push({ id, match: matchReleaseType(input.releaseTypes, { ...asked.tagInput, typeId: id }) })
    }

    const named = matches.find(({ id }) => id === input.typeId)?.match
    const together =
        input.typeId === undefined && matches.length > 0
            ? decideMatch(matches.map(({ match }) => match))
            : named
    // With no type at all, or one the project does not have, the matcher refuses before any pattern runs.
    const taken = together ?? matchReleaseType(input.releaseTypes, asked.tagInput)

    return {
        taken: worded(input, taken),
        each: matches.map(({ id, match }) => ({ id, match: worded({ ...input, typeId: id }, match) }))
    }
}

export async function announceRelease(ports: AnnouncePorts, input: AnnounceInput): Promise<AnnounceResult> {
    const commitSha = input.commitSha?.trim().toLowerCase() || null
    const url = input.url?.trim() || null
    const ref = input.ref?.trim() || null

    if (commitSha && !COMMIT.test(commitSha)) {
        return fail({
            code: 'release.invalid_commit',
            status: 422,
            ...joined(
                [
                    said('release.invalid_commit', {
                        params: { commit: commitSha },
                        message: `${commitSha} is not a commit SHA.`
                    })
                ],
                [
                    said('release.invalid_commit_fix', {
                        hint: 'Send the full or short hexadecimal SHA of the commit the release was built from.'
                    })
                ]
            )
        })
    }

    if (url && !isHttpsUrl(url)) {
        return fail({
            code: 'release.invalid_url',
            status: 422,
            ...joined(
                [said('release.invalid_url', { message: 'The release URL must be an https:// URL.' })],
                [
                    said('release.invalid_url_fix', {
                        hint: 'Send the link to the release or build page, or leave it out.'
                    })
                ]
            )
        })
    }

    const buildUrl = keptBuildUrl(input.buildUrl)

    if (input.buildUrl?.trim() && !buildUrl) {
        return fail({
            code: 'release.invalid_url',
            status: 422,
            message: 'The build URL must be an https:// URL, with no user name or password in it.',
            hint: 'Send the link to the CI run that built the release, or leave it out.'
        })
    }

    const runAttempt = input.source.attempt

    if (
        runAttempt !== undefined &&
        !(Number.isInteger(runAttempt) && runAttempt >= 1 && runAttempt <= MAX_ATTEMPT)
    ) {
        return fail({
            code: 'release.invalid_attempt',
            status: 422,
            message: `The run attempt must be a whole number from 1 to ${MAX_ATTEMPT}.`,
            hint: "Send the CI run's attempt number (GITHUB_RUN_ATTEMPT on GitHub Actions), or leave it out."
        })
    }

    const match = matchTag(input)

    if (!match.ok) {
        return fail(match.error)
    }

    const { type, version } = match
    const kept = input.authors && keptAuthors(input.authors)
    // `[]` clears them. A list in which nothing can be kept says nothing: it takes no authors away.
    const announced = kept && (kept.authors.length > 0 || input.authors?.length === 0) ? kept : undefined
    const listed = input.readChanges ?? (input.changes && keptChanges(input.changes))
    // As authors: `[]` clears them, and a list in which nothing can be kept says nothing.
    const sent = listed && (listed.count > 0 || input.changes?.length === 0) ? listed : undefined
    // A field's `from` may read `authors` or `changes` in the body: it reads what is kept, never what else an
    // entry held. A body with no `changes` gives a field none, as the older route's does.
    const payload = {
        ...input.payload,
        ...(kept && { authors: announced?.authors }),
        ...(listed && Object.hasOwn(input.payload, 'changes') && { changes: sent?.changes.map(changeEntry) })
    }
    // Such a field, stored before the list was kept, holds it as it was sent: beside a list it is compared as
    // it would be kept, so the same announcement is not another build. With no list, the field is the body's
    // own, and compared as it is.
    const compared = (key: string, value: FieldValue) => {
        const from = Array.isArray(value) ? type.fields.find((each) => each.key === key)?.from : undefined

        return canonicalJson(
            from === 'authors' && kept
                ? keptAuthors(value as unknown[]).authors
                : from === 'changes' && listed
                  ? keptChanges(value as unknown[]).changes.map(changeEntry)
                  : value
        )
    }
    const scope = { orgId: input.orgId }
    // A release a person creates in Grant (03 §7.2 `manual`): the form asks for each field by its key, not by
    // where CI puts it in an announce, and creating is all it does. It never makes another build of a release,
    // and writes one only while that is still building and nothing but the form has announced it.
    const byHand = input.source.kind === 'manual'
    const defs = byHand ? type.fields.map(({ from: _, ...def }) => def) : type.fields
    const supersedes = (next: ReleaseStatus) => next === 'ready' && type.lifecycle.supersede

    /**
     * The fields and status this announce gives the release. For the same build, a field, link or ref the
     * announce leaves out keeps what is stored, and defaults render from the stored values merged with
     * the new ones, so an announce that adds nothing changes nothing.
     */
    function resolve(existing: ReleaseRecord | undefined):
        | { ok: false; error: AnnounceError }
        | {
              ok: true
              fields: Record<string, FieldValue>
              given: string[]
              status: ReleaseStatus
              warnings: FieldIssue[]
          } {
        const same = existing && sameCommit(existing.commitSha, commitSha) ? existing : undefined
        const commit = same ? mergedCommit(same.commitSha, commitSha) : commitSha
        const storedRef = ref ?? same?.ref ?? null
        const storedUrl = url ?? same?.url ?? null
        const resolved = resolveFields(
            defs,
            payload,
            {
                tag: input.tag,
                type: type.id,
                version: versionNamespace(version),
                ...(commit && { commit: { sha: commit } }),
                ...(storedRef && { ref: storedRef }),
                ...(storedUrl && { url: storedUrl })
            },
            same?.fields
        )

        if (resolved.issues.length > 0) {
            const fix = said('release.invalid_fields_fix', {
                params: { by: byHand ? 'hand' : 'announce' },
                hint: byHand
                    ? 'Fix the field values and create the release again.'
                    : 'Fix the field values and announce again.'
            })
            const named = resolved.issues.map(
                ({ message, words }): Words | Quoted => words ?? { english: message }
            )

            return refuse({
                code: 'release.invalid_fields',
                status: 422,
                // A sentence, so that the hint after it reads as another.
                message: `${resolved.issues.map((issue) => issue.message).join('; ')}.`,
                words: { message: named, hint: [fix.words] },
                hint: fix.hint,
                details: { issues: resolved.issues }
            })
        }

        // Without a status, the build's own result decides (03 §7.2: a failure makes a failed release).
        let status: ReleaseStatus =
            input.status ?? (input.source.conclusion === 'failure' ? 'failed' : 'ready')

        // Stored fields the type no longer lists stay with the build they came with.
        const fields = same ? { ...same.fields, ...resolved.fields } : resolved.fields
        // Only a release about to become ready needs its required fields: one that is not ready yet either
        // waits as building (`readyOn: fields_complete`, until a re-announce fills them) or is refused. The
        // same build already ready (or superseded), with no field the payload changes, is not becoming
        // anything: a field the type has required since does not stop a link or SHA from reaching it
        // (D-03.23). A changed field makes it a new build, which does need them.
        const changed = resolved.given.some(
            (key) => compared(key, stored(same?.fields, key)) !== compared(key, stored(fields, key))
        )
        // A superseded release whose rebuild is pending is not past anything: that build still needs them.
        const alreadyPast =
            (same?.status === 'ready' || (same?.status === 'superseded' && !same.buildPending)) && !changed
        const warnings = [...resolved.warnings]

        if (status === 'ready' && resolved.missing.length > 0 && !alreadyPast) {
            if (type.lifecycle.readyOn !== 'fields_complete') {
                const missing = said('release.missing_fields', {
                    params: { fields: resolved.missing },
                    message: `Required fields are missing: ${resolved.missing.join(', ')}.`
                })
                // By CI the hint names the command and the body, which is read in a build log.
                const fill: Hint = byHand
                    ? said('release.missing_fields_fill', {
                          params: { fields: resolved.missing },
                          hint: `Fill in ${resolved.missing.join(', ')}, then create the release again.`
                      })
                    : {
                          hint: `Send them (${resolved.missing
                              .map((key) => {
                                  // Where the value goes: `--field key=…`, or the body path the field's `from` reads.
                                  const from = type.fields.find((def) => def.key === key)?.from

                                  return from && from !== `fields.${key}`
                                      ? `${key} at ${from} in the announce body (CLI: --set ${from}=…)`
                                      : `--field ${key}=…`
                              })
                              .join(
                                  '; '
                              )}), announce it as building first, or set the release type to become ready when its fields are complete.`
                      }

                return refuse({
                    code: 'release.missing_fields',
                    status: 422,
                    ...joined([missing], [fill]),
                    details: { missing: resolved.missing }
                })
            }

            status = 'building'
            warnings.push(
                ...resolved.missing.map((field) => ({
                    field,
                    ...said('release.field_waits', {
                        params: { field, by: byHand ? 'hand' : 'announce' },
                        message: `${field} is required before the release can be ready: it stays building until ${byHand ? 'you create it again with it' : 'an announce sends it'}`
                    })
                }))
            )
        }

        return { ok: true, fields, given: resolved.given, status, warnings }
    }

    const exists = (release: ReleaseRecord) =>
        fail({
            code: 'release.exists',
            status: 409,
            ...joined(
                [
                    said('release.exists', {
                        params: { tag: input.tag, type: type.name, status: release.status },
                        message: `${input.tag} is already a ${type.name} release, and it is ${release.status}.`
                    })
                ],
                [
                    release.source === 'manual'
                        ? said('release.exists_by_hand', {
                              hint: 'A release is created once. Tag a new version for another build.'
                          })
                        : said('release.exists_announced', {
                              hint: 'CI announced it, so CI decides what becomes of it. Tag a new version for another build.'
                          })
                ]
            ),
            details: { releaseId: release.id, status: release.status, source: release.source }
        })

    /**
     * What a send by hand says of a release that is there. Only what it gives counts, never what it leaves out
     * or a default: `differs` where that is not the stored value, `adds` where nothing is stored in its place.
     */
    function heard(release: ReleaseRecord) {
        const only = resolveFields(
            defs.map((def) => ({ ...def, default: null })),
            payload,
            {}
        )
        const given = [
            ...(commitSha
                ? [{ held: release.commitSha, same: sameCommit(release.commitSha, commitSha) }]
                : []),
            ...(ref ? [{ held: release.ref, same: ref === release.ref }] : []),
            ...(url ? [{ held: release.url, same: url === release.url }] : []),
            ...only.given.map((key) => {
                const held = stored(release.fields, key)
                // As sent where the field has since stopped taking it: it may still be the value stored.
                const value = only.fields[key] ?? (input.payload.fields as Record<string, unknown>)[key]

                return { held, same: compared(key, held) === compared(key, value as FieldValue) }
            })
        ]

        return {
            differs: given.some(({ held, same }) => held !== null && !same),
            adds: given.some(({ held }) => held === null),
            warnings: only.warnings
        }
    }

    for (let attempt = 0; attempt < MAX_ANNOUNCE_ATTEMPTS; attempt += 1) {
        const now = ports.clock.now()
        const existing = await ports.releases.findRelease(scope, input.projectId, type.id, input.tag)

        if (existing?.status === 'withdrawn') {
            return fail({
                code: 'release.withdrawn',
                status: 409,
                ...joined(
                    [
                        said('release.withdrawn', {
                            params: { tag: input.tag },
                            message: `${input.tag} was withdrawn and cannot be announced again.`
                        })
                    ],
                    [said('release.withdrawn_fix', { hint: 'Tag a new version instead.' })]
                )
            })
        }

        if (byHand && existing) {
            const { differs, adds, warnings } = heard(existing)
            // The form writes to a release only while it is building and only the form has announced it.
            const mine = existing.source === 'manual' && existing.status === 'building'
            // A send asks for a ready release: one that lost its place to a newer one was that, too.
            const made = existing.status === 'ready' || existing.status === 'superseded'

            if (differs || (!mine && (adds || !made))) return exists(existing)
            if (!mine) return { ok: true, outcome: 'unchanged', release: existing, warnings }
        }

        // What the caller asks for, before a missing field lowers ready to building: the checks below read
        // the result the build reported, not what Grant would make of it.
        const requested: ReleaseStatus =
            input.status ?? (input.source.conclusion === 'failure' ? 'failed' : 'ready')
        // A failure only the build's conclusion reports, not one the caller states.
        const reported = requested === 'failed' && input.status === undefined

        // Results set aside before their fields are read: they are not taken whatever they carry, so a field
        // the type would refuse does not turn them into an error (03 D-03.30).
        if (existing) {
            const finished =
                existing.status === 'ready' || (existing.status === 'superseded' && !existing.buildPending)
            // A failure only a build's conclusion reports, for another commit than the release's, never moves the
            // release to that commit: it may be an older run's (the tag moved on, a webhook redelivered), and
            // nothing in it says which is newer. A new commit's build starts with `building`, which does move it,
            // and a stated `status: failed` still counts (03 D-03.29).
            if (!sameCommit(existing.commitSha, commitSha) && reported) {
                return {
                    ok: true,
                    outcome: 'unchanged',
                    release: existing,
                    warnings: [
                        {
                            field: 'status',
                            ...said('release.ignored.other_commit', {
                                params: { commit: String(commitSha), held: String(existing.commitSha) },
                                message: `failed was ignored: it is for commit ${commitSha}, not the release's ${existing.commitSha}. Announce the new commit as building first, or send status failed explicitly`
                            })
                        }
                    ]
                }
            }

            // A result of an earlier attempt of the same commit than the one the release last heard from is
            // older, whatever it says (03 D-03.32).
            if (
                sameCommit(existing.commitSha, commitSha) &&
                runAttempt !== undefined &&
                existing.buildAttempt !== null &&
                runAttempt < existing.buildAttempt
            ) {
                return {
                    ok: true,
                    outcome: 'unchanged',
                    release: existing,
                    warnings: [
                        {
                            field: 'status',
                            ...said('release.ignored.older_attempt', {
                                params: {
                                    status: requested,
                                    attempt: runAttempt,
                                    held: existing.buildAttempt
                                },
                                message: `${requested} was ignored, with the fields and links it carries: it is for run attempt ${runAttempt}, and the build is at attempt ${existing.buildAttempt}`
                            })
                        }
                    ]
                }
            }

            // A `building` for a build that already failed is a re-run only if it says so: a higher attempt, or
            // a caller that states its results in order (the CLI, the API). A provider event without an attempt
            // may be an in-progress event delivered late or again, which would leave the release building
            // forever (03 D-03.32).
            if (
                sameCommit(existing.commitSha, commitSha) &&
                existing.status === 'failed' &&
                requested === 'building' &&
                (runAttempt !== undefined && existing.buildAttempt !== null
                    ? runAttempt <= existing.buildAttempt
                    : input.source.kind === 'ci_run' && runAttempt === undefined)
            ) {
                const message = `building was ignored, with the fields and links it carries: this build already failed${
                    runAttempt === undefined
                        ? ', and the event does not say which run attempt it is for'
                        : ` at attempt ${existing.buildAttempt}`
                }. A re-run counts when it sends a higher run attempt`

                return {
                    ok: true,
                    outcome: 'unchanged',
                    release: existing,
                    warnings: [
                        {
                            field: 'status',
                            ...(runAttempt === undefined
                                ? said('release.ignored.failed_unnumbered', { message })
                                : said('release.ignored.failed_attempt', {
                                      params: { held: Number(existing.buildAttempt) },
                                      message
                                  }))
                        }
                    ]
                }
            }

            // A late result is older than the finished build, fields and links included: the whole announce is
            // set aside, whatever it carries.
            if (
                sameCommit(existing.commitSha, commitSha) &&
                finished &&
                (requested === 'building' || reported)
            ) {
                return {
                    ok: true,
                    outcome: 'unchanged',
                    release: existing,
                    warnings: [
                        {
                            field: 'status',
                            ...said('release.ignored.finished', {
                                params: {
                                    status: requested,
                                    held: existing.status === 'ready' ? 'ready' : 'superseded'
                                },
                                message: `${requested} was ignored, with the fields and links it carries: this build is already ${existing.status}, so the result is an older one${
                                    requested === 'failed'
                                        ? '. To mark the build failed, send status failed explicitly'
                                        : ''
                                }`
                            })
                        }
                    ]
                }
            }
        }

        const resolved = resolve(existing)

        if (!resolved.ok) {
            return fail(resolved.error)
        }

        const { fields, given, status } = resolved
        const warnings = [...(kept?.warnings ?? []), ...(listed?.warnings ?? []), ...resolved.warnings]

        if (!existing) {
            const id = ports.ids.next()
            const release = { id, orgId: input.orgId }
            const result = await ports.releases.createRelease(
                {
                    ...release,
                    projectId: input.projectId,
                    releaseTypeId: type.id,
                    tag: input.tag,
                    version,
                    versionSort: versionSortKey(version, now),
                    commitSha,
                    ref,
                    url,
                    status,
                    source: input.source.kind,
                    fields,
                    authors: announced?.authors ?? [],
                    changes: sent?.changes ?? [],
                    changesCount: sent?.count ?? 0,
                    buildUrl,
                    revision: 1,
                    configRevisionId: input.configRevisionId,
                    announcedBy: input.actor,
                    readyAt: status === 'ready' ? now : null,
                    buildAttempt: runAttempt ?? null,
                    createdAt: now
                },
                {
                    events: [
                        {
                            type: status === 'failed' ? 'failed' : 'announced',
                            payload: { status, revision: 1, source: input.source.kind },
                            actor: input.actor
                        }
                    ],
                    jobs: releaseCardEvent(status) ? [cardJob(ports, release, now, input.newCard)] : [],
                    supersede: supersedes(status),
                    ...(supersedes(status) && { cardSeed: ports.ids.next() })
                }
            )

            if (result.created) {
                return { ok: true, outcome: 'created', release: result.release, warnings }
            }

            // Another announce created it first: decide again against that one.
            continue
        }

        const sameFields = canonicalJson(existing.fields) === canonicalJson(fields)
        // Another commit is another build; a value the payload changes is one too, unless the release is
        // still building and the announce is filling it in. A default filled in for the first time (a field
        // added to the type since) is not: it updates the release in place.
        const changedByPayload = given.some(
            (key) => compared(key, stored(existing.fields, key)) !== compared(key, stored(fields, key))
        )
        // A build still running takes new fields in place: a building release, or the pending rebuild of a
        // superseded one.
        const unfinished =
            existing.status === 'building' || (existing.status === 'superseded' && existing.buildPending)
        const sameBuild = sameCommit(existing.commitSha, commitSha)
        // Kept, replaced or cleared as fields are: left out, the same commit keeps them and another drops them.
        const authors = announced?.authors ?? (sameBuild ? existing.authors : [])
        const newAuthors = !sameAuthors(authors, existing.authors)
        const before = { changes: existing.changes, count: existing.changesCount }
        const list = sent ?? (sameBuild ? before : { changes: [], count: 0 })
        const newChanges = !sameChanges(list, before)
        // Another list is another build too, as another field value is. One told to a release that has none,
        // never told or cleared with `[]`, is written in place, like a default filled in for the first time.
        // The build link is not: every run of the same build has its own.
        const newLists =
            (newAuthors && existing.authors.length > 0) || (newChanges && existing.changesCount > 0)
        const rebuilt = !sameBuild || ((changedByPayload || newLists) && !unfinished)
        // A result for a build that has already finished is late: a `building`, or a failure the build's own
        // conclusion reports (an earlier CI attempt, a redelivered webhook) after the same build was ready.
        // A failure the caller states itself (`status: failed`) still counts (03 D-03.25).
        // A superseded release stays superseded unless its build fails: a newer release took its place,
        // and rebuilding or re-announcing the old one does not give it back. Once its type no longer
        // supersedes, nothing holds that place: it takes the status the announce gives it, as a release that
        // failed and is ready again does (03 D-03.32).
        const next: ReleaseStatus =
            existing.status === 'superseded' && status !== 'failed' && type.lifecycle.supersede
                ? 'superseded'
                : status
        // The pending rebuild of a superseded release has finished: a restore may now make it ready.
        const buildFinished =
            !rebuilt && existing.status === 'superseded' && existing.buildPending && status === 'ready'
        const commit = mergedCommit(existing.commitSha, commitSha)

        if (rebuilt && type.lifecycle.reannounce === 'reject') {
            return fail({
                code: 'release.reannounce_rejected',
                status: 409,
                ...joined(
                    [
                        said('release.reannounce_rejected', {
                            params: { tag: input.tag },
                            message: `${input.tag} was already announced with a different commit, fields, authors or changes.`
                        })
                    ],
                    [
                        said('release.reannounce_rejected_fix', {
                            hint: 'This release type does not take re-announcements: tag a new version.'
                        })
                    ]
                ),
                details: { commitSha: existing.commitSha }
            })
        }

        const statusChanged = next !== existing.status
        // A release that lost its place once keeps the time it was first ready: a restore compares it, and a
        // newer release ready since then must still take its place (03 D-03.30).
        const readyTime =
            existing.supersededBy !== null && type.lifecycle.supersede ? (existing.readyAt ?? now) : now
        // A release that becomes building or failed hands back whatever it superseded: those still point at
        // it, whether it was ready, superseded, or restored to building earlier (the store finds none when
        // nothing points at it).
        const leftReady = (next === 'building' || next === 'failed') && (statusChanged || rebuilt)
        let set: ReleaseChanges
        let events: NewReleaseEvent[]
        let revision = existing.revision

        if (rebuilt) {
            revision += 1
            set = {
                status: next,
                source: input.source.kind,
                version,
                versionSort: versionSortKey(version, existing.createdAt),
                commitSha: commit,
                // The same commit rebuilt with other fields keeps a link or ref the announce leaves out.
                ref: ref ?? (sameBuild ? existing.ref : null),
                url: url ?? (sameBuild ? existing.url : null),
                fields,
                authors,
                changes: list.changes,
                changesCount: list.count,
                buildUrl: buildUrl ?? (sameBuild ? existing.buildUrl : null),
                revision,
                configRevisionId: input.configRevisionId,
                announcedBy: input.actor,
                enrichedAt: null,
                // A superseded release rebuilt keeps its place behind the newer one, and the time it was
                // ready before (restore compares it, D-03.24); buildPending says whether the new build is done.
                // One that lost its place keeps the time it was first ready through a rebuild too (D-03.30).
                readyAt:
                    next === 'ready'
                        ? readyTime
                        : next === 'superseded' ||
                            (existing.supersededBy !== null && type.lifecycle.supersede)
                          ? existing.readyAt
                          : null,
                buildPending: next === 'superseded' && status !== 'ready',
                ...(existing.status === 'superseded' && next !== 'superseded' && { buildPending: false }),
                // Another commit is another run; the same commit rebuilt keeps the attempt unless one is sent.
                buildAttempt: runAttempt ?? (sameBuild ? existing.buildAttempt : null)
            }
            events = [
                {
                    type: 'reannounced',
                    payload: { revision, previousCommitSha: existing.commitSha, status: next },
                    actor: input.actor
                },
                ...(next === 'failed'
                    ? [{ type: 'failed' as const, payload: { revision }, actor: input.actor }]
                    : [])
            ]
        } else {
            // The same build: keep what was stored, take what is new. An omitted URL or ref keeps the old one.
            set = {
                ...(statusChanged && {
                    status: next,
                    readyAt: next === 'ready' ? readyTime : existing.readyAt,
                    ...(existing.status === 'superseded' && { buildPending: false })
                }),
                ...(buildFinished && { buildPending: false }),
                ...(commit !== existing.commitSha && { commitSha: commit }),
                ...(url && url !== existing.url && { url }),
                ...(ref && ref !== existing.ref && { ref }),
                ...(newAuthors && { authors }),
                ...(newChanges && { changes: list.changes, changesCount: list.count }),
                ...(buildUrl && buildUrl !== existing.buildUrl && { buildUrl }),
                ...(runAttempt !== undefined &&
                    runAttempt !== existing.buildAttempt && { buildAttempt: runAttempt }),
                // Fields come from the current release type: the release now reads against its revision.
                ...(!sameFields && {
                    fields,
                    configRevisionId: input.configRevisionId,
                    version,
                    versionSort: versionSortKey(version, existing.createdAt)
                })
            }

            let updated = Object.keys(set).filter(
                (key) =>
                    ![
                        'status',
                        'readyAt',
                        'supersededBy',
                        // `changes` says it.
                        'changesCount',
                        'buildPending',
                        'buildAttempt',
                        'configRevisionId',
                        'version',
                        'versionSort'
                    ].includes(key)
            )

            // A release made by hand is no longer the form's once an announce from elsewhere writes to it, and
            // while it is building also after one that brings nothing new.
            const takenOver =
                !byHand &&
                existing.source === 'manual' &&
                (existing.status === 'building' || statusChanged || buildFinished || updated.length > 0)

            if (takenOver) {
                set = { ...set, source: input.source.kind, announcedBy: input.actor }
                updated = ['source', ...updated]
            }

            if (!statusChanged && !buildFinished && updated.length === 0) {
                // Same tag, commit, fields, link and status: nothing to do, no new card (10 §14).
                return { ok: true, outcome: 'unchanged', release: existing, warnings }
            }

            events = [
                ...(statusChanged
                    ? [
                          {
                              type: next === 'failed' ? ('failed' as const) : ('announced' as const),
                              payload: { from: existing.status, to: next, revision },
                              actor: input.actor
                          }
                      ]
                    : []),
                ...(buildFinished
                    ? [
                          {
                              type: 'announced' as const,
                              payload: { status: next, revision, buildFinished: true },
                              actor: input.actor
                          }
                      ]
                    : []),
                ...(updated.length > 0
                    ? [{ type: 'fields_updated' as const, payload: { changed: updated }, actor: input.actor }]
                    : [])
            ]
        }

        // A release that was superseded once (supersededBy kept through a failure) and is ready again goes
        // back behind a newer ready release, if one is there (03 D-03.26).
        // Only while the type supersedes: with it off, the release simply stands, superseded by nothing.
        const resupersede = next === 'ready' && existing.supersededBy !== null && type.lifecycle.supersede

        if (next === 'ready' && existing.supersededBy !== null && !type.lifecycle.supersede) {
            set = { ...set, supersededBy: null }
        }

        const supersede = supersedes(next) && (statusChanged || rebuilt)
        const write: ReleaseWrite = {
            events,
            // A card for a status that has one, for leaving a status that had one (ready to building), and for
            // a superseded release whose build or link changed.
            jobs:
                releaseCardEvent(next) || statusChanged || next === 'superseded'
                    ? [cardJob(ports, existing, now, input.newCard)]
                    : [],
            // Supersede when the release becomes ready or is rebuilt, not when a link or SHA is added to it:
            // a late hotfix on an older line stays ready as it did when it was announced.
            supersede,
            resupersede,
            restore: leftReady,
            // With superseding off, a restore gives each release back; it hands none to a newer one.
            restoreRepoints: type.lifecycle.supersede,
            ...((supersede || leftReady) && { cardSeed: ports.ids.next() })
        }
        const result = await ports.releases.updateRelease(
            scope,
            {
                id: existing.id,
                expected: { rowVersion: existing.rowVersion },
                set,
                // Runs not started yet were for the build as it was: a new one, or one that failed, ends them.
                expireOpenRuns: rebuilt
                    ? 'release_changed'
                    : next === 'failed' && statusChanged
                      ? 'release_failed'
                      : undefined,
                now
            },
            write
        )

        if (result) {
            return {
                ok: true,
                outcome: rebuilt ? 'reannounced' : statusChanged ? 'status_changed' : 'updated',
                release: result,
                warnings
            }
        }

        // Someone else wrote the release since it was read: read it again and decide again.
    }

    return fail({
        code: 'release.contended',
        status: 503,
        ...joined(
            [
                said('release.contended', {
                    params: { tag: input.tag },
                    message: `${input.tag} is being announced by several requests at once.`
                })
            ],
            [said('release.contended_fix', { hint: 'Retry in a few seconds.' })]
        )
    })
}
