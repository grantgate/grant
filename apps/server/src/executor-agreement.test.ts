// SPDX-License-Identifier: Apache-2.0
// Publish against dispatch: actions with templates in their settings, through `checkConfig`, and through the
// request a run is sent with (`buildDispatchRequest`) to the connector.

import { parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { ConnectorError } from '@grantgate/connector-sdk'
import { createTestContext, fakeGitHub } from '@grantgate/connector-sdk/testing'
import { checkConfig, type ReleaseRecord } from '@grantgate/core'
import { describe, expect, it } from 'vitest'
import { MODULES } from './connectors.ts'
import { CHECK_CONTEXT } from './project-config.ts'
import { buildDispatchRequest, type DispatchFacts } from './run-dispatch-request.ts'

const CONNECTION = '0193f2c4-0000-7000-8000-000000000001'
const RUN = '0193d1f2-7a00-7000-8000-00000000c0de'
const NOW = new Date('2026-12-09T10:00:00Z')

const vars = {
    REPO: 'acme/app',
    OWNER: 'acme',
    METHOD: 'PUT',
    TYPE: 'form',
    AUTH: 'header',
    USER: 'ci',
    CODES: '200-299',
    ID: '/id',
    PATH: '/hooks',
    OFF: 'false',
    WAIT: '5000',
    FILE: 'deploy.yml',
    BRANCH: 'release/v1',
    HEX: '41',
    ONE: '1'
}
const secret = '{{ secrets.TOKEN }}'

const executorKindOf = (kind: 'github' | 'http') =>
    kind === 'github' ? 'github.workflow_dispatch' : 'http.request'

const documentOf = (kind: 'github' | 'http', config: object) => ({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'app', name: 'App' },
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ],
    variables: Object.entries(vars).map(([key, value]) => ({ key, value })),
    secrets: [{ name: 'TOKEN' }],
    actions: [
        {
            id: 'ship',
            label: 'Ship',
            availability: { releaseTypes: ['web'], environments: ['staging'] },
            executor: { connection: CONNECTION, kind: executorKindOf(kind), config }
        }
    ]
})

/** What publishing says of an action with these settings. */
function published(kind: 'github' | 'http', config: object) {
    const connections = new Map([
        [CONNECTION, { kind, capabilities: ['executor'], executorKinds: [executorKindOf(kind)] }]
    ])

    return checkConfig(documentOf(kind, config), { ...CHECK_CONTEXT, connections }).errors.map(
        (issue) => `${issue.code} ${issue.path}`
    )
}

/** What the preflight would have judged, for a run of that action published as it is. */
function factsOf(kind: 'github' | 'http', settings: object): DispatchFacts {
    const document = documentOf(kind, settings)
    const { config, issues } = parseConfig(document)
    const action = config?.actions[0]
    const environment = config?.environments[0]

    if (!config || !action || !environment) throw new Error(JSON.stringify(issues))

    const release: ReleaseRecord = {
        id: 'release-1',
        orgId: 'org-1',
        projectId: 'project-1',
        releaseTypeId: 'web',
        tag: 'v1.4.2',
        version: {
            raw: '1.4.2',
            scheme: 'semver',
            major: 1,
            minor: 4,
            patch: 2,
            prerelease: [],
            build: []
        },
        versionSort: '',
        commitSha: 'a'.repeat(40),
        ref: 'refs/heads/main',
        url: null,
        status: 'ready',
        source: 'api',
        fields: {},
        revision: 1,
        configRevisionId: 'revision-1',
        announcedBy: 'token:1',
        supersededBy: null,
        enrichedAt: null,
        readyAt: null,
        createdAt: NOW,
        updatedAt: NOW,
        rowVersion: 1,
        buildPending: false,
        buildAttempt: null
    }

    return {
        run: { id: RUN, number: 1 },
        snapshot: {
            document,
            config,
            action,
            environment,
            admission: {
                projectId: 'project-1',
                releaseId: release.id,
                actionId: action.id,
                environmentId: environment.id,
                configRevisionId: 'revision-1',
                releaseRevision: 1,
                inputs: {},
                reason: null,
                approvalsRequired: 0,
                expiresAt: null,
                queuedAt: NOW,
                dispatchAt: NOW
            }
        },
        project: {
            id: 'project-1',
            orgId: 'org-1',
            slug: 'app',
            name: 'App',
            publishedRevisionId: 'revision-1',
            revisionSeq: 1
        },
        release,
        calendar: {
            frozen: false,
            freezeReason: null,
            freezeEndsAt: null,
            withinBusinessHours: null,
            outsideHoursPolicy: null
        } as DispatchFacts['calendar'],
        now: NOW,
        source: 'web',
        actor: {
            id: 'u1',
            name: null,
            email: 'alice@acme.test',
            orgRole: 'member',
            roles: ['deployer']
        },
        approvers: [],
        attempt: 1,
        baseUrl: 'https://grant.example.com'
    }
}

