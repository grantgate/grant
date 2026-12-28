// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
import { describe, expect, it } from 'vitest'
import {
    actionsOf,
    changeOf,
    duplicated,
    inShownOrder,
    moved,
    namersUnread,
    referrers,
    summaryOf
} from './action-facts.ts'
import { keyOf, withKey } from './draft-document.ts'

const action = (id: string, over: Record<string, unknown> = {}) =>
    withKey(
        {
            id,
            label: id.toUpperCase(),
            availability: { releaseTypes: ['release'], environments: [] as string[] },
            executor: { kind: 'test.run', config: {} },
            ...over
        },
        `key-${id}`
    )
const ids = (items: ReadonlyArray<Record<string, unknown>> | null) => items?.map((item) => item.id)

describe('the list of actions', () => {
    it('is empty for a draft that has none, or holds something else there', () => {
        expect(actionsOf(undefined)).toEqual([])
        expect(actionsOf({})).toEqual([])
        expect(actionsOf({ actions: 'deploy' })).toEqual([])
        expect(actionsOf({ actions: [1] })).toEqual([])
    })

    it('is shown as publishing will order it: by `order`, or by the place in the list', () => {
        const list = [action('a', { order: 2 }), action('b'), action('c', { order: 1 }), action('d')]

        expect(ids(inShownOrder(list))).toEqual(['b', 'c', 'a', 'd'])
        expect(ids(list)).toEqual(['a', 'b', 'c', 'd'])
        // One just made among published ones is last, as it will be.
        const made = [action('x', { order: 0 }), action('y', { order: 1 }), action('z')]
        expect(ids(inShownOrder(made))).toEqual(['x', 'y', 'z'])
    })

    it('moves one a place up or down, and keeps what each is known by', () => {
        const list = [action('a'), action('b'), action('c')]
        const up = moved(list, 'key-c', -1)

        expect(ids(up)).toEqual(['a', 'c', 'b'])
        expect(up?.map(keyOf)).toEqual(['key-a', 'key-c', 'key-b'])
        expect(ids(moved(list, 'key-a', 1))).toEqual(['b', 'a', 'c'])
        expect(up?.[0]).toBe(list[0])
    })

    it('has the two trade their `order`, so that the move is there once published', () => {
        const list = [action('a', { order: 0 }), action('b', { order: 1, note: 'kept' }), action('c')]
        const after = moved(list, 'key-c', -1) as Array<Record<string, unknown>>

        expect(ids(inShownOrder(after))).toEqual(['a', 'c', 'b'])
        expect(after[1]).toMatchObject({ id: 'c', order: 1 })
        expect(after[2]).toMatchObject({ id: 'b', note: 'kept' })
        expect(after[2]).not.toHaveProperty('order')
        expect(after.map(keyOf)).toEqual(['key-a', 'key-c', 'key-b'])
        expect(after[0]).toBe(list[0])
    })

    it('swaps just the two as shown whatever their `order`s, and the move back undoes it', () => {
        const orders = [undefined, 0, 1, 2, 5]
        const moves = [
            [0, 1],
            [1, 1],
            [1, -1],
            [2, -1]
        ] as const

        for (const [x, y, z] of orders.flatMap((x) => orders.flatMap((y) => orders.map((z) => [x, y, z])))) {
            const list = [x, y, z].map((order, at) =>
                action(`${'abc'[at]}`, order === undefined ? {} : { order })
            )
            const shown = ids(inShownOrder(list)) as unknown[]

            for (const [from, by] of moves) {
                const key = `key-${shown[from]}`
                const after = moved(list, key, by) as Array<Record<string, unknown>>
                const wanted = shown.with(from, shown[from + by]).with(from + by, shown[from])

                expect(ids(inShownOrder(after))).toEqual(wanted)
                expect(moved(after, key, by === 1 ? -1 : 1)).toEqual(list)
            }
        }
    })

    it('marks nothing as changed after a move there and back', () => {
        const published = { actions: [action('a', { order: 0 }), action('b', { order: 1 })] }
        const list = [...published.actions, action('c')]
        const up = moved(list, 'key-c', -1) as Array<Record<string, unknown>>
        const back = moved(up, 'key-c', 1) as Array<Record<string, unknown>>

        expect(changeOf(up[2] as Record<string, unknown>, published)).toBe('changed')
        expect(back.map((each) => changeOf(each, published))).toEqual([null, null, 'new'])
    })

    it('does not move past either end, or one that is gone', () => {
        const list = [action('a'), action('b')]

        expect(moved(list, 'key-a', -1)).toBeNull()
        expect(moved(list, 'key-b', 1)).toBeNull()
        expect(moved(list, 'key-z', 1)).toBeNull()
    })

    it('copies one behind itself, with an id and a label of its own and no key yet', () => {
        const list = [action('a', { inputs: [withKey({ key: 'version' }, 'i1')], unknown: 1 }), action('b')]
        const after = duplicated(list, 'key-a')

        expect(ids(after)).toEqual(['a', 'a-copy', 'b'])
        const copy = after?.[1] as Record<string, unknown>
        expect(copy).toMatchObject({ label: 'A copy', unknown: 1, inputs: [{ key: 'version' }] })
        expect(keyOf(copy)).toBeUndefined()
        expect(keyOf((copy.inputs as unknown[])[0])).toBeUndefined()
        expect(duplicated(list, 'key-z')).toBeNull()
    })

    it('gives a copy no id that another has had, where those are named', () => {
        const list = [action('a')]

        expect(ids(duplicated(list, 'key-a', [{ id: 'a-copy' }, { id: 'a-copy-2' }]))).toEqual([
            'a',
            'a-copy-3'
        ])
    })

    it('finds a free id for a copy of a copy, within the length an id and a label may have', () => {
        const long = 'x'.repeat(40)
        const list = [action('a'), action('a-copy'), action(long, { label: 'y'.repeat(60) })]

        expect(ids(duplicated(list, 'key-a'))).toEqual(['a', 'a-copy-2', 'a-copy', long])
        const copy = duplicated(list, `key-${long}`)?.[3] as Record<string, string>
        expect(copy.id).toBe(`${'x'.repeat(35)}-copy`)
        expect(copy.label).toBe(`${'y'.repeat(55)} copy`)
    })

    it('cuts a label as the schema counts it, in UTF-16 units, without splitting a character', () => {
        const rockets = action('a', { label: '\u{1F680}'.repeat(30) })
        const label = String(duplicated([rockets], 'key-a')?.[1]?.label)

        expect(label).toBe(`${'\u{1F680}'.repeat(27)} copy`)
        expect(label.length).toBeLessThanOrEqual(60)
        const spaced = action('a', { label: `${'y'.repeat(54)} and more` })
        expect(duplicated([spaced], 'key-a')?.[1]?.label).toBe(`${'y'.repeat(54)} copy`)
    })
})

