// SPDX-License-Identifier: Apache-2.0
// Signing in, and the pages of the organization.

import { runtime } from '../../server/src/app.docs.ts'
import { auditPage } from '../../server/src/audit-routes.docs.ts'
import { connection, connectionList, kindList } from '../../server/src/connections.docs.ts'
import { offer, pending } from '../../server/src/invitations.docs.ts'
import { settings } from '../../server/src/legacy-release-settings-routes.docs.ts'
import { signedIn as session } from '../../server/src/me.docs.ts'
import { members } from '../../server/src/members.docs.ts'
import { environmentMatrix, needsYouList, runningNow } from '../../server/src/overview.docs.ts'
import { projectPage } from '../../server/src/projects.docs.ts'
import { open } from '../../server/src/setup.docs.ts'
import { templateList } from '../../server/src/templates.docs.ts'
import { tokenPage } from '../../server/src/tokens.docs.ts'
import { type Area, endpoint, has, opens, press, refused, type State } from './area.ts'
import { AT, CHAT, HTTP, LATER, organization, organizationPermissions, project, signedIn } from './data.ts'

/** The second choice of who may use a connection: only chosen projects. */
const CHOSEN_PROJECTS = 'main fieldset input[type="radio"] >> nth=1'

const some = <T>(state: State, items: T[]) => (state.empty ? [] : items)

const secret = (name: string) => ({ name, version: 1, fingerprint: 'a1b2c3d4', updatedAt: AT })
const stored = (id: string, kind: string, kindName: string, name: string, keeps: string) => ({
    id,
    kind,
    kindName,
    name,
    status: 'ok' as const,
    statusDetail: null,
    config: kind === 'http' ? { baseUrl: 'https://deploy.acme.example' } : {},
    connectorVersion: '0.0.0',
    lastCheckedAt: AT,
    rowVersion: 1,
    createdBy: 'u-alice',
    createdAt: AT,
    updatedAt: AT,
    hookUrl: null,
    everyProject: true,
    projectIds: null,
    protectedOnly: false,
    secrets: [secret(keeps)]
})

const http = stored(HTTP, 'http', 'HTTP', 'Deploy API', 'DEPLOY_KEY')
const chat = stored(CHAT, 'google_chat', 'Google Chat', 'Team chat', 'TEAM_HOOK')

const field = { help: 'Where requests are sent.' }
const executor = {
    description: 'Runs it.',
    mapping: { target: 'body' as const, valueType: 'json' as const, secretsAllowed: 'none' as const },
    resultModes: ['fire_and_forget' as const, 'manual' as const],
    defaultResultMode: 'fire_and_forget' as const,
    supportsCancel: false,
    supportsStatus: false,
    correlation: 'none' as const,
    snippet: false
}

/** A run that waits for this person. */
export const waiting = {
    id: 'run-1',
    number: 7,
    status: 'awaiting_approval' as const,
    action: { id: 'deploy', label: 'Deploy' },
    environment: { id: 'production', name: 'Production' },
    releaseRevision: 1,
    requester: { id: 'u-bob', name: 'Bob Stone' },
    createdAt: AT,
    external: null,
    source: 'web' as const,
    startedAt: null,
    finishedAt: null,
    unstarted: 'not_yet' as const,
    dispatchUncertain: false,
    approvals: { required: 1, recorded: 0 },
    release: { id: 'rel-1', tag: 'v1.4.0', version: '1.4.0' },
    project,
    updatedAt: AT,
    expiresAt: LATER
}

const place = {
    id: 'production',
    name: 'Production',
    color: 'orange',
    protected: true,
    lastSucceeded: null,
    newest: { id: 'run-1', number: 7, status: 'awaiting_approval' as const, createdAt: AT }
}

