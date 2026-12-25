// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FetchLike } from '@grantgate/sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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
/** Both streams of the last command, in the order they were written. */
let printed: string[] = []

async function cli(args: string[], fetch?: FetchLike, env: Record<string, string> = { GRANT_CONTEXT }) {
    const out: string[] = []
    const err: string[] = []
    printed = []
    const code = await runCli(
        args,
        env,
        {
            out: (line) => printed.push(line) && out.push(line),
            err: (line) => printed.push(line) && err.push(line),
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

    it('rejects unknown status names before making a callback request', async () => {
        const seen: Array<{ url: string; body: unknown }> = []
        const result = await cli(['run', 'finish', '--status', ' Constructor '], answering(200, {}, seen))
        expect(result).toMatchObject({ code: 2, err: expect.stringContaining('--status must be') })
        expect(seen).toEqual([])
    })

    it.each<Record<string, string>>([{}, { GRANT_CONTEXT: 'not JSON' }])(
        'reports an invalid status before reading missing or malformed context: %j',
        async (env) => {
            const seen: Array<{ url: string; body: unknown }> = []
            const result = await cli(['run', 'finish', '--status', 'skipped'], answering(200, {}, seen), env)
            expect(result).toMatchObject({ code: 2, err: expect.stringContaining('--status must be') })
            expect(seen).toEqual([])
        }
    )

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

    it.each([
        'Run #4 is succeeded. Its result was already recorded, so this one was ignored.',
        'Run #4 is cancelled. It stays cancelled. What you reported is noted on it.'
    ])('does not fail the step when the run takes no result: %s', async (detail) => {
        expect(
            await cli(
                ['run', 'finish', '--status', 'failure'],
                answering(409, { code: 'run.invalid_transition', detail })
            )
        ).toMatchObject({ code: 0, err: `Grant did not end the run: ${detail}` })
    })

    it.each([
        ['finish', ['--status', 'success'], 'Grant recorded run #4 as succeeded.'],
        ['event', ['--note', 'Building'], 'Grant added the event to run #4.']
    ])('sends `run %s` again while Grant says the run is busy', async (command, args, out) => {
        const answers = [503, 503, 200]
        const seen: unknown[] = []

        slept.length = 0
        const result = await cli(['run', command, ...args], async (_, init) => {
            seen.push(JSON.parse(String(init.body)))
            const status = answers.shift() ?? 200

            return status === 503
                ? Response.json({ code: 'run.busy', detail: 'Run #4 kept changing.' }, { status })
                : Response.json({ run: { id: 'r1', number: 4, status: 'succeeded' } })
        })

        expect(result).toMatchObject({ code: 0, out })
        expect(seen).toHaveLength(3)
        expect(slept).toEqual([1000, 2000])
    })

    it.each([
        ['finish', ['--status', 'success']],
        ['event', ['--note', 'Building']]
    ])('fails `run %s` when the run stays busy, so it is not lost silently', async (command, args) => {
        let sent = 0
        const result = await cli(['run', command, ...args], async () => {
            sent++
            return Response.json({ code: 'run.busy', detail: 'Run #4 kept changing.' }, { status: 503 })
        })

        expect(result).toMatchObject({ code: 1, err: 'Run #4 kept changing.' })
        expect(sent).toBe(4)
    })

    it.each([
        ['as long as the refusal asks', { 'retry-after': '7' }, 7000],
        ['no longer than a minute', { 'retry-after': '3600' }, 60_000],
        ['a minute where none is asked for', {}, 60_000],
        ['a minute where a date is given', { 'retry-after': 'Fri, 25 Dec 2026 08:00:00 GMT' }, 60_000]
    ])('sends a result again after a 429, waiting %s', async (_how, headers, waited) => {
        let sent = 0

        slept.length = 0
        const result = await cli(['run', 'finish', '--status', 'success'], async () =>
            sent++ === 0
                ? Response.json({ code: 'rate_limited', detail: 'Too many.' }, { status: 429, headers })
                : Response.json({ run: { id: 'r1', number: 4, status: 'succeeded' } })
        )

        expect(result).toMatchObject({ code: 0, out: 'Grant recorded run #4 as succeeded.' })
        expect(sent).toBe(2)
        expect(slept).toEqual([waited])
    })

    it.each([
        ['finish', ['--status', 'success']],
        ['event', ['--note', 'Building']]
    ])(
        'sends `run %s` once where its token is refused, however long it is told to wait',
        async (command, args) => {
            let sent = 0

            slept.length = 0
            const result = await cli(['run', command, ...args], async () => {
                sent++
                return Response.json(
                    { code: 'auth.too_many_refusals', detail: 'The run token was refused.' },
                    { status: 429, headers: { 'retry-after': '60' } }
                )
            })

            expect(result).toMatchObject({ code: 1, err: 'The run token was refused.' })
            expect(sent).toBe(1)
            expect(slept).toEqual([])
        }
    )

    it('fails the step when 429 is all it gets, such as from a proxy, after four attempts', async () => {
        let sent = 0

        slept.length = 0
        const result = await cli(['run', 'event', '--note', 'Building'], async () => {
            sent++
            return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '1' } })
        })

        expect(result).toMatchObject({ code: 1, err: 'Grant answered HTTP 429.' })
        expect(sent).toBe(4)
        expect(slept).toEqual([1000, 1000, 1000])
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

        expect(result).toMatchObject({
            code: 1,
            err: "Could not get an answer from Grant at https://grant.example.com: fetch failed. Check GRANT_CONTEXT's callbackUrl and that this machine can reach it."
        })
        expect(JSON.stringify(result)).not.toContain(TOKEN)
    })
})