describe('what refers to an action', () => {
    const document = {
        rules: [
            { id: 'r1', name: 'Recommend it', then: { recommend: 'deploy' } },
            { id: 'r2', then: { warn: ['other'], disable: ['deploy'] } },
            { id: 'r3', name: 'Hide it', then: { hide: ['deploy'], requireApproval: ['deploy'] } },
            { id: 'r4', name: 'Another', then: { recommend: 'other', warn: ['deploy-2'] } }
        ],
        cards: [
            {
                event: 'release.published',
                channel: 'ship',
                blocks: [{ type: 'columns', blocks: [{ type: 'actions', items: [{ actionId: 'deploy' }] }] }]
            },
            { event: 'run.finished', blocks: [{ type: 'actions', items: 'auto' }] },
            { event: 'run.started', channel: null, blocks: [{ type: 'actions', items: [{ actionId: 'x' }] }] }
        ],
        routing: [
            { id: 'a', name: 'Deploys', when: "event.action.id == 'deploy'", channels: ['ship'] },
            { id: 'b', when: '"deploy" != event.action.id', channels: ['ship'] },
            { id: 'c', when: "event.action.id in ['other', 'deploy']", channels: ['ship'] },
            { id: 'f', when: "event.action['id'] == 'deploy'", channels: ['ship'] },
            { id: 'g', when: 'event.action["id"] in ["deploy"]', channels: ['ship'] },
            { id: 'h', when: "'deploy' == event.action['id']", channels: ['ship'] },
            { id: 'd', when: "release.type == 'deploy' && event.action.id == 'other'", channels: ['ship'] },
            { id: 'e', when: "event.action.id == 'deploy-2'", channels: ['ship'] },
            { id: 'i', when: "'id' in event.action && event.action.label == 'deploy'", channels: ['ship'] }
        ]
    }

    it('names each rule, card and notification route that does', () => {
        expect(referrers(document, 'deploy')).toEqual([
            { kind: 'rule', name: 'Recommend it' },
            { kind: 'rule', name: 'r2' },
            { kind: 'rule', name: 'Hide it' },
            {
                kind: 'card',
                name: '',
                event: 'release.published',
                channel: 'ship',
                types: []
            },
            { kind: 'route', name: 'Deploys' },
            { kind: 'route', name: 'b' },
            { kind: 'route', name: 'c' },
            { kind: 'route', name: 'f' },
            { kind: 'route', name: 'g' },
            { kind: 'route', name: 'h' }
        ])
    })

    it('reads an id as it is written, whatever a pattern would make of it', () => {
        const routing = [
            { id: 'r', when: "event.action.id == 'deploy(prod'" },
            { id: 's', when: "event.action.id == 'deployXprod'" }
        ]

        expect(referrers({ routing }, 'deploy(prod')).toEqual([{ kind: 'route', name: 'r' }])
        expect(referrers({ routing }, 'deploy.prod')).toEqual([])
        expect(() => referrers({ routing }, 'a[b\\c*+?{')).not.toThrow()
    })

    it('tells two cards of one event and channel apart by their release types', () => {
        const card = (releaseTypes: string[]) => ({
            event: 'release.published',
            channel: 'ship',
            releaseTypes,
            blocks: [{ type: 'actions', items: [{ actionId: 'deploy' }] }]
        })

        expect(referrers({ cards: [card(['release']), card(['hotfix', 'beta'])] }, 'deploy')).toEqual([
            {
                kind: 'card',
                name: '',
                event: 'release.published',
                channel: 'ship',
                types: ['release']
            },
            {
                kind: 'card',
                name: '',
                event: 'release.published',
                channel: 'ship',
                types: ['hotfix', 'beta']
            }
        ])
    })

    it('finds nothing for an action nothing names, in a draft of any shape', () => {
        expect(referrers(document, 'unused')).toEqual([])
        expect(referrers(undefined, 'deploy')).toEqual([])
        expect(referrers({ rules: {}, cards: [null], routing: [{ when: 3 }] }, 'deploy')).toEqual([])
    })

    it('has all of it read where each list is one, or is not there', () => {
        expect(namersUnread(document)).toEqual([])
        expect(namersUnread(undefined)).toEqual([])
        expect(namersUnread({ rules: [{ id: 'r' }], cards: [], routing: [] })).toEqual([])
    })

    it.each([
        ['rules that are no list', { rules: {} }, ['rules']],
        ['a rule that is none', { rules: [null] }, ['rules']],
        ['what a rule does, written as something else', { rules: [{ then: 'deploy' }] }, ['rules']],
        ['one outcome written as something else', { rules: [{ then: { warn: 'deploy' } }] }, ['rules']],
        ['cards that are no list', { cards: 'all' }, ['cards']],
        ['a route that is none', { routing: [1] }, ['routes']],
        ['a route whose condition is no text', { routing: [{ when: 3 }] }, ['routes']],
        ['several of them', { rules: 1, routing: 2 }, ['rules', 'routes']]
    ])('says what may name it where there are %s', (_, odd, lists) => {
        expect(namersUnread(odd)).toEqual(lists)
    })
})

