// SPDX-License-Identifier: Apache-2.0
// The lists of a GitHub connection against the fake GitHub (.plan/11 §17.8): what is offered, with which
// token it is read, where the reading stops, and what each refusal says.

import { ConnectorError, type ConnectorInstance } from '@grantgate/connector-sdk'
import {
    createTestContext,
    type FakeFailure,
    type FakeGitHubOptions,
    type FakeRepo,
    fakeGitHub
} from '@grantgate/connector-sdk/testing'
import { describe, expect, it } from 'vitest'
import { github } from './index.ts'

const now = new Date('2026-12-26T08:00:00Z')

const repo = (installationId: number, more: Partial<FakeRepo> = {}): FakeRepo => ({
    installationId,
    workflows: {},
    ...more
})

/** `count` repositories of one installation, `acme/r0000` and up. */
const many = (count: number, installationId = 41) =>
    Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
            `acme/r${installationId}-${String(index).padStart(4, '0')}`,
            repo(installationId)
        ])
    )

async function connected(options: FakeGitHubOptions = {}) {
    const fake = await fakeGitHub({
        now: () => now,
        permissions: { actions: 'write', contents: 'read', metadata: 'read' },
        ...options
    })
    const ctx = createTestContext({
        now,
        fakes: [fake],
        connection: { kind: 'github', config: { apiUrl: fake.url, clientId: fake.clientId } },
        secrets: { PRIVATE_KEY: fake.privateKeyPem }
    })
    const lookup = (resource: string, params: Record<string, string> = {}) =>
        (github.create(ctx).lookup as NonNullable<ConnectorInstance['lookup']>)(resource, params)
    /** The requests sent so far, by their path and query. */
    const sent = () => ctx.http.recorder.requests.map((request) => request.url.slice(fake.url.length))
    /** What was asked of each installation token. */
    const tokens = () =>
        ctx.http.recorder.requests
            .filter((request) => request.url.endsWith('/access_tokens'))
            .map((request) => JSON.parse(request.body) as unknown)

    return { fake, ctx, lookup, sent, tokens }
}

const refusal = async (work: Promise<unknown>) => {
    const error = await work.then(
        () => undefined,
        (thrown: unknown) => thrown
    )
    expect(error).toBeInstanceOf(ConnectorError)

    return error as ConnectorError
}

const values = (found: { items: { value: string }[] }) => found.items.map((item) => item.value)

describe('the lists a GitHub connection offers', () => {
    it('says which lists it has, and what each is of', () => {
        expect(github.manifest.lookups).toEqual([
            { resource: 'repos' },
            { resource: 'workflows', params: ['repo'] },
            { resource: 'branches', params: ['repo'] },
            { resource: 'tags', params: ['repo'] },
            { resource: 'workflow_inputs', params: ['repo', 'workflow'], optional: ['ref'] }
        ])
    })
})

