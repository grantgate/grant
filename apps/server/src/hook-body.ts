// SPDX-License-Identifier: Apache-2.0
// The body of a request from a stranger, to a hook or to the older release route: read once, when asked for,
// never past a limit and never past the time the request has (13 §5.2).

/** The most of a request's body that is read. */
export const MAX_HOOK_BODY = 1024 * 1024
/** What the first piece of a body makes room for. */
const FIRST_ALLOCATION = 4096

export class BodyTooLarge extends Error {}

/** The body did not arrive: the sender took longer than the request may, or the connection ended. */
export class BodyNotReceived extends Error {
    readonly byDeadline: boolean

    constructor(byDeadline: boolean) {
        super(byDeadline ? 'The body took too long.' : 'The connection ended before the body arrived.')
        this.byDeadline = byDeadline
    }
}

export interface BodyLimits {
    /** The most of the body that is read; a hook's by default. */
    max?: number
    /** Told of what the buffer is about to grow by; what it throws ends the read. */
    take?: (bytes: number) => void
}

export function boundedBody(
    request: Request,
    /** Ends when the request's time is up, or its connection. */
    signal: AbortSignal,
    /** Runs once, before the first byte is taken; what it throws leaves the body unread. */
    before: () => void = () => {},
    { max = MAX_HOOK_BODY, take }: BodyLimits = {}
): () => Promise<Uint8Array> {
    let read: Promise<Uint8Array> | undefined

    const notReceived = () => new BodyNotReceived(signal.aborted && !request.signal.aborted)

    const readAll = async () => {
        before()

        if (Number(request.headers.get('content-length')) > max) throw new BodyTooLarge()

        const reader = request.body?.getReader()
        // Cancelling also ends a read that is waiting for the sender.
        const stop = () => void reader?.cancel().catch(() => {})
        // One buffer, grown as the body does. A sender can make pieces of one byte, and every piece kept as
        // its own array costs hundreds of bytes.
        let body = Buffer.alloc(0)
        let size = 0

        signal.addEventListener('abort', stop)

        try {
            while (reader && !signal.aborted) {
                const { done, value } = await reader.read().catch(() => {
                    throw notReceived()
                })

                if (done) break

                const end = size + value.byteLength

                if (end > max) {
                    stop()
                    throw new BodyTooLarge()
                }

                if (end > body.length) {
                    const room = Math.min(Math.max(end, 2 * body.length, FIRST_ALLOCATION), max)

                    try {
                        take?.(room - body.length)
                    } catch (error) {
                        stop()
                        throw error
                    }

                    const grown = Buffer.alloc(room)

                    body.copy(grown, 0, 0, size)
                    body = grown
                }

                body.set(value, size)
                size = end
            }
        } finally {
            signal.removeEventListener('abort', stop)
        }

        if (signal.aborted) {
            stop()
            throw notReceived()
        }

        return body.subarray(0, size)
    }

    return () => (read ??= readAll())
}
