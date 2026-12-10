// SPDX-License-Identifier: Apache-2.0
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { retryUnlessRefused } from './api.ts'
import { Home } from './home.tsx'
import { Login } from './pages/login.tsx'
import { ProjectConfig } from './pages/project-config.tsx'
import { Projects } from './pages/projects.tsx'
import { Setup } from './pages/setup.tsx'
import { Tokens } from './pages/tokens.tsx'
import './styles.css'

const rootRoute = createRootRoute()
const homeRoute = createRoute({ getParentRoute: () => rootRoute, path: '/', component: Home })
const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: '/login', component: Login })
const setupRoute = createRoute({ getParentRoute: () => rootRoute, path: '/setup', component: Setup })
const tokensRoute = createRoute({ getParentRoute: () => rootRoute, path: '/tokens', component: Tokens })
const projectsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/projects', component: Projects })
const projectRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$project',
    component: ProjectConfig
})
const router = createRouter({
    routeTree: rootRoute.addChildren([
        homeRoute,
        loginRoute,
        setupRoute,
        tokensRoute,
        projectsRoute,
        projectRoute
    ])
})

declare module '@tanstack/react-router' {
    interface Register {
        router: typeof router
    }
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: retryUnlessRefused } } })
const root = document.getElementById('root')

if (root) {
    createRoot(root).render(
        <StrictMode>
            <QueryClientProvider client={queryClient}>
                <RouterProvider router={router} />
            </QueryClientProvider>
        </StrictMode>
    )
}
