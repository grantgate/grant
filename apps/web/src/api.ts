// SPDX-License-Identifier: Apache-2.0
// Calls to Grant's API and Better Auth's routes from the dashboard. Errors are RFC 9457 problems (09 §14);
// ApiError carries what the person needs to read: what is wrong and what to do.

import { API_BASE_PATH } from '@grantgate/sdk'

export class ApiError extends Error {
    readonly status: number
    readonly code: string
    readonly hint?: string

    constructor(status: number, code: string, message: string, hint?: string) {
        super(message)
        this.status = status
        this.code = code
        this.hint = hint
    }
}

export interface LoginProvider {
    id: string
    name: string
}

export interface Meta {
    version: string
    edition: string
    setupRequired?: boolean
    auth?: { providers: LoginProvider[]; passkey: boolean }
}

export interface Me {
    user: { id: string; email: string; name: string; isInstanceAdmin: boolean }
    organizations: Array<{ id: string; name: string; slug: string }>
    activeOrganizationId: string | null
    /** The organization the dashboard works in, as the server decides it (09 D-09.7). */
    workingOrganizationId: string | null
    /** What the person may do there (12 §12.3). */
    permissions: string[]
}

export interface Project {
    id: string
    slug: string
    name: string
}

export interface ApiTokenView {
    id: string
    kind: 'ci' | 'pat'
    projectId: string | null
    name: string
    /** `grant_ci_7Hq2…a1B2` */
    display: string
    scopes: string[]
    expiresAt: string
    lastUsedAt: string | null
    lastUsedIp: string | null
    revokedAt: string | null
    createdAt: string
}

export interface NewToken {
    project: string
    name: string
    scopes: string[]
    expiresInDays: number
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>

/** The error a response carries: a problem from Grant, Better Auth's `{code, message}`, or the status alone. */
export async function errorOf(response: Response): Promise<ApiError> {
    let body: { code?: unknown; detail?: unknown; message?: unknown; hint?: unknown } = {}

    try {
        body = await response.json()
    } catch {
        // Not JSON: say what the server answered.
    }

    const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined)

    return new ApiError(
        response.status,
        text(body.code) ?? `http.${response.status}`,
        text(body.detail) ?? text(body.message) ?? `The server answered ${response.status}. Try again.`,
        text(body.hint)
    )
}

export function createApi(fetcher: Fetch = (input, init) => fetch(input, init)) {
    async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
        const response = await fetcher(path, {
            ...init,
            credentials: 'same-origin',
            headers: {
                ...(init.body !== undefined && { 'content-type': 'application/json' }),
                ...init.headers
            }
        })

        if (!response.ok) {
            throw await errorOf(response)
        }

        return (response.status === 204 ? undefined : await response.json()) as T
    }

    const post = <T>(path: string, body: unknown, headers: Record<string, string> = {}) =>
        call<T>(path, { method: 'POST', body: JSON.stringify(body), headers })

    return {
        meta: () => call<Meta>(`${API_BASE_PATH}/meta`),
        /** The signed-in person, or null when nobody is. */
        async me(): Promise<Me | null> {
            try {
                return await call<Me>(`${API_BASE_PATH}/me`)
            } catch (error) {
                if (error instanceof ApiError && error.status === 401) {
                    return null
                }

                throw error
            }
        },
        checkSetup: (token: string) =>
            call<{ expiresAt: string }>(`${API_BASE_PATH}/setup`, {
                headers: { authorization: `Bearer ${token}` }
            }),
        finishSetup: (token: string, organization: { name: string; slug: string }) =>
            post<{ organization: { id: string } }>(
                `${API_BASE_PATH}/setup`,
                { organization },
                { authorization: `Bearer ${token}` }
            ),
        /**
         * Where to send the browser to sign in with `provider`: back to `callbackURL`, or on a provider
         * error to `errorCallbackURL` with `?error=`.
         */
        async signInUrl(
            provider: LoginProvider,
            callbackURL: string,
            errorCallbackURL = '/login'
        ): Promise<string> {
            // GitHub, Google and generic OIDC all sign in here; Better Auth answers with the provider's URL.
            const { url } = await post<{ url: string }>('/api/auth/sign-in/social', {
                provider: provider.id,
                callbackURL,
                errorCallbackURL
            })

            return url
        },
        signOut: () => post<unknown>('/api/auth/sign-out', {}),
        /** Every project of the organization, by slug, fetched a page at a time. */
        async projects(): Promise<Project[]> {
            const all: Project[] = []
            let cursor: string | null = null

            do {
                const page: { items: Project[]; nextCursor: string | null } = await call(
                    `${API_BASE_PATH}/projects?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
                )

                all.push(...page.items)
                cursor = page.nextCursor
            } while (cursor)

            return all
        },
        /** A page of the project's tokens, newest first; `nextCursor` asks for the next. */
        tokens: (project: string, cursor?: string) =>
            call<{ items: ApiTokenView[]; nextCursor: string | null }>(
                `${API_BASE_PATH}/tokens?project=${encodeURIComponent(project)}${
                    cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
                }`
            ),
        /** The organization the dashboard works in (09 D-09.7). */
        setActiveOrganization: (organizationId: string) =>
            post<{ activeOrganizationId: string }>(`${API_BASE_PATH}/me/active-org`, { organizationId }),
        /** The token itself is in this answer only. */
        createToken: (token: NewToken) =>
            post<{ token: string; apiToken: ApiTokenView }>(`${API_BASE_PATH}/tokens`, token),
        revokeToken: (id: string) =>
            call<void>(`${API_BASE_PATH}/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
        passkeys: () => call<unknown[]>('/api/auth/passkey/list-user-passkeys'),
        passkeyRegisterOptions: () => call<unknown>('/api/auth/passkey/generate-register-options'),
        passkeyRegister: (response: unknown, name: string) =>
            post<unknown>('/api/auth/passkey/verify-registration', { response, name }),
        passkeySignInOptions: () => call<unknown>('/api/auth/passkey/generate-authenticate-options'),
        passkeySignIn: (response: unknown) =>
            post<unknown>('/api/auth/passkey/verify-authentication', { response })
    }
}

export type Api = ReturnType<typeof createApi>

export const api = createApi()
