// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest'
import { BodyNotReceived, BodyTooLarge, boundedBody, MAX_HOOK_BODY } from './hook-body.ts'

const never = new AbortController().signal
type Source = NonNullable<ConstructorParameters<typeof ReadableStream<Uint8Array>>[0]>
const request = (source: Source, init: { headers?: Record<string, string>; signal?: AbortSignal } = {}) =>
    new Request('https://grant.test/hooks/x', {
        method: 'POST',
        body: new ReadableStream(source, { highWaterMark: 0 }),
        duplex: 'half',
        ...init
    } as RequestInit)
const whole = (text: string): Source => ({
    pull(controller) {
        controller.enqueue(new TextEncoder().encode(text))
        controller.close()
    }
})
/** Sends a first piece, then nothing more. */
const stalling = () => {
    const cancel = vi.fn()
    let sent = false
    const source: Source = {
        pull(controller) {
            if (sent) return new Promise<void>(() => {})
            sent = true
            controller.enqueue(new TextEncoder().encode('{'))
        },
        cancel
    }

    return { source, cancel }
}

describe('a hook request’s body', () => {
    it('is read once, when first asked for, after the caller has said it may be', async () => {
        const pull = vi.fn(whole('{"a":1}').pull as NonNullable<Source['pull']>)
        const before = vi.fn()
        const body = boundedBody(request({ pull }), never, before)

        expect(pull).not.toHaveBeenCalled()
        expect(before).not.toHaveBeenCalled()
        expect(new TextDecoder().decode(await body())).toBe('{"a":1}')
        expect(new TextDecoder().decode(await body())).toBe('{"a":1}')
        expect(before).toHaveBeenCalledTimes(1)
    })

    it('is not read when the caller refuses', async () => {
        const pull = vi.fn()
        const body = boundedBody(request({ pull }), never, () => {
            throw new Error('not now')
        })

        await expect(body()).rejects.toThrow('not now')
        expect(pull).not.toHaveBeenCalled()
    })

    it('stops past the limit, whether the sender declares the length or not', async () => {
        const long = 'x'.repeat(MAX_HOOK_BODY + 1)
        const pull = vi.fn()
        const declared = request({ pull }, { headers: { 'content-length': String(MAX_HOOK_BODY + 1) } })

        await expect(boundedBody(declared, never)()).rejects.toThrow(BodyTooLarge)
        expect(pull).not.toHaveBeenCalled()
        await expect(boundedBody(request(whole(long)), never)()).rejects.toThrow(BodyTooLarge)
    })

    it('copies each piece as it arrives into one buffer, however small the pieces', async () => {
        // The same one-byte array every time, changed in between: a reader that kept the pieces, at hundreds
        // of bytes each, would read the last letter over and over.
        const sent = 'abcdefghij'.repeat(2000)
        const piece = new Uint8Array(1)
        let at = 0
        const pieces = request({
            pull(controller) {
                if (at === sent.length) return controller.close()

                piece[0] = sent.charCodeAt(at++)
                controller.enqueue(piece)
            }
        })
        const body = await boundedBody(pieces, never)()

        expect(new TextDecoder().decode(body)).toBe(sent)
        expect(body.buffer.byteLength).toBeLessThanOrEqual(2 * sent.length)
    })

    it('takes a body of exactly the limit', async () => {
        const body = await boundedBody(request(whole('x'.repeat(MAX_HOOK_BODY))), never)()

        expect(body.byteLength).toBe(MAX_HOOK_BODY)
        expect(body.buffer.byteLength).toBe(MAX_HOOK_BODY)
    })

    it('gives up on a sender that stalls when the time is up, and cancels the read', async () => {
        const { source, cancel } = stalling()
        const error = await boundedBody(request(source), AbortSignal.timeout(20))().catch((thrown) => thrown)

        expect(error).toBeInstanceOf(BodyNotReceived)
        expect(error.byDeadline).toBe(true)
        expect(cancel).toHaveBeenCalled()
    })

    it('tells a sender that went away from one that was too slow', async () => {
        const gone = new AbortController()
        const { source } = stalling()
        const sent = request(source, { signal: gone.signal })

        setTimeout(() => gone.abort(), 10)
        const left = await boundedBody(
            sent,
            AbortSignal.any([sent.signal, AbortSignal.timeout(5000)])
        )().catch((thrown) => thrown)
        // As Node ends the stream of a connection that dropped.
        const broken = request({
            pull(controller) {
                controller.error(new Error('aborted'))
            }
        })
        const dropped = await boundedBody(broken, never)().catch((thrown) => thrown)

        for (const error of [left, dropped]) {
            expect(error).toBeInstanceOf(BodyNotReceived)
            expect(error.byDeadline).toBe(false)
        }
    })
})
