// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { BUTTONS, FIXTURES } from './cards.fixtures.ts'
import { DEFAULT_CARDS, defaultCards } from './defaults.ts'
import { type CardInput, renderCard } from './render.ts'
import type { CardEvent, CardTemplate, RenderedBlock } from './types.ts'
import { validateCardTemplate } from './validate.ts'

const typical = (FIXTURES.find((fixture) => fixture.name === 'typical') as (typeof FIXTURES)[number]).input
const empty = (FIXTURES.find((fixture) => fixture.name === 'empty') as (typeof FIXTURES)[number]).input

const card = (blocks: CardTemplate['blocks'], event: CardEvent = 'release.ready'): CardTemplate => ({
    event,
    channel: null,
    releaseTypes: [],
    updateMode: 'in_place',
    blocks
})

const blocksOf = (template: CardTemplate, input: CardInput = typical(template.event)) =>
    renderCard(template, input).blocks

const find = <T extends RenderedBlock['type']>(blocks: RenderedBlock[], type: T) =>
    blocks.find((block) => block.type === type) as Extract<RenderedBlock, { type: T }> | undefined

describe('renderCard with the default templates', () => {
    it('renders release.ready like the card it replaces', () => {
        const doc = renderCard(DEFAULT_CARDS['release.ready'], typical('release.ready'))

        expect(find(doc.blocks, 'header')).toEqual({
            type: 'header',
            title: 'Release ready',
            subtitle: 'Acme Web · v1.4.2'
        })
        expect(find(doc.blocks, 'facts')?.items).toEqual([
            { label: 'Runtime version', value: '1.4.0', mono: true },
            { label: 'Commit', value: 'a1b2c3d', mono: true },
            { label: 'Recommended', value: 'Deploy · Staging', mono: false }
        ])
        expect(
            find(doc.blocks, 'list')?.items.map((item) => item.map((inline) => inline.text).join(''))
        ).toEqual(['Alice · 8 commits', 'Bob · 1 commit', 'Carol'])
        expect(find(doc.blocks, 'collapsible')).toMatchObject({ title: 'Changes (12)', preview: 0 })
        expect(find(doc.blocks, 'actions')?.buttons).toHaveLength(3)
        expect(find(doc.blocks, 'links')?.items.map((link) => link.kind)).toEqual([
            'release_notes',
            'build_log',
            'open_in_grant'
        ])
        expect(doc).toMatchObject({
            cardKey: typical('release.ready').cardKey,
            rev: 7,
            fallbackText: 'Release ready · Acme Web · v1.4.2'
        })
        expect(doc.warnings).toEqual([])
    })

    it.each(Object.keys(DEFAULT_CARDS) as CardEvent[])('renders %s and passes validation', (event) => {
        expect(validateCardTemplate(DEFAULT_CARDS[event], { actions: [], environments: [] })).toEqual([])
        expect(renderCard(DEFAULT_CARDS[event], typical(event)).warnings).toEqual([])
    })

    it('shows the status as a word, with the template text after it', () => {
        const doc = renderCard(DEFAULT_CARDS['run.awaiting_approval'], typical('run.awaiting_approval'))

        expect(find(doc.blocks, 'status')).toEqual({
            type: 'status',
            status: 'awaiting_approval',
            label: 'Awaiting approval',
            text: '1 of 2'
        })
        expect(doc.fallbackText).toBe(
            'Approval needed: Deploy · Acme Web · v1.4.2 · Production — Awaiting approval · 1 of 2'
        )
    })

    it('says who a status is owed to, on one line and no longer than a status may be', () => {
        const statusOf = (more: Partial<CardInput>) =>
            find(blocksOf(DEFAULT_CARDS['run.finished'], { ...typical('run.finished'), ...more }), 'status')
                ?.label

        expect(
            statusOf({ status: 'cancelled', statusBy: 'Alice\n\u202Eof Acme ', mayStillBeRunning: true })
        ).toBe('Cancelled by Alice of Acme (may still be running)')
        expect(statusOf({ status: 'rejected', statusBy: '  ' })).toBe('Rejected')
        expect([...(statusOf({ status: 'rejected', statusBy: 'a'.repeat(300) }) as string)]).toHaveLength(200)
    })

    it('uses the channel’s locale for system words only', () => {
        const doc = renderCard(DEFAULT_CARDS['run.started'], { ...typical('run.started'), locale: 'th' })

        expect(find(doc.blocks, 'status')?.label).toBe('กำลังทำงาน')
        expect(find(doc.blocks, 'links')?.items.at(-1)?.label).toBe('เปิดใน Grant')
        // What the builder wrote is never translated.
        expect(find(doc.blocks, 'context')?.text).toEqual([{ text: 'The outcome replaces this card.' }])
    })
})

