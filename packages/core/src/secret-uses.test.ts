// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Who reads a secret, and whether that reaches a protected environment.

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: templates and placeholders are what is read

import { SCHEMA_VERSION } from '@grantgate/config-model'
import { parseTemplate } from '@grantgate/expression'
import { describe, expect, it, vi } from 'vitest'
import { secretReads, secretUse } from './secret-uses.ts'

vi.mock('@grantgate/expression', async (original) => {
    const real = await original<typeof import('@grantgate/expression')>()

    return { ...real, parseTemplate: vi.fn(real.parseTemplate) }
})

const HERE = '0193d1f2-7a00-7000-8000-00000000000a'
const OTHER = '0193d1f2-7a00-7000-8000-00000000000b'

const action = (over: { environments?: string[]; connection?: string | null; config?: object } = {}) => ({
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['web'], environments: over.environments ?? ['production'] },
    executor: {
        kind: 'http.request',
        ...(over.connection !== null && { connection: over.connection ?? HERE }),
        config: over.config ?? { auth: { type: 'bearer', secret: '{{ secrets.API_TOKEN }}' } }
    }
})

const document = (actions: object[] = [action()], protectedProduction = true) => ({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web' },
    environments: [
        { id: 'production', name: 'Production', protected: protectedProduction },
        { id: 'staging', name: 'Staging' }
    ],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ],
    actions
})

const use = (documents: unknown[], name = 'API_TOKEN', connection = HERE) =>
    secretUse(documents, connection, name)

const guarded = { read: true, protected: true }
const open = { read: true, protected: false }
const unread = { read: false, protected: false }

describe('what actions read of a secret', () => {
    it.each<[string, object]>([
        ['auth.secret', { auth: { type: 'bearer', secret: '{{ secrets.API_TOKEN }}' } }],
        [
            'auth.username',
            { auth: { type: 'basic', username: '{{secrets.API_TOKEN}}', secret: '{{ secrets.P }}' } }
        ],
        [
            'a header, between other text',
            { headers: { 'X-Key': 'Key {{ actor.name }} {{ secrets.API_TOKEN }}' } }
        ],
        ['a setting that a run would refuse', { path: '/{{ secrets.API_TOKEN }}' }],
        ['a template that cannot be read', { headers: { 'X-Key': '{{ secrets.API_TOKEN | ' } }]
    ])('finds it in %s', (_where, config) => {
        expect(use([document([action({ config })])])).toEqual(guarded)
    })

    it.each<[string, object]>([
        ['another name', { headers: { 'X-Key': '{{ secrets.API_TOKEN_2 }}' } }],
        ['braces written as text', { headers: { 'X-Key': '\\{{ secrets.API_TOKEN }}' } }],
        ['the name outside braces', { headers: { 'X-Key': 'secrets.API_TOKEN' } }],
        ['a broken template that speaks of no secret', { headers: { 'X-Key': '{{ actor.name' } }]
    ])('finds none in %s', (_where, config) => {
        expect(use([document([action({ config })])])).toEqual(unread)
    })

    it('counts an action only through its connection, or one that may still be this one', () => {
        expect(use([document()], 'API_TOKEN', OTHER)).toEqual(unread)
        expect(use([document()], 'API_TOKEN', HERE.toUpperCase())).toEqual(guarded)
        expect(use([document([action({ connection: null })])], 'API_TOKEN', OTHER)).toEqual(guarded)
        expect(use([document([action({ connection: '${CONNECTION_HTTP}' })])], 'API_TOKEN', OTHER)).toEqual(
            guarded
        )
    })

    it('is protected only when a reading action is there for a protected environment', () => {
        expect(use([document([action({ environments: ['staging'] })])])).toEqual(open)
        expect(use([document([action({ environments: [] })])])).toEqual(open)
        expect(use([document([action()], false)])).toEqual(open)
        expect(use([document([action({ environments: ['staging', 'production'] })])])).toEqual(guarded)
        expect(use([document([])])).toEqual(unread)
        expect(use([])).toEqual(unread)
    })

    it('takes the documents together, so that a draft cannot unprotect what is published', () => {
        const published = document()

        // The draft takes the protection away, or points the published action elsewhere.
        expect(use([published, document([action()], false)])).toEqual(guarded)
        expect(use([published, document([])])).toEqual(guarded)
        // A draft's action for an environment only the published document protects.
        expect(use([document([], false), document([action()], false)])).toEqual(open)
        expect(use([document([]), document([action()], false)])).toEqual(guarded)
    })

    it('takes a document it cannot read for one that reads it in a protected environment', () => {
        for (const broken of [null, 'text', {}, { ...document(), actions: {} }]) {
            expect(use([document([]), broken])).toEqual(guarded)
        }
    })
})

