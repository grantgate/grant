// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { GrantApiError, parseGrantContext, reportRunFinish, toRunResultStatus } from './run-callback.ts'

const context = {
    v: 1,
    runId: 'r1',
    runUrl: 'https://grant.example.com/runs/r1',
    callbackUrl: 'https://grant.example.com/api/v1/runs/r1',
    token: 'grant_run_secret'
} as const

describe('parseGrantContext', () => {
    it('reads the context the executor passed', () => {
        expect(parseGrantContext(JSON.stringify(context))).toEqual(context)
    })

    it.each([
        [undefined, 'is not set'],
        ['  ', 'is not set'],
        ['{', 'is not JSON'],
        [JSON.stringify({ ...context, v: 2 }), 'version 2 is not supported'],
        [JSON.stringify({ ...context, token: '' }), 'has no token'],
        [JSON.stringify({ ...context, callbackUrl: 'nope' }), 'invalid callbackUrl'],
        [JSON.stringify({ ...context, callbackUrl: 'file:///etc/passwd' }), 'must be an http(s) URL']
    ])('explains what is wrong with %j', (raw, message) => {
        expect(() => parseGrantContext(raw)).toThrow(message)
    })

    it('never puts the token in an error', () => {
        expect(() => parseGrantContext(JSON.stringify({ ...context, v: 'grant_run_secret' }))).toThrow(
            expect.objectContaining({ message: expect.not.stringContaining('grant_run_secret') })
        )
    })
})

describe('toRunResultStatus', () => {
    it("maps GitHub's job.status and Grant's names", () => {
        expect(
            ['success', 'failure', 'cancelled', 'Succeeded', 'failed', 'canceled'].map(toRunResultStatus)
        ).toEqual(['succeeded', 'failed', 'cancelled', 'succeeded', 'failed', 'cancelled'])
        for (const invalid of ['skipped', 'constructor', '__proto__']) {
            expect(toRunResultStatus(invalid)).toBeUndefined()
        }
    })
})

describe('reportRunFinish', () => {
    it('posts the result with the run token to the callback URL', async () => {
        const sent: Array<[string, RequestInit]> = []
        const run = await reportRunFinish(context, { status: 'succeeded', note: 'ok' }, async (url, init) => {
            sent.push([url, init])
            return Response.json({ run: { id: 'r1', number: 3, status: 'succeeded' } })
        })

        expect(run).toEqual({ id: 'r1', number: 3, status: 'succeeded' })
        expect(sent[0]?.[0]).toBe('https://grant.example.com/api/v1/runs/r1/finish')
        expect(sent[0]?.[1]).toMatchObject({
            method: 'POST',
            headers: { authorization: 'Bearer grant_run_secret' },
            body: JSON.stringify({ status: 'succeeded', note: 'ok' })
        })
    })

    it("turns Grant's problem documents and other failures into GrantApiError", async () => {
        const problem = async () =>
            Response.json(
                {
                    code: 'validation.failed',
                    detail: 'Fix the fields.',
                    errors: [{ pointer: '/status', message: 'Invalid option' }]
                },
                { status: 422 }
            )

        await expect(reportRunFinish(context, { status: 'failed' }, problem)).rejects.toEqual(
            new GrantApiError(422, 'validation.failed', 'Fix the fields. /status: Invalid option')
        )
        await expect(
            reportRunFinish(
                context,
                { status: 'failed' },
                async () => new Response('<html>', { status: 502 })
            )
        ).rejects.toMatchObject({ status: 502, code: 'http_error', message: 'Grant answered HTTP 502.' })
    })

    it('says so when something other than Grant answers 200', async () => {
        await expect(
            reportRunFinish(context, { status: 'failed' }, async () => new Response('<html>Sign in</html>'))
        ).rejects.toMatchObject({
            status: 200,
            code: 'unexpected_response',
            message: expect.stringContaining('not as Grant does')
        })
    })

    it('blames GRANT_CONTEXT, not the user, for a run token or URL it cannot use', async () => {
        const context = parseGrantContext(
            JSON.stringify({
                v: 1,
                runId: 'r1',
                runUrl: 'https://grant.acme.test/runs/r1',
                callbackUrl: 'https://grant.acme.test/api/v1/runs/r1',
                token: 'grant_run_ab cd'
            })
        )
        const never = async (): Promise<Response> => {
            throw new Error('must not be called')
        }

        await expect(reportRunFinish(context, { status: 'succeeded' }, never)).rejects.toMatchObject({
            code: 'grant_context.invalid',
            message: expect.stringContaining('Pass the grant_context input to this step unchanged.')
        })

        const down = async (): Promise<Response> => {
            throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') })
        }

        await expect(
            reportRunFinish({ ...context, token: 'grant_run_ok' }, { status: 'succeeded' }, down)
        ).rejects.toMatchObject({
            code: 'unreachable',
            message: expect.stringContaining("Check GRANT_CONTEXT's callbackUrl")
        })
    })
})