describe('the repositories of a GitHub connection', () => {
    const repos = {
        'acme/shop': repo(41, { private: true, defaultBranch: 'trunk' }),
        'acme/old': repo(41, { archived: true }),
        'acme/off': repo(41, { disabled: true }),
        'Beta/app': repo(42),
        'gone/app': repo(43)
    }

    it('reads them across installations, leaving out what runs nothing and suspended accounts', async () => {
        const { ctx, lookup, sent, tokens } = await connected({ repos, suspended: [43] })

        expect(await lookup('repos')).toEqual({
            items: [
                { value: 'acme/shop', label: 'acme/shop', description: 'private, default branch trunk' },
                { value: 'Beta/app', label: 'Beta/app', description: 'default branch main' }
            ],
            incomplete: false
        })
        // A token for all of an account, to read no more than what its repositories are.
        expect(tokens()).toEqual([
            { permissions: { metadata: 'read' } },
            { permissions: { metadata: 'read' } }
        ])
        expect(sent().filter((path) => path.includes('/43/'))).toEqual([])
        expect(ctx.logs).toEqual([])
    })

    it('asks for pages too large for the usual cap', async () => {
        const { ctx, lookup } = await connected({ repos })
        const http = ctx.http
        const caps: (number | undefined)[] = []
        ctx.http = Object.assign(
            (...[input, init]: Parameters<typeof http>) => {
                if (String(input).includes('/installation/repositories')) caps.push(init?.maxResponseBytes)
                return http(input, init)
            },
            { recorder: http.recorder }
        )

        await lookup('repos')

        expect(new Set(caps)).toEqual(new Set([4 * 1024 * 1024]))
    })

    /** GitHub's primary limit, spent: it starts again in two minutes. */
    const spent = {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now.getTime() / 1000 + 120) },
        body: { message: 'API rate limit exceeded' }
    }

    it.each<[string, 'token' | 'installationRepositories', FakeFailure]>([
        ['refuses its token', 'token', { status: 403 }],
        ['refuses its list', 'installationRepositories', { status: 404 }],
        ['has used up its own limit', 'installationRepositories', spent]
    ])('reads the other accounts when one %s', async (_, route, failure) => {
        const { fake, ctx, lookup } = await connected({ repos, suspended: [43] })
        fake.failNext(route, failure)

        const found = await lookup('repos')

        expect([values(found), found.incomplete]).toEqual([['Beta/app'], true])
        expect(ctx.logs).toEqual([
            {
                level: 'debug',
                message: 'An installation’s repositories were not read',
                fields: expect.objectContaining({
                    installationId: 41,
                    status: (failure as { status: number }).status
                })
            }
        ])
    })

    it.each<[string, 'token' | 'installationRepositories', FakeFailure, string]>([
        ['a server error on its token', 'token', { status: 502 }, 'unavailable'],
        ['a server error on its list', 'installationRepositories', { status: 500 }, 'unavailable'],
        ['an unusable answer', 'installationRepositories', { status: 200, body: {} }, 'unknown'],
        ['no answer', 'installationRepositories', { network: 'timeout' }, 'timeout']
    ])('reads the other accounts after %s from one', async (_, route, failure, code) => {
        const { fake, ctx, lookup } = await connected({ repos, suspended: [43] })
        fake.failNext(route, failure)

        const found = await lookup('repos')

        expect([values(found), found.incomplete]).toEqual([['Beta/app'], true])
        expect(ctx.logs).toMatchObject([{ level: 'debug', fields: { installationId: 41, code } }])
        expect(JSON.stringify(ctx.logs)).not.toContain('acme')
    })

    // Slow by nature: over a thousand repositories to read. A busy runner stretches it towards 5 s.
    it('reads a page of each account before the second page of any', async () => {
        const { lookup, sent } = await connected({ repos: { ...many(1100), ...many(2, 42) } })

        const found = await lookup('repos')

        expect([found.items.length, found.incomplete]).toEqual([1000, true])
        expect(values(found)).toContain('acme/r42-0001')
        // Both tokens and first pages, then the second page of the large one.
        expect(
            sent()
                .slice(1, 6)
                .map((path) => path.split('?')[1] ?? path)
        ).toEqual([
            '/app/installations/41/access_tokens',
            'per_page=100&page=1',
            '/app/installations/42/access_tokens',
            'per_page=100&page=1',
            'per_page=100&page=2'
        ])
    }, 30_000)

    it('keeps what it read of an account whose later page fails', async () => {
        const { fake, ctx, lookup } = await connected({ repos: many(150) })
        const http = ctx.http
        ctx.http = Object.assign(
            (...[input, init]: Parameters<typeof http>) => {
                if (String(input).endsWith('&page=2')) {
                    fake.failNext('installationRepositories', { status: 500 })
                }

                return http(input, init)
            },
            { recorder: http.recorder }
        )

        const found = await lookup('repos')

        expect([found.items.length, found.incomplete]).toEqual([100, true])
    })

    it('says why when it can read no account', async () => {
        const nothing = { actions: 'write' }
        const { lookup } = await connected({
            repos: { 'acme/shop': repo(41, { granted: nothing }), 'beta/app': repo(42, { granted: nothing }) }
        })

        const error = await refusal(lookup('repos'))

        expect(error.options.providerStatus).toBe(422)
    })

    it.each<[string, 'installations' | 'token' | 'installationRepositories', FakeFailure]>([
        ['its limit on the App', 'installations', spent],
        ['its limit on asking for a token', 'token', spent],
        ['a secondary limit', 'installationRepositories', { status: 403, headers: { 'retry-after': '60' } }],
        ['the limit of the only account', 'installationRepositories', spent]
    ])('fails with a wait on %s', async (name, route, failure) => {
        const only = name === 'the limit of the only account'
        const { fake, lookup } = await connected({ repos: only ? { 'acme/shop': repo(41) } : repos })
        fake.failNext(route, failure)

        const error = await refusal(lookup('repos'))

        expect([error.code, error.options.retryAfterMs]).toEqual([
            'rate_limited',
            name === 'a secondary limit' ? 60_000 : 120_000
        ])
    })

    it('names what to check where GitHub bars the only account’s list', async () => {
        const { fake, lookup } = await connected({ repos: { 'acme/shop': repo(41) } })
        fake.failNext('installationRepositories', { status: 403 })

        expect((await refusal(lookup('repos'))).options.words).toMatchObject({
            hint: [{ id: 'github.lookup_barred' }]
        })
    })

    it.each<[string, string, FakeFailure]>([
        ['fails', 'github.failed', { status: 500 }],
        ['answers what is no list', 'github.unusable', { status: 200, body: {} }]
    ])('names the reading of the installations when it %s', async (_, id, failure) => {
        const { fake, lookup } = await connected({ repos })
        fake.failNext('installations', failure)

        expect((await refusal(lookup('repos'))).options.words).toMatchObject({
            message: [{ id, params: { of: 'installations' } }]
        })
    })

    it('asks nothing of an enterprise account, which has no repositories', async () => {
        const { lookup, sent } = await connected({ repos: { 'acme/shop': repo(41) }, enterprise: [99] })

        const found = await lookup('repos')

        expect([values(found), found.incomplete]).toEqual([['acme/shop'], false])
        expect(sent().filter((path) => path.includes('/99/'))).toEqual([])
    })

    // Slow by nature: over a thousand repositories to read. A busy runner stretches it towards 5 s.
    it('does not count what runs nothing towards its thousand', async () => {
        const archived = Object.fromEntries(
            Object.keys(many(600)).map((name) => [`${name}-old`, repo(41, { archived: true })])
        )
        const { lookup } = await connected({ repos: { ...archived, ...many(500) } })

        const found = await lookup('repos')

        expect([found.items.length, found.incomplete]).toEqual([500, false])
    }, 30_000)

    it('goes on past a short page while GitHub links a next one, for accounts too', async () => {
        const { lookup } = await connected({
            repos: { ...many(90), ...many(1, 42), ...many(1, 43) },
            pageSize: 2 * 20
        })
        const few = await connected({ repos: { ...many(3), ...many(1, 42), ...many(1, 43) }, pageSize: 2 })

        const found = await lookup('repos')
        const short = await few.lookup('repos')

        expect([found.items.length, found.incomplete]).toEqual([92, false])
        expect([short.items.length, short.incomplete]).toEqual([5, false])
    })

    it('says to check the App’s key when GitHub refuses it', async () => {
        const { fake, lookup } = await connected({ repos })
        fake.failNext('installations', { status: 401 })

        const error = await refusal(lookup('repos'))

        expect([error.code, error.message]).toEqual(['auth_failed', 'GitHub refused the App credentials.'])
    })

    it('asks once for a new token when GitHub refuses one it had', async () => {
        const { fake, ctx, lookup } = await connected({ repos: { 'acme/shop': repo(41) } })
        await lookup('repos')
        fake.failNext('installationRepositories', { status: 401 })

        expect(values(await lookup('repos'))).toEqual(['acme/shop'])
        expect([fake.counts.token, ctx.logs]).toEqual([2, []])
    })

    it('says so when GitHub refuses the new token too, and forgets it', async () => {
        const { fake, ctx, lookup } = await connected({ repos: { 'acme/shop': repo(41) } })
        const http = ctx.http
        let refusing = true
        ctx.http = Object.assign(
            (...[input, init]: Parameters<typeof http>) => {
                if (refusing && String(input).includes('/installation/repositories')) {
                    fake.failNext('installationRepositories', { status: 401 })
                }

                return http(input, init)
            },
            { recorder: http.recorder }
        )

        const error = await refusal(lookup('repos'))

        expect([error.message, error.options.retryable]).toEqual([
            'GitHub refused the installation token.',
            true
        ])
        // Named, though the error is made again to be one that may be retried.
        expect(error.options.words).toEqual({
            message: [{ id: 'github.lookup_token_refused' }],
            hint: [{ id: 'github.lookup_token_refused' }]
        })
        expect(fake.counts.token).toBe(2)
        refusing = false
        expect(values(await lookup('repos'))).toEqual(['acme/shop'])
        expect(fake.counts.token).toBe(3)
    })

    it('reads page after page', async () => {
        const { lookup, sent } = await connected({ repos: many(250) })

        const found = await lookup('repos')

        expect([found.items.length, found.incomplete]).toEqual([250, false])
        expect(sent().filter((path) => path.startsWith('/installation/repositories'))).toEqual([
            '/installation/repositories?per_page=100&page=1',
            '/installation/repositories?per_page=100&page=2',
            '/installation/repositories?per_page=100&page=3'
        ])
    })

    // Slow by nature: over a thousand repositories to read. A busy runner stretches it towards 5 s.
    it('stops at a thousand', async () => {
        const { lookup, sent } = await connected({ repos: many(1100) })

        const found = await lookup('repos')

        expect([found.items.length, found.incomplete]).toEqual([1000, true])
        expect(sent().filter((path) => path.startsWith('/installation/repositories'))).toHaveLength(10)
    }, 30_000)

    it('starts on no account once most of its time is gone, and answers those it has read', async () => {
        const installations = Object.assign({}, ...Array.from({ length: 6 }, (_, at) => many(1, 100 + at)))
        const { ctx, lookup, sent } = await connected({ repos: installations })
        const http = ctx.http
        // Two seconds a request: the fourth account would start fourteen seconds in.
        ctx.http = Object.assign(
            async (...[input, init]: Parameters<typeof http>) => {
                const response = await http(input, init)
                ctx.clock.advance(2_000)
                return response
            },
            { recorder: http.recorder }
        )

        const found = await lookup('repos')

        expect([found.items.length, found.incomplete, sent().length]).toEqual([3, true, 7])
    })

    it('stops at its number of requests, then at twenty installations once their tokens are kept', async () => {
        const installations = Object.assign({}, ...Array.from({ length: 25 }, (_, at) => many(1, 100 + at)))
        const { lookup, sent } = await connected({ repos: installations })

        const first = await lookup('repos')

        expect(sent().length).toBeLessThanOrEqual(30)
        expect([first.items.length, first.incomplete]).toEqual([14, true])

        const before = sent().length
        const second = await lookup('repos')

        expect(sent().length - before).toBeLessThanOrEqual(30)
        expect([second.items.length, second.incomplete]).toEqual([20, true])
    })
})

