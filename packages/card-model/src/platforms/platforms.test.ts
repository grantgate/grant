// SPDX-License-Identifier: Apache-2.0
// Google Chat and Slack renderers (.plan/08 §17): golden snapshots of every default card with the standard
// fixtures, escaping of hostile values, button encoding, webhook mode, and property tests that no card
// leaves a platform's limits.

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { FIXTURES } from '../cards.fixtures.ts'
import { DEFAULT_CARDS, defaultCards } from '../defaults.ts'
import { renderCard } from '../render.ts'
import type {
    CardDocument,
    CardEvent,
    RenderedBlock,
    RenderedButton,
    RenderedChild,
    RichText
} from '../types.ts'
import {
    cardHash,
    chatAnswerText,
    chatParameters,
    chatPlainText,
    GOOGLE_CHAT_LIMITS,
    renderGoogleChat
} from './google-chat.ts'
import { renderSlack, SLACK_LIMITS } from './slack.ts'

const EVENTS = Object.keys(DEFAULT_CARDS) as CardEvent[]
const chatApp = {
    mode: 'app',
    buttonFunction: 'https://grant.example.com/hooks/0193d1f2-0000-7000-8000-000000000001'
} as const
const signedLink = (payload: { op: string }) => `https://grant.example.com/l/signed-${payload.op}`

