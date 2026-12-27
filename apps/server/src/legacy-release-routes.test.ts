// SPDX-License-Identifier: Apache-2.0
// The front of the older release route: the switch, what is checked before anything in the body is used,
// the limits, and the answers byte for byte (.plan/15 §7.5).

import type { OrgSecretRow } from '@grantgate/db'
import { describe, expect, it, vi } from 'vitest'
import { type Answer, posted, recorded } from './legacy-release-answers.ts'
import {
    LEGACY_SECRET_NAME,
    type LegacyReleaseOptions,
    legacyReleaseRoutes,
    MAX_HELD_BYTES,
    MAX_HELD_PER_ADDRESS,
    MAX_LEGACY_BODY
} from './legacy-release-routes.ts'
import { asIfSent } from './rate-limit.fixtures.ts'
import { createSecretVault } from './secret-vault.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

const ORG = '00000000-0000-7000-8000-000000000001'
const SECRET = 'correct-horse-battery-staple-correct-horse'
const vault = createSecretVault([Buffer.alloc(32, 7).toString('base64')])

const row = (value = SECRET): OrgSecretRow => ({
    id: '00000000-0000-7000-8000-000000000002',
    name: LEGACY_SECRET_NAME,
    version: 1,
    ...vault.seal({ orgId: ORG, secretId: '00000000-0000-7000-8000-000000000002', version: 1 }, value),
    updatedAt: new Date('2026-12-25T00:00:00.000Z')
})

function setup(overrides: Partial<LegacyReleaseOptions> = {}) {
    let now = Date.parse('2026-12-25T00:00:00.000Z')
    let address: string | null = '11.0.0.1'
    const lines: Array<{ level: string; fields: Record<string, unknown>; message: string }> = []
    const at = (level: string) => (fields: object, message: string) => {
        lines.push({ level, fields: fields as Record<string, unknown>, message })
    }
    const store = {
        findOrganizationBySlug: vi.fn(async (slug: string) => (slug === 'acme' ? ORG : undefined)),
        readOrgSecret: vi.fn(async (): Promise<OrgSecretRow | undefined> => row())
    }
    const releaseReady = vi.fn(async (_orgId: string, _fields: Record<string, unknown>) => posted('card'))
    const deployResult = vi.fn(async (_orgId: string, _fields: Record<string, unknown>) =>
        recorded('run_ended')
    )
    const app = legacyReleaseRoutes({
        organization: 'acme',
        store,
        vault,
        clock: { now: () => new Date(now) },
        clientIp: () => address,
        log: { info: at('info'), warn: at('warn'), error: at('error') },
        releaseReady,
        deployResult,
        ...overrides
    })
    const answers: string[] = []
    const post = async (body: string | ReadableStream<Uint8Array> | null, init: RequestInit = {}) => {
        const response = await app.request('/release', {
            method: 'POST',
            body,
            duplex: 'half',
            ...init
        } as RequestInit)
        const text = await response.text()

        answers.push(text)

        return { status: response.status, text, headers: response.headers }
    }
    const send = (value: unknown, init?: RequestInit) => post(JSON.stringify(value), init)

    return {
        post,
        send,
        store,
        releaseReady,
        deployResult,
        lines,
        answers,
        later: (ms: number) => {
            now += ms
        },
        from: (ip: string | null) => {
            address = ip
        }
    }
}

const release = {
    secret: SECRET,
    kind: 'release-ready',
    repository: 'acme/web',
    release_tag: 'v1.2.3'
}

/** A body that sends `first` and then nothing until told to end. */
function open(first = '') {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined
    const body = new ReadableStream<Uint8Array>({
        start(given) {
            controller = given

            if (first) given.enqueue(new TextEncoder().encode(first))
        }
    })

    return {
        body,
        end(rest = '') {
            if (rest) controller?.enqueue(new TextEncoder().encode(rest))
            controller?.close()
        }
    }
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 10))

const exact = {
    off: [404, '{"error":"not found"}'],
    invalid: [400, '{"ok":false,"error":"invalid json"}'],
    unauthorized: [401, '{"ok":false,"error":"unauthorized"}'],
    unknownKind: [200, '{"ok":false,"error":"unknown kind"}'],
    deployResult: [200, '{"ok":true}'],
    deployNotHere: [
        200,
        '{"ok":false,"error":"deploy results are not taken by this Grant process. Send them to the address of the Grant web app."}'
    ],
    internal: [200, '{"ok":false,"error":"internal error; see the server log"}'],
    card: [200, '{"ok":true,"posted":"card"}'],
    tooSlow: [408, '{"ok":false,"error":"the body did not arrive in time"}'],
    tooLarge: [413, '{"ok":false,"error":"body too large"}'],
    tooMany: [429, '{"ok":false,"error":"too many requests"}'],
    busy: [503, '{"ok":false,"error":"busy, try again"}']
} as const

