// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// What the Cards page says of a project's cards, held against what the server does with them.
import { defaultCards } from '@grantgate/card-model'
import { parseConfig, RELEASE_STATUSES, RUN_STATUSES, validateReferences } from '@grantgate/config-model'
import { releaseCardEvent, routeEvent, runCardPlacements, selectCardTemplate } from '@grantgate/core'
import { describe, expect, it } from 'vitest'
import {
    canPost,
    cardFor,
    cardInForce,
    channelName,
    notPosted,
    POSTED_EVENTS,
    reachOf,
    scopeOf,
    scopesToWrite
} from './card-facts.ts'
import { starterDocument } from './draft-data.ts'

type Config = Parameters<typeof selectCardTemplate>[0]
type Channel = Parameters<typeof selectCardTemplate>[2]

describe('the events a card is posted for', () => {
    it('are those a release or a run can put on one, and no other', () => {
        const posted = new Set<string>()
        for (const status of RELEASE_STATUSES) {
            const event = releaseCardEvent(status)
            if (event) posted.add(event)
        }
        for (const status of RUN_STATUSES) {
            for (const sent of [true, false]) {
                for (const approvalsRequired of [0, 1]) {
                    for (const each of runCardPlacements({ status, sent, approvalsRequired })) {
                        posted.add(each.event)
                    }
                }
            }
        }

        expect([...posted].sort()).toEqual([...POSTED_EVENTS].sort())
    })
})

describe('the card in force', () => {
    const scopes = [null, 'a', 'b'].flatMap((channel) =>
        [[], ['x'], ['y'], ['x', 'y']].map((releaseTypes) => ({ channel, releaseTypes }))
    )
    const card = (scope: (typeof scopes)[number], at: number, event = 'release.ready') => ({
        event,
        ...scope,
        updateMode: 'new' as const,
        blocks: [{ type: 'text', text: `#${at}` }]
    })

    /** Each way of having up to three of them, in either order, beside one of another event. */
    function* lists() {
        const all = scopes.map((scope, at) => card(scope, at))
        const other = card({ channel: 'a', releaseTypes: ['x'] }, 99, 'run.finished')

        for (let i = 0; i < all.length; i++) {
            for (let j = i; j < all.length; j++) {
                for (let k = j; k < all.length; k++) {
                    const some = [...new Set([i, j, k])].map((at) => all[at] as ReturnType<typeof card>)
                    yield [other, ...some]
                    yield [...some].reverse()
                }
            }
        }
    }

    it('is the one the server takes, whatever cards there are', () => {
        let asked = 0

        for (const cards of lists()) {
            for (const channel of ['a', 'b', 'c', null]) {
                for (const type of ['x', 'y', 'z', null]) {
                    const server = selectCardTemplate(
                        { cards } as unknown as Config,
                        'release.ready',
                        { id: channel ?? 'none', locale: 'en' } as Channel,
                        type
                    )
                    const here = cardInForce(cards, 'release.ready', channel, type)
                    // Grant's own holds a header, which none of these does.
                    const own = server.blocks[0]?.type === 'text' ? server.blocks : undefined

                    if (JSON.stringify(here?.blocks) !== JSON.stringify(own)) {
                        expect({ cards, channel, type, here }).toEqual({ cards, channel, type, here: own })
                    }
                    asked++
                }
            }
        }

        expect(asked).toBeGreaterThan(5000)
    })

    it('reads a card that leaves out its channel and types as publishing does', () => {
        const starter = starterDocument(1, { slug: 'web', name: 'Web' })
        const written = [{ event: 'release.ready', blocks: [{ type: 'divider' }] }]
        const { config } = parseConfig({ ...starter, cards: written })

        expect(
            selectCardTemplate(config as Config, 'release.ready', { id: 'a' } as Channel, 'x').blocks
        ).toEqual(written[0]?.blocks)
        expect(cardInForce(written, 'release.ready', 'a', 'x')).toBe(written[0])
    })

    it('never takes a card whose channel or types are written as something else', () => {
        const odd = [
            { event: 'release.ready', channel: 7 },
            { event: 'release.ready', channel: { toString: 1 } },
            { event: 'release.ready', releaseTypes: 'x' },
            { event: 'release.ready', releaseTypes: [1] },
            { event: 'release.ready', releaseTypes: { length: 0 } }
        ]

        for (const each of odd) {
            expect(scopeOf(each)).toBeUndefined()
            expect(cardInForce([each], 'release.ready', null, 'x')).toBeUndefined()
        }
    })
})

describe('a channel', () => {
    it('takes a card only as Google Chat through a connection', () => {
        expect(canPost({ kind: 'google_chat', connection: 'conn:chat' })).toBe(true)
        expect(canPost({ kind: 'google_chat' })).toBe(false)
        expect(canPost({ kind: 'google_chat', connection: '' })).toBe(false)
        expect(canPost({ kind: 'google_chat', connection: { toString: 1 } })).toBe(false)
        expect(canPost({ kind: 'slack', connection: 'conn:slack' })).toBe(false)
    })

    it('is called by its name, else its id, and by nothing that is no text', () => {
        expect(channelName({ id: 'ops', name: 'Operations' })).toBe('Operations')
        expect(channelName({ id: 'ops', name: { toString: 1 } })).toBe('ops')
        expect(channelName({ id: 7 })).toBe('')
    })
})

describe('a card Grant does not post', () => {
    it('is one for another event, or for none it knows', () => {
        const cards = [
            { event: 'release.ready' },
            { event: 'environment.frozen' },
            { event: 'release.gone' },
            {}
        ]

        expect(notPosted(cards)).toEqual(cards.slice(1))
    })
})

