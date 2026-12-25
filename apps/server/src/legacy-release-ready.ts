// SPDX-License-Identifier: Apache-2.0
// `release-ready` of the older release route (.plan/15 §7.3): the repository names a project of the setting,
// the tag a release type of it, and the release is announced as CI announces one through the API.

import type { ReleaseType } from '@grantgate/config-model'
import {
    type AnnounceError,
    type AnnouncePorts,
    announceRelease,
    type FieldIssue,
    keptBuildUrl,
    keptChanges,
    matchReleaseType,
    newCardJobKey,
    RELEASE_CARD_JOB,
    releaseCardEvent
} from '@grantgate/core'
import type { ConfigStore, LegacyShimStore, RunStore } from '@grantgate/db'
import {
    type Answer,
    BUSY,
    notARelease,
    notDeployed,
    posted,
    refused,
    TOO_MANY
} from './legacy-release-answers.ts'
import { legacyReleaseSetting } from './legacy-release-setting.ts'
import { rateLimit } from './rate-limit.ts'
import { CHANGES_SENT_MAX, releaseTypeReader } from './releases.ts'

/** Announcements of one project a minute (13 §9). */
const PER_PROJECT_PER_MINUTE = 30
/** Who a release and its events say announced it. */
export const LEGACY_ACTOR = 'system:legacy_shim'

/** The old payload's texts, with the most each may be, and its lists. */
const TEXTS = { artifact: 2000, commit_sha: 100, release_url: 2000, run_url: 2000 }
const LISTS = ['changes', 'authors']

export interface LegacyReleaseReadyOptions {
    store: Pick<LegacyShimStore, 'getLegacyShimSetting'> &
        Pick<ConfigStore, 'findProject' | 'getPublished'> &
        Pick<RunStore, 'enqueue'>
    releases: AnnouncePorts
    log: { info(fields: object, message: string): void; warn(fields: object, message: string): void }
}

/** Hints that speak of the CLI or of naming a type, which the old payload cannot do. */
const HINTS_FOR_OTHERS = new Set(['release.missing_fields', 'release.ambiguous_type'])

/** An announcement's refusal, with what to do about it where that applies to this route. */
const said = ({ code, message, hint }: AnnounceError) =>
    hint && !HINTS_FOR_OTHERS.has(code) ? `${message} ${hint}` : message

const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined)

/** What is wrong with each value that is not of its kind; absent and null are both left out. */
function misshapen(body: Record<string, unknown>): FieldIssue[] {
    const texts = Object.entries(TEXTS).flatMap(([field, max]) => {
        const value = body[field]

        return value == null || (typeof value === 'string' && value.length <= max)
            ? []
            : [{ field, message: `"${field}" must be text of at most ${max} characters` }]
    })
    const lists = LISTS.filter((field) => body[field] != null && !Array.isArray(body[field]))

    return [...texts, ...lists.map((field) => ({ field, message: `"${field}" must be a list` }))]
}

/** The announce body that puts `artifact` where the field reads it from (03 §7.5). */
function payloadFor(type: ReleaseType, key: string, artifact: string | undefined) {
    const field = type.fields.find((candidate) => candidate.key === key)

    if (!field) return undefined

    // Built from the leaf up, with computed keys, so no name in a path reaches a prototype.
    return artifact === undefined
        ? {}
        : ((field.from ?? `fields.${key}`)
              .split('.')
              .reduceRight<unknown>((value, name) => ({ [name]: value }), artifact) as Record<
              string,
              unknown
          >)
}

/** The release types, the one of `id` without the fields named. */
const typesWithout = (types: readonly ReleaseType[], id: string | undefined, without: ReadonlySet<string>) =>
    without.size === 0
        ? types
        : types.map((type) =>
              type.id === id ? { ...type, fields: type.fields.filter(({ key }) => !without.has(key)) } : type
          )

