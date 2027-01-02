// SPDX-License-Identifier: Apache-2.0
// What is done with a release: its page, the runs, and the page a chat link opens.

import { pressed } from '../../server/src/link-routes.docs.ts'
import { releaseActionsAnswer } from '../../server/src/release-action-routes.docs.ts'
import { releaseDetail } from '../../server/src/release-reads.docs.ts'
import { eventPage, oneRun, runFilters, runPage } from '../../server/src/run-read-routes.docs.ts'
import { type Area, endpoint, has, refused } from './area.ts'
import { release } from './builder.ts'
import { AT, LATER, organization, project } from './data.ts'
import { waiting } from './organization.ts'

const offer = (order: number) => ({
    id: 'deploy',
    label: 'Deploy',
    style: 'primary' as const,
    dangerous: false,
    recommended: order === 0,
    recommendReason: order === 0 ? 'Try it here first.' : null,
    warnings: order === 1 ? [{ ruleId: 'careful', reason: 'A risky release.' }] : [],
    inputs: [
        {
            key: 'reason',
            label: 'Why now',
            type: 'text' as const,
            help: '',
            required: true,
            conditional: false,
            supported: true,
            default: null,
            options: []
        }
    ],
    confirm: order === 1 ? { kind: 'typed' as const, expected: 'v1.4.0', headerValue: 'v1.4.0' } : null,
    reasonRequired: order === 1,
    stepUp: false,
    approvalsRequired: order,
    blocked: null
})

const held = { id: 'run-4', number: 4, status: 'running' as const }

/** A rule refuses in the first place, a lock in the second. */
const refusal = (order: number) =>
    order === 0
        ? {
              code: 'run.rule_blocked' as const,
              title: 'A project rule blocks this action',
              detail: 'Choose another action, or ask a project builder to review the matching rules.',
              words: { id: 'run.rule_blocked.ask' },
              reasons: [
                  { ruleId: 'careful', reason: 'A risky release.' },
                  {
                      ruleId: 'quiet',
                      reason: 'Rule "Quiet hours" matched',
                      words: { id: 'rule.matched', params: { name: 'Quiet hours' } }
                  }
              ]
          }
        : {
              code: 'run.lock_conflict' as const,
              title: 'Another run holds the lock',
              detail: 'Wait for run #4 to end.',
              words: { id: 'run.lock_conflict.wait', params: { number: 4 } },
              holder: held
          }