describe('empty values (D-08.1)', () => {
    it('leaves out facts, lists, collapsibles and links that have nothing to show', () => {
        const blocks = blocksOf(DEFAULT_CARDS['release.ready'], empty('release.ready'))

        expect(blocks.map((block) => block.type)).toEqual(['header', 'links'])
        expect(find(blocks, 'links')?.items.map((link) => link.kind)).toEqual(['open_in_grant'])
    })

    it('drops a subtitle that renders empty, and falls back to the event for an empty title', () => {
        expect(
            blocksOf(
                card([{ type: 'header', title: '{{ release.nothing }}', subtitle: '{{ run.nothing }}' }])
            )
        ).toEqual([{ type: 'header', title: 'Release ready' }])
    })

    it('leaves out a line whose value is empty, with its label and separators (D-08.21)', () => {
        const blocks = blocksOf(
            card([
                { type: 'header', title: 'Deploy: {{ release.nothing }}', subtitle: 'Tag {{ release.tag }}' },
                { type: 'text', text: 'Reason: {{ run.nothing }}\nTag: **{{ release.tag }}**' },
                { type: 'context', text: 'Approved by {{ run.nothing }}' }
            ])
        )

        expect(blocks).toEqual([
            { type: 'header', title: 'Release ready', subtitle: 'Tag v1.4.2' },
            { type: 'text', text: [{ text: 'Tag: ' }, { text: 'v1.4.2', bold: true }] }
        ])
    })

    it('leaves no stray separators on the default cards', () => {
        const doc = renderCard(DEFAULT_CARDS['run.awaiting_approval'], empty('run.awaiting_approval'))

        expect(find(doc.blocks, 'header')).toEqual({ type: 'header', title: 'Approval needed' })
        expect(find(doc.blocks, 'status')).toEqual({
            type: 'status',
            status: 'awaiting_approval',
            label: 'Awaiting approval'
        })
        expect(find(blocksOf(DEFAULT_CARDS['run.started'], empty('run.started')), 'header')?.title).toBe(
            'Run started'
        )
    })
})

describe('time zones', () => {
    it('shows times in UTC with a warning when the channel’s time zone is not valid', () => {
        const input = { ...typical('run.awaiting_approval'), timezone: 'Asia/Bangkk' }
        const doc = renderCard(DEFAULT_CARDS['run.awaiting_approval'], input)
        const decisions = find(doc.blocks, 'list')
            ?.items[0]?.map((inline) => inline.text)
            .join('')

        expect(decisions).toBe('Bob approved · Dec 8, 2026, 9:00 AM')
        expect(doc.warnings.map((warning) => warning.code)).toEqual(['CARD-209'])
        expect(doc.warnings[0]?.message).toContain('Asia/Bangkk')
    })
})

