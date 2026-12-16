// SPDX-License-Identifier: Apache-2.0

import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import {
    approvalSessionParameters,
    lockPgApprovalSession,
    pgApprovalSessionCurrent,
    type RunApprovalSession,
    sqliteApprovalSessionCurrent
} from './run-approval-session.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { Store } from './store.ts'

describe.each(harnesses)('run approval session guard on %s', (dialect, make) => {
    let harness: Harness
    let store: Store
    let orgId: string
    let evidence: RunApprovalSession
    let past: Date

    const pg = () => store.authDatabase.db as PgDb
    const sqlite = () => store.authDatabase.db as SqliteDb
    const run = (query: ReturnType<typeof sql>) =>
        dialect === 'postgres' ? pg().execute(query) : sqlite().run(query)

    const allowed = async (session = evidence, scope = { orgId }) => {
        const parameters = approvalSessionParameters(scope, session)
        if (!parameters) return false
        if (dialect === 'postgres') {
            return pg().transaction(
                async (tx) => {
                    if ((await lockPgApprovalSession(tx, parameters)) !== 'locked') return false
                    const result = await tx.execute<{ allowed: boolean }>(
                        sql`SELECT ${pgApprovalSessionCurrent(parameters)} AS allowed`
                    )
                    return result.rows[0]?.allowed === true
                },
                { isolationLevel: 'read committed' }
            )
        }
        const [row] = await sqlite().all<{ allowed: number }>(
            sql`SELECT ${sqliteApprovalSessionCurrent(parameters)} AS allowed`
        )
        return row?.allowed === 1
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
        const rawClock =
            dialect === 'postgres'
                ? (await pg().execute<{ instant: Date }>(sql`SELECT clock_timestamp() AS instant`)).rows[0]
                      ?.instant
                : (
                      await sqlite().all<{ instant: string }>(
                          sql`SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS instant`
                      )
                  )[0]?.instant
        if (!rawClock) throw new Error('test harness has no database clock')
        const now = new Date(rawClock).getTime()
        orgId = `a${ids.next().slice(1)}`
        const userId = ids.next()
        const sessionId = ids.next()
        const createdAt = new Date(now - 60_000)
        past = new Date(now - 30_000)
        const expiresAt = new Date(now + 3_600_000)
        evidence = { sessionId, userId, createdAt, validUntil: expiresAt.getTime() }
        const at = createdAt.toISOString()
        await run(sql`INSERT INTO auth_user (id, name, email, created_at, updated_at)
            VALUES (${userId}, 'Reviewer', ${`${userId}@acme.test`}, ${at}, ${at})`)
        await addMembership(orgId, at)
        await run(sql`INSERT INTO auth_session (id, user_id, token, active_organization_id,
            created_at, updated_at, expires_at) VALUES (${sessionId}, ${userId}, ${sessionId}, ${orgId},
            ${at}, ${at}, ${expiresAt.toISOString()})`)
    })

    async function addMembership(id: string, at = evidence.createdAt.toISOString()) {
        await run(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${id}, 'Organization', ${id}, ${at})`)
        await run(sql`INSERT INTO auth_member (id, organization_id, user_id, role, created_at)
            VALUES (${ids.next()}, ${id}, ${evidence.userId}, 'member', ${at})`)
    }

    it('refuses malformed session evidence before any query', () => {
        expect(approvalSessionParameters({ orgId }, { ...evidence, sessionId: 'invalid' })).toBeUndefined()
        expect(
            approvalSessionParameters({ orgId }, { ...evidence, createdAt: new Date(NaN) })
        ).toBeUndefined()
        expect(
            approvalSessionParameters(
                { orgId },
                {
                    ...evidence,
                    validUntil: evidence.createdAt.getTime()
                }
            )
        ).toBeUndefined()
    })

    it('requires the same stored session, user and organization', async () => {
        expect(await allowed()).toBe(true)
        expect(await allowed({ ...evidence, sessionId: ids.next() })).toBe(false)
        const otherUser = ids.next()
        const at = evidence.createdAt.toISOString()
        await run(sql`INSERT INTO auth_user (id, name, email, created_at, updated_at)
            VALUES (${otherUser}, 'Other', ${`${otherUser}@acme.test`}, ${at}, ${at})`)
        await run(sql`INSERT INTO auth_member (id, organization_id, user_id, role, created_at)
            VALUES (${ids.next()}, ${orgId}, ${otherUser}, 'member', ${at})`)
        expect(await allowed({ ...evidence, userId: otherUser })).toBe(false)
        expect(await allowed(evidence, { orgId: ids.next() })).toBe(false)
        expect(await allowed(evidence, { orgId: orgId.toUpperCase() })).toBe(dialect === 'postgres')
    })

    it('uses the active membership or the sole remaining membership', async () => {
        const other = ids.next()
        const select = (id: string | null) =>
            run(sql`UPDATE auth_session SET active_organization_id = ${id} WHERE id = ${evidence.sessionId}`)
        await select(null)
        expect(await allowed()).toBe(true)
        await select(other)
        expect(await allowed()).toBe(true)
        await addMembership(other)
        expect(await allowed()).toBe(false)
        expect(await allowed(evidence, { orgId: other })).toBe(true)
        await select(null)
        expect(await allowed()).toBe(false)
        await select(orgId.toUpperCase())
        expect(await allowed()).toBe(true)
        await run(
            sql`DELETE FROM auth_member WHERE organization_id = ${orgId} AND user_id = ${evidence.userId}`
        )
        expect(await allowed()).toBe(false)
        expect(await allowed(evidence, { orgId: other })).toBe(true)
    })

    it('checks evidence freshness and stored expiry separately', async () => {
        expect(await allowed({ ...evidence, validUntil: past.getTime() })).toBe(false)
        expect(await allowed()).toBe(true)
        await run(
            sql`UPDATE auth_session SET expires_at = ${past.toISOString()} WHERE id = ${evidence.sessionId}`
        )
        expect(await allowed()).toBe(false)
    })

    it('refuses a session not yet created according to the database clock', async () => {
        const future = new Date(evidence.validUntil - 60_000)
        await run(
            sql`UPDATE auth_session SET created_at = ${future.toISOString()} WHERE id = ${evidence.sessionId}`
        )
        expect(await allowed({ ...evidence, createdAt: future })).toBe(false)
    })

    it('rejects replaced and deleted session rows', async () => {
        await run(
            sql`UPDATE auth_session SET created_at = ${past.toISOString()} WHERE id = ${evidence.sessionId}`
        )
        expect(await allowed()).toBe(false)
        expect(await allowed({ ...evidence, createdAt: past })).toBe(true)
        await run(sql`DELETE FROM auth_session WHERE id = ${evidence.sessionId}`)
        expect(await allowed({ ...evidence, createdAt: past })).toBe(false)
    })

    it.runIf(dialect === 'postgres')('refuses a stale-snapshot isolation level', async () => {
        const parameters = approvalSessionParameters({ orgId }, evidence)
        if (!parameters) throw new Error('test session must provide valid evidence')
        await expect(
            pg().transaction((tx) => lockPgApprovalSession(tx, parameters), {
                isolationLevel: 'repeatable read'
            })
        ).rejects.toThrow('require a PostgreSQL READ COMMITTED transaction')
    })

    it.runIf(dialect === 'postgres')('does not round a changed session creation time', async () => {
        await run(sql`UPDATE auth_session SET created_at = created_at + interval '1 microsecond'
            WHERE id = ${evidence.sessionId}`)
        expect(await allowed()).toBe(false)
    })

    it.runIf(dialect !== 'postgres')('checks the session within a guarded mutation', async () => {
        const parameters = approvalSessionParameters({ orgId }, evidence)
        if (!parameters) throw new Error('test session must provide valid evidence')
        const claim = (name: string) =>
            sqlite().all<{ name: string }>(sql`
            UPDATE auth_user SET name = ${name}
            WHERE id = ${evidence.userId} AND ${sqliteApprovalSessionCurrent(parameters)}
            RETURNING name`)
        expect(await claim('Allowed')).toEqual([{ name: 'Allowed' }])
        await run(
            sql`UPDATE auth_session SET expires_at = ${past.toISOString()} WHERE id = ${evidence.sessionId}`
        )
        expect(await claim('Refused')).toEqual([])
        expect(await sqlite().all(sql`SELECT name FROM auth_user WHERE id = ${evidence.userId}`)).toEqual([
            { name: 'Allowed' }
        ])
    })

    it.runIf(dialect === 'postgres')('holds the session and serializes membership additions', async () => {
        const other = ids.next()
        const at = evidence.createdAt.toISOString()
        await run(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${other}, 'Other', ${other}, ${at})`)
        const parameters = approvalSessionParameters({ orgId }, evidence)
        if (!parameters) throw new Error('test session must provide valid evidence')
        const writer = await pg().$client.connect()
        try {
            await writer.query("SET lock_timeout = '250ms'")
            await writer.query('BEGIN')
            try {
                await writer.query('SELECT id FROM auth_session WHERE id = $1 FOR UPDATE', [
                    evidence.sessionId
                ])
                await pg().transaction(
                    async (tx) => {
                        await tx.execute(sql`SET LOCAL lock_timeout = '2s'`)
                        expect(await lockPgApprovalSession(tx, parameters)).toBe('busy')
                        const current = await tx.execute<{ timeout: string }>(sql`
                            SELECT current_setting('lock_timeout') AS timeout`)
                        expect(current.rows[0]?.timeout).toBe('2s')
                    },
                    { isolationLevel: 'read committed' }
                )
            } finally {
                await writer.query('ROLLBACK')
            }
            await pg().transaction(
                async (tx) => {
                    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`)
                    expect(await lockPgApprovalSession(tx, { ...parameters, sessionId: ids.next() })).toBe(
                        'missing'
                    )
                    // Missing evidence must not leave the user locked by the outer transaction.
                    await writer.query('SELECT id FROM auth_user WHERE id = $1 FOR UPDATE NOWAIT', [
                        evidence.userId
                    ])
                    expect(await lockPgApprovalSession(tx, parameters)).toBe('locked')
                    const current = await tx.execute<{ timeout: string }>(sql`
                        SELECT current_setting('lock_timeout') AS timeout`)
                    expect(current.rows[0]?.timeout).toBe('2s')
                    await expect(
                        writer.query('UPDATE auth_session SET active_organization_id = $1 WHERE id = $2', [
                            other,
                            evidence.sessionId
                        ])
                    ).rejects.toMatchObject({ code: '55P03' })
                    await expect(
                        writer.query(
                            "INSERT INTO auth_member (id, organization_id, user_id, role, created_at) VALUES ($1,$2,$3,'member',$4)",
                            [ids.next(), other, evidence.userId, at]
                        )
                    ).rejects.toMatchObject({ code: '55P03' })
                    await expect(
                        writer.query('DELETE FROM auth_member WHERE organization_id = $1 AND user_id = $2', [
                            orgId,
                            evidence.userId
                        ])
                    ).rejects.toMatchObject({ code: '55P03' })
                },
                { isolationLevel: 'read committed' }
            )
            await writer.query('UPDATE auth_session SET active_organization_id = $1 WHERE id = $2', [
                other,
                evidence.sessionId
            ])
        } finally {
            writer.release(true)
        }
    })

    it.runIf(dialect !== 'postgres')('does not trust noncanonical stored expiration text', async () => {
        const offset = new Date(evidence.validUntil).toISOString().replace('Z', '+00:00')
        await run(sql`UPDATE auth_session SET expires_at = ${offset} WHERE id = ${evidence.sessionId}`)
        expect(await allowed()).toBe(false)
    })
})
