// SPDX-License-Identifier: Apache-2.0
// What the composition root logs when it cannot start, and after: main.ts itself runs, over a database and
// an HTTP server that are stand-ins.

import type { AuthConfig } from '@grantgate/auth'
import type { Change, ChangeFeed } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import type { AppOptions } from './app.ts'
import { DRIVER, driverError, SECRET } from './leak.fixtures.ts'

const state = vi.hoisted(() => ({
    lines: [] as string[],
    openSqlite: (() => ({})) as () => unknown,
    openPg: ((_url: string, _options: unknown) => ({})) as (url: string, options: any) => unknown,
    startSetup: (async () => ({ state: 'done' })) as () => Promise<unknown>,
    app: undefined as unknown,
    auth: undefined as unknown,
    feed: undefined as unknown,
    between: undefined as unknown,
    serverClosing: undefined as (() => void) | undefined
}))

vi.mock('pino', async (original) => {
    const actual = await original<typeof import('pino')>()
    // The options main.ts gives, so that what they keep out of the log is tested.
    const pino = (options: object) =>
        actual.pino(
            { ...options, base: null, timestamp: false },
            { write: (line: string) => state.lines.push(line) }
        )

    return { ...actual, pino }
})
vi.mock('@grantgate/db', async (original) => ({
    ...(await original<object>()),
    openSqlite: () => state.openSqlite(),
    openPg: (url: string, options: unknown) => state.openPg(url, options),
    // Stands for PostgreSQL's feed; nothing listens to it here, so nothing connects anywhere.
    pgChanges: () => state.between
}))
vi.mock('@grantgate/auth', async (original) => ({
    ...(await original<object>()),
    createAuth: (options: unknown) => {
        state.auth = options
        // What an open stream asks of sign-in: u1 is signed in to o1, and owns it.
        return {
            peekSession: async () => ({ userId: 'u1', activeOrganizationId: 'o1' }),
            memberRole: async () => 'owner'
        }
    }
}))
vi.mock('@grantgate/core', async (original) => {
    const actual = await original<typeof import('@grantgate/core')>()

    return {
        ...actual,
        createChangeFeed: (failed: (error: unknown) => void) => {
            const feed = actual.createChangeFeed(failed)
            state.feed = feed
            return feed
        },
        startSetup: () => state.startSetup()
    }
})
vi.mock('@hono/node-server', () => ({
    serve: () => ({
        close: (done: () => void) => {
            state.serverClosing?.()
            done()
        }
    })
}))
vi.mock('./app.ts', () => ({
    createApp: (options: unknown) => {
        state.app = options
        return { use: () => {}, get: () => {}, fetch: () => {} }
    },
    probeApp: () => ({})
}))

class Exit extends Error {}

let exits: unknown[]
let stop: (() => void) | undefined
let consoleError: MockInstance
let stdout: MockInstance
const env = { ...process.env }

const store = (overrides: object = {}) => ({
    secretKekIds: async () => [],
    authDatabase: {},
    close: async () => {},
    ...overrides
})

beforeEach(() => {
    vi.resetModules()
    state.lines = []
    state.openSqlite = () => store()
    state.startSetup = async () => ({ state: 'done' })
    state.app = undefined
    state.serverClosing = undefined
    state.between = { tell: () => {}, listen: () => () => {}, hearing: () => false, close: async () => {} }
    exits = []
    stop = undefined
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    stdout = vi.spyOn(process.stdout, 'write')
    vi.spyOn(process, 'exit').mockImplementation((code) => {
        exits.push(code)
        throw new Exit()
    })
    const on = process.on.bind(process)
    vi.spyOn(process, 'on').mockImplementation((event, listener) => {
        if (event === 'SIGTERM') stop = listener as () => void
        else if (event !== 'SIGINT') on(event, listener)
        return process
    })
    process.env = {
        ...env,
        GRANT_BASE_URL: 'https://grant.test',
        GRANT_MASTER_KEY: Buffer.alloc(32, 1).toString('base64'),
        // In the working directory, which exists: main.ts makes the folder of the database.
        GRANT_DATABASE_URL: 'file:grant.db',
        GRANT_ROLE: 'web',
        GRANT_WEB_ROOT: '/nowhere'
    }
})

