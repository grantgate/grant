// SPDX-License-Identifier: Apache-2.0
import { RUN_STATUSES, type RunStatus } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import {
    alice,
    approval,
    at,
    bob,
    configOf,
    factsOf,
    finished,
    gone,
    nameless,
    type Options,
    people,
    release,
    run,
    TOKEN
} from './run-card.fixtures.ts'
import { runCardPlacements, runEventNamespace, runWasSent } from './run-card.ts'

describe('where a run is shown', () => {
    /** `a` is the run's approval card, `r` its release's; `+` posts a card where there is none. */
    const shown = (status: RunStatus, sent: boolean, approvalsRequired: number) =>
        runCardPlacements({ status, sent, approvalsRequired })
            .map((each) => `${each.card[0]}:${each.status}${each.posts ? '+' : ''}`)
            .join(' ')

    const TABLE: Record<RunStatus, [string, string, string, string]> = {
        // status: [never sent, none asked | never sent, asked | sent, none asked | sent, asked]
        created: ['', '', '', ''],
        blocked: ['', '', '', ''],
        awaiting_approval: ['', 'a:awaiting_approval+', '', 'a:awaiting_approval+'],
        queued: ['', 'a:queued', '', 'a:queued'],
        running: ['r:running+', 'a:queued r:running+', 'r:running+', 'a:queued r:running+'],
        succeeded: ['r:succeeded+', 'a:queued r:succeeded+', 'r:succeeded+', 'a:queued r:succeeded+'],
        failed: ['r:failed+', 'a:queued r:failed+', 'r:failed+', 'a:queued r:failed+'],
        timed_out: ['r:timed_out+', 'a:queued r:timed_out+', 'r:timed_out+', 'a:queued r:timed_out+'],
        // Never sent, so only the approval card; with none, the release's, or nobody would see it.
        dispatch_failed: [
            'r:dispatch_failed+',
            'a:dispatch_failed',
            'r:dispatch_failed+',
            'a:queued r:dispatch_failed+'
        ],
        cancelled: ['', 'a:cancelled', 'r:cancelled+', 'a:queued r:cancelled+'],
        rejected: ['', 'a:rejected', '', 'a:rejected'],
        expired: ['', 'a:expired', '', 'a:expired']
    }

    it.each(RUN_STATUSES)('shows a run that is %s, sent or not, asked or not', (status) => {
        expect([
            shown(status, false, 0),
            shown(status, false, 2),
            shown(status, true, 0),
            shown(status, true, 2)
        ]).toEqual(TABLE[status])
    })

    it('takes a run as sent once it has a token or a start', () => {
        expect(runWasSent({ callbackTokenHash: null, startedAt: null })).toBe(false)
        expect(runWasSent({ callbackTokenHash: 'hash', startedAt: null })).toBe(true)
        expect(runWasSent({ callbackTokenHash: null, startedAt: new Date() })).toBe(true)
    })
})

const eventOf = (options: Options = {}) => runEventNamespace(factsOf(options))

