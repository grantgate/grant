// SPDX-License-Identifier: Apache-2.0
// Leaving an organization from wherever the person is: the Members page and the Organizations page share
// the same dialog, words and answer handling. After the server lets them go, every cached answer is reset
// for the user and organization they left, as when the dashboard changes organization.

import { Button } from '@grantgate/ui'
import { useQueryClient } from '@tanstack/react-query'
import { Fragment, useEffect, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { ApiError, apiFor } from './api.ts'
import { Dialog } from './dialog.tsx'
import { useAskAgainWhenRefused } from './org-gate.tsx'
import { ErrorNote, useShown } from './ui.tsx'

export interface LeaveOrganizationOptions {
    organization: { id: string; name: string }
    viewer: string
    /** False when the page stops for this person; an open dialog closes. */
    enabled?: boolean
    /** After the server let them go, before the cached answers are reset. */
    onLeft?: () => void | Promise<void>
}

/** Leaves one organization: the server call, its refusal, and the dialog's open state. */
export function useLeaveOrganization({
    organization,
    viewer,
    enabled = true,
    onLeft
}: LeaveOrganizationOptions) {
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
    const shown = useShown()
    const [asking, setAsking] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    // Who was asked. Someone else may be signed in by the time it is confirmed, and the page say so.
    const [askedFor, setAskedFor] = useState(viewer)

    useEffect(() => {
        if (enabled) return
        setAsking(false)
        setError(null)
    }, [enabled])

    const open = () => {
        if (busy) return
        setError(null)
        setAskedFor(viewer)
        setAsking(true)
    }

    const close = () => {
        setAsking(false)
        setError(null)
    }

    async function leave() {
        if (busy) return
        setBusy(true)
        setError(null)

        try {
            await apiFor(organization.id, askedFor).leaveOrganization(organization.id)
            if (shown.current) {
                setAsking(false)
                // Go first, then reset: resetting ['me'] puts the page back to loading and takes this
                // page away, so a reset before the way out would skip it.
                await onLeft?.()
            }
            // The cache is shared, so the answer still belongs to it after the page was left.
            await queryClient.resetQueries()
        } catch (caught) {
            askAgain(caught)
            if (!shown.current) return
            setError(caught)
        } finally {
            if (shown.current) setBusy(false)
        }
    }

    return { asking, busy, error, open, close, leave }
}

export type LeaveOrganizationState = ReturnType<typeof useLeaveOrganization>

/** The dialog for leaving, or the late refusal note where it can still be seen. */
export function LeaveOrganizationDialog({
    leave,
    organization,
    onClose
}: {
    leave: LeaveOrganizationState
    organization: { name: string }
    onClose: () => void
}) {
    const { t } = useTranslation('operate')

    return (
        <>
            {leave.asking ? (
                <Dialog
                    title={
                        <Trans
                            i18nKey="people.manage.leaveTitle"
                            ns="operate"
                            values={{
                                organization: <Fragment key="organization">{organization.name}</Fragment>
                            }}
                        />
                    }
                    onClose={onClose}
                    onCancel={(event) => {
                        if (leave.busy) event.preventDefault()
                    }}
                    actions={
                        <>
                            <Button disabled={leave.busy} onClick={onClose}>
                                {t('people.cancel')}
                            </Button>
                            <Button
                                variant="danger-main"
                                disabled={leave.busy}
                                onClick={() => void leave.leave()}
                            >
                                {t('people.manage.leaveConfirm')}
                            </Button>
                        </>
                    }
                >
                    <p>
                        <Trans
                            i18nKey="people.manage.leaveAtOnce"
                            ns="operate"
                            values={{
                                organization: <Fragment key="organization">{organization.name}</Fragment>
                            }}
                        />
                    </p>
                    <p className="soft">
                        <Trans
                            i18nKey="people.manage.leaveProjectRoles"
                            ns="operate"
                            values={{
                                organization: <Fragment key="organization">{organization.name}</Fragment>
                            }}
                        />
                    </p>
                    {leave.error ? (
                        <ErrorNote error={leave.error}>
                            {leave.error instanceof ApiError &&
                                leave.error.code ===
                                    'YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER' && (
                                    <p className="help">{t('people.manage.lastOwner')}</p>
                                )}
                        </ErrorNote>
                    ) : null}
                </Dialog>
            ) : null}
        </>
    )
}
