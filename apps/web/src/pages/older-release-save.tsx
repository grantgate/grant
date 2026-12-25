// SPDX-License-Identifier: Apache-2.0
// How the two forms of the older release route's page save, and say what came of it.

import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { ApiError } from '../api.ts'
import { type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'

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
    // Whoever it was read for.
    const reload = () => queryClient.invalidateQueries({ queryKey: ['older-release-route', organization.id] })

    const save = async (send: () => Promise<unknown>) => {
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

    return { ...state, save, fail: (error: unknown) => setState({ error }), edited: () => setState({}) }
}

/** What a refused save says, with each thing to fix; `at` names the control one is about. */
export function Refused({
    error,
    at
}: {
    error: unknown
    at?: (pointer: string) => { id: string; name: string } | undefined
}) {
    const errors =
        error instanceof ApiError && Array.isArray(error.body.errors)
            ? (error.body.errors as Array<{ pointer?: string; message?: string }>)
            : []

    return (
        <ErrorNote error={error}>
            {errors.length > 0 && (
                <ul className="mt-2 list-disc pl-6">
                    {errors.map(({ pointer = '', message }) => {
                        const control = at?.(pointer)

                        return (
                            <li key={`${pointer} ${message}`}>
                                {control ? (
                                    <button
                                        type="button"
                                        className="text-left underline"
                                        onClick={() => document.getElementById(control.id)?.focus()}
                                    >
                                        {control.name}: {message}
                                    </button>
                                ) : (
                                    message
                                )}
                            </li>
                        )
                    })}
                </ul>
            )}
        </ErrorNote>
    )
}

export const Saved = ({ saved }: { saved?: boolean }) =>
    saved ? (
        <p role="status" className="text-sm">
            Saved.
        </p>
    ) : null