const answered = async (response: Promise<{ status: number; text: string }>) => {
    const { status, text } = await response

    return [status, text]
}

describe('POST /internal/release, before the secret has matched (PV-30)', () => {
    it.each([
        ['the variable is unset', { organization: undefined }],
        ['no organization has that slug', { organization: 'globex' }]
    ])('answers 404 and reads nothing when %s', async (_name, overrides) => {
        const route = setup(overrides)
        const pull = vi.fn()
        const body = new ReadableStream({ pull }, { highWaterMark: 0 })

        await expect(answered(route.post(body))).resolves.toEqual(exact.off)
        await expect(answered(route.send(release))).resolves.toEqual(exact.off)
        expect(pull).not.toHaveBeenCalled()
        expect(route.store.readOrgSecret).not.toHaveBeenCalled()
        expect(route.releaseReady).not.toHaveBeenCalled()
    })

    it.each(['', '{', 'secret=x', '{"secret":"x",}', '\u0000'])(
        'answers invalid json to %j',
        async (body) => {
            const route = setup()

            await expect(answered(route.post(body))).resolves.toEqual(exact.invalid)
            expect(route.releaseReady).not.toHaveBeenCalled()
        }
    )

    it.each([
        ['no secret', { kind: 'release-ready' }],
        ['a wrong secret', { ...release, secret: 'wrong' }],
        ['the start of the secret', { ...release, secret: SECRET.slice(0, -1) }],
        ['more than the secret', { ...release, secret: `${SECRET} ` }],
        ['an empty secret', { ...release, secret: '' }],
        ['a secret that is no string', { ...release, secret: [SECRET] }],
        ['an array', [release]],
        ['a string', SECRET],
        ['null', null],
        ['a number', 1]
    ])('refuses %s', async (_name, body) => {
        const route = setup()

        await expect(answered(route.send(body))).resolves.toEqual(exact.unauthorized)
        expect(route.releaseReady).not.toHaveBeenCalled()
    })

    it('refuses everyone while no secret is stored', async () => {
        const route = setup()
        route.store.readOrgSecret.mockResolvedValue(undefined)

        await expect(answered(route.send(release))).resolves.toEqual(exact.unauthorized)
        await expect(answered(route.send({ ...release, secret: '' }))).resolves.toEqual(exact.unauthorized)
        expect(route.releaseReady).not.toHaveBeenCalled()
    })

    it('refuses, and says why in the log only, when the stored secret cannot be opened', async () => {
        const route = setup()
        route.store.readOrgSecret.mockResolvedValue({ ...row(), version: 2 })

        await expect(answered(route.send(release))).resolves.toEqual(exact.unauthorized)
        expect(route.lines.map(({ level }) => level)).toContain('error')
        expect(route.releaseReady).not.toHaveBeenCalled()
    })

    it('answers the fixed text when the database fails, and logs no message of it', async () => {
        const route = setup()
        route.store.readOrgSecret.mockRejectedValue(new Error(`bound values: ${SECRET}`))

        await expect(answered(route.send(release))).resolves.toEqual(exact.internal)
        expect(route.lines).toHaveLength(1)
        expect(JSON.stringify(route.lines)).not.toContain('bound values')
    })
})

