// SPDX-License-Identifier: Apache-2.0
// What both kinds of the older release route need first: the project a repository is mapped to, within its
// limit, with its published release types.

import type { Clock } from '@grantgate/core'
import type { ConfigStore, LegacyShimStore } from '@grantgate/db'
import { type Answer, notDeployed, refused, TOO_MANY } from './legacy-release-answers.ts'
import { legacyReleaseSetting } from './legacy-release-setting.ts'
import { rateLimit } from './rate-limit.ts'
import { releaseTypeReader } from './releases.ts'

/** Requests of one kind for one project a minute (13 §9). */
const PER_PROJECT_PER_MINUTE = 30

export type LegacyProjectStore = Pick<LegacyShimStore, 'getLegacyShimSetting'> &
    Pick<ConfigStore, 'findProject' | 'getPublished'>

export function legacyProjects(store: LegacyProjectStore, clock: Clock) {
    const releaseTypesOf = releaseTypeReader()
    const limit = rateLimit({ max: PER_PROJECT_PER_MINUTE, windowMs: 60_000, clock })

    return async (orgId: string, repository: string) => {
        const no = (answer: Answer) => ({ ok: false as const, answer })
        const saved = await store.getLegacyShimSetting({ orgId })
        // A stored setting that cannot be read is the server's fault, not the request's: it throws.
        const repositories = saved === undefined ? {} : legacyReleaseSetting.parse(saved).repositories
        const mapping = Object.hasOwn(repositories, repository) ? repositories[repository] : undefined

        if (!mapping) return no(notDeployed(repository.slice(0, 200)))

        const project = await store.findProject(orgId, mapping.project)

        if (!project) {
            return no(
                refused(
                    `The project ${mapping.project} that ${repository} is mapped to does not exist. Fix the settings of the older release route.`
                )
            )
        }

        if (!limit.take(project.id)) return no(TOO_MANY)

        const published = await store.getPublished(project.id)

        if (!published) {
            return no(refused(`Project ${project.slug} has no published configuration. Publish it in Grant.`))
        }

        const read = releaseTypesOf(published)

        if (!read.ok) {
            return no(
                refused(
                    `This version of Grant cannot read the published configuration of project ${project.slug}. Upgrade Grant, or publish the configuration again.`
                )
            )
        }

        return { ok: true as const, mapping, project, published, types: read.types }
    }
}