/** The default card in the fixture's locale, as a channel without its own cards gets it. */
const doc = (event: CardEvent, fixture: string) => {
    const input = (FIXTURES.find((f) => f.name === fixture) as (typeof FIXTURES)[number]).input(event)

    return renderCard(defaultCards(input.locale ?? 'en')[event], input)
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`

describe('golden snapshots', () => {
    for (const event of EVENTS) {
        for (const fixture of FIXTURES) {
            it(`${event} / ${fixture.name}`, async () => {
                const card = doc(event, fixture.name)

                await expect(json(renderGoogleChat(card, chatApp))).toMatchFileSnapshot(
                    `../../__snapshots__/google-chat/${event}/${fixture.name}.json`
                )
                await expect(json(renderSlack(card, { mode: 'app' }))).toMatchFileSnapshot(
                    `../../__snapshots__/slack/${event}/${fixture.name}.json`
                )
            })
        }
    }

    it('release.ready / typical in webhook mode', async () => {
        const card = doc('release.ready', 'typical')

        await expect(
            json(renderGoogleChat(card, { ...chatApp, mode: 'webhook', signedLink }))
        ).toMatchFileSnapshot('../../__snapshots__/google-chat/release.ready/typical.webhook.json')
        await expect(json(renderSlack(card, { mode: 'webhook', signedLink }))).toMatchFileSnapshot(
            '../../__snapshots__/slack/release.ready/typical.webhook.json'
        )
    })
})

/** Values found under nodes that `keep` selects. */
const collect = (value: unknown, keep: (node: Record<string, unknown>) => string[]): string[] =>
    Array.isArray(value)
        ? value.flatMap((item) => collect(item, keep))
        : value && typeof value === 'object'
          ? [
                ...keep(value as Record<string, unknown>),
                ...Object.values(value).flatMap((item) => collect(item, keep))
            ]
          : []

/** The Chat fields that read HTML: textParagraph and decoratedText text, fact labels, section headers. */
const chatMarkup = (message: unknown) =>
    collect(message, (node) => [
        ...['textParagraph', 'decoratedText'].flatMap((key) => {
            const widget = node[key] as { text?: string; topLabel?: string } | undefined
            return [widget?.text, widget?.topLabel].filter((text): text is string => typeof text === 'string')
        }),
        ...(Array.isArray(node.widgets) && typeof node.header === 'string' ? [node.header] : [])
    ])

/** The Slack fields that read mrkdwn. */
const slackMarkup = (blocks: unknown) =>
    collect(blocks, (node) => (node.type === 'mrkdwn' && typeof node.text === 'string' ? [node.text] : []))

/** Every string anywhere in a value. */
const allStrings = (value: unknown): string[] =>
    typeof value === 'string'
        ? [value]
        : Array.isArray(value)
          ? value.flatMap(allStrings)
          : value && typeof value === 'object'
            ? Object.values(value).flatMap(allStrings)
            : []

const BIDI = /[\u202A-\u202E\u2066-\u2069]/

describe('hostile values', () => {
    for (const event of EVENTS) {
        it(`cannot inject markup, mentions or links into ${event}`, () => {
            const card = doc(event, 'hostile')
            const chatMessage = renderGoogleChat(card, chatApp).message
            const slackMessage = renderSlack(card, { mode: 'app' }).message
            const chat = chatMarkup(chatMessage).join('\n')
            const slack = [slackMessage.text, ...slackMarkup(slackMessage.blocks)].join('\n')

            expect(allStrings([chatMessage, slackMessage]).join('\n')).not.toMatch(BIDI)
            // Chat HTML: no tag or link from a value.
            expect(chat).not.toMatch(
                /<script|<!channel>|<https:\/\/evil|<b>bold<\/b>|<a href="https:\/\/evil/
            )
            // The text Chat shows in notifications: no mention syntax survives.
            expect(chatMessage.fallbackText).not.toMatch(/<!|<users|<script/)
            // Slack mrkdwn, the notification text included: no mention, link or formatting from a value.
            expect(slack).not.toMatch(/<!channel>|<!|<https:\/\/evil|<script|\*bold\*|_it_|~x~/)
        })
    }

    it('escapes values in Chat section headers and fact labels', () => {
        const card = renderCard(
            {
                event: 'release.ready',
                channel: null,
                releaseTypes: [],
                updateMode: 'in_place',
                blocks: [
                    { type: 'header', title: 'Release' },
                    { type: 'facts', items: [{ label: '{{ run.reason }}', value: 'x' }] },
                    { type: 'list', title: 'Changes for {{ release.tag }}', source: 'changes' },
                    {
                        type: 'collapsible',
                        title: 'More for {{ release.tag }}',
                        blocks: [{ type: 'list', source: 'authors' }]
                    }
                ]
            },
            (FIXTURES.find((f) => f.name === 'hostile') as (typeof FIXTURES)[number]).input('release.ready')
        )
        const message = renderGoogleChat(card, chatApp).message
        const sections = message.cardsV2[0]?.card.sections ?? []
        const markup = chatMarkup(message)

        expect(sections.filter((section) => typeof section.header === 'string')).toHaveLength(2)
        expect(markup.filter((text) => text.includes('&lt;script&gt;')).length).toBeGreaterThanOrEqual(3)
        expect(markup.join('\n')).not.toMatch(/<script|<!channel>|<https:\/\/evil/)
    })

    it('escapes for each platform rather than dropping the text', () => {
        const card = doc('run.awaiting_approval', 'hostile')
        const chat = chatMarkup(renderGoogleChat(card, chatApp).message).join('\n')
        const slack = slackMarkup(renderSlack(card, { mode: 'app' }).message.blocks).join('\n')

        expect(chat).toContain('&lt;!channel&gt; @everyone &lt;script&gt;')
        expect(slack).toContain('&lt;!channel&gt; @everyone &lt;script&gt;')
    })
})

describe('buttons', () => {
    const card = doc('release.ready', 'typical')
    const payload = (
        card.blocks.find((b) => b.type === 'actions') as Extract<RenderedBlock, { type: 'actions' }>
    ).buttons[0]?.payload

    it('puts the canonical payload in Google Chat parameters, strings only', () => {
        const chat = renderGoogleChat(card, chatApp).message
        const widgets = chat.cardsV2[0]?.card.sections.flatMap(
            (section) => section.widgets as Array<Record<string, unknown>>
        )
        const list = widgets?.find((widget) => 'buttonList' in widget) as {
            buttonList: {
                buttons: Array<{
                    type: string
                    onClick: { action: { function: string; parameters: unknown } }
                }>
            }
        }

        expect(list.buttonList.buttons[0]).toMatchObject({
            type: 'FILLED',
            onClick: {
                action: { function: chatApp.buttonFunction, parameters: chatParameters(payload as never) }
            }
        })
        expect(chatParameters(payload as never)).toEqual([
            { key: 'v', value: '1' },
            { key: 'op', value: 'run' },
            { key: 'releaseId', value: '0193d1f2-0000-7000-8000-0000000000r1' },
            { key: 'actionId', value: 'deploy' },
            { key: 'environmentId', value: 'deploy · staging' },
            { key: 'rev', value: '7' }
        ])
        // A release card's button says which revision of the release it showed.
        expect(chatParameters({ op: 'run', releaseId: 'r', releaseRevision: 3, rev: 7 })).toContainEqual({
            key: 'releaseRevision',
            value: '3'
        })
        expect(chat.cardsV2[0]?.cardId).toBe(`grant-${cardHash(card.cardKey)}`)
    })

    it('puts compact JSON in the Slack value, under 2,000 characters', () => {
        const actions = renderSlack(card, { mode: 'app' }).message.blocks.find(
            (block) => block.type === 'actions'
        ) as {
            elements: Array<{ action_id: string; value: string; style?: string }>
        }

        expect(actions.elements[0]).toMatchObject({ action_id: 'grant:run:0', style: 'primary' })
        expect(JSON.parse(actions.elements[0]?.value ?? '')).toEqual({ v: 1, ...payload })
        expect(actions.elements[1]).toMatchObject({ action_id: 'grant:request:1', style: 'danger' })
        expect(actions.elements.every((element) => element.value.length <= SLACK_LIMITS.buttonValue)).toBe(
            true
        )
    })

    it('turns buttons into links to Grant in webhook mode, with a warning', () => {
        const chat = renderGoogleChat(card, { ...chatApp, mode: 'webhook', signedLink })
        const slack = renderSlack(card, { mode: 'webhook', signedLink })

        expect(JSON.stringify(chat.message)).not.toContain('"action"')
        expect(JSON.stringify(chat.message)).toContain('https://grant.example.com/l/signed-run')
        expect(slack.message.blocks.some((block) => block.type === 'actions')).toBe(false)
        expect(JSON.stringify(slack.message)).toContain(
            '<https://grant.example.com/l/signed-run|Deploy · Staging>'
        )
        expect(chat.warnings.map((w) => w.code)).toContain('CARD-301')
        expect(slack.warnings.map((w) => w.code)).toContain('CARD-301')
    })
})

describe('inline code on Slack', () => {
    it('keeps the link, bold and italic around code', () => {
        const card = doc('release.ready', 'typical')
        const blocks: RenderedBlock[] = [
            { type: 'text', text: [{ text: 'v1', code: true, href: 'https://a.example/x' }] },
            { type: 'text', text: [{ text: 'v2', code: true, bold: true }] }
        ]
        const sections = renderSlack({ ...card, blocks }, { mode: 'app' }).message.blocks as Array<{
            text: { text: string }
        }>

        expect(sections.map((section) => section.text.text)).toEqual(['<https://a.example/x|`v1`>', '*`v2`*'])
    })
})

describe('Slack webhook links', () => {
    it('stay within Slack’s context limits and keep a way into Grant', () => {
        const card = doc('release.ready', 'typical')
        const many = Array.from({ length: 30 }, (_, i) => ({
            label: `Link ${i}`,
            style: 'default' as const,
            recommended: false,
            payload: null,
            url: `https://example.com/${'a'.repeat(400)}/${i}`
        }))
        const huge = { ...many[0], url: `https://example.com/${'b'.repeat(3100)}` } as RenderedButton
        const blocks: RenderedBlock[] = [{ type: 'actions', buttons: [huge, ...many] }]
        const context = renderSlack({ ...card, blocks }, { mode: 'webhook', signedLink }).message
            .blocks[0] as { elements: Array<{ text: string }> }

        expect(context.elements).toHaveLength(SLACK_LIMITS.contextElements)
        expect(context.elements.every((element) => element.text.length <= SLACK_LIMITS.contextText)).toBe(
            true
        )
        expect(context.elements.some((element) => element.text.includes('bbbb'))).toBe(false)
        expect(context.elements.at(-1)?.text).toBe(`<${card.grantUrl}|More actions>`)
    })
})

