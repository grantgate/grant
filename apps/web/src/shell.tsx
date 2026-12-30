// SPDX-License-Identifier: Apache-2.0
// The frame around every page of someone who is signed in and in an organization: the menu beside it, and
// the breadcrumbs above. Signing in, setup and the page of a chat button stand on their own.

import { MarkIcon, SwitchIcon } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, type LinkProps, Outlet, useRouterState } from '@tanstack/react-router'
import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { api, apiFor, type Me, type Project } from './api.ts'
import { useFocusOnArrival, usePageTitle } from './arrival.ts'
import { type FrameOrganization, TellFrame } from './frame-organization.ts'
import { type FramePage, framePages, pagesFor, projectPages } from './frame-pages.ts'
import { HelpPanel } from './help-panel.tsx'
import { useLiveState } from './live-state.ts'
import { namedOrganization, organizationStopped } from './org-gate.tsx'
import { PaletteLauncher } from './palette-launcher.tsx'
import { Person } from './person.tsx'
import { PhoneMenu } from './phone-menu.tsx'
import { useProjectPermissions } from './project-access.ts'

/** The routes that stand on their own. */
const ALONE = new Set(['/login', '/setup', '/l/$token', '/invitations/$id'])
/** Stands for the route where there is none. */
const MISSING = 'not-found'

export function Frame() {
    const { t } = useTranslation()
    const match = useRouterState({ select: (state) => state.matches.at(-1) })
    // An address no page answers to may still begin like one, with a project in it.
    const missing = useRouterState({ select: (state) => state.matches.some((each) => each._notFound) })
    const own: string = missing ? MISSING : (match?.routeId ?? '')
    const named = useRouterState({ select: ({ location }) => namedOrganization(location.search) })
    const alone = ALONE.has(own)
    const me = useQuery({ queryKey: ['me'], queryFn: api.me, enabled: !alone })
    const [page, setPage] = useState<FrameOrganization>()
    // As in the gate of a page: a session that ends must not take the frame from around what was typed.
    const known = useRef<Me | null>(null)

    if (alone) known.current = null
    else if (me.data) known.current = me.data

    const shown = alone ? null : (me.data ?? known.current)
    // A link to a page of another organization: nothing of its address names a project here until the person
    // works there. To who is no member of it, it is an address no page answers to. A page that has opened in
    // one stays its, whichever is worked in since.
    const elsewhere = named !== undefined && named !== (page?.id ?? shown?.workingOrganizationId)
    const outside = elsewhere && shown && !shown.organizations.some(({ id }) => id === named)
    const route = outside ? MISSING : elsewhere ? '' : own
    const { project } = ((!missing && !elsewhere && match?.params) || {}) as { project?: string }
    // Framed while it is read who is signed in, so that the page does not move once that is known.
    const framed = !alone && (shown ? shown.organizations.length > 0 : me.isPending)
    const menu = <Menu me={shown} project={project} />
    const organization = frameOrganization(shown, page)
    // The palette follows the page only while that page is not stopped; otherwise it follows the menu.
    const stopped = page !== undefined && organizationStopped(shown, page)
    const paletteOrganization = stopped ? frameOrganization(shown) : organization
    usePageTitle(useProjectName(organization?.id, project))
    useFocusOnArrival(useRouterState({ select: (state) => state.resolvedLocation?.pathname }))

    // The same elements around the page whether it is framed or not, so that it is never mounted anew.
    return (
        <TellFrame value={setPage}>
            <div className={framed ? 'app' : undefined}>
                {framed && (
                    // biome-ignore lint/a11y/useValidAnchor: a link to a part of the page, moved to without a new address
                    <a
                        className="skip"
                        href="#main"
                        onClick={(event) => {
                            event.preventDefault()
                            document.getElementById('main')?.focus()
                        }}
                    >
                        {t('frame.skip')}
                    </a>
                )}
                {framed && <div className="side">{menu}</div>}
                <div className={framed ? 'app__main' : undefined}>
                    {framed && (
                        <header className="top">
                            <PhoneMenu>{menu}</PhoneMenu>
                            <Crumbs route={route} project={project} me={shown} page={page} />
                            <Following />
                            {shown && (
                                <PaletteLauncher
                                    me={shown}
                                    project={stopped ? undefined : project}
                                    organization={paletteOrganization}
                                />
                            )}
                        </header>
                    )}
                    <Outlet />
                </div>
                {framed && <HelpPanel />}
            </div>
        </TellFrame>
    )
}

