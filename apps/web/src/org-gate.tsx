// SPDX-License-Identifier: Apache-2.0
// What every organization page checks first, as the server decides it (09 D-09.7, 12 §12.3): someone is
// signed in, the dashboard works in an organization, and their role there allows the page. The page then
// works in that organization for as long as it is open (09 D-09.27): every tab shares the session, and a
// switch made in another one must not move this page to another organization's projects.

import type { Permission } from '@grantgate/config-model'
import { Button } from '@grantgate/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate, useRouterState, useSearch } from '@tanstack/react-router'
import { type ReactNode, useContext, useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { ApiError, api, apiFor, type Me } from './api.ts'
import { TellFrame } from './frame-organization.ts'
import type { HelpTopic } from './help-topics.ts'
import { NotFound } from './not-found.tsx'
import { returnFrom } from './pages/login.tsx'
import { PROJECT_ACCESS } from './project-access.ts'
import { ErrorNote, Page } from './ui.tsx'

/**
 * For a page to call with what the server refused. A refusal that says the session changed (ended, works
 * in another organization, or its role there no longer allows this) makes the gate ask again who is signed
 * in, which then says so above the page or stops it. Any other refusal is left to the page.
 */
export function useAskAgainWhenRefused() {
    const queryClient = useQueryClient()

    return (caught: unknown) => {
        if (
            caught instanceof ApiError &&
            (caught.status === 401 ||
                caught.code === 'auth.organization_changed' ||
                caught.code === 'auth.session_changed' ||
                caught.code === 'auth.forbidden')
        ) {
            void queryClient.invalidateQueries({ queryKey: ['me'] })
        }
        // It may be the role in a project that changed, which is not in that answer.
        if (caught instanceof ApiError && caught.code === 'auth.forbidden') {
            void queryClient.invalidateQueries({ queryKey: [PROJECT_ACCESS] })
        }
    }
}

/** The same for what a read was refused with, once for each refusal. */
export function useAskAgainOnError(error: Error | null) {
    const askAgain = useAskAgainWhenRefused()
    const ask = useRef(askAgain)
    ask.current = askAgain

    useEffect(() => {
        if (error) ask.current(error)
    }, [error])
}

/**
 * Why a page of an organization stops asking: the session works in another organization now, or in none,
 * it ended, or someone else is signed in than the page opened for. The palette asks the same question. A page does
 * not say `ended`: what is written on it stays, and it says itself that the session ended.
 */
export function organizationStopped(
    me: Me | null,
    organization: { id: string; viewer?: string } | undefined,
    ended = false
): boolean {
    if (ended || !me || !organization) return true
    if (organization.viewer !== undefined && organization.viewer !== me.user.id) return true

    return me.workingOrganizationId !== organization.id
}

/**
 * The organization a link of Grant's says its page is in (`?org=`), where the address has one. It stays in
 * the address: a page found by its slug or number would otherwise open another organization's on a reload,
 * once another one is worked in.
 */
export function namedOrganization(search: object) {
    const { org } = search as { org?: unknown }

    return typeof org === 'string' && org !== '' ? org : undefined
}

type OtherProps = {
    organization: { id: string; name: string }
    /** The name of the one worked in; undefined where none is chosen. */
    now: string | undefined
    viewer: string
}

/** A link to a page of another organization of this person's. Switching is offered, and never done unasked. */
function OtherOrganization({ organization, now, viewer }: OtherProps) {
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
    const change = useMutation({
        mutationFn: () => apiFor(undefined, viewer).setActiveOrganization(organization.id),
        onSuccess: () => queryClient.resetQueries(),
        onError: askAgain
    })
    const { name } = organization

    return (
        <>
            <p>
                {now === undefined
                    ? t('gate.linkNotChosen', { organization: name })
                    : t('gate.linkElsewhere', { organization: name, now })}
            </p>
            <p>
                <Button variant="main" disabled={change.isPending} onClick={() => change.mutate()}>
                    {t('gate.switchTo', { organization: name })}
                </Button>
            </p>
            <ErrorNote error={change.error} />
        </>
    )
}

/** The organization a page opened in, which it keeps working in. */
export interface PinnedOrganization {
    id: string
    name: string
    /** Who the page is for, to send what they press as theirs. */
    viewer: string
    /** The API for it: the server refuses these requests once the session works in another. */
    client: ReturnType<typeof apiFor>
    /**
     * The session works in another organization now, or in none, or the person left this one, or someone
     * else signed in.
     */
    stopped: boolean
    sessionEnded?: boolean
    /** Someone else is signed in than when the page opened: what was typed here is not theirs. */
    someoneElse?: boolean
}

export function OrgGate({
    title,
    permission,
    denied,
    wide,
    ownHeading,
    help,
    children
}: {
    title: string
    /** The text on the page as a whole, offered once the page is shown. */
    help?: HelpTopic
    /** Needed to see the page at all. */
    permission?: Permission
    /** Why the page is not for this person, and whom to ask. */
    denied?: ReactNode
    wide?: boolean
    /** The page's content writes its own heading, once it is shown. */
    ownHeading?: boolean
    /**
     * The page, given who is signed in as of the organization it opened in (their role there, not in one
     * chosen since) and that organization. A stopped page keeps what was written on it in view.
     */
    children: (me: Me, organization: PinnedOrganization) => ReactNode
}) {
    const { t } = useTranslation()
    const me = useQuery({ queryKey: ['me'], queryFn: api.me })
    // The address the page opened at, read once: by the time of a redirect the address is changing.
    const address = useRouterState({
        select: ({ location }) => returnFrom(location.pathname, location.search as object)
    })
    const [returnsTo] = useState(() => address)
    // Who was signed in when the page opened. A later check that fails, or finds the session ended, must
    // not take the page (and edits not saved on it) away: it says so above the page instead.
    const known = useRef<Me | null>(null)
    // The organization the page opened in, and who was signed in as of the last time the session worked in it.
    const pinned = useRef<{ organization: Omit<PinnedOrganization, 'stopped'>; me: Me } | null>(null)

    const tellFrame = useContext(TellFrame)
    // The search the page itself reads: the address's own moves a moment before it, on a step in the history.
    const named = namedOrganization(useSearch({ strict: false }))

    // The one it pinned, which the object stands for: told again, the frame does not render again.
    useEffect(() => tellFrame(pinned.current?.organization))
    useEffect(() => () => tellFrame(undefined), [tellFrame])

    if (me.data) {
        known.current = me.data
    }

    if (me.isPending) {
        return (
            <Page title={title}>
                {me.isPaused ? <p role="status">{t('loading.offline')}</p> : t('loading.generic')}
            </Page>
        )
    }

    const shown = me.data ?? known.current

    if (!shown) {
        return me.isError ? (
            <Page title={title}>
                <ErrorNote error={me.error} />
            </Page>
        ) : (
            <Navigate to="/login" search={returnsTo === '/' ? {} : { next: returnsTo }} />
        )
    }

    // A step in the history can bring this gate, still mounted, to the address of another organization's
    // page: it starts over there. Only the address says so, and what is written on a page stays otherwise.
    if (pinned.current && named !== undefined && named !== pinned.current.organization.id) {
        pinned.current = null
    }

    // A link names the organization its page is in. Until the person works there, nothing of the page is
    // asked for or shown: the same slug and number may be another project's and run's here.
    if (!pinned.current && named !== undefined && named !== shown.workingOrganizationId) {
        const theirs = shown.organizations.find((each) => each.id === named)

        if (!theirs) return <NotFound />

        return (
            <Page title={title}>
                <OtherOrganization
                    organization={theirs}
                    now={shown.organizations.find((each) => each.id === shown.workingOrganizationId)?.name}
                    viewer={shown.user.id}
                />
            </Page>
        )
    }

    // Once the page opened, it stays: what changed since is said above it, and the page decides what it can
    // still do (the configuration page stops, keeping what was written).
    if (!pinned.current) {
        if (shown.organizations.length === 0) {
            return (
                <Page title={title}>
                    <p>{t('gate.noOrganization')}</p>
                </Page>
            )
        }

        if (!shown.workingOrganizationId) {
            return (
                <Page title={title}>
                    <p>
                        <Trans
                            i18nKey="gate.chooseOrganization"
                            values={{
                                link: (
                                    <Link to="/" className="underline">
                                        {t('homePage')}
                                    </Link>
                                )
                            }}
                        />
                    </p>
                </Page>
            )
        }

        if (permission && !shown.permissions.includes(permission)) {
            return <Page title={title}>{denied ?? <p>{t('gate.roleNeeds', { permission })}</p>}</Page>
        }

        const id = shown.workingOrganizationId

        pinned.current = {
            organization: {
                id,
                name: shown.organizations.find((each) => each.id === id)?.name ?? t('gate.itsOrganization'),
                // Naming the person too: what the page sends is not done as whoever signs in later.
                client: apiFor(id, shown.user.id),
                viewer: shown.user.id
            },
            me: shown
        }
    }

    const { organization } = pinned.current
    // The person too: someone else signing in (after this session ended, say) must not act on what the
    // previous person wrote here.
    const someoneElse = shown.user.id !== pinned.current.me.user.id
    const stopped = organizationStopped(shown, organization)

    if (!stopped) {
        pinned.current.me = shown
    }

    const as = pinned.current.me
    const now = shown.organizations.find((each) => each.id === shown.workingOrganizationId)

    return (
        <Page title={ownHeading ? undefined : title} help={help} wide={wide} broad={ownHeading}>
            {me.isError ? (
                <ErrorNote error={me.error} />
            ) : me.data === null ? (
                <p role="alert" className="text-sm">
                    <Trans
                        i18nKey="gate.sessionEnded"
                        values={{
                            link: (
                                <a href="/login" target="_blank" rel="noopener" className="underline">
                                    {t('gate.signInAgain')}
                                </a>
                            )
                        }}
                    />
                </p>
            ) : someoneElse ? (
                <p role="alert" className="text-sm">
                    {t('gate.someoneElse', {
                        current: shown.user.email,
                        previous: pinned.current.me.user.email
                    })}
                </p>
            ) : !stopped ? (
                permission &&
                !as.permissions.includes(permission) && (
                    <p role="alert" className="text-sm">
                        {t('gate.roleLost', { permission })}
                    </p>
                )
            ) : !shown.organizations.some((each) => each.id === organization.id) ? (
                <p role="alert" className="text-sm">
                    {t('gate.memberLost', { organization: organization.name })}
                </p>
            ) : now ? (
                <p role="alert" className="text-sm">
                    <Trans
                        i18nKey="gate.workElsewhere"
                        values={{
                            now: <>{now.name}</>,
                            organization: <>{organization.name}</>,
                            link: (
                                <a href="/organizations" target="_blank" rel="noopener" className="underline">
                                    {t('gate.organizationsPage')}
                                </a>
                            )
                        }}
                    />
                </p>
            ) : (
                <p role="alert" className="text-sm">
                    <Trans
                        i18nKey="gate.noOrganizationNow"
                        values={{
                            organization: <>{organization.name}</>,
                            link: (
                                <a href="/organizations" target="_blank" rel="noopener" className="underline">
                                    {t('gate.organizationsPage')}
                                </a>
                            )
                        }}
                    />
                </p>
            )}
            {children(as, { ...organization, stopped, sessionEnded: me.data === null, someoneElse })}
        </Page>
    )
}
