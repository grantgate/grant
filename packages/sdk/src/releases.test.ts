// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { type FetchLike, GrantApiError } from './http.ts'
import { announceRelease, grantBaseUrl } from './releases.ts'

const TOKEN = 'grant_ci_supersecret'
const target = { baseUrl: 'https://grant.acme.test/', token: TOKEN, project: 'web app' }
const announced = {
    outcome: 'created',
    release: { id: 'r1', tag: 'v1.0.0', type: 'web', version: '1.0.0', status: 'ready', revision: 1 },
    warnings: []
}

describe('grantBaseUrl', () => {
    it('takes https, and http only to this machine', () => {
        expect(grantBaseUrl('https://grant.acme.test/')).toBe('https://grant.acme.test')
        expect(grantBaseUrl(' https://acme.test/grant/ ')).toBe('https://acme.test/grant')
        expect(grantBaseUrl('http://localhost:8080')).toBe('http://localhost:8080')
        expect(grantBaseUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080')
        // A bare ? or # passes as no query or fragment, and must not swallow the API path.
        expect(grantBaseUrl('https://grant.acme.test/?')).toBe('https://grant.acme.test')
        expect(grantBaseUrl('https://acme.test/grant#')).toBe('https://acme.test/grant')
    })

    it.each([
        [undefined, 'GRANT_URL is not set'],
        ['', 'GRANT_URL is not set'],
        ['grant.acme.test', 'GRANT_URL is not a URL'],
        ['http://grant.acme.test', 'must be an https:// URL'],
        ['ftp://grant.acme.test', 'must be an https:// URL'],
        ['https://user:pass@grant.acme.test', 'without credentials'],
        ['https://grant.acme.test/?x=1', 'without credentials, a query']
    ])('refuses %j', (raw, message) => {
        expect(() => grantBaseUrl(raw)).toThrow(message)
        expect(() => grantBaseUrl(raw)).toThrow(GrantApiError)
    })
})

describe('announceRelease', () => {
    it('posts the announcement to the project with the token', async () => {
        const seen: Array<{ url: string; init: RequestInit }> = []
        const fetch: FetchLike = async (url, init) => {
            seen.push({ url, init })
            return Response.json(announced, { status: 201 })
        }

        expect(await announceRelease(target, { tag: 'v1.0.0', attempt: 2 }, fetch)).toEqual(announced)
        expect(seen).toEqual([
            {
                url: 'https://grant.acme.test/api/v1/projects/web%20app/releases',
                init: expect.objectContaining({
                    method: 'POST',
                    headers: expect.objectContaining({ authorization: `Bearer ${TOKEN}` }),
                    body: JSON.stringify({ tag: 'v1.0.0', attempt: 2 })
                })
            }
        ])
    })

    it("turns Grant's problems into errors that say what to do, without the token", async () => {
        const fetch: FetchLike = async () =>
            Response.json(
                {
                    code: 'release.no_matching_type',
                    detail: 'nightly does not match any release type that takes releases from api.',
                    hint: 'Expected a tag like v*.'
                },
                { status: 422 }
            )
        const error = await announceRelease(target, { tag: 'nightly' }, fetch).catch((caught) => caught)

        expect(error).toEqual(
            new GrantApiError(
                422,
                'release.no_matching_type',
                'nightly does not match any release type that takes releases from api. Expected a tag like v*.'
            )
        )
        expect(String(error.message)).not.toContain(TOKEN)
    })

    it('says so when something other than Grant answers', async () => {
        for (const body of [
            '<html>sign in</html>',
            'null',
            '[]',
            JSON.stringify({ outcome: 'created' }),
            JSON.stringify({ outcome: 'created', release: { id: 'r1' }, warnings: [] }),
            JSON.stringify({ ...announced, warnings: [null] }),
            JSON.stringify({ ...announced, warnings: [{ field: 'x' }] }),
            JSON.stringify({ ...announced, release: { ...announced.release, revision: '1' } })
        ]) {
            const fetch: FetchLike = async () => new Response(body, { status: 200 })

            await expect(announceRelease(target, { tag: 'v1.0.0' }, fetch)).rejects.toMatchObject({
                code: 'unexpected_response',
                message: expect.stringContaining('not as Grant does')
            })
        }

        const proxy: FetchLike = async () => new Response('null', { status: 502 })
        await expect(announceRelease(target, { tag: 'v1.0.0' }, proxy)).rejects.toMatchObject({
            status: 502,
            code: 'http_error',
            message: 'Grant answered HTTP 502.'
        })
    })

    it('refuses a token no header can carry, without printing it', async () => {
        let called = false
        const fetch: FetchLike = async () => {
            called = true
            return Response.json(announced)
        }

        for (const token of ['grant_ci_ab\ncd', 'grant_ci_ab cd', '']) {
            const error = await announceRelease({ ...target, token }, { tag: 'v1.0.0' }, fetch).catch(
                (caught) => caught
            )

            expect(error).toMatchObject({
                code: 'usage',
                message: expect.stringContaining('exactly as Grant showed it')
            })
            expect(error.message).not.toContain('grant_ci_ab')
        }

        expect(called).toBe(false)
    })

    it('says where it could not reach Grant, and why, without the token', async () => {
        const down: FetchLike = async () => {
            throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND grant.acme.test') })
        }

        await expect(announceRelease(target, { tag: 'v1.0.0' }, down)).rejects.toMatchObject({
            code: 'unreachable',
            message:
                'Could not get an answer from Grant at https://grant.acme.test: getaddrinfo ENOTFOUND grant.acme.test. Check GRANT_URL and that this machine can reach it.'
        })

        // The connection drops after the headers, while the answer is read.
        const dropped: FetchLike = async () =>
            new Response(
                new ReadableStream({
                    start(controller) {
                        controller.error(new TypeError('terminated'))
                    }
                })
            )

        await expect(announceRelease(target, { tag: 'v1.0.0' }, dropped)).rejects.toMatchObject({
            code: 'unreachable',
            // The reason is the runtime's own words for the dropped stream.
            message: expect.stringMatching(
                /^Could not get an answer from Grant at https:\/\/grant\.acme\.test: .+\. Check GRANT_URL/
            )
        })

        const leaky: FetchLike = async () => {
            throw new Error(`bad header Bearer ${TOKEN}`)
        }
        const error = await announceRelease(target, { tag: 'v1.0.0' }, leaky).catch((caught) => caught)

        expect(error.message).toContain('bad header Bearer …')
        expect(error.message).not.toContain(TOKEN)
    })

    it('never sends the token to a URL it refuses', async () => {
        let called = false
        const fetch: FetchLike = async () => {
            called = true
            return Response.json(announced)
        }

        await expect(
            announceRelease({ ...target, baseUrl: 'http://grant.acme.test' }, { tag: 'v1.0.0' }, fetch)
        ).rejects.toMatchObject({ code: 'usage' })
        expect(called).toBe(false)
    })
})
