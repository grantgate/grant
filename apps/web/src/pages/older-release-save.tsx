// SPDX-License-Identifier: Apache-2.0
// How the two forms of the older release route's page save, and say what came of it.

import type { Joined, Words } from '@grantgate/words'
import { useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../api.ts'
import { type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { Finding } from '../said.tsx'
import { type Confirmation, ErrorNote } from '../ui.tsx'

/** By who asks too: what one person was answered is not shown to the next to sign in. */
export const legacyReleaseKey = (organization: string, viewer: string) => [
    'older-release-route',
    organization,
    viewer
]

/** The server does not give this person the settings, whatever it answered before. */
export const notTheirs = (error: unknown) =>
    error instanceof ApiError && (error.status === 403 || error.status === 404)

/** One save at a time: whether it is running, went through, or what it failed on. */
export function useSave(organization: PinnedOrganization) {
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
    const [state, setState] = useState<{ busy?: boolean; saved?: boolean; error?: unknown }>({})
    const last = useRef<() => Promise<unknown>>(undefined)
    const [confirming, setConfirming] = useState(false)
    // Whoever it was read for.
    const reload = () => queryClient.invalidateQueries({ queryKey: ['older-release-route', organization.id] })

    const save = async (send: () => Promise<unknown>) => {
        last.current = send
        setState({ busy: true })

        try {
            await send()
            setState({ saved: true })
            await reload()
        } catch (error) {
            askAgain(error)
            setState({ error })

            // Someone else's save got in first: read it, so that the page can say so.
            if (error instanceof ApiError && error.code === 'legacy_shim.changed') await reload()
        }
    }

    /** For a confirmation: takes the refused save, and holds its form still until it ends. */
    const begin = () => {
        const refused = last.current
        setConfirming(true)

        return (confirmed: boolean) => {
            setConfirming(false)
            if (confirmed && refused) void save(refused)
        }
    }

    return {
        ...state,
        save,
        begin,
        confirming,
        fail: (error: unknown) => setState({ error }),
        edited: () => setState({})
    }
}

/** What a refused save says, with each thing to fix; `at` names the control one is about. */
export function Refused({
    error,
    confirm,
    at
}: {
    error: unknown
    confirm?: Confirmation
    at?: (pointer: string) => { id: string; name: string } | undefined
}) {
    const errors =
        error instanceof ApiError && Array.isArray(error.body.errors)
            ? (error.body.errors as Array<{ pointer?: string; message?: string; words?: Words | Joined }>)
            : []

    return (
        <ErrorNote error={error} confirm={confirm}>
            {errors.length > 0 && (
                <ul className="list-disc pl-6">
                    {errors.map(({ pointer = '', message = '', words }) => {
                        const control = at?.(pointer)
                        const said = <Finding issue={{ message, words }} />

                        return (
                            <li key={`${pointer} ${message}`}>
                                {control ? (
                                    <button
                                        type="button"
                                        className="text-start underline"
                                        onClick={() => document.getElementById(control.id)?.focus()}
                                    >
                                        {control.name}: {said}
                                    </button>
                                ) : (
                                    said
                                )}
                            </li>
                        )
                    })}
                </ul>
            )}
        </ErrorNote>
    )
}

export const Saved = ({ saved }: { saved?: boolean }) => {
    const { t } = useTranslation('settings')

    return saved ? <p role="status">{t('olderRelease.saved')}</p> : null
}
