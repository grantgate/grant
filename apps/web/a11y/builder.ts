// SPDX-License-Identifier: Apache-2.0
// A project's own pages: the builder, the list of releases, access and export.

import { said } from '@grantgate/words'
import { permissionsOfProjectRoles } from '../../../packages/auth/src/rbac.ts'
import { channelTested } from '../../server/src/channel-test.docs.ts'
import { held as heldTest } from '../../server/src/channel-test-sentences.ts'
import { holders, mine } from '../../server/src/project-access.docs.ts'
import {
    checked,
    draftState,
    guardrailValues,
    history,
    oneRevision,
    publishedConfig
} from '../../server/src/project-config.docs.ts'
import { secrets as projectSecrets } from '../../server/src/project-secrets.docs.ts'
import { releasePage } from '../../server/src/release-reads.docs.ts'
import { routesTested } from '../../server/src/route-test.docs.ts'
import { rulesTested } from '../../server/src/rule-test.docs.ts'
import { setupChecklistAnswer } from '../../server/src/setup-checklist.docs.ts'
import { tested } from '../../server/src/tag-test.docs.ts'
import { type Area, endpoint, has, opens, press, refused, type State } from './area.ts'
import { AT, CHAT, HTTP, organizationPermissions, project, signedIn } from './data.ts'

/** A project with something of everything. */
const config = {
    schemaVersion: 1,
    project: { slug: 'shop', name: 'Shop', defaultChannel: 'team' },
    environments: [
        { id: 'staging', name: 'Staging', color: 'blue' },
        {
            id: 'production',
            name: 'Production',
            color: 'orange',
            protected: true,
            policies: {
                freezeDates: [
                    {
                        id: 'holidays',
                        start: '2027-12-24T00:00:00Z',
                        end: '2027-12-27T00:00:00Z',
                        reason: 'Holidays'
                    }
                ]
            }
        }
    ],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web app',
            detection: { sources: [{ kind: 'api' }, { kind: 'manual' }] },
            matching: { tagPattern: { value: 'v*' } },
            fields: [
                { key: 'notes', label: 'Release notes', type: 'text' },
                { key: 'risk', label: 'Risk', type: 'enum', options: ['low', 'high'] }
            ]
        }
    ],
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            style: 'primary',
            availability: { releaseTypes: ['web'], environments: ['staging', 'production'] },
            inputs: [{ key: 'reason', label: 'Why now', type: 'text', required: true }],
            executor: {
                kind: 'http.request',
                connection: HTTP,
                config: { path: '/deploy', headers: { 'X-Key': '{{ secrets.DEPLOY_KEY }}' } }
            },
            result: { mode: 'fire_and_forget', titles: { succeeded: 'Live at {{ project.vars.STORE_URL }}' } }
        },
        {
            id: 'check',
            label: 'Smoke test',
            availability: { releaseTypes: ['web'], environments: ['staging'] },
            executor: {
                kind: 'manual.checklist',
                config: { instructions: 'Try the shop', items: [{ id: 'cart', text: 'Add to the cart' }] }
            }
        }
    ],
    rules: [
        {
            id: 'careful',
            name: 'Test before production',
            when: 'release.fields.risk == "high"',
            // biome-ignore lint/suspicious/noThenProperty: a rule of a configuration names what it does `then`
            then: { warn: ['deploy'] },
            reason: 'A risky release is tried on staging first.'
        }
    ],
    channels: [
        {
            id: 'team',
            name: 'Release team',
            kind: 'google_chat',
            mode: 'webhook',
            connection: CHAT,
            target: 'TEAM_HOOK'
        }
    ],
    routing: [{ id: 'failures', when: 'event.status == "failed"', channels: ['team'] }],
    cards: [
        {
            event: 'run.started',
            blocks: [
                { type: 'header', title: 'Deploy of {{ release.tag }}' },
                { type: 'text', text: 'Open {{ project.vars.STORE_URL }}' }
            ]
        }
    ],
    variables: [{ key: 'STORE_URL', value: 'https://store.acme.example' }],
    secrets: [{ name: 'DEPLOY_KEY', description: 'Lets Grant start a deploy.' }]
}

/** The least a configuration can be: no action, rule, channel, card, variable or secret. */
const bare = {
    schemaVersion: 1,
    project: { slug: 'shop', name: 'Shop' },
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web app',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ]
}

