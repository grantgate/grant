// SPDX-License-Identifier: Apache-2.0
// The request a preview shows: made as the dispatch job makes it, with nothing within a connector's reach.

import { createRunTokens } from '@grantgate/auth'
import { parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import {
    type ConnectorContext,
    ConnectorError,
    type ConnectorModule,
    MASK,
    parseEgressAllowPrivate,
    RUN_TOKEN_LENGTH
} from '@grantgate/connector-sdk'
import { calendarAt, parseVersion, type ReleaseRecord, versionSortKey } from '@grantgate/core'
import type { ConnectionRow } from '@grantgate/db'
import { describe, expect, it, vi } from 'vitest'
import { connectionOf, type PreviewPorts, type RequestFacts, requestOf } from './dry-run-request.ts'

const ORG = '0193d1f2-0000-7000-8000-0000000000aa'
const PROJECT = '0193d1f2-0000-7000-8000-0000000000bb'
const CONNECTION = '0193d1f2-0000-7000-8000-000000000001'
const URL_OF = 'https://deploy.acme.example'
const now = new Date('2026-12-07T08:00:00Z')

const connection: ConnectionRow = {
    id: CONNECTION,
    orgId: ORG,
    kind: 'http',
    name: 'Acme target',
    config: { baseUrl: URL_OF },
    status: 'ok',
    statusDetail: null,
    connectorVersion: '0.0.0',
    lastCheckedAt: null,
    createdBy: null,
    projectIds: null,
    protectedOnly: false,
    rowVersion: 1,
    createdAt: now,
    updatedAt: now,
    secrets: [{ id: 's-1', name: 'API_TOKEN', version: 1, fingerprint: '', updatedAt: now }]
}

const version = parseVersion('v1.2.0', { scheme: 'semver' }) as NonNullable<ReturnType<typeof parseVersion>>

const release: ReleaseRecord = {
    id: '0193d1f2-0000-7000-8000-0000000000cc',
    orgId: ORG,
    projectId: PROJECT,
    releaseTypeId: 'web',
    tag: 'v1.2.0',
    version,
    versionSort: versionSortKey(version, now),
    commitSha: null,
    ref: null,
    url: null,
    status: 'ready',
    source: 'api',
    fields: {},
    authors: [],
    changes: [],
    changesCount: 0,
    buildUrl: null,
    revision: 1,
    configRevisionId: '0193d1f2-0000-7000-8000-0000000000dd',
    announcedBy: 'token:ci',
    supersededBy: null,
    enrichedAt: null,
    readyAt: now,
    createdAt: now,
    updatedAt: now,
    rowVersion: 1,
    buildPending: false,
    buildAttempt: null
}

const http = (config: object = {}, mapping: object = { tag: '{{ release.tag }}' }) => ({
    executor: { kind: 'http.request', connection: CONNECTION, config: { path: '/deploy', ...config } },
    mapping
})

function facts(action: object): RequestFacts {
    const { config, issues } = parseConfig({
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        environments: [{ id: 'staging', name: 'Staging' }],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ],
        actions: [
            {
                id: 'ship',
                label: 'Ship',
                availability: { releaseTypes: ['web'], environments: ['staging'] },
                ...action
            }
        ]
    })
    if (!config) throw new Error(JSON.stringify(issues))
    const environment = config.environments[0] as (typeof config.environments)[number]
    const calendar = calendarAt(environment, now, config.project.timezone)
    if (calendar.kind === 'unavailable') throw new Error('the test calendar cannot be read')

    return {
        project: {
            id: PROJECT,
            orgId: ORG,
            slug: 'web',
            name: 'Web',
            archived: false,
            publishedRevisionId: null
        } as RequestFacts['project'],
        config,
        action: config.actions[0] as (typeof config.actions)[number],
        environment,
        release,
        deploymentRuns: [],
        person: { id: 'u1', name: 'Kim', email: 'kim@acme.test', orgRole: 'owner', roles: [] },
        calendar: calendar.state,
        now,
        inputs: {},
        reason: undefined,
        approvals: 0
    }
}

const ports = (more: Partial<PreviewPorts> = {}): PreviewPorts => ({
    store: { listProjectSecrets: async () => [], getConnection: async () => connection },
    clock: { now: () => now },
    baseUrl: 'https://grant.example/',
    privateAccess: { cidrs: [], hostnames: [] },
    ...more
})

/** A connector of the test's own in the HTTP one's place. */
const stub = (preview: (ctx: ConnectorContext) => Promise<unknown>) =>
    new Map([
        [
            'http',
            {
                create: (ctx: ConnectorContext) => ({
                    executors: { 'http.request': { preview: () => preview(ctx) } }
                })
            } as unknown as ConnectorModule
        ]
    ])

