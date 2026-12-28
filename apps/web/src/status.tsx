// SPDX-License-Identifier: Apache-2.0
// The words of a run's or release's state, in the page's language. The glyph and colour stay in packages/ui.

import type { ReleaseStatus, RunStatus } from '@grantgate/config-model'
import { StatusStamp as UiStatusStamp } from '@grantgate/ui'
import { useTranslation } from 'react-i18next'
import { i18n } from './i18n.ts'

type RunKey =
    | 'status.run.created'
    | 'status.run.awaiting_approval'
    | 'status.run.blocked'
    | 'status.run.rejected'
    | 'status.run.expired'
    | 'status.run.queued'
    | 'status.run.cancelled'
    | 'status.run.dispatch_failed'
    | 'status.run.running'
    | 'status.run.succeeded'
    | 'status.run.failed'
    | 'status.run.timed_out'

type ReleaseKey =
    | 'status.release.building'
    | 'status.release.ready'
    | 'status.release.failed'
    | 'status.release.superseded'
    | 'status.release.withdrawn'

const RUN: Record<RunStatus, RunKey> = {
    created: 'status.run.created',
    awaiting_approval: 'status.run.awaiting_approval',
    blocked: 'status.run.blocked',
    rejected: 'status.run.rejected',
    expired: 'status.run.expired',
    queued: 'status.run.queued',
    cancelled: 'status.run.cancelled',
    dispatch_failed: 'status.run.dispatch_failed',
    running: 'status.run.running',
    succeeded: 'status.run.succeeded',
    failed: 'status.run.failed',
    timed_out: 'status.run.timed_out'
}

const RELEASE: Record<ReleaseStatus, ReleaseKey> = {
    building: 'status.release.building',
    ready: 'status.release.ready',
    failed: 'status.release.failed',
    superseded: 'status.release.superseded',
    withdrawn: 'status.release.withdrawn'
}

/** A run's state word, for a filter or a sentence that is not a stamp. */
export function runStatusWord(status: RunStatus) {
    return RUN[status] ? i18n.t(RUN[status]) : String(status)
}

/** A release's state word, for a filter or a hint that is not a stamp. */
export function releaseStatusWord(status: ReleaseStatus) {
    return RELEASE[status] ? i18n.t(RELEASE[status]) : String(status)
}

export function StatusStamp({
    bare,
    ...state
}: { bare?: boolean } & ({ run: RunStatus } | { release: ReleaseStatus })) {
    const { t } = useTranslation()

    if ('run' in state) {
        return (
            <UiStatusStamp
                run={state.run}
                bare={bare}
                word={RUN[state.run] ? t(RUN[state.run]) : String(state.run)}
            />
        )
    }

    return (
        <UiStatusStamp
            release={state.release}
            bare={bare}
            word={RELEASE[state.release] ? t(RELEASE[state.release]) : String(state.release)}
        />
    )
}
