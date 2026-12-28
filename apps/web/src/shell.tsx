// SPDX-License-Identifier: Apache-2.0
// The frame around every page of someone who is signed in and in an organization: the menu beside it, and
// the breadcrumbs above. Signing in, setup and the page of a chat button stand on their own.

import {
    ActionsIcon,
    ConfigureIcon,
    ConnectionsIcon,
    ExportIcon,
    MarkIcon,
    MembersIcon,
    PasskeyIcon,
    ProjectsIcon,
    ReleasesIcon,
    RulesIcon,
    RunsIcon,
    SwitchIcon,
    TokensIcon
} from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, type LinkProps, Outlet, useRouterState } from '@tanstack/react-router'
import { type ReactNode, useRef, useState, useSyncExternalStore } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { api, type Me, type Project } from './api.ts'
import { type FrameOrganization, TellFrame } from './frame-organization.ts'
import { Person } from './person.tsx'
import { PhoneMenu } from './phone-menu.tsx'
import { Page } from './ui.tsx'

/** The routes that stand on their own. */
const ALONE = new Set(['/login', '/setup', '/l/$token', '/invitations/$id'])
/** Stands for the route where there is none. */
const MISSING = 'not-found'

export function Frame() {
    const { t } = useTranslation()
    const match = useRouterState({ select: (state) => state.matches.at(-1) })
    // An address no page answers to may still begin like one, with a project in it.
    const missing = useRouterState({ select: (state) => state.matches.some((each) => each._notFound) })
    const route: string = missing ? MISSING : (match?.routeId ?? '')
    const { project } = ((!missing && match?.params) || {}) as { project?: string }
    const alone = ALONE.has(route)
    const me = useQuery({ queryKey: ['me'], queryFn: api.me, enabled: !alone })
    const [page, setPage] = useState<FrameOrganization>()
    // As in the gate of a page: a session that ends must not take the frame from around what was typed.
    const known = useRef<Me | null>(null)

    if (alone) known.current = null
    else if (me.data) known.current = me.data

    const shown = alone ? null : (me.data ?? known.current)
    // Framed while it is read who is signed in, so that the page does not move once that is known.
    const framed = !alone && (shown ? shown.organizations.length > 0 : me.isPending)
    const menu = <Menu me={shown} project={project} />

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
                        </header>
                    )}
                    <Outlet />
                </div>
            </div>
        </TellFrame>
    )
}

/** For an address that no page answers to. */
export function NotFound() {
    const { t } = useTranslation()

    return (
        <Page title={t('notFound.title')}>
            <p>
                <Trans
                    i18nKey="notFound.help"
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

const workingIn = (me: Me | null) => me?.organizations.find((each) => each.id === me.workingOrganizationId)

const OverviewIcon = () => (
    <svg className="i" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <rect x="3" y="3" width="7" height="7" rx="1" />
        <rect x="14" y="3" width="7" height="7" rx="1" />
        <rect x="3" y="14" width="7" height="7" rx="1" />
        <rect x="14" y="14" width="7" height="7" rx="1" />
    </svg>
)

function Menu({ me, project }: { me: Me | null; project: string | undefined }) {
    const { t } = useTranslation()
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const working = workingIn(me)
    const name = useProjectName(working?.id, project)
    const home = working?.name ?? (me ? t('nav.chooseOrganization') : t('nav.home'))

    const entry = (to: LinkProps['to'], icon: ReactNode, label: string, exact = true) => (
        <Link
            to={to}
            params={{ project } as never}
            className="nav__link"
            activeOptions={{ exact, includeSearch: false }}
            title={label}
        >
            {icon}
            <span className="side__label">{label}</span>
        </Link>
    )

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
                {working && entry('/', <OverviewIcon />, t('nav.overview'))}
                {working && entry('/projects', <ProjectsIcon />, t('nav.projects'))}
                {working && entry('/connections', <ConnectionsIcon />, t('nav.connections'), false)}
                {working &&
                    me?.permissions.includes('org.manage') &&
                    entry('/members', <MembersIcon />, t('nav.members'))}
                {working &&
                    me?.permissions.includes('token.manage') &&
                    entry('/tokens', <TokensIcon />, t('nav.apiTokens'))}
                {me &&
                    meta.data?.auth?.passkey &&
                    entry('/account/passkeys', <PasskeyIcon />, t('nav.passkeys'))}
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
                    {entry('/projects/$project/releases', <ReleasesIcon />, t('nav.releases'), false)}
                    {entry('/projects/$project/runs', <RunsIcon />, t('nav.runs'), false)}
                    {entry('/projects/$project', <ConfigureIcon />, t('nav.configuration'))}
                    {entry('/projects/$project/configure/actions', <ActionsIcon />, t('nav.actions'), false)}
                    {entry('/projects/$project/configure/rules', <RulesIcon />, t('nav.rules'), false)}
                    {entry('/projects/$project/export', <ExportIcon />, t('nav.export'))}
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

type Crumb = [label: string, to?: LinkProps['to']]

/** What follows the organization, and for a page of a project its name, by route. */
const TRAILS = {
    '/': [['nav.overview']],
    '/organizations': [['nav.organizations']],
    '/projects': [['nav.projects']],
    '/import': [['nav.projects', '/projects'], ['crumbs.importProject']],
    '/projects/$project': [['nav.configuration']],
    '/projects/$project/configure/actions': [['nav.configuration', '/projects/$project'], ['nav.actions']],
    '/projects/$project/configure/actions/$action': [
        ['nav.configuration', '/projects/$project'],
        ['nav.actions', '/projects/$project/configure/actions'],
        ['crumbs.action']
    ],
    '/projects/$project/configure/rules': [['nav.configuration', '/projects/$project'], ['nav.rules']],
    '/projects/$project/configure/rules/$rule': [
        ['nav.configuration', '/projects/$project'],
        ['nav.rules', '/projects/$project/configure/rules'],
        ['crumbs.rule']
    ],
    '/projects/$project/export': [['nav.export']],
    '/projects/$project/releases': [['nav.releases']],
    '/projects/$project/runs': [['nav.runs']],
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
    const organization = page ?? workingIn(me)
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