const shown = (body?: string) => ({
    request: { method: 'POST', url: URL_OF, headers: {}, ...(body !== undefined && { body }) },
    secrets: [],
    notes: []
})

describe('the request of a preview', () => {
    it('masks each secret where it goes, says which are set, and gives no run token', async () => {
        const made = await requestOf(
            facts(
                http({
                    auth: { type: 'bearer', secret: '{{ secrets.API_TOKEN }}' },
                    headers: { 'x-key': 'id={{ secrets.OTHER }}' }
                })
            ),
            ports()
        )

        expect(made.request).toMatchObject({
            url: `${URL_OF}/deploy`,
            headers: { authorization: `Bearer ${MASK}`, 'x-key': `id=${MASK}` },
            body: '{"tag":"v1.2.0"}'
        })
        expect(made.secrets).toEqual([
            { name: 'OTHER', set: false },
            { name: 'API_TOKEN', set: true }
        ])
        expect(made.grantContext).toMatchObject({
            token: MASK,
            callbackUrl: 'https://grant.example/api/v1/runs/00000000-0000-0000-0000-000000000000'
        })
    })

    it('gives a connector no way to a provider, a secret, a signature or a kept token', async () => {
        const reached: unknown[] = []
        const modules = stub(async (ctx) => {
            reached.push(await ctx.secrets.get('API_TOKEN'), await ctx.secrets.getOptional('API_TOKEN'))
            reached.push(await ctx.kv.get('token'))
            await ctx.kv.set('token', 'kept', 600)
            for (const reach of [
                () => ctx.http(URL_OF),
                () => ctx.crypto.signJwtRs256({}, 'key'),
                () => ctx.crypto.hmacSha256('key', 'data')
            ]) {
                reached.push(await reach().then(() => 'reached', String))
            }
            return shown()
        })

        await requestOf(facts(http()), ports({ modules }))
        await requestOf(facts(http()), ports({ modules }))
        const once = [
            MASK,
            undefined,
            undefined,
            ...Array(3).fill('Error: A preview sends, signs and keeps nothing.')
        ]

        expect(reached).toEqual([...once, ...once])
    })

    it('names the field of a template that cannot be rendered, without a word of publishing', async () => {
        const made = await requestOf(facts(http({ path: '/deploy/{{ release.fields.nope }}' })), ports())

        expect(made.request).toBeNull()
        expect(made.requestError).toContain('`executor.config.path`')
        expect(made.requestError).toContain('Correct the action.')
        expect(made.requestError).not.toContain('publish')
    })

    it('renders nothing of a secret that a template tries to change', async () => {
        const made = await requestOf(
            facts(http({ headers: { 'x-key': '{{ secrets.API_TOKEN | upper }}' } })),
            ports()
        )

        expect(made.request).toBeNull()
        expect(made.requestError).toContain('header 1')
    })

    it('answers the start of a body that is very long, with no character cut in two', async () => {
        const long = `x${'é'.repeat(200_000)}`
        const made = await requestOf(facts(http()), ports({ modules: stub(async () => shown(long)) }))
        const request = made.request as { body: string; bodyCut?: boolean }

        expect(request.bodyCut).toBe(true)
        expect(new TextEncoder().encode(request.body).length).toBe(256 * 1024 - 1)
        expect(long.startsWith(request.body)).toBe(true)
    })

    it('says what a connector refused, with what to do', async () => {
        const modules = stub(async () => {
            throw new ConnectorError('invalid_request', 'The URL is not usable.', {
                retryable: false,
                sentToProvider: 'no',
                hint: 'Set another.'
            })
        })
        const made = await requestOf(facts(http()), ports({ modules }))

        expect(made).toMatchObject({ request: null, requestError: 'The URL is not usable. Set another.' })
    })

    it('says nothing of what else a connector threw, and logs only its class', async () => {
        const error = vi.fn()
        const modules = stub(async () => {
            throw new TypeError('v1.2.0 and the settings')
        })
        const made = await requestOf(facts(http()), ports({ modules, log: { error } }))

        expect(made.requestError).toBe(
            'The request could not be built. Ask a Grant administrator to check the server’s log.'
        )
        expect(error.mock.calls).toEqual([
            [{ kind: 'http.request', errorName: 'TypeError' }, 'a request could not be previewed']
        ])
    })

    it('shows the words of a checklist, which sends nothing', async () => {
        const checklist = {
            executor: {
                kind: 'manual.checklist',
                config: { instructions: 'Ship {{ release.tag }}', items: [{ id: 'a', text: 'Check' }] }
            }
        }

        expect(await requestOf(facts(checklist), ports())).toMatchObject({
            request: { instructions: 'Ship v1.2.0', items: [{ id: 'a', text: 'Check' }] }
        })
    })

    it.each([
        [
            'the connection is gone',
            http(),
            ports({ store: { listProjectSecrets: async () => [], getConnection: async () => undefined } }),
            'The action has no connection, or it is gone. Choose one for the action.'
        ],
        [
            'no connector offers it',
            { executor: { kind: 'grant.internal' } },
            ports(),
            'This Grant cannot run a `grant.internal` action, so a run would not be sent. Choose another executor for the action, or check its connection.'
        ],
        [
            'its connector has no such executor',
            http(),
            ports({
                modules: new Map([['http', { create: () => ({}) } as unknown as ConnectorModule]])
            }),
            'This Grant cannot run a `http.request` action, so a run would not be sent. Choose another executor for the action, or check its connection.'
        ],
        [
            'its connector cannot preview it',
            http(),
            ports({
                modules: new Map([
                    [
                        'http',
                        {
                            create: () => ({ executors: { 'http.request': {} } })
                        } as unknown as ConnectorModule
                    ]
                ])
            }),
            'A `http.request` action cannot be previewed: its connector does not show what it would send. To see it, start a run where that is safe.'
        ]
    ])('says why there is none when %s', async (_, action, given, why) => {
        expect(await requestOf(facts(action), given)).toMatchObject({ request: null, requestError: why })
    })
})

