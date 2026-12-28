// SPDX-License-Identifier: Apache-2.0
// Removing a member and changing a role (.plan/12 §11.1): an organization keeps an owner, and a member's
// project roles go with them. The same scenarios on SQLite, D1 and Postgres, and the races Postgres allows.

import { type SQL, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import { createPgConfigStore } from './pg-config-store.ts'
import { lockWaits } from './pg-lock.fixtures.ts'
import { createPgMemberWrites } from './pg-member-writes.ts'
import { createPgProjectRoleStore } from './pg-project-role-store.ts'
import type { PgDb } from './pg-store.ts'
import type { ProjectRolesWrite } from './project-role-store.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { Store } from './store.ts'

describe.each(harnesses)('member writes on %s', (dialect, make) => {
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

    const run = async (statement: SQL) => {
        const { db, provider } = store.authDatabase
        await (provider === 'pg' ? (db as PgDb).execute(statement) : (db as SqliteDb).run(statement))
    }

    const organization = (id: string) =>
        run(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${id}, 'Acme', ${id}, ${clock.now().toISOString()}) ON CONFLICT DO NOTHING`)

    /** A new member of `organizationId` with `role`, or the same person in a second organization. */
    const join = async (role: string, organizationId = org, userId?: string) => {
        const [id, user] = [ids.next(), userId ?? ids.next()]
        const at = clock.now().toISOString()

        await organization(organizationId)
        if (!userId) {
            await run(sql`INSERT INTO auth_user (id, name, email, email_verified, created_at, updated_at)
                VALUES (${user}, 'A', ${`${user}@acme.test`}, ${sql.raw('TRUE')}, ${at}, ${at})`)
        }
        await run(sql`INSERT INTO auth_member (id, organization_id, user_id, role, created_at)
            VALUES (${id}, ${organizationId}, ${user}, ${role}, ${at})`)

        return { id, userId: user }
    }

    const writes = () => store.authDatabase.memberWrites(store.authDatabase.db)

    const write = (userId: string, roles: ProjectRolesWrite['roles'], onlyMember = false) => ({
        projectId: project,
        userId,
        roles,
        expiresAt: null,
        ids: roles.map(() => ids.next()),
        by: 'admin-1',
        now: clock.now(),
        onlyMember
    })
    const grant = (userId: string, roles: ProjectRolesWrite['roles'], organizationId = org) =>
        store.setProjectRoles({ orgId: organizationId }, write(userId, roles, true))
    const rolesOf = (userId: string, organizationId = org) =>
        store.projectRolesOf({ orgId: organizationId }, project, userId, clock.now())

    const scenario = (title: string, body: () => Promise<void>) =>
        it(title, async () => {
            org = ids.next()
            project = ids.next()
            await organization(org)
            await body()
        })

    scenario('refuses to remove or lower the only owner, who keeps their roles', async () => {
        const owner = await join('owner')
        const member = await join('member')
        await grant(owner.userId, ['deployer'])

        expect(await writes().remove(owner.id, clock.now())).toBe('last_owner')
        expect(await writes().setRole(owner.id, 'admin')).toBe('last_owner')
        expect(await rolesOf(owner.userId)).toEqual(['deployer'])

        // What holds owner still is not refused, and neither is anyone else's write.
        expect(await writes().setRole(owner.id, 'admin,owner')).toMatchObject({
            member: { role: 'admin,owner' },
            before: 'owner',
            changed: true
        })
        expect(await writes().setRole(member.id, 'admin')).toMatchObject({
            member: { id: member.id, role: 'admin' },
            before: 'member',
            changed: true
        })
        // Setting the role they hold writes the row again, and reports that nothing changed.
        expect(await writes().setRole(member.id, 'admin')).toMatchObject({
            member: { id: member.id, role: 'admin' },
            before: 'admin',
            changed: false
        })
        expect(await writes().remove(member.id, clock.now())).toMatchObject({
            userId: member.userId,
            role: 'admin',
            projects: []
        })
    })

    scenario(
        'removes or lowers an owner where another is left, however their roles are written',
        async () => {
            const first = await join('owner')
            const second = await join('admin,owner')
            const third = await join('owner')

            expect(await writes().setRole(first.id, 'member')).toMatchObject({
                member: { role: 'member' },
                before: 'owner',
                changed: true
            })
            expect(await writes().remove(third.id, clock.now())).toMatchObject({
                userId: third.userId,
                role: 'owner'
            })
            expect(await writes().remove(second.id, clock.now())).toBe('last_owner')
            // Another organization's owner is no owner of this one.
            await join('owner', ids.next())
            expect(await writes().setRole(second.id, 'member')).toBe('last_owner')
        }
    )

    scenario('writes nothing where there is no such member', async () => {
        await join('owner')

        expect(await writes().remove(ids.next(), clock.now())).toBeNull()
        expect(await writes().setRole(ids.next(), 'member')).toBeNull()
    })

    scenario('takes the member’s project roles with them, those of this organization only', async () => {
        await join('owner')
        const leaving = await join('member')
        const staying = await join('member')
        const elsewhere = ids.next()
        await join('member', elsewhere, leaving.userId)
        await grant(leaving.userId, ['project_admin', 'deployer'])
        await grant(staying.userId, ['builder'])
        await grant(leaving.userId, ['viewer'], elsewhere)

        expect(await writes().remove(leaving.id, clock.now())).toEqual({
            organizationId: org,
            userId: leaving.userId,
            role: 'member',
            projects: [{ projectId: project, roles: ['deployer', 'project_admin'] }]
        })

        expect(await rolesOf(leaving.userId)).toEqual([])
        expect(await rolesOf(staying.userId)).toEqual(['builder'])
        expect(await rolesOf(leaving.userId, elsewhere)).toEqual(['viewer'])

        // Invited back, they start with none.
        await join('member', org, leaving.userId)
        expect(await rolesOf(leaving.userId)).toEqual([])
    })

    scenario('gives roles that are for members only to a member, as they are written', async () => {
        await join('owner')
        const member = await join('member')
        const stranger = ids.next()

        expect((await grant(stranger, ['builder'])).written).toBe(false)
        expect(await rolesOf(stranger)).toEqual([])
        expect((await grant(member.userId, ['builder'])).written).toBe(true)
        expect((await grant(member.userId, ['viewer'], ids.next())).written).toBe(false)

        await writes().remove(member.id, clock.now())
        expect((await grant(member.userId, ['builder'])).written).toBe(false)
        expect(await rolesOf(member.userId)).toEqual([])
        // Taking roles away asks nothing of who they are.
        expect((await grant(member.userId, [])).written).toBe(true)
    })

    /** A person with an account and no membership: what `add` makes one of. */
    const stranger = async () => {
        const { id, userId } = await join('member')
        await writes().remove(id, clock.now())

        return { id: ids.next(), organizationId: org, userId, role: 'member', createdAt: clock.now() }
    }

    scenario('adds a member with no role, whatever an earlier membership left behind', async () => {
        await join('owner')
        const member = await stranger()
        const elsewhere = ids.next()
        await join('member', elsewhere, member.userId)
        // Written as for anyone: what a removal left behind before roles went with the member.
        await store.setProjectRoles({ orgId: org }, write(member.userId, ['project_admin', 'deployer']))
        await store.setProjectRoles({ orgId: elsewhere }, write(member.userId, ['viewer']))

        expect(await writes().add(member, clock.now())).toEqual({
            organizationId: org,
            userId: member.userId,
            projects: [{ projectId: project, roles: ['deployer', 'project_admin'] }]
        })

        expect(await rolesOf(member.userId)).toEqual([])
        expect(await rolesOf(member.userId, elsewhere)).toEqual(['viewer'])
        expect((await grant(member.userId, ['builder'])).written).toBe(true)
    })

    scenario('takes nothing from a person who is a member already', async () => {
        await join('owner')
        const member = await join('member')
        await grant(member.userId, ['deployer'])
        const again = { id: ids.next(), organizationId: org, userId: member.userId, role: 'member' }

        await expect(writes().add({ ...again, createdAt: clock.now() }, clock.now())).rejects.toThrow()

        expect(await rolesOf(member.userId)).toEqual(['deployer'])
    })

    scenario('lists no project for a role that had ended, and takes it all the same', async () => {
        await join('owner')
        const member = await join('member')
        const ended = new Date(clock.now().getTime() - 1000)
        const bound = { ...write(member.userId, ['deployer']), expiresAt: ended }
        await store.setProjectRoles({ orgId: org }, bound)

        expect(await writes().remove(member.id, clock.now())).toMatchObject({ projects: [] })

        await store.setProjectRoles({ orgId: org }, bound)
        const again = { id: ids.next(), organizationId: org, userId: member.userId, role: 'member' }
        expect(await writes().add({ ...again, createdAt: clock.now() }, clock.now())).toMatchObject({
            projects: []
        })
        expect(await store.listProjectRoles({ orgId: org }, project, new Date(0))).toEqual([])
    })

    const createdBy = (userId: string) =>
        store.createProject({
            id: project,
            orgId: org,
            slug: 'web',
            name: 'Web',
            now: clock.now(),
            admin: { bindingId: ids.next(), userId }
        })

    scenario('makes no project for a creator who is a member no more', async () => {
        await join('owner')
        const member = await stranger()

        expect(await createdBy(member.userId)).toBe(false)
        expect(await store.getProject(project)).toBeUndefined()
        expect(await rolesOf(member.userId)).toEqual([])

        await writes().add(member, clock.now())
        expect(await createdBy(member.userId)).toBe(true)
        expect(await rolesOf(member.userId)).toEqual(['project_admin'])
    })

    scenario('makes no project for a creator who would hold no role in it, once they are gone', async () => {
        await join('owner')
        const member = await stranger()
        const project2 = { id: project, orgId: org, slug: 'web', name: 'Web', now: clock.now() }

        expect(await store.createProject({ ...project2, createdBy: member.userId })).toBe(false)
        expect(await store.getProject(project)).toBeUndefined()

        await writes().add(member, clock.now())
        expect(await store.createProject({ ...project2, createdBy: member.userId })).toBe(true)
        expect(await rolesOf(member.userId)).toEqual([])
    })

    scenario('lets the sole owner’s row go with their account or their organization', async () => {
        const owner = await join('owner')
        const other = ids.next()
        const otherOwner = await join('owner', other)

        await run(sql`DELETE FROM auth_user WHERE id = ${owner.userId}`)
        await run(sql`DELETE FROM auth_organization WHERE id = ${other}`)

        expect(await writes().remove(owner.id, clock.now())).toBeNull()
        expect(await writes().remove(otherOwner.id, clock.now())).toBeNull()
    })

    describe.runIf(dialect === 'postgres')('at once', () => {
        const locks = lockWaits(() => (store.authDatabase.db as PgDb).$client)

        const owners = async () => {
            const { rows } = await (store.authDatabase.db as PgDb).$client.query<{ id: string }>(
                "SELECT id FROM auth_member WHERE organization_id = $1 AND role = 'owner'",
                [org]
            )
            return rows.length
        }

        /** Both writes wait for the organization before either counts. */
        async function together(
            first: (writes: ReturnType<typeof createPgMemberWrites>) => Promise<unknown>,
            second: (writes: ReturnType<typeof createPgMemberWrites>) => Promise<unknown>
        ) {
            const holder = await locks.connect()
            const one = await locks.connect('repeatable read')
            const two = await locks.connect('repeatable read')
            await holder.client.query('BEGIN')
            await holder.client.query('SELECT id FROM auth_organization WHERE id = $1 FOR UPDATE', [org])
            const written = [locks.start(first(createPgMemberWrites(one.db)))]
            await locks.waitsFor(one.pid, holder.pid)
            written.push(locks.start(second(createPgMemberWrites(two.db))))
            await locks.waitsFor(two.pid, one.pid)
            await holder.client.query('COMMIT')

            return Promise.all(written)
        }

        scenario('lets one of two owners who leave at once go, and keeps the other', async () => {
            const first = await join('owner')
            const second = await join('owner')

            const answers = await together(
                (writes) => writes.remove(first.id, clock.now()),
                (writes) => writes.remove(second.id, clock.now())
            )

            expect(answers).toEqual([expect.objectContaining({ userId: first.userId }), 'last_owner'])
            expect(await owners()).toBe(1)
        })

        scenario('lowers one of two owners who lower each other at once', async () => {
            const first = await join('owner')
            const second = await join('owner')

            const answers = await together(
                (writes) => writes.setRole(second.id, 'member'),
                (writes) => writes.setRole(first.id, 'member')
            )

            expect(answers).toEqual([
                expect.objectContaining({
                    member: expect.objectContaining({ id: second.id }),
                    before: 'owner',
                    changed: true
                }),
                'last_owner'
            ])
            expect(await owners()).toBe(1)
        })

        /** A member with a role already, whose row a third connection holds, to stop a write half way. */
        async function halted() {
            await store.createProject({ id: project, orgId: org, slug: 'web', name: 'Web', now: clock.now() })
            await join('owner')
            const member = await join('member')
            await grant(member.userId, ['viewer'])
            const holder = await locks.connect()
            await holder.client.query('BEGIN')
            await holder.client.query('SELECT id FROM role_binding WHERE project_id = $1 FOR UPDATE', [
                project
            ])

            return { member, holder }
        }

        scenario('removes, with the member, a role granted while the removal waited', async () => {
            const { member, holder } = await halted()
            const granter = await locks.connect('repeatable read')
            const remover = await locks.connect('repeatable read')
            const granting = locks.start(
                createPgProjectRoleStore(granter.db).setProjectRoles(
                    { orgId: org },
                    write(member.userId, ['project_admin'], true)
                )
            )
            await locks.waitsFor(granter.pid, holder.pid)
            const removing = locks.start(createPgMemberWrites(remover.db).remove(member.id, clock.now()))
            await locks.waitsFor(remover.pid, granter.pid)
            await holder.client.query('COMMIT')

            expect(await granting).toMatchObject({ written: true })
            expect(await removing).toMatchObject({
                role: 'member',
                projects: [{ projectId: project, roles: ['project_admin'] }]
            })
            expect(await rolesOf(member.userId)).toEqual([])
        })

        scenario('grants nothing to a member whose removal it waited for', async () => {
            const { member, holder } = await halted()
            const granter = await locks.connect('repeatable read')
            const remover = await locks.connect('repeatable read')
            const removing = locks.start(createPgMemberWrites(remover.db).remove(member.id, clock.now()))
            await locks.waitsFor(remover.pid, holder.pid)
            const granting = locks.start(
                createPgProjectRoleStore(granter.db).setProjectRoles(
                    { orgId: org },
                    write(member.userId, ['project_admin'], true)
                )
            )
            await locks.waitsFor(granter.pid, remover.pid)
            await holder.client.query('COMMIT')

            expect(await removing).toMatchObject({
                role: 'member',
                projects: [{ projectId: project, roles: ['viewer'] }]
            })
            expect(await granting).toMatchObject({ written: false })
            expect(await rolesOf(member.userId)).toEqual([])
        })

        const createIn = (db: PgDb, userId: string, id: string) =>
            createPgConfigStore(db).createProject({
                id,
                orgId: org,
                slug: 'new',
                name: 'New',
                now: clock.now(),
                admin: { bindingId: ids.next(), userId }
            })

        scenario('makes no project for a creator whose removal it waited for', async () => {
            const { member, holder } = await halted()
            const remover = await locks.connect('repeatable read')
            const creator = await locks.connect('repeatable read')
            const removing = locks.start(createPgMemberWrites(remover.db).remove(member.id, clock.now()))
            await locks.waitsFor(remover.pid, holder.pid)
            const creating = locks.start(createIn(creator.db, member.userId, ids.next()))
            await locks.waitsFor(creator.pid, remover.pid)
            await holder.client.query('COMMIT')

            await removing
            expect(await creating).toBe(false)
        })

        scenario('removes, with the member, the role of a project being created', async () => {
            await join('owner')
            const member = await join('member')
            const holder = await locks.connect()
            const creator = await locks.connect('repeatable read')
            const remover = await locks.connect('repeatable read')
            // The same slug, not committed: the creation waits for it, holding the member's row.
            await holder.client.query('BEGIN')
            await holder.client.query(
                "INSERT INTO project (id, org_id, slug, name, created_at, updated_at) VALUES ($1, $2, 'new', 'New', now(), now())",
                [ids.next(), org]
            )
            const creating = locks.start(createIn(creator.db, member.userId, project))
            await locks.waitsFor(creator.pid, holder.pid)
            const removing = locks.start(createPgMemberWrites(remover.db).remove(member.id, clock.now()))
            await locks.waitsFor(remover.pid, creator.pid)
            await holder.client.query('ROLLBACK')

            expect(await creating).toBe(true)
            expect(await removing).toMatchObject({
                role: 'member',
                projects: [{ projectId: project, roles: ['project_admin'] }]
            })
            expect(await rolesOf(member.userId)).toEqual([])
        })
    })
})
