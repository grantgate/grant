// SPDX-License-Identifier: Apache-2.0
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, createApi, errorOf, pastClockSkew, retryUnlessRefused } from './api.ts'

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
                body: {},
                terms: { key: 'server.answered', values: { status: 500 } }
            })
        }
        expect(await errorOf(new Response('<html>', { status: 502 }))).toMatchObject({
            code: 'http.502',
            message: 'The server answered 502. Try again.',
            terms: { key: 'server.answered', values: { status: 502 } }
        })
        expect((await errorOf(json(500, { detail: 'The server wrote this.' }))).terms).toBeUndefined()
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

describe('createApi with an ETag a proxy changed or dropped', () => {
    it('marks the two ETag refusals with their words and the changed value', async () => {
        const missing = createApi(async () => new Response('{}', { status: 200 }))
        await expect(missing.draft('web')).rejects.toMatchObject({
            code: 'etag.missing',
            message: 'Grant answered without an ETag, so the draft cannot be changed safely.',
            terms: { key: 'etag.missing', hintKey: 'etag.hint' }
        })

        const changed = createApi(
            async () => new Response('{}', { status: 200, headers: { etag: '"changed-by-proxy"' } })
        )
        await expect(changed.draft('web')).rejects.toMatchObject({
            code: 'etag.missing',
            message:
                'A proxy changed Grant’s ETag ("changed-by-proxy"), so the draft cannot be changed safely.',
            terms: {
                key: 'etag.changed',
                values: { etag: '"changed-by-proxy"' },
                hintKey: 'etag.hint'
            }
        })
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

describe('pastClockSkew', () => {
    const behind = (retryAfter?: number) =>
        Object.assign(new ApiError(503, 'auth.clock_skew', 'The clocks differ.'), { retryAfter })
    const waited: number[] = []
    const wait = async (ms: number) => {
        waited.push(ms)
    }

    beforeEach(() => {
        waited.length = 0
    })

    it.each([
        ['the seconds the server asks for', 2, 2000],
        ['five seconds when it names none', undefined, 5000]
    ])('sends once more after %s', async (_what, retryAfter, ms) => {
        const send = vi.fn().mockRejectedValueOnce(behind(retryAfter)).mockResolvedValueOnce('taken')

        await expect(pastClockSkew(send, () => true, wait)).resolves.toBe('taken')

        expect(send).toHaveBeenCalledTimes(2)
        expect(waited).toEqual([ms])
    })

    it('sends nothing more for another refusal, or once no longer wanted', async () => {
        const refused = vi.fn().mockRejectedValue(new ApiError(403, 'auth.forbidden', 'No.'))
        await expect(pastClockSkew(refused, () => true, wait)).rejects.toThrow('No.')
        expect(refused).toHaveBeenCalledOnce()
        expect(waited).toEqual([])

        const left = vi.fn().mockRejectedValue(behind(1))
        await expect(pastClockSkew(left, () => false, wait)).rejects.toThrow('clocks differ')
        expect(left).toHaveBeenCalledOnce()
    })

    it('reads the wait from the answer, when it is a number of seconds', async () => {
        const answer = (after?: string) =>
            new Response('{}', { status: 503, headers: after === undefined ? {} : { 'retry-after': after } })

        expect((await errorOf(answer('5'))).retryAfter).toBe(5)
        expect((await errorOf(answer('soon'))).retryAfter).toBeUndefined()
        expect((await errorOf(answer())).retryAfter).toBeUndefined()
    })
})
