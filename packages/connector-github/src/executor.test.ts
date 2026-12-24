// SPDX-License-Identifier: Apache-2.0
import {
    ConnectorError,
    type DispatchRequest,
    type Executor,
    type GrantContext
} from '@grantgate/connector-sdk'
import {
    createTestContext,
    decodeJwtClaims,
    type FakeGitHub,
    fakeGitHub,
    type TestContext
} from '@grantgate/connector-sdk/testing'
import { beforeEach, describe, expect, it } from 'vitest'
import { github } from './index.ts'

const RUN_ID = '0193d1f2-7a00-7000-8000-00000000c0de'
const TOKEN = 'grant_run_secretsecretsecret'

let fake: FakeGitHub
let ctx: TestContext
let executor: Executor

const runName = (inputs: Record<string, string>) =>
    `Deploy · grant:${(JSON.parse(inputs.grant_context ?? '{}') as { runId?: string }).runId}`

async function setup(
    options: {
        returnRunDetails?: boolean
        rejectsRunDetailsKey?: boolean
        privateKey?: 'pkcs1' | 'pkcs8'
    } = {}
) {
    const now = new Date('2026-12-07T08:00:00Z')

    ctx = createTestContext({ now })
    fake = await fakeGitHub({
        now: () => ctx.clock.now(),
        ...(options.returnRunDetails !== undefined && { returnRunDetails: options.returnRunDetails }),
        ...(options.rejectsRunDetailsKey && { rejectsRunDetailsKey: true }),
        repos: {
            'acme/app': {
                installationId: 41,
                workflows: {
                    'deploy.yml': { inputs: ['release_tag', 'grant_context'], runName },
                    'bare.yml': { inputs: ['release_tag'] },
                    'strict.yml': { inputs: ['release_tag', 'grant_context', 'env'], required: ['env'] }
                }
            },
            'acme/other': { installationId: 77, workflows: { 'deploy.yml': {} } }
        }
    })
    ctx = createTestContext({
        now,
        fakes: [fake],
        connection: { kind: 'github', config: { apiUrl: fake.url, clientId: fake.clientId } },
        secrets: {
            PRIVATE_KEY: options.privateKey === 'pkcs8' ? fake.privateKeyPem : fake.privateKeyPkcs1Pem,
            WEBHOOK_SECRET: 'whsec'
        }
    })
    executor = github.create(ctx).executors?.['github.workflow_dispatch'] as Executor
}

function request(config: Record<string, unknown> = {}, values: Record<string, string> = {}): DispatchRequest {
    return {
        run: {
            id: RUN_ID,
            number: 7,
            url: `https://grant.example.com/runs/${RUN_ID}`,
            actor: { id: 'u1', label: 'alice@example.com' },
            source: 'web'
        },
        release: { tag: 'v1.4.2' },
        action: { id: 'deploy', label: 'Deploy' },
        config: { repo: 'acme/app', workflow: 'deploy.yml', ref: 'main', ...config },
        mapping: { kind: 'inputs', values: { release_tag: 'v1.4.2', ...values } },
        grantContext: {
            v: 1,
            runId: RUN_ID,
            runUrl: `https://grant.example.com/runs/${RUN_ID}`,
            callbackUrl: `https://grant.example.com/api/v1/runs/${RUN_ID}`,
            token: TOKEN
        },
        idempotencyKey: RUN_ID
    }
}

const requests = () => ctx.http.recorder.requests
const dispatchError = async (promise: Promise<unknown>) => {
    try {
        await promise
    } catch (error) {
        return error as { code: string; message: string; options: Record<string, unknown> }
    }

    throw new Error('expected the dispatch to fail')
}

beforeEach(() => setup())