afterEach(() => {
    const written = state.lines.join('') + JSON.stringify([consoleError.mock.calls, stdout.mock.calls])

    expect(written).not.toContain(SECRET)
    process.env = env
    vi.restoreAllMocks()
})

const start = () => import('./main.ts')
const logged = () => state.lines.map((line) => JSON.parse(line) as Record<string, unknown>)
const errorsLogged = () => logged().filter((entry) => (entry.level as number) >= 50)
const fails = async () => {
    await expect(start()).rejects.toBeInstanceOf(Exit)
    expect(exits[0]).toBe(1)
}

describe('starting', () => {
    // The first here to start the server, so it also loads all of it: on a busy runner that can pass 5 s.
    it('lists what to fix in the configuration, whole', async () => {
        delete process.env.GRANT_MASTER_KEY

        await fails()

        expect(consoleError.mock.calls[0]).toEqual([
            'Grant cannot start, the configuration is invalid:\n  GRANT_MASTER_KEY: is required'
        ])
    }, 30_000)

    it('says only the class of anything else that stops the configuration loading', async () => {
        vi.doMock('./config.ts', () => ({
            ConfigError: class extends Error {},
            loadConfig: () => {
                throw driverError()
            }
        }))

        await fails()
        vi.doUnmock('./config.ts')

        expect(JSON.parse(consoleError.mock.calls[0]?.[0] as string)).toEqual({
            ...DRIVER,
            msg: 'Grant cannot start: could not load the configuration'
        })
    })

    it.each(['ECONNREFUSED', '28P01', '3D000'])(
        'says why the database could not be opened: %s',
        async (code) => {
            state.openSqlite = () => {
                throw driverError(code)
            }

            await fails()

            expect(errorsLogged()).toMatchObject([
                { level: 60, ...DRIVER, code, msg: expect.stringContaining('check GRANT_DATABASE_URL') }
            ])
        }
    )

    it('asks what is refused of the database it was given and the failure it got', async () => {
        const refusedDatabase = vi.fn(() => 'refused: /data')
        vi.doMock('./database-access.ts', () => ({ refusedDatabase }))
        const failure = driverError('SQLITE_READONLY')
        state.openSqlite = () => {
            throw failure
        }

        await fails()
        vi.doUnmock('./database-access.ts')

        expect(refusedDatabase).toHaveBeenCalledWith(process.env.GRANT_DATABASE_URL, failure)
        expect(errorsLogged()).toMatchObject([{ code: 'SQLITE_READONLY', msg: 'refused: /data' }])
    })

    it('keeps its own word on a database URL it cannot read', async () => {
        process.env.GRANT_DATABASE_URL = `mysql://grant:${SECRET}@db/grant`

        await fails()

        expect(errorsLogged()).toMatchObject([
            { reason: 'GRANT_DATABASE_URL must start with file: (SQLite) or postgres:// (Postgres).' }
        ])
    })

    it('says by class what failed on an idle Postgres connection', async () => {
        process.env.GRANT_DATABASE_URL = `postgres://grant:${SECRET}@db.invalid/grant`
        state.openPg = async (_url, options) => {
            options.onError(driverError('57P01'))
            return store()
        }

        await start()

        expect(errorsLogged()).toEqual([{ level: 50, ...DRIVER, code: '57P01', msg: 'postgres pool error' }])
    })

    it('warns that it waits for another server to migrate Postgres', async () => {
        process.env.GRANT_DATABASE_URL = `postgres://grant:${SECRET}@db.invalid/grant`
        state.openPg = async (_url, options) => {
            options.onMigrationWait('waiting for another server')
            return store()
        }

        await start()

        expect(logged()).toContainEqual({ level: 40, msg: 'waiting for another server' })
    })

    it.each(['SIGTERM', 'SIGINT'])(
        'stops at once on %s while Postgres is not yet open',
        async (signal) => {
            process.env.GRANT_DATABASE_URL = `postgres://grant:${SECRET}@db.invalid/grant`
            state.openPg = () => new Promise(() => {})
            const listeners = () => process.listenerCount(signal)
            const before = listeners()
            const raised: (() => void)[] = []
            vi.spyOn(process, 'once').mockImplementation((event, listener) => {
                if (event === signal) raised.push(() => listener(signal))
                return process
            })

            void start()
            await vi.waitFor(() => expect(raised).toHaveLength(1), { timeout: 30_000 })

            expect(raised[0]).toThrow(Exit)
            expect(exits).toEqual([0])
            expect(logged()).toContainEqual({ level: 30, signal, msg: 'stopping' })
            expect(listeners()).toBe(before)
        },
        30_000
    )

    it('says when the master keys cannot be read', async () => {
        state.openSqlite = () => store({ secretKekIds: () => Promise.reject(driverError('SQLITE_CORRUPT')) })

        await fails()

        expect(errorsLogged()[0]).toMatchObject({
            code: 'SQLITE_CORRUPT',
            msg: 'cannot read which master keys sealed the stored secrets'
        })
    })

    it('names the master key that is missing', async () => {
        state.openSqlite = () => store({ secretKekIds: async () => ['0123456789abcdef'] })

        await fails()

        expect(errorsLogged()[0]).toMatchObject({ code: 'KEK_MISSING', kekIds: ['0123456789abcdef'] })
    })

    it('says when first-run setup cannot be prepared', async () => {
        state.startSetup = () => Promise.reject(driverError())

        await fails()

        expect(errorsLogged()).toMatchObject([{ ...DRIVER, msg: 'cannot prepare first-run setup' }])
    })

    it.each([
        ['turned off', { GRANT_AUTH_PASSKEY: 'false' }],
        ['impossible at a plain http address', { GRANT_BASE_URL: 'http://grant.test' }]
    ])('warns that step-up is refused where passkeys are %s', async (_, set) => {
        Object.assign(process.env, set)

        await start()

        expect(logged()).toContainEqual(
            expect.objectContaining({
                level: 40,
                msg: expect.stringMatching(
                    /Grant refuses .+ step-up guard, and to set the secret of the older/
                )
            })
        )
    })

    it('gives the app a logger that never writes an error whole', async () => {
        await start()
        ;(state.app as AppOptions).log?.error({ err: driverError() }, 'failed')

        expect(errorsLogged()).toEqual([{ level: 50, err: DRIVER, msg: 'failed' }])
    })

    it('says when a token’s use could not be recorded, and when it cannot stop cleanly', async () => {
        state.openSqlite = () => store({ close: () => Promise.reject(driverError('SQLITE_BUSY')) })
        await start()
        ;(state.app as AppOptions).identity?.tokens?.ports.onTouchFailed?.(driverError())
        vi.mocked(process.exit).mockImplementation((code) => void exits.push(code) as never)
        stop?.()
        await vi.waitFor(() => expect(exits).toContain(1))

        expect(logged().filter((entry) => entry.errorName)).toMatchObject([
            { level: 40, ...DRIVER, msg: 'could not record when an API token was used' },
            { level: 50, code: 'SQLITE_BUSY', msg: 'could not stop cleanly' }
        ])
    })
})