const workingIn = (me: Me | null) => me?.organizations.find((each) => each.id === me.workingOrganizationId)

/** The organization the frame shows: the page's, or the one worked in where the page has not said. */
const frameOrganization = (me: Me | null, page?: FrameOrganization): FrameOrganization | undefined => {
    if (page) return page
    const working = workingIn(me)

    return working && me ? { id: working.id, name: working.name, viewer: me.user.id } : undefined
}

function Menu({ me, project }: { me: Me | null; project: string | undefined }) {
    const { t } = useTranslation()
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const working = workingIn(me)
    const name = useProjectName(working?.id, project)
    const home = working?.name ?? (me ? t('nav.chooseOrganization') : t('nav.home'))
    // Asked only of someone whose role in the organization does not offer them every page of the project.
    const needsProjectAccess = Boolean(
        me &&
            project &&
            working &&
            projectPages.some(
                ({ projectPermission }) => projectPermission && !me.permissions.includes(projectPermission)
            )
    )
    const viewer = me?.user.id ?? ''
    const client = useMemo(() => apiFor(working?.id ?? '', viewer), [working?.id, viewer])
    const pinned = useMemo(
        () => ({
            id: working?.id ?? '',
            name: working?.name ?? '',
            viewer,
            client,
            stopped: !needsProjectAccess
        }),
        [working?.id, working?.name, viewer, client, needsProjectAccess]
    )
    const access = useProjectPermissions(project ?? '', pinned)
    const projectPermissions = access.permissions ?? []

    const entry = (page: FramePage) => {
        const Icon = page.Icon
        const label = t(page.labelKey)

        return (
            <Link
                key={page.id}
                to={page.to}
                params={{ project } as never}
                className="nav__link"
                activeOptions={{ exact: page.exact, includeSearch: false }}
                title={label}
            >
                <Icon />
                <span className="side__label">{label}</span>
            </Link>
        )
    }

    return (
        <>
            {/* The home page is the Overview where a working organization is, and where one is chosen otherwise. */}
            <Link to="/" className="brand" activeOptions={{ exact: true }} title={home}>
                <MarkIcon />
                {/* Without a name to show while it is read who is signed in, the link still has one. */}
                <span className={me ? 'side__label' : 'sr'}>{home}</span>
                {working && <span className="sr">{t('nav.organizationSuffix')}</span>}
            </Link>
            <nav className="nav" aria-label={t('nav.main')}>
                {pagesFor(framePages, {
                    signedIn: me !== null,
                    working: working !== undefined,
                    permissions: me?.permissions ?? [],
                    passkey: meta.data?.auth?.passkey === true
                }).map(entry)}
            </nav>
            {project && working && (
                <nav className="nav" aria-label={t('nav.project')}>
                    <Link
                        to="/projects"
                        className="nav__project"
                        activeOptions={{ exact: true }}
                        title={name}
                    >
                        <span className="side__label">{name}</span>
                        <span className="sr">{t('nav.allProjects')}</span>
                        <SwitchIcon />
                    </Link>
                    {pagesFor(projectPages, {
                        signedIn: me !== null,
                        working: true,
                        permissions: me?.permissions ?? [],
                        projectPermissions,
                        passkey: true
                    }).map(entry)}
                </nav>
            )}
            {me && <Person user={me.user} />}
        </>
    )
}

/** The project's name where some page has read the list it is in, and what the address says until then. */
function useProjectName(organization: string | undefined, project: string | undefined) {
    const cache = useQueryClient().getQueryCache()
    // Read from the cache and not asked for: the pages ask, each for the organization it works in.
    const list = useSyncExternalStore(
        (changed) => cache.subscribe(changed),
        () => cache.find<Project[]>({ queryKey: ['projects', organization], exact: true })?.state.data
    )

    return list?.find((each) => each.slug === project || each.id === project?.toLowerCase())?.name ?? project
}

/** Said only where the page is not told of changes: nothing while all is well, and not announced. */
function Following() {
    const { t } = useTranslation()
    const state = useLiveState()

    return state === 'down' || state === 'offline' ? (
        <p className="top__following">{t(`frame.${state}`)}</p>
    ) : null
}

type Crumb = [label: string, to?: LinkProps['to']]