describe('the places an action reads at', () => {
    it('are each connection and name once, and none of a connection not yet chosen', () => {
        const headers = { 'X-Key': '{{ secrets.API_TOKEN }} {{ secrets.OTHER }}' }
        const named = (id: string, over?: Parameters<typeof action>[0]) => ({ ...action(over), id })
        const { places } = secretReads([
            document([named('one'), named('two', { config: { headers } })]),
            document([
                named('one', { connection: OTHER }),
                named('two', { connection: '${CONNECTION_HTTP}' }),
                named('three', { connection: null })
            ]),
            'not a document'
        ])

        expect(places).toEqual([
            { connectionId: HERE, name: 'API_TOKEN' },
            { connectionId: HERE, name: 'OTHER' },
            { connectionId: OTHER, name: 'API_TOKEN' }
        ])
    })

    it('reads each action’s settings once, however many places are asked about', () => {
        const actions = Array.from({ length: 20 }, (_, index) => ({ ...action(), id: `a-${index}` }))
        vi.mocked(parseTemplate).mockClear()
        const reads = secretReads([document(actions)])
        const once = vi.mocked(parseTemplate).mock.calls.length

        expect(once).toBe(actions.length)
        for (let asked = 0; asked < 100; asked += 1) {
            expect(reads.of(HERE, `NAME_${asked}`)).toEqual(unread)
        }
        expect(reads.of(HERE, 'API_TOKEN')).toEqual(guarded)
        expect(vi.mocked(parseTemplate).mock.calls.length).toBe(once)
    })

    it('asks as little of many actions as of one', () => {
        const lookups = (actions: number) => {
            const reads = secretReads([
                document(Array.from({ length: actions }, (_, index) => ({ ...action(), id: `a-${index}` })))
            ])
            const has = vi.spyOn(Set.prototype, 'has')
            const get = vi.spyOn(Map.prototype, 'get')
            try {
                reads.of(HERE, 'API_TOKEN')
                reads.of(HERE, 'NONE')

                return has.mock.calls.length + get.mock.calls.length
            } finally {
                has.mockRestore()
                get.mockRestore()
            }
        }

        expect(lookups(50)).toBe(lookups(1))
    })
})

describe('the address a webhook channel reads', () => {
    const channel = (over: object = {}) => ({
        id: 'releases',
        name: 'Releases',
        kind: 'google_chat',
        mode: 'webhook',
        connection: HERE,
        target: 'ROOM_HOOK',
        ...over
    })
    const posting = (channels: object[] = [channel()], protectedProduction = true) => ({
        ...document([], protectedProduction),
        channels
    })
    const posts = (documents: unknown[], name = 'ROOM_HOOK', connection = HERE) =>
        secretReads(documents).channelOf(connection, name)

    it('is read through the channel’s connection, apart from what actions read', () => {
        expect(posts([posting()])).toEqual(guarded)
        expect(posts([posting()], 'ROOM_HOOK', HERE.toUpperCase())).toEqual(guarded)
        expect(posts([posting()], 'ROOM_HOOK', OTHER)).toEqual(unread)
        expect(posts([posting()], 'OTHER_HOOK')).toEqual(unread)
        expect(posts([posting([channel({ target: '  ROOM_HOOK ' })])])).toEqual(guarded)
        // What is said of actions is as it was.
        expect(use([posting()], 'ROOM_HOOK')).toEqual(unread)
        expect(secretReads([document()]).channelOf(HERE, 'API_TOKEN')).toEqual(unread)
        expect(secretReads([posting()]).places).toEqual([])
    })

    it('is protected while any environment of the documents together is', () => {
        expect(posts([posting([channel()], false)])).toEqual(open)
        expect(posts([posting([channel()], false), posting([], true)])).toEqual(guarded)
        // Nothing reads the name, so nothing protects it.
        expect(posts([posting([])])).toEqual(unread)
    })

    it.each<[string, object]>([
        ['posts as the app', { mode: 'app', target: 'ROOM_HOOK' }],
        ['names no mode, which is the app’s', { mode: undefined }],
        ['names a space, not a secret', { target: 'spaces/AAAA' }],
        ['holds the URL itself', { target: 'https://chat.googleapis.com/v1/spaces/A/messages' }],
        ['waits for an import to name it', { target: '${ROOM_HOOK}' }],
        ['is email, whose target is addresses', { kind: 'email' }]
    ])('is none where the channel %s', (_why, over) => {
        const reads = secretReads([posting([channel(over)])])

        expect(reads.channelOf(HERE, 'ROOM_HOOK')).toEqual(unread)
        expect(reads.channelPlaces).toEqual([])
    })

    it('may be any connection’s while an import is yet to fill the channel’s in', () => {
        const reads = secretReads([posting([channel({ connection: '${CONNECTION_CHAT}' })])])

        expect(reads.channelOf(OTHER, 'ROOM_HOOK')).toEqual(guarded)
        expect(reads.channelPlaces).toEqual([])
    })

    it('is no connection’s where the channel has none: it gets no cards', () => {
        const reads = secretReads([posting([channel({ connection: undefined })])])

        expect(reads.channelOf(HERE, 'ROOM_HOOK')).toEqual(unread)
        expect(reads.channelPlaces).toEqual([])
    })

    it('is each connection and name once', () => {
        const { channelPlaces } = secretReads([
            posting([channel(), channel({ id: 'second' })]),
            posting([channel({ connection: OTHER })])
        ])

        expect(channelPlaces).toEqual([
            { connectionId: HERE, name: 'ROOM_HOOK' },
            { connectionId: OTHER, name: 'ROOM_HOOK' }
        ])
    })

    it('is read and protected where a document cannot be read', () => {
        expect(posts([posting([]), 'not a document'])).toEqual(guarded)
    })
})
