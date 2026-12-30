// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// The made-up release and run of the Cards page, held against what the server makes of the same ones.
import { type CardTemplate, defaultCards, howToApprove, type Locale, renderCard } from '@grantgate/card-model'
import { type ProjectConfig, parseConfig, runApprovalRequirement } from '@grantgate/config-model'
import {
    approvalButtons,
    releaseButtons,
    releaseCardInput,
    runCardInput,
    selectCardTemplate
} from '@grantgate/core'
import { describe, expect, it } from 'vitest'
import { POSTED_EVENTS, type PostedEvent } from './card-facts.ts'
import {
    APPROVERS,
    releaseFromApi,
    sampleButtons,
    sampleCard,
    sampleInput,
    sampleRelease,
    sampleRunPlace,
    sampleTemplate
} from './card-sample.ts'
import { starterDocument } from './draft-data.ts'

const NOW = new Date('2026-12-29T03:00:00.000Z')
const BASE = 'https://grant.example.com'
const starter = starterDocument(1, { slug: 'web', name: 'Web shop' })
const type = {
    ...starter.releaseTypes[0],
    matching: { tagPattern: { value: 'web-v*' } },
    fields: [
        { key: 'image', label: 'Image', type: 'image_ref' },
        { key: 'runtime', label: 'Runtime', type: 'enum', options: ['1.4', '1.3'] },
        { key: 'meta', label: 'Meta', type: 'json' },
        { key: 'size', label: 'Size', type: 'number' },
        { key: 'quiet', label: 'Quiet', type: 'text', showOnCard: false }
    ]
}
const action = (id: string, environments: string[], more: object = {}) => ({
    id,
    label: id.toUpperCase(),
    availability: { releaseTypes: ['release'], environments },
    executor: { kind: 'manual.checklist' },
    ...more
})
const document_ = {
    ...starter,
    project: { slug: 'web', name: 'Web shop', timezone: 'Asia/Bangkok' },
    environments: [
        { id: 'staging', name: 'Staging' },
        { id: 'production', name: 'Production', protected: true }
    ],
    releaseTypes: [type],
    actions: [
        action('deploy', ['staging', 'production'], {
            result: {
                titles: { succeeded: '{{ action.label }} is live' },
                note: 'Check {{ environment.name }}'
            }
        }),
        action('notify', [], { style: 'danger' }),
        action('other', ['staging'], {
            availability: { releaseTypes: ['mobile'], environments: ['staging'] }
        })
    ],
    variables: [{ key: 'TEAM', value: 'payments' }]
}
const config = parseConfig(document_).config as ProjectConfig
const project = { id: 'sample-project', slug: 'web', name: 'Web shop' }
const sampled = (event: PostedEvent, locale: Locale = 'en') => ({
    document: document_,
    project: 'web',
    event,
    card: undefined,
    channel: { id: 'team', locale },
    type,
    baseUrl: BASE,
    orgId: 'org-1',
    now: NOW
})

