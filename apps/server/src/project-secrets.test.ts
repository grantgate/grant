// SPDX-License-Identifier: Apache-2.0
// The routes of a project's secrets: who may see them, and that a value is never told.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectRole } from '@grantgate/config-model'
import { uuidv7Generator } from '@grantgate/core'
import { openSqlite, projectSecretScope, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from './app.ts'
import { fakeAuth, type Person, seatMember } from './auth.fixtures.ts'
import { capturedLog } from './leak.fixtures.ts'
import { createSecretVault } from './secret-vault.ts'

const BASE = 'https://grant.example.com'
/** Stands for a value: nothing answered, recorded or logged may hold it. */
const MARK = 'sk_live_NEVER_SAY_THIS'
const ids = uuidv7Generator()
const vault = createSecretVault([Buffer.alloc(32, 9).toString('base64')])

let now = new Date('2026-12-20T10:00:00Z')
const clock = { now: () => now }

type Who = { id: string; headers: Record<string, string> }

describe("a project's secrets over HTTP", () => {
    let dir: string
    let store: Store
    let people: Map<string, Person>
    let logged: ReturnType<typeof capturedLog>
    let owner: Who
    let project: string
    let api: string
    let app: ReturnType<typeof createApp>
    const org = ids.next()

    const person = (orgRole: string, orgId = org): Who => {
        const id = ids.next()

        people.set(id, { id, active: orgId, roles: { [orgId]: orgRole } })
        seatMember(store, { id: ids.next(), userId: id, organizationId: orgId, role: orgRole })

        return { id, headers: { cookie: `__Host-grant_session=${id}`, origin: BASE } }
    }

    const holding = async (...roles: ProjectRole[]) => {
        const who = person('member')

        await store.setProjectRoles(
            { orgId: org },
            {
                projectId: project,
                userId: who.id,
                roles,
                expiresAt: null,
                ids: roles.map(() => ids.next()),
                by: owner.id,
                now
            }
        )

        return who
    }

    const build = () =>
        createApp({
            version: '0.0.0-test',
            baseUrl: BASE,
            log: logged.log,
            identity: {
                auth: fakeAuth(people, () => now),
                setup: {
                    setup: store,
                    tokens: {
                        issue: async () => ({ token: '', hash: '' }),
                        isWellFormed: () => false,
                        hash: async () => '',
                        verify: async () => false
                    },
                    clock,
                    ids
                },
                providers: [],
                passkey: false,
                projects: { store, clock, ids },
                connections: { store, vault, clock, ids }
            }
        })

    const request = (who: Who, method: string, path: string, body?: unknown, on = app) =>
        on.request(`${BASE}/api/v1${path}`, {
            method,
            headers: { ...who.headers, 'content-type': 'application/json' },
            ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) })
        })

    const connect = async (name: string, kind = 'http', who = owner) => {
        const response = await request(who, 'POST', '/connections', {
            kind,
            name,
            config: kind === 'http' ? { baseUrl: `https://${name}.example.com` } : {},
            secrets: {}
        })

        expect(response.status).toBe(201)

        return ((await response.json()) as { id: string }).id
    }

    /** A value put in the store directly, sealed as the routes seal one. */
    const seed = async (name: string, value = MARK) => {
        const id = ids.next()
        const scope = projectSecretScope(project, api)
        const sealed = vault.seal({ orgId: org, secretId: id, version: 1, scope }, value)
        const result = await store.writeProjectSecret(
            { orgId: org },
            {
                projectId: project,
                connectionId: api,
                connectionRowVersion: 1,
                secret: { id, name, version: 1, ...sealed },
                by: owner.id,
                now
            }
        )

        expect(result).toBe('written')

        return { id, version: 1, fingerprint: sealed.fingerprint }
    }

    const list = (who: Who) => request(who, 'GET', '/projects/web/secrets')

    beforeEach(async () => {
        now = new Date('2026-12-20T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-secrets-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        logged = capturedLog()
        app = build()
        owner = person('owner')
        project = ids.next()
        await store.createProject({ id: project, orgId: org, slug: 'web', name: 'Web', now })
        api = await connect('api')
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    it('lists what a project keeps, with who set it and never the value', async () => {
        const value = await seed('API_TOKEN')
        const response = await list(owner)
        const listed = await response.text()

        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(JSON.parse(listed)).toEqual({
            items: [
                {
                    ...value,
                    connectionId: api,
                    name: 'API_TOKEN',
                    updatedAt: now.toISOString(),
                    updatedBy: owner.id,
                    updatedByName: 'owner'
                }
            ]
        })
        expect(listed).not.toContain(MARK)
    })

    it("is listed for project admins and builders, and the organization's owners and admins", async () => {
        await seed('API_TOKEN')

        for (const who of [await holding('builder'), await holding('project_admin'), person('admin')]) {
            expect((await list(who)).status).toBe(200)
        }

        for (const role of ['deployer', 'approver', 'viewer'] as const) {
            expect((await list(await holding(role))).status).toBe(403)
        }

        expect((await list(person('member'))).status).toBe(403)
        expect((await list(person('owner', ids.next()))).status).toBe(404)
        expect((await list({ id: '', headers: {} })).status).toBe(401)

        // A token is no session: neither a CI token nor a run's reaches these routes.
        for (const token of ['grant_ci_0123456789', 'grant_run_0123456789', 'grant_pat_0123456789']) {
            expect((await list({ id: '', headers: { authorization: `Bearer ${token}` } })).status).toBe(401)
        }
    })

    it('is still listed for an archived project', async () => {
        await seed('API_TOKEN')
        await store.setProjectArchived(org, project, true, now)

        expect((await list(owner)).status).toBe(200)
    })
})