describe('what an action does, in a line', () => {
    const document = {
        environments: [
            { id: 'dev', name: 'Development', color: 'cyan' },
            { id: 'staging', name: 'Staging', color: 'yellow', policies: { approvals: { required: 1 } } },
            { id: 'production', name: 'Production', color: 'orange', protected: true }
        ]
    }
    const executors = new Map([
        [
            'test.run',
            {
                name: 'Test run',
                settings: [
                    { key: 'repo', type: 'text', required: true, fromSource: { kind: 'github' } },
                    { key: 'note', type: 'text', multiline: true },
                    { key: 'path', type: 'text' },
                    { key: 'workflow', type: 'text', required: true }
                ]
            }
        ]
    ])
    const on = (environments: string[], over: Record<string, unknown> = {}) =>
        summaryOf(
            action('a', { availability: { releaseTypes: ['release'], environments }, ...over }),
            document,
            executors
        )
    const run = (config: Record<string, unknown>) => ({ executor: { kind: 'test.run', config } })

    it('says where it runs, in the order of the environments, and what runs there', () => {
        const said = on(['production', 'dev'], run({ repo: 'acme/web', path: '/x', workflow: 'deploy.yml' }))

        expect(said.places).toEqual([
            { id: 'dev', name: 'Development', color: 'cyan', protected: false },
            { id: 'production', name: 'Production', color: 'orange', protected: true }
        ])
        expect(said.runs).toEqual({ name: 'Test run', kind: 'test.run', value: 'deploy.yml' })
    })

    it('shows the first setting that says something when the required one does not', () => {
        expect(on([], run({ note: 'long', path: '/deployments' })).runs.value).toBe('/deployments')
        expect(on([], run({ repo: 'acme/web' })).runs.value).toBeUndefined()
        expect(on([], { executor: { kind: 'other.kind' } }).runs).toEqual({
            name: 'other.kind',
            kind: 'other.kind'
        })
        expect(on([], { executor: undefined }).runs).toEqual({ name: undefined })
    })

    it('keeps an environment that is chosen and not there, to be named', () => {
        const said = on(['dev', 'staging-eu'])

        expect(said.places.map((place) => place.id)).toEqual(['dev'])
        expect(said.missing).toEqual(['staging-eu'])
        expect(on(['dev']).missing).toEqual([])
    })

    it('says that a rule may ask for more, where one names the action for that', () => {
        const rules = (then: Record<string, unknown>) =>
            summaryOf(
                action('a', { availability: { environments: ['dev'] } }),
                { ...document, rules: [{ id: 'r', then }] },
                executors
            ).alsoKeys

        expect(rules({ warn: ['a'] })).toEqual(['rule'])
        expect(rules({ requireApproval: ['a'] })).toEqual(['rule'])
        expect(rules({ recommend: 'a', disable: ['a'], hide: ['a'] })).toEqual([])
        expect(rules({ warn: ['other'] })).toEqual([])
    })

    it('says that business hours may ask for more, where they ask for an approval nothing else does', () => {
        const hours = (outside: string, over: Record<string, unknown> = {}) => {
            const env = { id: 'dev', name: 'Development', policies: { businessHours: { outside } } }

            return summaryOf(
                action('a', { availability: { environments: ['dev'] }, ...over }),
                { environments: [env] },
                executors
            ).alsoKeys
        }

        expect(hours('require_approval')).toEqual(['hours'])
        expect(hours('block')).toEqual([])
        expect(hours('require_approval', { guards: { approvals: { required: 1 } } })).toEqual([])
    })

    it('says nothing has to be confirmed or approved where that is so', () => {
        expect(on(['dev']).beforeAsks).toEqual([])
        expect(on([]).beforeAsks).toEqual([])
    })

    it('says what a protected environment asks for, and where', () => {
        expect(on(['production']).beforeAsks).toEqual([
            { confirm: 'dialog', passkey: true, approvals: 1, on: null }
        ])
        expect(on(['dev', 'staging', 'production']).beforeAsks).toEqual([
            { confirm: null, passkey: false, approvals: 1, on: ['Staging'] },
            { confirm: 'dialog', passkey: true, approvals: 1, on: ['Production'] }
        ])
    })

    it('adds what the action itself asks for, typed where the server would ask it typed', () => {
        const guards = { confirm: 'dialog', approvals: { required: 2 }, stepUp: true }

        expect(on(['dev'], { guards }).beforeAsks).toEqual([
            { confirm: 'dialog', passkey: true, approvals: 2, on: null }
        ])
        expect(on(['dev'], { guards: { confirm: 'typed' } }).beforeAsks).toEqual([
            { confirm: 'typed', passkey: false, approvals: 0, on: null }
        ])
        expect(on(['production'], { style: 'danger' }).beforeAsks).toEqual([
            { confirm: 'typed', passkey: true, approvals: 1, on: null }
        ])
        expect(on(['dev'], { style: 'danger' }).beforeAsks).toEqual([])
    })
})

describe('what differs from what is published', () => {
    const published = { actions: [{ id: 'a', label: 'A', order: 1 }] }

    it('marks an action as new or changed, and leaves the others unmarked', () => {
        expect(changeOf(withKey({ id: 'a', order: 1, label: 'A' }, 'k'), published)).toBeNull()
        expect(changeOf(withKey({ id: 'a', label: 'B' }, 'k'), published)).toBe('changed')
        expect(changeOf(withKey({ id: 'b', label: 'B' }, 'k'), published)).toBe('new')
    })

    it('marks nothing before the first publish', () => {
        expect(changeOf(withKey({ id: 'a' }, 'k'), undefined)).toBeNull()
    })
})
