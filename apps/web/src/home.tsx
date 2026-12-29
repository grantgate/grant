// SPDX-License-Identifier: Apache-2.0
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api, apiFor, type Me, type Meta } from './api.ts'
import { LeaveOrganizationDialog, useLeaveOrganization } from './leave-organization.tsx'
import { useAskAgainWhenRefused } from './org-gate.tsx'
import { legacyReleaseKey, notTheirs } from './pages/older-release-save.tsx'
import { Overview } from './pages/overview.tsx'
import { Button, ErrorNote, Page } from './ui.tsx'

/**
 * The settings of the older release route, for whom the server gives them: the owners of the one
 * organization it serves. Anyone else is shown nothing, and told nothing.
 */
function OlderReleaseRouteLink({ organization, viewer }: { organization: string; viewer: string }) {
    const { t } = useTranslation('settings')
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
                {t('organizations.olderReleaseLink')}
            </Link>{' '}
            {t('organizations.olderReleaseRest')}
        </p>
    )
}

function Opening({ title, overview }: { title: string; overview: boolean }) {
    const { t } = useTranslation('settings')
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const me = useQuery({ queryKey: ['me'], queryFn: api.me, enabled: meta.data?.setupRequired === false })

    if (meta.isPending) {
        return <Page title={title}>{t('organizations.connecting')}</Page>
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
            <Page title={t('organizations.setupNotReadyTitle')}>
                <p>{t('organizations.setupNotReady')}</p>
            </Page>
        )
    }

    if (me.isPending) {
        return <Page title={title}>{t('organizations.loading')}</Page>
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
    const { t } = useTranslation('settings')

    return <Opening title={t('organizations.homeTitle')} overview />
}

export function Organizations() {
    const { t } = useTranslation('settings')

    return <Opening title={t('organizations.title')} overview={false} />
}

function AccountHome({ meta, me }: { meta: Meta; me: Me }) {
    const { t } = useTranslation('settings')
    const queryClient = useQueryClient()
    const [actionError, setActionError] = useState<unknown>(null)
    const { user, organizations, workingOrganizationId: working, permissions } = me
    const askAgain = useAskAgainWhenRefused()
    // What is pressed here is for the person shown here.
    const client = apiFor(undefined, user.id)

    /** Forget every answer cached for the old user or organization, and ask again. */
    const act = async (step: () => Promise<unknown>) => {
        setActionError(null)

        try {
            await step()
            await queryClient.resetQueries()
        } catch (caught) {
            askAgain(caught)
            setActionError(caught)
        }
    }

    return (
        <>
            {working && (
                <p>
                    <Link to="/" className="underline">
                        {t('organizations.overview')}
                    </Link>
                </p>
            )}
            <p>{t('organizations.signedInAs', { email: user.email })}</p>
            {organizations.length === 0 ? (
                <p>{t('organizations.notInOrganization')}</p>
            ) : (
                <>
                    {organizations.length > 1 && !working && <p>{t('organizations.choose')}</p>}
                    <ul className="space-y-2">
                        {organizations.map((organization) => (
                            <OrganizationChoice
                                key={organization.id}
                                organization={organization}
                                working={organization.id === working}
                                viewer={user.id}
                                onWork={() => void act(() => client.setActiveOrganization(organization.id))}
                            />
                        ))}
                    </ul>
                </>
            )}
            {working && (
                <p>
                    <Link to="/projects" className="underline">
                        {t('organizations.projectsLink')}
                    </Link>{' '}
                    {t('organizations.projectsRest')}
                </p>
            )}
            {working && (
                <p>
                    <Link to="/connections" className="underline">
                        {t('organizations.connectionsLink')}
                    </Link>{' '}
                    {t('organizations.connectionsRest')}
                </p>
            )}
            {working && permissions.includes('org.manage') && (
                <>
                    <p>
                        <Link to="/members" className="underline">
                            {t('organizations.membersLink')}
                        </Link>{' '}
                        {t('organizations.membersRest')}
                    </p>
                    <OlderReleaseRouteLink organization={working} viewer={user.id} />
                </>
            )}
            {working && permissions.includes('token.manage') && (
                <p>
                    <Link to="/tokens" className="underline">
                        {t('organizations.tokensLink')}
                    </Link>{' '}
                    {t('organizations.tokensRest')}
                </p>
            )}
            {meta.auth?.passkey && (
                <p>
                    <Link to="/account/passkeys" className="underline">
                        {t('organizations.passkeysLink')}
                    </Link>{' '}
                    {t('organizations.passkeysRest')}
                </p>
            )}
            <p className="text-sm">
                {t('organizations.server', { version: meta.version, edition: meta.edition })}
            </p>
            <Button onClick={() => act(() => client.signOut())}>{t('organizations.signOut')}</Button>
            <ErrorNote error={actionError} />
        </>
    )
}

/** One organization on the Organizations page, with working-in and leaving beside it. */
function OrganizationChoice({
    organization,
    working,
    viewer,
    onWork
}: {
    organization: Me['organizations'][number]
    working: boolean
    viewer: string
    onWork: () => void
}) {
    const { t } = useTranslation('settings')
    const { t: tOperate } = useTranslation('operate')
    const leave = useLeaveOrganization({ organization, viewer })

    return (
        <li className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <span>{organization.name}</span>
                <span className="flex flex-wrap items-center gap-2">
                    {working ? (
                        <span className="text-sm">{t('organizations.workingHere')}</span>
                    ) : (
                        <button
                            type="button"
                            className="rounded-md border px-3 py-1 text-sm"
                            disabled={leave.busy}
                            onClick={onWork}
                        >
                            {t('organizations.workIn', { organization: organization.name })}
                        </button>
                    )}
                    <button
                        type="button"
                        className="rounded-md border px-3 py-1 text-sm"
                        disabled={leave.busy}
                        aria-label={tOperate('people.manage.leaveFor', {
                            organization: organization.name
                        })}
                        onClick={leave.open}
                    >
                        {tOperate('people.manage.leaveAction')}
                    </button>
                </span>
            </div>
            <LeaveOrganizationDialog leave={leave} organization={organization} onClose={leave.close} />
        </li>
    )
}
