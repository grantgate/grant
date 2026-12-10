// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { ApiError, createApi, errorOf, retryUnlessRefused } from './api.ts'

const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function recording(response: () => Response) {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const api = createApi(async (url, init = {}) => {
        calls.push({ url, init })
        return response()
    })

    return { api, calls }
}

describe('errorOf', () => {
    it('reads a problem, a Better Auth error, or only the status', async () => {
        expect(
            await errorOf(
                json(401, { code: 'setup.invalid_token', detail: 'Not valid.', hint: 'Open the link.' })
            )
        ).toMatchObject({
            status: 401,
            code: 'setup.invalid_token',
            message: 'Not valid.',
            hint: 'Open the link.'
        })
        expect(await errorOf(json(400, { code: 'INVALID_ID', message: 'Bad id.' }))).toMatchObject({
            code: 'INVALID_ID',
            message: 'Bad id.'
        })
        // JSON that is no problem document reads like no body at all.
        for (const body of ['null', '[]', '"x"']) {
            expect(await errorOf(new Response(body, { status: 500 }))).toMatchObject({
                message: 'The server answered 500. Try again.',
                body: {}
            })
        }
        expect(await errorOf(new Response('<html>', { status: 502 }))).toMatchObject({
            code: 'http.502',
            message: 'The server answered 502. Try again.'
        })
    })
})

describe('createApi', () => {
    it('treats 401 from /me as nobody signed in, and throws other errors', async () => {
        expect(await recording(() => json(401, { code: 'auth.unauthenticated' })).api.me()).toBeNull()
        await expect(recording(() => json(500, {})).api.me()).rejects.toBeInstanceOf(ApiError)
    })

    it('sends the setup token as a Bearer header and the organization as JSON', async () => {
        const { api, calls } = recording(() => json(201, { organization: { id: 'org-1' } }))

        expect(await api.finishSetup('grant_setup_x', { name: 'Acme', slug: 'acme' })).toEqual({
            organization: { id: 'org-1' }
        })
        expect(calls[0]).toMatchObject({
            url: '/api/v1/setup',
            init: {
                method: 'POST',
                credentials: 'same-origin',
                headers: { authorization: 'Bearer grant_setup_x', 'content-type': 'application/json' },
                body: JSON.stringify({ organization: { name: 'Acme', slug: 'acme' } })
            }
        })
    })

    it('starts sign-in for every provider on the social route', async () => {
        const { api, calls } = recording(() => json(200, { url: 'https://idp.test/authorize' }))

        expect(await api.signInUrl({ id: 'oidc', name: 'SSO' }, '/')).toBe('https://idp.test/authorize')
        // From setup, a provider error comes back to setup, where the token still is.
        await api.signInUrl({ id: 'oidc', name: 'SSO' }, '/setup', '/setup')
        expect(calls.map((call) => [call.url, JSON.parse(call.init.body as string)])).toEqual([
            ['/api/auth/sign-in/social', { provider: 'oidc', callbackURL: '/', errorCallbackURL: '/login' }],
            [
                '/api/auth/sign-in/social',
                { provider: 'oidc', callbackURL: '/setup', errorCallbackURL: '/setup' }
            ]
        ])
    })
})

describe('retryUnlessRefused', () => {
    it('asks again after a failure that may pass, but not after a refusal, and not forever', () => {
        expect(retryUnlessRefused(0, new ApiError(503, 'unavailable', 'Down'))).toBe(true)
        expect(retryUnlessRefused(0, new TypeError('Failed to fetch'))).toBe(true)
        expect(retryUnlessRefused(2, new ApiError(500, 'internal', 'Broken'))).toBe(true)
        expect(retryUnlessRefused(3, new ApiError(500, 'internal', 'Broken'))).toBe(false)
        expect(retryUnlessRefused(0, new ApiError(408, 'timeout', 'Slow'))).toBe(true)
        expect(retryUnlessRefused(0, new ApiError(429, 'rate_limited', 'Later'))).toBe(true)
        expect(retryUnlessRefused(3, new ApiError(429, 'rate_limited', 'Later'))).toBe(false)

        for (const status of [0, 400, 403, 404, 412, 499]) {
            expect(retryUnlessRefused(0, new ApiError(status, 'refused', 'No'))).toBe(false)
        }
    })
})
