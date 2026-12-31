// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { CardEvent } from './types.ts'
import { validateCardTemplate } from './validate.ts'

const refs = { actions: ['deploy'], environments: ['staging', 'production'] }
const check = (blocks: unknown, event: CardEvent = 'release.ready') =>
    validateCardTemplate({ event, blocks }, refs).map((issue) => `${issue.code} ${issue.path}`)

describe('validateCardTemplate', () => {
    it('accepts a valid card', () => {
        expect(
            check([
                { type: 'header', title: 'Ready: {{ release.tag }}' },
                { type: 'list', source: 'custom', items: ['a'], item: '{{ item.value }}' },
                { type: 'actions', items: [{ op: 'run', actionId: 'deploy', environmentId: 'staging' }] }
            ])
        ).toEqual([])
    })

    it.each([
        ['an unknown block type', [{ type: 'table' }], 'CARD-100 blocks[0]'],
        ['an unknown property', [{ type: 'divider', color: 'red' }], 'CARD-101 blocks[0].color'],
        ['a missing property', [{ type: 'text' }], 'CARD-101 blocks[0].text'],
        [
            'too many facts',
            [{ type: 'facts', items: Array.from({ length: 11 }, () => ({ label: 'a', value: 'b' })) }],
            'CARD-101 blocks[0].items'
        ],
        [
            'a bad maxItems',
            [{ type: 'list', source: 'changes', maxItems: 51 }],
            'CARD-101 blocks[0].maxItems'
        ],
        ['a custom list without items', [{ type: 'list', source: 'custom' }], 'CARD-101 blocks[0].items'],
        [
            'a nested collapsible',
            [{ type: 'collapsible', title: 'x', blocks: [{ type: 'collapsible', title: 'y', blocks: [] }] }],
            'CARD-103 blocks[0].blocks[0]'
        ],
        [
            'a button inside a collapsible',
            [{ type: 'collapsible', title: 'x', blocks: [{ type: 'actions', items: 'auto' }] }],
            'CARD-101 blocks[0].blocks[0]'
        ],
        [
            'an http image',
            [{ type: 'image', url: 'http://cdn.example.com/x.png', alt: 'x' }],
            'CARD-104 blocks[0].url'
        ],
        [
            'an image without alt',
            [{ type: 'image', url: 'https://cdn.example.com/x.png', alt: ' ' }],
            'CARD-105 blocks[0].alt'
        ],
        [
            'an unknown action',
            [{ type: 'actions', items: [{ op: 'run', actionId: 'gone' }] }],
            'CARD-106 blocks[0].items[0].actionId'
        ],
        [
            'an unknown environment',
            [{ type: 'actions', items: [{ op: 'run', environmentId: 'qa' }] }],
            'CARD-106 blocks[0].items[0].environmentId'
        ],
        [
            'a template error',
            [{ type: 'header', title: '{{ release.tag | nope }}' }],
            'TPL-103 blocks[0].title'
        ],
        [
            'a namespace cards cannot use',
            [{ type: 'text', text: '{{ secrets.TOKEN }}' }],
            'TPL-120 blocks[0].text'
        ],
        ['item outside a list item', [{ type: 'text', text: '{{ item.value }}' }], 'TPL-110 blocks[0].text'],
        [
            'a mistyped button property',
            [{ type: 'actions', items: [{ op: 'run', actionID: 'deploy' }] }],
            'CARD-101 blocks[0].items[0].actionID'
        ],
        [
            'a button id that is not text',
            [{ type: 'actions', items: [{ op: 'run', actionId: 42 }] }],
            'CARD-101 blocks[0].items[0].actionId'
        ],
        [
            'a link whose host comes from a value',
            [{ type: 'links', items: [{ label: 'x', url: 'https://{{ project.slug }}.example.com/' }] }],
            'CARD-108 blocks[0].items[0].url'
        ],
        [
            'an http link',
            [{ type: 'links', items: [{ label: 'x', url: 'http://example.com/' }] }],
            'CARD-108 blocks[0].items[0].url'
        ],
        [
            'an image URL that starts with a value',
            [{ type: 'image', url: '{{ release.fields.host }}/a.png', alt: 'x' }],
            'CARD-108 blocks[0].url'
        ]
    ])('reports %s', (_, blocks, expected) => {
        expect(check(blocks)).toContain(expected)
    })

    it('reports a missing template once', () => {
        expect(check([{ type: 'header' }])).toEqual(['CARD-101 blocks[0].title'])
    })

    it('allows one header block', () => {
        expect(
            check([
                { type: 'header', title: 'a' },
                { type: 'header', title: 'b' }
            ])
        ).toEqual(['CARD-109 blocks[1]'])
    })

    it('warns of a button naming no environment for an action of several', () => {
        const issuesOf = (item: object, event: CardEvent = 'release.ready') =>
            validateCardTemplate(
                { event, blocks: [{ type: 'actions', items: [item] }] },
                {
                    ...refs,
                    actionEnvironments: new Map([
                        ['deploy', ['staging', 'production']],
                        ['notify', ['staging']],
                        ['tell', []]
                    ])
                }
            ).filter((issue) => issue.code === 'CARD-110')

        for (const op of ['run', 'request']) {
            expect(issuesOf({ op, actionId: 'deploy' })).toEqual([
                {
                    code: 'CARD-110',
                    severity: 'warning',
                    message:
                        '`deploy` runs in more than one environment, so this button is left off the card; set `environmentId` to one of `staging`, `production`',
                    words: {
                        id: 'CARD-110',
                        params: { action: 'deploy', environments: ['`staging`', '`production`'] }
                    },
                    path: 'blocks[0].items[0]'
                }
            ])
        }

        expect(issuesOf({ op: 'run', actionId: 'deploy', environmentId: 'staging' })).toEqual([])
        expect(issuesOf({ op: 'run', actionId: 'notify' })).toEqual([])
        expect(issuesOf({ op: 'run', actionId: 'tell' })).toEqual([])
        expect(issuesOf({ op: 'cancel', actionId: 'deploy' }, 'run.started')).toEqual([])
    })

    it('limits a card to 30 blocks', () => {
        expect(check(Array.from({ length: 31 }, () => ({ type: 'divider' })))).toEqual(['CARD-102 blocks'])
    })

    it('allows each button operation only on the events it belongs to', () => {
        expect(check([{ type: 'actions', items: [{ op: 'approve' }] }], 'release.ready')).toEqual([
            'CARD-107 blocks[0].items[0]'
        ])
        expect(
            check(
                [{ type: 'actions', items: [{ op: 'approve' }, { op: 'reject' }] }],
                'run.awaiting_approval'
            )
        ).toEqual([])
        expect(check([{ type: 'actions', items: [{ op: 'run' }] }], 'environment.frozen')).toEqual([
            'CARD-107 blocks[0].items[0]'
        ])
    })

    it('accepts a URL that is one value, or has its host written and values after it', () => {
        expect(check([{ type: 'image', url: '{{ release.fields.screenshot }}', alt: 'Screenshot' }])).toEqual(
            []
        )
        expect(
            check([
                {
                    type: 'links',
                    items: [
                        { label: 'Tag', url: 'https://github.com/acme/web/releases/tag/{{ release.tag }}' }
                    ]
                }
            ])
        ).toEqual([])
    })
})
