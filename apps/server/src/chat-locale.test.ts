// SPDX-License-Identifier: Apache-2.0
import { SCHEMA_VERSION } from '@grantgate/config-model'
import { createTestClock } from '@grantgate/connector-sdk/testing'
import { describe, expect, it, vi } from 'vitest'
import { type ChannelReads, spaceLocales } from './chat-locale.ts'
import { releaseType, ship } from './link.fixtures.ts'

const CONNECTION = { id: '0193d1f2-0000-7000-8000-00000000000c', orgId: 'org' }
const SPACE = 'spaces/AAAA'
const NOW = new Date('2026-12-10T10:00:00Z')

const channel = (id: string, locale: 'en' | 'th') => ({
    id,
    kind: 'google_chat',
    connection: CONNECTION.id,
    target: SPACE,
    locale
})

/** A published configuration whose default channel is to the space, in this language. */
const posting = (locale: 'en' | 'th', more: object = {}) => ({
    document: {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web', defaultChannel: 'team' },
        environments: [
            { id: 'staging', name: 'Staging' },
            { id: 'production', name: 'Production' }
        ],
        releaseTypes: [releaseType],
        actions: [ship],
        rules: [],
        channels: [channel('team', locale)],
        ...more
    }
})

/** A promise, and what ends it. */
function later<T>() {
    let end: (value: T) => void = () => {}
    const promise = new Promise<T>((resolve) => {
        end = resolve
    })

    return { promise, end }
}

/** A store whose space has these projects, of which the connection takes those in `limit`. */
function stored(projects: Record<string, ReturnType<typeof posting>>, limit?: string[]) {
    const store = {
        listProjectsByChannel: vi.fn(async () => Object.keys(projects).map((id) => ({ id }))),
        getConnection: vi.fn(async () => ({ projectIds: limit ?? null, protectedOnly: false })),
        getPublished: vi.fn(async (id: string) => projects[id])
    }

    return { store, reads: store as unknown as ChannelReads }
}

const signal = () => new AbortController().signal