/** Whether the run would leave for the provider; false when the connector will not send it at all. */
async function sent(kind: 'github' | 'http', config: object) {
    const built = buildDispatchRequest(factsOf(kind, config))

    if (!built.ok) return false

    const github = await fakeGitHub({
        now: () => NOW,
        repos: {
            'acme/app': {
                installationId: 1,
                workflows: {
                    'deploy.yml': { inputs: ['grant_context'] },
                    'deploy-staging.yml': { inputs: ['grant_context'] }
                }
            }
        }
    })
    const target = {
        url: 'https://deploy.acme.example',
        fetch: async () => Response.json({ id: 'b-1', url: '/b/1', logs: '/b/1/log' }, { status: 202 })
    }
    const ctx = createTestContext({
        now: NOW,
        fakes: [github, target],
        connection:
            kind === 'github'
                ? { kind, config: { apiUrl: github.url, clientId: github.clientId } }
                : { kind, config: { baseUrl: target.url } },
        secrets: { TOKEN: 'token-1', PRIVATE_KEY: github.privateKeyPem }
    })
    try {
        const executor = MODULES.get(kind)?.create(ctx).executors?.[executorKindOf(kind)]

        await executor?.dispatch(built.request('grant_run_secret'))
    } catch (error) {
        if (error instanceof ConnectorError && error.options.sentToProvider === 'no') return false
        throw error
    }

    return ctx.http.recorder.requests.length > 0
}

const workflow = { repo: 'acme/app', workflow: 'deploy.yml', ref: 'main' }

const SENDABLE: [kind: 'github' | 'http', config: object][] = [
    [
        'github',
        { repo: '{{ project.vars.REPO }}', workflow: 'deploy.yml', ref: '{{ release.commit.branch }}' }
    ],
    [
        'github',
        {
            repo: '{{ project.vars.OWNER }}/{{ project.slug }}',
            workflow: 'deploy-{{ environment.id }}.yml',
            ref: 'main'
        }
    ],
    [
        'github',
        {
            repo: 'acme/{{ project.slug }}',
            workflow: '{{ project.vars.FILE | default("ci/deploy.yml") }}',
            ref: '{{ project.vars.BRANCH | default("main") }}'
        }
    ],
    [
        'http',
        {
            method: 'PUT',
            path: '/apps/{{ project.slug }}?tag={{ release.tag }}',
            headers: { 'X-Release': '{{ release.tag }}', 'X-Key': secret },
            auth: { type: 'header', name: 'X-Auth', secret },
            contentType: 'form',
            success: { statusCodes: '200-299' },
            runRef: { pointer: '/id', urlPointer: '/url' },
            links: [{ label: '{{ release.tag }} logs', pointer: '/logs' }]
        }
    ],
    ['http', { auth: { type: 'basic', username: '{{ project.vars.USER }}', secret } }],
    ['http', { auth: { type: 'bearer', secret: `v1 ${secret}` } }],
    // A pointer may be a template altogether, and a template may complete an escape.
    ['http', { runRef: { pointer: '{{ project.vars.ID }}' } }],
    ['http', { links: [{ label: 'Logs', pointer: '{{ project.vars.ID }}' }] }],
    ['http', { path: '/a%{{ project.vars.HEX }}', runRef: { pointer: '/a~{{ project.vars.ONE }}' } }]
]

const UNSENDABLE: [kind: 'github' | 'http', config: object][] = [
    ['github', { ...workflow, repo: 'acme/group/{{ project.slug }}' }],
    ['github', { ...workflow, workflow: '.github/workflows/{{ project.slug }}.yml' }],
    ['github', { ...workflow, includeGrantContext: '{{ project.vars.OFF }}' }],
    ['github', { ...workflow, ref: secret }],
    ['http', { method: 'HEAD' }],
    ['http', { method: secret }],
    ['http', { auth: { type: 'header', name: 'Bad Name: {{ project.slug }}', secret } }],
    ['http', { auth: { type: '{{ project.vars.AUTH }}', name: 'X-Auth', secret: 'hardcoded-token' } }],
    ['http', { path: '{{ project.vars.PATH }}' }],
    ['http', { path: `/a/${secret}` }],
    ['http', { timeoutMs: '{{ project.vars.WAIT }}' }],
    ['http', { runRef: { pointer: `/${secret}` } }],
    ['http', { links: [{ label: secret, pointer: '/u' }] }]
]

/**
 * Publishing refuses these, though a run renders every setting and so still sends an action published before it
 * did. Each is refused for the reason beside it.
 */
const ONLY_PUBLISH_REFUSES: [kind: 'github' | 'http', config: object][] = [
    // One of five choices (11 §18.2), and a GET takes no mapping: publishing has to know which this is.
    ['http', { method: '{{ project.vars.METHOD }}' }],
    // One of two choices (11 §18.2), which says how the mapping is sent: fixed with the action, as its method.
    ['http', { contentType: '{{ project.vars.TYPE }}' }],
    // What counts as success (11 §18.2) is a list or a range, read whole when the action is published.
    ['http', { success: { statusCodes: '{{ project.vars.CODES }}' } }]
]

describe('publish and dispatch on an action’s settings', () => {
    it.each(SENDABLE)('both take %s settings %j', async (kind, config) => {
        expect(published(kind, config)).toEqual([])
        expect(await sent(kind, config)).toBe(true)
    })

    it.each(UNSENDABLE)('both refuse %s settings %j', async (kind, config) => {
        expect(published(kind, config)).not.toEqual([])
        expect(await sent(kind, config)).toBe(false)
    })

    it.each(ONLY_PUBLISH_REFUSES)('only publishing refuses %s settings %j', async (kind, config) => {
        expect(published(kind, config)).not.toEqual([])
        expect(await sent(kind, config)).toBe(true)
    })
})
