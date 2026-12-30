// SPDX-License-Identifier: Apache-2.0
// Where a link that names what to do about a run brings a person (05 D-05.10): one line that says which run
// and where it runs, focused, above the buttons the page already has. The focus is on the line and not on a
// button, so that no key pressed on arrival sends anything.

import { useNavigate } from '@tanstack/react-router'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { RunDetail } from '../api.ts'
import type { ProjectAccess } from '../project-access.ts'
import { runStatusWord } from '../status.tsx'
import { cancellable, STEP_UP } from './run-actions.tsx'
import type { RunIntent } from './run-intent.ts'

type Landing = {
    key:
        | 'runs.landedApprove'
        | 'runs.landedReject'
        | 'runs.landedCancel'
        | 'runs.landedCannotApprove'
        | 'runs.landedCannotReject'
        | 'runs.landedDecided'
        | 'runs.landedOver'
        | 'runs.landedCannotCancel'
        | 'runs.landedNotYoursToCancel'
        | 'runs.landedCancelUnknown'
    /** The reason the decision below gives, to be read with the line. */
    why?: 'why' | 'why-reject'
    /** A passkey added elsewhere is all that is missing: the address keeps the intent for the next read. */
    passkeyMissing?: boolean
}

/** What the line says, by the run as it was last read. Undefined while that is not known yet. */
function landingOf(
    intent: RunIntent,
    run: RunDetail,
    canCancel: boolean,
    roles: ProjectAccess | undefined
): Landing | undefined {
    if (intent === 'cancel') {
        if (!cancellable(run)) return { key: 'runs.landedCannotCancel' }
        if (canCancel) return { key: 'runs.landedCancel' }
        if (roles?.state === 'loading') return undefined

        return { key: roles?.state === 'failed' ? 'runs.landedCancelUnknown' : 'runs.landedNotYoursToCancel' }
    }

    const mine = run.status === 'awaiting_approval' ? run.approval?.mine : undefined
    if (!mine) return { key: 'runs.landedOver' }
    if (mine.blocked?.code === 'approval.duplicate') return { key: 'runs.landedDecided' }

    const approving = intent === 'approve'
    const blocked = approving ? mine.blocked : mine.rejectBlocked

    if ((approving ? mine.canApprove : mine.canReject) || blocked?.code === STEP_UP) {
        return { key: approving ? 'runs.landedApprove' : 'runs.landedReject' }
    }

    return {
        key: approving ? 'runs.landedCannotApprove' : 'runs.landedCannotReject',
        why: blocked?.code === mine.blocked?.code ? 'why' : 'why-reject',
        passkeyMissing: blocked?.code === 'auth.passkey_required'
    }
}

type ArrivalProps = {
    intent: RunIntent
    project: string
    run: RunDetail
    canCancel: boolean
    roles: ProjectAccess | undefined
}

export function Arrival({ intent, project, run, canCancel, roles }: ArrivalProps) {
    const { t } = useTranslation('operate')
    const navigate = useNavigate()
    const line = useRef<HTMLParagraphElement>(null)
    const landing = landingOf(intent, run, canCancel, roles)
    const landed = landing !== undefined
    const taken = landed && !landing.passkeyMissing

    useEffect(() => {
        if (landed) line.current?.focus()
    }, [landed])

    // Used: a reload or a step back must not bring the person here again.
    const number = String(run.number)
    useEffect(() => {
        if (!taken) return
        void navigate({
            to: '/projects/$project/runs/$number',
            params: { project, number },
            // The word of the link and nothing else of the address.
            search: (before) => ({ ...before, intent: undefined }),
            replace: true,
            resetScroll: false
        })
    }, [taken, navigate, project, number])

    if (!landing) return null

    const { environment, action } = run
    const named = environment
        ? t('runs.landedRun', { number, action: action.label, place: environment.name })
        : t('runs.landedRunNoPlace', { number, action: action.label })

    return (
        <p ref={line} className="landed" tabIndex={-1} aria-describedby={landing.why}>
            {t(landing.key, { run: named, status: runStatusWord(run.status) })}
        </p>
    )
}
