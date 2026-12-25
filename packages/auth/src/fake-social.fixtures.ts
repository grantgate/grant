// SPDX-License-Identifier: Apache-2.0
// GitHub and Google as sign-in meets them, for tests: the page a person is sent to, the code exchanged for a
// token, and where each says who they are. Google is the fake OpenID provider under Google's addresses; GitHub
// speaks plain OAuth and answers from its REST API. Plain fetch handlers, so no test talks to a real provider.

import { createFakeIdp, type FakeIdp } from './fake-idp.fixtures.ts'

export interface GitHubPerson {
    id: number
    name: string
    /** The primary address of the account. */
    email: string
    verified: boolean
    /** Whether the profile shows that address; many accounts show none. */
    showsEmail: boolean
}

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const base64url = (bytes: ArrayBuffer) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')

export function createFakeGitHubSignIn() {
    const clientId = 'github-client'
    const clientSecret = 'github-secret'
    const codes = new Map<string, { person: GitHubPerson; redirectUri: string; challenge: string | null }>()
    const tokens = new Map<string, GitHubPerson>()
    const authorizeRequests: URL[] = []
    let current: GitHubPerson | undefined

    async function handle(request: Request): Promise<Response> {
        const url = new URL(request.url)
        const holder = () => tokens.get((request.headers.get('authorization') ?? '').replace(/^Bearer /i, ''))

        switch (`${url.host}${url.pathname}`) {
            case 'github.com/login/oauth/authorize': {
                authorizeRequests.push(url)
                const redirectUri = url.searchParams.get('redirect_uri')
                if (!current || !redirectUri || url.searchParams.get('client_id') !== clientId) {
                    return json({ error: 'invalid_request' }, 400)
                }
                const code = crypto.randomUUID()
                codes.set(code, {
                    person: current,
                    redirectUri,
                    challenge: url.searchParams.get('code_challenge')
                })
                const back = new URL(redirectUri)
                back.searchParams.set('code', code)
                back.searchParams.set('state', url.searchParams.get('state') ?? '')
                return new Response(null, { status: 302, headers: { location: back.href } })
            }
            case 'github.com/login/oauth/access_token': {
                const form = new URLSearchParams(await request.text())
                const grant = codes.get(form.get('code') ?? '')
                codes.delete(form.get('code') ?? '')
                const verifier = new TextEncoder().encode(form.get('code_verifier') ?? '')
                const proved =
                    !grant?.challenge ||
                    base64url(await crypto.subtle.digest('SHA-256', verifier)) === grant.challenge
                // GitHub answers a refused exchange with 200 and an `error`.
                if (form.get('client_id') !== clientId || form.get('client_secret') !== clientSecret) {
                    return json({ error: 'incorrect_client_credentials' })
                }
                if (!grant || grant.redirectUri !== form.get('redirect_uri') || !proved) {
                    return json({ error: 'bad_verification_code' })
                }
                const token = crypto.randomUUID()
                tokens.set(token, grant.person)
                return json({ access_token: token, token_type: 'bearer', scope: 'read:user,user:email' })
            }
            case 'api.github.com/user': {
                const person = holder()
                return person
                    ? json({
                          id: person.id,
                          login: `user-${person.id}`,
                          name: person.name,
                          email: person.showsEmail ? person.email : null,
                          avatar_url: `https://avatars.githubusercontent.com/u/${person.id}`
                      })
                    : json({ message: 'Requires authentication' }, 401)
            }
            case 'api.github.com/user/emails': {
                const person = holder()
                return person
                    ? json([
                          { email: `${person.id}@users.noreply.github.com`, primary: false, verified: true },
                          { email: person.email, primary: true, verified: person.verified }
                      ])
                    : json({ message: 'Requires authentication' }, 401)
            }
            default:
                return json({ message: 'Not Found' }, 404)
        }
    }

    return {
        clientId,
        clientSecret,
        /** The person the next authorize request signs in. */
        login: (person: GitHubPerson) => {
            current = person
        },
        handle,
        authorizeRequests
    }
}

/** Google's authorize and token addresses, answered by the fake OpenID provider. */
export async function createFakeGoogleSignIn(): Promise<FakeIdp> {
    const idp = await createFakeIdp('https://accounts.google.com')
    const paths: Record<string, string> = {
        'accounts.google.com/o/oauth2/v2/auth': '/authorize',
        'oauth2.googleapis.com/token': '/token'
    }

    return {
        ...idp,
        handle(request) {
            const url = new URL(request.url)
            const path = paths[`${url.host}${url.pathname}`]

            return path
                ? idp.handle(new Request(new URL(`${path}${url.search}`, idp.issuer), request))
                : Promise.resolve(json({ error: 'not_found' }, 404))
        }
    }
}
