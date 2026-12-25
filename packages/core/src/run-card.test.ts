// SPDX-License-Identifier: Apache-2.0
import { plainText, renderCard } from '@grantgate/card-model'
import { type ProjectConfig, parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import type { ReleaseRecord } from './ports.ts'
import { selectCardTemplate } from './release-card.ts'
import {
    type CardPerson,
    type RunCardFacts,
    type RunCardPeople,
    type RunCardPlacement,
    type RunCardRun,
    routeRunEvent,
    runCardInput,
    runCardPlacements,
    runWasSent
} from './run-card.ts'

const CONNECTION = '0193d1f2-0000-7000-8000-00000000c001'
const TOKEN = `ghp_${'a'.repeat(36)}`

function configOf(change: (document: Record<string, any>) => void = () => {}): ProjectConfig {
    const document: Record<string, any> = {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web', defaultChannel: 'releases', timezone: 'Asia/Bangkok' },
        environments: [{ id: 'production', name: 'Production', protected: true }],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web app',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } },
                fields: [{ key: 'image', label: 'Image', type: 'image_ref' }]
            }
        ],
        actions: [
            {
                id: 'ship',
                label: 'Deploy',
                availability: { releaseTypes: ['web'], environments: ['production'] },
                inputs: [{ key: 'ticket', label: 'Ticket', type: 'text' }],
                executor: { kind: 'manual.checklist' }
            }
        ],
        channels: [
            { id: 'releases', kind: 'google_chat', connection: CONNECTION, target: 'spaces/AAA' },
            { id: 'oncall', kind: 'google_chat', connection: CONNECTION, target: 'spaces/BBB', locale: 'th' },
            { id: 'audit', kind: 'google_chat', connection: CONNECTION, target: 'spaces/CCC' }
        ]
    }

    change(document)
    const parsed = parseConfig(document)

    if (!parsed.config) {
        throw new Error(JSON.stringify(parsed.issues))
    }

    return parsed.config
}

/** A time on the day of the tests. */
const at = (time: string) => new Date(`2026-12-11T${time}${time.length > 5 ? '' : ':00'}Z`)

const release = (overrides: Partial<ReleaseRecord> = {}): ReleaseRecord => ({
    id: '0193d1f2-0000-7000-8000-0000000000e1',
    orgId: '0193d1f2-0000-7000-8000-0000000000a1',
    projectId: '0193d1f2-0000-7000-8000-0000000000b1',
    releaseTypeId: 'web',
    tag: 'v1.4.2',
    version: { scheme: 'semver', raw: '1.4.2', major: 1, minor: 4, patch: 2, prerelease: [], build: [] },
    versionSort: 's:1',
    commitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    ref: 'main',
    url: null,
    status: 'ready',
    source: 'api',
    fields: { image: 'ghcr.io/acme/web:1.4.2' },
    revision: 1,
    configRevisionId: '0193d1f2-0000-7000-8000-0000000000c1',
    announcedBy: 'token:t1',
    ...{ supersededBy: null, enrichedAt: null, rowVersion: 1, buildPending: false, buildAttempt: null },
    ...{ readyAt: at('10:00'), createdAt: at('09:00'), updatedAt: at('10:00') },
    ...overrides
})

const alice: CardPerson = { id: 'u-alice', name: 'Alice', email: 'alice@acme.test' }
const bob: CardPerson = { id: 'u-bob', name: 'Bob', email: null }
const nameless: CardPerson = { id: 'u-carol', name: ' ', email: 'carol@acme.test' }
const approval = (person: CardPerson, decision: 'approved' | 'rejected' = 'approved') => ({
    ...person,
    decision,
    at: at('10:05')
})

const run = (overrides: Partial<RunCardRun> = {}): RunCardRun => ({
    id: '0193d1f2-0000-7000-8000-0000000000f1',
    number: 7,
    status: 'awaiting_approval',
    source: 'web',
    actionId: 'ship',
    environmentId: 'production',
    releaseRevision: 1,
    reason: 'Hotfix for checkout',
    approvalsRequired: 2,
    expiresAt: new Date('2026-12-12T10:00:00Z'),
    sent: false,
    externalUrl: null,
    result: null,
    startedAt: null,
    finishedAt: null,
    ...overrides
})

/** A run that has finished after 4m 12s. */
const finished = (overrides: Partial<RunCardRun> = {}) =>
    run({
        status: 'succeeded',
        sent: true,
        startedAt: at('10:10'),
        finishedAt: at('10:14:12'),
        ...overrides
    })