describe('dispatch', () => {
    it('starts the workflow with grant_context and returns the run GitHub reports', async () => {
        const result = await executor.dispatch(request())
        const [run] = fake.runs

        expect(result).toEqual({
            externalRef: { id: String(run?.id), url: run?.htmlUrl, data: { repo: 'acme/app' } },
            state: { repo: 'acme/app', workflow: 'deploy.yml' }
        })
        expect(run?.ref).toBe('main')
        expect(run?.inputs.release_tag).toBe('v1.4.2')
        expect(JSON.parse(run?.inputs.grant_context ?? '')).toEqual(request().grantContext)
        expect(run?.displayTitle).toBe(`Deploy · grant:${RUN_ID}`)

        const [installation, token, dispatch] = requests()

        expect(installation?.url).toBe(`${fake.url}/repos/acme/app/installation`)
        expect(decodeJwtClaims(installation?.headers.authorization?.slice(7) ?? '')).toEqual({
            iss: fake.clientId,
            iat: Date.parse('2026-12-07T08:00:00Z') / 1000 - 60,
            exp: Date.parse('2026-12-07T08:00:00Z') / 1000 + 540
        })
        expect(JSON.parse(token?.body ?? '')).toEqual({
            repositories: ['app'],
            permissions: { actions: 'write' }
        })
        expect(JSON.parse(dispatch?.body ?? '')).toMatchObject({ ref: 'main', return_run_details: true })
        expect(dispatch?.operation).toBe('dispatch')
        expect(dispatch?.headers).toMatchObject({
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28'
        })
    })

    it('reads a PKCS#8 key as well as the PKCS#1 key GitHub downloads', async () => {
        await setup({ privateKey: 'pkcs8' })

        await expect(executor.dispatch(request())).resolves.toHaveProperty('externalRef')
    })

    it('reuses the App JWT, installation and token until they expire', async () => {
        await executor.dispatch(request())
        await executor.dispatch(request())
        expect(fake.counts).toMatchObject({ installation: 1, token: 1, dispatch: 2 })

        ctx.clock.advance(56 * 60_000)
        await executor.dispatch(request())
        expect(fake.counts).toMatchObject({ installation: 1, token: 2, dispatch: 3 })
    })

    it('sends the private key and run token only where they belong', async () => {
        await executor.dispatch(request())

        const key = fake.privateKeyPkcs1Pem.split('\n')[1] as string

        for (const sent of requests()) {
            expect(JSON.stringify(sent)).not.toContain(key)
        }

        // The run token travels only inside grant_context, to GitHub, as the workflow needs it.
        expect(
            requests()
                .filter((sent) => sent.body.includes(TOKEN))
                .map((sent) => sent.operation)
        ).toEqual(['dispatch'])
        expect(JSON.stringify(ctx.logs)).not.toContain(TOKEN)
    })

    it('asks for correlation when GitHub answers 204 without run details', async () => {
        await setup({ returnRunDetails: false })

        expect(await executor.dispatch(request())).toEqual({
            needsCorrelation: true,
            state: { repo: 'acme/app', workflow: 'deploy.yml' }
        })
    })

    it('falls back to correlation on a server that refuses return_run_details, and remembers it', async () => {
        await setup({ rejectsRunDetailsKey: true })

        expect(await executor.dispatch(request())).toEqual({
            needsCorrelation: true,
            state: { repo: 'acme/app', workflow: 'deploy.yml' }
        })
        expect(fake.runs).toHaveLength(1)

        await executor.dispatch(request())
        const dispatches = requests().filter((sent) => sent.operation === 'dispatch')

        expect(dispatches.map((sent) => 'return_run_details' in JSON.parse(sent.body))).toEqual([
            true,
            false,
            false
        ])
        expect(fake.runs).toHaveLength(2)
    })

    it.each(['accepted', 'unsupported'] as const)(
        'keeps the dispatch result when the %s compatibility write fails',
        async (kind) => {
            await setup(kind === 'accepted' ? { returnRunDetails: false } : { rejectsRunDetailsKey: true })
            const set = ctx.kv.set.bind(ctx.kv)
            const privateDetail = 'private-cache-endpoint'
            const wrapped = github.create({
                ...ctx,
                kv: {
                    ...ctx.kv,
                    async set(key, value, ttlSeconds) {
                        if (key.endsWith(':no-run-details')) throw new Error(privateDetail)
                        await set(key, value, ttlSeconds)
                    }
                }
            }).executors?.['github.workflow_dispatch'] as Executor
            expect(await wrapped.dispatch(request())).toMatchObject({ needsCorrelation: true })
            expect(fake.runs).toHaveLength(1)
            expect(requests().filter((entry) => entry.operation === 'dispatch')).toHaveLength(
                kind === 'accepted' ? 1 : 2
            )
            expect(
                ctx.logs.filter((line) => line.level === 'warn' && line.message.includes('compatibility'))
            ).toHaveLength(1)
            expect(JSON.stringify(ctx.logs)).not.toContain(privateDetail)
        }
    )

    it.each(['throw', 'reject'] as const)(
        'preserves accepted dispatch when the cache fails and the logger can %s',
        async (mode) => {
            await setup({ returnRunDetails: false })
            const set = ctx.kv.set.bind(ctx.kv)
            const wrapped = github.create({
                ...ctx,
                log: {
                    ...ctx.log,
                    warn() {
                        const error = new Error('test logger is unavailable')
                        if (mode === 'reject') return Promise.reject(error)
                        throw error
                    }
                },
                kv: {
                    ...ctx.kv,
                    async set(key, value, ttlSeconds) {
                        if (key.endsWith(':no-run-details')) throw new Error('test cache is unavailable')
                        await set(key, value, ttlSeconds)
                    }
                }
            }).executors?.['github.workflow_dispatch'] as Executor
            expect(await wrapped.dispatch(request())).toMatchObject({ needsCorrelation: true })
            expect(fake.runs).toHaveLength(1)
        }
    )

    it('accepts a legacy key rejection without trailing punctuation', async () => {
        fake.failNext('dispatch', {
            status: 422,
            body: { message: 'Invalid request.\n\n"return_run_details" is not a permitted key' }
        })
        expect(await executor.dispatch(request())).toMatchObject({ needsCorrelation: true })
        expect(
            requests()
                .filter((entry) => entry.operation === 'dispatch')
                .map((entry) => Object.hasOwn(JSON.parse(entry.body), 'return_run_details'))
        ).toEqual([true, false])
    })

    it('does not resubmit a dispatch that already omitted run details', async () => {
        await setup({ rejectsRunDetailsKey: true })
        await executor.dispatch(request())
        const before = requests().filter((entry) => entry.operation === 'dispatch').length
        fake.failNext('dispatch', {
            status: 422,
            body: { message: 'Invalid request.\n\n"return_run_details" is not a permitted key.' }
        })
        expect(await dispatchError(executor.dispatch(request()))).toMatchObject({ code: 'invalid_request' })
        expect(requests().filter((entry) => entry.operation === 'dispatch')).toHaveLength(before + 1)
        expect(JSON.parse(requests().at(-1)?.body ?? '{}')).not.toHaveProperty('return_run_details')
    })

    it.each([
        { message: 'return_run_details must be a boolean.' },
        { message: 'Validation failed.', detail: '"return_run_details" is not a permitted key.' },
        { message: 'Ref return_run_details could not be found.' }
    ])('does not retry or cache a 422 that does not reject the key itself: %j', async (body) => {
        fake.failNext('dispatch', { status: 422, body })
        expect(await dispatchError(executor.dispatch(request()))).toMatchObject({ code: 'invalid_request' })
        expect(requests().filter((entry) => entry.operation === 'dispatch')).toHaveLength(1)
        await executor.dispatch(request())
        expect(JSON.parse(requests().at(-1)?.body ?? '{}')).toHaveProperty('return_run_details', true)
    })

    it('refuses, before anything starts, a run it could not find without run details or a marker', async () => {
        await setup({ rejectsRunDetailsKey: true })
        const noMarker = request({ workflow: 'bare.yml', includeGrantContext: false })

        // The old server refuses the key; without grant_context there is no marker to correlate on.
        const error = await dispatchError(executor.dispatch({ ...noMarker, resultMode: 'provider_status' }))

        expect(error).toMatchObject({ code: 'invalid_request', options: { sentToProvider: 'no' } })
        expect(error.options.hint).toMatch(/includeGrantContext/)
        expect(fake.runs).toEqual([])

        // Known now: refused without even trying.
        await dispatchError(executor.dispatch({ ...noMarker, resultMode: 'manual' }))
        expect(requests().filter((sent) => sent.operation === 'dispatch')).toHaveLength(1)

        // fire_and_forget needs no correlation, so it still goes out.
        expect(await executor.dispatch({ ...noMarker, resultMode: 'fire_and_forget' })).toMatchObject({
            needsCorrelation: true
        })
        expect(fake.runs).toHaveLength(1)
    })

    it('stops asking a server for run details once it answered 204 without them', async () => {
        await setup({ returnRunDetails: false })

        await executor.dispatch(request())
        await executor.dispatch(request())
        const dispatches = requests().filter((sent) => sent.operation === 'dispatch')

        expect(dispatches.map((sent) => 'return_run_details' in JSON.parse(sent.body))).toEqual([true, false])
    })

    it('reports an unreadable run-details cache as unsent, without exposing the cache error', async () => {
        const get = ctx.kv.get.bind(ctx.kv)
        const privateDetail = 'private-cache-endpoint'
        const wrapped = github.create({
            ...ctx,
            kv: {
                ...ctx.kv,
                async get<T>(key: string) {
                    if (key.endsWith(':no-run-details')) throw new Error(privateDetail)
                    return get<T>(key)
                }
            }
        }).executors?.['github.workflow_dispatch'] as Executor
        const error = await dispatchError(wrapped.dispatch(request()))
        expect(error).toMatchObject({
            code: 'unavailable',
            options: { sentToProvider: 'no', retryable: true, hint: expect.stringContaining('cache') }
        })
        expect(error.message).not.toContain(privateDetail)
        expect(requests().filter((entry) => entry.operation === 'dispatch')).toHaveLength(0)
    })

    it('marks a non-HTTP failure before the dispatch as never sent', async () => {
        // A proxy answers the installation lookup with an HTML page and status 200.
        const html = { ...fake, fetch: async () => new Response('<html>Sign in</html>', { status: 200 }) }

        ctx = createTestContext({
            fakes: [html],
            connection: { config: { apiUrl: fake.url, clientId: fake.clientId } },
            secrets: { PRIVATE_KEY: fake.privateKeyPem }
        })
        executor = github.create(ctx).executors?.['github.workflow_dispatch'] as Executor

        expect(await dispatchError(executor.dispatch(request()))).toMatchObject({
            code: 'unknown',
            options: { sentToProvider: 'no', retryable: true, hint: expect.stringContaining('proxy') }
        })
    })

    it('does not mistake an input named return_run_details for an old server', async () => {
        await setup()
        const error = await dispatchError(
            executor.dispatch(
                request({ workflow: 'bare.yml', includeGrantContext: false }, { return_run_details: 'x' })
            )
        )

        expect(error).toMatchObject({
            code: 'invalid_request',
            options: { hint: expect.stringContaining('Declare') }
        })
        expect(requests().filter((sent) => sent.operation === 'dispatch')).toHaveLength(1)

        // Run details are still requested next time.
        await executor.dispatch(request())
        expect(JSON.parse(requests().at(-1)?.body ?? '{}')).toHaveProperty('return_run_details', true)
    })

    it('leaves grant_context out when the action turns it off', async () => {
        await executor.dispatch(request({ workflow: 'bare.yml', includeGrantContext: false }))

        expect(fake.runs[0]?.inputs).toEqual({ release_tag: 'v1.4.2' })
    })

    it.each([
        ['an incomplete config', request({ repo: 'not a repo' }), /owner\/name/],
        ['a mapped grant_context', request({}, { grant_context: 'mine' }), /set by Grant/],
        [
            'too many inputs',
            request({}, Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, 'v']))),
            /at most 25 inputs/
        ],
        [
            'an input name GitHub refuses',
            request({}, { 'release version': 'v1' }),
            /cannot be a GitHub workflow input/
        ],
        [
            'inputs read through the same env var',
            request({}, { 'a-b': '1', a_b: '2' }),
            /both be read as A_B/
        ],
        [
            'an input that looks like grant_context',
            request({}, { 'grant-context': 'x' }),
            /too close to "grant_context"/
        ],
        ['oversized inputs', request({}, { big: 'x'.repeat(61 * 1024) }), /60 KB/],
        [
            'a JSON mapping',
            { ...request(), mapping: { kind: 'json', value: {} } } as DispatchRequest,
            /string inputs/
        ]
    ])('refuses %s before calling GitHub', async (_, bad, message) => {
        const error = await dispatchError(executor.dispatch(bad))

        expect(error).toMatchObject({
            code: 'invalid_request',
            options: { sentToProvider: 'no', retryable: false }
        })
        expect(error.message).toMatch(message)
        expect(requests()).toEqual([])
    })
})