describe('POST /internal/release, once the secret has matched (PV-30)', () => {
    it('hands a release-ready over without the secret, and answers what it is told', async () => {
        const route = setup()

        await expect(answered(route.send(release))).resolves.toEqual(exact.card)

        const { secret: _secret, ...fields } = release
        expect(route.releaseReady).toHaveBeenCalledExactlyOnceWith(ORG, fields)
    })

    it('hands a deploy-result over in the same way, to its own handler', async () => {
        const route = setup()
        const sent = { ...release, kind: 'deploy-result' }

        await expect(answered(route.send(sent))).resolves.toEqual(exact.deployResult)

        const { secret: _secret, ...fields } = sent
        expect(route.deployResult).toHaveBeenCalledExactlyOnceWith(ORG, fields)
        expect(route.releaseReady).not.toHaveBeenCalled()
    })

    it.each([
        ['another kind', 'deploy', exact.unknownKind],
        ['no kind', undefined, exact.unknownKind],
        ['a kind that is no string', ['release-ready'], exact.unknownKind]
    ])('answers %s without doing anything', async (_name, kind, expected) => {
        const route = setup()

        await expect(answered(route.send({ ...release, kind }))).resolves.toEqual(expected)
        expect(route.releaseReady).not.toHaveBeenCalled()
        expect(route.deployResult).not.toHaveBeenCalled()
    })

    it('takes no deploy result where the process serves no run callbacks', async () => {
        const route = setup({ deployResult: undefined })

        await expect(answered(route.send({ ...release, kind: 'deploy-result' }))).resolves.toEqual(
            exact.deployNotHere
        )
    })

    it('records each use with the repository, tag and kind, cut short, and nothing else of the body', async () => {
        const route = setup()

        await route.send({ ...release, release_tag: 'v'.repeat(1000), changes: ['a secret plan'] })

        expect(route.lines).toEqual([
            {
                level: 'info',
                message: 'legacy_shim.used',
                fields: {
                    event: 'legacy_shim.used',
                    orgId: ORG,
                    repository: 'acme/web',
                    tag: 'v'.repeat(200),
                    kind: 'release-ready',
                    outcome: 'card',
                    status: 200
                }
            }
        ])
    })

    it('answers the fixed text when the work fails, and records the use', async () => {
        const route = setup()
        route.releaseReady.mockRejectedValue(new Error(`could not write ${SECRET}`))

        await expect(answered(route.send(release))).resolves.toEqual(exact.internal)
        expect(route.lines.map(({ message }) => message)).toEqual([
            'the older release route failed',
            'legacy_shim.used'
        ])
        expect(JSON.stringify(route.lines)).not.toContain('could not write')
    })

    it('needs no cookie and reads none', async () => {
        const route = setup()

        await expect(
            answered(route.send(release, { headers: { cookie: 'grant.session_token=x' } }))
        ).resolves.toEqual(exact.card)
    })
})

