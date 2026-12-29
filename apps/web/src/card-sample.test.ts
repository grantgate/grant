// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// The made-up release of the Cards page, held against what the server makes of the same one.
import { type CardTemplate, defaultCards, type Locale, renderCard } from '@grantgate/card-model'
import { type ProjectConfig, parseConfig } from '@grantgate/config-model'
import { releaseButtons, releaseCardInput, selectCardTemplate } from '@grantgate/core'
import { describe, expect, it } from 'vitest'
import type { ReleaseEvent } from './card-facts.ts'
import { sampleButtons, sampleCard, sampleInput, sampleRelease, sampleTemplate } from './card-sample.ts'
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
const DRAWN = ['release.ready', 'release.failed'] as const
const sampled = (event: ReleaseEvent, locale: Locale = 'en') => ({
    document: document_,
    project: 'web',
    event,
    card: undefined,
    channel: { id: 'team', locale },
    type,
    baseUrl: BASE,
    now: NOW
})

/** What `core` makes of the same release. */
function served(event: ReleaseEvent, locale: Locale) {
    // The columns a card does not read are left out.
    const release = sampleRelease(type, event, NOW) as unknown as Parameters<
        typeof releaseCardInput
    >[0]['release']
    const channel = { id: 'team', locale } as ProjectConfig['channels'][number]
    const buttons = sampleButtons(document_, type)

    return releaseCardInput({
        release,
        config,
        project,
        channel,
        baseUrl: BASE,
        now: NOW,
        revision: 1,
        event,
        ...(event === 'release.ready' && { buttons })
    })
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
    'event.release.tag'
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
        { type: 'actions', items: 'auto' },
        { type: 'links', items: ['release_notes', 'build_log', 'open_in_grant'] }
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
    it('is what the server would make of that release', () => {
        expect(config).toBeDefined()

        for (const event of DRAWN) {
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

        for (const event of DRAWN) {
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
