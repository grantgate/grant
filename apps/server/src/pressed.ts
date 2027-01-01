// SPDX-License-Identifier: Apache-2.0
// What a chat button points at, as the project stands now: read the same way when the button is pressed and
// when its link is opened. It only decides whether a confirm step makes sense; whether the run may start is
// judged where it is started.

import { type Action, type Channel, type Environment, parseConfig } from '@grantgate/config-model'
import { matchesActionTarget, type ReleaseSummary } from '@grantgate/core'
import type { ConfigStore, ProjectRow, ReleaseStore } from '@grantgate/db'
import { postingChannels } from './chat-locale.ts'

export type PressedReads = Pick<ConfigStore, 'findProject' | 'getRevision'> &
    Pick<ReleaseStore, 'getReleaseSummary'>

export interface PressedSubject {
    orgId: string
    releaseId: string
    /** Undefined on a card posted by an older Grant, which therefore counts as out of date. */
    releaseRevision: number | undefined
    actionId: string
    environmentId: string | null
}

/** Why what the button showed is not what there is now. */
export type Outdated = 'release_changed' | 'action_unavailable' | 'config_invalid' | 'project_archived'

export interface Pressed {
    release: ReleaseSummary
    project: ProjectRow
    revisionId: string | null
    action: Action | null
    environment: Environment | null
    outdated: Outdated | null
    /** The channels that configuration sends cards to; empty where it cannot be read. */
    channels: Channel[]
}

/** Undefined when the organization has no such release. */
export async function readPressed(
    store: PressedReads,
    subject: PressedSubject
): Promise<Pressed | undefined> {
    const release = await store.getReleaseSummary({ orgId: subject.orgId }, subject.releaseId)
    const project = release && (await store.findProject(subject.orgId, release.projectId))

    if (!release || !project) return undefined

    const revisionId = project.publishedRevisionId
    const revision =
        revisionId === null
            ? undefined
            : await store.getRevision(revisionId, {
                  orgId: subject.orgId,
                  projectId: project.id,
                  exactId: true
              })
    const config = revision && parseConfig(revision.document).config
    const found = config?.actions.find((action) => action.id === subject.actionId)
    const where = config?.environments.find((environment) => environment.id === subject.environmentId)
    const offered =
        found !== undefined &&
        (subject.environmentId === null || where !== undefined) &&
        matchesActionTarget(found, release.releaseTypeId, release.status, subject.environmentId)

    return {
        release,
        project,
        revisionId,
        action: found ?? null,
        environment: where ?? null,
        channels: config ? postingChannels(config) : [],
        // First: a newer card or another action would not help while nothing can be run.
        outdated: project.archived
            ? 'project_archived'
            : release.revision !== subject.releaseRevision
              ? 'release_changed'
              : revision && !config
                ? 'config_invalid'
                : offered
                  ? null
                  : 'action_unavailable'
    }
}