describe('lists', () => {
    it('shows at most maxItems and counts the rest', () => {
        const list = find(blocksOf(card([{ type: 'list', source: 'changes', maxItems: 5 }])), 'list')

        expect(list?.items).toHaveLength(5)
        expect(list?.more).toBe(7)
        // The first line of the message, the short SHA in code.
        expect(list?.items[0]?.[0]).toEqual({ text: 'aaaaaa0', code: true })
        expect(list?.items[0]?.[1]?.text).not.toContain('body')
    })

    it('shows a change that has no SHA by its message alone', () => {
        const input = typical('release.ready')
        const changes = [{ sha: '', shortSha: '', message: 'fix: a line' }]
        const blocks = blocksOf(card([{ type: 'list', source: 'changes' }]), {
            ...input,
            lists: { ...input.lists, changes }
        })

        expect(find(blocks, 'list')?.items).toEqual([[{ text: 'fix: a line' }]])
    })

    it('formats items with the item template and custom items with markdown', () => {
        const blocks = blocksOf(
            card([
                { type: 'list', source: 'authors', item: '**{{ item.name }}** ({{ item.commits }})' },
                { type: 'list', source: 'custom', items: ['_Staging_ first', '{{ release.tag }}'] }
            ])
        )
        const [authors, custom] = blocks as Array<Extract<RenderedBlock, { type: 'list' }>>

        expect(authors?.items[0]).toEqual([{ text: 'Alice', bold: true }, { text: ' (8)' }])
        expect(custom?.items).toEqual([
            [{ text: 'Staging', italic: true }, { text: ' first' }],
            [{ text: 'v1.4.2' }]
        ])
    })

    it('keeps the default format of an item whose template renders empty, and drops empty custom items', () => {
        const blocks = blocksOf(
            card([
                { type: 'list', source: 'authors', item: '{{ item.email }}' },
                { type: 'list', source: 'custom', items: ['{{ run.nothing }}', 'Tag {{ release.tag }}'] }
            ])
        )
        const [authors, custom] = blocks as Array<Extract<RenderedBlock, { type: 'list' }>>

        expect(authors?.items[0]).toEqual([{ text: 'Alice · 8 commits' }])
        expect(custom?.items).toEqual([[{ text: 'Tag v1.4.2' }]])
    })

    it('renders items only until maxItems are shown, and reports a failing item template once', () => {
        const touched = new Set<number>()
        const changes = Array.from({ length: 5000 }, (_, i) => ({
            sha: String(i),
            message: `Change ${i}`,
            get shortSha() {
                touched.add(i)
                return String(i)
            }
        }))
        const input = { ...typical('release.ready'), lists: { changes } }
        const ok = blocksOf(
            card([{ type: 'list', source: 'changes', maxItems: 5, item: '{{ item.shortSha }}' }]),
            input
        )

        expect(find(ok, 'list')).toMatchObject({ more: 4995 })
        expect(touched.size).toBeLessThanOrEqual(5)

        const bad = renderCard(
            card([{ type: 'list', source: 'changes', maxItems: 5, item: '{{ item.sha | truncate(-1) }}' }]),
            input
        )

        expect(bad.warnings).toEqual([expect.objectContaining({ code: 'CARD-208', path: 'blocks[0].item' })])
    })

    it('counts by what a list stands for where it holds only the first, and carries issues', () => {
        const changes = Array.from({ length: 3 }, (_, at) => ({
            sha: '',
            shortSha: '',
            message: `Change ${at}`,
            issues: ['WEB-1', 'WEB-2']
        }))
        const shown = card([
            {
                type: 'collapsible',
                title: 'Changes',
                countSource: 'changes',
                blocks: [{ type: 'list', source: 'changes', maxItems: 2, item: '{{ item.issues | join }}' }]
            }
        ])
        const of = (total?: number) =>
            blocksOf(shown, {
                ...typical('release.ready'),
                lists: { changes },
                ...(total !== undefined && { totals: { changes: total } })
            })[0]

        expect(of(400)).toMatchObject({ title: 'Changes (400)', blocks: [{ type: 'list', more: 398 }] })
        expect(of()).toMatchObject({ title: 'Changes (3)', blocks: [{ type: 'list', more: 1 }] })
        // Never fewer than it holds.
        expect(of(1)).toMatchObject({ title: 'Changes (3)' })
        expect(JSON.stringify(of())).toContain('WEB-1, WEB-2')
    })

    it('gives the engine’s code, not its words, for what could not be rendered', () => {
        const doc = renderCard(
            card([
                { type: 'text', text: 'Tag: {{ release.tag | join }}' },
                { type: 'image', url: 'https://example.com/{{ release.tag | join }}', alt: 'Screenshot' }
            ]),
            typical('release.ready')
        )

        expect(doc.warnings.map((warning) => warning.message)).toEqual([
            'A value could not be rendered and was replaced with "—" (TPL-133)',
            'A URL could not be rendered and was left out (TPL-133)'
        ])
    })

    it('keeps the engine’s explanation beside the message, for the card builder', () => {
        const doc = renderCard(
            card([
                { type: 'text', text: 'Tag: {{ release.tag | join }}' },
                { type: 'image', url: 'https://acme.example/{{ release.tag | join }}', alt: 'x' }
            ]),
            typical('release.ready')
        )

        expect(doc.warnings.map((warning) => warning.detail)).toEqual([
            expect.stringContaining('`join`'),
            expect.stringContaining('`join`')
        ])
    })

    it('reports a warning from a custom item once', () => {
        const doc = renderCard(
            card([{ type: 'list', source: 'custom', items: ['{{ release.tag | truncate(-1) }}'] }]),
            typical('release.ready')
        )

        expect(doc.warnings).toEqual([
            expect.objectContaining({ code: 'CARD-208', path: 'blocks[0].items[0]' })
        ])
    })
})

