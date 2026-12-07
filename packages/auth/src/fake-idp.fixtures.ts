// SPDX-License-Identifier: Apache-2.0
// A fake OpenID Connect provider for tests: discovery, JWKS, authorize (PKCE S256 required), token and
// userinfo, with RS256-signed ID tokens. It is a plain fetch handler, so it runs in Node and serves a
// Worker's outbound requests in miniflare. No test talks to a real provider (AGENTS.md).

export interface IdpUser {
    sub: string
    email: string
    email_verified: boolean
    name: string
}

const b64url = (bytes: Uint8Array | string) =>
    btoa(String.fromCharCode(...(typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')

async function sha256(text: string) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
}

export interface FakeIdp {
    issuer: string
    discoveryUrl: string
    clientId: string
    clientSecret: string
    /** The user the next authorize request signs in. */
    login(user: IdpUser): void
    handle(request: Request): Promise<Response>
    /** Every authorize request, to check what the client sent. */
    authorizeRequests: URL[]
}

export async function createFakeIdp(issuer = 'https://idp.test'): Promise<FakeIdp> {
    const keys = (await crypto.subtle.generateKey(
        {
            name: 'RSASSA-PKCS1-v1_5',
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256'
        },
        true,
        ['sign', 'verify']
    )) as { publicKey: CryptoKey; privateKey: CryptoKey }
    const jwk = {
        ...(await crypto.subtle.exportKey('jwk', keys.publicKey)),
        kid: 'k1',
        alg: 'RS256',
        use: 'sig'
    }
    const clientId = 'grant-client'
    const clientSecret = 'grant-secret'
    const codes = new Map<
        string,
        { user: IdpUser; challenge: string; nonce: string | null; redirectUri: string }
    >()
    const tokens = new Map<string, IdpUser>()
    const authorizeRequests: URL[] = []
    let current: IdpUser | undefined

    async function idToken(user: IdpUser, nonce: string | null) {
        const now = Math.floor(Date.now() / 1000)
        const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k1' }))
        const payload = b64url(
            JSON.stringify({
                iss: issuer,
                aud: clientId,
                iat: now,
                exp: now + 300,
                ...(nonce ? { nonce } : {}),
                ...user
            })
        )
        const signature = await crypto.subtle.sign(
            'RSASSA-PKCS1-v1_5',
            keys.privateKey,
            new TextEncoder().encode(`${header}.${payload}`)
        )
        return `${header}.${payload}.${b64url(new Uint8Array(signature))}`
    }

    const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

    async function handle(request: Request): Promise<Response> {
        const url = new URL(request.url)

        switch (url.pathname) {
            case '/.well-known/openid-configuration':
                return json({
                    issuer,
                    authorization_endpoint: `${issuer}/authorize`,
                    token_endpoint: `${issuer}/token`,
                    userinfo_endpoint: `${issuer}/userinfo`,
                    jwks_uri: `${issuer}/jwks`,
                    response_types_supported: ['code'],
                    subject_types_supported: ['public'],
                    id_token_signing_alg_values_supported: ['RS256'],
                    code_challenge_methods_supported: ['S256']
                })
            case '/jwks':
                return json({ keys: [jwk] })
            case '/authorize': {
                authorizeRequests.push(url)
                const redirectUri = url.searchParams.get('redirect_uri') ?? ''
                const challenge = url.searchParams.get('code_challenge')
                if (!current || !challenge || url.searchParams.get('code_challenge_method') !== 'S256') {
                    return json({ error: 'invalid_request', error_description: 'PKCE S256 is required' }, 400)
                }
                const code = crypto.randomUUID()
                codes.set(code, {
                    user: current,
                    challenge,
                    nonce: url.searchParams.get('nonce'),
                    redirectUri
                })
                const back = new URL(redirectUri)
                back.searchParams.set('code', code)
                back.searchParams.set('state', url.searchParams.get('state') ?? '')
                back.searchParams.set('iss', issuer)
                return new Response(null, { status: 302, headers: { location: back.href } })
            }
            case '/token': {
                const form = new URLSearchParams(await request.text())
                const basic = request.headers.get('authorization')
                const [id, secret] = basic?.startsWith('Basic ')
                    ? atob(basic.slice(6)).split(':').map(decodeURIComponent)
                    : [form.get('client_id'), form.get('client_secret')]
                const grant = codes.get(form.get('code') ?? '')
                codes.delete(form.get('code') ?? '')
                if (id !== clientId || secret !== clientSecret) {
                    return json({ error: 'invalid_client' }, 401)
                }
                if (!grant || grant.redirectUri !== form.get('redirect_uri')) {
                    return json({ error: 'invalid_grant' }, 400)
                }
                if (b64url(await sha256(form.get('code_verifier') ?? '')) !== grant.challenge) {
                    return json(
                        { error: 'invalid_grant', error_description: 'PKCE verifier does not match' },
                        400
                    )
                }
                const accessToken = crypto.randomUUID()
                tokens.set(accessToken, grant.user)
                return json({
                    access_token: accessToken,
                    token_type: 'Bearer',
                    expires_in: 3600,
                    scope: 'openid email profile',
                    id_token: await idToken(grant.user, grant.nonce)
                })
            }
            case '/userinfo': {
                const user = tokens.get((request.headers.get('authorization') ?? '').replace(/^Bearer /, ''))
                return user ? json(user) : json({ error: 'invalid_token' }, 401)
            }
            default:
                return json({ error: 'not_found' }, 404)
        }
    }

    return {
        issuer,
        discoveryUrl: `${issuer}/.well-known/openid-configuration`,
        clientId,
        clientSecret,
        login: (user) => {
            current = user
        },
        handle,
        authorizeRequests
    }
}