const people = (overrides: Partial<RunCardPeople> = {}): RunCardPeople => ({
    requester: alice,
    decisions: [approval(bob)],
    endedBy: null,
    ...overrides
})

interface Options {
    run?: RunCardRun
    people?: RunCardPeople
    release?: ReleaseRecord
    config?: ProjectConfig
    admitted?: ProjectConfig
    /** Which of the run's placements; the release card's when it has two. */
    card?: RunCardPlacement['card']
    channel?: string
}

function factsOf(options: Options = {}): RunCardFacts {
    const config = options.config ?? configOf()
    const current = options.run ?? run()
    const placements = runCardPlacements(current)
    const placement = placements.find((each) => each.card === options.card) ?? placements.at(-1)

    if (!placement) throw new Error('The run is shown on no card')

    return {
        run: current,
        placement,
        people: options.people ?? people(),
        release: options.release ?? release(),
        project: { id: '0193d1f2-0000-7000-8000-0000000000b1', slug: 'web', name: 'Web' },
        config,
        admitted: options.admitted ?? config,
        baseUrl: 'https://grant.example.com/',
        now: at('11:00')
    }
}

/** The card as the channel would get it, and its text, one line for each thing it says. */
function cardOf(options: Options = {}) {
    const facts = factsOf(options)
    const channel = facts.config.channels.find((each) => each.id === (options.channel ?? 'releases'))

    if (!channel) throw new Error('No such channel')

    const { input, warnings } = runCardInput({ ...facts, channel, revision: 4 })
    const document = renderCard(
        selectCardTemplate(facts.config, facts.placement.event, channel, facts.release.releaseTypeId),
        input
    )
    const lines = document.blocks.flatMap((block) => {
        switch (block.type) {
            case 'header':
                return [block.title, block.subtitle ?? '']
            case 'status':
                return [`${block.label}${block.text ? ` · ${block.text}` : ''}`]
            case 'facts':
                return block.items.map((fact) => `${fact.label}: ${fact.value}`)
            case 'list':
                return block.items.map((item) => plainText(item))
            case 'links':
                return block.items.map((link) => `${link.label} <${link.url}>`)
            default:
                return []
        }
    })

    return { input, warnings, document, lines, text: JSON.stringify(document) }
}

const PAGE = 'https://grant.example.com/projects/web/releases/0193d1f2-0000-7000-8000-0000000000e1'

describe('where a run is shown', () => {
    const shown = (overrides: Partial<RunCardRun>) =>
        runCardPlacements(run(overrides)).map((each) => [
            each.card,
            each.event,
            each.status,
            each.posts ? 'posts' : 'edits'
        ])
    const approvalCard = (status: string, how = 'edits') => ['approval', 'run.awaiting_approval', status, how]

    it('asks for approval on a card of the run’s own', () => {
        expect(shown({})).toEqual([approvalCard('awaiting_approval', 'posts')])
    })

    it('puts what became of a sent run on the release’s card, and leaves its approval card approved', () => {
        expect(shown({ status: 'queued' })).toEqual([approvalCard('queued')])
        expect(shown({ status: 'running', sent: true })).toEqual([
            approvalCard('queued'),
            ['release', 'run.started', 'running', 'posts']
        ])
        for (const status of ['succeeded', 'failed', 'timed_out', 'dispatch_failed', 'cancelled'] as const) {
            expect(shown({ status, sent: true })).toEqual([
                approvalCard('queued'),
                ['release', 'run.finished', status, 'posts']
            ])
        }
    })

    it('changes only the approval card for a run that was never sent', () => {
        for (const status of ['rejected', 'expired', 'cancelled'] as const) {
            expect(shown({ status })).toEqual([approvalCard(status)])
            expect(shown({ status, approvalsRequired: 0 })).toEqual([])
        }
    })

    it('shows nothing for a queued run that asked nobody', () => {
        expect(shown({ status: 'queued', approvalsRequired: 0 })).toEqual([])
        expect(shown({ status: 'running', approvalsRequired: 0 })).toEqual([
            ['release', 'run.started', 'running', 'posts']
        ])
    })

    it('takes a run as sent once it has a token or a start', () => {
        expect(runWasSent({ callbackTokenHash: null, startedAt: null })).toBe(false)
        expect(runWasSent({ callbackTokenHash: 'hash', startedAt: null })).toBe(true)
        expect(runWasSent({ callbackTokenHash: null, startedAt: new Date() })).toBe(true)
    })
})