/** What follows the organization, and for a page of a project its name, by route. */
const TRAILS = {
    '/': [['nav.overview']],
    '/organizations': [['nav.organizations']],
    '/projects': [['nav.projects']],
    '/import': [['nav.projects', '/projects'], ['crumbs.importProject']],
    '/projects/$project': [['nav.configuration']],
    '/projects/$project/configure/environments': [
        ['nav.configuration', '/projects/$project'],
        ['nav.environments']
    ],
    '/projects/$project/configure/release-types': [
        ['nav.configuration', '/projects/$project'],
        ['nav.releaseTypes']
    ],
    '/projects/$project/configure/release-types/$type': [
        ['nav.configuration', '/projects/$project'],
        ['nav.releaseTypes', '/projects/$project/configure/release-types'],
        ['crumbs.releaseType']
    ],
    '/projects/$project/configure/actions': [['nav.configuration', '/projects/$project'], ['nav.actions']],
    '/projects/$project/configure/actions/$action': [
        ['nav.configuration', '/projects/$project'],
        ['nav.actions', '/projects/$project/configure/actions'],
        ['crumbs.action']
    ],
    '/projects/$project/configure/rules': [['nav.configuration', '/projects/$project'], ['nav.rules']],
    '/projects/$project/configure/cards': [['nav.configuration', '/projects/$project'], ['nav.cards']],
    '/projects/$project/configure/variables': [
        ['nav.configuration', '/projects/$project'],
        ['nav.variables']
    ],
    '/projects/$project/access': [['nav.access']],
    '/projects/$project/configure/rules/$rule': [
        ['nav.configuration', '/projects/$project'],
        ['nav.rules', '/projects/$project/configure/rules'],
        ['crumbs.rule']
    ],
    '/projects/$project/configure/channels': [['nav.configuration', '/projects/$project'], ['nav.channels']],
    '/projects/$project/export': [['nav.export']],
    '/projects/$project/releases': [['nav.releases']],
    '/projects/$project/runs': [['nav.runs']],
    '/projects/$project/audit': [['nav.audit']],
    '/projects/$project/runs/$number': [['nav.runs', '/projects/$project/runs'], ['crumbs.run']],
    '/projects/$project/releases/new': [
        ['nav.releases', '/projects/$project/releases'],
        ['crumbs.createRelease']
    ],
    '/projects/$project/releases/$releaseId': [
        ['nav.releases', '/projects/$project/releases'],
        ['crumbs.release']
    ],
    '/connections': [['nav.connections']],
    '/connections/new': [['nav.connections', '/connections'], ['crumbs.addConnection']],
    '/connections/$connection': [['nav.connections', '/connections'], ['crumbs.connection']],
    '/members': [['nav.members']],
    '/tokens': [['nav.apiTokens']],
    '/audit': [['nav.audit']],
    '/account/passkeys': [['nav.passkeys']],
    '/older-release-route': [['crumbs.olderReleaseRoute']],
    [MISSING]: [['crumbs.notFound']]
} as const

function Crumbs({
    route,
    project,
    me,
    page
}: {
    route: string
    project: string | undefined
    me: Me | null
    /** The organization the page opened in, where it has said. */
    page: FrameOrganization | undefined
}) {
    const { t } = useTranslation()
    const organization = frameOrganization(me, page)
    const name = useProjectName(organization?.id, project)
    const trail: Crumb[] = [
        ...(organization ? [[organization.name, '/'] as Crumb] : []),
        ...(project
            ? [[t('nav.projects'), '/projects'] as Crumb, [name, '/projects/$project/releases'] as Crumb]
            : []),
        ...(TRAILS[route as keyof typeof TRAILS] ?? []).map(
            ([key, to]) => [t(key), to ? to : undefined] as Crumb
        )
    ]

    return (
        <nav className="crumbs" aria-label={t('crumbs.label')}>
            <ol>
                {trail.map(([label, to], index) => (
                    <li
                        // By place: a project may be named like its organization, or like a page.
                        // biome-ignore lint/suspicious/noArrayIndexKey: a trail is never reordered
                        key={index}
                        title={label}
                        aria-current={index === trail.length - 1 ? 'page' : undefined}
                    >
                        {/* Not a link to the page shown, which the router would call the current one too. */}
                        {index === trail.length - 1 || to === route ? (
                            label
                        ) : (
                            <Link to={to} params={{ project } as never} activeOptions={{ exact: true }}>
                                {label}
                            </Link>
                        )}
                    </li>
                ))}
            </ol>
        </nav>
    )
}