describe('facts', () => {
    it('shows at most 10 facts, the last one a link to the rest in Grant', () => {
        const input = {
            ...typical('release.ready'),
            releaseFields: Array.from({ length: 25 }, (_, i) => ({ label: `Field ${i}`, value: `${i}` }))
        }
        const doc = renderCard(
            card([
                {
                    type: 'facts',
                    includeReleaseFields: true,
                    items: [{ label: 'Tag', value: '{{ release.tag }}' }]
                }
            ]),
            input
        )
        const facts = find(doc.blocks, 'facts')?.items ?? []

        expect(facts).toHaveLength(10)
        expect(facts.at(-1)).toEqual({
            label: 'More',
            value: 'More',
            mono: false,
            href: input.urls.openInGrant
        })
        expect(doc.warnings.map((warning) => warning.code)).toEqual(['CARD-203'])
    })
})

describe('buttons', () => {
    it('keeps at most 5 interactive buttons, the recommended one among them, behind "More actions"', () => {
        const input = { ...typical('release.ready'), buttons: { auto: BUTTONS.seven } }
        const doc = renderCard(card([{ type: 'actions', items: 'auto' }]), input)
        const buttons = find(doc.blocks, 'actions')?.buttons ?? []

        expect(buttons.filter((button) => button.payload)).toHaveLength(4)
        expect(buttons.some((button) => button.recommended)).toBe(true)
        expect(buttons.at(-1)).toMatchObject({
            label: 'More actions',
            payload: null,
            url: input.urls.openInGrant
        })
        expect(doc.warnings.map((warning) => warning.code)).toContain('CARD-201')
    })

    it('puts one "More actions" on a card, however many actions blocks it has', () => {
        const explicit = (count: number) =>
            card([
                { type: 'actions', items: 'auto' },
                {
                    type: 'actions',
                    items: Array.from({ length: count }, () => ({ op: 'run' as const, actionId: 'deploy' }))
                }
            ])
        const input = {
            ...typical('release.ready'),
            buttons: { auto: BUTTONS.seven, resolve: () => BUTTONS.one[0] }
        }

        for (const count of [1, 2]) {
            const buttons = renderCard(explicit(count), input).blocks.flatMap((block) =>
                block.type === 'actions' ? block.buttons : []
            )

            expect(buttons.filter((button) => button.label === 'More actions')).toHaveLength(1)
            expect(buttons.filter((button) => button.payload)).toHaveLength(4)
        }
    })

    it('shortens long labels to 30 characters with a warning', () => {
        const long = { ...BUTTONS.one[0], label: 'Deploy the web application to every production region' }
        const doc = renderCard(card([{ type: 'actions', items: 'auto' }]), {
            ...typical('release.ready'),
            buttons: { auto: [long as never] }
        })

        expect(find(doc.blocks, 'actions')?.buttons[0]?.label).toHaveLength(30)
        expect(doc.warnings.map((warning) => warning.code)).toEqual(['CARD-204'])
    })

    it('resolves explicit buttons through core and leaves out the unavailable ones', () => {
        const doc = renderCard(
            card([
                {
                    type: 'actions',
                    items: [
                        { op: 'run', actionId: 'deploy', environmentId: 'staging' },
                        { op: 'run', actionId: 'gone' }
                    ]
                }
            ]),
            {
                ...typical('release.ready'),
                buttons: { resolve: (item) => (item.actionId === 'deploy' ? BUTTONS.one[0] : undefined) }
            }
        )

        expect(find(doc.blocks, 'actions')?.buttons.map((button) => button.label)).toEqual([
            'Deploy · Staging'
        ])
    })
})