/** A token alone and a URL, each written where it does not belong. */
const misplaced = {
    ...config,
    channels: [
        { ...config.channels[0], target: 'AbC-dEf_123' },
        {
            id: 'room',
            name: 'Release room',
            kind: 'google_chat',
            connection: CHAT,
            target: 'https://chat.googleapis.com/v1/spaces/A/messages?key=k&token=t'
        }
    ]
}

const document = (state: State) => (state.targets ? misplaced : state.empty ? bare : config)
const summary = { added: 1, removed: 0, changed: 2, touchesProtected: false }

export const release = {
    id: 'rel-1',
    projectId: project.id,
    type: 'web',
    tag: 'v1.4.0',
    version: '1.4.0',
    commitSha: '9f2c1ab4e7d1',
    ref: 'refs/tags/v1.4.0',
    url: 'https://example.com/releases/v1.4.0',
    status: 'ready' as const,
    revision: 1,
    fields: { notes: 'A faster cart.', risk: 'high' },
    authors: [{ name: 'Alice Moreau', login: 'alice', commits: 3 }],
    readyAt: AT,
    createdAt: AT,
    updatedAt: AT,
    source: 'api' as const,
    announcedBy: 'token:t-1',
    supersededBy: null,
    buildUrl: null,
    changesCount: 1
}

/** What the release type reads in the tag of the release. */
const read = {
    scheme: 'semver' as const,
    raw: release.version,
    major: 1,
    minor: 4,
    patch: 0,
    prerelease: [],
    build: []
}

const draft = (state: State) => ({
    id: 'r-1',
    status: 'draft' as const,
    draftVersion: 2,
    baseRevisionId: 'r-0',
    editors: ['u-alice'],
    savedAt: AT,
    savedBy: { id: 'u-alice', name: 'Alice Moreau' },
    submittedBy: null,
    submittedAt: null,
    changeSummary: summary,
    rejection: null,
    // Where it has moved, the row of a channel says to publish before a test.
    document:
        state.test === 'moved'
            ? { ...config, channels: config.channels.map((each) => ({ ...each, target: 'NEW_HOOK' })) }
            : document(state)
})

/** A save refused for a target, as the server refuses one. */
const targetRefused = () =>
    refused(422, 'config.target_refused', {
        detail: 'Nothing was saved.',
        errors: [
            {
                code: 'CFG-611',
                severity: 'error',
                path: 'channels[team].target',
                pointer: ['channels', 0, 'target'],
                ...said('CFG-611.secret', {
                    message: 'The target of a webhook channel is the name of a secret.'
                })
            }
        ]
    })

/** What became of a test card, as the server says it. */
const tried = (state: State) => {
    if (state.test === 'failed') {
        const why = said('channel_test.timed_out', {
            message: 'The chat could not be reached in time, so the card was not sent.',
            hint: 'Try again. If it keeps happening, check the network between Grant and the chat.'
        })
        return { outcome: 'failed' as const, ...why }
    }
    if (state.test === 'unknown') {
        const why = said('channel_test.unknown', {
            message: 'Grant does not know whether the card arrived.',
            hint: 'Look in the chat before you send another.'
        })
        return { outcome: 'unknown' as const, ...why }
    }
    const took = said('channel_test.sent', { message: 'The card was sent. Look for it in the chat.' })

    return { outcome: 'sent' as const, ...took }
}

const done = { state: 'done' as const, skippable: false }
/** A value of the project's own that a publish would newly send (CFG-719). */
const newlySent = {
    code: 'CFG-719',
    severity: 'warning' as const,
    path: 'actions[deploy].executor.config.headers',
    pointer: ['actions', 0, 'executor', 'config', 'headers'],
    message:
        'This action can reach a protected environment, and would send the project’s own value of `DEPLOY_KEY`.'
}

const counted = (count: number) => ({ count, unhealthy: [], refused: null })