describe('a run’s card', () => {
    it('asks for approval with who asked, why, and what has been decided', () => {
        const { input, lines } = cardOf()

        expect(input.cardKey).toBe('run:0193d1f2-0000-7000-8000-0000000000f1')
        expect(lines).toEqual([
            'Approval needed: Deploy',
            'Web · v1.4.2 · Production',
            'Awaiting approval · 1 of 2',
            'Requested by: alice@acme.test',
            'Reason: Hotfix for checkout',
            expect.stringContaining('Expires: '),
            expect.stringMatching(/^Bob approved · /),
            `Open in Grant <${PAGE}>`
        ])
    })

    it('stays as the approval left it while the run goes on', () => {
        const decided = people({ decisions: [approval(bob), approval(nameless)] })
        const queued = cardOf({ run: run({ status: 'queued' }), people: decided })

        expect(queued.lines).toContain('Queued · 2 of 2')
        expect(queued.lines.join('\n')).not.toContain('Expires')

        for (const later of [
            run({ status: 'running', sent: true, startedAt: at('10:10') }),
            finished({ externalUrl: 'https://ci.example.com/runs/1' }),
            finished({ status: 'failed' })
        ]) {
            const card = cardOf({ run: later, people: { ...decided, endedBy: bob }, card: 'approval' })

            expect(card.document).toEqual(queued.document)
        }
    })

    it('says who rejected or cancelled a run that was never sent, or that it expired', () => {
        const rejected = people({ decisions: [approval(bob, 'rejected')] })

        expect(cardOf({ run: run({ status: 'rejected' }), people: rejected }).lines).toContain(
            'Rejected by Bob · 0 of 2'
        )
        expect(
            cardOf({ run: run({ status: 'cancelled' }), people: people({ endedBy: nameless }) }).lines
        ).toContain('Cancelled by carol@acme.test · 1 of 2')
        expect(cardOf({ run: run({ status: 'expired' }) }).lines).toContain('Expired · 1 of 2')
        expect(
            cardOf({ run: run({ status: 'rejected' }), people: rejected, channel: 'oncall' }).lines
        ).toContain('ถูกปฏิเสธโดย Bob · 0 จาก 2')
    })

    it('names who approved on the release’s card, by name or else a verified address', () => {
        const { input, lines } = cardOf({
            run: run({ status: 'running', sent: true, startedAt: at('10:10') }),
            people: people({
                decisions: [
                    approval(bob),
                    approval(bob),
                    approval(nameless),
                    approval({ id: null, name: null, email: null })
                ]
            })
        })

        expect(input.cardKey).toBe('release:0193d1f2-0000-7000-8000-0000000000e1')
        expect(lines).toContain('Running')
        expect(lines).toContain('Approved by: Bob, carol@acme.test')
        expect(lines).toContain('Started by: alice@acme.test')
    })

    it('titles a finished run by the action’s own words, or else as 03 §8.8 does', () => {
        const plain = cardOf({ run: finished() })

        expect(plain.lines).toEqual([
            'Deploy succeeded: v1.4.2',
            'Web · Production',
            'Succeeded',
            'Requested by: alice@acme.test',
            'Duration: 4m 12s',
            `Open in Grant <${PAGE}>`
        ])
        expect(cardOf({ run: finished({ status: 'timed_out' }) }).lines[0]).toBe('Deploy timed out: v1.4.2')
        expect(cardOf({ run: finished(), channel: 'oncall' }).lines[0]).toBe('Deploy สำเร็จ: v1.4.2')

        const written = configOf((document) => {
            document.actions[0].result = {
                titles: { succeeded: '{{ release.tag }} is live', failed: 'Broke at {{ run.number }}' },
                note: 'Check {{ environment.name }}'
            }
        })

        expect(cardOf({ run: finished(), config: written }).lines).toEqual(
            expect.arrayContaining(['v1.4.2 is live: v1.4.2', 'Next: Check Production'])
        )
        expect(cardOf({ run: finished({ status: 'dispatch_failed' }), config: written }).lines[0]).toBe(
            'Broke at 7: v1.4.2'
        )
    })

    it('reads the action as it was when the run was admitted', () => {
        const admitted = configOf((document) => {
            document.actions[0].label = 'Ship it'
        })

        expect(cardOf({ run: finished(), admitted }).lines[0]).toBe('Ship it succeeded: v1.4.2')
    })

    it('shows no input, no token, and no link that carries a credential', () => {
        const config = configOf((document) => {
            document.actions[0].result = {
                titles: { succeeded: `Done ${TOKEN}` },
                note: 'Ticket {{ inputs.ticket }}\nAsked: {{ run.reason }}'
            }
        })
        const card = cardOf({
            run: finished({ reason: `Using ${TOKEN}`, externalUrl: 'https://u:pw@ci.example.com/runs/1' }),
            config
        })

        expect(card.text).not.toContain(TOKEN)
        expect(card.text).not.toContain('ci.example.com')
        // The label stays; there is no input to fill it with.
        expect(card.lines).toContain('Next: Ticket \nAsked: Using [REDACTED:github-token]')

        for (const externalUrl of [
            `https://ci.example.com/runs/1?token=${TOKEN}`,
            'https://user@ci.example.com/runs/1'
        ]) {
            expect(cardOf({ run: finished({ externalUrl }) }).input.urls.runLog).toBeUndefined()
        }
    })

    it('links a finished run’s log', () => {
        for (const externalUrl of [
            'https://ci.example.com/runs/1',
            'https://ci.example.com/runs/1?by=a@b.example',
            'https://ci.example.com\\@other.example/'
        ]) {
            expect(cardOf({ run: finished({ externalUrl }) }).input.urls.runLog).toBe(externalUrl)
        }
    })

    it('leaves out a result text it cannot render, and says so', () => {
        const config = configOf((document) => {
            document.actions[0].result = { titles: { succeeded: "{{ release.tag | date('date') }}" } }
        })
        const card = cardOf({ run: finished(), config })

        expect(card.lines[0]).toBe('Deploy succeeded: v1.4.2')
        expect(card.warnings).toMatchObject([{ code: 'CARD-208', path: 'result.titles.succeeded' }])
    })

    it('says a cancelled run may still be running only when it was cancelled unsure', () => {
        const unsure = finished({
            status: 'cancelled',
            startedAt: null,
            result: { error: { code: 'cancelled_unconfirmed', message: 'It may still be working there.' } }
        })
        const ended = people({ endedBy: bob })

        expect(cardOf({ run: unsure, people: ended }).lines).toContain(
            'Cancelled by Bob (may still be running)'
        )
        expect(cardOf({ run: finished({ status: 'cancelled' }), people: ended }).lines).toContain(
            'Cancelled by Bob'
        )
    })

    it('leaves out the build and fields when the release has been rebuilt since', () => {
        const config = configOf((document) => {
            document.cards = [
                {
                    event: 'run.finished',
                    blocks: [
                        { type: 'header', title: '{{ release.tag }}' },
                        {
                            type: 'facts',
                            includeReleaseFields: true,
                            items: [{ label: 'Commit', value: '{{ release.commit.shortSha }}' }]
                        }
                    ]
                }
            ]
        })

        expect(cardOf({ run: finished(), config }).lines).toEqual(
            expect.arrayContaining(['Image: ghcr.io/acme/web:1.4.2', 'Commit: a1b2c3d4e'])
        )
        expect(cardOf({ run: finished(), config, release: release({ revision: 2 }) }).lines).toEqual([
            'v1.4.2',
            ''
        ])
    })
})

