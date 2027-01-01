// SPDX-License-Identifier: Apache-2.0
import type { InboundConnection } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hookConnections } from './hook-connections.ts'

const connection = (id: string, status = 'ok') => ({ id, orgId: 'org', status }) as InboundConnection
const open = () => new AbortController().signal

/** A store whose reads answer what `next` says for each: a row, nothing, a failure or no answer at all. */
function stored() {
    let next: () => Promise<InboundConnection | undefined> = async () => undefined
    const read = hookConnections({ getInboundConnection: () => next() })

    return {
        async ask(id: string, answer: () => Promise<InboundConnection | undefined>) {
            next = answer
            const asked = read(id, open())
            await vi.advanceTimersByTimeAsync(3000)

            return asked
        },
        read
    }
}

const row = (id: string, status?: string) => async () => connection(id, status)
const gone = async () => undefined
const failing = async () => {
    throw new Error('The database is away.')
}
const hanging = () => new Promise<never>(() => {})

/** A read that ends when the test says so. */
function later() {
    let end: (found: InboundConnection | undefined) => void = () => {}
    const promise = new Promise<InboundConnection | undefined>((resolve) => {
        end = resolve
    })

    return { answer: () => promise, end }
}

describe('the connection of a hook', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    it('is the one last read where the store gives no answer, with why', async () => {
        const { ask } = stored()

        expect(await ask('a', row('a'))).toEqual({ connection: connection('a') })
        expect(await ask('a', hanging)).toEqual({ connection: connection('a'), unread: { reason: 'late' } })
        expect(await ask('a', failing)).toMatchObject({
            connection: connection('a'),
            unread: { reason: 'failed', errorName: 'Error' }
        })
        expect((await ask('b', failing)).connection).toBeUndefined()
    })

    it.each<[string, () => Promise<InboundConnection | undefined>]>([
        ['gone', gone],
        ['disabled', row('a', 'disabled')]
    ])('is no longer kept once a read says it is %s', async (_, answer) => {
        const { ask } = stored()
        await ask('a', row('a'))

        await ask('a', answer)

        expect((await ask('a', hanging)).connection).toBeUndefined()
    })

    it('is no longer kept when that is learnt from a read that ended late', async () => {
        const { ask } = stored()
        await ask('a', row('a'))
        const slow = later()
        expect((await ask('a', slow.answer)).connection).toEqual(connection('a'))

        slow.end(connection('a', 'disabled'))
        await vi.advanceTimersByTimeAsync(0)

        expect((await ask('a', hanging)).connection).toBeUndefined()
    })

    it('is not brought back by an earlier read that ends later', async () => {
        const { ask } = stored()
        await ask('a', row('a'))
        const slow = later()
        await ask('a', slow.answer)
        await ask('a', row('a', 'disabled'))

        slow.end(connection('a'))
        await vi.advanceTimersByTimeAsync(0)

        expect((await ask('a', hanging)).connection).toBeUndefined()
    })

    it('holds no room for ids that name no connection', async () => {
        const { ask } = stored()
        await ask('a', row('a'))

        for (let n = 0; n <= 1000; n++) await ask(`${n}`, gone)

        expect((await ask('a', failing)).connection).toEqual(connection('a'))
    })

    it('is kept of so many ids at most, the one read longest ago let go', async () => {
        const { ask } = stored()

        for (let n = 0; n <= 1000; n++) await ask(`${n}`, row(`${n}`))

        expect((await ask('0', failing)).connection).toBeUndefined()
        expect((await ask('1', failing)).connection).toEqual(connection('1'))
    })
})