describe('where a preview says a request would not go', () => {
    const at = (baseUrl: string, more: Partial<PreviewPorts> = {}) =>
        requestOf(
            facts(http()),
            ports({
                store: {
                    listProjectSecrets: async () => [],
                    getConnection: async () => ({ ...connection, config: { baseUrl } })
                },
                ...more
            })
        )

    const notSent = (why: string) => `Grant would not send this: ${why}`
    const inside =
        'If Grant must reach this service inside your network, add it to GRANT_EGRESS_ALLOW_PRIVATE.'

    it.each([
        ['http://deploy.acme.example', notSent(`deploy.acme.example must be reached over https. ${inside}`)],
        [
            'https://deploy.acme.example:22',
            notSent(
                "Port 22 is not allowed. Use 443 or 8443, or add the host to the connection's host allowlist."
            )
        ],
        ['https://127.0.0.1', notSent(`127.0.0.1 points at a private address (127.0.0.1). ${inside}`)],
        ['https://10.0.0.5', notSent(`10.0.0.5 points at a private address (10.0.0.5). ${inside}`)]
    ])('blocks %s', async (baseUrl, why) => {
        const made = await at(baseUrl)

        // Once, though the connection's address and the request's are both judged.
        expect(made.blocked).toEqual([why])
        expect(made.request).not.toBeNull()
    })

    it('takes an address this server allows', async () => {
        const made = await at('http://10.0.0.5', {
            privateAccess: parseEgressAllowPrivate('10.0.0.0/8')
        })

        expect(made.blocked).toEqual([])
    })

    it('says of a name that it is looked up only when the run is sent', async () => {
        const made = await at(URL_OF)

        expect(made.blocked).toEqual([])
        expect(made.notes).toContain(
            '`deploy.acme.example` is looked up only when the run is sent, and refused then if it leads to an address Grant does not call.'
        )
    })

    it('says nothing of a lookup for an address written as numbers', async () => {
        const made = await at('https://93.184.216.34')

        expect(made.blocked).toEqual([])
        expect(made.notes.join()).not.toContain('looked up')
    })
})

describe('the connection of a preview', () => {
    it.each([
        ['turned off', { status: 'disabled' as const }, /is turned off, so a run would not be sent/],
        ['of another kind', { kind: 'github' }, /cannot run `http\.request`/]
    ])('blocks one that is %s', async (_, change, why) => {
        const made = await requestOf(
            facts(http({ auth: { type: 'bearer', secret: '{{ secrets.API_TOKEN }}' } })),
            ports({
                store: {
                    listProjectSecrets: async () => [],
                    getConnection: async () => ({ ...connection, ...change })
                }
            })
        )

        expect(made.blocked).toEqual(expect.arrayContaining([expect.stringMatching(why)]))
    })
})