describe('running runs', () => {
    const mocked = ['./jobs.ts', './approval-expiry.ts', './release-cards.ts']

    afterEach(() => {
        for (const module of mocked) vi.doUnmock(module)
    })

    it.each<[string, string[], boolean]>([
        ['all', ['run.dispatch', 'run.reconcile'], true],
        ['web', [], true],
        ['worker', ['run.dispatch', 'run.reconcile'], false]
    ])('wires them into a %s process', async (role, handled, serves) => {
        const runner = vi.fn((_: { handlers: object }) => ({ start() {}, stop: async () => {} }))
        const scheduled = vi.fn((_: unknown, __: { tasks: Array<{ name: string }> }) => ({
            maintenance: { stop: async () => {} },
            approvals: { stop: async () => {} }
        }))
        const cards = vi.fn((_: { runActions?: boolean }) => async () => {})

        vi.doMock('./jobs.ts', async (original) => ({
            ...(await original<object>()),
            createJobRunner: runner
        }))
        vi.doMock('./approval-expiry.ts', () => ({ startMaintenance: scheduled }))
        vi.doMock('./release-cards.ts', () => ({ releaseCardHandler: cards }))
        process.env.GRANT_ROLE = role

        await start()

        const app = state.app as AppOptions | undefined
        const runs = Object.keys(runner.mock.calls[0]?.[0].handlers ?? {}).filter((type) =>
            type.startsWith('run.')
        )
        const scans = scheduled.mock.calls[0]?.[1].tasks.filter((task) => task.name === 'run.reconcile')

        expect(runs).toEqual(handled)
        expect(scans ?? []).toHaveLength(handled.length ? 1 : 0)
        // Cards offer to run where this process posts them; the API takes callbacks, and a press gets a link.
        expect(cards.mock.calls.map(([options]) => options.runActions)).toEqual(role === 'web' ? [] : [true])
        expect(app?.runs !== undefined).toBe(serves)
        expect(app?.identity?.hooks?.runActions).toBe(serves ? true : undefined)
    })
})

