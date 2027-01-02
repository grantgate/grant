// SPDX-License-Identifier: Apache-2.0
import { RUN_STATUSES, type RunStatus } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import {
    alice,
    approval,
    at,
    bob,
    type Change,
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
import {
    RUN_EVENT_NULLS,
    routeRunEvent,
    runCardPlacements,
    runEventNamespace,
    runScope,
    runWasSent
} from './run-card.ts'
import type { RunReleaseSnapshot } from './run-release-snapshot.ts'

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

    it('holds where its release has been deployed, and nothing of that for a build since replaced', () => {
        const there = {
            releaseId: release().id,
            environmentId: 'production',
            actionId: 'ship',
            releaseRevision: 1,
            number: 3,
            status: 'succeeded' as const,
            finishedAt: at('09:00')
        }
        const held = eventOf({ run: finished(), deploymentRuns: [there] }).release

        expect(held.succeededEnvironments).toEqual(['production'])
        expect(held.deployments.production).toMatchObject({ status: 'succeeded', runNumber: 3 })
        const after = eventOf({
            run: finished(),
            release: release({ revision: 2 }),
            deploymentRuns: [{ ...there, releaseRevision: 2 }]
        }).release
        expect(after.succeededEnvironments).toEqual([])
        expect(after.deployments.production?.status).toBeNull()
    })

    it('holds nothing of a build that a later one replaced, but the tag and its version', () => {
        const rebuilt = release({
            revision: 2,
            status: 'building',
            url: 'https://acme.test/build/2',
            buildUrl: 'https://acme.test/runs/2',
            changes: [
                {
                    sha: '',
                    message: 'of the later build',
                    authorName: null,
                    authorLogin: null,
                    prNumber: null,
                    prUrl: null,
                    issueKeys: [],
                    committedAt: null
                }
            ],
            changesCount: 400,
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
            version: { raw: '1.4.2', major: 1, minor: 4, patch: 2 },
            buildUrl: null,
            changesTruncated: false
        })
        expect(runScope(factsOf({ run: finished(), release: rebuilt })).release.changes).toEqual([])
        expect(eventOf({ run: finished() }).release).toMatchObject({
            status: 'ready',
            source: 'api',
            commit: { branch: 'main' },
            fields: { track: 'stable' }
        })
    })

    const kept: RunReleaseSnapshot = {
        v: 1,
        commitSha: 'f'.repeat(40),
        ref: 'refs/heads/release',
        url: 'https://acme.test/build/1',
        fields: { track: 'canary' },
        authors: [{ name: 'Ann', login: null, commits: 1 }]
    }

    it('takes of a replaced build what the run kept, and only of a replaced one', () => {
        const later = release({ revision: 2, url: 'https://acme.test/build/2' })

        expect(eventOf({ run: finished(), release: later, snapshot: kept }).release).toMatchObject({
            tag: 'v1.4.2',
            revision: 1,
            status: null,
            source: null,
            url: 'https://acme.test/build/1',
            commit: { sha: 'f'.repeat(40), shortSha: 'f'.repeat(9), branch: 'release' },
            fields: { track: 'canary' },
            authors: [{ name: 'Ann' }]
        })
        // The same build: the row has the newer word on it.
        expect(eventOf({ run: finished(), snapshot: kept }).release).toMatchObject({
            url: null,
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

// What publishing says may be null in a route (condition-nulls.ts).
it('lists what a run’s event may hold null as it is', () => {
    const nulls = (map: object | null) =>
        Object.entries(map ?? {}).flatMap(([key, value]) => (value === null ? [key] : []))
    const bare = eventOf({ run: run({ reason: null }) })
    const full = eventOf({ run: finished({ externalUrl: 'https://ci.acme.test/1' }) })

    expect(nulls(bare.run)).toEqual(Object.keys(RUN_EVENT_NULLS.run))
    expect(nulls(bare.environment)).toEqual(Object.keys(RUN_EVENT_NULLS.environment))
    // Once everything has happened, only what is always null is.
    expect(nulls(full.run)).toEqual(['attempt'])
})

describe('where a run’s event is routed', () => {
    const channelsFor = (change: Change, options: Options = {}) =>
        routeRunEvent(factsOf({ run: finished(), config: configOf(change), ...options }))
    const ids = (change: Change, options?: Options) =>
        channelsFor(change, options).channels.map((channel) => channel.id)
    const notify =
        (events: string[], channels: string[], routing: unknown[] = []): Change =>
        (document) => {
            document.actions[0].notify = [{ events, channels }]
            document.routing = routing
        }
    const routes =
        (...list: Array<{ when: string; channels?: string[]; stop?: boolean }>): Change =>
        (document) => {
            document.routing = list.map((route, index) => ({
                id: `r${index}`,
                channels: ['oncall'],
                ...route
            }))
        }

    it('adds the action’s own channels to the default one or the routed ones, once each', () => {
        expect(ids(notify(['run.finished'], ['audit', 'releases']))).toEqual(['releases', 'audit'])
        expect(
            ids(
                notify(
                    ['run.finished'],
                    ['audit', 'oncall'],
                    [{ id: 'prod', when: 'event.environment.protected', channels: ['oncall'] }]
                )
            )
        ).toEqual(['oncall', 'audit'])
    })

    it('adds them only for the events named', () => {
        expect(ids(notify(['run.started'], ['audit']))).toEqual(['releases'])
    })

    it('takes the admitted action’s channels when the action is gone', () => {
        const admitted = configOf(notify(['run.finished'], ['audit']))

        expect(
            ids(
                (document) => {
                    document.actions = []
                },
                { admitted }
            )
        ).toEqual(['releases', 'audit'])
    })

    it('routes on what the run’s event holds', () => {
        const slow = routes({
            when: "event.type == 'run.finished' && event.run.durationSeconds > 240 && event.run.number == 7"
        })

        expect(ids(slow)).toEqual(['oncall'])
    })

    it('judges a route by what was sent, which the card’s own event does not show', () => {
        const announced = {
            run: finished({ reason: `Using ${TOKEN}`, externalUrl: 'https://u:pw@ci.example.com/runs/1' }),
            release: release({ url: 'ssh://git@git.example.com/acme/web', ref: 'main' })
        }
        const config = routes({
            when: "event.release.url.startsWith('ssh://git@') && event.run.reason.contains('ghp_') && event.run.externalUrl.startsWith('https://u:pw@')"
        })

        expect(channelsFor(config, announced)).toMatchObject({ channels: [{ id: 'oncall' }], failed: [] })
        expect(eventOf(announced)).toMatchObject({
            release: { url: null },
            run: { reason: 'Using [REDACTED:github-token]', externalUrl: null }
        })
    })

    const rebuilt = { release: release({ revision: 2 }) }

    it.each([
        "event.release.fields.track == 'stable'",
        "event.release.fields['track'] == 'stable'",
        "event.release['fields'].track == 'stable'",
        "event.release.commit.branch.startsWith('main')",
        "event.release.commit.branch != 'main'",
        "event.release.status == 'ready'",
        "event.release.source != 'api'",
        'event.release.url == null',
        "event['release']['status'] == 'ready'",
        '!has(event.release.url)',
        'size(event.release.authors) == 0',
        "!event.release.authors.exists(a, a.login == 'ann')",
        'event.release.buildUrl == null',
        'event.release.deployments.production.status == null',
        'size(event.release.succeededEnvironments) == 0'
    ])('does not match %s once the release was built again, and still tells the default channel', (when) => {
        expect(channelsFor(routes({ when }), rebuilt)).toMatchObject({
            channels: [{ id: 'releases' }],
            failed: []
        })
        expect(channelsFor(routes({ when }))).toMatchObject({ failed: [] })
    })

    // The map of deployments is keyed by environment, and stays a map whatever an environment is called.
    it.each([
        'has(event.release.deployments)',
        'has(event.release.deployments.production)',
        "has(event.release.deployments.production) || event.release.deployments.production.status == 'x'"
    ])('knows %s of a release built again, with an environment whose id is constructor', (when) => {
        const change: Change = (document) => {
            document.environments.push({ id: 'constructor', name: 'Constructor' })
            routes({ when })(document)
        }

        expect(channelsFor(change, rebuilt)).toMatchObject({ channels: [{ id: 'oncall' }], failed: [] })
    })

    // 07 §4.8: an event carries no change list, so what it says of one is the same of every build.
    it.each([
        '!event.release.changesTruncated',
        'size(event.release.changes) == 0',
        'event.release.changes == [] && !("x" in event.release.changes)'
    ])('still routes a rebuilt release by %s', (when) => {
        expect(channelsFor(routes({ when }), rebuilt)).toMatchObject({
            channels: [{ id: 'oncall' }],
            failed: []
        })
    })

    it('judges no route by what the run kept: it is what a card shows, not what was announced', () => {
        const config = routes({ when: "event.release.fields.track == 'canary'" })
        const snapshot = {
            v: 1 as const,
            commitSha: null,
            ref: null,
            url: null,
            fields: { track: 'canary' }
        }

        expect(channelsFor(config, { ...rebuilt, snapshot })).toMatchObject({
            channels: [{ id: 'releases' }],
            failed: []
        })
    })

    it('still routes a rebuilt release by its tag and version, and passes over a masked stop route', () => {
        const config = routes(
            { when: "event.release.fields.track == 'internal'", channels: ['audit'], stop: true },
            { when: "event.release.tag == 'v1.4.2' && event.release.version.minor == 4" }
        )

        expect(ids(config, rebuilt)).toEqual(['oncall'])
    })

    it.each([
        "event.run.requestedBy.email == 'alice@acme.test'",
        "event.run.requestedBy.email.endsWith('@acme.test')",
        "event.actor.name.startsWith('Al')",
        "event.run['requestedBy'].email.startsWith('alice')",
        "event['run'].requestedBy.name == 'Alice'",
        "event.actor.id == 'u-alice'"
    ])('takes %s for no match when Grant has no such person', (when) => {
        const nobody = { people: people({ requester: null }) }

        expect(channelsFor(routes({ when }))).toMatchObject({ channels: [{ id: 'oncall' }] })
        expect(channelsFor(routes({ when }), nobody)).toMatchObject({
            channels: [{ id: 'releases' }],
            failed: []
        })
    })

    it.each([
        "event.run.requestedBy.email != 'bot@acme.test'",
        "event.run.requestedBy != {'name': 'x', 'email': 'y'}",
        "event.actor.email != 'bot@acme.test'",
        "!(event.actor.email in ['bot@acme.test'])"
    ])('does not take %s for true of an address nobody knows', (when) => {
        const unproven = { people: people({ requester: bob, decisions: [] }) }

        expect(channelsFor(routes({ when }), unproven)).toMatchObject({
            channels: [{ id: 'releases' }],
            failed: []
        })
    })

    it('still routes by a name it has, of someone whose address it lacks', () => {
        const config = routes({ when: "event.run.requestedBy.name == 'Bob' && event.actor.id == 'u-bob'" })

        expect(ids(config, { people: people({ requester: bob }) })).toEqual(['oncall'])
    })

    it.each([
        "event.run.approvedBy[0].name == 'x'",
        "event.run.approvedBy.all(p, p.name != 'x')",
        'size(event.run.approvedBy) == 0'
    ])('takes %s for no match when an approver cannot be named', (when) => {
        const deleted = { people: people({ decisions: [approval(gone)] }) }

        expect(channelsFor(routes({ when }), deleted)).toMatchObject({
            channels: [{ id: 'releases' }],
            failed: []
        })
    })

    it.each([
        "event.actor.orgRole != 'admin'",
        "event.actor['orgRole'] == null",
        "!('admin' in event.actor.roles)",
        "event['actor'].roles.all(r, r != 'admin')",
        'size(event.actor.groups) == 0',
        'has(event.actor.groups)'
    ])('does not match %s: a run’s event holds no roles or groups of its actor', (when) => {
        expect(channelsFor(routes({ when }))).toMatchObject({ channels: [{ id: 'releases' }], failed: [] })
    })

    it.each([
        '[event].exists(e, e.release.url == null)',
        "event['rel' + 'ease'].tag != ''",
        'size(event) > 0',
        "[event.actor].exists(a, a.orgRole != 'admin')",
        "event.actor[project.name] == 'x'"
    ])('takes %s to read everything it could', (when) => {
        expect(channelsFor(routes({ when }))).toMatchObject({ channels: [{ id: 'releases' }], failed: [] })
    })

    const waiting = { run: run({ reason: null }) }

    // A function or an operator given no value is a failure like any other: the author guards it.
    it.each([
        "event.run.reason.contains('Hotfix')",
        'event.run.durationSeconds > 240',
        'event.run.startedAt.getHours() > 9',
        "event.run.externalUrl.startsWith('https://')",
        "event.release.url.startsWith('https://')",
        "event.environment.freezeReason.contains('audit')"
    ])('fails closed on %s where there is no value', (when) => {
        expect(channelsFor(routes({ when, stop: true }), waiting)).toMatchObject({
            channels: [],
            failed: [{ routeId: 'r0' }]
        })
    })

    it.each([
        "event.run.reason != null && event.run.reason.contains('Hotfix')",
        // Read under a value that is not there: it could not have matched.
        "event.release.url.host == 'acme.test'"
    ])('does not fail %s, and so still asks the default channel', (when) => {
        expect(channelsFor(routes({ when, stop: true }), waiting)).toMatchObject({
            channels: [{ id: 'releases' }],
            failed: []
        })
    })

    it('still asks whether there is a value, and fails over one that is there', () => {
        const none = { run: run({ reason: null }) }

        expect(ids(routes({ when: 'event.run.reason == null' }), none)).toEqual(['oncall'])
        expect(channelsFor(routes({ when: 'int(event.run.reason) > 0' }), { run: run() })).toMatchObject({
            channels: [],
            failed: [{ routeId: 'r0' }]
        })
    })

    // Whether a map is there is known, whatever is not known under it: these are the guards publishing names.
    it.each([
        "event.actor != null && event.actor.source == 'web'",
        "has(event.actor) && event.actor.source == 'web'",
        "event.run != null && event.run.status == 'succeeded'"
    ])('matches %s though something under it is not known', (when) => {
        const unaddressed = { people: people({ requester: bob }) }

        expect(ids(routes({ when }), unaddressed)).toEqual(['oncall'])
    })

    it('matches a guard of the release built again, but not what was replaced', () => {
        const config = (when: string) => routes({ when })

        expect(ids(config("event.release != null && event.release.tag == 'v1.4.2'"), rebuilt)).toEqual([
            'oncall'
        ])
        expect(ids(config("'fields' in event.release && event.release.tag != ''"), rebuilt)).toEqual([
            'oncall'
        ])
        expect(ids(config('event.release.url == null'), rebuilt)).toEqual(['releases'])
        expect(
            ids(config('event.release.commit != null && event.release.commit.sha == null'), rebuilt)
        ).toEqual(['releases'])
    })

    // A name not known is never guessed: a route matches only where it is true whatever the name holds.
    it.each([
        "event.status == 'succeeded' || event.actor.orgRole == 'owner'",
        "event.actor.orgRole == 'owner' || event.status == 'succeeded'",
        "!(event.actor.orgRole == 'owner' && event.status == 'failed')",
        "has(event.actor.roles) || event.status == 'succeeded'",
        "'admin' in event.actor.roles || event.status == 'succeeded'",
        "event.actor.roles.all(r, r != 'admin') || event.status == 'succeeded'"
    ])('matches %s, which needs no value that is not known, and stops there', (when) => {
        const config = routes({ when, stop: true }, { when: 'true', channels: ['audit'] })

        expect(ids(config)).toEqual(['oncall'])
    })

    it.each([
        "event.status == 'failed' || event.actor.orgRole == 'owner'",
        "event.status == 'succeeded' && event.actor.orgRole != 'owner'",
        "!has(event.actor.orgRole) || event.status == 'failed'",
        "!('admin' in event.actor.roles) && event.status == 'succeeded'"
    ])('leaves out %s, whose answer depends on a name that is not known', (when) => {
        const config = routes({ when, stop: true }, { when: 'true', channels: ['audit'] })

        expect(channelsFor(config)).toMatchObject({ channels: [{ id: 'audit' }], failed: [] })
    })

    const passedOver = { channels: [{ id: 'audit' }], failed: [] }
    const stopThenAudit = (when: string) =>
        routes({ when, stop: true }, { when: 'true', channels: ['audit'] })

    // Every name not known is hidden wherever it stands, on a side the other side settles too.
    it.each<[string, string, Options]>([
        ['!has(event.actor.roles)', 'event.actor.orgRole == null', {}],
        ["!('roles' in event.actor)", 'event.actor.orgRole == null', {}],
        ['!has(event.actor.roles)', 'event.release.url == null', rebuilt]
    ])('leaves out %s || %s, in either order', (left, right, options) => {
        for (const when of [`${left} || ${right}`, `${right} || ${left}`]) {
            expect(channelsFor(stopThenAudit(when), options), when).toMatchObject(passedOver)
        }
    })

    // A map on the way to a name is not hidden for it, though something else under the map is not known.
    it.each<[string, string, Options]>([
        ['has(event.run.reason)', "event.run.reason.contains('Hotfix')", {}],
        ['has(event.actor.name)', "event.actor.name == 'Alice'", {}],
        ['has(event.release.tag)', "event.release.tag == 'v1.4.2'", rebuilt]
    ])('matches %s && %s, in either order', (left, right, options) => {
        for (const when of [`${left} && ${right}`, `${right} && ${left}`]) {
            expect(ids(stopThenAudit(when), options), when).toEqual(['oncall'])
        }
    })

    it.each(['true || size(event) > 0', 'size(event) > 0 || now.getFullYear() > 2000', 'event != null'])(
        'matches %s, true whatever the event taken whole holds',
        (when) => {
            expect(ids(stopThenAudit(when))).toEqual(['oncall'])
        }
    )

    it('leaves out with the event taken whole whatever else reads it', () => {
        const when = "event.status == 'succeeded' || size(event) > 0"

        expect(channelsFor(stopThenAudit(when))).toMatchObject(passedOver)
    })

    it('knows nothing of a freeze or of business hours where the calendar cannot be read', () => {
        const unreadable = (when: string) => {
            const config = configOf(stopThenAudit(when))
            // More dates than any configuration may hold.
            Object.assign(config.environments[0] as object, { policies: { freezeDates: Array(10_000) } })

            return routeRunEvent(factsOf({ run: finished(), config }))
        }

        for (const when of [
            'event.environment.frozen == null',
            'event.environment.freezeReason == null',
            'event.environment.withinBusinessHours == null',
            '!has(event.environment.frozen) || event.environment.frozen != true'
        ]) {
            expect(unreadable(when), when).toMatchObject(passedOver)
            expect(channelsFor(stopThenAudit(when)), when).toMatchObject({ failed: [] })
        }
        expect(unreadable("event.environment.name == 'Production'").channels).toMatchObject([
            { id: 'oncall' }
        ])
        expect(ids(stopThenAudit('event.environment.frozen == false'))).toEqual(['oncall'])
    })

    // Only what a name not known fails of is passed over.
    it('fails a route over the cost limit, whatever in it is not known', () => {
        const huge = { release: release({ fields: { track: 'a'.repeat(70_000) } }) }
        const when = "event.actor.orgRole == 'owner' || event.status == 'succeeded'"

        expect(channelsFor(stopThenAudit(when), huge)).toMatchObject({
            channels: [],
            failed: [{ routeId: 'r0', code: 'EXP-203' }]
        })
    })

    it.each([
        "event.actor.orgRole == 'owner' || event.release.fields.missing == 'x'",
        "!has(event.actor.roles) && event.release.fields.missing == 'x'"
    ])('fails %s over the field that is not there', (when) => {
        expect(channelsFor(stopThenAudit(when))).toMatchObject({
            channels: [],
            failed: [{ routeId: 'r0' }]
        })
    })

    it('judges routes by a name as it was sent', () => {
        const hostile = { people: people({ requester: { id: 'u', name: TOKEN, email: 'u@acme.test' } }) }

        expect(ids(routes({ when: `event.run.requestedBy.name == '${TOKEN}'` }), hostile)).toEqual(['oncall'])
    })

    it('still routes by the rest of the actor', () => {
        const when = "has(event.actor) && event.actor.source == 'web' && event.actor.name == 'Alice'"

        expect(ids(routes({ when }))).toEqual(['oncall'])
    })

    it('takes an approver with no address for no match too', () => {
        const config = routes({ when: "event.run.approvedBy.exists(p, p.email.endsWith('@acme.test'))" })

        expect(channelsFor(config)).toMatchObject({ channels: [{ id: 'releases' }], failed: [] })
    })

    it('still fails closed on a route that fails over something else', () => {
        // Everyone here is known, and no field is masked: the field is simply not there.
        const config = routes({ when: "event.release.fields.missing == 'x' && event.actor.name != ''" })
        const known = { people: people({ decisions: [] }) }

        expect(channelsFor(config, known)).toMatchObject({ channels: [], failed: [{ routeId: 'r0' }] })
    })
})