describe('links and images', () => {
    it('keeps only https links and images with alt text', () => {
        const doc = renderCard(
            card([
                {
                    type: 'links',
                    items: [
                        { label: 'Dashboard', url: 'https://grafana.example.com/d/1' },
                        { label: 'Plain', url: 'http://insecure.example.com' },
                        { label: 'Script', url: 'javascript:alert(1)' }
                    ]
                },
                { type: 'image', url: 'https://cdn.example.com/shot.png', alt: 'Screenshot' },
                { type: 'image', url: 'http://cdn.example.com/shot.png', alt: 'Screenshot' }
            ]),
            typical('release.ready')
        )

        expect(find(doc.blocks, 'links')?.items).toEqual([
            { label: 'Dashboard', url: 'https://grafana.example.com/d/1' }
        ])
        expect(doc.blocks.filter((block) => block.type === 'image')).toHaveLength(1)
        expect(doc.warnings.filter((warning) => warning.code === 'CARD-208')).toHaveLength(3)
    })
})

describe('long URLs', () => {
    it('leaves out a link or image whose URL is too long instead of cutting it', () => {
        const long = `https://example.com/${'a'.repeat(2100)}`
        const doc = renderCard(
            card([
                { type: 'links', items: [{ label: 'Long', url: '{{ release.fields.url }}' }] },
                { type: 'image', url: '{{ release.fields.url }}', alt: 'Shot' }
            ]),
            {
                ...typical('release.ready'),
                context: { ...typical('release.ready').context, release: { fields: { url: long } } }
            }
        )

        expect(doc.blocks.map((block) => block.type)).toEqual([])
        expect(doc.warnings).toEqual([
            expect.objectContaining({ code: 'CARD-208', path: 'blocks[0].items[0].url' }),
            expect.objectContaining({ code: 'CARD-208', path: 'blocks[1].url' })
        ])
    })
})