describe('what pages follow', () => {
    it('is told of a write through the store the routes are given, and of sign-in’s member writes', async () => {
        state.openSqlite = () => store({ discardDraft: async () => true })
        await start()
        const heard: Change[] = []
        ;(state.feed as ChangeFeed).listen((change) => heard.push(change))

        await (state.app as AppOptions).identity?.projects?.store.discardDraft('d1', 1, new Date())
        const members = state.auth as AuthConfig
        members.onMemberRemoved?.({ organizationId: 'o1', userId: 'u1' } as never)

        expect(heard).toEqual([
            { kind: 'draft', revisionId: 'd1' },
            { kind: 'access', orgId: 'o1', userId: 'u1' }
        ])
    })

    it('reaches an open stream from a write, through what the server is composed of', async () => {
        state.openSqlite = () =>
            store({
                discardDraft: async () => true,
                getRevision: async () => ({ projectId: 'p1' }),
                getProject: async () => ({ id: 'p1', orgId: 'o1' })
            })
        await start()
        const app = state.app as AppOptions
        const stream = app.identity?.live?.hub.open({
            userId: 'u1',
            orgId: 'o1',
            orgRole: 'owner',
            activeOrganizationId: 'o1',
            headers: new Headers()
        })
        if (typeof stream !== 'object') throw new Error(`no stream: ${stream}`)

        await app.identity?.projects?.store.discardDraft('d1', 1, new Date())

        await expect(stream.next(2000)).resolves.toEqual([{ kind: 'draft', projectId: 'p1' }])
        stream.close()
    })

    it('lets open pages go before it stops taking requests, so that none holds it up', async () => {
        await start()
        const stream = (state.app as AppOptions).identity?.live?.hub.open({
            userId: 'u1',
            orgId: 'o1',
            orgRole: 'owner',
            activeOrganizationId: 'o1',
            headers: new Headers()
        })
        if (typeof stream !== 'object') throw new Error(`no stream: ${stream}`)
        const atClose: unknown[] = []
        state.serverClosing = () => atClose.push(stream.ended)
        vi.mocked(process.exit).mockImplementation((code) => void exits.push(code) as never)

        stop?.()

        await vi.waitFor(() => expect(exits).toEqual([0]))
        expect(atClose).toEqual(['stopping'])
    })

    it('on Postgres goes through its feed, which is closed before the database is', async () => {
        const done: string[] = []
        const told: Change[] = []
        state.between = {
            tell: (change: Change) => told.push(change),
            listen: () => () => {},
            hearing: () => false,
            close: async () => void done.push('feed')
        }
        process.env.GRANT_DATABASE_URL = `postgres://grant:${SECRET}@db.invalid/grant`
        state.openPg = async () =>
            store({ discardDraft: async () => true, close: async () => void done.push('database') })
        await start()

        await (state.app as AppOptions).identity?.projects?.store.discardDraft('d1', 1, new Date())
        vi.mocked(process.exit).mockImplementation((code) => void exits.push(code) as never)
        stop?.()
        await vi.waitFor(() => expect(exits).toEqual([0]))

        expect(done).toEqual(['feed', 'database'])
        expect(told).toEqual([{ kind: 'draft', revisionId: 'd1' }])
    })
})
