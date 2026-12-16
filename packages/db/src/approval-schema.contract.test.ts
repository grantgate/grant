// SPDX-License-Identifier: Apache-2.0
import { type SQL, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import {
    approvalHistoryParameters,
    pgApprovalHistoryMatches,
    sqliteApprovalHistoryMatches
} from './run-approval-history.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { Store } from './store.ts'

describe.each(harnesses)('approval migration on %s', (_dialect, make) => {
    let harness: Harness
    let store: Store
    let orgId: string
    let approverId: string
    let subjectId: string

    const execute = async (statement: SQL, readRows = false) => {
        const { db, provider } = store.authDatabase
        try {
            if (provider === 'pg') {
                return await (readRows
                    ? (db as PgDb).execute(statement, 'objects')
                    : (db as PgDb).execute(statement))
            }
            return await (readRows ? (db as SqliteDb).all(statement) : (db as SqliteDb).run(statement))
        } catch (error) {
            // Drizzle's outer error reports the SQL. Assert the database's actual reason for refusal.
            if (error instanceof Error && error.cause instanceof Error) throw error.cause
            throw error
        }
    }

    const insert = (
        overrides: Partial<{
            id: string | null
            orgId: string
            subjectType: string
            subjectId: string
            kind: string
            decision: string
            approverId: string
            source: string
        }> = {}
    ) => {
        const vote = {
            id: ids.next(),
            orgId,
            subjectType: 'run',
            subjectId,
            kind: 'standard',
            decision: 'approved',
            approverId,
            source: 'web',
            ...overrides
        }
        return execute(sql`INSERT INTO approval
            (id, org_id, subject_type, subject_id, kind, decision, approver_id, source, created_at)
            VALUES (${vote.id}, ${vote.orgId}, ${vote.subjectType}, ${vote.subjectId}, ${vote.kind},
                    ${vote.decision}, ${vote.approverId}, ${vote.source}, ${clock.now().toISOString()})`)
    }

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })
    afterAll(async () => {
        try {
            await store?.close()
        } finally {
            await harness?.dispose()
        }
    })
    beforeEach(async () => {
        orgId = ids.next()
        approverId = ids.next()
        subjectId = ids.next()
        const at = clock.now().toISOString()
        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${orgId}, 'Acme', ${orgId}, ${at})`)
        await execute(sql`INSERT INTO auth_user (id, name, email, created_at, updated_at)
            VALUES (${approverId}, 'Reviewer', ${`${approverId}@acme.test`}, ${at}, ${at})`)
    })

    async function createVotingRun(runId = subjectId) {
        const projectId = ids.next()
        const now = clock.now()
        await store.createProject({ id: projectId, orgId, slug: `votes-${projectId}`, name: 'Votes', now })
        expect(
            await store.createRun({
                id: runId,
                orgId,
                projectId,
                releaseId: ids.next(),
                actionId: 'ship',
                environmentId: 'preview',
                status: 'awaiting_approval',
                actorId: 'user:requester',
                source: 'web',
                lockKey: null,
                envKey: null,
                envExclusive: false,
                now
            })
        ).toMatchObject({ created: true })
        return projectId
    }

    it('returns only the requested standard decision for a canonical run', async () => {
        orgId = 'aaaaaaaa-0000-7000-8000-000000000001'
        subjectId = 'bbbbbbbb-0000-7000-8000-000000000001'
        approverId = 'cccccccc-0000-7000-8000-000000000001'
        const at = clock.now().toISOString()
        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${orgId}, 'Case test', ${orgId}, ${at})`)
        await createVotingRun()
        const scope = { orgId }
        const decision = (actor = approverId) => store.getRunApprovalDecision(scope, subjectId, actor)
        await insert({ kind: 'break_glass' })
        expect(await decision()).toBeUndefined()
        const other = ids.next()
        await insert({ approverId: other, decision: 'rejected' })
        await insert()
        expect(await decision()).toBe('approved')
        const aliasDecision = _dialect === 'postgres' ? 'approved' : undefined
        expect(
            await store.getRunApprovalDecision({ orgId: orgId.toUpperCase() }, subjectId, approverId)
        ).toBe(aliasDecision)
        expect(await store.getRunApprovalDecision(scope, subjectId.toUpperCase(), approverId)).toBe(
            aliasDecision
        )
        expect(await decision(approverId.toUpperCase())).toBe(aliasDecision)
        expect(await decision(other)).toBe('rejected')
        const otherRun = ids.next()
        await createVotingRun(otherRun)
        await insert({ subjectId: otherRun, decision: 'rejected' })
        expect(await store.getRunApprovalDecision(scope, otherRun, approverId)).toBe('rejected')
        await execute(sql`UPDATE run SET status = 'rejected' WHERE id = ${subjectId}`)
        expect(await decision()).toBe('approved')
        expect(await decision(ids.next())).toBeUndefined()
        expect(await decision('not-an-id')).toBeUndefined()
        expect(await store.getRunApprovalDecision(scope, 'not-an-id', approverId)).toBeUndefined()
        expect(
            await store.getRunApprovalDecision({ orgId: 'not-an-id' }, subjectId, approverId)
        ).toBeUndefined()
    })

    it('lists only historical standard approvals for one run and its current owner', async () => {
        const scope = { orgId }
        const projectId = await createVotingRun()
        const first = ids.next()
        const second = ids.next()
        const otherRun = ids.next()
        await createVotingRun(otherRun)
        await insert({ approverId: second })
        await insert({ approverId: first })
        await insert({ decision: 'rejected' })
        await insert({ kind: 'break_glass' })
        await insert({ subjectId: otherRun })
        const otherOrg = ids.next()
        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${otherOrg}, 'Other org', ${otherOrg}, ${clock.now().toISOString()})`)
        await insert({ orgId: otherOrg, approverId: ids.next() })
        expect(await store.listRunStandardApprovers(scope, subjectId)).toEqual([first, second])
        expect(await store.listRunStandardApprovers(scope, otherRun)).toEqual([approverId])
        expect(await store.listRunStandardApprovers({ orgId: otherOrg }, subjectId)).toEqual([])
        expect(await store.listRunStandardApprovers(scope, ids.next())).toEqual([])
        expect(await store.listRunStandardApprovers(scope, 'invalid')).toEqual([])
        expect(await store.listRunStandardApprovers({ orgId: 'invalid' }, subjectId)).toEqual([])
        const past = new Date(clock.now().getTime() - 1).toISOString()
        await execute(sql`UPDATE run SET expires_at = ${past} WHERE id = ${subjectId}`)
        expect(await store.listRunStandardApprovers(scope, subjectId)).toEqual([first, second])
        await execute(sql`UPDATE run SET status = 'rejected' WHERE id = ${subjectId}`)
        expect(await store.listRunStandardApprovers(scope, subjectId)).toEqual([first, second])
        await execute(sql`UPDATE project SET org_id = ${otherOrg} WHERE id = ${projectId}`)
        expect(await store.listRunStandardApprovers(scope, subjectId)).toEqual([])
        expect(await store.listRunStandardApprovers({ orgId: otherOrg }, subjectId)).toEqual([])
    })

    async function historyMatches(approvedBy: readonly string[], actor = approverId, org = orgId) {
        const parameters = approvalHistoryParameters({ orgId: org }, subjectId, actor, approvedBy)
        if (!parameters) return false
        const predicate = (_dialect === 'postgres' ? pgApprovalHistoryMatches : sqliteApprovalHistoryMatches)(
            parameters
        )
        const rows = await execute(sql`SELECT CASE WHEN ${predicate} THEN 1 ELSE 0 END AS matched`, true)
        expect(rows).toEqual([{ matched: expect.any(Number) }])
        return (rows as { matched: number }[])[0]?.matched === 1
    }

    it('refuses missing history, noncanonical actors and the voter in the approved set', () => {
        const scope = { orgId }
        const caseful = `a${ids.next().slice(1)}`.toUpperCase()
        for (const invalid of [undefined, null, {}, [caseful], [approverId]]) {
            expect(approvalHistoryParameters(scope, subjectId, approverId, invalid as never)).toBeUndefined()
        }
        expect(approvalHistoryParameters(scope, caseful, approverId, [])).toBeUndefined()
        expect(approvalHistoryParameters(scope, subjectId, caseful, [])).toBeUndefined()
    })

    it('compares the set used to evaluate a vote, not just its size', async () => {
        await createVotingRun()
        const first = ids.next()
        const second = ids.next()
        expect(await historyMatches([])).toBe(true)
        await insert({ approverId: first })
        expect(await historyMatches([])).toBe(false)
        expect(await historyMatches([first])).toBe(true)
        expect(await historyMatches([second])).toBe(false)
        expect(await historyMatches([second, first])).toBe(false)
        await insert({ approverId: second })
        expect(await historyMatches([first])).toBe(false)
        expect(await historyMatches([second, first, first])).toBe(true)
        await execute(sql`DELETE FROM approval WHERE subject_id = ${subjectId} AND approver_id = ${first}`)
        expect(await historyMatches([first, second])).toBe(false)
        expect(await historyMatches([second])).toBe(true)
    })

    it('checks one current run owner and rejects a prior standard decision by the voter', async () => {
        await insert({ kind: 'break_glass' })
        expect(await historyMatches([])).toBe(false)
        const projectId = await createVotingRun()
        const otherOrg = ids.next()
        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${otherOrg}, 'Other org', ${otherOrg}, ${clock.now().toISOString()})`)
        await insert({ orgId: otherOrg, approverId: ids.next() })
        await insert({ subjectId: ids.next(), approverId: ids.next() })
        await insert({ approverId: ids.next(), decision: 'rejected' })
        expect(await historyMatches([])).toBe(true)
        expect(await historyMatches([], approverId, otherOrg)).toBe(false)
        await insert({ orgId: otherOrg, decision: 'rejected' })
        expect(await historyMatches([])).toBe(false)
        const nextVoter = ids.next()
        expect(await historyMatches([], nextVoter)).toBe(true)
        await execute(sql`UPDATE project SET org_id = ${otherOrg} WHERE id = ${projectId}`)
        expect(await historyMatches([], nextVoter)).toBe(false)
        expect(await historyMatches([], nextVoter, otherOrg)).toBe(false)
    })

    it('requires the vote, run and current project owner to agree on scope', async () => {
        const scope = { orgId }
        const otherOrg = ids.next()
        const at = clock.now().toISOString()
        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${otherOrg}, 'Other org', ${otherOrg}, ${at})`)
        await insert()
        expect(await store.getRunApprovalDecision(scope, subjectId, approverId)).toBeUndefined()
        const projectId = await createVotingRun()
        const otherApprover = ids.next()
        await insert({ orgId: otherOrg, approverId: otherApprover })
        expect(await store.getRunApprovalDecision(scope, subjectId, approverId)).toBe('approved')
        expect(await store.getRunApprovalDecision({ orgId: otherOrg }, subjectId, approverId)).toBeUndefined()
        expect(await store.getRunApprovalDecision(scope, subjectId, otherApprover)).toBeUndefined()
        expect(
            await store.getRunApprovalDecision({ orgId: otherOrg }, subjectId, otherApprover)
        ).toBeUndefined()
        await execute(sql`UPDATE project SET org_id = ${otherOrg} WHERE id = ${projectId}`)
        expect(await store.getRunApprovalDecision(scope, subjectId, approverId)).toBeUndefined()
        await execute(sql`UPDATE project SET org_id = ${orgId} WHERE id = ${projectId}`)
        expect(await store.getRunApprovalDecision(scope, subjectId, approverId)).toBe('approved')
        await execute(sql`DELETE FROM project WHERE id = ${projectId}`)
        expect(await store.getRunApprovalDecision(scope, subjectId, approverId)).toBeUndefined()
    })

    it.skipIf(_dialect === 'postgres')('does not redirect a case-distinct organization scope', async () => {
        orgId = 'eeeeeeee-0000-7000-8000-000000000001'
        const otherOrg = orgId.toUpperCase()
        for (const id of [orgId, otherOrg]) {
            await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
                VALUES (${id}, 'Case test', ${id}, ${clock.now().toISOString()})`)
        }
        const projectId = await createVotingRun()
        await insert()
        expect(await store.getRunApprovalDecision({ orgId }, subjectId, approverId)).toBe('approved')
        expect(await store.getRunApprovalDecision({ orgId: otherOrg }, subjectId, approverId)).toBeUndefined()
        expect(await store.listRunStandardApprovers({ orgId }, subjectId)).toEqual([approverId])
        expect(await store.listRunStandardApprovers({ orgId: otherOrg }, subjectId)).toEqual([])
        await execute(sql`UPDATE project SET org_id = ${otherOrg} WHERE id = ${projectId}`)
        expect(await store.getRunApprovalDecision({ orgId }, subjectId, approverId)).toBeUndefined()
        expect(await store.listRunStandardApprovers({ orgId }, subjectId)).toEqual([])
    })

    it.skipIf(_dialect === 'postgres')(
        'does not associate a vote with a case-distinct stored run',
        async () => {
            subjectId = 'dddddddd-0000-7000-8000-000000000001'
            await createVotingRun()
            const canonical = subjectId
            await execute(sql`UPDATE run SET id = ${canonical.toUpperCase()} WHERE id = ${canonical}`)
            await insert()
            expect(await store.getRunApprovalDecision({ orgId }, canonical, approverId)).toBeUndefined()
            expect(await store.listRunStandardApprovers({ orgId }, canonical)).toEqual([])
            expect(await store.listRunStandardApprovers({ orgId }, canonical.toUpperCase())).toEqual([])
        }
    )

    it('records a decision with defaults and rejects a second decision on the same subject and kind', async () => {
        const id = ids.next()
        const at = clock.now().toISOString()
        const result = await execute(
            sql`INSERT INTO approval (id, org_id, subject_type, subject_id, decision, approver_id, source, created_at)
            VALUES (${id}, ${orgId}, 'run', ${subjectId}, 'approved', ${approverId}, 'web', ${at})
            RETURNING id, kind, decision, comment, step_up_at, created_at`,
            true
        )
        expect(result).toEqual([
            {
                id,
                kind: 'standard',
                decision: 'approved',
                comment: null,
                step_up_at: null,
                created_at: _dialect === 'postgres' ? new Date(at) : at
            }
        ])
        await expect(insert({ decision: 'rejected' })).rejects.toThrow(/approval_one_decision|UNIQUE/i)
        await insert({ kind: 'break_glass', source: 'chat' })
        await insert({ approverId: ids.next(), decision: 'rejected', source: 'api' })
        await insert({ subjectId: ids.next() })
        expect(await execute(sql`SELECT decision FROM approval WHERE org_id = ${orgId}`, true)).toHaveLength(
            4
        )
    })

    it.each([
        ['subject type', { subjectType: 'config_revision' }, 'approval_subject_type_check'],
        ['kind', { kind: 'emergency' }, 'approval_kind_check'],
        ['decision', { decision: 'pending' }, 'approval_decision_check'],
        ['source', { source: 'agent' }, 'approval_source_check'],
        ['missing ID', { id: null }, 'approval_id_uuid|not-null'],
        ['malformed ID', { id: 'not-a-uuid' }, 'approval_id_uuid|invalid input syntax for type uuid']
    ] as const)('rejects invalid %s at the database boundary', async (_field, values, constraint) => {
        await expect(insert(values)).rejects.toThrow(new RegExp(constraint, 'i'))
    })

    it('cannot add a second vote by changing the representation of either UUID', async () => {
        approverId = 'aaaaaaaa-0000-7000-8000-000000000001'
        subjectId = 'bbbbbbbb-0000-7000-8000-000000000001'
        await insert()
        for (const alternate of [(id: string) => id.toUpperCase(), (id: string) => id.replaceAll('-', '')]) {
            await expect(insert({ subjectId: alternate(subjectId) })).rejects.toThrow(
                /approval_subject_id_uuid|approval_one_decision/i
            )
            await expect(insert({ approverId: alternate(approverId) })).rejects.toThrow(
                /approval_approver_id_uuid|approval_one_decision/i
            )
        }
    })

    it.skipIf(_dialect === 'postgres')('rejects SQLite UUIDs with a hidden suffix after NUL', async () => {
        await insert()
        await expect(insert({ subjectId: `${subjectId}\0extra` })).rejects.toThrow(
            /approval_subject_id_uuid/i
        )
        await expect(insert({ approverId: `${approverId}\0extra` })).rejects.toThrow(
            /approval_approver_id_uuid/i
        )
    })

    it('rejects invalid decision timestamps and accepts explicitly supplied UTC times', async () => {
        const at = clock.now().toISOString()
        const vote = (createdAt: string, stepUpAt: string) =>
            execute(sql`INSERT INTO approval
            (id, org_id, subject_type, subject_id, decision, approver_id, source, created_at, step_up_at)
            VALUES (${ids.next()}, ${orgId}, 'run', ${subjectId}, 'approved', ${approverId}, 'web', ${createdAt}, ${stepUpAt})`)
        await expect(vote('2026-02-30T00:00:00.000Z', at)).rejects.toThrow(
            /approval_created_at_check|date\/time field value out of range/i
        )
        await expect(vote('infinity', at)).rejects.toThrow(/approval_created_at_check/i)
        await expect(vote(at, 'not-a-date')).rejects.toThrow(
            /approval_step_up_at_check|invalid input syntax for type timestamp/i
        )
        await vote(at, at)
        const expected = _dialect === 'postgres' ? new Date(at) : at
        expect(
            await execute(sql`SELECT created_at, step_up_at FROM approval WHERE org_id = ${orgId}`, true)
        ).toEqual([{ created_at: expected, step_up_at: expected }])
    })

    it('retains the actor ID after account deletion and removes votes when the organization is deleted', async () => {
        await expect(insert({ orgId: ids.next() })).rejects.toThrow(/foreign key/i)
        await insert()
        await execute(sql`DELETE FROM auth_user WHERE id = ${approverId}`)
        expect(await execute(sql`SELECT id FROM auth_user WHERE id = ${approverId}`, true)).toEqual([])
        expect(await execute(sql`SELECT approver_id FROM approval WHERE org_id = ${orgId}`, true)).toEqual([
            { approver_id: approverId }
        ])
        await execute(sql`DELETE FROM auth_organization WHERE id = ${orgId}`)
        expect(await execute(sql`SELECT id FROM approval WHERE org_id = ${orgId}`, true)).toEqual([])
    })
})
