// SPDX-License-Identifier: Apache-2.0
// A ConnectorContext for tests (.plan/11 §15.1): a fake clock, in-memory kv and secrets, captured logs,
// and an HTTP client that reaches only registered fake servers and records every request.

import { connectorCrypto } from '../crypto.ts'
import { ConnectorError } from '../errors.ts'
import type {
    Clock,
    ConnectionInfo,
    ConnectorContext,
    Kv,
    Logger,
    SafeFetch,
    SafeRequestInit
} from '../types.ts'

/** A fake provider: anything that answers a Request, mounted at `url`. */
export interface FakeServer {
    url: string
    fetch(request: Request): Promise<Response>
}

/**
 * Thrown by a fake to simulate the network. `connect`: the request never left (DNS, refused);
 * `timeout`: it left and no answer came back.
 */
export class FakeNetworkFailure extends Error {
    readonly kind: 'connect' | 'timeout'

    constructor(kind: 'connect' | 'timeout') {
        super(`simulated ${kind} failure`)
        this.kind = kind
    }
}

export interface RecordedRequest {
    method: string
    redirect?: RequestRedirect
    url: string
    headers: Record<string, string>
    body: string
    operation?: string
}

export interface LogLine {
    level: 'debug' | 'info' | 'warn' | 'error'
    message: string
    fields?: Record<string, unknown>
}

export interface TestClock extends Clock {
    set(date: Date): void
    advance(ms: number): void
}

export interface TestContextOptions {
    connection?: Partial<ConnectionInfo>
    secrets?: Record<string, string>
    now?: Date
    /** Share one clock with fakes that check times, such as `fakeGoogleChat({ now: clock.now })`. */
    clock?: TestClock
    fakes?: readonly FakeServer[]
    baseUrl?: string
}

export interface TestContext extends ConnectorContext {
    http: SafeFetch & { recorder: { requests: RecordedRequest[] } }
    clock: TestClock
    logs: LogLine[]
}

export function createTestClock(start = new Date('2026-12-07T08:00:00Z')): TestClock {
    let now = start.getTime()

    return {
        now: () => new Date(now),
        set: (date) => {
            now = date.getTime()
        },
        advance: (ms) => {
            now += ms
        }
    }
}

function createKv(clock: Clock): Kv {
    const entries = new Map<string, { value: unknown; expiresAt: number }>()

    return {
        async get<T>(key: string) {
            const entry = entries.get(key)

            if (!entry || entry.expiresAt <= clock.now().getTime()) {
                entries.delete(key)
                return undefined
            }

            return entry.value as T
        },
        async set(key, value, ttlSeconds) {
            entries.set(key, { value, expiresAt: clock.now().getTime() + ttlSeconds * 1000 })
        },
        async delete(key) {
            entries.delete(key)
        }
    }
}

/** Fetch that reaches only the fakes, as SafeFetch would map network failures (11 §6). */
function createRecorderFetch(fakes: readonly FakeServer[]): TestContext['http'] {
    const requests: RecordedRequest[] = []

    const http = async (input: string | URL, init: SafeRequestInit = {}) => {
        const { operation, timeoutMs: _timeout, maxResponseBytes: _max, ...requestInit } = init
        const request = new Request(input, requestInit)
        const fake = fakes.find((candidate) => request.url.startsWith(candidate.url))

        requests.push({
            method: request.method,
            ...(init.redirect !== undefined && { redirect: request.redirect }),
            url: request.url,
            headers: Object.fromEntries(request.headers),
            body: await request.clone().text(),
            ...(operation !== undefined && { operation })
        })

        if (!fake) {
            throw new ConnectorError(
                'egress_blocked',
                `Tests may only call fake servers, not ${request.url}.`,
                {
                    retryable: false,
                    sentToProvider: 'no'
                }
            )
        }

        try {
            return await fake.fetch(request)
        } catch (error) {
            if (error instanceof FakeNetworkFailure) {
                throw error.kind === 'connect'
                    ? new ConnectorError('unavailable', 'Could not connect to the provider.', {
                          retryable: true,
                          sentToProvider: 'no'
                      })
                    : new ConnectorError('timeout', 'The provider did not answer in time.', {
                          retryable: true,
                          sentToProvider: 'unknown'
                      })
            }

            throw error
        }
    }

    return Object.assign(http, { recorder: { requests } })
}

export function createTestContext(options: TestContextOptions = {}): TestContext {
    const clock = options.clock ?? createTestClock(options.now)
    const logs: LogLine[] = []
    const secrets = options.secrets ?? {}
    const baseUrl = options.baseUrl ?? 'https://grant.example.com'
    const connection: ConnectionInfo = {
        id: '0193d1f2-0000-7000-8000-000000000001',
        orgId: '0193d1f2-0000-7000-8000-0000000000aa',
        kind: 'test',
        name: 'Test connection',
        config: {},
        ...options.connection
    }
    const line =
        (level: LogLine['level']): Logger[typeof level] =>
        (message, fields) => {
            logs.push({ level, message, ...(fields && { fields }) })
        }

    return {
        connection,
        http: createRecorderFetch(options.fakes ?? []),
        secrets: {
            async get(name) {
                const value = secrets[name]

                if (value === undefined) {
                    throw new ConnectorError('auth_failed', `The connection has no ${name} secret. Add it.`, {
                        retryable: false,
                        sentToProvider: 'no'
                    })
                }

                return value
            },
            getOptional: async (name) => secrets[name]
        },
        kv: createKv(clock),
        log: { debug: line('debug'), info: line('info'), warn: line('warn'), error: line('error') },
        clock,
        crypto: connectorCrypto,
        signal: new AbortController().signal,
        baseUrl,
        hookUrl: `${baseUrl}/hooks/${connection.id}`,
        logs
    }
}
