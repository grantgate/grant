// SPDX-License-Identifier: Apache-2.0
import {
    ConnectorError,
    type DispatchPreview,
    type DispatchRequest,
    type Executor,
    type GrantContext,
    MASK,
    RUN_TOKEN_LENGTH
} from '@grantgate/connector-sdk'
import {
    createTestContext,
    decodeJwtClaims,
    type FakeFailure,
    type FakeGitHub,
    fakeGitHub,
    type TestContext,
    untold
} from '@grantgate/connector-sdk/testing'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { github } from './index.ts'
import { MAX_INPUT_BYTES } from './limits.ts'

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
        defaultBranch?: string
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
                ...(options.defaultBranch && { defaultBranch: options.defaultBranch }),
                workflows: {
                    'deploy.yml': { inputs: ['release_tag', 'grant_context'], runName },
                    'bare.yml': { inputs: ['release_tag'] },
                    'strict.yml': { inputs: ['release_tag', 'grant_context', 'env'], required: ['env'] }
                }
            },
            'acme/other': { installationId: 77, workflows: { 'deploy.yml': {} } },
            'mona-cat_octo/app': { installationId: 88, workflows: { 'deploy.yml': {} } }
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
    executor = told(github.create(ctx).executors?.['github.workflow_dispatch'] as Executor)
}

/** Only what a test, or the fake network of one, made itself comes without a name. */
const UNNAMED = /^(Could not read|Could not connect to the provider|The provider did not answer in time)\.$/

