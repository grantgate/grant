// SPDX-License-Identifier: Apache-2.0
// ProjectRoleStore contract (.plan/10 §5.2): the same scenarios on SQLite, D1 and Postgres.

import { type SQL, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import { lockWaits } from './pg-lock.fixtures.ts'
import { createPgProjectRoleStore } from './pg-project-role-store.ts'
import type { PgDb } from './pg-store.ts'
import type { ProjectRolesWrite } from './project-role-store.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { Store } from './store.ts'

describe.each(harnesses)('ProjectRoleStore on %s', (dialect, make) => {
    let harness: Harness
    let store: Store
    let org: string
    let project: string

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })

    afterAll(async () => {
        await store.close()
        await harness.dispose()
    })

    const scenario = (title: string, body: () => Promise<void>) =>
        it(title, async () => {
            org = ids.next()
            project = ids.next()
            await body()
        })

    const write = (userId: string, roles: ProjectRolesWrite['roles'], expiresAt: Date | null = null) => ({
        projectId: project,
        userId,
        roles,
        expiresAt,
        ids: roles.map(() => ids.next()),
        by: 'admin-1',
        now: clock.now()
    })

    describe.runIf(dialect === 'postgres')('under a repeatable read default', () => {
        const locks = lockWaits(() => (store.authDatabase.db as PgDb).$client)

        scenario('revokes a role granted while the revocation waited', async () => {
            await store.createProject({ id: project, orgId: org, slug: 'web', name: 'Web', now: clock.now() })
            const holder = await locks.connect()
            const writer = await locks.connect('repeatable read')
            await holder.client.query('BEGIN')
            await holder.client.query('SELECT id FROM project WHERE id = $1 FOR UPDATE', [project])
            const roles = createPgProjectRoleStore(writer.db)
            const revoking = locks.start(roles.setProjectRoles({ orgId: org }, write('alice', [])))
            await locks.waitsFor(writer.pid, holder.pid)
            await holder.client.query(
                `INSERT INTO role_binding (id, org_id, project_id, subject_type, subject_id, role, created_by, created_at)
                VALUES ($1, $2, $3, 'user', 'alice', 'deployer', 'admin-1', $4)`,
                [ids.next(), org, project, clock.now()]
            )
            await holder.client.query('COMMIT')
            expect(await revoking).toMatchObject({
                written: true,
                before: ['deployer'],
                changed: true
            })
            expect(await store.projectRolesOf({ orgId: org }, project, 'alice', clock.now())).toEqual([])
        })

        scenario('gives nothing new where roles were given while it waited', async () => {
            await store.createProject({ id: project, orgId: org, slug: 'web', name: 'Web', now: clock.now() })
            const holder = await locks.connect()
            const writer = await locks.connect('repeatable read')
            await holder.client.query('BEGIN')
            await holder.client.query('SELECT id FROM project WHERE id = $1 FOR UPDATE', [project])
            const roles = createPgProjectRoleStore(writer.db)
            const writing = locks.start(
                roles.setProjectRoles({ orgId: org }, { ...write('alice', ['viewer']), onlyNew: true })
            )
            await locks.waitsFor(writer.pid, holder.pid)
            await holder.client.query(
                `INSERT INTO role_binding (id, org_id, project_id, subject_type, subject_id, role, created_by, created_at)
                VALUES ($1, $2, $3, 'user', 'alice', 'deployer', 'admin-1', $4)`,
                [ids.next(), org, project, clock.now()]
            )
            await holder.client.query('COMMIT')
            expect(await writing).toMatchObject({ written: false, changed: false })
            expect(await store.projectRolesOf({ orgId: org }, project, 'alice', clock.now())).toEqual([
                'deployer'
            ])
        })

        scenario('writes nothing where the admin role judged was revoked while it waited', async () => {
            await store.createProject({ id: project, orgId: org, slug: 'web', name: 'Web', now: clock.now() })
            await store.setProjectRoles({ orgId: org }, write('alice', ['project_admin']))
            const holder = await locks.connect()
            const writer = await locks.connect('repeatable read')
            await holder.client.query('BEGIN')
            await holder.client.query('SELECT id FROM project WHERE id = $1 FOR UPDATE', [project])
            const roles = createPgProjectRoleStore(writer.db)
            const writing = locks.start(
                roles.setProjectRoles(
                    { orgId: org },
                    { ...write('alice', ['project_admin', 'builder']), stillAdminUntil: null }
                )
            )
            await locks.waitsFor(writer.pid, holder.pid)
            await holder.client.query(`DELETE FROM role_binding WHERE project_id = $1`, [project])
            await holder.client.query('COMMIT')
            expect(await writing).toMatchObject({ written: false, changed: false })
            expect(await store.projectRolesOf({ orgId: org }, project, 'alice', clock.now())).toEqual([])
        })
    })

    const execute = async (statement: SQL) => {
        const { db, provider } = store.authDatabase
        await (provider === 'pg' ? (db as PgDb).execute(statement) : (db as SqliteDb).run(statement))
    }

    /** A person of `organization`, whose email the identity provider verified or not. */
    const person = async (organization: string, email: string, verified: boolean) => {
        const id = ids.next()
        const at = clock.now().toISOString()

        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${organization}, 'Acme', ${organization}, ${at}) ON CONFLICT DO NOTHING`)
        await execute(sql`INSERT INTO auth_user (id, name, email, email_verified, created_at, updated_at)
            VALUES (${id}, 'A', ${email}, ${sql.raw(verified ? 'TRUE' : 'FALSE')}, ${at}, ${at})`)
        await execute(sql`INSERT INTO auth_member (id, organization_id, user_id, role, created_at)
            VALUES (${ids.next()}, ${organization}, ${id}, 'member', ${at})`)

        return id
    }

    scenario('finds a member by verified email, in their own organization only', async () => {
        const [elsewhere, email] = [ids.next(), `${ids.next()}@acme.test`]
        const member = await person(org, email, true)

        await person(org, `unverified-${email}`, false)

        expect(await store.memberByVerifiedEmail({ orgId: org }, email)).toBe(member)
        expect(await store.memberByVerifiedEmail({ orgId: org }, email.toUpperCase())).toBe(member)
        expect(await store.memberByVerifiedEmail({ orgId: org }, `unverified-${email}`)).toBeUndefined()
        expect(await store.memberByVerifiedEmail({ orgId: org }, `no-${email}`)).toBeUndefined()
        expect(await store.memberByVerifiedEmail({ orgId: elsewhere }, email)).toBeUndefined()
        expect(await store.memberByVerifiedEmail({ orgId: 'not-an-id' }, email)).toBeUndefined()
    })

    scenario('finds a member by their account email, in their own organization only', async () => {
        const [elsewhere, email] = [ids.next(), `${ids.next()}@acme.test`]
        const member = await person(org, email, true)
        const unverified = await person(org, `unverified-${email}`, false)
        const stranger = await person(org, `stranger-${email}`, true)
        await execute(sql`DELETE FROM auth_member WHERE user_id = ${stranger}`)
        await person(elsewhere, `elsewhere-${email}`, true)

        expect(await store.memberByEmail({ orgId: org }, email)).toEqual({
            userId: member,
            name: 'A',
            email
        })
        expect(await store.memberByEmail({ orgId: org }, email.toUpperCase())).toEqual({
            userId: member,
            name: 'A',
            email
        })
        // The account email, not only a proved one: the same people the member list names.
        expect(await store.memberByEmail({ orgId: org }, `unverified-${email}`)).toEqual({
            userId: unverified,
            name: 'A',
            email: `unverified-${email}`
        })
        // An account on this server that is not a member here, and an address that is no account.
        expect(await store.memberByEmail({ orgId: org }, `stranger-${email}`)).toBeUndefined()
        expect(await store.memberByEmail({ orgId: org }, `elsewhere-${email}`)).toBeUndefined()
        expect(await store.memberByEmail({ orgId: org }, email.split('@')[0] as string)).toBeUndefined()
        expect(await store.memberByEmail({ orgId: org }, `no-${email}`)).toBeUndefined()
        expect(await store.memberByEmail({ orgId: elsewhere }, email)).toBeUndefined()
        expect(await store.memberByEmail({ orgId: 'not-an-id' }, email)).toBeUndefined()
    })

    scenario('names a set of accounts in one lookup, leaving out who is gone', async () => {
        const [staying, left, gone, elsewhere] = [
            `${ids.next()}@acme.test`,
            `${ids.next()}@acme.test`,
            `${ids.next()}@acme.test`,
            `${ids.next()}@acme.test`
        ] as const
        const kept = await person(org, staying, true)
        const former = await person(org, left, true)
        const removed = await person(org, gone, true)
        const other = await person(ids.next(), elsewhere, true)
        await execute(sql`DELETE FROM auth_member WHERE user_id = ${former}`)
        await execute(sql`DELETE FROM auth_user WHERE id = ${removed}`)
        const never = ids.next()
        // More than one D1 batch holds, so the lookup is split and the same accounts still come back.
        const filler = Array.from({ length: 100 }, () => ids.next())

        const found = await store.listProjectAccessPeople([
            kept,
            kept.toUpperCase(),
            former,
            removed,
            other,
            never,
            'not-an-uuid',
            ...filler
        ])

        expect(found).toHaveLength(3)
        expect(found).toEqual(
            expect.arrayContaining([
                { userId: kept, name: 'A', email: staying },
                // Whoever left the organization is still named: they may have granted roles.
                { userId: former, name: 'A', email: left },
                { userId: other, name: 'A', email: elsewhere }
            ])
        )
        expect(await store.listProjectAccessPeople([])).toEqual([])
    })

    scenario('replaces a user’s roles in a project, all at once', async () => {
        expect(await store.setProjectRoles({ orgId: org }, write('alice', ['deployer', 'approver']))).toEqual(
            { written: true, before: [], changed: true }
        )

        expect(await store.projectRolesOf({ orgId: org }, project, 'alice', clock.now())).toEqual([
            'approver',
            'deployer'
        ])

        expect(await store.setProjectRoles({ orgId: org }, write('alice', ['viewer']))).toEqual({
            written: true,
            before: ['approver', 'deployer'],
            changed: true
        })
        expect(await store.projectRolesOf({ orgId: org }, project, 'alice', clock.now())).toEqual(['viewer'])
        // Written with what it held, and ending when it did: nothing changed.
        const again = await store.setProjectRoles({ orgId: org }, write('alice', ['viewer']))
        expect(again).toEqual({ written: true, before: ['viewer'], changed: false })

        await store.setProjectRoles({ orgId: org }, write('alice', []))
        expect(await store.projectRolesOf({ orgId: org }, project, 'alice', clock.now())).toEqual([])
    })

    scenario('writes on condition of an admin role only while that very term is held', async () => {
        const [sooner, later] = [60_000, 120_000].map((ms) => new Date(clock.now().getTime() + ms)) as [
            Date,
            Date
        ]
        const rows = async () =>
            (await store.listProjectRoles({ orgId: org }, project, clock.now())).map(
                ({ role, expiresAt }) => [role, expiresAt]
            )
        const keep = (
            roles: ProjectRolesWrite['roles'],
            stillAdminUntil: Date | null,
            expiresAt: Date | null = null
        ) => store.setProjectRoles({ orgId: org }, { ...write('alice', roles, expiresAt), stillAdminUntil })

        // Nothing held: nothing is written, and somebody else's admin role is not theirs.
        await store.setProjectRoles({ orgId: org }, write('bob', ['project_admin']))
        expect((await keep(['project_admin', 'builder'], null)).written).toBe(false)
        expect(await store.projectRolesOf({ orgId: org }, project, 'alice', clock.now())).toEqual([])
        await store.setProjectRoles({ orgId: org }, write('bob', []))

        // Held with no end, and judged so: the write goes through and may shorten it.
        await store.setProjectRoles({ orgId: org }, write('alice', ['project_admin', 'viewer']))
        expect(await keep(['project_admin', 'builder'], null, later)).toMatchObject({
            written: true,
            before: ['project_admin', 'viewer'],
            changed: true
        })
        expect(await rows()).toEqual([
            ['builder', later],
            ['project_admin', later]
        ])

        // The term judged has changed since, shorter or longer: nothing is written.
        for (const judged of [null, sooner, new Date(later.getTime() + 1)]) {
            expect((await keep(['project_admin', 'deployer'], judged)).written).toBe(false)
        }
        expect(await rows()).toEqual([
            ['builder', later],
            ['project_admin', later]
        ])

        expect((await keep(['project_admin'], later, sooner)).written).toBe(true)
        expect(await rows()).toEqual([['project_admin', sooner]])

        // A write without project_admin takes it away, under the same condition.
        expect((await keep(['viewer'], later)).written).toBe(false)
        expect((await keep(['viewer'], sooner)).written).toBe(true)
        expect(await rows()).toEqual([['viewer', null]])
    })

    scenario('gives roles to someone thought to hold none only while that is so', async () => {
        const held = () => store.projectRolesOf({ orgId: org }, project, 'alice', clock.now())
        const give = (roles: ProjectRolesWrite['roles'], expiresAt: Date | null = null) =>
            store.setProjectRoles({ orgId: org }, { ...write('alice', roles, expiresAt), onlyNew: true })
        // What another person holds, or this one elsewhere, is not theirs here.
        await store.setProjectRoles({ orgId: org }, write('bob', ['viewer']))
        await store.setProjectRoles({ orgId: org }, { ...write('alice', ['viewer']), projectId: ids.next() })

        // Every role of the write is made: its own first row does not count as held.
        expect(await give(['viewer', 'deployer', 'approver'])).toEqual({
            written: true,
            before: [],
            changed: true
        })
        expect(await held()).toEqual(['approver', 'deployer', 'viewer'])

        // Held now: nothing is written, not even over the same roles.
        for (const roles of [['builder'], ['approver', 'deployer', 'viewer']] as const) {
            expect(await give(roles)).toMatchObject({ written: false, changed: false })
        }
        expect(await held()).toEqual(['approver', 'deployer', 'viewer'])

        // Nor where a condition on an admin role holds.
        await store.setProjectRoles({ orgId: org }, write('alice', ['project_admin']))
        for (const roles of [['project_admin', 'builder'], ['builder']] as const) {
            const both = { ...write('alice', roles), onlyNew: true, stillAdminUntil: null }
            expect((await store.setProjectRoles({ orgId: org }, both)).written).toBe(false)
        }
        expect(await held()).toEqual(['project_admin'])
    })

    scenario('holds nothing against a new grant once what was held has ended', async () => {
        const until = new Date(clock.now().getTime() + 60_000)
        await store.setProjectRoles({ orgId: org }, write('alice', ['deployer'], until))
        const at = (now: Date) =>
            store.setProjectRoles({ orgId: org }, { ...write('alice', ['viewer']), now, onlyNew: true })

        expect((await at(new Date(until.getTime() - 1))).written).toBe(false)
        expect(await at(until)).toEqual({ written: true, before: [], changed: true })
        expect(await store.projectRolesOf({ orgId: org }, project, 'alice', until)).toEqual(['viewer'])
    })

    scenario('lets one of two new grants to the same person be written', async () => {
        const give = (role: ProjectRolesWrite['roles'][number]) =>
            store.setProjectRoles({ orgId: org }, { ...write('alice', [role]), onlyNew: true })
        await store.createProject({
            id: project,
            orgId: org,
            slug: `p-${project}`,
            name: 'Web',
            now: clock.now()
        })

        const written = await Promise.all([give('deployer'), give('approver')])

        expect(written.map((result) => result.written).sort()).toEqual([false, true])
        expect(await store.projectRolesOf({ orgId: org }, project, 'alice', clock.now())).toHaveLength(1)
    })

    scenario('lists who holds what in a project, and keeps each project and organization apart', async () => {
        await store.setProjectRoles({ orgId: org }, write('bob', ['builder']))
        await store.setProjectRoles({ orgId: org }, write('alice', ['deployer', 'approver']))

        expect(await store.listProjectRoles({ orgId: org }, project, clock.now())).toMatchObject([
            {
                userId: 'alice',
                role: 'approver',
                expiresAt: null,
                createdBy: 'admin-1',
                createdAt: clock.now()
            },
            { userId: 'alice', role: 'deployer' },
            { userId: 'bob', role: 'builder' }
        ])
        expect(await store.listProjectRoles({ orgId: ids.next() }, project, clock.now())).toEqual([])
        expect(await store.projectRolesOf({ orgId: org }, ids.next(), 'alice', clock.now())).toEqual([])
        expect(await store.projectRolesOf({ orgId: org }, 'not-a-uuid', 'alice', clock.now())).toEqual([])
    })

    scenario('grants nothing once a binding has expired', async () => {
        const until = new Date(clock.now().getTime() + 60_000)

        await store.setProjectRoles({ orgId: org }, write('carol', ['deployer'], until))
        expect(await store.listProjectRoles({ orgId: org }, project, clock.now())).toMatchObject([
            { userId: 'carol', role: 'deployer', expiresAt: until }
        ])

        expect(await store.projectRolesOf({ orgId: org }, project, 'carol', until)).toEqual([])
        expect(await store.listProjectRoles({ orgId: org }, project, until)).toEqual([])
    })

    scenario(
        'makes whoever creates a project its project_admin, with the project or not at all',
        async () => {
            const slug = `p-${project.slice(0, 8)}`
            const [erin, frank] = [
                await person(org, `${ids.next()}@acme.test`, true),
                await person(org, `${ids.next()}@acme.test`, true)
            ]

            await store.createProject({
                id: project,
                orgId: org,
                slug,
                name: 'Web',
                now: clock.now(),
                admin: { bindingId: ids.next(), userId: erin }
            })
            expect(await store.projectRolesOf({ orgId: org }, project, erin, clock.now())).toEqual([
                'project_admin'
            ])
            expect(await store.listProjectRoles({ orgId: org }, project, clock.now())).toMatchObject([
                { userId: erin, role: 'project_admin', expiresAt: null, createdBy: erin }
            ])

            // The slug is taken: neither the project nor the binding is written.
            const clash = ids.next()

            await expect(
                store.createProject({
                    id: clash,
                    orgId: org,
                    slug,
                    name: 'Web again',
                    now: clock.now(),
                    admin: { bindingId: ids.next(), userId: frank }
                })
            ).rejects.toThrow()
            expect(await store.projectRolesOf({ orgId: org }, clash, frank, clock.now())).toEqual([])
        }
    )

    it('refuses a role that is not a project role', async () => {
        await expect(
            store.setProjectRoles(
                { orgId: ids.next() },
                {
                    projectId: ids.next(),
                    userId: 'dave',
                    roles: ['owner' as never],
                    expiresAt: null,
                    ids: [ids.next()],
                    by: 'admin-1',
                    now: clock.now()
                }
            )
        ).rejects.toThrow()
    })
})