describe('a secret the request names', () => {
    const action = http({ auth: { type: 'bearer', secret: '{{ secrets.API_TOKEN }}' } })
    /** A connection with no secret of its own, and what the project keeps. */
    const made = (own: { connectionId: string; name: string }[]) =>
        requestOf(
            facts(action),
            ports({
                store: {
                    listProjectSecrets: async () => own as never,
                    getConnection: async () => ({ ...connection, secrets: [] })
                }
            })
        )

    it('blocks where neither the project nor the connection keeps it', async () => {
        const { blocked, secrets } = await made([])

        expect(blocked).toEqual([expect.stringMatching(/has a secret API_TOKEN, so a send would fail/)])
        expect(secrets).toEqual([{ name: 'API_TOKEN', set: false }])
    })

    it('is set where the project keeps it for this connection, and for no other', async () => {
        const own = await made([{ connectionId: connection.id, name: 'API_TOKEN' }])

        expect(own.blocked).toEqual([])
        expect(own.secrets).toEqual([{ name: 'API_TOKEN', set: true }])

        const elsewhere = await made([{ connectionId: 'another', name: 'API_TOKEN' }])

        expect(elsewhere.secrets).toEqual([{ name: 'API_TOKEN', set: false }])
    })
})

describe('a connection judged without a request', () => {
    const workflow = {
        executor: {
            kind: 'github.workflow_dispatch',
            connection: CONNECTION,
            config: { repo: 'acme/app', workflow: 'deploy.yml' }
        }
    }

    it('lacks what its kind always needs, and has an address of its own that is not called', async () => {
        const github = {
            ...connection,
            kind: 'github',
            config: { clientId: 'Iv1', apiUrl: 'https://10.0.0.5/api/v3', webUrl: 'https://127.0.0.1' },
            secrets: []
        }
        const judged = await connectionOf(
            facts(workflow),
            ports({ store: { listProjectSecrets: async () => [], getConnection: async () => github } })
        )

        // Not WEBHOOK_SECRET, which nothing needs, nor the web address, which nothing is sent to.
        expect(judged.problems).toEqual([
            'The connection `Acme target` has no secret PRIVATE_KEY, so a send would fail. Set it on the connection’s page.',
            expect.stringMatching(/^Grant would not send this: 10\.0\.0\.5 points at a private address/)
        ])
        expect(judged.unusable).toBeUndefined()
    })

    const judged = async (limits: Partial<ConnectionRow>, guarded = false) => {
        const tried = facts(workflow)
        const environment = { ...(tried.environment as NonNullable<RequestFacts['environment']>) }
        const github = { ...connection, kind: 'github', config: {}, ...limits }
        github.secrets = [{ id: 's-2', name: 'PRIVATE_KEY', version: 1, fingerprint: '', updatedAt: now }]
        const store = { listProjectSecrets: async () => [], getConnection: async () => github }

        return connectionOf(
            { ...tried, environment: { ...environment, protected: guarded } },
            ports({ store })
        )
    }

    it('is blocked where the project may not use it', async () => {
        expect(await judged({ projectIds: [] }, true)).toMatchObject({
            problems: [
                'This project may not use the connection `Acme target`, so a run would not be sent. Ask an owner or admin of the organization to allow the project.'
            ]
        })
        expect((await judged({ projectIds: [PROJECT.toUpperCase()] })).problems).toEqual([])
    })

    it('is blocked outside a protected environment where it sends only to one', async () => {
        expect((await judged({ protectedOnly: true })).problems).toEqual([
            expect.stringContaining('sends only to protected environments, and this is not one')
        ])
        expect((await judged({ protectedOnly: true }, true)).problems).toEqual([])
        const none = await connectionOf(
            { ...facts(workflow), environment: null },
            ports({
                store: {
                    listProjectSecrets: async () => [],
                    getConnection: async () => ({ ...connection, kind: 'github', protectedOnly: true })
                }
            })
        )
        expect(none.problems).toContainEqual(expect.stringContaining('sends only to protected environments'))
    })

    it('says both that it is off and that it cannot run the action', async () => {
        const other = { ...connection, status: 'disabled' as const }
        const judged = await connectionOf(
            facts(workflow),
            ports({ store: { listProjectSecrets: async () => [], getConnection: async () => other } })
        )

        expect(judged.problems).toEqual([expect.stringContaining('is turned off'), judged.unusable as string])
        expect(judged.unusable).toContain('cannot run `github.workflow_dispatch`')
    })
})

describe('what a preview leaves out', () => {
    const added = 'Headers added on the way, such as `user-agent` and `content-length`, are not shown.'

    it('says of a request that the headers added on the way are not shown, and of a checklist nothing', async () => {
        expect((await requestOf(facts(http()), ports())).notes).toContain(added)

        const checklist = {
            executor: {
                kind: 'manual.checklist',
                config: { instructions: 'Ship', items: [{ id: 'a', text: 'Check' }] }
            }
        }

        expect((await requestOf(facts(checklist), ports())).notes).not.toContain(added)
    })

    it('measures with a token as long as the ones Grant issues', async () => {
        expect((await createRunTokens().issue()).token).toHaveLength(RUN_TOKEN_LENGTH)
    })
})