export const operateArea: Area = {
    endpoints: [
        endpoint('GET', 'releases/rel-1', releaseDetail, () => ({
            release,
            changes: [
                {
                    sha: '9f2c1ab4e7d1',
                    message: 'Make the cart faster',
                    author: { name: 'Alice Moreau', login: 'alice' },
                    pr: 12,
                    prUrl: 'https://example.com/pull/12',
                    issues: ['SHOP-3'],
                    committedAt: AT
                }
            ],
            project,
            events: [{ id: 1, type: 'announced' as const, actor: 'token:t-1', payload: {}, createdAt: AT }],
            olderEvents: false,
            deployments: {
                staging: { status: 'succeeded' as const, runNumber: 1, finishedAt: AT },
                production: { status: null, runNumber: null, finishedAt: null }
            }
        })),
        endpoint('GET', 'releases/rel-1/actions', releaseActionsAnswer, (state) => ({
            releaseId: release.id,
            releaseRevision: 1,
            configRevisionId: 'r-0',
            draftVersion: null,
            // A newer server's, which the page has no words for.
            incomplete: state.refused ? 'Some actions are not shown.' : null,
            places: ['staging', 'production'].map((id, order) => ({
                environment: {
                    id,
                    name: order === 0 ? 'Staging' : 'Production',
                    protected: order === 1,
                    color: order === 0 ? ('blue' as const) : ('orange' as const),
                    order
                },
                lastSucceeded: null,
                blocked: null,
                actions: [state.refused ? { ...offer(order), blocked: refusal(order) } : offer(order)]
            }))
        })),
        // Asked of this server only in the scene that refuses it; elsewhere the page answers itself.
        endpoint('GET', 'events', { none: 'a stream has no answer to parse' }, () =>
            refused(429, 'rate_limited')
        ),
        endpoint('GET', 'runs', runPage, (state) => ({
            items: state.empty ? [] : [waiting],
            nextCursor: null
        })),
        endpoint('GET', 'projects/shop/runs/filters', runFilters, () => ({
            requesters: { items: [{ id: 'u-bob', name: 'Bob Stone' }], more: false }
        })),
        endpoint('GET', 'projects/shop/runs/7', oneRun, () => ({
            run: {
                ...waiting,
                environment: { id: 'production', name: 'Production', protected: true },
                release: { ...waiting.release, commitSha: release.commitSha },
                reason: 'The fix for the cart.',
                inputs: [{ key: 'reason', label: 'Why now', value: 'The fix for the cart.' }],
                releaseChanged: false,
                executor: 'http.request' as const,
                resultMode: 'fire_and_forget' as const,
                timeoutAt: null,
                result: null,
                checklist: null,
                approval: {
                    required: 1,
                    counting: 0,
                    expiresAt: LATER,
                    decisions: [],
                    approvers: { roles: ['approver'], named: 0, unsupportedGroups: 0 },
                    mine: { canApprove: true, canReject: true, blocked: null, rejectBlocked: null }
                }
            },
            events: [],
            olderEvents: false
        })),
        endpoint('GET', 'runs/run-1/events', eventPage, () => ({ events: [], newerEvents: false })),
        endpoint('GET', 'links/token', pressed, () => ({
            link: { id: 'l-1', expiresAt: LATER },
            organizationId: organization.id,
            requester: { id: 'u-alice', name: 'Alice Moreau', email: 'alice@acme.test' },
            project,
            release: {
                id: release.id,
                tag: release.tag,
                version: release.version,
                type: release.type,
                status: release.status,
                revision: release.revision
            },
            pressedRevision: 1,
            configRevisionId: 'r-0',
            action: { id: 'deploy', label: 'Deploy', style: 'primary' as const, inputs: [] },
            environment: { id: 'production', name: 'Production', protected: true, color: 'orange' as const },
            outdated: null
        }))
    ],
    scenes: [
        { name: 'confirm a link', path: '/l/token', ready: has('Production') },
        { name: 'release', path: '/projects/shop/releases/rel-1', ready: has('Make the cart faster') },
        {
            name: 'release pressed',
            path: '/projects/shop/releases/rel-1',
            ready: has('Make the cart faster'),
            // The last place is the guarded one, whose form asks for the most.
            act: (page) => page.locator('main .offer button').last().click(),
            after: 'main .place--open form input'
        },
        {
            name: 'release refused',
            path: '/projects/shop/releases/rel-1',
            state: { refused: true },
            ready: 'main .offer button:disabled',
            // What says that actions are missing is announced as a warning is.
            expectsError: true
        },
        { name: 'runs', path: '/projects/shop/runs', ready: has('#7') },
        // The frame says that the page is not told of changes.
        {
            name: 'runs not live',
            path: '/projects/shop/runs',
            state: { stream: 'refused' },
            ready: '.top__following'
        },
        { name: 'runs empty', path: '/projects/shop/runs', state: { empty: true }, ready: 'main .empty' },
        { name: 'run', path: '/projects/shop/runs/7', ready: has('The fix for the cart.') },
        // As the links of a card open it: the line a person lands on, and the form that goes with it.
        { name: 'run to approve', path: '/projects/shop/runs/7?intent=approve', ready: '.landed' },
        { name: 'run to reject', path: '/projects/shop/runs/7?intent=reject', ready: '.decide textarea' },
        { name: 'run to cancel', path: '/projects/shop/runs/7?intent=cancel', ready: '.landed' },
        {
            name: 'run of another organization',
            path: '/projects/shop/runs/7?intent=approve&org=o-2',
            state: { second: true },
            ready: 'main .btn--main'
        }
    ]
}