describe('where a run’s event is routed', () => {
    const channelsFor = (change: (document: Record<string, any>) => void, options: Options = {}) =>
        routeRunEvent(factsOf({ run: finished(), config: configOf(change), ...options })).channels.map(
            (channel) => channel.id
        )
    const notify =
        (events: string[], channels: string[], routing: unknown[] = []) =>
        (document: Record<string, any>) => {
            document.actions[0].notify = [{ events, channels }]
            document.routing = routing
        }

    it('adds the action’s own channels to the default one or the routed ones, once each', () => {
        expect(channelsFor(notify(['run.finished'], ['audit', 'releases']))).toEqual(['releases', 'audit'])
        expect(
            channelsFor(
                notify(
                    ['run.finished'],
                    ['audit', 'oncall'],
                    [{ id: 'prod', when: 'event.environment.protected', channels: ['oncall'] }]
                )
            )
        ).toEqual(['oncall', 'audit'])
    })

    it('adds them only for the events named', () => {
        expect(channelsFor(notify(['run.started'], ['audit']))).toEqual(['releases'])
    })

    it('routes on what the run’s event holds', () => {
        const routed = notify(
            ['run.started'],
            ['audit'],
            [
                {
                    id: 'slow',
                    when: "event.type == 'run.finished' && event.run.durationSeconds > 240 && event.run.number == 7",
                    channels: ['oncall']
                }
            ]
        )

        expect(channelsFor(routed)).toEqual(['oncall'])
    })

    it('takes the admitted action’s channels when the action is gone', () => {
        const admitted = configOf(notify(['run.finished'], ['audit']))

        expect(
            channelsFor(
                (document) => {
                    document.actions = []
                },
                { admitted }
            )
        ).toEqual(['releases', 'audit'])
    })
})
