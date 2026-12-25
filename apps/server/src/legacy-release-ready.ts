// SPDX-License-Identifier: Apache-2.0
// `release-ready` of the older release route (.plan/15 §7.3): the repository names a project of the setting,
// the tag a release type of it, and the release is announced as CI announces one through the API.

import type { ReleaseType } from '@grantgate/config-model'
import { type AnnounceError, type AnnouncePorts, announceRelease, matchReleaseType } from '@grantgate/core'
import type { ConfigStore, LegacyShimStore } from '@grantgate/db'
import { type Answer, notARelease, notDeployed, posted, refused, TOO_MANY } from './legacy-release-answers.ts'
import { legacyReleaseSetting } from './legacy-release-setting.ts'
import { rateLimit } from './rate-limit.ts'
import { releaseTypeReader } from './releases.ts'

/** Announcements of one project a minute (13 §9). */
const PER_PROJECT_PER_MINUTE = 30
/** Who a release and its events say announced it. */
export const LEGACY_ACTOR = 'system:legacy_shim'

/** The old payload's texts, with the most each may be, and its lists. Changes, authors and the build link
 * are checked and not stored: nothing holds them yet. */
const TEXTS = { artifact: 2000, commit_sha: 100, release_url: 2000, run_url: 2000 }
const LISTS = ['changes', 'authors']

export interface LegacyReleaseReadyOptions {
    store: Pick<LegacyShimStore, 'getLegacyShimSetting'> & Pick<ConfigStore, 'findProject' | 'getPublished'>
    releases: AnnouncePorts
    log: { info(fields: object, message: string): void; warn(fields: object, message: string): void }
}

/** Hints that speak of the CLI or of naming a type, which the old payload cannot do. */
const HINTS_FOR_OTHERS = new Set(['release.missing_fields', 'release.ambiguous_type'])

/** An announcement's refusal, with what to do about it where that applies to this route. */
const said = ({ code, message, hint }: AnnounceError) =>
    hint && !HINTS_FOR_OTHERS.has(code) ? `${message} ${hint}` : message

const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined)

/** What is wrong with the first field that is not of its kind; absent and null are both left out. */
function misshapen(body: Record<string, unknown>) {
    for (const [name, max] of Object.entries(TEXTS)) {
        const value = body[name]

        if (value != null && (typeof value !== 'string' || value.length > max)) {
            return `"${name}" must be text of at most ${max} characters`
        }
    }

    const list = LISTS.find((name) => body[name] != null && !Array.isArray(body[name]))

    return list && `"${list}" must be a list`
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

        const wrong = misshapen(body)

        if (wrong) return refused(wrong)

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
        const artifact = text(body.artifact)
        let placed: Record<string, unknown> = {}

        if (match.ok) {
            const { id } = match.type
            const key = Object.hasOwn(mapping.artifactField, id) ? mapping.artifactField[id] : undefined

            if (key === undefined && artifact !== undefined) {
                return refused(
                    `The older release route has no field for the artifact of a ${id} release in project ${project.slug}. Name one in the settings of the route, or send no artifact.`
                )
            }

            if (key !== undefined) {
                const built = payloadFor(match.type, key, artifact)

                if (!built) {
                    return refused(
                        `The older release route puts the artifact of a ${id} release in the field ${key}, which project ${project.slug} does not have. Fix the settings of the route.`
                    )
                }

                placed = built
            }
        }

        // Stated, so that a failure counts even for another commit than the release's (03 D-03.29).
        const status = body.status === 'success' ? 'ready' : 'failed'
        const commit = text(body.commit_sha)
        const url = text(body.release_url)
        // What a field may read by the names the API's announcement has (03 §7.5).
        const payload = { tag, ...(commit && { commit }), ...(url && { url }), status, ...placed }
        const result = await announceRelease(releases, {
            orgId,
            projectId: project.id,
            configRevisionId: published.id,
            releaseTypes: types.types,
            source: { kind: 'api' },
            tag,
            commitSha: commit ?? null,
            url: url ?? null,
            status,
            payload,
            actor: LEGACY_ACTOR
        })

        if (!result.ok) return refused(said(result.error))

        // A build that still waits for a field has no card, whether its release says `building` or, replaced
        // by a newer one, only that its build is pending: the pipeline must hear why.
        if (result.release.status === 'building' || result.release.buildPending) {
            return refused(result.warnings.map(({ message }) => message).join('; '))
        }

        if (result.warnings.length > 0) {
            log.warn(
                { project: project.slug, tag: tag.slice(0, 200), warnings: result.warnings },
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
