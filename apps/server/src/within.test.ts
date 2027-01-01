// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { within } from './within.ts'

const never = () => new Promise<never>(() => {})
const open = () => new AbortController().signal

describe('work with a time limit', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    it('gives what the work answers, and leaves no timer behind', async () => {
        expect(await within(1000, open(), async () => 'done')).toBe('done')
        expect(vi.getTimerCount()).toBe(0)
    })

    it('passes on what the work throws, and leaves no timer behind', async () => {
        const failing = within(1000, open(), async () => {
            throw new Error('The database is away.')
        })

        await expect(failing).rejects.toThrow('The database is away.')
        expect(vi.getTimerCount()).toBe(0)
    })

    it('is undefined once its time is up, which the work can ask', async () => {
        let late = () => false
        const asked = within(1000, open(), (ask) => {
            late = ask
            return never()
        })

        await vi.advanceTimersByTimeAsync(999)
        expect(late()).toBe(false)
        await vi.advanceTimersByTimeAsync(1)

        expect(await asked).toBeUndefined()
        expect(late()).toBe(true)
    })

    it('stops with the signal, and starts nothing for one that has already aborted', async () => {
        const request = new AbortController()
        const asked = within(1000, request.signal, never)
        request.abort()

        expect(await asked).toBeUndefined()
        expect(vi.getTimerCount()).toBe(0)

        const work = vi.fn(never)
        expect(await within(1000, request.signal, work)).toBeUndefined()
        expect(work).not.toHaveBeenCalled()
    })
})