describe('the language of a space', () => {
    it('is that of the projects that may use the connection, whatever a shut-out one says', async () => {
        const clock = createTestClock(NOW)
        const projects = { mine: posting('th'), shut: posting('en') }

        expect(await spaceLocales(stored(projects).reads, clock).of(CONNECTION, SPACE, signal())).toBe('en')
        expect(
            await spaceLocales(stored(projects, ['mine']).reads, clock).of(CONNECTION, SPACE, signal())
        ).toBe('th')
        expect(
            await spaceLocales(stored(projects, ['other']).reads, clock).of(CONNECTION, SPACE, signal())
        ).toBe('en')
    })

    it.each<[string, object]>([
        ['nothing routes to', {}],
        ['a route posts to', { routing: [{ id: 'news', channels: ['other'] }] }],
        ['an action notifies', { actions: [{ ...ship, notify: [{ on: ['failed'], channels: ['other'] }] }] }]
    ])('decides with a second channel only when cards go to it: %s it', async (used, more) => {
        const two = posting('th', { channels: [channel('team', 'th'), channel('other', 'en')], ...more })
        const spaces = spaceLocales(stored({ web: two }).reads, createTestClock(NOW))

        expect(await spaces.of(CONNECTION, SPACE, signal())).toBe(used === 'nothing routes to' ? 'th' : 'en')
    })

    it('is kept a minute for each space, and read again then', async () => {
        const clock = createTestClock(NOW)
        const { store, reads } = stored({ web: posting('th') })
        const spaces = spaceLocales(reads, clock)

        expect(spaces.kept(CONNECTION, SPACE)).toBe('en')
        expect(store.listProjectsByChannel).not.toHaveBeenCalled()
        expect(await spaces.of(CONNECTION, SPACE, signal())).toBe('th')
        clock.advance(59_999)
        expect(await spaces.of(CONNECTION, SPACE, signal())).toBe('th')
        expect(spaces.kept(CONNECTION, SPACE)).toBe('th')
        expect(store.listProjectsByChannel).toHaveBeenCalledTimes(1)

        // Another space, or the same of another connection or organization, is not that one.
        expect(spaces.kept(CONNECTION, 'spaces/BBBB')).toBe('en')
        expect(spaces.kept({ ...CONNECTION, id: 'another' }, SPACE)).toBe('en')
        expect(spaces.kept({ ...CONNECTION, orgId: 'theirs' }, SPACE)).toBe('en')

        clock.advance(1)
        expect(spaces.kept(CONNECTION, SPACE)).toBe('en')
        expect(await spaces.of(CONNECTION, SPACE, signal())).toBe('th')
        expect(store.listProjectsByChannel).toHaveBeenCalledTimes(2)
    })

    it('is kept of so many spaces at most, the one read longest ago let go', async () => {
        const { store, reads } = stored({})
        const spaces = spaceLocales(reads, createTestClock(NOW))

        for (let n = 0; n <= 1000; n++) await spaces.of(CONNECTION, `spaces/${n}`, signal())

        await spaces.of(CONNECTION, 'spaces/1', signal())
        expect(store.listProjectsByChannel).toHaveBeenCalledTimes(1001)
        await spaces.of(CONNECTION, 'spaces/0', signal())
        expect(store.listProjectsByChannel).toHaveBeenCalledTimes(1002)
    })

    it.each<[string, () => Promise<never>]>([
        ['a store that fails', async () => Promise.reject(new Error('The database is away.'))],
        ['a store that does not answer', () => new Promise<never>(() => {})]
    ])('is English with %s, and is asked again the next time', async (_, broken) => {
        const { store, reads } = stored({ web: posting('th') })
        const spaces = spaceLocales(reads, createTestClock(NOW), 10)
        store.listProjectsByChannel.mockImplementationOnce(broken)

        expect(await spaces.of(CONNECTION, SPACE, signal())).toBe('en')
        expect(await spaces.of(CONNECTION, SPACE, signal())).toBe('th')
    })

    it('is read once for all who ask at the same time', async () => {
        const { store, reads } = stored({ web: posting('th') })
        const spaces = spaceLocales(reads, createTestClock(NOW))
        const asked = () => spaces.of(CONNECTION, SPACE, signal())

        expect(await Promise.all([asked(), asked(), asked()])).toEqual(['th', 'th', 'th'])
        expect(store.listProjectsByChannel).toHaveBeenCalledTimes(1)
    })

    it('is not overwritten by an earlier read that ends later, and lasts from when it was read', async () => {
        const clock = createTestClock(NOW)
        const { store, reads } = stored({ web: posting('th') })
        const spaces = spaceLocales(reads, clock)
        const slow = later<ReturnType<typeof posting>>()
        const started = later<void>()
        store.getPublished.mockImplementationOnce(() => {
            started.end()
            return slow.promise
        })

        const given = new AbortController()
        const first = spaces.of(CONNECTION, SPACE, given.signal)
        await started.promise
        given.abort()
        expect(await first).toBe('en')

        // Published meanwhile: this one is read later, and ends first.
        expect(await spaces.of(CONNECTION, SPACE, signal())).toBe('th')
        slow.end(posting('en'))
        await new Promise((resolve) => setImmediate(resolve))
        expect(spaces.kept(CONNECTION, SPACE)).toBe('th')

        // A read that ends late is still kept, for what is left of its minute.
        const other = later<ReturnType<typeof posting>>()
        store.getPublished.mockImplementationOnce(() => other.promise)
        const third = spaces.of(CONNECTION, 'spaces/BBBB', signal())
        clock.advance(40_000)
        other.end(posting('th', { channels: [{ ...channel('team', 'th'), target: 'spaces/BBBB' }] }))
        expect(await third).toBe('th')
        clock.advance(19_999)
        expect(spaces.kept(CONNECTION, 'spaces/BBBB')).toBe('th')
        clock.advance(1)
        expect(spaces.kept(CONNECTION, 'spaces/BBBB')).toBe('en')
    })

    it('is the one last read where it cannot be read, and English where none ever was', async () => {
        const clock = createTestClock(NOW)
        const { store, reads } = stored({ web: posting('th') })
        const spaces = spaceLocales(reads, clock)
        const fails = async () => Promise.reject(new Error('The database is away.'))
        await spaces.of(CONNECTION, SPACE, signal())
        clock.advance(3_600_000)
        store.listProjectsByChannel.mockImplementation(fails)

        expect(await spaces.of(CONNECTION, SPACE, signal())).toBe('th')
        // Nothing is read past the limit, and only a read a short while ago answers there.
        expect(spaces.kept(CONNECTION, SPACE)).toBe('en')
        expect(await spaces.of(CONNECTION, 'spaces/BBBB', signal())).toBe('en')
        expect(await spaces.of({ ...CONNECTION, id: 'another' }, SPACE, signal())).toBe('en')

        // Changed to English while the store answers: that is what is known from then on.
        store.listProjectsByChannel.mockImplementation(async () => [{ id: 'web' }])
        store.getPublished.mockImplementation(async () => posting('en'))
        expect(await spaces.of(CONNECTION, SPACE, signal())).toBe('en')
        clock.advance(60_000)
        store.listProjectsByChannel.mockImplementation(fails)
        expect(await spaces.of(CONNECTION, SPACE, signal())).toBe('en')
    })

    it('is the one a pressed card had only until the space itself is read', async () => {
        const clock = createTestClock(NOW)
        const { store, reads } = stored({ web: posting('en') })
        const spaces = spaceLocales(reads, clock)
        spaces.seen(CONNECTION, SPACE, 'th')
        store.listProjectsByChannel.mockImplementationOnce(async () =>
            Promise.reject(new Error('The database is away.'))
        )

        expect(spaces.kept(CONNECTION, SPACE)).toBe('en')
        expect(await spaces.of(CONNECTION, SPACE, signal())).toBe('th')
        expect(await spaces.of(CONNECTION, SPACE, signal())).toBe('en')

        // A card seen since does not answer in place of what was read a short while ago.
        spaces.seen(CONNECTION, SPACE, 'th')
        expect(await spaces.of(CONNECTION, SPACE, signal())).toBe('en')
    })

    it('stays as old as its read was, whatever card is seen since', async () => {
        const clock = createTestClock(NOW)
        const spaces = spaceLocales(stored({ web: posting('th') }).reads, clock)
        await spaces.of(CONNECTION, SPACE, signal())

        clock.advance(59_999)
        spaces.seen(CONNECTION, SPACE, 'en')
        expect(spaces.kept(CONNECTION, SPACE)).toBe('th')
        clock.advance(1)
        expect(spaces.kept(CONNECTION, SPACE)).toBe('en')
    })

    it('is kept of a read that was under way when a card was seen there', async () => {
        const { store, reads } = stored({ web: posting('th') })
        const spaces = spaceLocales(reads, createTestClock(NOW))
        const slow = later<ReturnType<typeof posting>>()
        const started = later<void>()
        store.getPublished.mockImplementationOnce(() => {
            started.end()
            return slow.promise
        })
        const asked = spaces.of(CONNECTION, SPACE, signal())
        await started.promise

        spaces.seen(CONNECTION, SPACE, 'en')
        slow.end(posting('th'))

        expect(await asked).toBe('th')
        expect(spaces.kept(CONNECTION, SPACE)).toBe('th')
    })

    it('is not overwritten by an older read, whatever card is seen in between', async () => {
        const { store, reads } = stored({ web: posting('th') })
        const spaces = spaceLocales(reads, createTestClock(NOW))
        const slow = later<ReturnType<typeof posting>>()
        const started = later<void>()
        store.getPublished.mockImplementationOnce(() => {
            started.end()
            return slow.promise
        })
        const given = new AbortController()
        const first = spaces.of(CONNECTION, SPACE, given.signal)
        await started.promise
        given.abort()
        await first
        await spaces.of(CONNECTION, SPACE, signal())

        spaces.seen(CONNECTION, SPACE, 'en')
        slow.end(posting('en'))
        await new Promise((resolve) => setImmediate(resolve))

        expect(spaces.kept(CONNECTION, SPACE)).toBe('th')
    })

    it('lets go of the space seen longest ago, which a card pressed in it is not', async () => {
        const { store, reads } = stored({})
        const spaces = spaceLocales(reads, createTestClock(NOW))
        for (let n = 0; n < 1000; n++) await spaces.of(CONNECTION, `spaces/${n}`, signal())

        spaces.seen(CONNECTION, 'spaces/0', 'th')
        await spaces.of(CONNECTION, 'spaces/1000', signal())

        await spaces.of(CONNECTION, 'spaces/0', signal())
        expect(store.listProjectsByChannel).toHaveBeenCalledTimes(1001)
        await spaces.of(CONNECTION, 'spaces/1', signal())
        expect(store.listProjectsByChannel).toHaveBeenCalledTimes(1002)
    })

    it('is not waited for once the request’s time is up', async () => {
        const { store, reads } = stored({ web: posting('th') })
        const spaces = spaceLocales(reads, createTestClock(NOW))
        const over = new AbortController()
        over.abort()

        expect(await spaces.of(CONNECTION, SPACE, over.signal)).toBe('en')
        expect(store.listProjectsByChannel).not.toHaveBeenCalled()

        const late = new AbortController()
        store.listProjectsByChannel.mockImplementationOnce(() => new Promise<never>(() => {}))
        const asked = spaces.of(CONNECTION, SPACE, late.signal)
        late.abort()
        expect(await asked).toBe('en')
    })
})
