// SPDX-License-Identifier: Apache-2.0
// The lists of a GitHub connection against the fake GitHub (.plan/11 §17.8): what is offered, with which
// token it is read, where the reading stops, and what each refusal says.

import { ConnectorError, type ConnectorInstance } from '@grantgate/connector-sdk'
import {
    createTestContext,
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
            { resource: 'workflows', params: ['repo'] },
            { resource: 'branches', params: ['repo'] },
            { resource: 'tags', params: ['repo'] }
        ])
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
        [403, 'GitHub refused to list the branches of acme/shop.', 'IP allow list'],
        [404, 'GitHub found no branches to list in acme/shop.', 'still in the App installation'],
        [500, 'Listing a repository’s branches failed: the provider answered HTTP 500.', 'having trouble']
    ])('says what a %s means, without GitHub’s words', async (status, message, hint) => {
        const { fake, lookup } = await connected({ repos })
        fake.failNext('branches', { status, body: { message: 'words of GitHub' } })

        const error = await refusal(lookup('branches', { repo: 'acme/shop' }))

        expect(error.message).toBe(message)
        expect(`${error.message} ${error.options.hint}`).toContain(hint)
        expect(`${error.message} ${error.options.hint}`).not.toContain('words of GitHub')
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