/** Whatever a call fails with is read in the reader's language, and says no more there than its English. */
function told(inner: Executor): Executor {
    const checked =
        <A extends unknown[], R>(call: ((...args: A) => Promise<R>) | undefined) =>
        async (...args: A): Promise<R> => {
            try {
                return await (call as (...args: A) => Promise<R>)(...args)
            } catch (error) {
                if (error instanceof ConnectorError) {
                    const { hint, words } = error.options
                    if (words) expect(untold({ message: error.message, hint, words })).toEqual([])
                    else expect(error.message).toMatch(UNNAMED)
                }
                throw error
            }
        }

    return {
        ...inner,
        dispatch: checked(inner.dispatch),
        preview: checked(inner.preview),
        status: checked(inner.status),
        cancel: checked(inner.cancel),
        correlate: checked(inner.correlate)
    }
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
    it('starts a workflow of a managed user’s repository, whose owner holds _', async () => {
        await executor.dispatch(request({ repo: 'mona-cat_octo/app' }))

        expect(fake.runs.map((run) => run.repo)).toEqual(['mona-cat_octo/app'])
    })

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

    it('names what is wrong with a setting or an input by the sayings publishing uses', async () => {
        const incomplete = await dispatchError(executor.dispatch(request({ repo: 'not a repo' })))
        const named = await dispatchError(executor.dispatch(request({}, { 'release version': 'v1' })))

        expect(incomplete.options.words).toMatchObject({
            message: [{ id: 'github.incomplete' }, { id: 'executor.github.invalid_repo' }]
        })
        expect(named.options.words).toMatchObject({
            message: [
                { id: 'executor.github.invalid_input_name', params: { key: 'release version' } },
                { id: 'github.in_mapping' }
            ]
        })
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
            /both be read as GRANT_INPUT_A_B/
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

describe('a dispatch without a ref (03 §4)', () => {
    const unnamed = () => request({ ref: undefined })

    it('reads the repository’s default branch, then starts the workflow on it', async () => {
        await setup({ defaultBranch: 'trunk' })
        await executor.dispatch(unnamed())

        expect(fake.runs.map((run) => run.ref)).toEqual(['trunk'])

        const paths = requests().map((entry) => new URL(entry.url).pathname)

        expect(paths.indexOf('/repos/acme/app')).toBeGreaterThan(-1)
        expect(paths.indexOf('/repos/acme/app')).toBeLessThan(
            paths.findIndex((path) => path.endsWith('/dispatches'))
        )
        // The one permission every App with a repository permission has.
        expect(
            requests()
                .filter((entry) => entry.url.endsWith('/access_tokens'))
                .map((entry) => JSON.parse(entry.body ?? '').permissions)
        ).toEqual([{ actions: 'write' }, { metadata: 'read' }])
    })

    it('asks nothing of the repository when the action names a ref', async () => {
        await executor.dispatch(request())

        expect(requests().map((entry) => new URL(entry.url).pathname)).not.toContain('/repos/acme/app')
    })

    it('says which branch it read in what GitHub then refuses', async () => {
        await setup({ defaultBranch: 'trunk' })
        fake.failNext('dispatch', { status: 404 })

        expect((await dispatchError(executor.dispatch(unnamed()))).message).toContain('on trunk')
    })

    it('does not tell the person to correct a ref they never wrote', async () => {
        const gone = { status: 422, body: { message: 'No ref found for: trunk' } }

        await setup({ defaultBranch: 'trunk' })
        fake.failNext('dispatch', gone)
        const read = await dispatchError(executor.dispatch(unnamed()))

        fake.failNext('dispatch', gone)
        const written = await dispatchError(executor.dispatch(request({ ref: 'trunk' })))

        expect(read.message).toContain('trunk as the default branch of acme/app')
        expect(read.options.hint).not.toContain('ref')
        expect(written.options.hint).toContain('Set the action’s ref')
    })

    it.each<[string, FakeFailure, boolean]>([
        ['a 500', { status: 500 }, true],
        ['a 404', { status: 404 }, false],
        ['a refused token', { status: 401 }, true],
        ['a time-out', { network: 'timeout' }, true],
        ['a failed connection', { network: 'connect' }, true],
        ['an answer without a branch', { status: 200, body: {} }, true],
        ['an empty branch', { status: 200, body: { default_branch: '' } }, true]
    ])('sends nothing when reading the branch meets %s', async (_, failure, retryable) => {
        fake.failNext('repository', failure)
        const error = await dispatchError(executor.dispatch(unnamed()))

        expect(error.options).toMatchObject({ sentToProvider: 'no', retryable })
        expect(fake.counts.dispatch).toBe(0)
    })
})

describe('dispatch errors', () => {
    it.each([
        ['an unknown workflow', request({ workflow: 'nope.yml' }), 'not_found', /Check the file name/],
        ['undeclared inputs', request({ workflow: 'bare.yml' }), 'invalid_request', /Declare every input/],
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

    it.each([407, 408, 409, 418, 423, 425])(
        'says of a %i no more than that GitHub answered it, whatever its words',
        async (status) => {
            fake.failNext('dispatch', {
                status,
                body: { message: 'you may only define up to 25 `inputs` for a `workflow_dispatch` event' }
            })

            const error = await dispatchError(executor.dispatch(request()))

            expect(error.message).toBe(
                `Starting deploy.yml in acme/app failed: the provider answered HTTP ${status}.`
            )
            expect(error.options).toMatchObject({ sentToProvider: 'yes', providerStatus: status })
        }
    )

    it.each([405, 406, 411, 412, 414, 415, 431])(
        'says of a plain %i what it says of any refusal of the workflow',
        async (status) => {
            fake.failNext('dispatch', { status })

            const error = await dispatchError(executor.dispatch(request()))

            expect(error.message).toBe('GitHub refused to start deploy.yml.')
            expect(error.options).toMatchObject({ sentToProvider: 'yes', providerStatus: status })
        }
    )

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

    /** Answers 200 (or `status`) with `body` in GitHub's place for the requests whose URL matches. */
    function answerWith(path: RegExp, body: string, status = 200) {
        const http = ctx.http

        ctx.http = Object.assign(
            async (...args: Parameters<typeof http>) =>
                path.test(String(args[0])) ? new Response(body, { status }) : http(...args),
            { recorder: http.recorder }
        )
        return () => {
            ctx.http = http
        }
    }

    const calls = {
        status: () => executor.status?.({ id: '1', data: { repo: 'acme/app' } }, undefined),
        cancel: () => executor.cancel?.({ id: '1', data: { repo: 'acme/app' } }),
        correlate: () => executor.correlate?.(request(), ctx.clock.now()),
        dispatch: () => executor.dispatch(request())
    }
    const failureOfCall = async (call: keyof typeof calls) =>
        (await dispatchError(calls[call]() as Promise<unknown>)) as unknown as ConnectorError

    it.each<[string, RegExp, 'status' | 'correlate' | 'dispatch', string, string[]]>([
        [
            'status',
            /\/actions\/runs\/\d+$/,
            'status',
            'Reading GitHub run 1',
            ['{}', '{"status":5}', '{"status":"completed"}', '{"status":"completed","conclusion":null}']
        ],
        [
            'correlate',
            /\/runs\?/,
            'correlate',
            'Looking for the run of deploy.yml',
            ['{}', '{"workflow_runs":[null]}', '{"workflow_runs":[{}]}']
        ],
        [
            'the token',
            /\/access_tokens$/,
            'status',
            'Requesting a GitHub installation token',
            [
                '{"token":"","expires_at":"2026-12-07T09:00:00Z"}',
                '{}',

                '{"expires_at":"2026-12-07T09:00:00Z"}'
            ]
        ],
        [
            'the installation',
            /\/installation$/,
            'correlate',
            'Finding the GitHub App installation',
            ['{}', '{"id":"41"}']
        ],
        ['an accepted dispatch', /\/dispatches$/, 'dispatch', 'Starting deploy.yml in acme/app', ['[]']]
    ])('refuses, unquoted, an unusable answer from %s', async (_, path, call, operation, wrong) => {
        // A dispatch may have started a run; reading again, or asking for a token again, is safe.
        const sentToProvider = call === 'dispatch' ? 'unknown' : 'yes'

        for (const body of ['<html>bound-secret</html>', 'null', ...wrong]) {
            const restore = answerWith(path, body)
            const error = await failureOfCall(call)

            restore()
            expect(error, body).toMatchObject({
                code: 'unknown',
                message: body.startsWith('<')
                    ? `${operation} got an answer that is not JSON.`
                    : `${operation} got an answer without what Grant needs from it.`,
                options: { retryable: true, sentToProvider, providerStatus: 200 }
            })
            expect(error.options.hint).toContain('API URL reaches GitHub directly')
            expect(error.options.hint?.includes('Check GitHub for the run')).toBe(call === 'dispatch')
        }
    })

    it.each(['{}', '{"workflow_run_id":"9"}'])(
        'looks for the run when an accepted dispatch answers %s, which names none',
        async (body) => {
            const restore = answerWith(/\/dispatches$/, body)
            const fireAndForget = { ...request(), resultMode: 'fire_and_forget' as const }

            // No error, so a fire_and_forget run still succeeds.
            expect(await executor.dispatch(fireAndForget)).toEqual({
                needsCorrelation: true,
                state: { repo: 'acme/app', workflow: 'deploy.yml' }
            })
            restore()
            // One odd answer does not turn run details off for the connection.
            await executor.dispatch(request())
            expect(JSON.parse(requests().at(-1)?.body ?? '{}')).toHaveProperty('return_run_details', true)
        }
    )

    /** GitHub's own token answer, with `change` over it. */
    function rewriteToken(change: Record<string, unknown>) {
        const http = ctx.http

        ctx.http = Object.assign(
            async (...args: Parameters<typeof http>) => {
                const response = await http(...args)

                return String(args[0]).endsWith('/access_tokens')
                    ? Response.json({ ...((await response.json()) as object), ...change }, { status: 201 })
                    : response
            },
            { recorder: http.recorder }
        )
    }

    it.each([undefined, 'soon', 42])('uses, but does not cache, a token that expires %j', async (expiry) => {
        const set = vi.spyOn(ctx.kv, 'set')

        rewriteToken({ expires_at: expiry })
        await executor.dispatch(request())
        await executor.dispatch(request())

        expect(fake.counts.token).toBe(2)
        expect(set.mock.calls.filter(([key]) => key.includes(':token:'))).toEqual([])
    })

    /** Answers the run list with these entries, page by page. */
    function listRuns(...pages: unknown[][]) {
        const http = ctx.http

        ctx.http = Object.assign(
            async (...args: Parameters<typeof http>) => {
                const page = /\/runs\?.*page=(\d+)/.exec(String(args[0]))?.[1]

                return page ? Response.json({ workflow_runs: pages[Number(page) - 1] ?? [] }) : http(...args)
            },
            { recorder: http.recorder }
        )
    }
    const ours = { id: 7, display_title: `Deploy · grant:${RUN_ID}` }
    const theirs = { id: 8, display_title: 'Deploy · grant:other' }

    it('finds the run beside entries it cannot read, on the same page or a later one', async () => {
        listRuns([null, { display_title: ours.display_title }, ours])
        expect(await executor.correlate?.(request(), ctx.clock.now())).toMatchObject({ id: '7' })

        listRuns([null, ...Array.from({ length: 99 }, () => theirs)], [ours])
        expect(await executor.correlate?.(request(), ctx.clock.now())).toMatchObject({ id: '7' })
    })

    it('cannot tell that nothing started after 500 runs with more to come', async () => {
        const full = Array.from({ length: 100 }, () => theirs)

        listRuns(full, full, full, full, full)
        await expect(executor.correlate?.(request(), ctx.clock.now())).rejects.toMatchObject({
            message: expect.stringContaining('read 500 runs of deploy.yml'),
            options: { retryable: false }
        })

        // A last page that is not full holds all there is, and the run on the fifth page is still found.
        listRuns(full, full, full, full, full.slice(1))
        expect(await executor.correlate?.(request(), ctx.clock.now())).toBeUndefined()
        listRuns(full, full, full, full, [...full.slice(1), ours])
        expect(await executor.correlate?.(request(), ctx.clock.now())).toMatchObject({ id: '7' })
    })

    it.each([
        ['titled by the workflow’s name', { id: 9, display_title: 'Deploy' }],
        ['that names grant without an id', { id: 9, display_title: 'Deploy grant: nightly' }],
        ['without a title', { id: 9 }]
    ])('takes a run %s for one that may be this one, on any page', async (_case, unmarked) => {
        const others = Array.from({ length: 99 }, () => theirs)

        listRuns([unmarked, ...others], [theirs])
        await expect(executor.correlate?.(request(), ctx.clock.now())).rejects.toMatchObject({
            message: expect.stringContaining('carries no grant:<run id> marker'),
            options: { retryable: false }
        })

        // The run that does carry this one's marker is found all the same.
        listRuns([unmarked, ...others], [ours])
        expect(await executor.correlate?.(request(), ctx.clock.now())).toMatchObject({ id: '7' })
    })

    it('finds nothing where every run it read is marked for another run', async () => {
        listRuns([theirs, theirs])

        expect(await executor.correlate?.(request(), ctx.clock.now())).toBeUndefined()
    })

    it('refuses the answer when the run is not found and an entry could not be read', async () => {
        listRuns([null, ...Array.from({ length: 99 }, () => theirs)], [theirs])

        await expect(executor.correlate?.(request(), ctx.clock.now())).rejects.toMatchObject({
            message: 'Looking for the run of deploy.yml got an answer without what Grant needs from it.',
            options: { retryable: true, sentToProvider: 'yes' }
        })
    })

    it.each(['status', 'cancel', 'correlate'] as const)(
        'says Grant asks for a new token when GitHub refuses the one %s uses',
        async (call) => {
            answerWith(/\/actions\//, '{"message":"Bad credentials"}', 401)

            const error = await failureOfCall(call)

            expect(error).toMatchObject({
                code: 'auth_failed',
                message: 'GitHub refused the installation token.',
                options: {
                    retryable: true,
                    sentToProvider: 'no',
                    // Only a cancel is a call someone makes again: reading promises no attempt.
                    hint:
                        call === 'cancel'
                            ? 'Grant asks for a new token on the next attempt. If this repeats, check the App installation and its permissions.'
                            : 'If it happens again, check the App installation and its permissions.'
                }
            })
            // And it does ask again.
            await failureOfCall(call)
            expect(fake.counts.token).toBe(2)
        }
    )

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
                new ConnectorError(
                    'unavailable',
                    'Could not read.',
                    { retryable: true, sentToProvider: 'yes' },
                    cause
                )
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
        // What is left to reach here is Grant's own cache, database or keys, not the API URL.
        expect(await dispatchError(executor.dispatch(request()))).toMatchObject({
            message: 'Preparing the GitHub request failed.',
            options: { hint: 'Check Grant’s server log, and that its database is up.' }
        })
        // And the log the hint points at says what it was.
        expect(ctx.logs).toContainEqual({
            level: 'warn',
            message: 'Preparing a GitHub request failed unexpectedly',
            fields: { errorName: 'Error' }
        })
        expect(JSON.stringify(ctx.logs)).not.toContain('bound-secret')
    })

    describe('an app credential or installation id kept from an earlier call', () => {
        /** Leaves both in the cache, with no token that may write. */
        const keepBoth = () => executor.correlate?.(request(), ctx.clock.now())

        it.each([
            ['the app credential is refused', 401, 'auth_failed'],
            ['the installation is gone', 404, 'not_found']
        ])('lets the call be tried again when %s, and sends the run once', async (_case, status, code) => {
            await keepBoth()
            fake.failNext('token', { status })

            await expect(executor.dispatch(request())).rejects.toMatchObject({
                code,
                options: {
                    retryable: true,
                    sentToProvider: 'no',
                    hint: expect.stringContaining('a new try may work')
                }
            })
            expect(fake.counts.dispatch).toBe(0)

            await executor.dispatch(request())
            expect(fake.counts.dispatch).toBe(1)
        })

        it('says the same of a read', async () => {
            const { externalRef } = await executor.dispatch(request())
            fake.failNext('token', { status: 401 })

            await expect(executor.status?.(externalRef as never, undefined)).rejects.toMatchObject({
                options: { retryable: true, sentToProvider: 'no' }
            })
        })

        it.each([
            ['an app credential signed for this call', 'installation', 401],
            ['that same credential, at the token', 'token', 401],
            ['an installation looked up for this call', 'token', 404],
            ['a repository the App is not on', 'installation', 404]
        ] as const)('promises nothing after GitHub refuses %s', async (_case, route, status) => {
            fake.failNext(route, { status })

            await expect(executor.dispatch(request())).rejects.toMatchObject({
                options: { retryable: false, sentToProvider: 'no' }
            })
            expect(fake.counts.dispatch).toBe(0)
        })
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
                options: { hint: expect.stringContaining('existing run'), hintLooksFirst: true }
            })
            expect(error.options).not.toHaveProperty('retryAfterMs')
        }
    )

    /** GitHub's primary limit, used up: no Retry-After, only when it starts over. */
    const spent = (more: Record<string, string> = {}, seconds = 900) => ({
        status: 403,
        body: { message: 'API rate limit exceeded for installation ID 41.' },
        headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(ctx.clock.now().getTime() / 1000 + seconds),
            ...more
        }
    })

    it.each(['token', 'dispatch', 'runs'] as const)(
        'takes the wait from the reset of a used up limit: %s',
        async (route) => {
            fake.failNext(route, spent())
            if (!executor.correlate) throw new Error('test executor cannot correlate')
            const call =
                route === 'runs'
                    ? executor.correlate(request(), ctx.clock.now())
                    : executor.dispatch(request())

            expect(await dispatchError(call)).toMatchObject({
                code: 'rate_limited',
                options: { retryable: true, retryAfterMs: 900_000 }
            })
        }
    )

    const elsewise: [string, Record<string, string>, number, number | undefined][] = [
        ['there is a Retry-After', { 'retry-after': '20' }, 900, 20_000],
        ['something is left of the limit', { 'x-ratelimit-remaining': '12' }, 900, undefined],
        ['the reset is no time', { 'x-ratelimit-reset': 'soon' }, 900, undefined]
    ]

    it.each(elsewise)('reads no wait from the reset where %s', async (_case, more, seconds, retryAfterMs) => {
        fake.failNext('dispatch', spent(more, seconds))

        const error = await dispatchError(executor.dispatch(request()))

        expect(error.code).toBe('rate_limited')
        expect(error.options.retryAfterMs).toBe(retryAfterMs)
    })

    // `seconds` to the reset by Grant's clock, and the answer's `Date` so far behind that clock.
    it.each([
        ['as GitHub’s own clock has it, however far ahead Grant’s is', 840, '-60', 900_000],
        ['by Grant’s clock where the answer has no date', 900, undefined, 900_000],
        ['by Grant’s clock where its date is none', 900, 'yesterday', 900_000],
        ['at least ten seconds, though the reset has passed', -60, undefined, 10_000],
        ['at most an hour, whatever the clocks say', 2 * 60 * 60, undefined, 3_600_000]
    ])('waits %s', async (_case, seconds, behind, retryAfterMs) => {
        const sent = Number(behind)
        const date = Number.isNaN(sent)
            ? behind
            : new Date(ctx.clock.now().getTime() + sent * 1000).toUTCString()
        fake.failNext('dispatch', spent(date === undefined ? {} : { date }, seconds))

        const error = await dispatchError(executor.dispatch(request()))

        expect(error.options.retryAfterMs).toBe(retryAfterMs)
    })

    it('does not take a permission refusal for a rate limit, though it used the last of one', async () => {
        fake.failNext('dispatch', { ...spent(), body: { message: 'Resource not accessible by integration' } })

        const error = await dispatchError(executor.dispatch(request()))

        expect(error.code).toBe('permission_denied')
        expect(error.options).not.toHaveProperty('retryAfterMs')
    })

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
            '2026-12-07T07:59:00Z..2026-12-07T08:10:00Z'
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

    it('cannot tell that nothing started where a run carries no marker at all', async () => {
        await setup({ returnRunDetails: false })
        const since = ctx.clock.now()
        const bare = request({ workflow: 'bare.yml' })

        // No run at all is an answer, whether or not the workflow sets run-name.
        expect(await executor.correlate?.(bare, since)).toBeUndefined()

        await executor.dispatch(request({ workflow: 'bare.yml', includeGrantContext: false }))
        await expect(executor.correlate?.(bare, since)).rejects.toMatchObject({
            code: 'unknown',
            message: expect.stringContaining('carries no grant:<run id> marker'),
            options: { retryable: false, sentToProvider: 'yes', hint: expect.stringContaining('run-name') }
        })
    })

    it('cannot tell that nothing started when the run would carry no marker', async () => {
        await setup({ returnRunDetails: false })
        const unmarked = request({ workflow: 'bare.yml', includeGrantContext: false })

        await expect(executor.correlate?.(unmarked, ctx.clock.now())).rejects.toMatchObject({
            code: 'unknown',
            message: expect.stringContaining('carry no grant:<run id> marker'),
            options: {
                retryable: false,
                hint: expect.stringContaining('before running the action again'),
                hintLooksFirst: true
            }
        })
        // No search could answer, so none is made.
        expect(requests()).toEqual([])
    })

    it.each([
        ['nine minutes after the dispatch counts', 9, true],
        ['eleven minutes after it does not', 11, false]
    ])(
        'takes into account no more than its time: an unmarked run made %s',
        async (_name, minutes, counts) => {
            await setup({ returnRunDetails: false })
            const since = ctx.clock.now()
            ctx.clock.advance(minutes * 60_000)

            // Someone's run from GitHub's own page carries no marker.
            await executor.dispatch(request({ workflow: 'bare.yml', includeGrantContext: false }))
            const search = executor.correlate?.(request({ workflow: 'bare.yml' }), since)

            if (counts) await expect(search).rejects.toThrow('carries no grant:<run id> marker')
            else expect(await search).toBeUndefined()
        }
    )

    it('does not look for the run itself among those made later than that', async () => {
        await setup({ returnRunDetails: false })
        const since = ctx.clock.now()
        ctx.clock.advance(11 * 60_000)
        await executor.dispatch(request())

        expect(await executor.correlate?.(request(), since)).toBeUndefined()
    })
})

describe('a preview (US-024)', () => {
    const preview = (asked: DispatchRequest) => executor.preview?.(asked) as Promise<DispatchPreview>
    const dispatched = () => requests().filter((sent) => sent.operation === 'dispatch')

    /** The preview, checked against what a dispatch of the same request then sends. */
    async function sameAsSent(asked: DispatchRequest) {
        const shown = await preview(asked)

        await executor.dispatch(asked)
        const received = dispatched().at(-1)

        expect(shown.request.method).toBe(received?.method)
        expect(shown.request.url).toBe(received?.url)
        expect(shown.request.headers).toEqual({ ...received?.headers, authorization: `Bearer ${MASK}` })
        expect(shown.request.body).toBe(received?.body.replaceAll(TOKEN, MASK))

        return shown
    }

    it('shows what is then sent, the tokens masked', async () => {
        const shown = await sameAsSent(request())

        expect(shown.request.body).toContain('return_run_details')
        expect(shown.request.body).toContain(`\\"token\\":\\"${MASK}\\"`)
        expect(shown.notes).toEqual([
            'GitHub’s token is asked for when the run is sent.',
            'An older GitHub Enterprise Server refuses return_run_details, which Grant finds out when it sends: it then sends the request without it.'
        ])
        expect(shown.secrets).toEqual([])
    })

    it('says nothing of older servers for GitHub itself', async () => {
        ctx.connection = { ...ctx.connection, config: { clientId: fake.clientId } }

        expect((await preview(request())).notes).toEqual([
            'GitHub’s token is asked for when the run is sent.'
        ])
    })

    it('says that an older server would not start a run it could not find again', async () => {
        const shown = await preview(request({ includeGrantContext: false }))

        expect(shown.notes).toContain(
            'An older GitHub Enterprise Server refuses return_run_details, which Grant finds out when it sends: it then does not start the run, as it could not find it without grant_context.'
        )
    })

    it('measures the request with a token as long as a run’s own, as it is sent, not with the mask', async () => {
        /** The request whose inputs, once sent, come to `over` bytes more than the limit. */
        const sized = (over: number) => {
            const context = { ...request().grantContext, token: 'x'.repeat(RUN_TOKEN_LENGTH) }
            const others = ['release_tag', 'v1.4.2', 'notes', 'grant_context', JSON.stringify(context)]

            return request({}, { notes: 'n'.repeat(MAX_INPUT_BYTES - others.join('').length + over) })
        }

        expect((await preview(sized(0))).request.body).toContain(MASK)
        await expect(preview(sized(1))).rejects.toThrow('The inputs add up to more than 60 KB.')
    })

    it('reads no secret, asks GitHub nothing and keeps nothing', async () => {
        const read = vi.fn(async (): Promise<never> => {
            throw new Error('a preview read a secret')
        })
        const written = vi.fn()

        ctx.secrets = { get: read, getOptional: read }
        ctx.kv = { get: ctx.kv.get, set: written, delete: written }
        const shown = await preview(request())

        expect(read).not.toHaveBeenCalled()
        expect(written).not.toHaveBeenCalled()
        expect(requests()).toEqual([])
        expect(ctx.logs).toEqual([])
        expect(JSON.stringify(shown)).not.toContain(TOKEN)
    })

    it('says that an unnamed ref is looked up when the run is sent', async () => {
        const shown = await preview(request({ ref: undefined }))

        expect(JSON.parse(shown.request.body ?? '')).toMatchObject({
            ref: '(the default branch, looked up when sent)'
        })
        expect(shown.notes).toContain(
            'The action names no ref: the default branch is looked up when the run is sent.'
        )
        expect(requests()).toEqual([])
    })

    it('follows what Grant has learned of an older GitHub server', async () => {
        await setup({ rejectsRunDetailsKey: true })
        await executor.dispatch(request())
        const shown = await sameAsSent(request())

        expect(shown.request.body).not.toContain('return_run_details')

        const noMarker = request({ includeGrantContext: false })
        const refused = await dispatchError(preview(noMarker))

        expect(refused.message).toBe((await dispatchError(executor.dispatch(noMarker))).message)
    })

    it.each([
        ['settings that are incomplete', request({ repo: '' })],
        [
            'more inputs than GitHub takes',
            request({}, Object.fromEntries(Array.from({ length: 30 }, (_, at) => [`in_${at}`, 'x'])))
        ]
    ])('fails as a send would for %s', async (_, asked) => {
        const shown = await dispatchError(preview(asked))

        expect(shown.message).toBe((await dispatchError(executor.dispatch(asked))).message)
        expect(shown.options.sentToProvider).toBe('no')
        expect(requests()).toEqual([])
    })
})
