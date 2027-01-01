// SPDX-License-Identifier: Apache-2.0
// What a message to the Chat app is answered with, over the real SQLite store. The route and the connector
// are in hooks.test.ts.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ReleaseStatus } from '@grantgate/config-model'
import type { InteractionReply } from '@grantgate/connector-sdk'
import { createTestClock } from '@grantgate/connector-sdk/testing'
import { parseVersion, type ReleaseVersion, uuidv7Generator, versionSortKey } from '@grantgate/core'
import { type InboundConnection, openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeAuth, type Person } from './auth.fixtures.ts'
import { type ReadinessOptions, readiness } from './chat-readiness.ts'
import { publishConfig, releaseType, ship } from './link.fixtures.ts'

const BASE = 'https://grant.test'
const SPACE = 'spaces/AAAA'
const NOW = new Date('2026-12-10T10:00:00Z')
const clock = createTestClock(NOW)
const ids = uuidv7Generator(clock)

let dir: string
let store: Store
let orgId: string
let connection: InboundConnection
let people: Map<string, Person>
let errors: unknown[]

// biome-ignore lint/suspicious/noExplicitAny: the store exposes its database as unknown.
const sql = (text: string) => (store.authDatabase.db as any).$client.prepare(text)
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000)

async function connect(name: string, status?: 'error' | 'degraded' | 'ok', org = orgId) {
    const id = ids.next()

    await store.createConnection({
        id,
        orgId: org,
        kind: 'google_chat',
        name,
        config: {},
        connectorVersion: '0.0.0',
        createdBy: ids.next(),
        now: NOW,
        secrets: []
    })
    if (status) sql('UPDATE connection SET status = ? WHERE id = ?').run(status, id)

    return id
}

