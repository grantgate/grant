// SPDX-License-Identifier: Apache-2.0
// ProjectRoleStore contract (.plan/10 §5.2): the same scenarios on SQLite, D1 and Postgres.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { ProjectRolesWrite } from './project-role-store.ts'
import type { Store } from './store.ts'

describe.each(harnesses)('ProjectRoleStore on %s', (_name, make) => {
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

    scenario('replaces a user’s roles in a project, all at once', async () => {
        await store.setProjectRoles({ orgId: org }, write('alice', ['deployer', 'approver']))

        expect(await store.projectRolesOf({ orgId: org }, project, 'alice', clock.now())).toEqual([
            'approver',
            'deployer'
        ])

        await store.setProjectRoles({ orgId: org }, write('alice', ['viewer']))
        expect(await store.projectRolesOf({ orgId: org }, project, 'alice', clock.now())).toEqual(['viewer'])

        await store.setProjectRoles({ orgId: org }, write('alice', []))
        expect(await store.projectRolesOf({ orgId: org }, project, 'alice', clock.now())).toEqual([])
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

            await store.createProject({
                id: project,
                orgId: org,
                slug,
                name: 'Web',
                now: clock.now(),
                admin: { bindingId: ids.next(), userId: 'erin' }
            })
            expect(await store.projectRolesOf({ orgId: org }, project, 'erin', clock.now())).toEqual([
                'project_admin'
            ])
            expect(await store.listProjectRoles({ orgId: org }, project, clock.now())).toMatchObject([
                { userId: 'erin', role: 'project_admin', expiresAt: null, createdBy: 'erin' }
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
                    admin: { bindingId: ids.next(), userId: 'frank' }
                })
            ).rejects.toThrow()
            expect(await store.projectRolesOf({ orgId: org }, clash, 'frank', clock.now())).toEqual([])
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
