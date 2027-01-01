// SPDX-License-Identifier: Apache-2.0
import { QueryClientProvider } from '@tanstack/react-query'
import { createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { readActionSearch } from './action-sections.ts'
import { Home, Organizations } from './home.tsx'
import { startI18n } from './i18n.ts'
import { Live } from './live.tsx'
import { NotFound } from './not-found.tsx'
import { ProjectAction } from './pages/action.tsx'
import { ProjectActions } from './pages/actions.tsx'
import { readAuditSearch, readProjectAuditSearch } from './pages/audit-search.ts'
import { ConfigureIndex, ConfigureLayout } from './pages/configure.tsx'
import { ConnectionPage, Connections, NewConnection } from './pages/connections.tsx'
import { ExportProject } from './pages/export.tsx'
import { readAt, readCardsAt } from './pages/follow.ts'
import { ImportProject, readImportSearch } from './pages/import.tsx'
import { AcceptInvitation } from './pages/invitation.tsx'
import {
    AccessPage,
    AuditOrganizationPage,
    AuditProjectPage,
    CardsPage,
    ChannelsPage,
    EnvironmentsPage,
    ReleaseTypePage,
    ReleaseTypesPage,
    RulePage,
    RulesPage,
    VariablesPage
} from './pages/lazy-page.tsx'
import { ConfirmLink } from './pages/link.tsx'
import { Login, readLoginSearch } from './pages/login.tsx'
import { Members } from './pages/members.tsx'
import { OlderReleaseRoute } from './pages/older-release-route.tsx'
import { Passkeys } from './pages/passkeys.tsx'
import { ProjectConfig } from './pages/project-config.tsx'
import { Projects } from './pages/projects.tsx'
import { readReleasePress } from './pages/release-actions.tsx'
import { CreateRelease } from './pages/release-create.tsx'
import { Release, Releases, readReleaseSearch } from './pages/releases.tsx'
import { Run } from './pages/run.tsx'
import { readRunPageSearch } from './pages/run-intent.ts'
import { Runs, readRunSearch } from './pages/runs.tsx'
import { Setup } from './pages/setup.tsx'
import { Tokens } from './pages/tokens.tsx'
import { createQueryClient } from './query-client.ts'
import { parsePlainSearch, stringifyPlainSearch } from './search-params.ts'
import { readAskedSecret } from './secret-facts.ts'
import { Frame } from './shell.tsx'
import { followOtherTabs } from './theme.ts'
import './styles.css'

const rootRoute = createRootRoute({ component: Frame, notFoundComponent: NotFound })
const homeRoute = createRoute({ getParentRoute: () => rootRoute, path: '/', component: Home })
const organizationsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/organizations',
    component: Organizations
})
const loginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/login',
    validateSearch: readLoginSearch,
    component: Login
})
/** What a chat button's link opens (08 §10.2). */
const linkRoute = createRoute({ getParentRoute: () => rootRoute, path: '/l/$token', component: ConfirmLink })
const invitationRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/invitations/$id',
    component: AcceptInvitation
})
const setupRoute = createRoute({ getParentRoute: () => rootRoute, path: '/setup', component: Setup })
const passkeysRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/account/passkeys',
    component: Passkeys
})
const membersRoute = createRoute({ getParentRoute: () => rootRoute, path: '/members', component: Members })
const tokensRoute = createRoute({ getParentRoute: () => rootRoute, path: '/tokens', component: Tokens })
const auditRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/audit',
    validateSearch: readAuditSearch,
    component: AuditOrganizationPage
})
const connectionsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/connections',
    component: Connections
})
const newConnectionRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/connections/new',
    component: NewConnection
})
const connectionRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/connections/$connection',
    component: ConnectionPage
})
const olderReleaseRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/older-release-route',
    component: OlderReleaseRoute
})
const projectsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/projects', component: Projects })
const importRoute = createRoute({
    getParentRoute: () => rootRoute,
    // Not under /projects: a project may be called `import`.
    path: '/import',
    validateSearch: readImportSearch,
    component: ImportProject
})
const projectRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$project',
    component: ProjectConfig
})
const configureRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$project/configure',
    component: ConfigureLayout
})
const configureIndexRoute = createRoute({
    getParentRoute: () => configureRoute,
    path: '/',
    component: ConfigureIndex
})
// Loaded by itself, as the rules are.
const environmentsRoute = createRoute({
    getParentRoute: () => configureRoute,
    path: 'environments',
    component: EnvironmentsPage
})
// Loaded by themselves, as only who sets a project up opens them.
const releaseTypesRoute = createRoute({
    getParentRoute: () => configureRoute,
    path: 'release-types',
    component: ReleaseTypesPage
})
const releaseTypeRoute = createRoute({
    getParentRoute: () => configureRoute,
    path: 'release-types/$type',
    validateSearch: readAt,
    component: ReleaseTypePage
})
const actionsRoute = createRoute({
    getParentRoute: () => configureRoute,
    path: 'actions',
    component: ProjectActions
})
const actionRoute = createRoute({
    getParentRoute: () => configureRoute,
    path: 'actions/$action',
    validateSearch: readActionSearch,
    component: ProjectAction
})
// Loaded by itself, as are an action's rules: reading conditions as rows and saying them in words is for these.
const rulesRoute = createRoute({
    getParentRoute: () => configureRoute,
    path: 'rules',
    component: RulesPage
})
const ruleRoute = createRoute({
    getParentRoute: () => configureRoute,
    path: 'rules/$rule',
    validateSearch: readAt,
    component: RulePage
})
const channelsRoute = createRoute({
    getParentRoute: () => configureRoute,
    path: 'channels',
    component: ChannelsPage
})
const cardsRoute = createRoute({
    getParentRoute: () => configureRoute,
    path: 'cards',
    validateSearch: readCardsAt,
    component: CardsPage
})
const variablesRoute = createRoute({
    getParentRoute: () => configureRoute,
    path: 'variables',
    validateSearch: readAskedSecret,
    component: VariablesPage
})
const exportRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$project/export',
    component: ExportProject
})

const releasesRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$project/releases',
    validateSearch: readReleaseSearch,
    component: Releases
})

const createReleaseRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$project/releases/new',
    component: CreateRelease
})

const releaseRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$project/releases/$releaseId',
    validateSearch: readReleasePress,
    component: Release
})

const runsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$project/runs',
    validateSearch: readRunSearch,
    component: Runs
})

const runRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$project/runs/$number',
    validateSearch: readRunPageSearch,
    component: Run
})

const projectAuditRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$project/audit',
    validateSearch: readProjectAuditSearch,
    component: AuditProjectPage
})
const accessRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$project/access',
    component: AccessPage
})

const router = createRouter({
    parseSearch: parsePlainSearch,
    stringifySearch: stringifyPlainSearch,
    routeTree: rootRoute.addChildren([
        homeRoute,
        organizationsRoute,
        loginRoute,
        linkRoute,
        invitationRoute,
        setupRoute,
        passkeysRoute,
        membersRoute,
        tokensRoute,
        auditRoute,
        connectionsRoute,
        newConnectionRoute,
        connectionRoute,
        olderReleaseRoute,
        projectsRoute,
        importRoute,
        projectRoute,
        configureRoute.addChildren([
            configureIndexRoute,
            environmentsRoute,
            releaseTypesRoute,
            releaseTypeRoute,
            actionsRoute,
            actionRoute,
            rulesRoute,
            ruleRoute,
            channelsRoute,
            cardsRoute,
            variablesRoute
        ]),
        releasesRoute,
        createReleaseRoute,
        releaseRoute,
        runsRoute,
        runRoute,
        projectAuditRoute,
        accessRoute,
        exportRoute
    ])
})

declare module '@tanstack/react-router' {
    interface Register {
        router: typeof router
    }
}

followOtherTabs()

const queryClient = createQueryClient()
const root = document.getElementById('root')

async function start() {
    await startI18n()

    if (root) {
        createRoot(root).render(
            <StrictMode>
                <QueryClientProvider client={queryClient}>
                    <Live />
                    <RouterProvider router={router} />
                </QueryClientProvider>
            </StrictMode>
        )
    }
}

void start()
