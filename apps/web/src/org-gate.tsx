// SPDX-License-Identifier: Apache-2.0
// What every organization page checks first, as the server decides it (09 D-09.7, 12 §12.3): someone is
// signed in, the dashboard works in an organization, and their role there allows the page.

import type { Permission } from '@grantgate/config-model'
import { useQuery } from '@tanstack/react-query'
import { Link, Navigate } from '@tanstack/react-router'
import { type ReactNode, useRef } from 'react'
import { api, type Me } from './api.ts'
import { ErrorNote, Page } from './ui.tsx'

export function OrgGate({
    title,
    permission,
    denied,
    wide,
    children
}: {
    title: string
    /** Needed to see the page at all. */
    permission?: Permission
    /** Why the page is not for this person, and whom to ask. */
    denied?: ReactNode
    wide?: boolean
    children: (me: Me) => ReactNode
}) {
    const me = useQuery({ queryKey: ['me'], queryFn: api.me })
    // Who was signed in when the page opened. A later check that fails, or finds the session ended, must
    // not take the page (and edits not saved on it) away: it says so above the page instead.
    const known = useRef<Me | null>(null)

    if (me.data) {
        known.current = me.data
    }

    if (me.isPending) {
        return <Page title={title}>Loading…</Page>
    }

    const shown = me.data ?? known.current

    if (!shown) {
        return me.isError ? (
            <Page title={title}>
                <ErrorNote error={me.error} />
            </Page>
        ) : (
            <Navigate to="/login" />
        )
    }

    if (shown.organizations.length === 0) {
        return (
            <Page title={title}>
                <p>You are not in an organization yet. Ask an admin of your organization to invite you.</p>
            </Page>
        )
    }

    if (!shown.workingOrganizationId) {
        return (
            <Page title={title}>
                <p>
                    Choose the organization to work in on the{' '}
                    <Link to="/" className="underline">
                        home page
                    </Link>{' '}
                    first.
                </p>
            </Page>
        )
    }

    if (permission && !shown.permissions.includes(permission)) {
        return (
            <Page title={title}>
                {denied ?? (
                    <p>Your role in this organization does not allow this page (it needs {permission}).</p>
                )}
            </Page>
        )
    }

    return (
        <Page title={title} wide={wide}>
            {me.isError ? (
                <ErrorNote error={me.error} />
            ) : (
                me.data === null && (
                    <p role="alert" className="text-sm">
                        Your session ended. Nothing here can be saved until you{' '}
                        <a href="/login" target="_blank" rel="noopener" className="underline">
                            sign in again
                        </a>{' '}
                        in another tab; edits on this page stay as they are.
                    </p>
                )
            )}
            {children(shown)}
        </Page>
    )
}