describe('the lists of one repository', () => {
    const shop = repo(41, {
        workflows: {
            'deploy.yml': { name: 'Deploy' },
            'ship web.yml': {},
            'off.yml': { state: 'disabled_manually' },
            'shared/inner.yml': {}
        },
        branches: ['main', { name: 'release', protected: true }],
        tags: ['v1.1.0', 'v1.0.0']
    })
    const repos = { 'acme/shop': shop }

    it('offers the workflows that are on, by their file names', async () => {
        const { lookup, tokens } = await connected({ repos })

        expect(await lookup('workflows', { repo: 'acme/shop' })).toEqual({
            items: [
                { value: 'deploy.yml', label: 'Deploy', description: '.github/workflows/deploy.yml' },
                {
                    value: 'ship web.yml',
                    label: 'ship web.yml',
                    description: '.github/workflows/ship web.yml'
                }
            ],
            incomplete: false
        })
        expect(tokens()).toEqual([{ repositories: ['shop'], permissions: { actions: 'read' } }])
    })

    it('offers the branches, saying which are protected', async () => {
        const { lookup, tokens } = await connected({ repos })

        expect(await lookup('branches', { repo: 'acme/shop' })).toEqual({
            items: [
                { value: 'main', label: 'main' },
                { value: 'release', label: 'release', description: 'protected' }
            ],
            incomplete: false
        })
        expect(tokens()).toEqual([{ repositories: ['shop'], permissions: { contents: 'read' } }])
    })

    it('offers the tags with no more than the metadata permission', async () => {
        const { lookup, tokens } = await connected({
            repos,
            permissions: { actions: 'write', metadata: 'read' }
        })

        expect(values(await lookup('tags', { repo: 'acme/shop' }))).toEqual(['v1.1.0', 'v1.0.0'])
        expect(tokens()).toEqual([{ repositories: ['shop'], permissions: { metadata: 'read' } }])

        const error = await refusal(lookup('branches', { repo: 'acme/shop' }))

        expect(error.message).toBe('The GitHub App may not list the branches of acme/shop.')
        expect(error.options.hint).toContain('Contents: Read-only')
    })

    it('stops at five hundred', async () => {
        const branches = Array.from({ length: 501 }, (_, at) => `b${at}`)
        const { lookup, sent } = await connected({ repos: { 'acme/shop': repo(41, { branches }) } })

        const found = await lookup('branches', { repo: 'acme/shop' })

        expect([found.items.length, found.incomplete]).toEqual([500, true])
        expect(sent().filter((path) => path.includes('/branches'))).toHaveLength(5)
    })

    it('does not count workflows that are off towards its five hundred', async () => {
        const off = Object.fromEntries(
            Array.from({ length: 500 }, (_, at) => [`off-${at}.yml`, { state: 'disabled_manually' }])
        )
        const workflows = { ...off, 'deploy.yml': {} }
        const { lookup } = await connected({ repos: { 'acme/shop': repo(41, { workflows }) } })

        const found = await lookup('workflows', { repo: 'acme/shop' })

        expect([values(found), found.incomplete]).toEqual([['deploy.yml'], false])
    })

    it('goes on past a short page while GitHub links a next one', async () => {
        const branches = Array.from({ length: 100 }, (_, at) => `b${at}`)
        const { lookup, sent } = await connected({
            repos: { 'acme/shop': repo(41, { branches }) },
            pageSize: 40
        })

        const found = await lookup('branches', { repo: 'acme/shop' })

        expect([found.items.length, found.incomplete]).toEqual([100, false])
        expect(sent().filter((path) => path.includes('/branches'))).toHaveLength(3)
    })

    it('reads the lists of a managed user’s repository', async () => {
        const { lookup } = await connected({ repos: { 'mona-cat_octo/app': repo(41) } })

        expect(values(await lookup('repos'))).toEqual(['mona-cat_octo/app'])
        expect(values(await lookup('branches', { repo: 'mona-cat_octo/app' }))).toEqual(['main'])
    })

    it('leaves out a name it cannot show as it is, and cleans and cuts what only describes', async () => {
        const { lookup } = await connected({
            repos: {
                'acme/shop': repo(41, {
                    branches: ['ok', 'mis\u202Eleading', 'two\nlines', 'x'.repeat(256), '', 'a{{b}}'],
                    workflows: { 'deploy.yml': { name: `Deploy\u0007 ${'y'.repeat(300)}` } }
                })
            }
        })

        expect(await lookup('branches', { repo: 'acme/shop' })).toEqual({
            items: [{ value: 'ok', label: 'ok' }],
            incomplete: true
        })
        const [workflow] = (await lookup('workflows', { repo: 'acme/shop' })).items
        expect(workflow?.label).toBe(`Deploy ${'y'.repeat(193)}`)
    })

    it('labels a branch with the whole of its name, however long', async () => {
        const name = 'x'.repeat(255)
        const { lookup } = await connected({ repos: { 'acme/shop': repo(41, { branches: [name] }) } })

        expect((await lookup('branches', { repo: 'acme/shop' })).items).toEqual([
            { value: name, label: name }
        ])
    })

    it.each(['', 'acme', 'acme/..', '../acme', '_octo/app', 'acme/shop/branches', 'acme/shop?x=1', 'a b/c'])(
        'refuses %j as a repository before asking GitHub anything',
        async (name) => {
            const { lookup, sent } = await connected({ repos })

            const error = await refusal(lookup('branches', { repo: name }))

            expect(error.message).toBe('Choose the repository as owner/name.')
            expect(sent()).toEqual([])
        }
    )

    it.each(['secrets', '__proto__', 'constructor'])('has no list called %s', async (resource) => {
        const { lookup, sent } = await connected({ repos })

        const error = await refusal(lookup(resource, { repo: 'acme/shop' }))

        expect(error.message).toBe('GitHub connections offer no such list.')
        expect(sent()).toEqual([])
    })

    it('reads nothing of a repository the App is not installed on', async () => {
        const { lookup, sent } = await connected({ repos })

        const error = await refusal(lookup('tags', { repo: 'other/secret' }))

        expect([error.code, error.message]).toEqual([
            'not_found',
            'The GitHub App is not installed on other/secret.'
        ])
        expect(sent()).toEqual(['/repos/other/secret/installation'])
    })

    it.each([
        [403, 'GitHub refused to list the branches of acme/shop.', 'IP allow list', 'github.list_refused'],
        [
            404,
            'GitHub found no branches to list in acme/shop.',
            'still in the App installation',
            'github.list_not_found'
        ],
        [
            500,
            'Listing a repository’s branches failed: the provider answered HTTP 500.',
            'having trouble',
            'github.failed'
        ]
    ])('says what a %s means, without GitHub’s words', async (status, message, hint, id) => {
        const { fake, lookup } = await connected({ repos })
        fake.failNext('branches', { status, body: { message: 'words of GitHub' } })

        const error = await refusal(lookup('branches', { repo: 'acme/shop' }))

        expect(error.message).toBe(message)
        expect(`${error.message} ${error.options.hint}`).toContain(hint)
        expect(`${error.message} ${error.options.hint}`).not.toContain('words of GitHub')
        expect(error.options.words).toMatchObject({ message: [{ id }] })
    })

    const spent = {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(now.getTime() / 1000 + 120)
    }

    it.each<[string, 'installation' | 'token' | 'branches', number, Record<string, string>, unknown]>([
        ['the installation’s own limit', 'branches', 403, spent, 'account'],
        ['the installation’s own limit, answered 429', 'branches', 429, spent, 'account'],
        ['the App’s limit on finding the installation', 'installation', 403, spent, undefined],
        ['the App’s limit on a token', 'token', 403, spent, undefined],
        ['a secondary limit', 'branches', 403, { ...spent, 'retry-after': '60' }, undefined]
    ])('says whose limit %s is', async (_, route, status, headers, scope) => {
        const { fake, lookup } = await connected({ repos })
        fake.failNext(route, { status, headers, body: { message: 'API rate limit exceeded' } })

        const error = await refusal(lookup('branches', { repo: 'acme/shop' }))

        expect([error.code, error.options.rateLimitScope]).toEqual(['rate_limited', scope])
    })

    it('starts no request once most of its time is gone, and answers what it has read', async () => {
        const branches = Array.from({ length: 450 }, (_, at) => `b${at}`)
        const { ctx, lookup, sent } = await connected({ repos: { 'acme/shop': repo(41, { branches }) } })
        const http = ctx.http
        // Each request takes five seconds: the third page would start fifteen seconds in.
        ctx.http = Object.assign(
            async (...[input, init]: Parameters<typeof http>) => {
                const response = await http(input, init)
                ctx.clock.advance(String(input).includes('/branches') ? 5_000 : 1_000)
                return response
            },
            { recorder: http.recorder }
        )

        const found = await lookup('branches', { repo: 'acme/shop' })

        expect([found.items.length, found.incomplete]).toEqual([200, true])
        expect(sent().filter((path) => path.includes('/branches'))).toHaveLength(2)
    })

    it('forgets a repository token GitHub refuses', async () => {
        const { fake, lookup } = await connected({ repos })
        await lookup('branches', { repo: 'acme/shop' })
        fake.failNext('branches', { status: 401 })

        const error = await refusal(lookup('branches', { repo: 'acme/shop' }))

        expect(error.options.retryable).toBe(true)
        await lookup('branches', { repo: 'acme/shop' })
        expect(fake.counts.token).toBe(2)
    })

    it('does not quote an answer that is not the list asked for', async () => {
        const { fake, lookup } = await connected({ repos })
        fake.failNext('branches', { status: 200, body: { message: 'please sign in at the proxy' } })

        const error = await refusal(lookup('branches', { repo: 'acme/shop' }))

        expect(error.message).toBe(
            'Listing a repository’s branches got an answer without what Grant needs from it.'
        )
        expect(`${error.message} ${error.options.hint}`).not.toContain('please sign in')
    })
})

