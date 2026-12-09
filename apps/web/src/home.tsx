// SPDX-License-Identifier: Apache-2.0
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate } from '@tanstack/react-router'
import { useState } from 'react'
import { api } from './api.ts'
import { Button, ErrorNote, Page } from './ui.tsx'

export function Home() {
    const queryClient = useQueryClient()
    const [signOutError, setSignOutError] = useState<unknown>(null)
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const me = useQuery({ queryKey: ['me'], queryFn: api.me, enabled: meta.data?.setupRequired === false })

    if (meta.isPending) {
        return <Page title="Grant">Connecting to the server…</Page>
    }

    if (meta.isError) {
        return (
            <Page title="Grant">
                <ErrorNote error={meta.error} />
            </Page>
        )
    }

    if (meta.data.setupRequired) {
        return (
            <Page title="Grant is not set up yet">
                <p>Open the setup link printed in the server log when Grant started.</p>
            </Page>
        )
    }

    if (me.isPending) {
        return <Page title="Grant">Loading…</Page>
    }

    if (me.isError) {
        return (
            <Page title="Grant">
                <ErrorNote error={me.error} />
            </Page>
        )
    }

    if (!me.data) {
        return <Navigate to="/login" />
    }

    const { user, organizations } = me.data

    return (
        <Page title="Grant">
            <p>Signed in as {user.email}.</p>
            {organizations.length === 0 ? (
                <p>You are not in an organization yet. Ask an admin of your organization to invite you.</p>
            ) : (
                <ul className="list-disc pl-6">
                    {organizations.map((organization) => (
                        <li key={organization.id}>{organization.name}</li>
                    ))}
                </ul>
            )}
            {organizations.length > 0 && (
                <p>
                    <Link to="/tokens" className="underline">
                        API tokens
                    </Link>{' '}
                    for your CI to announce releases.
                </p>
            )}
            <p className="text-sm">
                Server {meta.data.version} ({meta.data.edition}) · pre-alpha
            </p>
            <Button
                onClick={async () => {
                    setSignOutError(null)

                    try {
                        await api.signOut()
                        await queryClient.resetQueries({ queryKey: ['me'] })
                    } catch (caught) {
                        setSignOutError(caught)
                    }
                }}
            >
                Sign out
            </Button>
            <ErrorNote error={signOutError} />
        </Page>
    )
}
