// SPDX-License-Identifier: Apache-2.0
// How a card job asks the conditions of a configuration, which holds the server while it lasts. The answers
// about a release are the same for every channel, so a job has them once: asked for each, twenty channels
// would take twenty budgets, one after another.

import type { ProjectConfig } from '@grantgate/config-model'
import {
    type CardProject,
    type DeploymentRun,
    deploymentStamp,
    newWorkBudget,
    type ReleasePlaces,
    type ReleaseRecord,
    releaseButtons,
    releasePlaces
} from '@grantgate/core'

interface Judged {
    release: ReleaseRecord
    config: ProjectConfig
    project: CardProject
    now: Date
    /** The published revision's number, carried in the buttons (08 §9.1). */
    revision: number
    /** What routing left of the budget of a card's conditions. */
    left: number | undefined
    /** The release's runs that count (`listDeploymentRuns`). */
    deploymentRuns: readonly DeploymentRun[]
}

/** What one asking found, for every card that shows it. */
interface Answers {
    places: ReleasePlaces
    /** Made where a channel first takes buttons. */
    buttons: () => ReturnType<typeof releaseButtons>
    /** Whether there was no room for some of what was asked. */
    spent: () => boolean
}

function judge({ release, config, project, now, revision, left, deploymentRuns }: Judged): Answers {
    const work = newWorkBudget(left)
    const places = releasePlaces({ release, config, project, now, work, deploymentRuns })
    let buttons: ReturnType<typeof releaseButtons> | undefined

    return {
        places,
        buttons: () =>
            (buttons ??= releaseButtons({
                release,
                config,
                project,
                now,
                revision,
                places,
                deploymentRuns
            })),
        spent: () => work.left < 0
    }
}

export type CardJudgement = (judged: Judged) => Answers

/** One to a card job. The first to ask sets the moment and the budget that the others get the answers of. */
export function cardJudgement(): CardJudgement {
    let held: { of: string; answers: Answers } | undefined

    return (judged) => {
        // Asked again only where the release, the configuration or what its runs say of it is no longer what
        // it was.
        const of = `${judged.release.rowVersion} ${judged.revision} ${deploymentStamp(judged.deploymentRuns)}`

        if (held?.of !== of) held = { of, answers: judge(judged) }

        return held.answers
    }
}