describe('dispatch errors', () => {
    it.each([
        ['an unknown workflow', request({ workflow: 'nope.yml' }), 'not_found', /Check the file name/],
        ['undeclared inputs', request({ workflow: 'bare.yml' }), 'invalid_request', /Declare the inputs/],
        ['a missing required input', request({ workflow: 'strict.yml' }), 'invalid_request', /Map that input/]
    ])('explains %s, which GitHub saw and refused', async (_, bad, code, hint) => {
        const error = await dispatchError(executor.dispatch(bad))

        expect(error).toMatchObject({ code, options: { sentToProvider: 'yes', retryable: false } })
        expect(error.options.hint).toMatch(hint)
    })

    it.each([
        [
            'no workflow_dispatch trigger',
            { status: 422, body: { message: "Workflow does not have 'workflow_dispatch' trigger" } },
            'invalid_request',
            /on: workflow_dispatch/
        ],
        [
            'a missing permission',
            { status: 403, body: { message: 'Resource not accessible by integration' } },
            'permission_denied',
            /Actions: Read and write/
        ]
    ])('explains %s', async (_, failure, code, hint) => {
        fake.failNext('dispatch', failure)
        const error = await dispatchError(executor.dispatch(request()))

        expect(error).toMatchObject({ code, options: { sentToProvider: 'yes' } })
        expect(error.options.hint).toMatch(hint)
    })

    const unexpected = 'deploy.yml does not declare every input Grant sends.'
    const missing = 'deploy.yml needs an input the action does not send.'
    const notAllowed = 'deploy.yml does not allow the value of one of its inputs.'
    const other = 'GitHub refused to start deploy.yml.'
    const elsewhere =
        'Open deploy.yml in acme/app on GitHub and try to start it there on main: GitHub shows its own reason.'

    it.each([
        [
            'you may only define up to 25 `inputs` for a `workflow_dispatch` event',
            'GitHub refused deploy.yml: too many workflow_dispatch inputs.',
            'Declare and send fewer inputs, combining some into one JSON input. Older GitHub Enterprise Server versions allow only 10.'
        ],
        [
            'Invalid Argument - failed to parse workflow: (Line: 3, Col: 1): bound-secret',
            'GitHub cannot read deploy.yml on main: the workflow file has an error.',
            'Open the file in acme/app on main in GitHub, correct the error it shows, and run again.'
        ],
        [
            "Cannot trigger a 'workflow_dispatch' on a disabled workflow",
            'deploy.yml is disabled in acme/app.',
            'Enable it in GitHub: under Actions, choose the workflow and select Enable workflow.'
        ],
        [
            "Workflow does not have 'workflow_dispatch' trigger",
            'deploy.yml cannot be started from Grant.',
            'Add `on: workflow_dispatch` to the workflow.'
        ],
        [
            'No ref found for: bound-secret',
            'GitHub found no branch or tag main in acme/app.',
            'Set the action’s ref to a branch or tag that exists in acme/app.'
        ],
        ["Something new about 'workflow_dispatch' and bound-secret", other, elsewhere]
    ])('says how to fix what GitHub refused: %s', async (said, message, hint) => {
        fake.failNext('dispatch', { status: 422, body: { message: said } })
        const error = await dispatchError(executor.dispatch(request()))

        expect(error.message).toBe(message)
        expect(error.options.hint).toBe(hint)
    })

    it('says an input it sent empty needs a value, not that the action leaves it out', async () => {
        fake.failNext('dispatch', { status: 422, body: { message: "Required input 'env' not provided" } })
        const error = await dispatchError(executor.dispatch(request({}, { env: '' })))

        expect(error.message).toBe(
            'deploy.yml needs a value for the input env, and the action sends it empty.'
        )
        expect(error.options.hint).toBe('Map it in the action to something that always has a value.')
    })

    it('says GitHub did not accept a value that was not empty, without quoting it', async () => {
        fake.failNext('dispatch', { status: 422, body: { message: "Required input 'env' not provided" } })
        const error = await dispatchError(executor.dispatch(request({}, { env: 'qa-7' })))

        expect(error.message).toBe('GitHub did not accept the value Grant sends for input env of deploy.yml.')
        expect(error.options.hint).toBe(
            'Check that input under on.workflow_dispatch.inputs and what the action maps to it.'
        )
        expect(error.message).not.toContain('qa-7')
    })

    const checkUrl =
        'Check that the connection’s API URL reaches GitHub directly, not a proxy or sign-in page.'

    it.each<[string, RegExp, 'status' | 'correlate' | 'dispatch', string, string]>([
        ['status', /\/actions\/runs\/\d+$/, 'status', 'Reading GitHub run 1', checkUrl],
        ['correlate', /\/runs\?/, 'correlate', 'Looking for the run of deploy.yml', checkUrl],
        ['the token', /\/access_tokens$/, 'status', 'Requesting a GitHub installation token', checkUrl],
        ['the installation', /\/installation$/, 'correlate', 'Finding the GitHub App installation', checkUrl],
        [
            'an accepted dispatch',
            /\/dispatches$/,
            'dispatch',
            'Starting deploy.yml in acme/app',
            'Check GitHub for the run before starting another one, and that the connection’s API URL reaches GitHub directly.'
        ]
    ])('never quotes a page in place of JSON from %s', async (_, path, call, operation, hint) => {
        const http = ctx.http

        ctx.http = Object.assign(
            async (...args: Parameters<typeof http>) =>
                path.test(String(args[0])) ? new Response('<html>bound-secret</html>') : http(...args),
            { recorder: http.recorder }
        )
        const calls = {
            status: () => executor.status?.({ id: '1', data: { repo: 'acme/app' } }, undefined),
            correlate: () => executor.correlate?.(request(), ctx.clock.now()),
            dispatch: () => executor.dispatch(request())
        }
        const error = (await dispatchError(calls[call]() as Promise<unknown>)) as unknown as ConnectorError

        expect(error).toMatchObject({
            code: 'unknown',
            message: `${operation} got an answer that is not JSON.`,
            // The provider may have acted: a dispatch must not be sent again.
            options: { sentToProvider: 'unknown', providerStatus: 200, hint }
        })
        expect(error.cause).toBeInstanceOf(SyntaxError)
    })

    it('says there may be others when GitHub’s list was cut', async () => {
        const names = Array.from({ length: 20 }, (_, index) => `input_number_${index}_${'x'.repeat(20)}`)
        const message = `Unexpected inputs provided: ${JSON.stringify(names)}`

        fake.failNext('dispatch', { status: 422, body: { message } })
        const error = await dispatchError(
            executor.dispatch(request({}, Object.fromEntries(names.map((name) => [name, 'v']))))
        )

        expect(error.message).toContain(`Not declared: ${names[0]}, `)
        expect(error.message).not.toContain(names[19])
        expect(error.message).toMatch(/, and there may be others\.$/)
    })

    it('keeps the cause of a failure before the dispatch', async () => {
        const cause = new Error('bound-secret')

        ctx.secrets.get = () =>
            Promise.reject(
                new ConnectorError('unavailable', 'No.', { retryable: true, sentToProvider: 'yes' }, cause)
            )
        const error = (await dispatchError(executor.dispatch(request()))) as unknown as ConnectorError

        expect(error.options.sentToProvider).toBe('no')
        expect(error.cause).toBe(cause)
    })

    it.each([
        // Only inputs this request sends, by their whole names: not `env` for `environment`, nor `ghost`.
        [
            'Unexpected inputs provided: ["environment", "release_tag", "ghost", "bound-secret"]',
            `${unexpected} Not declared: release_tag, environment.`
        ],
        ['Unexpected inputs provided: bound-secret', unexpected],
        [
            "Required input 'target_region' not provided",
            'deploy.yml needs the input target_region, which the action does not send.'
        ],
        ["Required input 'bound secret' not provided", missing],
        [`Required input '${'x'.repeat(101)}' not provided`, missing],
        ["Required input 'region' not provided: bound-secret", missing],
        [
            "Provided value 'bound-secret' for input 'env' not in the list of allowed values",
            'deploy.yml does not allow the value Grant sends for input env.'
        ],
        [
            "Provided value 'unexpected inputs \"env\"' for input 'ghost' not in the list of allowed values",
            notAllowed
        ],
        // Cut where GitHub's message is cut: still about a value, not about the ref.
        [`Provided value '${'bound-secret'.repeat(60)}' for input 'env' not in`, notAllowed],
        ["Input 'env' is bound-secret", other]
    ])('takes only an input’s name from what GitHub said: %s', async (said, message) => {
        fake.failNext('dispatch', { status: 422, body: { message: said } })
        const sent = request({}, { env: 'bound-secret', environment: 'production' })
        const error = await dispatchError(executor.dispatch(sent))

        expect(error.message).toBe(message)
        expect(`${error.message} ${String(error.options.hint)}`).not.toContain('bound-secret')
    })

    it('says how to fix a value that an input does not allow', async () => {
        const message = "Provided value 'qa' for input 'env' not in the list of allowed values"

        fake.failNext('dispatch', { status: 422, body: { message } })

        expect((await dispatchError(executor.dispatch(request()))).options.hint).toBe(
            'Check the input’s type and options under on.workflow_dispatch.inputs, and map a value it allows.'
        )
    })

    it('does not repeat what an unexpected failure said', async () => {
        ctx.secrets.get = () => Promise.reject(new Error('bound-secret'))
        ctx.kv.get = async () => undefined
        expect((await dispatchError(executor.dispatch(request()))).message).toBe(
            'Preparing the GitHub request failed.'
        )
    })

    it('asks for a new installation token after a 401', async () => {
        await executor.dispatch(request())
        fake.failNext('dispatch', { status: 401, body: { message: 'Bad credentials' } })
        await dispatchError(executor.dispatch(request()))
        await executor.dispatch(request())

        expect(fake.counts.token).toBe(2)
    })

    it('treats a refused installation token as never sent, so a retry with a new token is safe', async () => {
        fake.failNext('dispatch', { status: 401, body: { message: 'Bad credentials' } })

        expect(await dispatchError(executor.dispatch(request()))).toMatchObject({
            code: 'auth_failed',
            options: { sentToProvider: 'no', retryable: true, providerStatus: 401 }
        })
        expect(fake.runs).toEqual([])
    })

    it('measures an HTTP-date Retry-After against the connector clock', async () => {
        fake.failNext('dispatch', {
            status: 429,
            headers: { 'retry-after': 'Mon, 07 Dec 2026 08:00:45 GMT' }
        })

        expect(await dispatchError(executor.dispatch(request()))).toMatchObject({
            options: { retryAfterMs: 45_000 }
        })
    })

    it.each(['1.5', ''])('treats a 403 with an unusable Retry-After as a rate limit: %j', async (value) => {
        fake.failNext('dispatch', {
            status: 403,
            body: { message: 'Forbidden' },
            headers: { 'retry-after': value }
        })
        const error = await dispatchError(executor.dispatch(request()))
        expect(error.code).toBe('rate_limited')
        expect(error.options).not.toHaveProperty('retryAfterMs')
    })

    it('does not send a workflow POST when token preparation receives a rate limit with an invalid wait', async () => {
        fake.failNext('token', {
            status: 403,
            body: { message: 'Forbidden' },
            headers: { 'retry-after': '1.5' }
        })
        const error = await dispatchError(executor.dispatch(request()))
        expect(error).toMatchObject({
            code: 'rate_limited',
            options: { sentToProvider: 'no', retryable: true, hint: expect.stringContaining('Wait') }
        })
        expect(error.options).not.toHaveProperty('retryAfterMs')
        expect(requests().filter((entry) => entry.operation === 'dispatch')).toHaveLength(0)
    })

    it.each(['runs', 'token'] as const)(
        'advises checking the existing run after a correlation rate limit in %s',
        async (route) => {
            fake.failNext(route, {
                status: 403,
                body: { message: 'Forbidden' },
                headers: { 'retry-after': '1.5' }
            })
            if (!executor.correlate) throw new Error('test executor cannot correlate')
            const error = await dispatchError(executor.correlate(request(), ctx.clock.now()))
            expect(error).toMatchObject({
                code: 'rate_limited',
                options: { hint: expect.stringContaining('existing run') }
            })
            expect(error.options).not.toHaveProperty('retryAfterMs')
        }
    )

    it('reports rate limits with their wait', async () => {
        fake.failNext('dispatch', { status: 429, headers: { 'retry-after': '20' } })

        expect(await dispatchError(executor.dispatch(request()))).toMatchObject({
            code: 'rate_limited',
            options: { retryable: true, retryAfterMs: 20_000 }
        })
    })

    it.each([303, 307])('does not follow a dispatch redirect (%s), even after acceptance', async (status) => {
        fake.failNext('dispatch', {
            status,
            headers: { location: `${fake.url}/redirected` },
            afterAccept: true
        })
        expect(await dispatchError(executor.dispatch(request()))).toMatchObject({
            code: 'unknown',
            options: { sentToProvider: 'unknown', retryable: false, providerStatus: status }
        })
        expect(fake.runs).toHaveLength(1)
        expect(requests().some((entry) => String(entry.url).endsWith('/redirected'))).toBe(false)
        expect(requests().find((entry) => entry.operation === 'dispatch')?.redirect).toBe('error')
    })

    it('treats a redirect rejected by SafeFetch as uncertain', async () => {
        const http = ctx.http
        const wrapped = github.create({
            ...ctx,
            http: (url, init) => {
                if (init?.operation === 'dispatch') {
                    expect(init.redirect).toBe('error')
                    return Promise.reject(
                        new ConnectorError('invalid_request', 'Redirect rejected.', {
                            retryable: false,
                            sentToProvider: 'yes',
                            providerStatus: 307
                        })
                    )
                }
                return http(url, init)
            }
        }).executors?.['github.workflow_dispatch'] as Executor
        expect(await dispatchError(wrapped.dispatch(request()))).toMatchObject({
            code: 'unknown',
            options: { sentToProvider: 'unknown', providerStatus: 307 }
        })
    })

    it('cannot tell whether GitHub started the run after a 5xx or a timeout', async () => {
        fake.failNext('dispatch', { status: 502, afterAccept: true })
        expect(await dispatchError(executor.dispatch(request()))).toMatchObject({
            code: 'unavailable',
            options: { sentToProvider: 'unknown', retryable: true }
        })

        fake.failNext('dispatch', { network: 'timeout', afterAccept: true })
        expect(await dispatchError(executor.dispatch(request()))).toMatchObject({
            code: 'timeout',
            options: { sentToProvider: 'unknown' }
        })
        // Both runs exist on GitHub: retrying would have started a third.
        expect(fake.runs).toHaveLength(2)
    })

    it('knows GitHub never saw a dispatch that failed to connect', async () => {
        fake.failNext('dispatch', { network: 'connect' })

        expect(await dispatchError(executor.dispatch(request()))).toMatchObject({
            code: 'unavailable',
            options: { sentToProvider: 'no' }
        })
        expect(fake.runs).toEqual([])
    })

    it.each([
        ['installation', { status: 503 }, 'unavailable'],
        ['installation', { status: 404 }, 'not_found'],
        ['token', { status: 500 }, 'unavailable'],
        ['token', { network: 'timeout' }, 'timeout']
    ] as const)('marks a %s failure (%j) as never sent', async (route, failure, code) => {
        fake.failNext(route, failure)
        const error = await dispatchError(executor.dispatch(request()))

        expect(error).toMatchObject({ code, options: { sentToProvider: 'no' } })
        expect(fake.runs).toEqual([])
    })

    it('says which repository the App is missing from', async () => {
        const error = await dispatchError(executor.dispatch(request({ repo: 'acme/missing' })))

        expect(error).toMatchObject({
            code: 'not_found',
            message: 'The GitHub App is not installed on acme/missing.'
        })
        expect(error.options.hint).toBe('Add the repository to the App installation.')
    })

    it('refuses a JWT signed with another key', async () => {
        const other = await fakeGitHub()

        ctx = createTestContext({
            fakes: [fake],
            connection: { config: { apiUrl: fake.url, clientId: fake.clientId } },
            secrets: { PRIVATE_KEY: other.privateKeyPem }
        })
        executor = github.create(ctx).executors?.['github.workflow_dispatch'] as Executor

        expect(await dispatchError(executor.dispatch(request()))).toMatchObject({
            code: 'auth_failed',
            options: { sentToProvider: 'no' }
        })
    })
})