describe('grant run event', () => {
    it('warns that the event was not added when the run takes no more events', async () => {
        const result = await cli(
            ['run', 'event', '--note', 'late'],
            answering(409, {
                code: 'run.invalid_transition',
                detail: 'Run #4 finished more than 15 minutes ago and takes no more events.'
            })
        )

        expect(result).toMatchObject({
            code: 0,
            err: 'Warning: Grant did not add the event: Run #4 finished more than 15 minutes ago and takes no more events.'
        })
        expect(result.err).not.toContain('did not end the run')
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

describe('grant release announce', () => {
    const CI_TOKEN = 'grant_ci_supersecret'
    const env = { GRANT_URL: 'https://grant.example.com', GRANT_TOKEN: CI_TOKEN, GRANT_PROJECT: 'web' }
    const github = {
        ...env,
        GITHUB_ACTIONS: 'true',
        GITHUB_REF_TYPE: 'tag',
        GITHUB_REF_NAME: 'v1.2.3',
        GITHUB_REF: 'refs/tags/v1.2.3',
        GITHUB_SHA: 'a'.repeat(40),
        GITHUB_RUN_ATTEMPT: '2',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'acme/web',
        GITHUB_RUN_ID: '42'
    }
    const announced = (outcome: string, release: Record<string, unknown> = {}, warnings: unknown[] = []) => ({
        outcome,
        release: {
            id: 'r1',
            tag: 'v1.2.3',
            type: 'web',
            version: '1.2.3',
            status: 'ready',
            revision: 1,
            ...release
        },
        warnings
    })

    it('announces with what GitHub Actions says about the run', async () => {
        const seen: Array<{ url: string; body: unknown }> = []
        const result = await cli(['release', 'announce'], answering(201, announced('created'), seen), github)

        expect(result).toMatchObject({ code: 0, out: 'Grant announced v1.2.3 (web 1.2.3, ready).' })
        expect(seen).toEqual([
            {
                url: 'https://grant.example.com/api/v1/projects/web/releases',
                body: {
                    tag: 'v1.2.3',
                    commit: 'a'.repeat(40),
                    ref: 'refs/tags/v1.2.3',
                    url: 'https://github.com/acme/web/actions/runs/42'
                }
            }
        ])
    })

    it('takes its options over the run, and fields as key=value', async () => {
        const seen: Array<{ url: string; body: unknown }> = []
        const result = await cli(
            [
                'release',
                'announce',
                '--project',
                'shop',
                '--tag',
                'v2.0.0',
                '--type',
                'web',
                '--commit',
                'b'.repeat(7),
                '--ref',
                'main',
                '--status',
                'building',
                '--url',
                'https://ci.example.com/1',
                '--attempt',
                '3',
                '--field',
                'image=registry.example.com/web:2.0.0',
                '--field',
                'notes=a=b',
                '--author',
                'Ann Lee=3',
                '--author',
                ' Bo ',
                '--change',
                'Fix the cart',
                '--change',
                'Bump',
                '--build-url',
                'https://ci.example.com/runs/1'
            ],
            answering(201, announced('created', { status: 'building' }), seen),
            github
        )

        expect(result.code).toBe(0)
        expect(seen[0]).toEqual({
            url: 'https://grant.example.com/api/v1/projects/shop/releases',
            body: {
                tag: 'v2.0.0',
                type: 'web',
                commit: 'b'.repeat(7),
                ref: 'main',
                url: 'https://ci.example.com/1',
                status: 'building',
                attempt: 3,
                fields: { image: 'registry.example.com/web:2.0.0', notes: 'a=b' },
                authors: [{ name: 'Ann Lee', commits: 3 }, { name: 'Bo' }],
                changes: [{ message: 'Fix the cart' }, { message: 'Bump' }],
                buildUrl: 'https://ci.example.com/runs/1'
            }
        })
    })

    it("takes the run's commit and ref only for the tag the run pushed", async () => {
        const seen: Array<{ url: string; body: unknown }> = []
        const fetch = answering(201, announced('created'), seen)

        await cli(['release', 'announce', '--tag', 'v1.2.3'], fetch, github)
        await cli(['release', 'announce', '--tag', 'v1.0.0'], fetch, github)
        await cli(['release', 'announce', '--tag', 'v1.0.0'], fetch, { ...github, GITHUB_REF_TYPE: 'branch' })

        expect(seen.map((call) => call.body)).toEqual([
            {
                tag: 'v1.2.3',
                commit: 'a'.repeat(40),
                ref: 'refs/tags/v1.2.3',
                url: 'https://github.com/acme/web/actions/runs/42'
            },
            // Another tag's build ran elsewhere: neither its commit nor this run's page is the tag's.
            { tag: 'v1.0.0' },
            { tag: 'v1.0.0' }
        ])
    })

    it('leaves out a run page Grant would refuse, and an attempt nobody asked for', async () => {
        const seen: Array<{ url: string; body: unknown }> = []
        const result = await cli(['release', 'announce'], answering(201, announced('created'), seen), {
            ...github,
            GITHUB_SERVER_URL: 'http://git.internal',
            GITHUB_RUN_ATTEMPT: ''
        })

        expect(result.code).toBe(0)
        expect(seen[0]?.body).toEqual({ tag: 'v1.2.3', commit: 'a'.repeat(40), ref: 'refs/tags/v1.2.3' })
    })

    it("refuses another command's options instead of dropping them", async () => {
        const never: FetchLike = async () => {
            throw new Error('must not be called')
        }

        expect(
            await cli(['release', 'announce', '--tag', 'v1', '--link', 'docs=https://x.test'], never, env)
        ).toMatchObject({ code: 2, err: 'release announce does not take --link. Run "grant --help".' })
        expect(
            await cli(['run', 'finish', '--status', 'success', '--tag', 'v1', '--field', 'a=b'], never)
        ).toMatchObject({ code: 2, err: 'run finish does not take --tag, --field. Run "grant --help".' })
        expect((await cli(['run', 'event', '--note', 'n', '--status', 'success'], never)).code).toBe(2)
    })

    it('shows an outcome a newer Grant added as it is', async () => {
        const result = await cli(
            ['release', 'announce', '--tag', 'v1.2.3'],
            answering(200, announced('ignored')),
            env
        )

        expect(result.out).toBe('Grant ignored v1.2.3 (web 1.2.3, ready).')
    })

    it('puts --set values where a field reads them, and keeps the options their own keys', async () => {
        const seen: Array<{ url: string; body: unknown }> = []
        const never: FetchLike = async () => {
            throw new Error('must not be called')
        }
        const result = await cli(
            [
                'release',
                'announce',
                '--tag',
                'v1',
                '--set',
                'artifact.url=https://cdn.example.com/a.tgz',
                '--set',
                'artifact.size=12',
                '--set',
                'notes=a=b'
            ],
            answering(201, announced('created'), seen),
            env
        )

        expect(result.code).toBe(0)
        expect(seen[0]?.body).toEqual({
            artifact: { url: 'https://cdn.example.com/a.tgz', size: '12' },
            notes: 'a=b',
            tag: 'v1'
        })

        const refused: Array<[string[], string]> = [
            [['--set', 'tag=v2'], 'Set tag with --tag, not --set.'],
            [['--set', 'fields.image=x'], 'Set fields with --field <key>=<value>, not --set fields.image.'],
            [['--set', 'a..b=x'], '--set takes <path>=<value>'],
            [['--set', '=x'], '--set takes <path>=<value>'],
            [['--set', 'a.__proto__.b=x'], '--set cannot use __proto__ in a path.'],
            [['--set', 'a=1', '--set', 'a=2'], '--set a is given twice.'],
            [['--set', 'a=1', '--set', 'a.b=2'], '--set a is given twice.'],
            [['--set', 'a.b=1', '--set', 'a=2'], '--set a is given twice.'],
            [['--field', '__proto__=x'], '--field __proto__ cannot be a field key.'],
            [['--set', 'authors=Ann'], 'Set authors with --author <name>[=<commits>], not --set.'],
            [['--set', 'changes=x'], 'Set changes with --change <message>, not --set.'],
            [['--set', 'buildUrl=x'], 'Set buildUrl with --build-url <url>, not --set.'],
            [['--author', '=3'], '--author takes <name> or <name>=<commits>'],
            // Only the first line of a message is kept: a list given as one value would be one change.
            [['--change', 'Fix the cart\nBump'], '--change takes one change on one line: repeat --change'],
            [['--change', 'Fix\rBump'], '--change takes one change on one line'],
            [['--author', 'Ann=many'], '--author takes <name> or <name>=<commits>'],
            [['--author', 'Ann=12345678'], '--author takes <name> or <name>=<commits>'],
            [['--author', 'Ann=1', '--author', 'Ann'], '--author Ann is given twice'],
            [['--attempt', '2147483648'], '--attempt must be a whole number from 1 to 2147483647']
        ]

        for (const [args, message] of refused) {
            expect(
                await cli(['release', 'announce', '--tag', 'v1', ...args], never, env),
                message
            ).toMatchObject({
                code: 2,
                err: expect.stringContaining(message)
            })
        }

        expect(
            (
                await cli(
                    ['release', 'announce', '--tag', 'v1', '--attempt', '2147483647'],
                    answering(201, announced('created'), seen),
                    env
                )
            ).code
        ).toBe(0)
    })

    it('reads nothing from the run outside GitHub Actions', async () => {
        const seen: Array<{ url: string; body: unknown }> = []
        const { GITHUB_ACTIONS: _, ...elsewhere } = github

        expect((await cli(['release', 'announce'], answering(201, {}, seen), elsewhere)).code).toBe(2)
        expect(seen).toEqual([])
        await cli(
            ['release', 'announce', '--tag', 'v1.2.3'],
            answering(201, announced('created'), seen),
            elsewhere
        )
        expect(seen[0]?.body).toEqual({ tag: 'v1.2.3' })
    })

    it('says what is missing or wrong before it sends anything', async () => {
        const never: FetchLike = async () => {
            throw new Error('must not be called')
        }
        const cases: Array<[string[], Record<string, string>, string]> = [
            [['release', 'announce'], env, 'needs --tag'],
            [['release', 'announce', '--tag', 'v1'], { ...env, GRANT_PROJECT: '' }, 'needs --project'],
            [['release', 'announce', '--tag', 'v1'], { ...env, GRANT_TOKEN: '' }, 'GRANT_TOKEN is not set'],
            [
                ['release', 'announce', '--tag', 'v1'],
                { ...env, GRANT_URL: 'http://grant.example.com' },
                'https://'
            ],
            [['release', 'announce', '--tag', 'v1', '--status', 'shipped'], env, '--status must be'],
            [['release', 'announce', '--tag', 'v1', '--attempt', '0'], env, '--attempt must be'],
            [['release', 'announce', '--tag', 'v1', '--attempt', '1.5'], env, '--attempt must be'],
            [['release', 'announce', '--tag', 'v1', '--field', 'image'], env, '--field takes <key>=<value>'],
            [['release', 'announce', '--tag', 'v1', '--field', 'a=1', '--field', 'a=2'], env, 'given twice']
        ]

        for (const [args, environment, message] of cases) {
            const result = await cli(args, never, environment)

            expect(result, message).toMatchObject({ code: 2, err: expect.stringContaining(message) })
            expect(result.err).not.toContain(CI_TOKEN)
        }
    })

    it("prints Grant's warnings, and what it did to a release it already had", async () => {
        const warned = await cli(
            ['release', 'announce', '--tag', 'v1.2.3'],
            answering(
                200,
                announced('reannounced', { revision: 2 }, [{ field: 'imag', message: 'imag is not a field' }])
            ),
            env
        )

        expect(warned).toEqual({
            code: 0,
            out: 'Grant re-announced v1.2.3 (web 1.2.3, ready) as revision 2.',
            err: 'Warning: imag is not a field.'
        })
        expect(
            (
                await cli(
                    ['release', 'announce', '--tag', 'v1.2.3'],
                    answering(200, announced('unchanged')),
                    env
                )
            ).out
        ).toBe('Grant already had v1.2.3 (web 1.2.3, ready).')
    })

    it('fails the step when Grant refuses, saying why and how to fix it', async () => {
        const result = await cli(
            ['release', 'announce', '--tag', 'nightly'],
            answering(422, {
                code: 'release.no_matching_type',
                detail: 'nightly does not match any release type that takes releases from api.',
                hint: 'Expected a tag like v*.'
            }),
            env
        )

        expect(result).toMatchObject({
            code: 1,
            err: 'nightly does not match any release type that takes releases from api. Expected a tag like v*.'
        })
    })

    it('sends the announcement again while another request is writing the release', async () => {
        slept.length = 0
        let calls = 0
        const fetch: FetchLike = async () => {
            calls += 1
            return calls < 3
                ? Response.json({ code: 'release.contended', detail: 'busy' }, { status: 503 })
                : Response.json(announced('created'), { status: 201 })
        }

        expect((await cli(['release', 'announce', '--tag', 'v1.2.3'], fetch, env)).code).toBe(0)
        expect(slept).toEqual([1000, 2000])

        const busy: FetchLike = async () =>
            Response.json({ code: 'release.contended', detail: 'busy' }, { status: 503 })
        expect((await cli(['release', 'announce', '--tag', 'v1.2.3'], busy, env)).code).toBe(1)
    })
})

describe('the run context in GitHub Actions', () => {
    let dir: string
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'grant-cli-'))
    })
    afterAll(() => rmSync(dir, { recursive: true, force: true }))

    let files = 0
    /** An environment as the runner gives it, with `event` as the file it wrote. */
    const runner = (event: unknown, env: Record<string, string> = {}) => {
        const path = join(dir, `event-${++files}.json`)
        writeFileSync(path, typeof event === 'string' ? event : JSON.stringify(event))
        return { GITHUB_ACTIONS: 'true', GITHUB_EVENT_PATH: path, ...env }
    }
    const started = { inputs: { grant_context: GRANT_CONTEXT } }
    const finish = ['run', 'finish', '--status', 'success']
    const recorded = (seen: Array<{ url: string; body: unknown }>) =>
        answering(200, { run: { id: 'r1', number: 4, status: 'succeeded' } }, seen)

    it.each([
        ['run finish', finish],
        ['run event', ['run', 'event', '--note', 'Half way']]
    ])('%s reads it from the event file, and masks the token on stderr first', async (_case, args) => {
        const seen: Array<{ url: string; body: unknown }> = []

        const result = await cli(args, recorded(seen), runner(started))

        expect(result.code).toBe(0)
        expect(printed).toEqual([`::add-mask::${TOKEN}`, expect.stringContaining('run #4')])
        // What keeps the result keeps no token.
        expect(result.err).toBe(`::add-mask::${TOKEN}`)
        expect(result.out).not.toContain(TOKEN)
        expect(seen[0]?.url).toContain('https://grant.example.com/api/v1/runs/r1/')
    })

    it('takes GRANT_CONTEXT first, and masks its token too', async () => {
        const seen: Array<{ url: string; body: unknown }> = []
        const other = GRANT_CONTEXT.replaceAll('r1', 'r2').replace(TOKEN, 'grant_run_other')

        const result = await cli(finish, recorded(seen), runner(started, { GRANT_CONTEXT: other }))

        expect(result.err).toBe('::add-mask::grant_run_other')
        expect(seen[0]?.url).toBe('https://grant.example.com/api/v1/runs/r2/finish')
    })

    it('prints no command outside GitHub Actions, where it would show the token', async () => {
        const event = runner(started)

        const without: Record<string, string>[] = [
            { GRANT_CONTEXT },
            { GITHUB_EVENT_PATH: event.GITHUB_EVENT_PATH }
        ]

        for (const env of without) {
            const result = await cli(finish, recorded([]), env)
            expect(result).toMatchObject({ code: 0, out: 'Grant recorded run #4 as succeeded.' })
        }
    })

    it('keeps a token with a line break inside one command', async () => {
        const context = JSON.stringify({ ...JSON.parse(GRANT_CONTEXT), token: 'a%\n::error::b\r' })

        const result = await cli(finish, recorded([]), runner({ inputs: { grant_context: context } }))

        expect(result.err.split('\n')[0]).toBe('::add-mask::a%25%0A::error::b%0D')
    })

    it.each<[string, unknown, string]>([
        ['is not JSON', `{"inputs": {"grant_context": "${TOKEN}"`, 'is not JSON'],
        ['has no such input', { inputs: { other: TOKEN } }, 'has no grant_context input'],
        ['has no inputs', { ref: TOKEN }, 'has no grant_context input'],
        [
            'holds something else there',
            { inputs: { grant_context: { token: TOKEN } } },
            'has no grant_context'
        ],
        ['is null', 'null', 'has no grant_context input']
    ])('says what to do when the event %s, with nothing read from it', async (_case, event, why) => {
        const result = await cli(finish, undefined, runner(event))

        expect(result).toMatchObject({ code: 1, out: '', err: expect.stringContaining(why) })
        expect(result.err).toContain('GRANT_CONTEXT')
        expect(result.err).not.toContain(TOKEN)
    })

    it('says what to do when the event file cannot be read', async () => {
        const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_PATH: join(dir, 'gone.json') }

        expect(await cli(finish, undefined, env)).toMatchObject({
            code: 1,
            out: '',
            err: expect.stringMatching(
                /^GRANT_CONTEXT is not set, and the event file at GITHUB_EVENT_PATH cannot be read \(ENOENT\)\. Declare grant_context under on\.workflow_dispatch\.inputs/
            )
        })
    })

    it.each<[string, () => Record<string, string>]>([
        ['no variable and no event file', () => ({})],
        ['an event without the input', () => runner({ inputs: {} })]
    ])('offers the env only with a step that masks the token first, given %s', async (_case, env) => {
        const { err } = await cli(finish, undefined, env())

        expect(err).toContain('on.workflow_dispatch.inputs')
        expect(err).toMatch(
            /env GRANT_CONTEXT instead, first mask its token with ::add-mask:: in an earlier step/
        )
    })

    it('says so when the input is no run context', async () => {
        const result = await cli(finish, undefined, runner({ inputs: { grant_context: 'nope' } }))

        expect(result).toMatchObject({ code: 1, out: '', err: expect.stringContaining('is not JSON') })
    })
})
