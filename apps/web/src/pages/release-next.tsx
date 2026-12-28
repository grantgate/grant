// SPDX-License-Identifier: Apache-2.0
// What happens after Run is pressed, step by step: only what the offer and the published configuration say.
// No names, times or places a request goes to.

import type { Step } from '@grantgate/ui'
import type { ActionOffer, PublishedConfig } from '../api.ts'
import { i18n } from '../i18n.ts'

type Published = Pick<PublishedConfig, 'revisionId' | 'document'>

const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}

/** A setting as written, where nothing fills it in when the run is sent. */
const literal = (value: unknown) =>
    typeof value === 'string' && value !== '' && !value.includes('{{') ? value : undefined

/** What runs, from the action as the offer's own revision has it. */
function theRun(actionId: string, published: Published | null | undefined, revision: string): Step {
    const t = i18n.getFixedT(null, 'operate')
    const actions = published?.revisionId === revision ? published.document.actions : undefined
    const action = Array.isArray(actions) ? actions.map(record).find(({ id }) => id === actionId) : undefined
    const { kind, config } = record(action?.executor)
    const step = (name: string, detail?: string): Step => ({ key: 'run', name, detail })

    if (kind === 'http.request') return step(t('releases.sendsHttp'))
    if (kind === 'manual.checklist') return step(t('releases.checklist'))
    if (kind !== 'github.workflow_dispatch') return step(t('releases.theActionRuns'))

    const { repo, workflow, ref } = record(config)
    const on = ref === undefined ? t('releases.defaultBranch') : literal(ref)
    const inRepo = literal(repo)

    return step(
        t('releases.githubRuns', { workflow: literal(workflow) ?? t('releases.itsWorkflow') }),
        on && inRepo
            ? t('releases.onIn', { on, repo: inRepo })
            : on
              ? t('releases.onOnly', { on })
              : inRepo
                ? t('releases.inOnly', { repo: inRepo })
                : undefined
    )
}

export function nextSteps(
    offer: ActionOffer,
    published: Published | null | undefined,
    revision: string
): Step[] {
    const t = i18n.getFixedT(null, 'operate')
    const steps: Step[] = []
    const { approvalsRequired } = offer

    if (offer.stepUp) {
        steps.push({
            key: 'passkey',
            name: t('releases.passkeyStep'),
            detail: t('releases.passkeyDetail')
        })
    }
    if (approvalsRequired > 0) {
        steps.push({
            key: 'approvals',
            name:
                approvalsRequired === 1
                    ? t('releases.oneApproval')
                    : t('releases.manyApprovals', { count: approvalsRequired })
        })
    }
    steps.push(theRun(offer.id, published, revision), {
        key: 'shown',
        name: t('releases.shownStep')
    })

    return steps
}