describe('titles and labels', () => {
    const card = doc('release.ready', 'typical')

    it('keep a list’s title inside a Google Chat collapsible', () => {
        const blocks: RenderedBlock[] = [
            {
                type: 'collapsible',
                title: 'Details',
                preview: 0,
                blocks: [{ type: 'list', title: 'Authors', items: [[{ text: 'Alice' }]], more: 0 }]
            }
        ]
        const sections = renderGoogleChat({ ...card, blocks }, chatApp).message.cardsV2[0]?.card.sections

        expect(JSON.stringify(sections)).toContain('<b>Authors</b><br>Alice')
    })

    it('leave out an empty fact label rather than show empty markup', () => {
        const blocks: RenderedBlock[] = [
            { type: 'facts', items: [{ label: '', value: 'v1.2.3', mono: false }] }
        ]
        const slack = renderSlack({ ...card, blocks }, { mode: 'app' }).message.blocks[0] as {
            fields: Array<{ text: string }>
        }
        const chat = renderGoogleChat({ ...card, blocks }, chatApp).message.cardsV2[0]?.card.sections[0] as {
            widgets: Array<{ decoratedText: Record<string, unknown> }>
        }

        expect(slack.fields[0]?.text).toBe('v1.2.3')
        expect(chat.widgets[0]?.decoratedText).not.toHaveProperty('topLabel')
    })
})

