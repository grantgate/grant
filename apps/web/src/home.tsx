// SPDX-License-Identifier: Apache-2.0
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate } from '@tanstack/react-router'
import { useState } from 'react'
import { api, apiFor, type Me, type Meta } from './api.ts'
import { legacyReleaseKey, notTheirs } from './pages/older-release-save.tsx'
import { Overview } from './pages/overview.tsx'
import { Button, ErrorNote, Page } from './ui.tsx'

/**
 * The settings of the older release route, for whom the server gives them: the owners of the one
 * organization it serves. Anyone else is shown nothing, and told nothing.
 */
function OlderReleaseRouteLink({ organization, viewer }: { organization: string; viewer: string }) {
    const settings = useQuery({
        queryKey: legacyReleaseKey(organization, viewer),
        queryFn: () => apiFor(organization, viewer).legacyRelease()
    })

    if (notTheirs(settings.error)) {
        return null
    }

    if (!settings.data) {
        return <ErrorNote error={settings.error} />
    }

    return (
        <p>
            <Link to="/older-release-route" className="underline">
                Older release route
            </Link>{' '}
            for pipelines that still send the older release bot’s payload.
        </p>
    )
}

function Opening({ title, overview }: { title: string; overview: boolean }) {
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const me = useQuery({ queryKey: ['me'], queryFn: api.me, enabled: meta.data?.setupRequired === false })

    if (meta.isPending) {
        return <Page title={title}>Connecting to the server…</Page>
    }

    if (meta.isError && !meta.data) {
        return (
            <Page title={title}>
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
        return <Page title={title}>Loading…</Page>
    }

    if (me.isError && !me.data) {
        return (
            <Page title={title}>
                <ErrorNote error={me.error} />
            </Page>
        )
    }

    if (!me.data) {
        return <Navigate to="/login" />
    }

    // The server decides where the dashboard works and what it may offer, as it does for every route.
    if (overview && me.data.workingOrganizationId) {
        return <Overview />
    }

    return (
        <Page title={title}>
            <AccountHome meta={meta.data} me={me.data} />
        </Page>
    )
}

/** The home page of someone not working in an organization, and the page to choose one or sign out from. */
export function Home() {
    return <Opening title="Grant" overview />
}

export function Organizations() {
    return <Opening title="Organizations" overview={false} />
}

function AccountHome({ meta, me }: { meta: Meta; me: Me }) {
    const queryClient = useQueryClient()
    const [actionError, setActionError] = useState<unknown>(null)
    const { user, organizations, workingOrganizationId: working, permissions } = me

    /** Forget every answer cached for the old user or organization, and ask again. */
    const act = async (step: () => Promise<unknown>) => {
        setActionError(null)

        try {
            await step()
            await queryClient.resetQueries()
        } catch (caught) {
            setActionError(caught)
        }
    }

    return (
        <>
            {working && (
                <p>
                    <Link to="/" className="underline">
                        Overview
                    </Link>
                </p>
            )}
            <p>Signed in as {user.email}.</p>
            {organizations.length === 0 ? (
                <p>You are not in an organization yet. Ask an admin of your organization to invite you.</p>
            ) : (
                <>
                    {organizations.length > 1 && !working && <p>Choose the organization to work in.</p>}
                    <ul className="space-y-2">
                        {organizations.map((organization) => (
                            <li key={organization.id} className="flex items-center justify-between gap-3">
                                <span>{organization.name}</span>
                                {organization.id === working ? (
                                    <span className="text-sm">working here</span>
                                ) : (
                                    <button
                                        type="button"
                                        className="rounded-md border px-3 py-1 text-sm"
                                        onClick={() => act(() => api.setActiveOrganization(organization.id))}
                                    >
                                        Work in {organization.name}
                                    </button>
                                )}
                            </li>
                        ))}
                    </ul>
                </>
            )}
            {working && (
                <p>
                    <Link to="/projects" className="underline">
                        Projects
                    </Link>{' '}
                    and their configuration.
                </p>
            )}
            {working && (
                <p>
                    <Link to="/connections" className="underline">
                        Connections
                    </Link>{' '}
                    to GitHub, Google Chat and the other services Grant works with.
                </p>
            )}
            {working && permissions.includes('org.manage') && (
                <>
                    <p>
                        <Link to="/members" className="underline">
                            Members
                        </Link>{' '}
                        of your organization, and invitations to join it.
                    </p>
                    <OlderReleaseRouteLink organization={working} viewer={user.id} />
                </>
            )}
            {working && permissions.includes('token.manage') && (
                <p>
                    <Link to="/tokens" className="underline">
                        API tokens
                    </Link>{' '}
                    for your CI pipelines.
                </p>
            )}
            {meta.auth?.passkey && (
                <p>
                    <Link to="/account/passkeys" className="underline">
                        Passkeys
                    </Link>{' '}
                    to sign in with, and to confirm changes that need it.
                </p>
            )}
            <p className="text-sm">
                Server {meta.version} ({meta.edition}) · pre-alpha
            </p>
            <Button onClick={() => act(() => api.signOut())}>Sign out</Button>
            <ErrorNote error={actionError} />
        </>
    )
}