describe('status, cancel and correlate', () => {
    it.each([
        ['queued', null, 'running', undefined],
        ['in_progress', null, 'running', undefined],
        ['waiting', null, 'running', 'Waiting on a GitHub environment protection rule.'],
        ['completed', 'success', 'succeeded', undefined],
        ['completed', 'neutral', 'succeeded', undefined],
        ['completed', 'failure', 'failed', undefined],
        ['completed', 'timed_out', 'failed', 'GitHub timed out the run.'],
        ['completed', 'startup_failure', 'failed', expect.stringContaining('failed to start')],
        ['completed', 'action_required', 'failed', expect.stringContaining('approval')],
        ['completed', 'stale', 'failed', expect.stringContaining('stale')],
        ['completed', 'cancelled', 'cancelled', undefined],
        ['completed', 'skipped', 'cancelled', undefined]
    ] as const)('maps %s/%s to %s', async (status, conclusion, mapped, note) => {
        const { externalRef } = await executor.dispatch(request())

        fake.updateRun(Number(externalRef?.id), { status, conclusion })
        const report = await executor.status?.(externalRef as never, undefined)

        expect(report).toMatchObject({
            status: mapped,
            providerStatus: conclusion ? `${status}/${conclusion}` : status,
            url: externalRef?.url
        })
        expect(report?.note).toEqual(note)
        // Reading status asks for a read-only token.
        expect(JSON.parse(requests().at(-2)?.body ?? '{}')).toEqual({
            repositories: ['app'],
            permissions: { actions: 'read' }
        })
    })

    it('cancels a running run, and reports a finished one as a conflict', async () => {
        const { externalRef } = await executor.dispatch(request())

        await executor.cancel?.(externalRef as never)
        expect(fake.runs[0]).toMatchObject({ status: 'completed', conclusion: 'cancelled' })
        await expect(executor.cancel?.(externalRef as never)).rejects.toMatchObject({
            code: 'conflict',
            message: `GitHub did not cancel run ${externalRef?.id}: it has already finished.`,
            options: { hint: 'Nothing needs cancelling: open the run in GitHub to see how it ended.' }
        })

        // Another conflict does not claim the run finished.
        fake.failNext('cancel', { status: 409, body: { message: 'bound-secret' } })
        await expect(executor.cancel?.(externalRef as never)).rejects.toMatchObject({
            message: `Cancelling GitHub run ${externalRef?.id} failed: the provider answered HTTP 409.`,
            options: { hint: 'Open the run in GitHub to see its state: it may have finished just now.' }
        })

        // Anything but a conflict is told as usual.
        fake.failNext('cancel', { status: 500 })
        await expect(executor.cancel?.(externalRef as never)).rejects.toMatchObject({
            code: 'unavailable',
            options: { hint: expect.stringContaining('before you try again') }
        })
    })

    it('finds the run by its grant:<run id> marker only', async () => {
        await setup({ returnRunDetails: false })
        const since = ctx.clock.now()

        // Another run whose id merely starts with ours must not match.
        await executor.dispatch({
            ...request(),
            grantContext: { ...(request().grantContext as GrantContext), runId: `${RUN_ID}1` }
        })
        expect(await executor.correlate?.(request(), since)).toBeUndefined()

        ctx.clock.advance(5_000)
        await executor.dispatch(request())
        const found = await executor.correlate?.(request(), since)

        expect(found).toEqual({
            id: String(fake.runs[1]?.id),
            url: fake.runs[1]?.htmlUrl,
            data: { repo: 'acme/app' }
        })
        expect(new URL(requests().at(-1)?.url ?? '').searchParams.get('created')).toBe(
            '>=2026-12-07T07:59:00Z'
        )
    })

    it('pages through a busy workflow', async () => {
        await setup({ returnRunDetails: false })
        const since = ctx.clock.now()

        await executor.dispatch(request())
        const ours = fake.runs[0]

        // 150 newer runs of the same workflow push ours onto the second page.
        for (let i = 0; i < 150; i++) {
            fake.runs.push({
                ...(ours as NonNullable<typeof ours>),
                id: 20_000 + i,
                displayTitle: `Deploy · grant:other-${i}`
            })
        }

        expect(await executor.correlate?.(request(), since)).toMatchObject({ id: String(ours?.id) })
        expect(fake.counts.runsPages).toBe(2)

        const query = new URL(requests().at(-1)?.url ?? '').searchParams

        expect(Object.fromEntries(query)).toMatchObject({ per_page: '100', page: '2' })
        // The marker alone identifies the run, so a tag ref finds it too.
        expect(await executor.correlate?.(request({ ref: 'refs/tags/v1.4.2' }), since)).toMatchObject({
            id: String(ours?.id)
        })
    })

    it('does not correlate a workflow without the run-name marker', async () => {
        await setup({ returnRunDetails: false })
        const since = ctx.clock.now()

        await executor.dispatch(request({ workflow: 'bare.yml', includeGrantContext: false }))
        expect(await executor.correlate?.(request({ workflow: 'bare.yml' }), since)).toBeUndefined()
    })
})