export const builderArea: Area = {
    documents: [config, bare],
    endpoints: [
        endpoint('GET', 'projects/shop/me', mine, (state) => {
            const roles = state.readOnly ? ['viewer' as const] : []
            const held = [...organizationPermissions(state), ...permissionsOfProjectRoles(roles)]

            return {
                projectId: project.id,
                roles,
                permissions: signedIn(state).role === 'owner' ? organizationPermissions(state) : held
            }
        }),
        endpoint('GET', 'projects/shop/config', publishedConfig, (state) => ({
            revisionId: 'r-0',
            number: 1,
            publishedBy: 'u-alice',
            publishedAt: AT,
            document: document(state)
        })),
        endpoint(
            'GET',
            'projects/shop/config/draft',
            draftState,
            (state) => (state.readOnly ? refused(404, 'config.no_draft') : draft(state)),
            '"r-1.2"'
        ),
        endpoint(
            'PUT',
            'projects/shop/config/draft',
            draftState,
            (state) => (state.targets === 'refused' ? targetRefused() : draft(state)),
            '"r-1.2"'
        ),
        endpoint('POST', 'projects/shop/config/draft/validate', checked, () => ({
            valid: true as const,
            errors: [],
            warnings: [],
            summary,
            requiresApproval: false
        })),
        endpoint('POST', 'projects/shop/config/validate', checked, () => ({
            valid: true as const,
            errors: [],
            warnings: [newlySent],
            summary,
            requiresApproval: false,
            confirmProductionValues: '0a1b2c3d'
        })),
        endpoint('GET', 'projects/shop/config/revisions', history, () => ({
            items: [{ revisionId: 'r-0', number: 1, status: 'published' as const, publishedAt: AT }],
            nextCursor: null
        })),
        endpoint('GET', 'projects/shop/config/revisions/r-0', oneRevision, (state) => ({
            revisionId: 'r-0',
            number: 1,
            status: 'published' as const,
            publishedAt: AT,
            document: document(state)
        })),
        endpoint('GET', 'projects/shop/config/guardrails', guardrailValues, () => ({
            minApprovalsOnProtected: 1,
            preventSelfApprovalOnProtected: true,
            requireApprovalForProtectedScope: true
        })),
        endpoint('GET', 'projects/shop/setup-checklist', setupChecklistAnswer, () => ({
            configuration: { from: 'published' as const, unreadable: [], checked: true },
            items: [
                { ...done, key: 'source' as const, facts: counted(1) },
                {
                    ...done,
                    key: 'environments' as const,
                    facts: { count: 2, names: ['Staging', 'Production'], refused: null }
                },
                {
                    ...done,
                    key: 'release_types' as const,
                    facts: { count: 1, names: ['Web app'], withoutSource: [], refused: null }
                },
                { ...done, key: 'first_action' as const, facts: counted(2) },
                { ...done, key: 'workflow' as const, facts: { count: 1, problems: [] } },
                { ...done, key: 'channels' as const, facts: counted(1) },
                { ...done, key: 'access' as const, facts: { count: 2, nobodyRuns: [], tooFewApprovers: [] } },
                { ...done, key: 'publish' as const, facts: { revision: 1, errors: 0 } },
                {
                    key: 'first_release' as const,
                    state: 'not_done' as const,
                    skippable: false,
                    facts: { tag: null }
                }
            ]
        })),
        // Refused to who may only look, which the page takes without a word.
        endpoint('GET', 'projects/shop/secrets', projectSecrets, (state) => {
            if (state.readOnly) return refused(403, 'auth.forbidden')
            const at = { connectionId: HTTP, name: 'DEPLOY_KEY' }
            const value = {
                id: 's-1',
                ...at,
                version: 2,
                fingerprint: '1a2b3c4d',
                updatedAt: AT,
                updatedBy: 'u-alice',
                updatedByName: 'Alice Moreau',
                updatedByEmail: null
            }
            const connection = {
                id: HTTP,
                name: 'Deploy API',
                keeps: 'value' as const,
                address: 'https://deploy.acme.example',
                rowVersion: 1,
                secrets: [],
                allowed: true
            }

            const room = { connectionId: CHAT, name: 'TEAM_HOOK' }
            const posted = { ...value, id: 's-2', ...room, fingerprint: '5e6f7a8b' }
            const chat = {
                id: CHAT,
                name: 'Team chat',
                keeps: 'address' as const,
                address: null,
                rowVersion: 1,
                secrets: [],
                allowed: true
            }
            const builder = state.hook === 'builder' || state.hook === 'unkept_builder'
            const unkept = state.hook === 'unkept' || state.hook === 'unkept_builder'
            const hookChange = builder ? ('protected' as const) : ('step_up' as const)

            return state.empty
                ? { items: [], connections: [], places: [] }
                : {
                      items: unkept ? [value] : [value, posted],
                      connections: [connection, { ...chat, change: hookChange }],
                      places: [
                          { ...at, change: builder ? ('protected' as const) : ('step_up' as const) },
                          { ...room, change: builder ? ('protected' as const) : ('step_up' as const) }
                      ]
                  }
        }),
        endpoint('POST', 'projects/shop/release-types/test', tested, () => ({
            config: 'draft' as const,
            revisionId: 'r-1',
            results: [
                {
                    tag: release.tag,
                    type: 'web',
                    version: read,
                    refusal: null,
                    types: [{ type: 'web', version: read, refusal: null }]
                }
            ]
        })),
        endpoint('POST', 'projects/shop/rules/test', rulesTested, () => ({
            revisionId: 'r-1',
            rules: [{ ruleId: 'careful', problems: [] }],
            releases: [
                {
                    id: release.id,
                    tag: release.tag,
                    type: release.type,
                    status: release.status,
                    rules: [
                        {
                            ruleId: 'careful',
                            judged: [
                                {
                                    result: 'matched' as const,
                                    environments: ['production'],
                                    reason: 'A risky release is tried on staging first.',
                                    code: null,
                                    failed: null
                                }
                            ]
                        }
                    ],
                    recommended: [],
                    unreadable: []
                }
            ],
            warnings: [],
            warningWords: []
        })),
        endpoint('POST', 'projects/shop/routes/test', routesTested, () => ({
            revisionId: 'r-1',
            routes: [{ id: 'failures', result: 'matched' as const }],
            channels: [{ id: 'team', sure: true, routes: ['failures'], default: false, actions: [] }]
        })),
        endpoint('POST', 'projects/shop/channels/team/test', channelTested, (state) =>
            state.test === 'held' ? refused(429, 'rate_limited', { ...heldTest(40) }) : tried(state)
        ),
        endpoint('GET', 'projects/shop/releases', releasePage, (state) => ({
            items: state.empty
                ? []
                : [
                      {
                          ...release,
                          ran: {
                              runs: [
                                  {
                                      id: 'run-1',
                                      number: 7,
                                      status: 'awaiting_approval' as const,
                                      releaseRevision: 1,
                                      environment: { id: 'production', name: 'Production' }
                                  }
                              ],
                              onlyWithoutEnvironment: false,
                              unfinished: true,
                              olderRunsNotRead: false
                          }
                      }
                  ],
            nextCursor: null
        })),
        endpoint('GET', 'projects/shop/access', holders, () => ({
            items: [
                {
                    userId: 'u-bob',
                    name: 'Bob Stone',
                    email: 'bob@acme.test',
                    roles: ['approver' as const],
                    expiresAt: null,
                    grantedBy: 'u-alice',
                    grantedByName: 'Alice Moreau',
                    grantedAt: AT
                }
            ]
        }))
    ],
    scenes: [
        { name: 'project', path: '/projects/shop', ready: 'main textarea' },
        {
            name: 'project values to confirm',
            path: '/projects/shop',
            ready: 'main textarea',
            act: press('#configuration-check'),
            after: 'main input[type="checkbox"]'
        },
        { name: 'configure', path: '/projects/shop/configure', ready: has('Smoke test') },
        { name: 'environments', path: '/projects/shop/configure/environments', ready: has('Staging') },
        {
            name: 'environments help',
            path: '/projects/shop/configure/environments',
            ready: has('Production'),
            act: press('main .helpbtn'),
            after: '.helppanel .lede'
        },
        {
            // The sheet and its `?` are for those who can change it, which a phone is not.
            name: 'environment sheet help',
            path: '/projects/shop/configure/environments',
            ready: has('Production'),
            act: async (page) => {
                await opens('.envs > li:nth-child(2) .envbig__says .btn')(page)
                await press('dialog[open] .helpbtn')(page)
            },
            after: 'dialog[open] .helppanel .lede',
            only: 'wide'
        },
        {
            name: 'environment opened',
            path: '/projects/shop/configure/environments',
            ready: has('Staging'),
            act: press('main .envbig__says .btn.edits'),
            after: '[data-help="environment.policies.stepUp"]',
            only: 'wide'
        },
        { name: 'release types', path: '/projects/shop/configure/release-types', ready: has('Web app') },
        {
            name: 'release type',
            path: '/projects/shop/configure/release-types/web',
            // The tags of the latest releases are tried once the releases are read.
            ready: '.tagtest .ledger'
        },
        { name: 'actions', path: '/projects/shop/configure/actions', ready: has('Smoke test') },
        {
            name: 'actions empty',
            path: '/projects/shop/configure/actions',
            state: { empty: true },
            ready: 'main .empty'
        },
        {
            name: 'actions new',
            path: '/projects/shop/configure/actions',
            ready: has('Smoke test'),
            act: opens('.toolbar .btn--main'),
            after: 'dialog[open] input',
            only: 'wide'
        },
        { name: 'action', path: '/projects/shop/configure/actions/deploy', ready: has('Why now') },
        {
            // Closed, a section says in one line what is set in it.
            name: 'action folded',
            path: '/projects/shop/configure/actions/deploy',
            ready: has('Why now'),
            act: async (page) => {
                // Each press leaves one head fewer to match, so it is the first that is pressed every time.
                const open = page.locator('main .fold[open] > .fold__head')
                for (let left = await open.count(); left > 0; left--) await open.first().click()
            },
            after: 'main .fold:not([open])'
        },
        {
            // The rules are tried against the latest releases after a pause, which no open request shows.
            name: 'rules',
            path: '/projects/shop/configure/rules',
            ready: '.rulerow__hits:not(:empty)'
        },
        {
            name: 'rule',
            path: '/projects/shop/configure/rules/careful',
            ready: '.tester__tag'
        },
        {
            // The start that waits for an environment, with what counts there and what it holds back.
            name: 'rules new waiting',
            path: '/projects/shop/configure/rules',
            ready: '.rulerow__hits:not(:empty)',
            act: async (page) => {
                await opens('main .btn--main.edits')(page)
                await press('dialog[open] fieldset label:nth-of-type(3)')(page)
            },
            after: 'dialog[open] .choices',
            only: 'wide'
        },
        { name: 'cards', path: '/projects/shop/configure/cards', ready: has('Release notes') },
        {
            // The card the project wrote itself, whose blocks are the form.
            name: 'card written',
            path: '/projects/shop/configure/cards',
            ready: has('Release notes'),
            act: (page) => page.locator('main .cardevent').nth(3).click(),
            after: 'main .cardblock'
        },
        { name: 'channels', path: '/projects/shop/configure/channels', ready: has('Team chat') },
        {
            name: 'route opened',
            path: '/projects/shop/configure/channels',
            ready: has('Team chat'),
            act: press('main [data-change]'),
            after: '.routes__editor',
            only: 'wide'
        },
        {
            name: 'channels empty',
            path: '/projects/shop/configure/channels',
            state: { empty: true },
            ready: 'main .empty'
        },
        {
            name: 'channels new',
            path: '/projects/shop/configure/channels',
            ready: has('Team chat'),
            act: opens('.toolbar .btn--main'),
            after: 'dialog[open] input',
            only: 'wide'
        },
        {
            // A name no one keeps a webhook URL under: said in the form, with the way to where it is set.
            name: 'channels webhook unkept',
            path: '/projects/shop/configure/channels',
            state: { hook: 'unkept' },
            ready: has('Team chat'),
            act: opens('main .ledger .edits >> nth=0'),
            after: 'dialog[open] [role="status"] a',
            only: 'wide'
        },
        ...(['sent', 'failed', 'unknown', 'held'] as const).map((test) => ({
            name: `channels test ${test}`,
            path: '/projects/shop/configure/channels',
            state: { test },
            ready: has('Team chat'),
            act: press('main .channels__test button'),
            after:
                test === 'held'
                    ? '.channels__test .note--fail'
                    : '.channels__test [role="status"] p:not(.soft)',
            // A refusal is an alert, and one that did not go is told as a fault.
            expectsError: test === 'held' || test === 'failed'
        })),
        {
            name: 'channels test address missing',
            path: '/projects/shop/configure/channels',
            state: { hook: 'unkept' },
            ready: '.channels__test a'
        },
        {
            name: 'channels test address asked for',
            path: '/projects/shop/configure/channels',
            state: { hook: 'unkept_builder' },
            ready: '.channels__test p.soft'
        },
        {
            name: 'channels test publish first',
            path: '/projects/shop/configure/channels',
            state: { test: 'moved' },
            ready: '.channels__test p.soft'
        },
        {
            name: 'channels targets not shown',
            path: '/projects/shop/configure/channels',
            state: { targets: 'stored' },
            ready: has('Release room')
        },
        {
            name: 'channels save refused',
            path: '/projects/shop/configure/channels',
            state: { targets: 'refused' },
            ready: has('Release room'),
            act: async (page) => {
                await opens('main tbody button.edits')(page)
                await page.locator('dialog[open] input').first().fill('Releases')
                await press('dialog[open] button[type="submit"]')(page)
            },
            after: 'main .issues',
            expectsError: true,
            only: 'wide'
        },
        {
            name: 'config save refused',
            path: '/projects/shop',
            state: { targets: 'refused' },
            ready: 'main textarea.input--code',
            act: async (page) => {
                const written = { schemaVersion: 1, channels: [{ id: 'team', target: 'AbC-dEf_123' }] }
                await page
                    .locator('main textarea.input--code')
                    .first()
                    .fill(JSON.stringify(written, null, 4))
                await press('main .actions .btn--main')(page)
            },
            after: 'main .issues',
            expectsError: true
        },
        {
            name: 'history targets not shown',
            path: '/projects/shop',
            state: { targets: 'stored' },
            ready: 'main textarea.input--code',
            act: async (page) => {
                await press('main [data-help="revision.history"] button')(page)
                await press('main .revs button')(page)
            },
            after: 'main [data-help="revision.history"] pre'
        },
        { name: 'variables', path: '/projects/shop/configure/variables', ready: has('TEAM_HOOK') },
        {
            name: 'variables secret',
            path: '/projects/shop/configure/variables',
            ready: has('Deploy API'),
            act: opens('main [data-at] button'),
            after: 'dialog[open] input[type="password"]'
        },
        {
            name: 'variables secret delete',
            path: '/projects/shop/configure/variables',
            ready: has('Deploy API'),
            act: opens('main [data-at] button >> nth=1'),
            after: 'dialog[open] button[type="submit"]'
        },
        {
            name: 'variables webhook',
            path: '/projects/shop/configure/variables',
            ready: has('Team chat'),
            act: opens(`main [data-at="${CHAT}"] button`),
            after: 'dialog[open] input[type="password"]'
        },
        {
            name: 'variables webhook delete',
            path: '/projects/shop/configure/variables',
            ready: has('Team chat'),
            act: opens(`main [data-at="${CHAT}"] button >> nth=1`),
            after: 'dialog[open] button[type="submit"]'
        },
        {
            name: 'variables webhook unkept',
            path: '/projects/shop/configure/variables',
            state: { hook: 'unkept' },
            ready: has('Team chat')
        },
        {
            name: 'variables webhook builder',
            path: '/projects/shop/configure/variables',
            state: { hook: 'builder' },
            ready: has('Team chat')
        },
        {
            name: 'variables webhook linked',
            path: `/projects/shop/configure/variables?secret=NEW_HOOK&connection=${CHAT}`,
            ready: has('Team chat')
        },
        {
            name: 'variables empty',
            path: '/projects/shop/configure/variables',
            state: { empty: true },
            ready: 'main .empty'
        },
        {
            name: 'variables read only',
            path: '/projects/shop/configure/variables',
            state: { readOnly: true },
            ready: has('STORE_URL')
        },
        {
            name: 'variables new',
            path: '/projects/shop/configure/variables',
            ready: has('STORE_URL'),
            act: opens('.toolbar .btn--main'),
            after: 'dialog[open] input',
            only: 'wide'
        },
        {
            name: 'variables new refused',
            path: '/projects/shop/configure/variables',
            ready: has('STORE_URL'),
            act: async (page) => {
                await opens('.toolbar .btn--main')(page)
                await page.locator('dialog[open] input').first().fill('not a name')
                await press('dialog[open] button[type=submit]')(page)
            },
            after: 'dialog[open] [aria-invalid="true"]',
            expectsError: true,
            only: 'wide'
        },
        { name: 'export', path: '/projects/shop/export', ready: 'main input[type="radio"]' },
        { name: 'releases', path: '/projects/shop/releases', ready: has('1.4.0') },
        {
            name: 'releases empty',
            path: '/projects/shop/releases',
            state: { empty: true },
            ready: 'main .empty'
        },
        {
            name: 'releases read only',
            path: '/projects/shop/releases',
            state: { readOnly: true },
            ready: has('1.4.0')
        },
        { name: 'new release', path: '/projects/shop/releases/new', ready: 'main form input' },
        { name: 'project audit', path: '/projects/shop/audit', ready: has('Alice Moreau') },
        { name: 'access', path: '/projects/shop/access', ready: has('Bob Stone') }
    ]
}