describe('Google Chat message', () => {
    it('puts the summary in fallbackText, not in a text line above the card', () => {
        const { message } = renderGoogleChat(doc('release.ready', 'typical'), chatApp)

        expect(message).not.toHaveProperty('text')
        expect(message.fallbackText).toBe('Release ready · Acme Web · v1.4.2')
    })

    it('breaks every link in plain text, and drops what is hidden there', () => {
        /** `·` marks where a zero-width space breaks a link or markup. */
        const broken = (text: string) => text.replaceAll('·', '\u200B')
        const written = 'v1.2.0 at www.acme.com/a_b, https://x.test, ตัวอย่าง.ไทย\u202E\u200B a@acme.com. Done.'

        expect(chatPlainText(written)).toBe(
            broken('v1.2.0 at www.·acme.·com/a_·b, https:·//x.·test, ตัวอย่าง.·ไทย a@acme.·com. Done.')
        )
    })

    // An app reads a message's text in Chat's own syntax or in Markdown, and an answer cannot say which.
    it('writes no mention, formatting or link of either syntax into the text of an answer', () => {
        /** `·` marks where a zero-width space breaks a link or markup. */
        const broken = (text: string) => text.replaceAll('·', '\u200B')

        expect(chatAnswerText('**a** *b* _c_ ~d~ `e` snake_case __init__')).toBe(
            broken('∗∗a∗∗ ∗b∗ ˍcˍ ∼d∼ ˋeˋ snake_·case ˍˍinitˍˍ')
        )
        expect(chatAnswerText('[x](https://x.test) <u>y</u> <users/all> &amp; a\\b')).toBe(
            broken('[x]·(https:·//x.·test) <·u>y<·/u> <·users/all> &·amp; a\\·b')
        )
        expect(chatAnswerText('www.evil.com WWW.1.com a@evil.1com app@sha256')).toBe(
            broken('w·ww.·evil.·com W·WW.1.·com a@·evil.1com app@sha256')
        )
    })

    it('leaves a mark that is alone in an answer, and a keycap, to be copied and searched', () => {
        const alone = '1.2.0~rc1 is app_v2 at 5*3, it`s here'

        expect(chatAnswerText(alone)).toBe(alone)
        expect(chatAnswerText('press *️⃣ for *x')).toBe('press *️⃣ for ∗x')
    })

    it('ends each line of an answer but the last in two spaces, and starts no block with one', () => {
        const lines = ['# a', '> b', '- c', '+ d', '= e', '| f |', ':--', '1. g', '12) h', '    i', '\tj']

        expect(chatAnswerText(lines.join('\n'))).toBe(lines.map((line) => `\u200B${line}`).join('  \n'))
        // A lone `*` is no look-alike, and still no list.
        expect(chatAnswerText('* k')).toBe('\u200B* k')
        expect(chatAnswerText('1.5 and v1.2 \r\n    \na - b # c > d')).toBe(
            '1.5 and v1.2  \n  \na - b # c > d'
        )
    })

    it('leaves a value in a card as it can be copied', () => {
        const typical = FIXTURES.find((each) => each.name === 'typical') as (typeof FIXTURES)[number]
        const card = renderCard(
            {
                event: 'release.ready',
                channel: null,
                releaseTypes: [],
                updateMode: 'in_place',
                blocks: [{ type: 'facts', includeReleaseFields: true }]
            },
            {
                ...typical.input('release.ready'),
                releaseFields: [{ label: 'Image', value: 'registry.acme.com/web\u200B:1.2.0', mono: true }]
            }
        )

        expect(chatMarkup(renderGoogleChat(card, chatApp).message)).toContain('registry.acme.com/web:1.2.0')
    })
})