/** What `core` makes of the same release, and for a run's event of the same run. */
function served(event: PostedEvent, locale: Locale, document: object = document_) {
    const config = parseConfig(document).config as ProjectConfig
    const place = event.startsWith('run.')
        ? sampleRunPlace(document, type, event === 'run.awaiting_approval')
        : undefined
    // The columns a card does not read are left out.
    const release = {
        ...sampleRelease(type, event, NOW),
        ...(place && { status: place.status })
    } as unknown as Parameters<typeof releaseCardInput>[0]['release']
    const channel = config.channels[0] ?? ({ id: 'team', locale } as ProjectConfig['channels'][number])
    const buttons = sampleButtons(document, type)
    const options = {
        release,
        config,
        project,
        channel,
        baseUrl: BASE,
        orgId: 'org-1',
        now: NOW,
        revision: 1
    }

    if (event === 'release.ready' || event === 'release.failed') {
        return releaseCardInput({
            deploymentRuns: [],
            ...options,
            event,
            ...(event === 'release.ready' && { buttons })
        })
    }

    const status = {
        'run.awaiting_approval': 'awaiting_approval',
        'run.started': 'running',
        'run.finished': 'succeeded'
    } as const
    const waiting = event === 'run.awaiting_approval'
    const { action: ran, environment } = place as NonNullable<typeof place>
    // What the server's own measure asks of that run: its card that asks is never of none.
    const asked = runApprovalRequirement(
        config.actions.find(({ id }) => id === ran?.id) as ProjectConfig['actions'][number],
        config.environments.find(({ id }) => id === environment?.id) ?? null,
        false
    ).required
    const required = waiting ? Math.max(asked, 1) : asked
    const approvals = APPROVERS.slice(0, waiting ? required - 1 : required)
    const startedAt = waiting ? null : new Date(NOW.getTime() - 240_000)
    const person = (id: string, name: string) => ({
        id,
        name,
        email: `${name.split(' ')[0]?.toLowerCase()}@example.com`
    })

    const facts = {
        ...options,
        deploymentRuns: [],
        admitted: config,
        // As the server gives them: on the card of an ended run whose release is still ready.
        ...(event === 'run.finished' && place?.status === 'ready' && { buttons }),
        placement: { card: waiting ? 'approval' : 'release', event, status: status[event], posts: true },
        people: {
            requester: person('sample-alex', 'Alex Kim'),
            decisions: approvals.map((name, at) => ({
                ...person(`sample-${at}`, name),
                decision: 'approved' as const,
                at: new Date(NOW.getTime() - (5 + at) * 60_000),
                counts: true
            })),
            endedBy: null
        },
        run: {
            id: 'sample-run',
            number: 7,
            status: status[event],
            source: 'web',
            actionId: ran?.id as string,
            environmentId: environment?.id as string,
            releaseRevision: 1,
            reason: 'Hotfix for sign-in',
            approvalsRequired: required,
            queued: !waiting,
            expiresAt: waiting ? new Date(NOW.getTime() + 86_400_000) : null,
            sent: !waiting,
            externalUrl: waiting ? null : 'https://example.com/runs/7',
            result: null,
            startedAt,
            finishedAt: event === 'run.finished' && startedAt ? new Date(startedAt.getTime() + 192_000) : null
        }
    } as Parameters<typeof runCardInput>[0]
    const asking = facts.channel as ProjectConfig['channels'][number]

    // As the server gives them: the links that decide, on the card that asks.
    return runCardInput({ ...facts, ...(waiting && { buttons: approvalButtons(facts, asking) }) }).input
}

/** A card of every path a template reads that the sample fills. */
const PATHS = [
    'project.name',
    'project.slug',
    'project.timezone',
    'project.vars.TEAM',
    'release.tag',
    'release.type',
    'release.typeName',
    'release.status',
    'release.source',
    'release.url',
    'release.buildUrl',
    'release.createdAt',
    'release.version.raw',
    'release.version.major',
    'release.version.patch',
    'release.version.prerelease',
    'release.commit.shortSha',
    'release.commit.branch',
    'release.commit.message',
    'release.fields.image',
    'release.fields.runtime',
    'release.fields.size',
    'release.fields.quiet',
    'release.changesTruncated',
    'release.deployments.staging.status',
    'event.type',
    'event.status',
    'event.release.tag',
    'environment.name',
    'environment.order',
    'environment.protected',
    'environment.frozen',
    'environment.withinBusinessHours',
    'action.label',
    'action.executorKind',
    'run.number',
    'run.url',
    'run.status',
    'run.reason',
    'run.requestedBy.name',
    'run.requestedBy.email',
    'run.startedAt',
    'run.durationSeconds',
    'run.externalUrl',
    'actor.name',
    'actor.source',
    'approval.required',
    'approval.received',
    'approval.remaining',
    'approval.expiresAt',
    'result.status',
    'result.title',
    'result.note',
    'result.duration',
    'result.error'
]
const everything: CardTemplate = {
    event: 'release.ready',
    channel: null,
    releaseTypes: [],
    updateMode: 'in_place',
    blocks: [
        ...PATHS.map((path) => ({ type: 'text' as const, text: `${path}: {{ ${path} }}` })).slice(0, 20),
        {
            type: 'facts',
            includeReleaseFields: true,
            items: PATHS.slice(20)
                .map((path) => ({ label: path, value: `{{ ${path} }}` }))
                .slice(0, 5)
        },
        {
            type: 'list',
            source: 'changes',
            item: '{{ item.shortSha }} {{ item.author }} {{ item.pr }}'
        },
        { type: 'list', source: 'authors' },
        { type: 'list', source: 'approvals' },
        { type: 'actions', items: 'auto' },
        { type: 'links', items: ['release_notes', 'build_log', 'run_log', 'open_in_grant'] }
    ]
}
/** The card above, and the rest of the paths, five facts to a card. */
const cards: CardTemplate[] = [
    everything,
    ...Array.from({ length: Math.ceil((PATHS.length - 20) / 5) }, (_, at) => ({
        ...everything,
        blocks: [
            {
                type: 'facts' as const,
                items: PATHS.slice(20 + at * 5, 25 + at * 5).map((path) => ({
                    label: path,
                    value: `{{ ${path} }}`
                }))
            }
        ]
    }))
]

