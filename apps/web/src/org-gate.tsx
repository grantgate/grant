// SPDX-License-Identifier: Apache-2.0
// What every organization page checks first, as the server decides it (09 D-09.7, 12 §12.3): someone is
// signed in, the dashboard works in an organization, and their role there allows the page.

import type { Permission } from '@grantgate/config-model'
import { useQuery } from '@tanstack/react-query'
import { Link, Navigate } from '@tanstack/react-router'
import type { ReactNode } from 'react'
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

    if (me.isPending) {
        return <Page title={title}>Loading…</Page>
    }

    if (me.isError) {
        return (
            <Page title={title}>
                <ErrorNote error={me.error} />
            </Page>
        )
    }

    if (!me.data) {
        return <Navigate to="/login" />
    }

    if (me.data.organizations.length === 0) {
        return (
            <Page title={title}>
                <p>You are not in an organization yet. Ask an admin of your organization to invite you.</p>
            </Page>
        )
    }

    if (!me.data.workingOrganizationId) {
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

    if (permission && !me.data.permissions.includes(permission)) {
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
            {children(me.data)}
        </Page>
    )
}