describe('limits of POST /internal/release (PV-30)', () => {
    it('refuses a body over the limit, declared or not', async () => {
        const route = setup()
        const long = JSON.stringify({ ...release, padding: 'x'.repeat(MAX_LEGACY_BODY) })

        await expect(answered(route.post(long))).resolves.toEqual(exact.tooLarge)
        await expect(
            answered(route.send(release, { headers: { 'content-length': String(MAX_LEGACY_BODY + 1) } }))
        ).resolves.toEqual(exact.tooLarge)

        const streamed = open(long)
        streamed.end()

        await expect(answered(route.post(streamed.body))).resolves.toEqual(exact.tooLarge)
        expect(route.releaseReady).not.toHaveBeenCalled()
    })

    it('gives a body that does not arrive a limited time, and says that it was the time', async () => {
        const route = setup({ timeoutMs: 20 })

        await expect(answered(route.post(open('{').body))).resolves.toEqual(exact.tooSlow)
        expect(route.lines.at(-1)?.fields).toMatchObject({ reason: 'body_too_slow' })
    })

    it('answers invalid json to a sender that went away before its body arrived', async () => {
        const route = setup()
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.error(new Error('aborted'))
            }
        })

        await expect(answered(route.post(body))).resolves.toEqual(exact.invalid)
        expect(route.lines.at(-1)?.fields).toMatchObject({ reason: 'body_not_received' })
    })

    it('stops logging and answers 429 to an address it has refused 30 times', async () => {
        const route = setup()
        const wrong = { ...release, secret: 'wrong' }

        const guess = () => answered(route.send(wrong))

        await expect(asIfSent(29, guess)).resolves.toEqual(exact.unauthorized)
        await expect(guess()).resolves.toEqual(exact.unauthorized)

        const logged = route.lines.length
        const refused = await route.send(wrong)

        expect([refused.status, refused.text]).toEqual(exact.tooMany)
        expect(refused.headers.get('retry-after')).toBe('60')
        await expect(answered(route.post('{'))).resolves.toEqual(exact.tooMany)
        expect(route.lines).toHaveLength(logged)

        // Another address still has its own count.
        route.from('11.0.0.2')
        await expect(answered(route.send(wrong))).resolves.toEqual(exact.unauthorized)

        route.from('11.0.0.1')
        route.later(60_000)
        await expect(answered(route.send(wrong))).resolves.toEqual(exact.unauthorized)
    })

    it.each(['11.0.0.1', null])(
        'still takes the right secret from an address that is over its count (%s)',
        async (address) => {
            const route = setup()
            route.from(address)

            await asIfSent(40, () => route.send({ ...release, secret: 'wrong' }))

            await expect(answered(route.send(release))).resolves.toEqual(exact.card)
            expect(route.releaseReady).toHaveBeenCalledOnce()
        }
    )

    it('holds only so many bytes of bodies at once, and frees them when each request ends', async () => {
        const route = setup({ maxHeldBytes: 4096, timeoutMs: 1000 })
        const first = open(' ')
        const held = route.post(first.body)
        await settled()

        await expect(answered(route.send(release))).resolves.toEqual(exact.busy)
        expect(route.releaseReady).not.toHaveBeenCalled()

        first.end(JSON.stringify({ secret: 'wrong' }))
        await expect(answered(held)).resolves.toEqual(exact.unauthorized)
        await expect(answered(route.send(release))).resolves.toEqual(exact.card)
    })

    it('frees the bytes only after the request has been judged', async () => {
        let finish: ((answer: Answer) => void) | undefined
        const route = setup({
            maxHeldBytes: 4096,
            releaseReady: () => new Promise<Answer>((resolve) => (finish = resolve))
        })
        const held = route.send(release)
        await settled()

        await expect(answered(route.send(release))).resolves.toEqual(exact.busy)

        finish?.(posted('card'))
        await expect(answered(held)).resolves.toEqual(exact.card)
    })

    it('lets connections that send nothing use up none of that room', async () => {
        const route = setup({ maxHeldBytes: 4096, timeoutMs: 100 })
        const idle = Array.from({ length: 20 }, () => route.post(open().body))
        await settled()

        await expect(answered(route.send(release))).resolves.toEqual(exact.card)

        for (const response of idle) {
            await expect(answered(response)).resolves.toEqual(exact.tooSlow)
        }
    })

    it('counts what a body makes the server allocate, not only what was sent', async () => {
        const route = setup({ maxHeldBytes: 4095 })

        await expect(answered(route.send(release))).resolves.toEqual(exact.busy)
    })

    describe('one caller’s share of that room', () => {
        /** Two stalled bodies from the address now set, which fill a share of 8 KB. */
        const stall = async (route: ReturnType<typeof setup>) => {
            const bodies = [open(' '), open(' ')]
            const held = bodies.map((body) => route.post(body.body))
            await settled()

            return async () => {
                for (const body of bodies) body.end()
                await Promise.all(held)
            }
        }
        const shared = () => setup({ maxHeldBytesPerAddress: 8192, timeoutMs: 1000 })

        it('is all one public address can take', async () => {
            const route = shared()
            const done = await stall(route)

            await expect(answered(route.send(release))).resolves.toEqual(exact.busy)
            route.from('11.0.0.2')
            await expect(answered(route.send(release))).resolves.toEqual(exact.card)

            await done()
            route.from('11.0.0.1')
            await expect(answered(route.send(release))).resolves.toEqual(exact.card)
        })

        it('counts the addresses of one IPv6 /64 as one', async () => {
            const route = shared()
            route.from('2a00:1450:4000::1')
            const done = await stall(route)

            route.from('2a00:1450:4000::2')
            await expect(answered(route.send(release))).resolves.toEqual(exact.busy)
            await done()
        })

        // A proxy's address stands for everyone behind it, and a share of its own would be everyone's.
        it.each(['10.0.0.1', '127.0.0.1', '172.18.0.1', '::1', 'fd00::1', '::ffff:192.168.1.1', null])(
            'does not bound an address that may be many callers’ (%s)',
            async (address) => {
                const route = shared()
                route.from(address)
                const done = await stall(route)

                await expect(answered(route.send(release))).resolves.toEqual(exact.card)
                await done()
            }
        )

        it('is a few bodies’ worth', () => {
            expect(MAX_HELD_PER_ADDRESS).toBe(4 * MAX_LEGACY_BODY)
            expect(MAX_HELD_PER_ADDRESS).toBeLessThan(MAX_HELD_BYTES)
        })
    })

    it('parses nothing while it waits for the secret, so no unchecked object is held across a wait', async () => {
        let arrive: ((stored: OrgSecretRow) => void) | undefined
        const route = setup()
        route.store.readOrgSecret.mockImplementation(() => new Promise((resolve) => (arrive = resolve)))
        const parse = vi.spyOn(JSON, 'parse')
        const marked = JSON.stringify({ ...release, secret: 'wrong', marker: 'unchecked' })
        const parsed = () => parse.mock.calls.filter(([text]) => text === marked).length

        const answer = route.post(marked)
        await settled()
        expect(parsed()).toBe(0)

        arrive?.(row())
        await expect(answered(answer)).resolves.toEqual(exact.unauthorized)
        expect(parsed()).toBe(1)
        parse.mockRestore()
    })

    it('never writes the secret to a log or an answer', async () => {
        const route = setup()

        await route.send(release)
        await route.send({ ...release, secret: `${SECRET}x` })
        await route.send({ ...release, kind: 'deploy-result' })
        await route.send({ ...release, kind: 'other' })
        await route.post(`{"secret":"${SECRET}"`)
        route.releaseReady.mockRejectedValueOnce(new Error(SECRET))
        await route.send(release)

        expect(JSON.stringify([route.lines, route.answers])).not.toContain(SECRET)
    })
})
