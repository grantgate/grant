// SPDX-License-Identifier: Apache-2.0
import type { FetchLike } from '@grantgate/sdk'
import { describe, expect, it } from 'vitest'
import { runCli } from './cli.ts'

const TOKEN = 'grant_run_supersecret'
const GRANT_CONTEXT = JSON.stringify({
    v: 1,
    runId: 'r1',
    runUrl: 'https://grant.example.com/runs/r1',
    callbackUrl: 'https://grant.example.com/api/v1/runs/r1',
    token: TOKEN
})

const slept: number[] = []

async function cli(args: string[], fetch?: FetchLike, env: Record<string, string> = { GRANT_CONTEXT }) {
    const out: string[] = []
    const err: string[] = []
    const code = await runCli(
        args,
        env,
        {
            out: (line) => out.push(line),
            err: (line) => err.push(line),
            sleep: async (ms) => {
                slept.push(ms)
            },
            ...(fetch && { fetch })
        },
        '1.2.3'
    )

    return { code, out: out.join('\n'), err: err.join('\n') }
}

const answering =
    (status: number, body: unknown, seen: Array<{ url: string; body: unknown }> = []): FetchLike =>
    async (url, init) => {
        seen.push({ url, body: JSON.parse(String(init.body)) })
        return Response.json(body, { status })
    }

describe('grant', () => {
    it('prints its version and help', async () => {
        expect(await cli(['--version'])).toMatchObject({ code: 0, out: '1.2.3' })
        expect((await cli([])).out).toContain('run finish --status <status>')
    })

    it('rejects unknown commands and options as usage errors', async () => {
        expect(await cli(['deploy'])).toMatchObject({
            code: 2,
            err: expect.stringContaining('Unknown command')
        })
        expect(await cli(['run', 'finish', '--bogus'])).toMatchObject({ code: 2 })
    })
})

describe('grant run finish', () => {
    it('reports the job status as a Grant result', async () => {
        const seen: Array<{ url: string; body: unknown }> = []
        const result = await cli(
            ['run', 'finish', '--status', 'success', '--note', 'Done', '--link', 'Logs=https://ci/1?a=b'],
            answering(200, { run: { id: 'r1', number: 4, status: 'succeeded' } }, seen)
        )

        expect(result).toEqual({ code: 0, out: 'Grant recorded run #4 as succeeded.', err: '' })
        expect(seen).toEqual([
            {
                url: 'https://grant.example.com/api/v1/runs/r1/finish',
                body: {
                    status: 'succeeded',
                    note: 'Done',
                    links: [{ label: 'Logs', url: 'https://ci/1?a=b' }]
                }
            }
        ])
    })

    it.each([
        [['run', 'finish'], '--status must be'],
        [['run', 'finish', '--status', 'skipped'], '--status must be'],
        [['run', 'finish', '--status', 'success', '--link', 'nolabel'], '--link takes <label>=<url>'],
        [['run', 'event'], 'needs --note or --link']
    ])('explains a usage error in %j', async (args, message) => {
        expect(await cli(args, answering(200, {}))).toMatchObject({
            code: 2,
            err: expect.stringContaining(message)
        })
    })

    it('fails the step when GRANT_CONTEXT is missing or Grant refuses the token', async () => {
        expect(await cli(['run', 'finish', '--status', 'success'], undefined, {})).toMatchObject({
            code: 1,
            err: expect.stringContaining('GRANT_CONTEXT is not set')
        })
        expect(
            await cli(
                ['run', 'finish', '--status', 'success'],
                answering(401, {
                    code: 'auth.unauthenticated',
                    detail: 'The run token is missing, wrong or expired.'
                })
            )
        ).toMatchObject({ code: 1, err: 'The run token is missing, wrong or expired.' })
    })

    it('does not fail the step when Grant already has a result', async () => {
        expect(
            await cli(
                ['run', 'finish', '--status', 'failure'],
                answering(409, { code: 'run.invalid_transition', detail: 'Run #4 is succeeded.' })
            )
        ).toMatchObject({ code: 0, err: 'Grant kept the earlier result: Run #4 is succeeded.' })
    })

    it('sends the result again while Grant says the run is changing', async () => {
        const answers = [503, 503, 200]
        const seen: unknown[] = []

        slept.length = 0
        const result = await cli(['run', 'finish', '--status', 'success'], async (_, init) => {
            seen.push(JSON.parse(String(init.body)))
            const status = answers.shift() ?? 200

            return status === 503
                ? Response.json({ code: 'run.busy', detail: 'Run #4 kept changing.' }, { status })
                : Response.json({ run: { id: 'r1', number: 4, status: 'succeeded' } })
        })

        expect(result).toMatchObject({ code: 0, out: 'Grant recorded run #4 as succeeded.' })
        expect(seen).toHaveLength(3)
        expect(slept).toEqual([1000, 2000])
    })

    it('fails the step when the run stays busy, so the result is not lost silently', async () => {
        const result = await cli(['run', 'finish', '--status', 'success'], async () =>
            Response.json({ code: 'run.busy', detail: 'Run #4 kept changing.' }, { status: 503 })
        )

        expect(result).toMatchObject({ code: 1, err: 'Run #4 kept changing.' })
    })

    it('fails the step on any other 409', async () => {
        expect(
            await cli(
                ['run', 'finish', '--status', 'success'],
                answering(409, { code: 'conflict', detail: 'Odd.' })
            )
        ).toMatchObject({ code: 1, err: 'Odd.' })
    })

    it('reports a network failure and never prints the token', async () => {
        const result = await cli(['run', 'finish', '--status', 'success'], async () => {
            throw new TypeError('fetch failed')
        })

        expect(result).toMatchObject({ code: 1, err: 'fetch failed' })
        expect(JSON.stringify(result)).not.toContain(TOKEN)
    })
})

describe('grant run event', () => {
    it('warns, without claiming a result was kept, when the run takes no more events', async () => {
        const result = await cli(
            ['run', 'event', '--note', 'late'],
            answering(409, {
                code: 'run.invalid_transition',
                detail: 'Run #4 is succeeded. It finished more than 15 minutes ago and takes no more events.'
            })
        )

        expect(result).toMatchObject({
            code: 0,
            err: 'Warning: Grant did not add the event: Run #4 is succeeded. It finished more than 15 minutes ago and takes no more events.'
        })
        expect(result.err).not.toContain('kept the earlier result')
    })

    it('adds a note', async () => {
        const seen: Array<{ url: string; body: unknown }> = []

        expect(
            await cli(
                ['run', 'event', '--note', 'Halfway'],
                answering(200, { run: { id: 'r1', number: 4, status: 'running' } }, seen)
            )
        ).toMatchObject({ code: 0, out: 'Grant added the event to run #4.' })
        expect(seen[0]).toEqual({
            url: 'https://grant.example.com/api/v1/runs/r1/events',
            body: { note: 'Halfway' }
        })
    })
})
