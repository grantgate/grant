// SPDX-License-Identifier: Apache-2.0
// Pages that follow by themselves (09 §10): one stream of what changes, for a tab on screen. It carries ids
// and a status; every page still reads from the API, and goes on asking, more slowly, while the stream is
// there. A hidden tab holds no connection: a browser has few for one site.

import type { RunStatus } from '@grantgate/config-model'
import { isLive, liveState, setLiveState } from './live-state.ts'

export type LiveEvent =
    | { kind: 'hello' }
    | { kind: 'run'; runId: string; projectId: string; releaseId: string; status: RunStatus }
    | { kind: 'release'; releaseId: string; projectId: string; status: string }
    | { kind: 'config' | 'draft'; projectId: string }
    | { kind: 'reset' }

/** The waits between tries; after them one a minute. */
export const RETRY_MS = [1000, 2000, 4000] as const
export const SLOW_RETRY_MS = 60_000
/** The server sends something every 15 seconds: this long without it, the connection is taken for dead. */
export const SILENCE_MS = 35_000
/**
 * A stream that lasted this long after its hello has worked: its loss is a first one again. Longer than the 10
 * seconds after which the server gives up a check and ends a stream, and under the 30 some proxies allow one.
 */
export const STEADY_MS = 20_000
/** A wait longer than the first tries take together is no short drop: it is said, and the pages go their way. */
export const QUICK_MS = RETRY_MS.reduce((sum, wait) => sum + wait, 0)
/** A wait the server or a proxy asks for is kept this long at most. */
export const MAX_ASKED_MS = 5 * 60_000

export interface FollowPorts {
    open(signal: AbortSignal): Promise<Response>
    heard(event: LiveEvent): void
    /** The server refused who asked: the session is to be checked. */
    refused(): void
    random?(): number
}

/** The events of a stream; `alive` for whatever arrives, heartbeats too. */
async function* eventsIn(body: ReadableStream<Uint8Array>, alive: () => void) {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let text = ''

    for (;;) {
        const { value, done } = await reader.read()
        if (done) return
        alive()
        text += decoder.decode(value, { stream: true })
        const messages = text.split('\n\n')
        text = messages.pop() ?? ''

        for (const message of messages) {
            if (message.startsWith('data: ')) yield JSON.parse(message.slice(6)) as LiveEvent
        }
    }
}

/** What a Retry-After asks for from now, in either of its forms; nothing for what is neither. */
function askedFor(value: string | null) {
    if (!value) return 0
    const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()

    return ms > 0 ? Math.min(ms, MAX_ASKED_MS) : 0
}

/** Holds the stream while the tab is on screen and online. Returns what lets it go. */
export function followChanges(ports: FollowPorts) {
    const random = ports.random ?? Math.random
    let attempt: AbortController | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let silence: ReturnType<typeof setTimeout> | undefined
    let failures = 0
    /** When the stream under way said hello. */
    let greeted: number | undefined
    /** It has been said that the page is not live, and no hello has come since. */
    let said = false

    function drop() {
        clearTimeout(retry)
        clearTimeout(silence)
        attempt?.abort()
        attempt = undefined
        greeted = undefined
    }

    function lost(mine: AbortController, asked = 0) {
        // Replaced or let go meanwhile.
        if (attempt !== mine) return
        if (greeted !== undefined && Date.now() - greeted >= STEADY_MS) failures = 0
        const wait = Math.max(asked, RETRY_MS[failures] ?? SLOW_RETRY_MS) * (1 + random() / 5)
        failures++
        drop()
        // A stream that was heard is most often back in a moment, and all is read then: until the first tries
        // have failed, the pages ask no sooner than they did and nothing is read. Unless the next is far off.
        if (failures > RETRY_MS.length || wait > QUICK_MS) said = true
        if (said) setLiveState('down')
        else if (!isLive()) setLiveState('off')
        retry = setTimeout(connect, wait)
    }

    async function connect() {
        drop()
        if (!navigator.onLine) return setLiveState('offline')
        if (document.visibilityState === 'hidden') return setLiveState('off')

        const mine = new AbortController()
        attempt = mine
        const alive = () => {
            clearTimeout(silence)
            silence = setTimeout(() => {
                // Nothing for this long is no short drop: the pages take up their own pace at once.
                if (isLive()) setLiveState('off')
                lost(mine)
            }, SILENCE_MS)
        }
        let asked = 0
        // A connection that never answers is silence too.
        alive()

        try {
            const response = await ports.open(mine.signal)
            if (attempt !== mine) return

            if (response.ok && response.body) {
                for await (const event of eventsIn(response.body, alive)) {
                    if (attempt !== mine) return
                    if (event.kind === 'hello') {
                        greeted = Date.now()
                        said = false
                        setLiveState('live')
                    }
                    ports.heard(event)
                }
            } else {
                if ([401, 403, 409].includes(response.status)) ports.refused()
                // Too many already: waiting a few seconds will not change that.
                if (response.status === 429) failures = Math.max(failures, RETRY_MS.length)
                asked = askedFor(response.headers.get('retry-after'))
            }
        } catch {
            // It could not be made, or broke: tried again below, and said once that goes on.
        }

        lost(mine, asked)
    }

    const anew = () => {
        failures = 0
        // What was said stands until the server is heard; that the network is gone is not to be said longer.
        if (said) setLiveState('down')
        else if (liveState() === 'offline') setLiveState('off')
        void connect()
    }
    const shown = () => {
        if (document.visibilityState !== 'hidden') return anew()
        drop()
        setLiveState('off')
    }
    const offline = () => {
        drop()
        setLiveState('offline')
    }
    document.addEventListener('visibilitychange', shown)
    window.addEventListener('online', anew)
    window.addEventListener('offline', offline)
    void connect()

    return () => {
        document.removeEventListener('visibilitychange', shown)
        window.removeEventListener('online', anew)
        window.removeEventListener('offline', offline)
        drop()
        setLiveState('off')
    }
}

/** At most one reading a second, and none before the last is done. */
export const GATHER_MS = 1000
/** A reading that does not end holds up no more than this. */
const READING_MS = 10_000

const after = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** The first event is read at once; what follows while that goes on is one more reading. */
export function gathered(read: (events: LiveEvent[]) => Promise<unknown>) {
    let waiting: LiveEvent[] = []
    let busy = false
    let stopped = false

    async function flush() {
        if (busy || stopped || waiting.length === 0) return
        busy = true
        const events = waiting
        waiting = []
        await Promise.all([after(GATHER_MS), Promise.race([read(events), after(READING_MS)])])
        busy = false
        void flush()
    }

    return {
        push(event: LiveEvent) {
            waiting.push(event)
            void flush()
        },
        stop() {
            stopped = true
        }
    }
}
