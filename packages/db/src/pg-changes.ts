// SPDX-License-Identifier: Apache-2.0
// The feed between processes on one PostgreSQL database (09 §10.2): what one tells by NOTIFY, every one that
// listens hears, the teller included. Nothing is kept. A process that cannot hear says so, and one that could
// not tell says, as soon as it can, that changes may have gone untold: whoever follows then reads again.

import type { Change, ChangeFeed } from '@grantgate/core'
import { Client, Pool } from 'pg'

const CHANNEL = 'grant_changes'
/** Under the 8000 bytes one NOTIFY carries. */
const PAYLOAD_BYTES = 7000
/** How long what is told waits for more to go with it. */
const GATHER_MS = 50
/** How often a listener asks itself whether it still hears, and how long it waits for the answer. */
const PING_MS = 10_000
const ANSWER_MS = 5_000
/** The waits before another try, the last one for every try from then on. */
const RETRY_MS = [1000, 2000, 4000, 8000, 15_000, 30_000] as const
/** What waits to be told at most; past it, only that something went untold is told. */
const KEPT = 1000

const retryAfter = (tries: number) => RETRY_MS[Math.min(tries, RETRY_MS.length - 1)] as number

/** Said where a process's own notification does not come back to it, as through such a pooler it never does. */
const NEVER_ARRIVED =
    'changes are not heard here: a notification did not come back. A pooler in transaction mode (PgBouncer, for one) never passes it on, so connect to PostgreSQL directly or through a pooler in session mode'

/** What a listener needs of a `pg` client. */
export interface ListenConnection {
    connect(): Promise<unknown>
    query(text: string, values?: unknown[]): Promise<unknown>
    on(event: 'notification', heard: (message: { payload?: string }) => void): unknown
    on(event: 'error' | 'end', lost: (error?: Error) => void): unknown
    end(): Promise<void>
}

export interface PgChangesOptions {
    url: string
    /**
     * Told of what went wrong with a connection, which is then tried again: once for each outage, with what to
     * say of it where the error alone does not tell.
     */
    failed?: (error: unknown, hint?: string) => void
    /** The connection to listen on, and the sending of one NOTIFY: replaced in tests. */
    connection?: () => ListenConnection
    publish?: (payload: string) => Promise<void>
}

export type PgChanges = ChangeFeed & {
    /** Sends what waits, and closes the connections. */
    close(): Promise<void>
}