describe('collapsible sections', () => {
    const facts: RenderedChild = {
        type: 'facts',
        items: ['a', 'b', 'c', 'd'].map((label) => ({ label, value: label, mono: false }))
    }
    const changes: RenderedChild = {
        type: 'list',
        items: Array.from({ length: 6 }, (_, i) => [{ text: `change ${i}` }]),
        more: 0
    }
    const withCollapsible = (preview: number, blocks: RenderedChild[]): CardDocument => ({
        ...doc('release.ready', 'typical'),
        blocks: [{ type: 'collapsible', title: 'Details', preview, blocks }]
    })

    it('count preview in child blocks: Chat keeps every widget of those children unfolded', () => {
        const sections = renderGoogleChat(withCollapsible(1, [facts, changes]), chatApp).message.cardsV2[0]
            ?.card.sections

        expect(sections?.[0]).toMatchObject({ collapsible: true, uncollapsibleWidgetsCount: 4 })
    })

    it('show the same children on Slack, or the first child cut to 3 items when there is no preview', () => {
        const shown = (card: CardDocument) =>
            JSON.stringify(renderSlack(card, { mode: 'app' }).message.blocks)

        expect(shown(withCollapsible(1, [facts, changes]))).toContain('*d*')
        expect(shown(withCollapsible(1, [facts, changes]))).not.toContain('change 0')
        expect(shown(withCollapsible(2, [facts, changes]))).toContain('change 5')
        expect(shown(withCollapsible(0, [changes, facts]))).toContain('change 2')
        expect(shown(withCollapsible(0, [changes, facts]))).not.toContain('change 3')
        expect(shown(withCollapsible(0, [changes, facts]))).toContain('and 3 more')
        expect(shown(withCollapsible(0, [changes, facts]))).not.toContain('*a*')
    })

    it('collapse on Google Chat and become a preview with a link on Slack', () => {
        const card = doc('release.ready', 'busy-thai')
        const chat = renderGoogleChat(card, chatApp).message.cardsV2[0]?.card.sections ?? []
        const slack = renderSlack(card, { mode: 'app' })

        expect(chat.find((section) => section.collapsible)).toMatchObject({
            header: 'การเปลี่ยนแปลง (300)',
            uncollapsibleWidgetsCount: 0
        })
        expect(slack.warnings.map((w) => w.code)).toContain('CARD-202')
        expect(JSON.stringify(slack.message)).toContain('ดูทั้งหมดใน Grant')
    })
})

describe('long lists on Slack', () => {
    it('keeps as many whole items as fit and counts the rest', () => {
        const card = doc('release.ready', 'typical')
        const long = Array.from({ length: 50 }, (_, i) => [{ text: `${i} ${'ก'.repeat(190)}` }])
        const blocks: RenderedBlock[] = [{ type: 'list', title: 'Changes', items: long, more: 0 }]
        const section = renderSlack({ ...card, blocks }, { mode: 'app' }).message.blocks[0] as {
            text: { text: string }
        }
        const items = section.text.text.split('\n').filter((line) => line.startsWith('• '))
        const more = Number(/and (\d+) more/.exec(section.text.text)?.[1])

        expect(section.text.text.length).toBeLessThanOrEqual(SLACK_LIMITS.sectionText)
        expect(items.length).toBeGreaterThan(1)
        expect(items.length + more).toBe(50)
    })
})

// ── Limits ────────────────────────────────────────────────────────────────────────────────────────────