export function legacyReleaseReady({ store, releases, log }: LegacyReleaseReadyOptions) {
    const releaseTypesOf = releaseTypeReader()
    const limit = rateLimit({ max: PER_PROJECT_PER_MINUTE, windowMs: 60_000, clock: releases.clock })

    return async (orgId: string, body: Record<string, unknown>): Promise<Answer> => {
        const repository = typeof body.repository === 'string' ? body.repository : ''
        const saved = await store.getLegacyShimSetting({ orgId })
        // A stored setting that cannot be read is the server's fault, not the request's: it throws.
        const repositories = saved === undefined ? {} : legacyReleaseSetting.parse(saved).repositories
        const mapping = Object.hasOwn(repositories, repository) ? repositories[repository] : undefined

        if (!mapping) return notDeployed(repository.slice(0, 200))

        const project = await store.findProject(orgId, mapping.project)

        if (!project) {
            return refused(
                `The project ${mapping.project} that ${repository} is mapped to does not exist. Fix the settings of the older release route.`
            )
        }

        if (!limit.take(project.id)) return TOO_MANY

        const published = await store.getPublished(project.id)

        if (!published) {
            return refused(`Project ${project.slug} has no published configuration. Publish it in Grant.`)
        }

        const types = releaseTypesOf(published)

        if (!types.ok) {
            return refused(
                `This version of Grant cannot read the published configuration of project ${project.slug}. Upgrade Grant, or publish the configuration again.`
            )
        }

        // Stated, so that a failure counts even for another commit than the release's (03 D-03.29).
        const status = body.status === 'success' ? 'ready' : 'failed'
        const wrong = misshapen(body)
        // A good build is refused for what it cannot keep. A failed one is announced without it, since
        // refusing it would leave a release ready that is not; only without its commit is it not known which
        // build failed.
        const fatal = wrong.find(({ field }) => status === 'ready' || field === 'commit_sha')

        if (fatal) return refused(fatal.message)

        const leftOut: FieldIssue[] = [...wrong]
        const given = { ...body, ...Object.fromEntries(wrong.map(({ field }) => [field, null])) }

        const tag = typeof body.release_tag === 'string' ? body.release_tag : ''
        const match = matchReleaseType(types.types, { tag, source: { kind: 'api' }, branch: null })

        if (!match.ok && match.reason === 'no_match') {
            return notARelease(
                tag,
                repository,
                match.expected.map(({ pattern }) => pattern)
            )
        }

        // Any other mismatch is the announcement's to word.
        const artifact = text(given.artifact)
        let placed: Record<string, unknown> = {}

        if (match.ok) {
            const { id } = match.type
            const key = Object.hasOwn(mapping.artifactField, id) ? mapping.artifactField[id] : undefined
            /** Why the artifact has no place in the announcement. */
            let unplaced: string | undefined

            if (key !== undefined) {
                const built = payloadFor(match.type, key, artifact)

                if (built) {
                    placed = built
                } else {
                    unplaced = `The older release route puts the artifact of a ${id} release in the field ${key}, which project ${project.slug} does not have. Fix the settings of the route.`
                }
            } else if (artifact !== undefined) {
                unplaced = `The older release route has no field for the artifact of a ${id} release in project ${project.slug}. Name one in the settings of the route, or send no artifact.`
            }

            if (unplaced) {
                if (status === 'ready') return refused(unplaced)

                leftOut.push({ field: 'artifact', message: unplaced })
            }
        }

        const commit = text(given.commit_sha)
        let url = text(given.release_url)?.trim() || undefined
        // This route takes any text for the run's link: one that cannot be kept is left out of a good build too.
        const run = text(given.run_url)?.trim()
        const buildUrl = keptBuildUrl(run)

        if (run && !buildUrl) {
            leftOut.push({
                field: 'run_url',
                message:
                    '"run_url" was not kept: a build link is an https URL with no user name or password in it.'
            })
        }

        // An empty list is what a pipeline that found nothing sends: it takes nothing away.
        const told = (value: unknown) => (Array.isArray(value) && value.length > 0 ? value : undefined)
        const changed = told(given.changes)

        if (changed && changed.length > CHANGES_SENT_MAX) {
            leftOut.push({
                field: 'changes',
                message: `only the first ${CHANGES_SENT_MAX} changes sent were read`
            })
        }

        const lists = {
            authors: told(given.authors),
            // Read once, however often the announcement is sent.
            changes: changed && keptChanges(changed.slice(0, CHANGES_SENT_MAX))
        }
        /** The fields, by key, that the announcement goes without: a failed build's only. */
        const without = new Set<string>()
        const announce = () =>
            announceRelease(releases, {
                orgId,
                projectId: project.id,
                configRevisionId: published.id,
                releaseTypes: typesWithout(types.types, match.ok ? match.type.id : undefined, without),
                source: { kind: 'api' },
                tag,
                commitSha: commit ?? null,
                url: url ?? null,
                ...(lists.authors && { authors: lists.authors }),
                ...(lists.changes && { readChanges: lists.changes }),
                ...(buildUrl && { buildUrl }),
                status,
                // What a field may read by the names the API's announcement has (03 §7.5). Not the run's link,
                // which is another on every run, nor the changes: a field of either would make a re-run another
                // build, or have it refused.
                payload: {
                    tag,
                    ...(commit && { commit }),
                    ...(url && { url }),
                    status,
                    ...placed
                },
                actor: LEGACY_ACTOR,
                newCard: true
            })
        let result = await announce()

        // A failed build is recorded without what the announcement will not take: refusing it would leave a
        // release ready that is not. The link first, then each field that cannot hold what it reads.
        if (status === 'failed' && !result.ok && result.error.code === 'release.invalid_url') {
            leftOut.push({ field: 'release_url', message: result.error.message })
            url = undefined
            result = await announce()
        }

        if (status === 'failed' && !result.ok && result.error.code === 'release.invalid_fields') {
            const { issues } = result.error.details as { issues: FieldIssue[] }
            leftOut.push(...issues)
            for (const { field } of issues) without.add(field)
            result = await announce()
        }

        const rejected = () => !result.ok && result.error.code === 'release.reannounce_rejected'
        // Another list is another build, which a type that takes no re-announcements refuses. This route took
        // these without keeping them, and still takes the announcement: the release keeps the ones it has.
        // A list is left out only where that makes the difference.
        const retryWithoutLists = async () => {
            const sent = { ...lists }

            for (const dropped of [['authors'], ['changes'], ['authors', 'changes']] as const) {
                if (!rejected() || !dropped.every((list) => sent[list])) continue

                Object.assign(lists, sent)
                for (const list of dropped) lists[list] = undefined
                const retried = await announce()

                if (!retried.ok && retried.error.code === 'release.reannounce_rejected') {
                    Object.assign(lists, sent)
                    continue
                }

                result = retried
                leftOut.push(
                    ...dropped.map((field) => ({
                        field,
                        message: `The ${field} were left out: this release type takes no re-announcements.`
                    }))
                )
            }
        }

        await retryWithoutLists()

        // A type that takes no re-announcements refuses another build. A field that reads the status makes
        // the same commit look like one, so its failure is sent once more with no field at all.
        if (status === 'failed' && rejected() && match.ok) {
            for (const { key } of match.type.fields) without.add(key)
            leftOut.push({
                field: 'fields',
                message: 'Every field value was left out: this release type takes no re-announcements.'
            })
            result = await announce()
            await retryWithoutLists()
        }

        // Others kept writing the release: nothing was taken, and the same request can be sent again.
        if (!result.ok && result.error.code === 'release.contended') return BUSY

        if (!result.ok) return refused(said(result.error))

        // A build that still waits for a field has no card, whether its release says `building` or, replaced
        // by a newer one, only that its build is pending: the pipeline must hear why.
        if (result.release.status === 'building' || result.release.buildPending) {
            const { fields } = result.release
            const awaited = new Set(
                (match.ok ? match.type.fields : [])
                    .filter(({ required, key }) => required && !Object.hasOwn(fields, key))
                    .map(({ key }) => key)
            )
            // The pipeline is told what the release waits for; what else was not taken is for Grant's log.
            const lacking = result.warnings.filter(({ field }) => awaited.has(field))
            const others = [...leftOut, ...result.warnings.filter((each) => !lacking.includes(each))]

            if (others.length > 0) {
                log.warn(
                    { project: project.slug, tag: tag.slice(0, 200), warnings: others },
                    'the older release route was sent more than it could take of a release that waits'
                )
            }

            return refused(
                (lacking.length > 0 ? lacking : result.warnings).map((each) => each.message).join('; ')
            )
        }

        // Every announcement gets a new card, as from the older bot. One that changed nothing wrote nothing,
        // so no card job came with it.
        if (result.outcome === 'unchanged' && releaseCardEvent(result.release.status)) {
            const id = releases.ids.next()

            await store.enqueue({
                id,
                orgId,
                type: RELEASE_CARD_JOB,
                payload: { releaseId: result.release.id, newCard: true },
                runAt: releases.clock.now(),
                dedupeKey: newCardJobKey(result.release.id, id)
            })
        }

        // A field left out is already named: that its value was then ignored is not news.
        const warnings = [...leftOut, ...result.warnings.filter(({ field }) => !without.has(field))]

        if (warnings.length > 0) {
            log.warn(
                { project: project.slug, tag: tag.slice(0, 200), warnings },
                'the older release route announced a release with warnings'
            )
        }

        // A newer release has its place, and a replaced one has no card (08 D-08.25).
        if (result.release.status === 'superseded') {
            log.info(
                { project: project.slug, tag: tag.slice(0, 200) },
                'the older release route took a release that a newer one has replaced: it has no card'
            )
            return posted('none')
        }

        return posted(status === 'ready' ? 'card' : 'failure')
    }
}