describe('URLs with values', () => {
    const withTag = (tag: string, slug = 'acme-web') => ({
        ...typical('release.ready'),
        context: { ...typical('release.ready').context, project: { slug }, release: { tag } }
    })

    it('encodes values after the host the builder wrote', () => {
        const doc = renderCard(
            card([
                { type: 'links', items: [{ label: 'Tag', url: 'https://example.com/t?q={{ release.tag }}' }] }
            ]),
            withTag('v1&admin=1')
        )

        expect(find(doc.blocks, 'links')?.items[0]?.url).toBe('https://example.com/t?q=v1%26admin%3D1')
    })

    it('omits links and images with a failed URL interpolation, not the other content', () => {
        const failed = 'https://example.com/t?q={{ release.tag | join }}'
        const doc = renderCard(
            card([
                {
                    type: 'links',
                    items: [
                        { label: 'Wrong target', url: failed },
                        { label: 'Working target', url: 'https://example.com/{{ release.tag }}' }
                    ]
                },
                { type: 'image', url: failed, alt: 'Screenshot' },
                { type: 'text', text: 'Tag: {{ release.tag | join }}' }
            ]),
            withTag('—')
        )

        expect(doc.blocks).toEqual([
            { type: 'links', items: [{ label: 'Working target', url: 'https://example.com/%E2%80%94' }] },
            { type: 'text', text: [{ text: 'Tag: —' }] }
        ])
        expect(doc.warnings).toEqual(
            ['blocks[0].items[0].url', 'blocks[1].url', 'blocks[2].text'].map((path) =>
                expect.objectContaining({
                    code: 'CARD-208',
                    path,
                    message: expect.stringContaining('TPL-133')
                })
            )
        )
    })

    it('does not use the remaining lines of a failed URL and keeps a divider-only card visible', () => {
        const doc = renderCard(
            card([
                { type: 'divider' },
                {
                    type: 'links',
                    items: [
                        {
                            label: 'Docs',
                            url: 'https://example.com/overview\n{{ release.tag | join }}{{ release.fields.optional }}'
                        }
                    ]
                }
            ]),
            withTag('v1')
        )

        expect(doc.blocks).toEqual([{ type: 'header', title: 'Release ready' }, { type: 'divider' }])
        expect(doc.warnings).toEqual([
            expect.objectContaining({ code: 'CARD-208', path: 'blocks[1].items[0].url' })
        ])
    })

    it('omits an image with invalid template syntax and retains a visible event title', () => {
        const doc = renderCard(
            card([{ type: 'image', url: 'https://example.com/{{ release.tag', alt: 'Screenshot' }]),
            withTag('v1')
        )
        expect(doc.blocks).toEqual([{ type: 'header', title: 'Release ready' }])
        expect(doc.warnings).toEqual([
            expect.objectContaining({
                code: 'CARD-208',
                path: 'blocks[0].url',
                message: expect.stringContaining('TPL-100')
            })
        ])
    })

    it('leaves out a URL whose host comes from a value', () => {
        const doc = renderCard(
            card([
                {
                    type: 'links',
                    items: [
                        { label: 'x', url: 'https://{{ project.slug }}.example.com/t?q={{ release.tag }}' }
                    ]
                }
            ]),
            withTag('v1', 'evil.test/phish?')
        )

        expect(find(doc.blocks, 'links')).toBeUndefined()
        expect(doc.warnings).toEqual([
            expect.objectContaining({ code: 'CARD-208', path: 'blocks[0].items[0].url' })
        ])
    })
})

describe('collapsible titles', () => {
    it('falls back to "Details" when the title renders empty', () => {
        const blocks = blocksOf(
            card([
                { type: 'collapsible', title: '{{ release.missing }}', blocks: [{ type: 'text', text: 'x' }] }
            ])
        )

        expect(find(blocks, 'collapsible')?.title).toBe('Details')
    })
})

describe('approval times', () => {
    it('show Gregorian years in Thai, as the date filter does', () => {
        const input = { ...typical('run.awaiting_approval'), locale: 'th' as const }
        const list = find(blocksOf(card([{ type: 'list', source: 'approvals' }]), input), 'list')
        const text = list?.items[0]?.map((inline) => inline.text).join('')

        expect(text).toContain('2026')
        expect(text).not.toContain('2569')
    })

    it('shows a time without a zone offset as written, not in the host’s zone', () => {
        const input = {
            ...typical('run.awaiting_approval'),
            timezone: 'UTC',
            lists: { approvals: [{ name: 'Bob', decision: 'approved', at: '2026-03-08 06:59' }] }
        }
        const list = find(blocksOf(card([{ type: 'list', source: 'approvals' }]), input), 'list')

        expect(list?.items[0]?.map((inline) => inline.text).join('')).toBe('Bob approved · 2026-03-08 06:59')
    })
})