const text = (max: number) => fc.string({ unit: 'grapheme', minLength: 1, maxLength: max })
const rich = (max: number): fc.Arbitrary<RichText> =>
    fc.array(
        fc.record(
            {
                text: text(Math.ceil(max / 4)),
                bold: fc.constant(true as const),
                href: fc.constant('https://example.com/a')
            },
            { requiredKeys: ['text'] }
        ),
        { minLength: 1, maxLength: 4 }
    )
const facts = fc.record({
    type: fc.constant('facts' as const),
    items: fc.array(fc.record({ label: text(40), value: text(200), mono: fc.boolean() }), {
        minLength: 1,
        maxLength: 10
    })
})
const list = fc.record({
    type: fc.constant('list' as const),
    title: text(150),
    items: fc.array(rich(200), { minLength: 1, maxLength: 50 }),
    more: fc.nat(500)
})
const child: fc.Arbitrary<RenderedChild> = fc.oneof(
    fc.record({ type: fc.constant('text' as const), text: rich(2000) }),
    list,
    facts
)
const button: fc.Arbitrary<RenderedButton> = fc.record({
    label: text(30),
    style: fc.constantFrom('primary' as const, 'default' as const, 'danger' as const),
    recommended: fc.boolean(),
    payload: fc.constant({ op: 'run' as const, releaseId: 'r', actionId: 'a', rev: 1 }),
    url: fc.constant(null)
})
const block: fc.Arbitrary<RenderedBlock> = fc.oneof(
    child,
    fc.record({
        type: fc.constant('collapsible' as const),
        title: text(150),
        preview: fc.integer({ min: 0, max: 3 }),
        blocks: fc.array(child, { minLength: 1, maxLength: 5 })
    }),
    fc.constant({ type: 'divider' as const }),
    fc.record({
        type: fc.constant('image' as const),
        url: fc.constant('https://cdn.example.com/a.png'),
        alt: text(100)
    }),
    fc.record({ type: fc.constant('context' as const), text: rich(300) })
)
const cards: fc.Arbitrary<CardDocument> = fc
    .record({
        title: text(150),
        middle: fc.array(block, { maxLength: 26 }),
        buttons: fc.array(button, { minLength: 1, maxLength: 5 })
    })
    .map(({ title, middle, buttons }) => ({
        cardKey: 'release:r',
        event: 'release.ready',
        rev: 1,
        locale: 'en',
        grantUrl: 'https://grant.example.com/r',
        blocks: [
            { type: 'header', title, subtitle: title },
            { type: 'status', status: 'running', label: 'Running' },
            ...middle,
            { type: 'actions', buttons },
            {
                type: 'links',
                items: [{ label: 'Open in Grant', url: 'https://grant.example.com/r', kind: 'open_in_grant' }]
            }
        ],
        fallbackText: title,
        warnings: []
    }))

const countWidgets = (sections: Array<Record<string, unknown>>) =>
    sections.reduce((sum, section) => sum + (section.widgets as unknown[]).length, 0)

describe('platform limits (property tests)', () => {
    it('never exceeds 100 Google Chat widgets, and keeps header, status, buttons and the Grant link', () => {
        fc.assert(
            fc.property(cards, (card) => {
                const { message } = renderGoogleChat(card, chatApp)
                const body = message.cardsV2[0]?.card
                const all = JSON.stringify(message)

                expect(countWidgets(body?.sections ?? [])).toBeLessThanOrEqual(GOOGLE_CHAT_LIMITS.widgets)
                expect(body?.header).toBeDefined()
                expect(all).toContain('"materialIcon"')
                expect(all).toContain('"function"')
                expect(all).toContain('https://grant.example.com/r')
            }),
            { numRuns: 150 }
        )
    }, 60_000)

    it('never exceeds Slack’s block, section, field, context and button limits', () => {
        fc.assert(
            fc.property(cards, (card) => {
                const { blocks } = renderSlack(card, { mode: 'app' }).message

                expect(blocks.length).toBeLessThanOrEqual(SLACK_LIMITS.blocks)

                for (const item of blocks as Array<Record<string, any>>) {
                    if (item.type === 'header') {
                        expect(item.text.text.length).toBeLessThanOrEqual(SLACK_LIMITS.headerText)
                    }

                    if (item.type === 'section' && item.text) {
                        expect(item.text.text.length).toBeLessThanOrEqual(SLACK_LIMITS.sectionText)
                    }

                    if (item.type === 'section' && item.fields) {
                        expect(item.fields.length).toBeLessThanOrEqual(SLACK_LIMITS.fieldsPerSection)

                        for (const field of item.fields) {
                            expect(field.text.length).toBeLessThanOrEqual(SLACK_LIMITS.fieldText)
                        }
                    }

                    if (item.type === 'context') {
                        expect(item.elements.length).toBeLessThanOrEqual(SLACK_LIMITS.contextElements)

                        for (const element of item.elements) {
                            expect(element.text.length).toBeLessThanOrEqual(SLACK_LIMITS.contextText)
                        }
                    }

                    if (item.type === 'actions') {
                        expect(item.elements.length).toBeLessThanOrEqual(SLACK_LIMITS.actionsElements)

                        for (const element of item.elements) {
                            expect(element.text.text.length).toBeLessThanOrEqual(SLACK_LIMITS.buttonText)
                        }
                    }
                }

                expect(blocks[0]?.type).toBe('header')
                expect(
                    blocks.some(
                        (item) => item.type === 'actions' && String(item.block_id).startsWith('grant-actions')
                    )
                ).toBe(true)
            }),
            { numRuns: 150 }
        )
    }, 60_000)
})