export const organizationArea: Area = {
    endpoints: [
        endpoint('GET', 'meta', runtime, (state) => ({
            version: '0.0.0',
            baseUrl: 'https://dashboard.test',
            edition: 'node',
            configSchemaVersion: 1,
            setupRequired: state.setupRequired ?? false,
            auth: { providers: [{ id: 'github', name: 'GitHub' }], passkey: true }
        })),
        endpoint('GET', 'me', session, (state) => {
            if (state.signedOut) return refused(401, 'auth.required')
            const { role: _role, ...user } = signedIn(state)

            return {
                user: { ...user, isInstanceAdmin: false },
                organizations: state.second
                    ? [organization, { id: 'o-2', name: 'Beta', slug: 'beta' }]
                    : [organization],
                activeOrganizationId: organization.id,
                workingOrganizationId: organization.id,
                permissions: organizationPermissions(state)
            }
        }),
        endpoint('GET', 'projects', projectPage, (state) => ({
            items: some(state, [{ ...project, archived: false }]),
            nextCursor: null
        })),
        endpoint('GET', 'overview/needs-you', needsYouList, (state) => ({
            items: some(state, [{ kind: 'approval' as const, since: AT, run: waiting }]),
            more: false
        })),
        endpoint('GET', 'overview/running', runningNow, () => ({ items: [], more: false })),
        endpoint('GET', 'overview/environments', environmentMatrix, (state) => ({
            items: some(state, [{ ...project, environments: [place] }]),
            nextCursor: null
        })),
        endpoint('GET', 'org/members', members, () => ({
            items: [
                {
                    id: 'm-1',
                    userId: 'u-alice',
                    name: 'Alice Moreau',
                    email: 'alice@acme.test',
                    role: 'owner'
                },
                { id: 'm-2', userId: 'u-bob', name: 'Bob Stone', email: 'bob@acme.test', role: 'member' }
            ]
        })),
        endpoint('GET', 'org/invitations', pending, () => ({
            items: [
                {
                    id: 'i-1',
                    email: 'kim@acme.test',
                    role: 'member',
                    invitedBy: 'u-alice',
                    usable: true,
                    expiresAt: LATER,
                    createdAt: AT
                }
            ]
        })),
        endpoint('POST', 'invitations/i-1/view', offer, () => ({
            organization: { id: organization.id, name: organization.name },
            email: 'carol@acme.test',
            role: 'member',
            invitedBy: 'Alice Moreau',
            expiresAt: LATER,
            member: false
        })),
        endpoint('GET', 'setup', open, () => ({ expiresAt: LATER })),
        endpoint(
            'GET',
            'auth/passkey/list-user-passkeys',
            { none: 'the sign-in library answers it' },
            (state) => some(state, [{ id: 'pk-1', name: 'Alice laptop', createdAt: AT }])
        ),
        endpoint('GET', 'tokens', tokenPage, (state) => ({
            items: some(state, [
                {
                    id: 't-1',
                    kind: 'ci' as const,
                    projectId: project.id,
                    name: 'Release pipeline',
                    display: 'grant_ci_AbCd…wXyZ',
                    scopes: ['release.create' as const],
                    expiresAt: LATER,
                    lastUsedAt: AT,
                    lastUsedIp: '192.0.2.10',
                    revokedAt: null,
                    createdBy: 'u-alice',
                    createdAt: AT
                }
            ]),
            nextCursor: null
        })),
        endpoint('GET', 'audit', auditPage, (state) => ({
            items: some(state, [
                {
                    id: 'au-1',
                    at: AT,
                    action: 'config.revision.published' as const,
                    actor: { type: 'user' as const, id: 'u-alice', name: 'Alice Moreau' },
                    subject: { type: 'project', id: project.id, name: 'Shop' },
                    project,
                    payload: { number: 1 }
                }
            ]),
            nextCursor: null
        })),
        endpoint('GET', 'connections', connectionList, (state) => ({
            items: some(state, [http, state.hook === 'unkept' ? { ...chat, secrets: [] } : chat])
        })),
        endpoint('GET', `connections/${HTTP}`, connection, () => http),
        endpoint('PATCH', `connections/${HTTP}`, connection, () =>
            refused(409, 'connection.limits_stop_uses', {
                confirm: '0a1b2c3d',
                stops: {
                    projects: [
                        {
                            ...project,
                            uses: [
                                { kind: 'action', id: 'deploy', environments: ['staging'] },
                                { kind: 'input', id: 'deploy', input: 'branch' }
                            ]
                        }
                    ],
                    unread: 2,
                    keptSecretProjects: 1
                }
            })
        ),
        endpoint('GET', 'connections/kinds', kindList, () => ({
            items: [
                {
                    kind: 'http',
                    name: 'HTTP',
                    version: '0.0.0',
                    capabilities: ['executor' as const],
                    executorKinds: ['http.request' as const],
                    executors: [{ ...executor, kind: 'http.request' as const, name: 'HTTP request' }],
                    connection: {
                        fields: [
                            {
                                ...field,
                                key: 'baseUrl',
                                label: 'Base URL',
                                type: 'url' as const,
                                required: true
                            }
                        ],
                        secrets: [{ name: 'API_KEY', label: 'API key', help: 'Sent with each request.' }],
                        otherSecrets: { help: 'Each under the name a header gives.' },
                        setup: { kind: 'form' as const }
                    }
                },
                {
                    kind: 'google_chat',
                    name: 'Google Chat',
                    version: '0.0.0',
                    capabilities: ['notifier' as const],
                    executorKinds: [],
                    executors: [],
                    connection: { fields: [], secrets: [], setup: { kind: 'form' as const } }
                }
            ],
            localExecutors: [{ ...executor, kind: 'manual.checklist' as const, name: 'Checklist' }]
        })),
        endpoint('GET', 'templates', templateList, () => ({ items: [] })),
        endpoint(
            'GET',
            'legacy-release',
            settings,
            () => ({ repositories: {}, readable: true, secret: null }),
            '"none"'
        )
    ],
    scenes: [
        { name: 'overview', path: '/', ready: has('Production') },
        { name: 'overview empty', path: '/', state: { empty: true }, ready: 'main a[href="/projects"]' },
        { name: 'organizations', path: '/organizations', ready: has('Acme') },
        { name: 'login', path: '/login', state: { signedOut: true }, ready: has('GitHub') },
        { name: 'invitation', path: '/invitations/i-1#token=grant_invite_x', ready: has('carol@acme.test') },
        {
            name: 'setup',
            path: '/setup#token=grant_setup_x',
            state: { signedOut: true, setupRequired: true },
            ready: has('GitHub')
        },
        { name: 'passkeys', path: '/account/passkeys', ready: has('Alice laptop') },
        { name: 'members', path: '/members', ready: has('kim@acme.test') },
        {
            name: 'member removal',
            path: '/members',
            ready: has('kim@acme.test'),
            act: opens('main [data-member-action]:not([data-member-role])'),
            after: 'dialog[open] .dialog__foot button'
        },
        { name: 'tokens', path: '/tokens', ready: has('Release pipeline') },
        { name: 'audit', path: '/audit', ready: has('Alice Moreau') },
        { name: 'connections', path: '/connections', ready: has('Deploy API') },
        {
            name: 'connections empty',
            path: '/connections',
            state: { empty: true },
            ready: 'main a[href="/connections/new"]'
        },
        { name: 'new connection', path: '/connections/new', ready: 'main form input' },
        { name: 'connection', path: `/connections/${HTTP}`, ready: has('DEPLOY_KEY') },
        {
            name: 'connection for chosen projects',
            path: `/connections/${HTTP}`,
            ready: has('DEPLOY_KEY'),
            act: press(CHOSEN_PROJECTS),
            after: 'main fieldset li input'
        },
        {
            name: 'connection limits told',
            path: `/connections/${HTTP}`,
            ready: has('DEPLOY_KEY'),
            act: async (page) => {
                await press(CHOSEN_PROJECTS)(page)
                await opens('main section:has(> fieldset) > button')(page)
            },
            after: 'dialog[open] li'
        },
        { name: 'older release route', path: '/older-release-route', ready: 'main form' },
        { name: 'projects', path: '/projects', ready: has('Shop') },
        { name: 'projects empty', path: '/projects', state: { empty: true }, ready: 'main form input' },
        { name: 'import', path: '/import', ready: 'main input[type="file"]' },
        {
            name: 'palette',
            path: '/projects',
            ready: has('Shop'),
            act: opens('.palette__open'),
            after: 'dialog[open] [role="option"]'
        },
        {
            name: 'menu drawer',
            path: '/projects',
            ready: has('Shop'),
            act: opens('.top__menu'),
            after: 'dialog[open] nav a',
            only: 'phone'
        },
        { name: 'page not found', path: '/nowhere', ready: 'main a[href="/"]' }
    ]
}