describe('what a run’s event holds', () => {
    it('holds who asked and who approved, by name or else a verified address', () => {
        const event = eventOf({
            run: finished(),
            people: people({ decisions: [approval(bob), approval(bob), approval(nameless), approval(gone)] })
        })

        expect(event.run.requestedBy).toEqual({ name: 'Alice', email: 'alice@acme.test' })
        expect(event.run.approvedBy).toEqual([
            { name: 'Bob', email: null },
            { name: 'carol@acme.test', email: 'carol@acme.test' }
        ])
    })

    it('keeps the requester as the actor, whoever ended the run', () => {
        const event = eventOf({ run: finished({ source: 'chat' }), people: people({ endedBy: bob }) })

        expect(event.actor).toMatchObject({ ...alice, source: 'chat' })
    })

    it('holds maps of nothing for a requester Grant no longer has', () => {
        const event = eventOf({ run: finished(), people: people({ requester: null }) })

        expect(event.run.requestedBy).toEqual({ name: null, email: null })
        expect(event.actor).toMatchObject({ id: null, name: null, email: null, source: 'web' })
    })

    it('counts a waiting run’s approvals only while their approvers may still give them', () => {
        const decisions = [approval(bob, { counts: false }), approval(nameless)]
        const names = (status: RunStatus) =>
            eventOf({ run: run({ status }), people: people({ decisions }) }).run.approvedBy.map(
                (person) => person.name
            )

        expect(names('awaiting_approval')).toEqual(['carol@acme.test'])
        expect(names('expired')).toEqual(['carol@acme.test'])
        // Once queued it had enough, and keeps who gave them.
        expect(names('queued')).toEqual(['Bob', 'carol@acme.test'])
    })

    it('keeps every approval of a run that was cancelled after it was queued, though it was not sent', () => {
        const given = people({ decisions: [approval(bob, { counts: false }), approval(nameless)] })
        const approvers = (queued: boolean) =>
            eventOf({ run: run({ status: 'cancelled', queued }), people: given }).run.approvedBy

        expect(approvers(true)).toHaveLength(2)
        expect(approvers(false)).toHaveLength(1)
    })

    it('hides a credential in the reason and in the run’s link', () => {
        const event = eventOf({
            run: finished({
                reason: `Using ${TOKEN} at https://u:pw@acme.test/x`,
                externalUrl: 'https:///u:pw@ci.example.com/runs/1'
            })
        })

        expect(event.run.reason).toBe('Using [REDACTED:github-token] at [REDACTED:link]')
        expect(event.run.externalUrl).toBeNull()
        expect(
            eventOf({ run: finished({ externalUrl: 'https://ci.example.com/runs/1' }) }).run.externalUrl
        ).toBe('https://ci.example.com/runs/1')
    })

    it('hides a credential in the name of anyone it names', () => {
        const named = (id: string) => ({ id, name: `Ann ${TOKEN}`, email: null })
        const event = eventOf({
            people: people({ requester: named('u-ann'), decisions: [approval(named('u-ben'))] })
        })
        const hidden = 'Ann [REDACTED:github-token]'

        expect(event.run.requestedBy.name).toBe(hidden)
        expect(event.run.approvedBy.map(({ name }) => name)).toEqual([hidden])
        expect(event.actor.name).toBe(hidden)
    })

    it('holds nothing of a build that a later one replaced, but the tag and its version', () => {
        const rebuilt = release({
            revision: 2,
            status: 'building',
            url: 'https://acme.test/build/2',
            // Read again from the tag: the row's is the later build's.
            version: {
                scheme: 'semver',
                raw: '9.0.0',
                major: 9,
                minor: 0,
                patch: 0,
                prerelease: [],
                build: []
            }
        })
        const { release: held } = eventOf({ run: finished(), release: rebuilt })

        expect(held).toMatchObject({
            tag: 'v1.4.2',
            type: 'web',
            revision: 1,
            status: null,
            source: null,
            url: null,
            commit: { sha: null, shortSha: null, message: null, branch: null },
            fields: {},
            version: { raw: '1.4.2', major: 1, minor: 4, patch: 2 }
        })
        expect(eventOf({ run: finished() }).release).toMatchObject({
            status: 'ready',
            source: 'api',
            commit: { branch: 'main' },
            fields: { track: 'stable' }
        })
    })

    it('takes the environment as admitted, and its calendar as published', () => {
        const admitted = configOf((document) => {
            document.environments = [
                { id: 'staging', name: 'Staging' },
                { id: 'production', name: 'Production', protected: true }
            ]
        })
        const published = configOf((document) => {
            document.environments = [
                {
                    id: 'production',
                    name: 'Live',
                    policies: {
                        freezeDates: [
                            {
                                id: 'sale',
                                start: '2026-12-11T00:00:00Z',
                                end: '2026-12-12T00:00:00Z',
                                reason: 'Sale'
                            }
                        ]
                    }
                }
            ]
        })

        expect(eventOf({ run: finished(), config: published, admitted }).environment).toMatchObject({
            name: 'Production',
            protected: true,
            order: 1n,
            frozen: true,
            freezeReason: 'Sale'
        })
        // Gone from the published revision: the admitted one is all there is.
        const removed = configOf((document) => {
            document.environments = [{ id: 'staging', name: 'Staging' }]
            document.actions[0].availability.environments = ['staging']
        })

        expect(eventOf({ run: finished(), config: removed, admitted }).environment).toMatchObject({
            name: 'Production',
            frozen: false,
            order: 1n
        })
        // And the other way about, should the admitted revision lack it.
        expect(eventOf({ run: finished(), config: published, admitted: removed }).environment).toMatchObject({
            name: 'Live',
            order: 0n
        })
        expect(eventOf({ run: finished({ environmentId: null }) }).environment).toBeNull()
    })

    it('reads the action as it was when the run was admitted', () => {
        const admitted = configOf((document) => {
            document.actions[0].label = 'Ship it'
        })

        expect(eventOf({ run: finished(), admitted }).action).toMatchObject({ label: 'Ship it' })
    })

    it('dates a start and an end on the release’s card only', () => {
        expect(eventOf({ run: finished() }).run).toMatchObject({
            startedAt: at('10:10'),
            durationSeconds: 252n
        })
        expect(eventOf({ run: finished(), card: 'approval' }).run).toMatchObject({
            startedAt: null,
            finishedAt: null,
            durationSeconds: null,
            status: 'queued'
        })
    })
})