/** A member of `org`, known to Grant by `email`. */
function member(email: string, { role = 'member', verified = true, org = orgId } = {}) {
    const id = ids.next()
    const at = NOW.getTime()

    sql('INSERT OR IGNORE INTO auth_organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)').run(
        org,
        org,
        org,
        at
    )
    sql(
        'INSERT INTO auth_user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(id, 'A', email, Number(verified), at, at)
    sql(
        'INSERT INTO auth_member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(ids.next(), org, id, role, at)
    people.set(id, { id, active: org, roles: { [org]: role } })

    return id
}

interface Project {
    id: string
    revisionId: string
}

/** A published project whose route posts to `spaces`, or with channels nothing routes to. */
async function project(
    slug: string,
    {
        name = slug,
        spaces = [SPACE],
        type = 'Web',
        via = connection.id,
        org = orgId,
        routed = true,
        locale = 'en'
    } = {}
): Promise<Project> {
    const id = ids.next()

    await store.createProject({ id, orgId: org, slug, name, now: NOW })

    const revisionId = await publishConfig(
        { store, ids, now: NOW, orgId: org, projectId: id },
        null,
        [ship],
        {
            project: { slug, name },
            releaseTypes: [{ ...releaseType, name: type }],
            channels: spaces.map((target, at) => ({
                id: `chat-${at}`,
                kind: 'google_chat',
                connection: via,
                target,
                locale
            })),
            routing:
                routed && spaces.length > 0
                    ? [{ id: 'all', when: 'true', channels: spaces.map((_, at) => `chat-${at}`) }]
                    : []
        }
    )

    return { id, revisionId }
}

async function release(
    { id: projectId, revisionId }: Project,
    tag: string,
    { status = 'ready' as ReleaseStatus, minutes = 5, org = orgId } = {}
) {
    const version = parseVersion('v1.2.0', { scheme: 'semver' }) as ReleaseVersion
    const at = ago(minutes)

    await store.createRelease(
        {
            id: ids.next(),
            orgId: org,
            projectId,
            releaseTypeId: 'web',
            tag,
            version,
            versionSort: versionSortKey(version, at),
            commitSha: null,
            ref: null,
            url: null,
            status,
            source: 'api',
            fields: {},
            revision: 1,
            configRevisionId: revisionId,
            announcedBy: 'token:ci',
            readyAt: at,
            createdAt: at
        },
        { events: [], jobs: [] }
    )
}

interface Asked {
    email?: string
    proven?: boolean
    authoritative?: boolean
    unavailable?: boolean
    direct?: boolean
    space?: string
    user?: string
    hint?: 'noEmail' | 'audienceNotAllowed'
}

const options = (patch: Partial<ReadinessOptions> = {}): ReadinessOptions => ({
    store,
    auth: fakeAuth(people),
    baseUrl: `${BASE}/`,
    clock,
    log: { error: (fields) => errors.push(fields) },
    ...patch
})

const message = ({
    email = 'alex@acme.test',
    proven = true,
    authoritative = proven,
    unavailable,
    direct,
    space = SPACE,
    user = '1',
    hint
}: Asked) =>
    ({
        type: 'interaction.message',
        deliveryId: 'd',
        trigger: direct ? 'direct' : 'mention',
        ...(direct && { direct }),
        text: 'status',
        context: {
            actor: {
                provider: 'google_chat',
                externalId: `users/${user}`,
                email,
                emailVerified: proven,
                identityProven: proven,
                ...(authoritative && { emailAuthoritative: true as const }),
                ...(unavailable && { identityUnavailable: true as const }),
                ...(hint && { identityHintKind: hint, identityHint: 'The hint in English.' })
            },
            requestSigned: false,
            channel: space
        }
    }) as const

type Said = Extract<InteractionReply, { text: string }>

const ask = async (asked: Asked = {}, answer = readiness(options()), signal = new AbortController().signal) =>
    (await answer(connection, message(asked), signal)) as Said

beforeEach(async () => {
    clock.set(NOW)
    dir = mkdtempSync(join(tmpdir(), 'grant-readiness-'))
    store = openSqlite(join(dir, 'grant.db'))
    people = new Map()
    errors = []
    orgId = ids.next()

    const id = await connect('Chat')

    connection = (await store.getInboundConnection(id)) as InboundConnection
    member('alex@acme.test')
})

afterEach(async () => {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
})

describe('a member’s message', () => {
    it('is answered privately with the ready releases of the projects that post to the space (PV-27)', async () => {
        const web = await project('web', { name: 'Web app' })
        const api = await project('api', { spaces: ['spaces/BBBB'] })

        await release(web, 'v1.0.0', { minutes: 3 * 24 * 60 })
        await release(web, 'v1.1.0', { minutes: 130 })
        await release(web, 'v1.2.0', { minutes: 0 })
        await release(web, 'v1.3.0', { status: 'failed' })
        await release(web, 'v1.4.0', { status: 'building' })
        await release(api, 'v9.0.0')

        expect(await ask()).toEqual({
            kind: 'ephemeral',
            text: [
                'Ready to release',
                [
                    'Web app',
                    '• v1.2.0 (Web, just now)',
                    '• v1.1.0 (Web, 2 h ago)',
                    '• v1.0.0 (Web, 3 days ago)'
                ].join('\n')
            ].join('\n\n'),
            link: { label: 'Open releases', url: `${BASE}/projects/${web.id}/releases?org=${orgId}` }
        })
        expect((await ask({ space: 'spaces/BBBB' })).text).toContain('api\n• v9.0.0 (Web, 5 min ago)')
        expect((await ask({ email: 'ALEX@acme.test' })).text).toContain('v1.2.0')
    })

    it('says where nothing is ready, and that there are older ones than it shows', async () => {
        const web = await project('web')

        await project('api')
        for (const at of [1, 2, 3, 4]) await release(web, `v${at}`, { minutes: at })

        const { text, link } = await ask()

        expect(text).toContain('api\nNothing is ready.')
        expect(text).toContain('• v3 (Web, 3 min ago)\nMore are ready in Grant.')
        expect(text).not.toContain('v4')
        expect(link).toEqual({ label: 'Open Grant', url: `${BASE}/projects?org=${orgId}` })
    })

    it('says that no project posts to a space, or that none is published', async () => {
        await project('web', { spaces: ['spaces/BBBB'] })
        await project('api', { via: await connect('Other chat') })

        expect((await ask()).text).toBe(
            'No project posts cards to this space through this connection (archived projects are left out). To see its releases here, add this space as a channel in a project’s configuration, and use it in a route or as the default channel.'
        )
        sql('UPDATE project SET published_revision_id = NULL').run()
        expect((await ask({ direct: true })).text).toBe(
            'No project has a published configuration yet (archived projects are left out).'
        )
    })

    it('takes every project in a direct message, and answers in it plainly', async () => {
        const web = await project('web')
        const api = await project('api', { spaces: [] })

        await release(web, 'v1.0.0')
        await release(api, 'v2.0.0')

        const answer = await ask({ direct: true, space: 'spaces/DM1' })

        expect(answer.kind).toBe('message')
        expect(answer.text).toContain('v1.0.0')
        expect(answer.text).toContain('v2.0.0')
    })

    it('shows five projects, those with something ready first, and says what it leaves out', async () => {
        const idle = []

        for (let at = 0; at < 6; at++) idle.push(await project(`p${at}`))
        expect((await ask()).text).toContain('Nothing is ready in 1 more project.')

        await release(await project('web'), 'v1.0.0')
        const { text } = await ask()

        expect(text.startsWith('Ready to release\n\nweb\n• v1.0.0')).toBe(true)
        expect(text).toContain('Nothing is ready in 2 more projects.')

        for (const each of idle) await release(each, 'v2.0.0')
        expect((await ask()).text).toContain('2 more projects are not shown here: open Grant.')
    })

    it('leaves out archived projects, in a space and in a direct message', async () => {
        const web = await project('web')
        const old = await project('old')

        await release(web, 'v1.0.0')
        await release(old, 'v9.0.0')
        await store.setProjectArchived(orgId, old.id, true, NOW)

        for (const asked of [{}, { direct: true, space: 'spaces/DM1' }]) {
            const { text } = await ask(asked)

            expect(text).toContain('v1.0.0')
            expect(text).not.toContain('v9.0.0')
        }
    })

    it('says that only the first projects were checked, past 50', async () => {
        for (let at = 0; at < 51; at++) {
            await store.createProject({ id: ids.next(), orgId, slug: `p${at}`, name: 'P', now: NOW })
        }

        expect((await ask({ direct: true })).text).toBe(
            'Only the first 50 projects were checked: open Grant for the others.'
        )
    })

    it('counts the 50 among the projects with a channel to the space, not among all', async () => {
        for (let at = 0; at < 51; at++) {
            await store.createProject({ id: ids.next(), orgId, slug: `a${at}`, name: 'A', now: NOW })
        }
        const web = await project('web')

        await release(web, 'v1.0.0')
        const { text, link } = await ask()

        expect(text).toBe('Ready to release\n\nweb\n• v1.0.0 (Web, 5 min ago)')
        expect(link).toEqual({
            label: 'Open releases',
            url: `${BASE}/projects/${web.id}/releases?org=${orgId}`
        })
    })

    it('counts only channels that a route, an action or the default channel uses', async () => {
        const web = await project('web', { routed: false })
        const at = { store, ids, now: NOW, orgId, projectId: web.id }
        const channels = [{ id: 'chat-0', kind: 'google_chat', connection: connection.id, target: SPACE }]

        await release(web, 'v1.0.0')
        expect((await ask()).text).toContain('use it in a route or as the default channel.')
        expect((await ask({ direct: true })).text).toContain('v1.0.0')

        const notified = await publishConfig(
            at,
            web.revisionId,
            [{ ...ship, notify: [{ events: ['run.finished'], channels: ['chat-0'] }] }],
            { project: { slug: 'web', name: 'web' }, channels }
        )

        expect((await ask()).text).toContain('v1.0.0')

        await publishConfig(at, notified, [ship], {
            project: { slug: 'web', name: 'web', defaultChannel: 'chat-0' },
            channels
        })
        expect((await ask()).text).toContain('v1.0.0')
    })

    it('links to one project only where the answer is all about it', async () => {
        await release(await project('web'), 'v1.0.0')
        expect((await ask()).link?.label).toBe('Open releases')

        const api = await project('api')

        sql('UPDATE config_revision SET document = ? WHERE id = ?').run('{}', api.revisionId)
        expect((await ask()).link).toEqual({ label: 'Open Grant', url: `${BASE}/projects?org=${orgId}` })
    })

    it('breaks every link a name holds, and drops what hides or reorders text', async () => {
        member('owner@acme.test', { role: 'owner' })
        const web = await project('web', { name: 'www.example.com', type: 'see https://a.test' })

        await release(web, 'v1.2.0')
        sql('UPDATE release SET tag = ?').run(
            'v1.2.0-rc.final\u202e\u200b\u2028\n\u0007.example.co.th http://x.test v1-i❤.ws'
        )
        await connect('ตัวอย่าง.ไทย\u200f', 'error')

        const { text } = await ask({ email: 'owner@acme.test' })
        /** `·` marks where a zero-width space breaks a link. */
        const broken = (name: string) => name.replaceAll('·', '\u200B')

        expect(text).toContain(broken('\nwww.·example.·com\n'))
        expect(text).toContain(
            broken('• v1.2.0-rc.·final.·example.·co.·th http:·//x.·test v1-i❤.·ws (see https:·//a.·test,')
        )
        expect(text).toContain(broken('“ตัวอย่าง.·ไทย”'))
        for (const hidden of ['\u202e', '\u200f', '\u2028', '\u0007', '://'])
            expect(text).not.toContain(hidden)
    })

    it('leaves out whole projects that do not fit, says so, and keeps its notes', async () => {
        member('owner@acme.test', { role: 'owner' })
        for (let at = 0; at < 5; at++) {
            const each = await project(`p${at}`, { name: 'n'.repeat(60), type: 't'.repeat(60) })

            for (const tag of ['a', 'b', 'c']) await release(each, `${tag}${'x'.repeat(200)}`)
            await connect(`${at}${'c'.repeat(90)}`, 'error')
        }

        const { text } = await ask({ email: 'owner@acme.test' })

        expect(text.length).toBeLessThanOrEqual(3000)
        expect(text).toContain('Not everything fits here: open Grant for the rest.')
        expect(text.match(/has a failing check/g)).toHaveLength(5)
        expect(text).toContain(`a${'x'.repeat(78)}…`)
        expect(text).not.toContain('x'.repeat(80))
    })

    const limit = async (projectIds: string[] | null) =>
        expect(
            await store.updateConnection(
                { orgId },
                { id: connection.id, expectedRowVersion: 1, projectIds, by: ids.next(), now: NOW }
            )
        ).toMatchObject({ status: 'updated' })

    it.each([
        ['a space', {}],
        ['a direct message', { direct: true, space: 'spaces/DM1' }]
    ])('leaves out in %s the projects that may not use the connection', async (_where, asked) => {
        const web = await project('web')
        const api = await project('api')

        await release(web, 'v1.0.0')
        await release(api, 'v2.0.0')
        await limit([api.id])

        const { text } = await ask(asked)

        expect(text).toContain('v2.0.0')
        expect(text).not.toContain('v1.0.0')
        expect(text).not.toContain('web')
    })

    it.each([
        [
            'a space',
            {},
            'No project posts cards to this space through this connection (archived projects, and those that may not use this connection, are left out).'
        ],
        [
            'a direct message',
            { direct: true, space: 'spaces/DM1' },
            'No project has a published configuration yet (archived projects, and those that may not use this connection, are left out).'
        ]
    ])('says in %s that projects were left out for it, where none is left', async (_where, asked, said) => {
        await release(await project('web'), 'v1.0.0')
        await limit([])

        const { text } = await ask(asked)

        expect(text).toContain(said)
        expect(text).not.toContain('v1.0.0')
    })

    it('tells owners and admins of failing connections, and no one else', async () => {
        member('admin@acme.test', { role: 'admin' })
        await project('web')
        await connect('Prod chat', 'error')
        await connect('Slow chat', 'degraded')
        await connect('Elsewhere', 'error', ids.next())

        const { text } = await ask({ email: 'admin@acme.test' })

        expect(text).toContain(
            'Connection “Prod chat” has a failing check. Open Connections in Grant to fix it.'
        )
        expect(text).not.toContain('Slow chat')
        expect(text).not.toContain('Elsewhere')
        expect((await ask()).text).not.toContain('Connection')
    })
})

describe('what could not be read', () => {
    it('is said for that project, and is not “nothing is ready”', async () => {
        await release(await project('web'), 'v1.0.0')
        const api = await project('api', { name: 'API' })
        const listReleases: Store['listReleases'] = (scope, query) =>
            query.projectId === api.id ? Promise.reject(new Error('down')) : store.listReleases(scope, query)
        const { text } = await ask({}, readiness(options({ store: { ...store, listReleases } })))

        expect(text).toContain('• v1.0.0')
        expect(text).toContain('Could not check: API. Ask again, or open Grant.')
        expect(text).not.toContain('Nothing is ready')
        expect(errors).toHaveLength(1)
    })

    it('is said of a project whose configuration cannot be read, without saying no project posts here', async () => {
        const web = await project('web', { name: 'Web app' })

        sql('UPDATE config_revision SET document = ? WHERE id = ?').run('{}', web.revisionId)

        expect((await ask()).text).toBe('Could not check: Web app. Ask again, or open Grant.')
    })

    it('is said of connections, to those who are told of them', async () => {
        member('owner@acme.test', { role: 'owner' })
        const listConnections = () => Promise.reject(new Error('down'))
        const { text } = await ask(
            { email: 'owner@acme.test' },
            readiness(options({ store: { ...store, listConnections } }))
        )

        expect(text).toContain('Could not check the connections.')
    })

    it.each<[string, Partial<ReadinessOptions['store']>]>([
        ['the projects', { listProjectsByChannel: () => Promise.reject(new Error('down')) }],
        ['who the member is', { memberByVerifiedEmail: () => Promise.reject(new Error('down')) }]
    ])('answers that it could not check, where %s cannot be read', async (_, broken) => {
        const { text } = await ask({}, readiness(options({ store: { ...store, ...broken } })))

        expect(text).toBe('Grant could not check this just now. Ask again in a moment, or open Grant.')
        expect(errors).toHaveLength(1)
    })

    it('is said, and nothing is read, where the proof of who asks could not be looked at', async () => {
        const memberByVerifiedEmail = vi.fn(store.memberByVerifiedEmail)
        const answer = readiness(options({ store: { ...store, memberByVerifiedEmail } }))
        const { text } = await ask({ proven: false, unavailable: true }, answer)

        expect(text).toBe('Grant could not check this just now. Ask again in a moment, or open Grant.')
        expect(memberByVerifiedEmail).not.toHaveBeenCalled()
    })

    it('answers that it could not check once the time is over, and reads no further', async () => {
        await project('web')

        let release: (userId: string) => void = () => {}
        const alex = [...people.keys()][0] as string
        const getPublished = vi.fn(store.getPublished)
        const memberByVerifiedEmail = () => new Promise<string>((resolve) => (release = resolve))
        const answer = readiness(
            options({
                store: { ...store, memberByVerifiedEmail, getPublished },
                readinessTimeoutMs: 1
            })
        )

        expect((await ask({}, answer)).text).toContain('could not check this just now')
        expect(errors).toEqual([{ connectionId: connection.id }])
        release(alex)
        await new Promise((resolve) => setImmediate(resolve))
        // Once, for the language of the space: the report reads nothing after its time.
        expect(getPublished).toHaveBeenCalledTimes(1)
    })

    it('stops with the request, and starts no read after it', async () => {
        await project('web')

        const request = new AbortController()
        const listReleases = vi.fn(store.listReleases)
        const listConnections = vi.fn(store.listConnections)
        const getPublished: Store['getPublished'] = async (projectId) => {
            request.abort()

            return store.getPublished(projectId)
        }
        const answer = readiness(
            options({ store: { ...store, getPublished, listReleases, listConnections } })
        )

        member('owner@acme.test', { role: 'owner' })
        const { text } = await ask({ email: 'owner@acme.test' }, answer, request.signal)
        await new Promise((resolve) => setImmediate(resolve))

        expect(text).toContain('could not check this just now')
        expect(listReleases).not.toHaveBeenCalled()
        expect(listConnections).not.toHaveBeenCalled()
    })

    it('reads nothing for a request that is already over', async () => {
        const memberByVerifiedEmail = vi.fn(store.memberByVerifiedEmail)
        const answer = readiness(options({ store: { ...store, memberByVerifiedEmail } }))
        const { text } = await ask({}, answer, AbortSignal.abort())

        expect(text).toContain('could not check this just now')
        expect(memberByVerifiedEmail).not.toHaveBeenCalled()
    })
})

describe('a space whose channels are Thai', () => {
    it('is answered in Thai, and a direct message with the app in English', async () => {
        const web = await project('web', { name: 'Web app', locale: 'th' })

        await release(web, 'v1.1.0', { minutes: 130 })

        expect(await ask()).toEqual({
            kind: 'ephemeral',
            locale: 'th',
            text: ['พร้อมปล่อย', ['Web app', '• v1.1.0 (Web, 2 ชม. ที่แล้ว)'].join('\n')].join('\n\n'),
            link: { label: 'เปิดรายการ Release', url: expect.any(String) }
        })
        expect((await ask({ direct: true, space: 'spaces/DM1' })).text).toContain('Ready to release')
    })

    it('tells a stranger in Thai too, and no more than in English', async () => {
        await release(await project('web', { name: 'Secret name', locale: 'th' }), 'v1.0.0')

        const answer = await ask({ email: 'eve@acme.test', user: 'eve@acme.test' })

        expect(answer).toMatchObject({
            locale: 'th',
            text: 'ไม่มีสมาชิกในองค์กรนี้ที่ใช้อีเมลของคุณ ขอให้ผู้ดูแลองค์กรเชิญอีเมลนี้ก่อน แล้ว mention อีกครั้ง',
            link: { label: 'เปิด Grant' }
        })
        expect((await ask({ proven: false })).text).toMatch(/^ข้อความนี้ไม่ได้บอก Grant ว่าคุณเป็นใคร/)
        // The connector's hint is said in the channel's language by which hint it is.
        const hinted = await ask({ proven: false, hint: 'noEmail' })
        expect(hinted.text).toContain('Google Chat ไม่ได้ส่งอีเมลมาด้วย')
        expect(hinted.text).not.toContain('The hint in English.')
    })

    const COULD_NOT = 'ตอนนี้ Grant ตรวจสอบไม่ได้ ถามอีกครั้งในอีกสักครู่ หรือเปิด Grant'

    it.each([
        'memberByVerifiedEmail',
        'memberRole',
        'listProjects',
        'listProjectsByChannel',
        'getConnection',
        'getPublished',
        'listReleases',
        'listConnections'
    ] as const)('is answered in six seconds at most, where %s never ends', async (name) => {
        await project('web')
        member('owner@acme.test', { role: 'owner' })

        let asked = () => {}
        const reached = new Promise<void>((resolve) => {
            asked = resolve
        })
        const hung = () => {
            asked()

            return new Promise<never>(() => {})
        }
        const answer = readiness(
            options(
                name === 'memberRole' ? { auth: { memberRole: hung } } : { store: { ...store, [name]: hung } }
            )
        )

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
            const said = ask(
                // Only a direct message lists every project.
                { email: 'owner@acme.test', direct: name === 'listProjects' },
                answer
            )
            await reached
            await vi.advanceTimersByTimeAsync(6000)

            expect((await said).text).toBe(
                'Grant could not check this just now. Ask again in a moment, or open Grant.'
            )
        } finally {
            vi.useRealTimers()
        }
    })

    it('is told in Thai that Grant could not check, whatever kept it from it', async () => {
        await project('web', { locale: 'th' })
        const answering = (patch: Partial<ReadinessOptions['store']>, readinessTimeoutMs?: number) =>
            readiness(
                options({
                    store: { ...store, ...patch },
                    ...(readinessTimeoutMs && { readinessTimeoutMs })
                })
            )
        const fails = async () => {
            throw new Error('The database is away.')
        }

        expect((await ask({ unavailable: true })).text).toBe(COULD_NOT)
        expect((await ask({}, answering({ memberByVerifiedEmail: fails }))).text).toBe(COULD_NOT)
        expect(
            (await ask({}, answering({ memberByVerifiedEmail: () => new Promise(() => {}) }, 20))).text
        ).toBe(COULD_NOT)
        // Without the store there is no channel to know of, and still an answer.
        expect((await ask({}, answering({ listProjectsByChannel: fails }))).text).toBe(
            'Grant could not check this just now. Ask again in a moment, or open Grant.'
        )
    })

    it('is told in Thai to ask again, from what was read already and nothing more', async () => {
        await project('web', { locale: 'th' })
        const listProjectsByChannel = vi.fn(store.listProjectsByChannel)
        const answer = readiness(options({ store: { ...store, listProjectsByChannel } }))
        const again = 'ถามใหม่ในอีกหนึ่งนาที'

        for (let n = 0; n < 10; n++) await ask({}, answer)
        const before = listProjectsByChannel.mock.calls.length

        expect(await ask({}, answer)).toMatchObject({ locale: 'th', text: again })
        expect(listProjectsByChannel).toHaveBeenCalledTimes(before)
        // Of a space that has not been read, nothing is read for a person past the limit.
        expect((await ask({ space: 'spaces/BBBB' }, answer)).text).toBe('Ask again in a minute.')
        expect(listProjectsByChannel).toHaveBeenCalledTimes(before)
    })

    it('is answered in English where its channels differ', async () => {
        await project('web', { locale: 'th' })
        await project('api', { locale: 'en' })

        expect((await ask()).text).toContain('Nothing is ready.')
    })
})

describe('someone who is not known to be a member', () => {
    beforeEach(async () => {
        await release(await project('web', { name: 'Secret name' }), 'v1.0.0')
    })

    const notMember =
        'No member of this organization has your email address. Ask an admin to invite it, then mention me again.'

    it('is told so, whether the address is unknown, unverified or of another organization', async () => {
        member('new@acme.test', { verified: false })
        member('other@acme.test', { org: ids.next() })

        for (const email of ['eve@acme.test', 'new@acme.test', 'other@acme.test']) {
            expect(await ask({ email, user: email })).toEqual({
                kind: 'ephemeral',
                text: notMember,
                link: { label: 'Open Grant', url: `${BASE}/projects?org=${orgId}` }
            })
        }
    })

    it('is told so after being removed, by the same check the web makes', async () => {
        people.clear()

        expect((await ask()).text).toBe(notMember)
    })

    it.each<[string, Asked]>([
        ['without a token Google signed for them', { proven: false }],
        ['with an address Google is not the authority for', { authoritative: false }]
    ])('is shown nothing %s, and nothing is read', async (_, asked) => {
        const memberByVerifiedEmail = vi.fn(store.memberByVerifiedEmail)
        const answer = readiness(options({ store: { ...store, memberByVerifiedEmail } }))

        for (const space of [SPACE, 'spaces/BBBB']) {
            expect((await ask({ ...asked, space }, answer)).text).toBe(
                'Grant cannot tell from this message who you are, so it shows releases only in Grant, once you sign in.'
            )
        }
        expect(memberByVerifiedEmail).not.toHaveBeenCalled()
    })
})

describe('how often one person may ask', () => {
    it('is ten times a minute, and each person is counted apart', async () => {
        const memberByVerifiedEmail = vi.fn(store.memberByVerifiedEmail)
        const answer = readiness(options({ store: { ...store, memberByVerifiedEmail } }))

        for (let at = 0; at < 10; at++) await ask({}, answer)
        expect((await ask({}, answer)).text).toBe('Ask again in a minute.')
        expect(memberByVerifiedEmail).toHaveBeenCalledTimes(10)
        expect((await ask({ user: '2' }, answer)).text).not.toBe('Ask again in a minute.')

        clock.set(new Date(NOW.getTime() + 60_000))
        expect((await ask({}, answer)).text).not.toBe('Ask again in a minute.')
    })
})