/** The bytes a message takes as it is sent; the package takes the types of no runtime that has this. */
const { TextEncoder } = globalThis as unknown as {
    TextEncoder: new () => { encode(text: string): { length: number } }
}

describe('the size of a Google Chat message', () => {
    /** https://developers.google.com/workspace/chat/create-messages */
    const CHAT_TAKES = 32_000
    const sized = (message: unknown) => new TextEncoder().encode(JSON.stringify(message)).length
    const typical = () => doc('release.ready', 'typical')
    const listOf = (title: string, count: number, line: string): RenderedChild => ({
        type: 'list',
        title,
        items: Array.from({ length: count }, (_, at) => [{ text: `${at} ${line}` }]),
        more: 10
    })
    const kept = () => typical().blocks.filter(({ type }) => type === 'header' || type === 'actions')

    /** Of each list of a message, the lines shown and how many it says there are besides. */
    const lists = (sections: Array<Record<string, any>>) =>
        sections
            .filter((section) => section.header !== undefined)
            .map((section) => {
                const lines = (section.widgets[0].textParagraph.text as string).split('<br>')
                const more = lines.at(-1)?.startsWith('…') ? Number(/\d+/.exec(lines.pop() as string)) : 0

                return { lines: lines.length, more }
            })

    it.each([
        ['Thai', 'เปลี่ยนแปลง'.repeat(12)],
        ['emoji', '🚀'.repeat(60)],
        ['quotes', '"'.repeat(120)]
    ])('shortens the lists of a card of %s until Chat takes it, and counts what it left out', (_, line) => {
        const blocks = [...kept(), listOf('Changes', 300, line), listOf('More changes', 40, line)]
        const { message, warnings } = renderGoogleChat({ ...typical(), blocks }, chatApp)
        const [first, second] = lists(message.cardsV2[0]?.card.sections ?? [])

        expect(sized(message)).toBeLessThanOrEqual(CHAT_TAKES - 1000)
        // No more is left out than has to be.
        expect(sized(message)).toBeGreaterThan(CHAT_TAKES - 4000)
        expect(warnings).toEqual([
            {
                code: 'CARD-206',
                message: expect.stringContaining('Google Chat'),
                words: { id: 'CARD-206.chat_cut' }
            }
        ])
        expect([
            (first?.lines ?? 0) + (first?.more ?? 0),
            (second?.lines ?? 0) + (second?.more ?? 0)
        ]).toEqual([310, 50])
        expect(second?.lines).toBeGreaterThan(0)
        expect(message.cardsV2[0]?.card.header).toBeDefined()
        expect(JSON.stringify(message)).toContain('buttonList')
    })

    it('drops blocks where no list can make room', () => {
        const long: RenderedBlock = {
            type: 'text',
            text: [{ text: 'ก'.repeat(3000) }]
        }
        const blocks = [...kept(), ...Array.from({ length: 30 }, () => long)]
        const { message, warnings } = renderGoogleChat({ ...typical(), blocks }, chatApp)

        expect(sized(message)).toBeLessThanOrEqual(CHAT_TAKES - 1000)
        expect(warnings.map(({ code }) => code)).toEqual(['CARD-206'])
        expect(message.cardsV2[0]?.card.header).toBeDefined()
        expect(JSON.stringify(message)).toContain('buttonList')
    })

    it('shortens the lists before it cuts anything of a title or a status', () => {
        // 150 letters as a reader counts them, each of three code points.
        const long = 'ที่'.repeat(150)
        const blocks: RenderedBlock[] = [
            { type: 'header', title: long },
            { type: 'status', status: 'succeeded', label: 'Deployed', text: long },
            listOf('Changes', 1000, 'x'.repeat(100))
        ]
        const { message, warnings } = renderGoogleChat({ ...typical(), blocks }, chatApp)

        expect(message.cardsV2[0]?.card.header).toMatchObject({ title: long })
        expect(JSON.stringify(message.cardsV2[0]?.card.sections)).toContain(long)
        expect(message.fallbackText).not.toContain('…')
        expect(sized(message)).toBeLessThanOrEqual(CHAT_TAKES - 1000)
        expect(warnings.map(({ code }) => code)).toEqual(['CARD-206'])
    })

    it('gives the lists back the room that a removed block leaves', () => {
        const facts: RenderedBlock = {
            type: 'facts',
            items: ['a', 'b', 'c'].map((label) => ({ label, value: 'ก'.repeat(4000), mono: false }))
        }
        const blocks = [...kept(), listOf('Changes', 1000, 'x'.repeat(100)), facts]
        const { message, warnings } = renderGoogleChat({ ...typical(), blocks }, chatApp)
        const [changes] = lists(message.cardsV2[0]?.card.sections ?? [])

        expect(sized(message)).toBeLessThanOrEqual(CHAT_TAKES - 1000)
        expect(sized(message)).toBeGreaterThan(CHAT_TAKES - 4000)
        expect((changes?.lines ?? 0) + (changes?.more ?? 0)).toBe(1010)
        expect(warnings.map(({ code }) => code)).toEqual(['CARD-206'])
    })

    // One letter with thousands of marks is one character to a reader, and as long as they are to Chat.
    it.each([
        ['Thai marks', `ก${'\u0E49'.repeat(30_000)}`],
        ['emoji', '🚀'.repeat(10_000)],
        ['quotes and ampersands', '"&'.repeat(20_000)]
    ])('cuts a header, status and fallback text of %s that are too long by themselves', (_, long) => {
        const blocks = typical().blocks.map((block): RenderedBlock => {
            if (block.type === 'header') return { ...block, title: long, subtitle: long }

            return block.type === 'status' ? { ...block, label: long, text: long } : block
        })
        const { message, warnings } = renderGoogleChat({ ...typical(), blocks, fallbackText: long }, chatApp)

        expect(sized(message)).toBeLessThanOrEqual(CHAT_TAKES - 1000)
        expect(message.cardsV2[0]?.card.header).toMatchObject({ title: expect.stringMatching(/…$/) })
        expect(message.fallbackText.length).toBeGreaterThan(0)
        // No character of two halves was cut through.
        expect(JSON.stringify(message)).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i)
        expect(warnings).toEqual([
            {
                code: 'CARD-206',
                message: expect.stringContaining('shortened'),
                words: { id: 'CARD-206.chat_cut' }
            }
        ])
    })

    it('says of a card it cannot make small enough that Chat may refuse it', () => {
        const url = `https://grant.acme.test/${'a'.repeat(40_000)}`
        const blocks: RenderedBlock[] = [
            ...typical().blocks.filter(({ type }) => type === 'header'),
            { type: 'links', items: [{ kind: 'open_in_grant', label: 'Open in Grant', url }] }
        ]
        const { warnings } = renderGoogleChat({ ...typical(), blocks }, chatApp)

        expect(warnings).toEqual([
            {
                code: 'CARD-206',
                message: expect.stringContaining('may refuse'),
                words: { id: 'CARD-206.chat_large' }
            }
        ])
    })
})