describe('a second header', () => {
    it('is left out with a warning, so every platform shows the same card', () => {
        const doc = renderCard(
            card([
                { type: 'header', title: 'One' },
                { type: 'header', title: 'Two' }
            ]),
            typical('release.ready')
        )

        expect(doc.blocks).toEqual([{ type: 'header', title: 'One' }])
        expect(doc.warnings).toEqual([expect.objectContaining({ code: 'CARD-109', path: 'blocks[1]' })])
    })
})

describe('default cards in the channel’s locale', () => {
    it('are written in Thai for a Thai channel and pass validation', () => {
        const thai = defaultCards('th')
        const doc = renderCard(thai['release.ready'], { ...typical('release.ready'), locale: 'th' })

        expect(find(doc.blocks, 'header')?.title).toBe('Release พร้อมแล้ว')
        expect(find(doc.blocks, 'list')?.title).toBe('ผู้เขียน')

        for (const event of Object.keys(thai) as CardEvent[]) {
            expect(validateCardTemplate(thai[event], { actions: [], environments: [] })).toEqual([])
        }
    })
})

describe('links from core', () => {
    it('warns when a provider link is left out, and allows an http Grant URL', () => {
        const input = typical('release.ready')
        const doc = renderCard(card([{ type: 'links', items: ['release_notes', 'open_in_grant'] }]), {
            ...input,
            urls: { openInGrant: 'http://grant.internal/r/1', releaseNotes: 'http://notes.example.com' }
        })

        expect(find(doc.blocks, 'links')?.items).toEqual([
            { label: 'Open in Grant', url: 'http://grant.internal/r/1', kind: 'open_in_grant' }
        ])
        expect(doc.warnings).toEqual([
            expect.objectContaining({ code: 'CARD-208', path: 'blocks[0].items[0]' })
        ])
    })

    it('leaves out a release or build URL that is not https', () => {
        const input = typical('release.ready')
        const doc = renderCard(
            card([{ type: 'links', items: ['release_notes', 'build_log', 'open_in_grant'] }]),
            {
                ...input,
                urls: {
                    ...input.urls,
                    releaseNotes: 'http://insecure.example.com/notes',
                    buildLog: 'javascript:alert(1)'
                }
            }
        )

        expect(find(doc.blocks, 'links')?.items.map((link) => link.kind)).toEqual(['open_in_grant'])
    })
})

describe('values that cannot render', () => {
    it('replaces only the value that cannot render, keeping the rest of the text', () => {
        const doc = renderCard(
            card([
                {
                    type: 'header',
                    title: 'Deploy {{ release.tag | truncate(-1) }} to {{ environment.name }}'
                }
            ]),
            typical('release.ready')
        )

        expect(find(doc.blocks, 'header')?.title).toBe('Deploy — to Production')
    })

    it('shows "—" and warns instead of failing the card', () => {
        const doc = renderCard(
            card([{ type: 'facts', items: [{ label: 'Tag', value: '{{ release.tag | truncate(-1) }}' }] }]),
            typical('release.ready')
        )

        expect(find(doc.blocks, 'facts')?.items).toEqual([{ label: 'Tag', value: '—', mono: false }])
        expect(doc.warnings).toEqual([
            expect.objectContaining({ code: 'CARD-208', path: 'blocks[0].items[0].value' })
        ])
        // The template engine's code, so the builder knows what kind of thing to fix.
        expect(doc.warnings[0]?.message).toMatch(/ \(TPL-\d+\)$/)
    })

    it('shortens long text by grapheme with a warning', () => {
        const doc = renderCard(card([{ type: 'text', text: 'ที่'.repeat(2500) }]), typical('release.ready'))
        const text = find(doc.blocks, 'text')?.text ?? []

        expect(
            text
                .map((inline) => inline.text)
                .join('')
                .endsWith('…')
        ).toBe(true)
        expect(doc.warnings.map((warning) => warning.code)).toEqual(['CARD-200'])
    })
})
