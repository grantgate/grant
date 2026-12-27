// SPDX-License-Identifier: Apache-2.0
// What happens after Run is pressed, step by step: only what the offer and the published configuration say.
// No names, times or places a request goes to.

import type { Step } from '@grantgate/ui'
import type { ActionOffer, PublishedConfig } from '../api.ts'

type Published = Pick<PublishedConfig, 'revisionId' | 'document'>

const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}

/** A setting as written, where nothing fills it in when the run is sent. */
const literal = (value: unknown) =>
    typeof value === 'string' && value !== '' && !value.includes('{{') ? value : undefined

/** What runs, from the action as the offer's own revision has it. */
function theRun(actionId: string, published: Published | null | undefined, revision: string): Step {
    const actions = published?.revisionId === revision ? published.document.actions : undefined
    const action = Array.isArray(actions) ? actions.map(record).find(({ id }) => id === actionId) : undefined
    const { kind, config } = record(action?.executor)
    const step = (name: string, detail?: string): Step => ({ key: 'run', name, detail })

    if (kind === 'http.request') return step('Grant sends its HTTP request')
    if (kind === 'manual.checklist') return step('Someone works through its checklist')
    if (kind !== 'github.workflow_dispatch') return step('The action runs')

    const { repo, workflow, ref } = record(config)
    const on = ref === undefined ? 'the default branch' : literal(ref)
    const where = [on && `On ${on}`, literal(repo) && `in ${literal(repo)}`].filter(Boolean).join(', ')

    // Whichever part is left to show begins the line.
    const shown = where && `${where.charAt(0).toUpperCase()}${where.slice(1)}`

    return step(`GitHub runs ${literal(workflow) ?? 'its workflow'}`, shown || undefined)
}

export function nextSteps(
    offer: ActionOffer,
    published: Published | null | undefined,
    revision: string
): Step[] {
    const steps: Step[] = []
    const { approvalsRequired } = offer

    if (offer.stepUp) {
        steps.push({
            key: 'passkey',
            name: 'You confirm with your passkey',
            detail: 'Asked if your last confirmation is more than 5 minutes old'
        })
    }
    if (approvalsRequired > 0) {
        steps.push({
            key: 'approvals',
            name:
                approvalsRequired === 1 ? 'One approval is given' : `${approvalsRequired} approvals are given`
        })
    }
    steps.push(theRun(offer.id, published, revision), {
        key: 'shown',
        name: 'Its progress shows under Its runs'
    })

    return steps
}