describe('the inputs a workflow declares', () => {
    const app = (content: string | ((ref: string) => string), more: Partial<FakeRepo> = {}) => ({
        'acme/shop': repo(41, { workflows: { 'deploy.yml': { content } }, ...more })
    })
    const asked = { repo: 'acme/shop', workflow: 'deploy.yml' }
    const read = async (content: string) => {
        const { lookup } = await connected({ repos: app(content) })

        return lookup('workflow_inputs', asked)
    }
    /** A workflow that is dispatched with these lines under `inputs`. */
    const taking = (...lines: string[]) =>
        ['on:', '  workflow_dispatch:', '    inputs:', ...lines.map((line) => `      ${line}`)].join('\n')

    it('are offered in the file’s order, each with what it asks', async () => {
        const found = await read(
            taking(
                'tag: { description: The release, required: true, type: string }',
                'dry: { type: boolean, default: false }',
                'count: { type: number, default: 2 }',
                'region: { type: choice, default: eu, options: [eu, us] }',
                'place: { type: environment }',
                'bare:'
            )
        )

        expect(found).toEqual({
            incomplete: false,
            items: [
                {
                    value: 'tag',
                    label: 'tag',
                    description: 'The release',
                    input: { type: 'text', required: true, mustSend: true }
                },
                { value: 'dry', label: 'dry', input: { type: 'boolean', required: false, default: 'false' } },
                { value: 'count', label: 'count', input: { type: 'number', required: false, default: '2' } },
                {
                    value: 'region',
                    label: 'region',
                    input: { type: 'choice', required: false, default: 'eu', options: ['eu', 'us'] }
                },
                { value: 'place', label: 'place', input: { type: 'text', required: false } },
                { value: 'bare', label: 'bare', input: { type: 'text', required: false } }
            ]
        })
    })

    it('are read with a token for that repository’s contents, on its default branch', async () => {
        const { lookup, sent, tokens } = await connected({ repos: app(taking('tag:')) })

        await lookup('workflow_inputs', asked)

        expect(tokens()).toEqual([{ repositories: ['shop'], permissions: { contents: 'read' } }])
        expect(sent().at(-1)).toBe('/repos/acme/shop/contents/.github/workflows/deploy.yml')
    })

    it('are read on the ref given', async () => {
        const { lookup, sent } = await connected({
            repos: app((ref) => taking(`on_${ref.replace('/', '_')}:`), { branches: ['next/one'] })
        })

        const found = await lookup('workflow_inputs', { ...asked, ref: 'next/one' })

        expect(values(found)).toEqual(['on_next_one'])
        expect(sent().at(-1)).toContain('?ref=next%2Fone')
    })

    it.each([
        ['on: workflow_dispatch'],
        ['on: [push, workflow_dispatch]'],
        ['on:\n  workflow_dispatch:\n  push:'],
        ['on:\n  workflow_dispatch: {}']
    ])('are none for %j', async (content) => {
        expect(await read(content)).toEqual({ items: [], incomplete: false })
    })

    it.each([['on: push'], ['on: [push]'], ['on:\n  push:'], ['name: CI'], ['']])(
        'cannot be listed for %j, which cannot be dispatched',
        async (content) => {
            expect(await read(content)).toEqual({
                items: [],
                incomplete: false,
                unusable:
                    'deploy.yml on its default branch has no workflow_dispatch trigger, so Grant cannot start it. Add `on: workflow_dispatch` to the workflow.',
                unusableWords: { id: 'github.file_not_dispatched.default', params: { file: 'deploy.yml' } },
                notStartable: true
            })
        }
    )

    it.each([
        ['is not YAML', 'on: [workflow_dispatch'],
        ['has an alias of nothing', 'on: workflow_dispatch\nx: *gone'],
        ['is nested too deep', `on: workflow_dispatch\ndeep: ${'['.repeat(20_000)}${']'.repeat(20_000)}`]
    ])('cannot be listed for a file that %s', async (_case, content) => {
        expect(await read(content)).toEqual({
            items: [],
            incomplete: false,
            unusable:
                'deploy.yml on its default branch is not YAML that Grant can read. Open it on GitHub, which shows what is wrong, and correct it; or type the inputs it declares.',
            unusableWords: { id: 'github.file_not_yaml.default', params: { file: 'deploy.yml' } }
        })
    })

    it('takes no tag of the file’s own for anything but text', async () => {
        const found = await read(taking('tag: { description: !include secrets.txt, default: !env TOKEN }'))

        expect(found.items).toEqual([
            {
                value: 'tag',
                label: 'tag',
                description: 'secrets.txt',
                input: { type: 'text', required: false, default: 'TOKEN' }
            }
        ])
    })

    it('are not read from a file over the size a workflow has', async () => {
        const found = await read(`on: workflow_dispatch\n#${'x'.repeat(64 * 1024)}`)

        expect(found).toMatchObject({ items: [], unusable: expect.stringContaining('over 64 KB') })
    })

    it('are cut and cleaned, and what would be another value when cut is left out', async () => {
        const long = 'x'.repeat(300)
        const found = await read(
            taking(
                `ok: { description: "${long}", default: "${long}", type: choice, options: [a, "${long}", b] }`,
                `"${long}":`,
                '"{{ secrets.TOKEN }}":',
                '"tab\\tbed":'
            )
        )

        expect(found.incomplete).toBe(true)
        expect(found.items).toEqual([
            {
                value: 'ok',
                label: 'ok',
                description: 'x'.repeat(200),
                input: { type: 'choice', required: false, options: ['a', 'b'] }
            }
        ])
    })

    it('follow the file’s aliases', async () => {
        const found = await read(
            [
                'x-places: &places [eu, us]',
                'x-dispatch: &dispatch',
                '  inputs:',
                '    region: &region { type: choice, default: &first eu, options: *places }',
                '    again: *region',
                '    one: { default: *first }',
                'on: { workflow_dispatch: *dispatch }'
            ].join('\n')
        )
        const region = { type: 'choice', required: false, default: 'eu', options: ['eu', 'us'] }

        expect(found.incomplete).toBe(false)
        expect(found.items.map(({ input }) => input)).toEqual([
            region,
            region,
            { type: 'text', required: false, default: 'eu' }
        ])
    })

    // GitHub documents none of these: its own parser reads `1.10` as `1.1`, and `007` as `7`.
    it.each([
        '1.10',
        '007',
        '1.0',
        '0x1F',
        '1e3',
        '12345678901234567890',
        '-0',
        '.inf',
        'True',
        // Printed with an exponent by some, or of more digits than are certain to survive.
        '0.00001',
        '1000000000000000',
        '1234567890.123456'
    ])('do not offer %s unquoted, which GitHub may read as other text', async (scalar) => {
        const found = await read(taking(`v: { type: choice, default: ${scalar}, options: [${scalar}, a] }`))

        expect(found.incomplete).toBe(true)
        expect(found.items[0]?.input).toEqual({ type: 'choice', required: false, options: ['a'] })
    })

    it.each(['0', '-5', '0.0001', '999999999999999', '123456.789'])(
        'offer %s unquoted, which prints as it is written',
        async (number) => {
            const found = await read(taking(`v: { type: number, default: ${number} }`))

            expect(found.incomplete).toBe(false)
            expect(found.items[0]?.input?.default).toBe(number)
        }
    )

    it('offer the empty option of a choice that may be left unset', async () => {
        const found = await read(taking("v: { type: choice, default: '', options: ['', eu] }"))

        expect(found.incomplete).toBe(false)
        expect(found.items[0]?.input).toEqual({
            type: 'choice',
            required: false,
            default: '',
            options: ['', 'eu']
        })
    })

    it.each([
        ['a `required` that is a text', taking("v: { required: 'true' }")],
        ['options that are no list', taking('v: { type: choice, options: eu }')],
        ['a choice with no options', taking('v: { type: choice }')],
        ['a type there is none of', taking('v: { type: strin }')],
        ['a type that is no text', taking('v: { type: [choice] }')],
        ['an input that is no mapping', taking('v: text')],
        ['inputs that are no mapping', 'on:\n  workflow_dispatch:\n    inputs: [v]'],
        ['a trigger that is no mapping', 'on:\n  workflow_dispatch: inputs']
    ])('do not read as complete with %s', async (_case, content) => {
        expect((await read(content)).incomplete).toBe(true)
    })

    it.each([
        ['settings left empty', taking('v: { type: , required: , default: , description: }')],
        ['inputs left empty', 'on:\n  workflow_dispatch:\n    inputs:']
    ])('read as complete with %s', async (_case, content) => {
        expect((await read(content)).incomplete).toBe(false)
    })

    it('are not read from a file whose answer is over what is read of one', async () => {
        const { ctx, lookup } = await connected({ repos: app(taking('tag:')) })
        const http = ctx.http
        ctx.http = Object.assign(
            async (...[input, init]: Parameters<typeof http>) => {
                if (!String(input).includes('/contents/')) return http(input, init)
                throw new ConnectorError('response_too_large', 'api.github.com sent more than 1024 KB.', {
                    retryable: false,
                    sentToProvider: 'yes'
                })
            },
            { recorder: http.recorder }
        )

        expect(await lookup('workflow_inputs', asked)).toEqual({
            items: [],
            incomplete: false,
            unusable: 'deploy.yml is over 64 KB, so Grant does not read it. Type the inputs it declares.',
            unusableWords: { id: 'github.file_too_large', params: { file: 'deploy.yml', kb: 64 } }
        })
    })

    it('give as written what reads the same either way, and what is quoted', async () => {
        const options = '[5, 3.5, true, \'1.10\', "007", !!str 1.0]'
        const found = await read(taking(`v: { type: choice, default: '1.10', options: ${options} }`))

        expect(found.incomplete).toBe(false)
        expect(found.items[0]?.input).toEqual({
            type: 'choice',
            required: false,
            default: '1.10',
            options: ['5', '3.5', 'true', '1.10', '007', '1.0']
        })
    })

    it.each([
        ['an empty text', "default: ''", { default: '' }, false],
        ['no value', 'default:', {}, false],
        ['null', 'default: ~', {}, false],
        ['a list', 'default: [a]', {}, true],
        ['a template', "default: '{{ a }}'", {}, true],
        ['two lines', 'default: "a\\nb"', {}, true]
    ])('take a default of %s for what it is', async (_case, line, preset, incomplete) => {
        const found = await read(taking('v:', `  ${line}`))

        expect(found.incomplete).toBe(incomplete)
        expect(found.items[0]?.input).toEqual({ type: 'text', required: false, ...preset })
    })

    it.each(['constructor', 'toString', '__proto__'])('take the type %s for text', async (type) => {
        const found = await read(taking(`v: { type: ${type} }`))

        expect(found.items[0]?.input).toEqual({ type: 'text', required: false })
    })

    it('keep the words of a description apart', async () => {
        const found = await read(taking('v:', '  description: |', '    Which release', '    to\tship.'))

        expect(found.items[0]?.description).toBe('Which release to ship.')
    })

    it('say which must be sent, and that all are named where only what is said of one is short', async () => {
        const options = Array.from({ length: 101 }, (_, at) => `o${at}`).join(', ')
        const found = await read(
            taking(`long: { type: choice, options: [${options}] }`, 'set: { required: true, default: a }')
        )

        expect([found.incomplete, found.itemsWhole]).toEqual([true, true])
        expect(found.items.map(({ input }) => input?.mustSend)).toEqual([undefined, undefined])
        expect(found.items.map(({ input }) => input?.mustSendUnknown)).toEqual([undefined, undefined])
    })

    it('mark an input of which it cannot be told whether it must be sent', async () => {
        const found = await read(
            taking("text: { required: 'true' }", 'bare: words', "set: { required: 'true', default: a }")
        )

        expect([found.incomplete, found.itemsWhole]).toEqual([true, true])
        expect(found.items.map(({ input }) => input?.mustSendUnknown)).toEqual([true, true, undefined])
    })

    it('are no more than a hundred, and say when there were more', async () => {
        const found = await read(taking(...Array.from({ length: 101 }, (_, at) => `i${at}:`)))

        expect(found.items).toHaveLength(100)
        expect([found.incomplete, found.itemsWhole]).toEqual([true, undefined])
    })

    it.each([
        ['another file', { workflow: 'other.yml' }, 'its default branch'],
        ['a ref there is none of', { ref: 'gone' }, 'gone']
    ])('says where it looked for %s', async (_case, other, where) => {
        const { lookup } = await connected({ repos: app(taking('tag:')) })
        const params = { ...asked, ...other }

        const error = await refusal(lookup('workflow_inputs', params))

        expect(error).toMatchObject({
            code: 'not_found',
            message: `GitHub found no .github/workflows/${params.workflow} in acme/shop on ${where}.`,
            options: { hint: expect.stringContaining('Check the file name and the branch') }
        })
    })

    it('says which permission to give where the App may not read files', async () => {
        const { lookup } = await connected({
            repos: app(taking('tag:'), { granted: { actions: 'write', metadata: 'read' } })
        })

        const error = await refusal(lookup('workflow_inputs', asked))

        expect(error).toMatchObject({
            message: 'The GitHub App may not read the files of acme/shop.',
            options: {
                hint: expect.stringContaining('Contents: Read-only'),
                words: {
                    message: [{ id: 'github.may_not_read_files', params: { repo: 'acme/shop' } }],
                    hint: [{ id: 'github.may_not_read_files' }]
                }
            }
        })
    })

    it.each([
        [{ workflow: '' }, /by its file/],
        [{ workflow: '../secrets.yml' }, /by its file/],
        [{ workflow: '12345' }, /by its file/],
        [{ ref: '{{ release.tag }}' }, /written as a template/],
        [{ workflow: '{{ inputs.file }}.yml' }, /written as a template/],
        [{ workflow: '{{ inputs.file }}' }, /written as a template/]
    ])('asks GitHub nothing for %j', async (other, message) => {
        const { lookup, sent } = await connected({ repos: app(taking('tag:')) })

        const error = await refusal(lookup('workflow_inputs', { ...asked, ...other }))

        expect(error).toMatchObject({ code: 'invalid_request', options: { sentToProvider: 'no' } })
        expect(error.message).toMatch(message)
        expect(sent()).toEqual([])
    })

    it('asks for a new token once GitHub refuses the one it had', async () => {
        const { fake, lookup } = await connected({ repos: app(taking('tag:')) })
        fake.failNext('contents', { status: 401 })

        const error = await refusal(lookup('workflow_inputs', asked))

        expect(error).toMatchObject({ options: { retryable: true } })
        expect(values(await lookup('workflow_inputs', asked))).toEqual(['tag'])
    })

    it.each([
        ['a directory', [{ type: 'file' }]],
        ['a link', { type: 'symlink', size: 3, target: 'x' }],
        ['content in another encoding', { type: 'file', size: 3, encoding: 'none', content: '' }]
    ])('are not read from %s', async (_case, body) => {
        const { fake, lookup } = await connected({ repos: app(taking('tag:')) })
        fake.failNext('contents', { status: 200, body })

        expect(await lookup('workflow_inputs', asked)).toMatchObject({
            unusable: expect.stringContaining('is not a file Grant can read')
        })
    })

    it('are not read from bytes that are no text', async () => {
        const { fake, lookup } = await connected({ repos: app(taking('tag:')) })
        fake.failNext('contents', {
            status: 200,
            body: { type: 'file', size: 2, encoding: 'base64', content: btoa('\xff\xfe') }
        })

        expect(await lookup('workflow_inputs', asked)).toMatchObject({
            unusable: expect.stringContaining('not UTF-8 text')
        })
    })
})