describe('a card that can be written', () => {
    const starter = starterDocument(1, { slug: 'web', name: 'Web' })
    const scopes = [null, 'a'].flatMap((channel) => [[], ['x'], ['y']].map((types) => ({ channel, types })))
    const written = scopes.map((scope) => cardFor('release.ready', scope, 'en'))
    /** Whether publishing refuses the cards for two that are written for the same. */
    const overlapping = (cards: unknown[]) => {
        const { config, issues } = parseConfig({ ...starter, cards })
        if (!config) throw new Error(issues.map((issue) => issue.message).join())

        return validateReferences(config).some((issue) => issue.code === 'CFG-213')
    }

    it('is one publishing takes beside the others, and one that would be used here', () => {
        let offered = 0

        for (let have = 0; have < 1 << written.length; have++) {
            const cards = written.filter((_, at) => have & (1 << at))

            for (const channel of ['a', null]) {
                for (const type of ['x', null]) {
                    const found = scopesToWrite(cards, 'release.ready', channel, type)

                    for (const scope of scopes) {
                        const card = cardFor('release.ready', scope, 'en')
                        // For here, not taken, and ahead of all there is.
                        const fits =
                            (scope.channel === null || scope.channel === channel) &&
                            (scope.types.length === 0 || scope.types[0] === type) &&
                            !overlapping([...cards, card]) &&
                            cardInForce([...cards, card], 'release.ready', channel, type) === card
                        const listed = found.some((each) => JSON.stringify(each) === JSON.stringify(scope))

                        if (listed !== fits) expect({ cards, channel, type, scope, listed }).toBe(fits)
                        offered += listed ? 1 : 0
                    }
                }
            }
        }

        expect(offered).toBeGreaterThan(100)
    })

    it('counts a card for two release types as taking each of them', () => {
        const both = cardFor('release.ready', { channel: null, types: ['x', 'y'] }, 'en')

        expect(scopesToWrite([both], 'release.ready', null, 'x')).toEqual([])
        expect(overlapping([both, cardFor('release.ready', { channel: null, types: ['x'] }, 'en')])).toBe(
            true
        )
    })

    it('is a copy of Grant’s own, with nothing written that is left out', () => {
        const card = cardFor('run.started', { channel: null, types: [] }, 'th')

        expect(card).toEqual({ event: 'run.started', blocks: defaultCards('th')['run.started'].blocks })
        expect(card.blocks).not.toBe(defaultCards('th')['run.started'].blocks)
    })
})

describe('how a channel comes to be sent anything', () => {
    const starter = starterDocument(1, { slug: 'web', name: 'Web' })
    const channel = (id: string) => ({
        id,
        name: id,
        kind: 'google_chat',
        connection: '0c3a1f10-0000-4000-8000-000000000001',
        target: 'spaces/A'
    })
    const document = {
        ...starter,
        project: { ...starter.project, defaultChannel: 'main' },
        channels: ['main', 'routed', 'told', 'alone'].map(channel),
        routing: [{ id: 'r', when: 'event.type == "release.ready"', channels: ['routed'] }],
        actions: [
            {
                id: 'deploy',
                label: 'Deploy',
                availability: { releaseTypes: ['release'] },
                executor: { kind: 'manual.checklist' },
                notify: [{ events: ['run.started'], channels: ['told'] }]
            }
        ]
    }

    it('is by default, by name, or not at all', () => {
        const reach = (id: string, from: unknown = document) => reachOf(from, id, 'run.started', 'web')

        expect(['main', 'routed', 'told', 'alone'].map((id) => reach(id))).toEqual([
            'default',
            'named',
            'named',
            'nothing'
        ])
        expect(reach('')).toBeUndefined()
        expect(reach('alone', { ...document, routing: 'all' })).toBeUndefined()
        expect(reach('alone', { ...document, actions: 'none' })).toBeUndefined()
        expect(reach('alone', {})).toBe('nothing')
        // An action names a channel for the messages of its runs that it lists, and no other.
        for (const event of ['release.ready', 'release.failed', 'run.awaiting_approval'] as const) {
            expect(reachOf(document, 'told', event, 'web')).toBe('other')
        }
        expect(reachOf(document, 'routed', 'release.ready', 'web')).toBe('named')
    })

    it('has the end of a run reach a channel told of its start, where that message is edited', () => {
        const ends = (more: object) => reachOf({ ...document, ...more }, 'told', 'run.finished', 'web')
        const written = (event: string, updateMode: string, releaseTypes: string[] = []) => ({
            cards: [{ event, releaseTypes, updateMode, blocks: [] }]
        })

        expect(ends({})).toBe('named')
        for (const event of ['run.started', 'run.finished']) {
            expect(ends(written(event, 'thread'))).toBe('other')
            expect(ends(written(event, 'new'))).toBe('other')
            expect(ends(written(event, 'in_place'))).toBe('named')
            expect(ends(written(event, 'new', ['mobile']))).toBe('named')
        }
        expect(ends({ channels: [{ id: 'told', mode: 'webhook' }] })).toBe('other')
    })

    it('agrees with where the server’s routes send an event', () => {
        const config = parseConfig(document).config as Config
        const sent = (type: string) =>
            routeEvent(config, { event: { type }, project: {}, now: new Date(0) }).channels.map((c) => c.id)

        expect(sent('release.ready')).toEqual(['routed'])
        expect(sent('release.failed')).toEqual(['main'])
        for (const type of POSTED_EVENTS) expect(sent(type)).not.toContain('alone')
    })
})
