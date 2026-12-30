// SPDX-License-Identifier: Apache-2.0
// The feed between processes, on a real PostgreSQL (GRANT_TEST_PG_URL, a server where the user may create
// databases): nothing waits on the clock, each step on what it is waiting to hear.
import type { Change } from '@grantgate/core'
import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openPg } from './open.ts'
import { type PgChanges, pgChanges } from './pg-changes.ts'
import { telling } from './telling.ts'
import { ids } from './time.fixtures.ts'

const adminUrl = process.env.GRANT_TEST_PG_URL

if (process.env.GRANT_REQUIRE_PG && !adminUrl) {
    throw new Error('GRANT_REQUIRE_PG is set but GRANT_TEST_PG_URL is not: the Postgres suite would not run.')
}

/** What a listener has heard, with a promise for the next thing that satisfies `wanted`. */
function listener(feed: PgChanges) {
    const changes: Change[] = []
    const states: boolean[] = []
    const waiting: (() => void)[] = []
    const moved = () => {
        for (const check of waiting.splice(0)) check()
    }
    const stop = feed.listen(
        (change) => {
            changes.push(change)
            moved()
        },
        (hearing) => {
            states.push(hearing)
            moved()
        }
    )
    const until = (wanted: () => boolean) =>
        new Promise<void>((resolve) => {
            const check = () => (wanted() ? resolve() : waiting.push(check))
            check()
        })

    return { changes, states, until, stop }
}

describe.skipIf(!adminUrl)('changes between processes on postgres', () => {
    const name = `grant_changes_${ids.next().replaceAll('-', '')}_${process.pid}`
    const url = new URL(adminUrl ?? 'postgres://unused')
    url.pathname = `/${name}`
    const admin = async (statement: string) => {
        const client = new Client({ connectionString: adminUrl })
        await client.connect()
        try {
            return await client.query(statement)
        } finally {
            await client.end()
        }
    }
    const feeds: PgChanges[] = []
    const feed = () => {
        const made = pgChanges({ url: url.toString() })
        feeds.push(made)
        return made
    }

    beforeAll(() => admin(`CREATE DATABASE ${name}`))
    afterAll(async () => {
        for (const each of feeds) await each.close()
        await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
    })

    it('carries what a worker’s store writes to a web process, once it is there to read', async () => {
        const [worker, web] = [feed(), feed()]
        const [store, reader] = [await openPg(url.toString()), await openPg(url.toString())]
        const at = listener(web)
        await at.until(() => web.hearing())
        const writes = telling(store, worker)
        const [orgId, projectId, revisionId] = [ids.next(), ids.next(), ids.next()]
        const now = new Date()
        // biome-ignore lint/suspicious/noExplicitAny: the auth tables are typed per dialect.
        const db = store.authDatabase.db as any
        await db
            .insert(store.authDatabase.schema.auth_organization as never)
            .values({ id: orgId, name: 'Acme', slug: 'acme', createdAt: now })
        const draft = { id: revisionId, document: {}, schemaVersion: 1, authorId: 'alice' }
        await writes.createProject({ id: projectId, orgId, slug: 'web', name: 'Web', now, draft })

        await writes.saveDraft({ ...draft, expectedVersion: 1, editorId: 'alice', now })
        await at.until(() => at.changes.length > 0)

        expect(at.changes).toEqual([{ kind: 'draft', revisionId }])
        expect((await reader.getRevision(revisionId))?.draftVersion).toBe(2)
        at.stop()
        await Promise.all([store.close(), reader.close()])
    })

    it('hears what another tells, and itself, and hears again after its connection is cut', async () => {
        const [one, other] = [feed(), feed()]
        const at = listener(one)
        const too = listener(other)
        await Promise.all([at.until(() => one.hearing()), too.until(() => other.hearing())])

        other.tell({ kind: 'run', runId: 'r1' })
        await Promise.all([
            at.until(() => at.changes.length === 1),
            too.until(() => too.changes.length === 1)
        ])
        expect(at.changes).toEqual([{ kind: 'run', runId: 'r1' }])

        await admin(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
             WHERE datname = '${name}' AND application_name = 'grant-changes'`
        )
        await Promise.all([
            at.until(() => at.states.includes(false)),
            too.until(() => too.states.includes(false))
        ])
        await Promise.all([at.until(() => one.hearing()), too.until(() => other.hearing())])

        other.tell({ kind: 'run', runId: 'r2' })
        await at.until(() => at.changes.length === 2)
        expect(at.changes[1]).toEqual({ kind: 'run', runId: 'r2' })
        expect(at.states).toEqual([true, false, true])
    })
})
