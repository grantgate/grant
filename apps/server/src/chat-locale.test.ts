// SPDX-License-Identifier: Apache-2.0
import { SCHEMA_VERSION } from '@grantgate/config-model'
import { createTestClock } from '@grantgate/connector-sdk/testing'
import { describe, expect, it, vi } from 'vitest'
import { type ChannelReads, spaceLocales } from './chat-locale.ts'
import { releaseType, ship } from './link.fixtures.ts'

const CONNECTION = { id: '0193d1f2-0000-7000-8000-00000000000c', orgId: 'org' }
const SPACE = 'spaces/AAAA'
const NOW = new Date('2026-12-10T10:00:00Z')

/** A published configuration with one channel to the space, in this language. */
const posting = (locale: 'en' | 'th') => ({
    document: {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        environments: [
            { id: 'staging', name: 'Staging' },
            { id: 'production', name: 'Production' }
        ],
        releaseTypes: [releaseType],
        actions: [ship],
        rules: [],
        channels: [{ id: 'team', kind: 'google_chat', connection: CONNECTION.id, target: SPACE, locale }]
    }
})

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

        // Another space, or the same of another organization, is not that one.
        expect(spaces.kept(CONNECTION, 'spaces/BBBB')).toBe('en')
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