describe('the sample a card is drawn from', () => {
    it('is what the server would make of that release and run', () => {
        expect(config).toBeDefined()

        for (const event of POSTED_EVENTS) {
            for (const locale of ['en', 'th'] as const) {
                const here = sampleInput(sampled(event, locale))
                const there = served(event, locale)

                for (const template of [defaultCards(locale)[event], ...cards]) {
                    const card = { ...template, event }
                    expect(renderCard(card, here)).toEqual(renderCard(card, there))
                }
            }
        }
    })

    it('asks as many approvals of a run as the server would, and none of one that waits for none', () => {
        const [deploy, notify] = document_.actions
        const long = 'Check {{ environment.name }}. '.repeat(40)
        const asking = (approvals: number) => ({
            ...document_,
            actions: [
                { ...notify, guards: { approvals: { required: 0 } } },
                {
                    ...deploy,
                    guards: { approvals: { required: approvals } },
                    result: { titles: { succeeded: long }, note: long }
                }
            ]
        })
        const open = {
            ...document_,
            environments: document_.environments.map(({ protected: _, ...each }) => each)
        }

        for (const [document, asks] of [
            [asking(3), 3],
            [open, 0]
        ] as const) {
            expect(sampleRunPlace(document, type).approvals).toBe(asks)
            for (const event of POSTED_EVENTS.filter((each) => each.startsWith('run.'))) {
                const here = sampleInput({ ...sampled(event), document })
                const there = served(event, 'en', document)

                for (const template of [defaultCards('en')[event], ...cards]) {
                    const card = { ...template, event }
                    expect(renderCard(card, here)).toEqual(renderCard(card, there))
                }
            }
        }
    })

    it('makes of a release of the project what the server makes of its row', () => {
        const unread = { ...type, version: { scheme: 'none' as const } }
        const settings = parseConfig({ ...document_, releaseTypes: [unread] }).config as ProjectConfig
        const changes = [
            { message: 'Fix it\n\nAt length', name: 'Ann', pr: 4, issues: ['WEB-1'] },
            { message: 'By nobody', name: null, pr: null, issues: [] }
        ]
        const rows = [
            {
                releaseTypeId: 'release',
                ref: 'refs/heads/release/2.0',
                commitSha: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
                url: 'https://example.com/notes',
                buildUrl: null as string | null
            },
            { releaseTypeId: 'release', ref: 'refs/tags/web-v9', commitSha: null, url: null, buildUrl: null }
        ]

        // It has been to staging, by the second run there.
        const finishedAt = new Date('2026-12-01T10:00:00.000Z')
        const places = {
            type: 'text' as const,
            text: ['status', 'runNumber', 'finishedAt']
                .map((key) => `{{ release.deployments.staging.${key} }}`)
                .concat('{{ release.succeededEnvironments | join }}')
                .join(' ')
        }

        for (const row of rows) {
            const shared = {
                id: 'r-9',
                tag: 'web-v9',
                status: 'ready' as const,
                revision: 3,
                source: 'manual' as const,
                fields: { image: 'app:9', meta: { a: [1] }, quiet: 'hush' },
                authors: [{ name: 'Ann', login: 'ann', commits: 2 }],
                changesCount: 300,
                ...row
            }
            const record = {
                ...shared,
                createdAt: NOW,
                buildPending: false,
                version: { scheme: 'none' as const, raw: 'web-v9', prerelease: [], build: [] },
                changes: changes.map((change) => ({
                    sha: 'ffffffffffffffff',
                    message: change.message,
                    authorName: change.name,
                    authorLogin: null,
                    prNumber: change.pr,
                    prUrl: null,
                    issueKeys: change.issues,
                    committedAt: null
                }))
            }
            const shown = releaseFromApi(
                {
                    ...shared,
                    type: shared.releaseTypeId,
                    projectId: 'p',
                    version: 'web-v9',
                    createdAt: NOW.toISOString(),
                    updatedAt: NOW.toISOString(),
                    readyAt: null,
                    announcedBy: 'token:t',
                    supersededBy: null
                },
                changes.map((change) => ({
                    sha: 'ffffffffffffffff',
                    message: change.message,
                    author: change.name === null ? null : { name: change.name, login: null },
                    pr: change.pr,
                    prUrl: null,
                    issues: change.issues,
                    committedAt: null
                })),
                unread,
                { staging: { status: 'succeeded', runNumber: 2, finishedAt: finishedAt.toISOString() } }
            )
            const here = sampleInput({
                ...sampled('release.ready'),
                document: { ...document_, releaseTypes: [unread] },
                type: unread,
                release: shown
            })
            const there = releaseCardInput({
                deploymentRuns: [
                    {
                        releaseId: record.id,
                        environmentId: 'staging',
                        actionId: 'deploy',
                        releaseRevision: record.revision,
                        number: 2,
                        status: 'succeeded',
                        finishedAt
                    }
                ],
                release: record as unknown as Parameters<typeof releaseCardInput>[0]['release'],
                config: settings,
                project,
                channel: { id: 'team', locale: 'en' } as ProjectConfig['channels'][number],
                baseUrl: BASE,
                orgId: 'org-1',
                now: NOW,
                revision: 1,
                event: 'release.ready',
                buttons: sampleButtons(document_, unread)
            })

            const reached = { ...everything, blocks: [places] }

            expect(JSON.stringify(renderCard(reached, here))).toContain('succeeded 2 ')
            for (const template of [defaultCards('en')['release.ready'], reached, ...cards]) {
                const card = { ...template, event: 'release.ready' as const }
                // The card's key and its buttons' numbers are its own; what is drawn is not.
                expect({ ...renderCard(card, here), cardKey: '' }).toEqual({
                    ...renderCard(card, there),
                    cardKey: ''
                })
            }
        }
    })

    it('takes a run’s action from one that asks for approval, and says where no action can run', () => {
        expect(sampleRunPlace(document_, type).environment?.id).toBe('production')
        expect(sampleRunPlace({ ...document_, actions: [] }, type).action).toBeUndefined()
        expect(sampleRunPlace({ ...document_, actions: 'none' }, type).action).toBeUndefined()
        expect(sampleRunPlace(document_, { id: 'nothing' }).action).toBeUndefined()
    })

    it('takes a run of a release in another status where no action runs a ready one', () => {
        const [deploy] = document_.actions
        const rollback = {
            ...document_,
            actions: [
                { ...deploy, availability: { ...deploy?.availability, releaseStatuses: ['superseded'] } }
            ]
        }

        expect(sampleRunPlace(rollback, type)).toMatchObject({
            status: 'superseded',
            action: { id: 'deploy' }
        })
        expect(sampleButtons(rollback, type).auto).toEqual([])
        for (const event of POSTED_EVENTS.filter((each) => each.startsWith('run.'))) {
            const here = sampleInput({ ...sampled(event), document: rollback })
            const there = served(event, 'en', rollback)

            for (const template of [defaultCards('en')[event], ...cards]) {
                const card = { ...template, event }
                expect(renderCard(card, here)).toEqual(renderCard(card, there))
            }
        }
    })

    it('takes one of a ready release first, but for the card that asks one that asks', () => {
        const [deploy, notify] = document_.actions
        const both = {
            ...document_,
            actions: [
                { ...notify, id: 'plain' },
                {
                    ...deploy,
                    availability: { ...deploy?.availability, releaseStatuses: ['failed', 'superseded'] }
                }
            ]
        }

        expect(sampleRunPlace(both, type)).toMatchObject({ status: 'ready', approvals: 0 })
        expect(sampleRunPlace(both, type, true)).toMatchObject({
            status: 'failed',
            approvals: 1,
            environment: { id: 'production' }
        })
    })

    it('says where office hours make a run ask, and takes such a place for the card that asks', () => {
        const hours = {
            ...document_,
            environments: [
                { id: 'staging', name: 'Staging' },
                {
                    id: 'production',
                    name: 'Production',
                    policies: {
                        businessHours: {
                            days: { mon: [['09:00', '18:00']] },
                            outside: 'require_approval'
                        }
                    }
                }
            ]
        }

        expect(parseConfig(hours).config).toBeDefined()
        expect(sampleRunPlace(hours, type, true)).toMatchObject({
            hours: true,
            approvals: 0,
            environment: { id: 'production' }
        })
        expect(sampleRunPlace(document_, type, true).hours).toBe(false)
    })

    it('leaves the parts of a real release’s version empty, as the API does not hold them', () => {
        const release = releaseFromApi(
            { type: 'release', tag: 'web-v9', version: '9.0.0', createdAt: NOW.toISOString() } as never,
            [],
            type
        )

        expect(release.version).toEqual({ scheme: 'semver', raw: '9.0.0', prerelease: [], build: [] })
    })

    it('takes the project’s card in the place of Grant’s own, as the server does', () => {
        const card = {
            event: 'release.ready',
            blocks: [{ type: 'header', title: 'Ours: {{ release.tag }}' }]
        }
        const channel = { id: 'team', locale: 'en' } as ProjectConfig['channels'][number]
        const chosen = selectCardTemplate(
            parseConfig({ ...document_, cards: [card] }).config as ProjectConfig,
            'release.ready',
            channel,
            'release'
        )

        expect(sampleTemplate({ event: 'release.ready', card, channel })).toEqual({
            ...chosen,
            updateMode: 'in_place'
        })
        expect(sampleCard({ ...sampled('release.ready'), card })?.blocks).toEqual([
            { type: 'header', title: 'Ours: web-v1.4.2' }
        ])
    })

    it('has a button for each action of the type, in each of its environments and in none', () => {
        const labels = (value: ReturnType<typeof sampleButtons>) => value.auto?.map((each) => each.label)

        expect(labels(sampleButtons(document_, type))).toEqual([
            'DEPLOY · Staging',
            'DEPLOY · Production',
            'NOTIFY'
        ])
        expect(labels(sampleButtons(document_, { id: 'mobile' }))).toEqual(['OTHER'])
        expect(labels(sampleButtons(document_, undefined))).toEqual([])

        const { resolve } = sampleButtons(document_, type)
        expect(resolve?.({ op: 'run', actionId: 'deploy' })).toBeUndefined()
        expect(resolve?.({ op: 'run', actionId: 'deploy', environmentId: 'production' })?.label).toBe(
            'DEPLOY · Production'
        )
        expect(resolve?.({ op: 'cancel', actionId: 'notify' })).toBeUndefined()
    })

    it('cuts and tells apart the buttons’ words as the server does', () => {
        const long = {
            ...document_,
            environments: [...document_.environments, { id: 'eu', name: 'Production in the European Union' }],
            actions: [
                action('one', ['staging', 'production', 'eu'], {
                    label: 'Deploy to the customer environment'
                }),
                action('two', ['eu'], { label: 'Deploy to the customer estate' }),
                action('three', [], { label: 'Deploy to the customer environment again' })
            ]
        }
        const release = sampleRelease(type, 'release.ready', NOW) as unknown as Parameters<
            typeof releaseButtons
        >[0]['release']
        const served = releaseButtons({
            deploymentRuns: [],
            release,
            config: parseConfig(long).config as ProjectConfig,
            project,
            now: NOW,
            revision: 1
        })
        const labels = sampleButtons(long, type).auto?.map((each) => each.label)

        expect(labels).toEqual(served.auto.map((each) => each.label))
        expect(new Set(labels).size).toBe(labels?.length)
        expect(labels?.every((label) => [...label].length <= 30)).toBe(true)
    })

    it('has no button on the card of a webhook channel', () => {
        const input = sampleInput({ ...sampled('release.ready'), channel: { id: 'hook', mode: 'webhook' } })

        expect(input.buttons?.auto).toEqual([])
    })

    it('makes a tag from a glob, and a plain one from anything else', () => {
        const tag = (value: unknown, syntax?: string) =>
            sampleRelease({ matching: { tagPattern: { value, syntax } } }, 'release.ready', NOW).tag

        expect(tag('mobile-v*')).toBe('mobile-v1.4.2')
        expect(tag('v?.*')).toBe('v1.1.4.2')
        expect(tag('v[0-9]*')).toBe('v1.4.2')
        expect(tag('v\\d+', 'regex')).toBe('v1.4.2')
        expect(tag({ toString: 1 })).toBe('v1.4.2')
    })

    it('gives the card that asks links that open the run’s page, and no press', () => {
        const drawn = sampleCard({ ...sampled('run.awaiting_approval'), card: undefined })
        const buttons = drawn?.blocks.flatMap((block) => (block.type === 'actions' ? block.buttons : []))

        expect(buttons?.map(({ label, payload, url }) => [label, payload, url])).toEqual(
            ['approve', 'reject'].map((intent) => [
                intent === 'approve' ? 'Approve' : 'Reject',
                null,
                `${BASE}/projects/web/runs/7?org=org-1&intent=${intent}`
            ])
        )
    })

    it('offers no approving of a chosen release that the action no longer takes', () => {
        const event = 'run.awaiting_approval'
        const release = { ...sampleRelease(type, event, NOW), status: 'superseded' as const }
        const { buttons } = sampleInput({ ...sampled(event), release })

        expect(buttons?.auto?.map(({ label }) => label)).toEqual(['Reject'])
    })

    it('leaves the line on how to approve off a run’s card, and keeps a release’s as it is', () => {
        const card = { blocks: [{ type: 'context', text: howToApprove('en') }, { type: 'divider' }] }
        const kept = (event: PostedEvent) =>
            sampleTemplate({ event, card, channel: undefined })?.blocks.length

        expect(kept('release.ready')).toBe(2)
        expect(kept('run.awaiting_approval')).toBe(1)
        expect(kept('run.started')).toBe(1)
        expect(kept('run.finished')).toBe(1)
        // Written in one language, it is posted to a channel of the other too.
        const thai = { blocks: [{ type: 'context', text: howToApprove('th') }, { type: 'divider' }] }
        expect(sampleTemplate({ event: 'run.started', card: thai, channel: undefined })?.blocks.length).toBe(
            1
        )
    })

    it('draws nothing of a card written as no card is', () => {
        const event = 'release.ready'
        const odd = [
            { blocks: undefined },
            { blocks: 'header' },
            { blocks: [] },
            { blocks: [null] },
            { blocks: [{ type: 'table' }] },
            { blocks: [{ type: 'header', title: 7 }] },
            { blocks: [{ type: 'header', title: { toString: 1 } }] },
            { blocks: [{ type: 'collapsible', title: 'x', blocks: [{ type: 'divider' }] }] }
        ]

        for (const card of odd) expect(sampleCard({ ...sampled(event), card })).toBeUndefined()
    })

    it('draws a card that only names what is not there', () => {
        const card = {
            blocks: [{ type: 'actions', items: [{ op: 'run', actionId: 'gone' }] }, { type: 'divider' }]
        }

        expect(sampleCard({ ...sampled('release.ready'), card })?.blocks).toEqual([{ type: 'divider' }])
    })

    it('stands a document of any shape', () => {
        const odd = { toString: 1 }
        const document = {
            project: { slug: odd, name: odd, timezone: odd },
            environments: [{ id: odd, name: odd, order: odd }],
            actions: [
                { id: odd, label: odd, availability: odd },
                { id: 'a', availability: { releaseTypes: odd } }
            ],
            variables: [{ key: odd, value: odd }]
        }

        for (const event of POSTED_EVENTS) {
            const card = sampleCard({
                ...sampled(event),
                document,
                type: { id: odd, name: odd, fields: [{ key: odd }, { key: 'f', label: odd, type: odd }] },
                channel: { id: odd, timezone: odd, locale: odd, mode: odd }
            })

            expect(card?.blocks.length).toBeGreaterThan(0)
        }
    })
})