interface Listener {
    heard: (change: Change) => void
    state?: (hearing: boolean) => void
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''

/**
 * The change a payload names, made of the fields it may have and no other, where it is one of ours: anyone on
 * the database may NOTIFY.
 */
function known(value: unknown): Change[] {
    const { kind, runId, releaseId, revisionId, orgId, userId } = (value ?? {}) as Record<string, unknown>

    if (kind === 'run') return isText(runId) ? [{ kind, runId }] : []
    if (kind === 'release') return isText(orgId) && isText(releaseId) ? [{ kind, orgId, releaseId }] : []
    if (kind === 'config' || kind === 'draft') return isText(revisionId) ? [{ kind, revisionId }] : []
    if (kind === 'access') return isText(orgId) && isText(userId) ? [{ kind, orgId, userId }] : []

    return kind === 'reset' ? [{ kind }] : []
}

function read(payload: string | undefined): { ping?: unknown; changes?: unknown } {
    try {
        const value: unknown = JSON.parse(payload ?? '')

        return typeof value === 'object' && value !== null ? value : {}
    } catch {
        return {}
    }
}

/** The changes as payloads, each with as many as one NOTIFY carries. Ids are ASCII, so bytes are lengths. */
function payloads(changes: readonly Change[]) {
    const lists: string[][] = [[]]
    let size = 0
    for (const each of changes.map((change) => JSON.stringify(change))) {
        if (size + each.length > PAYLOAD_BYTES && size > 0) {
            lists.push([])
            size = 0
        }
        lists.at(-1)?.push(each)
        size += each.length + 1
    }

    return lists.map((list) => `{"changes":[${list.join(',')}]}`)
}

export function pgChanges(options: PgChangesOptions): PgChanges {
    const { url, failed = () => {} } = options
    const me = crypto.randomUUID()
    const connect =
        options.connection ??
        (() =>
            new Client({
                connectionString: url,
                application_name: 'grant-changes',
                connectionTimeoutMillis: ANSWER_MS,
                keepAlive: true
            }))
    let pool: Pool | undefined
    const publish =
        options.publish ??
        (async (payload: string) => {
            if (!pool) {
                pool = new Pool({
                    connectionString: url,
                    application_name: 'grant-changes-send',
                    max: 1,
                    // Kept: closed when idle, it would be opened anew for about every ping.
                    idleTimeoutMillis: 0,
                    // And kept warm: a NAT on the way drops what is silent. Without a delay here, the system's
                    // two hours would pass before the first probe.
                    keepAlive: true,
                    keepAliveInitialDelayMillis: 30_000,
                    connectionTimeoutMillis: ANSWER_MS,
                    query_timeout: ANSWER_MS
                })
                pool.on('error', (error) => failed(error))
            }
            await pool.query('SELECT pg_notify($1, $2)', [CHANNEL, payload])
        })

    const listeners = new Set<Listener>()
    let connection: ListenConnection | undefined
    let hearing = false
    let tries = 0
    let retry: NodeJS.Timeout | undefined
    let nextPing: NodeJS.Timeout | undefined
    let answer: NodeJS.Timeout | undefined
    let closed = false
    /** Whether this outage has been told of. */
    let reported = false

    function report(error: unknown, hint?: string) {
        if (reported) return
        reported = true
        failed(error, hint)
    }

    function each(tell: (listener: Listener) => void) {
        for (const listener of listeners) {
            try {
                tell(listener)
            } catch (error) {
                failed(error)
            }
        }
    }

    function turn(can: boolean) {
        if (can === hearing) return
        hearing = can
        if (can) reported = false
        each((listener) => listener.state?.(can))
    }

    function stopTimers() {
        clearTimeout(retry)
        clearTimeout(nextPing)
        clearTimeout(answer)
        retry = undefined
    }

    function drop(which: ListenConnection, error?: unknown, hint?: string) {
        if (which !== connection) return
        connection = undefined
        stopTimers()
        if (error) report(error, hint)
        void which.end().catch(report)
        turn(false)
        if (closed || listeners.size === 0) return
        retry = setTimeout(() => {
            retry = undefined
            void open()
        }, retryAfter(tries++))
    }

    /** Drops the connection unless the timer is cleared in time. */
    function expect(on: ListenConnection, what: string, hint?: string) {
        clearTimeout(answer)
        answer = setTimeout(() => drop(on, new Error(what), hint), ANSWER_MS)
    }

    /**
     * Asks whether what is notified still arrives here: a connection can die without a word. Sent as changes
     * are, so that it arrives only from another session, as what another process tells does.
     */
    async function ping(on: ListenConnection) {
        if (on !== connection) return
        expect(on, 'A notification sent to this process did not arrive', NEVER_ARRIVED)
        try {
            await publish(JSON.stringify({ ping: me }))
        } catch (error) {
            drop(on, error)
        }
    }

    function received(from: ListenConnection, payload: string | undefined) {
        if (from !== connection) return
        const message = read(payload)

        if (message.ping === me) {
            clearTimeout(answer)
            clearTimeout(nextPing)
            nextPing = setTimeout(() => void ping(from), PING_MS)
            tries = 0
            turn(true)
            return
        }
        for (const change of Array.isArray(message.changes) ? message.changes.flatMap(known) : []) {
            each((listener) => listener.heard(change))
        }
    }

    async function open() {
        const next = connect()
        connection = next
        next.on('error', (error) => drop(next, error))
        next.on('end', () => drop(next))
        next.on('notification', ({ payload }) => received(next, payload))
        try {
            await next.connect()
            // Connecting has a limit of its own; this one is for what is asked next.
            if (next === connection) expect(next, 'LISTEN was not answered')
            await next.query(`LISTEN ${CHANNEL}`)
        } catch (error) {
            drop(next, error)
            return
        }
        await ping(next)
    }

    let waiting: Change[] = []
    let untold = false
    let sendTries = 0
    let gather: NodeJS.Timeout | undefined
    let sending: Promise<void> | undefined

    function later(ms: number) {
        if (!gather && !sending && !closed) gather = setTimeout(() => void send(), ms)
    }

    function send(): Promise<void> {
        clearTimeout(gather)
        gather = undefined
        // Where something went untold, saying so covers whatever else waits.
        const changes: Change[] = untold ? [{ kind: 'reset' }] : waiting
        waiting = []
        untold = false

        sending = (async () => {
            try {
                for (const payload of payloads(changes)) await publish(payload)
                sendTries = 0
            } catch (error) {
                // Once until a send works again.
                if (sendTries === 0) failed(error)
                untold = true
            }
            sending = undefined
            if (untold) later(retryAfter(sendTries++))
            else if (waiting.length > 0) later(GATHER_MS)
        })()

        return sending
    }

    return {
        tell(change) {
            if (closed) return
            if (waiting.length >= KEPT) {
                waiting = []
                untold = true
            }
            waiting.push(change)
            later(GATHER_MS)
        },
        listen(heard, state) {
            const listener = { heard, state }
            listeners.add(listener)
            if (!connection && !retry && !closed) void open()

            return () => {
                listeners.delete(listener)
                if (listeners.size > 0) return
                stopTimers()
                if (connection) drop(connection)
            }
        },
        hearing: () => hearing,
        async close() {
            await sending
            if (waiting.length > 0 || untold) await send()
            closed = true
            clearTimeout(gather)
            stopTimers()
            if (connection) drop(connection)
            await pool?.end()
        }
    }
}
