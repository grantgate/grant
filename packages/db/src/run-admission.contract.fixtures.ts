// SPDX-License-Identifier: Apache-2.0
import {
    CANCELLABLE_RUN_STATUSES,
    diffConfig,
    documentHash,
    type ProjectConfig,
    parseConfig,
    projectConfig,
    RERUN_POLICIES,
    RUN_STATUSES,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { CANCELLED_UNCONFIRMED, dispatchRun, parseVersion, runLocks, versionSortKey } from '@grantgate/core'
import Database from 'better-sqlite3'
import { eq, type SQL, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { SQLiteDialect } from 'drizzle-orm/sqlite-core'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { clock, type Harness, ids } from './harness.fixtures.ts'
import { createPgConfigStore } from './pg-config-store.ts'
import { lockWaits } from './pg-lock.fixtures.ts'
import { createPgRunDecisionStore } from './pg-run-decision.ts'
import { createPgStore, lockProjectRuns, type PgDb } from './pg-store.ts'
import {
    approvalEligibilityParameters,
    type ObservedApprover,
    pgApprovalEligibilityMatches,
    sqliteApprovalEligibilityMatches
} from './run-approval-eligibility.ts'
import { approvalHistoryParameters } from './run-approval-history.ts'
import {
    type EvaluatedCancellation,
    type EvaluatedCompletion,
    prepareRunApproval,
    prepareRunCompletion,
    prepareRunRejection,
    type RunCompletion,
    type RunDecisionStore,
    RunIdUnusableError
} from './run-decision.ts'
import type { SqliteDb } from './sqlite-store.ts'
import {
    type GuardedCallbackResultStore,
    type HoldTarget,
    type NewJob,
    type NewRun,
    type ReleaseHoldQuery,
    type RunHoldQuery,
    runJobKey,
    type Store,
    TIME_WINDOW_ERROR,
    type Transition
} from './store.ts'

const orgId = `a${ids.next().slice(1)}`
const scope = { orgId }
const version = parseVersion('v1.0.0', { scheme: 'semver' })
if (!version) throw new Error('test tag is not valid semver')

/**
 * How a run of a target ended. `not sent`, `token refused` and `refused` are dispatch_failed: the request
 * never left, the connector was refused its sign-in first, or the provider refused the request itself.
 * `stopped` was sent and then reported cancelled by its workflow.
 */
type Ending =
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | 'rejected'
    | 'expired'
    | 'not sent'
    | 'token refused'
    | 'refused'
    | 'stopped'
    | 'stopped, token since cleared'

/** Ended runs of one target in number order, and whether after_failure then allows another. */
const HISTORIES: [Ending[], boolean][] = [
    [['cancelled'], true],
    [['rejected', 'expired', 'cancelled', 'not sent'], true],
    [['failed', 'cancelled'], true],
    [['succeeded', 'failed', 'rejected'], true],
    [['succeeded', 'cancelled'], false],
    [['succeeded', 'rejected'], false],
    [['succeeded', 'expired'], false],
    [['succeeded', 'not sent'], false],
    [['succeeded', 'token refused'], false],
    [['succeeded', 'cancelled', 'rejected', 'expired', 'not sent'], false],
    [['succeeded', 'refused'], true],
    [['succeeded', 'stopped'], true],
    [['succeeded', 'stopped', 'cancelled'], true],
    [['succeeded', 'stopped, token since cleared'], true]
]

export const runAdmission = (dialect: string, make: () => Harness) => {
    let harness: Harness
    let store: Store
    let projectId: string
    let releaseId: string
    let configRevisionId: string
    let userId: string
    let memberId: string
    // biome-ignore lint/suspicious/noExplicitAny: the auth tables are typed per dialect.
    const authDb = () => store.authDatabase.db as any
    const table = (name: string) => store.authDatabase.schema[name] as never

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
        await authDb()
            .insert(table('auth_organization'))
            .values({ id: orgId, name: 'Acme', slug: 'acme', createdAt: clock.now() })
    })
    afterAll(async () => {
        await store.close()
        await harness.dispose()
    })
    beforeEach(async () => {
        projectId = ids.next()
        releaseId = ids.next()
        configRevisionId = ids.next()
        const now = clock.now()
        userId = ids.next()
        memberId = ids.next()
        await authDb()
            .insert(table('auth_user'))
            .values({
                id: userId,
                name: 'Alice',
                email: `${userId}@acme.test`,
                createdAt: now,
                updatedAt: now
            })
        await authDb()
            .insert(table('auth_member'))
            .values({ id: memberId, organizationId: orgId, userId, role: 'owner', createdAt: now })
        const slug = `web-${projectId.slice(0, 8)}`
        const { config, issues } = parseConfig({
            schemaVersion: SCHEMA_VERSION,
            project: { slug, name: 'Web' },
            environments: [{ id: 'staging', name: 'Staging' }],
            releaseTypes: [
                {
                    id: 'web',
                    name: 'Web',
                    detection: { sources: [{ kind: 'api' }] },
                    matching: { tagPattern: { value: 'v*' } }
                }
            ]
        })
        if (!config) throw new Error(JSON.stringify(issues))
        await store.createProject({
            id: projectId,
            orgId,
            slug,
            name: 'Web',
            now,
            draft: {
                id: configRevisionId,
                document: config,
                schemaVersion: SCHEMA_VERSION,
                authorId: 'publisher'
            }
        })
        expect(
            await store.publish({
                id: configRevisionId,
                expectedStatus: 'draft',
                expectedVersion: 1,
                document: config,
                documentHash: await documentHash(config),
                schemaVersion: SCHEMA_VERSION,
                changeSummary: summarizeChanges(diffConfig({}, config), undefined, config),
                projections: projectConfig(config),
                project: config.project,
                publishedBy: 'reviewer',
                now
            })
        ).toMatchObject({ published: true })
        await store.createRelease(
            {
                id: releaseId,
                orgId,
                projectId,
                configRevisionId,
                releaseTypeId: 'web',
                tag: 'v1.0.0',
                version,
                versionSort: versionSortKey(version, now),
                commitSha: null,
                ref: null,
                url: null,
                status: 'ready',
                source: 'api',
                fields: {},
                revision: 1,
                announcedBy: 'token:ci',
                readyAt: now,
                createdAt: now
            },
            { events: [], jobs: [] }
        )
    })

    function press(admission: Partial<NonNullable<NewRun['admission']>> = {}): NewRun {
        const now = clock.now()
        const target = { projectId, releaseId, actionId: 'ship', environmentId: null }
        return {
            id: ids.next(),
            orgId,
            ...target,
            ...runLocks({ scope: 'none' }, target),
            status: 'queued',
            actorId: 'user:alice',
            source: 'web',
            idempotencyKey: ids.next(),
            now,
            admission: {
                configRevisionId,
                releaseRevision: 1,
                releaseRowVersion: 1,
                clock,
                projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles: [] },
                inputs: { version: 'v1' },
                reason: 'Release window',
                approvalsRequired: 0,
                expiresAt: null,
                queuedAt: now,
                dispatchAt: now,
                requestHash: 'fingerprint',
                rerun: 'after_failure',
                ...admission
            }
        }
    }

    const jobFor = (run: NewRun): NewJob => ({
        id: ids.next(),
        orgId,
        type: 'run.dispatch',
        payload: { runId: run.id },
        runAt: run.now
    })
    const jobsOf = async (id: string) =>
        (await store.listJobs()).filter(({ payload }) => (payload as { runId: string }).runId === id)
    /** The queued runs the reconciler would take to have lost their dispatch job. */
    const jobless = async () =>
        (await store.listDueRuns({ now: clock.now(), limit: 100_000 }))
            .filter(({ needs }) => needs === 'dispatch')
            .map(({ runId }) => runId)
    /** A session of this test's user in its organization, live by the database's clock. */
    async function liveSession(holder = userId): Promise<EvaluatedCancellation['session']> {
        const now = await databaseNow()
        const [id, createdAt, expiresAt] = [ids.next(), new Date(now - 60_000), new Date(now + 3_600_000)]
        await authDb().insert(table('auth_session')).values({
            id,
            token: id,
            userId: holder,
            activeOrganizationId: orgId,
            createdAt,
            updatedAt: createdAt,
            expiresAt
        })
        return { sessionId: id, userId: holder, createdAt, validUntil: expiresAt.getTime() }
    }
    /** What an owner's cancellation of a waiting run is judged from. */
    const cancellationOf = (
        run: NewRun,
        session: EvaluatedCancellation['session'],
        patch: Partial<EvaluatedCancellation> = {}
    ): EvaluatedCancellation => ({
        runId: run.id,
        projectId,
        runVersion: 1,
        status: run.status,
        requesterActorId: run.actorId,
        session,
        access: { userId: session.userId, orgRole: 'owner', verifiedEmail: null, roles: [] },
        qualifyingRoles: null,
        comment: null,
        ...patch
    })
    const cancelRun = (input: EvaluatedCancellation, org = scope) =>
        (store as Store & RunDecisionStore).commitRunCancellation(org, input)
    /** A run of the target waiting for one approval, and when that expires. */
    async function waitingRun(rerun: 'always' | 'after_failure' = 'always', lockKey: string | null = null) {
        const due = new Date(clock.now().getTime() + 60_000)
        const run: NewRun = {
            ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null, rerun }),
            lockKey,
            status: 'awaiting_approval'
        }
        expect(await store.createRun(run)).toMatchObject({ created: true })
        return { run, due }
    }

    /** Ends a run that still waits, as a person cancelling, the expiry sweep or a veto does. */
    async function endWaiting(
        { run, due }: Awaited<ReturnType<typeof waitingRun>>,
        ending: 'cancelled' | 'expired' | 'rejected'
    ) {
        if (ending === 'cancelled') {
            expect(await cancelRun(cancellationOf(run, await liveSession()))).toBe(true)
        } else if (ending === 'expired') {
            expect(await store.expireRunApproval(scope, run.id, due)).toBe(true)
        } else {
            const veto = { id: run.id, from: ['awaiting_approval' as const], to: 'rejected' as const }
            expect(await store.transition({ ...veto, now: run.now })).toBe(true)
        }
    }

    /** Admits another run of the target and ends it, through the writers and engine that end one so. */
    async function endedRun(ending: Ending) {
        if (ending === 'cancelled' || ending === 'expired' || ending === 'rejected') {
            const waiting = await waitingRun()
            await endWaiting(waiting, ending)
            return waiting.run
        }
        const run = press({ rerun: 'always' })
        expect(await store.createRun(run)).toMatchObject({ created: true })
        const { id, now } = run
        if (ending === 'succeeded' || ending === 'failed') {
            expect(await store.transition({ id, from: ['queued'], to: ending, now })).toBe(true)
            return run
        }
        const sent = ending.startsWith('stopped')
        const dispatch = async () => {
            if (sent) return { externalRef: { id } }
            const answered = {
                'not sent': { sentToProvider: 'no' as const },
                'token refused': { sentToProvider: 'no' as const, providerStatus: 401 },
                refused: { sentToProvider: 'yes' as const, providerStatus: 422 }
            }[ending as 'not sent' | 'token refused' | 'refused']
            const options = { retryable: false, ...answered }
            throw Object.assign(new Error(ending), { code: 'invalid', options })
        }
        const ports = {
            runs: store,
            clock: { now: async () => new Date(await databaseNow()) },
            tokens: { issue: async () => ({ token: 't', hash: 'a'.repeat(64) }), verify: async () => false }
        }
        await dispatchRun(ports, { runId: id, target: { dispatch }, attempt: 1 })
        if (sent) {
            const callbacks = store as unknown as GuardedCallbackResultStore
            const detail = await callbacks.getRunDetail(id)
            if (!detail?.callbackTokenHash || !detail.guardedCallbackDeadline) throw new Error('not sent')
            const reported = await callbacks.commitCallbackResult({
                runId: id,
                orgId,
                projectId,
                releaseId,
                version: detail.version,
                from: 'running',
                to: 'cancelled',
                hash: detail.callbackTokenHash,
                expiresAt: detail.guardedCallbackDeadline
            })
            expect(reported).toBe(true)
        }
        // No writer clears a sent run's token today: its start must be enough on its own.
        if (ending === 'stopped, token since cleared') {
            const patch = { callbackTokenHash: null }
            expect(await store.transition({ id, from: ['cancelled'], to: 'cancelled', now, patch })).toBe(
                true
            )
        }
        expect((await store.getRun(id))?.status).toBe(sent ? 'cancelled' : 'dispatch_failed')
        return run
    }

    /** Open now by the database's clock, which the harness Clock cannot stand in for. */
    const openWindow = () => ({ from: Date.now() - 60_000, until: Date.now() + 60_000 })

    /** The release writer's expiry of every unstarted run, at the caller's time. */
    async function failRelease(now: Date) {
        const current = await store.getRelease(scope, releaseId)
        const expected = { rowVersion: current?.rowVersion as number }
        const update = { id: releaseId, expected, set: {}, expireOpenRuns: 'release_failed' as const, now }
        expect(await store.updateRelease(scope, update, { events: [], jobs: [] })).toBeDefined()
    }

    /** finished_at, updated_at and the ending event's time are all `at`, as text in canonical form. */
    async function expectRecorded(id: string, at: string, status = 'expired') {
        const query = sql`SELECT finished_at, updated_at, (SELECT created_at FROM run_event
            WHERE run_id = run.id AND to_status = ${status}) AS event_at FROM run WHERE id = ${id}`
        const [row] =
            dialect === 'postgres'
                ? await authDb().execute(query, 'objects')
                : ((await authDb().all(query)) as Record<string, string>[])
        const text = (value: string) => (dialect === 'postgres' ? new Date(value).toISOString() : value)
        expect([row?.finished_at, row?.updated_at, row?.event_at].map(text)).toEqual([at, at, at])
    }

    /** An overdue run waiting for approval, created at `at`. */
    async function overdueRun(at = clock.now()) {
        const releaseRowVersion = (await store.getRelease(scope, releaseId))?.rowVersion as number
        const holder: NewRun = {
            ...press({
                approvalsRequired: 1,
                expiresAt: at,
                queuedAt: null,
                dispatchAt: null,
                releaseRowVersion
            }),
            now: at,
            lockKey: `run:${releaseId}`,
            status: 'awaiting_approval'
        }
        expect(await store.createRun(holder)).toMatchObject({ created: true })
        return holder
    }

    const writeTime = (id: string, column: 'created_at' | 'updated_at', value: string) => {
        const statement = sql`UPDATE run SET ${sql.identifier(column)} = ${value} WHERE id = ${id}`
        return dialect === 'postgres' ? authDb().execute(statement) : authDb().run(statement)
    }

    /** Ends `holder` through one of the writers, whose caller says it is `now`. */
    async function endRun(writer: string, holder: NewRun, now: Date) {
        if (writer === 'sweep') expect(await store.expireDueApprovals(now, 1000)).not.toHaveLength(0)
        if (writer === 'scoped') expect(await store.expireRunApproval(scope, holder.id, now)).toBe(true)
        if (writer === 'release') await failRelease(now)
        if (writer === 'cancel')
            expect(await cancelRun(cancellationOf(holder, await liveSession()))).toBe(true)
        if (writer === 'admission') {
            const next = { ...press({ clock: { now: () => now } }), now, lockKey: holder.lockKey }
            expect(await store.createRun(next)).toMatchObject({ created: true })
        }
    }

    const reasonOf = (writer: string) =>
        writer === 'release' ? 'release_failed' : writer === 'publish' ? 'config_changed' : 'approval_expired'

    it.each(['sweep', 'scoped', 'admission', 'publish', 'release'])(
        'keeps %s expiry at the last update when that is later than its own time',
        async (writer) => {
            // Ahead of both the fixed clock and the database clock, which publish records.
            const updated = new Date(Math.max(await databaseNow(), clock.now().getTime()) + 3_600_000)
            const publishRepair = writer === 'publish' ? await unreadableBase() : undefined
            const holder = await overdueRun()
            await writeTime(holder.id, 'updated_at', updated.toISOString())
            if (publishRepair) expect(await publishRepair()).toEqual([holder.id])
            else await endRun(writer, holder, clock.now())
            expect(await store.getRun(holder.id)).toMatchObject({ status: 'expired', version: 2 })
            expect((await store.listRunEvents(holder.id)).at(-1)).toMatchObject({
                fromStatus: 'awaiting_approval',
                toStatus: 'expired',
                actor: 'system',
                payload: { reason: reasonOf(writer) }
            })
            await expectRecorded(holder.id, updated.toISOString())
        }
    )

    it.each(['sweep', 'scoped', 'admission', 'release'])(
        'records the caller time of %s expiry when it is later than the last update',
        async (writer) => {
            const holder = await overdueRun()
            const later = new Date(clock.now().getTime() + 60_000)
            await endRun(writer, holder, later)
            await expectRecorded(holder.id, later.toISOString())
        }
    )

    it('keeps release expiry at or after creation when the caller clock is behind', async () => {
        const holder = await overdueRun()
        await failRelease(new Date(clock.now().getTime() - 60_000))
        await expectRecorded(holder.id, holder.now.toISOString())
    })

    it.each(['sweep', 'release', 'cancel'])(
        'ends a run with imported times through %s, recording only a readable canonical time',
        async (writer) => {
            // Earlier than the database clock, so a stored 'now' would show if it were read.
            const now = '2000-01-01T00:00:00.000Z'
            const ahead = '2099-01-01T00:00:00.000Z'
            const imported: (readonly [string, string])[] =
                dialect === 'postgres'
                    ? [
                          ['infinity', now],
                          ['-infinity', now],
                          ['20000-01-01 00:00:00+00', now]
                      ]
                    : [
                          ['2099-01-01T07:00:00+07:00', ahead],
                          ['2099-01-01T00:00:00Z', ahead],
                          ['2099-01-01T24:00:00Z', '2099-01-02T00:00:00.000Z'],
                          ['2099-01-31T24:00:00Z', '2099-02-01T00:00:00.000Z'],
                          // Sorts after `now` as text, but names an earlier instant.
                          ['2000-01-01T05:00:00+07:00', now],
                          ['not a timestamp', now],
                          // Not dates, though strftime reads them as the current time or a Julian day.
                          ['now', now],
                          ['subsec', now],
                          ['5000000', now],
                          // A date followed by what strftime does not read.
                          ['2099-01-01 now', now],
                          ['2099-01-01 00:00:00+00', now],
                          ['2099-01-01T00:00:00+0700', now]
                      ]
            for (const column of ['created_at', 'updated_at'] as const) {
                for (const [value, recorded] of imported) {
                    const holder = await overdueRun(new Date(now))
                    await writeTime(holder.id, column, value)
                    const before = await databaseNow()
                    await endRun(writer, holder, new Date(now))
                    const ended = writer === 'cancel' ? 'cancelled' : 'expired'
                    expect((await store.getRun(holder.id))?.status).toBe(ended)
                    let at = recorded
                    // A cancellation takes the database's time, where an expiry here takes the caller's.
                    if (writer === 'cancel' && recorded === now) {
                        const finished = (await store.getRunDetail(holder.id))?.finishedAt as Date
                        expect(finished.getTime()).toBeGreaterThanOrEqual(before)
                        expect(finished.getTime()).toBeLessThanOrEqual(await databaseNow())
                        at = finished.toISOString()
                    }
                    await expectRecorded(holder.id, at, ended)
                }
            }
        }
    )

    it('reads current approval candidates with verified email and active roles in one project', async () => {
        const candidateOrg = ids.next()
        const candidateScope = { orgId: candidateOrg }
        const candidateProject = ids.next()
        const reviewer = ids.next()
        const formerMember = 'former-member'
        const reviewerMembership = ids.next()
        const now = clock.now()
        const expiresAt = new Date(now.getTime() + 60_000)
        await authDb().insert(table('auth_organization')).values({
            id: candidateOrg,
            name: 'Candidates',
            slug: candidateOrg,
            createdAt: now
        })
        await authDb().insert(table('auth_member')).values({
            id: ids.next(),
            organizationId: candidateOrg,
            userId,
            role: 'owner',
            createdAt: now
        })
        await store.createProject({
            id: candidateProject,
            orgId: candidateOrg,
            slug: 'candidates',
            name: 'Candidates',
            now
        })
        await authDb().insert(table('auth_user')).values({
            id: reviewer,
            name: 'Reviewer',
            email: 'reviewer@acme.test',
            emailVerified: true,
            createdAt: now,
            updatedAt: now
        })
        await authDb().insert(table('auth_member')).values({
            id: reviewerMembership,
            organizationId: candidateOrg,
            userId: reviewer,
            role: 'member',
            createdAt: now
        })
        for (const [subject, roles, expiry] of [
            [reviewer, ['approver', 'deployer'], expiresAt],
            [formerMember, ['project_admin'], null]
        ] as const) {
            await store.setProjectRoles(candidateScope, {
                projectId: candidateProject,
                userId: subject,
                roles,
                expiresAt: expiry,
                ids: roles.map(() => ids.next()),
                by: userId,
                now
            })
        }
        const otherOrg = ids.next()
        const otherUser = ids.next()
        await authDb()
            .insert(table('auth_organization'))
            .values({ id: otherOrg, name: 'Other', slug: otherOrg, createdAt: now })
        await authDb().insert(table('auth_user')).values({
            id: otherUser,
            name: 'Other',
            email: 'other@acme.test',
            createdAt: now,
            updatedAt: now
        })
        await authDb().insert(table('auth_member')).values({
            id: ids.next(),
            organizationId: otherOrg,
            userId: otherUser,
            role: 'owner',
            createdAt: now
        })
        const otherProject = ids.next()
        await store.setProjectRoles(candidateScope, {
            projectId: otherProject,
            userId: reviewer,
            roles: ['builder'],
            expiresAt: null,
            ids: [ids.next()],
            by: userId,
            now
        })
        await store.setProjectRoles(
            { orgId: otherOrg },
            {
                projectId: candidateProject,
                userId: reviewer,
                roles: ['project_admin'],
                expiresAt: null,
                ids: [ids.next()],
                by: userId,
                now
            }
        )
        const binding = sql`INSERT INTO role_binding (id, org_id, project_id, subject_id, subject_type, role, created_at)
            VALUES (${ids.next()}, ${candidateOrg}, ${candidateProject}, ${reviewer}, 'team', 'project_admin', ${now.toISOString()}),
                   (${ids.next()}, ${candidateOrg}, ${candidateProject}, ${reviewer}, 'user', 'viewer', ${now.toISOString()})`
        if (dialect === 'postgres') await authDb().execute(binding)
        else await authDb().run(binding)
        const owner = { userId, orgRole: 'owner', verifiedEmail: null, projectRoles: [], roleExpiries: {} }
        const member = { userId: reviewer, orgRole: 'member', verifiedEmail: 'reviewer@acme.test' }
        const mine = (at: Date) => store.listApprovalCandidates(candidateScope, candidateProject, at)
        expect(await mine(now)).toEqual([
            owner,
            {
                ...member,
                projectRoles: ['approver', 'deployer', 'viewer'],
                roleExpiries: { approver: expiresAt, deployer: expiresAt, viewer: null }
            }
        ])
        expect(await mine(expiresAt)).toEqual([
            owner,
            { ...member, projectRoles: ['viewer'], roleExpiries: { viewer: null } }
        ])
        expect(
            await store.listApprovalCandidates(candidateScope, candidateProject, expiresAt, reviewer)
        ).toEqual([{ ...member, projectRoles: ['viewer'], roleExpiries: { viewer: null } }])
        expect(await store.listApprovalCandidates(candidateScope, candidateProject, now, otherUser)).toEqual(
            []
        )
        if (dialect !== 'postgres') {
            await authDb().run(sql`UPDATE auth_user SET email_verified = 2 WHERE id = ${reviewer}`)
            expect(await mine(expiresAt)).toEqual([
                owner,
                { ...member, verifiedEmail: null, projectRoles: ['viewer'], roleExpiries: { viewer: null } }
            ])
        }
        expect(await store.listApprovalCandidates({ orgId: ids.next() }, candidateProject, now)).toEqual([])
        expect(await store.listApprovalCandidates(candidateScope, ids.next(), now)).toEqual([])
        expect(await store.listApprovalCandidates({ orgId: 'invalid' }, candidateProject, now)).toEqual([])
        expect(await store.listApprovalCandidates(candidateScope, 'invalid', now)).toEqual([])
        const memberships = store.authDatabase.schema.auth_member as { id: Parameters<typeof eq>[0] } & object
        await authDb().delete(memberships).where(eq(memberships.id, reviewerMembership))
        expect(await mine(now)).toEqual([owner])
    })

    it.runIf(dialect !== 'postgres')(
        'reads approval candidates only for exact stored project keys',
        async () => {
            const lowerOrg = `a${ids.next().slice(1)}`
            const otherOrg = lowerOrg.toUpperCase()
            const lowerProject = `a${ids.next().slice(1)}`
            const upperProject = lowerProject.toUpperCase()
            const now = clock.now()
            for (const [id, role] of [
                [lowerOrg, 'owner'],
                [otherOrg, 'member']
            ]) {
                await authDb()
                    .insert(table('auth_organization'))
                    .values({ id, name: 'Organization', slug: id, createdAt: now })
                await authDb()
                    .insert(table('auth_member'))
                    .values({ id: ids.next(), organizationId: id, userId, role, createdAt: now })
            }
            await store.createProject({
                id: lowerProject,
                orgId: lowerOrg,
                slug: 'lower',
                name: 'Lower',
                now
            })
            await store.createProject({
                id: upperProject,
                orgId: otherOrg,
                slug: 'upper',
                name: 'Upper',
                now
            })
            await authDb().run(sql`INSERT INTO role_binding
            (id, org_id, project_id, subject_id, subject_type, role, created_at)
            VALUES (${ids.next()}, ${otherOrg}, ${upperProject}, ${userId}, 'user', 'approver', ${now.toISOString()})`)
            const lowerScope = { orgId: lowerOrg }
            const otherScope = { orgId: otherOrg }
            expect(await store.listApprovalCandidates(otherScope, upperProject, now, userId)).toMatchObject([
                { userId, orgRole: 'member', projectRoles: ['approver'] }
            ])
            expect(await store.listApprovalCandidates(lowerScope, lowerProject, now, userId)).toMatchObject([
                { userId, orgRole: 'owner', projectRoles: [] }
            ])
            expect(await store.listApprovalCandidates(otherScope, lowerProject, now)).toEqual([])
            expect(await store.listApprovalCandidates(lowerScope, upperProject, now)).toEqual([])

            // SQLite stores user IDs as text. Both modes must resolve the same stored identity.
            const legacyUser = `legacy-${ids.next()}`
            await authDb()
                .insert(table('auth_user'))
                .values({
                    id: legacyUser,
                    name: 'Legacy user',
                    email: `${legacyUser}@acme.test`,
                    createdAt: now,
                    updatedAt: now
                })
            await authDb().insert(table('auth_member')).values({
                id: ids.next(),
                organizationId: otherOrg,
                userId: legacyUser,
                role: 'member',
                createdAt: now
            })
            const all = await store.listApprovalCandidates(otherScope, upperProject, now)
            expect(all).toContainEqual(expect.objectContaining({ userId: legacyUser }))
            expect(await store.listApprovalCandidates(otherScope, upperProject, now, legacyUser)).toEqual(
                all.filter(({ userId }) => userId === legacyUser)
            )
        }
    )

    it('rechecks the eligibility inputs of both the voter and historical approvers', async () => {
        const other = ids.next()
        const membershipId = ids.next()
        const email = `${other}@acme.test`
        const now = clock.now()
        await authDb().insert(table('auth_user')).values({
            id: other,
            name: 'Other',
            email,
            emailVerified: true,
            createdAt: now,
            updatedAt: now
        })
        const execute = (statement: ReturnType<typeof sql>) =>
            dialect === 'postgres' ? authDb().execute(statement) : authDb().run(statement)
        const addMembership = () =>
            authDb().insert(table('auth_member')).values({
                id: membershipId,
                organizationId: orgId,
                userId: other,
                role: 'member',
                createdAt: now
            })
        const owner: ObservedApprover = {
            userId,
            membership: { orgRole: 'owner', verifiedEmail: null, projectRoles: [] }
        }
        const observer = (membership: ObservedApprover['membership']): ObservedApprover => ({
            userId: other,
            membership
        })
        const run = press()
        expect(await store.createRun(run)).toMatchObject({ created: true })
        const otherProject = ids.next()
        await store.createProject({
            id: otherProject,
            orgId,
            slug: `other-${otherProject}`,
            name: 'Other',
            now
        })
        const matches = async (observed: ObservedApprover[], org = scope, targetProject = projectId) => {
            const history = approvalHistoryParameters(org, run.id, userId, [other])
            if (!history) throw new Error('test voters must have valid stored IDs')
            const snapshot = approvalEligibilityParameters(history, targetProject, observed)
            if (!snapshot) return false
            if (dialect === 'postgres') {
                const result = await (store.authDatabase.db as PgDb).execute<{ matched: boolean }>(
                    sql`SELECT ${pgApprovalEligibilityMatches(snapshot)} AS matched`
                )
                return result.rows[0]?.matched === true
            }
            const [result] = await (store.authDatabase.db as SqliteDb).all<{ matched: number }>(
                sql`SELECT ${sqliteApprovalEligibilityMatches(snapshot)} AS matched`
            )
            return result?.matched === 1
        }
        expect(await matches([owner, observer(null)])).toBe(true)
        expect(await matches([owner])).toBe(false)
        expect(await matches([observer(null)])).toBe(false)
        expect(await matches([owner, owner, observer(null)])).toBe(false)
        expect(await matches([owner, observer(null), { userId: ids.next(), membership: null }])).toBe(false)
        expect(await matches([owner, observer(null)], { orgId: ids.next() })).toBe(false)
        expect(await matches([owner, observer(null)], scope, otherProject)).toBe(false)
        await addMembership()
        const member = { orgRole: 'member', verifiedEmail: email, projectRoles: ['approver'] as const }
        await store.setProjectRoles(scope, {
            projectId,
            userId: other,
            roles: member.projectRoles,
            expiresAt: null,
            ids: [ids.next()],
            by: userId,
            now
        })
        expect(await matches([owner, observer(null)])).toBe(false)
        expect(await matches([owner, observer(member)])).toBe(true)
        expect(await matches([owner, observer({ ...member, projectRoles: ['deployer'] })])).toBe(false)
        await execute(sql`UPDATE auth_user SET email = ${`changed-${email}`} WHERE id = ${other}`)
        expect(await matches([owner, observer(member)])).toBe(false)
        await execute(
            sql`UPDATE auth_user SET email_verified = ${dialect === 'postgres' ? false : 0} WHERE id = ${other}`
        )
        const unverified = { ...member, verifiedEmail: null }
        expect(await matches([owner, observer(unverified)])).toBe(true)
        const setExpiry = (at: string) =>
            execute(sql`UPDATE role_binding SET expires_at = ${at}
            WHERE org_id = ${orgId} AND project_id = ${projectId} AND subject_id = ${other}`)
        await setExpiry('9999-12-31T23:59:59.999Z')
        expect(await matches([owner, observer(unverified)])).toBe(true)
        if (dialect !== 'postgres') {
            await setExpiry('9999-12-31T23:59:59.999+00:00')
            expect(await matches([owner, observer(unverified)])).toBe(false)
            // An unnormalized imported expiry must not authorize the mutation.
            expect(await matches([owner, observer({ ...unverified, projectRoles: [] })])).toBe(true)
        }
        await setExpiry('2000-01-01T00:00:00.000Z')
        expect(await matches([owner, observer(unverified)])).toBe(false)
        if (dialect === 'postgres') {
            await setExpiry('290000-01-01T00:00:00.000Z')
            expect(await matches([owner, observer(unverified)])).toBe(false)
        }
        const noRoles = { ...unverified, projectRoles: [] }
        expect(await matches([owner, observer(noRoles)])).toBe(true)
        await execute(sql`UPDATE auth_member SET role = 'admin' WHERE id = ${membershipId}`)
        expect(await matches([owner, observer(noRoles)])).toBe(false)
        await execute(sql`DELETE FROM auth_member WHERE id = ${membershipId}`)
        expect(await matches([owner, observer(null)])).toBe(true)
        await execute(sql`UPDATE auth_member SET role = 'member' WHERE id = ${memberId}`)
        expect(await matches([owner, observer(null)])).toBe(false)
    })

    const votes = ['rejection', 'approval', 'completion'] as const
    describe.each(votes)('committing evaluated run %ss', (sent) => {
        const approving = sent === 'approval'
        const completing = sent === 'completion'
        // What messages call the vote.
        const word = sent === 'rejection' ? 'rejection' : 'approval'
        // An approval is short of the quorum only when the run requires more than one.
        const required = approving ? 3 : 1
        // The run once the vote is recorded.
        const status = { rejection: 'rejected', approval: 'awaiting_approval', completion: 'queued' }[sent]
        const recorded = { status, version: 2 }
        let pending: NewRun
        let input: EvaluatedCompletion
        const decisionStore = () => store as Store & RunDecisionStore
        /** Sends evidence as it is. Only for attempts that are meant to be refused on its shape. */
        const send = async (
            patch: Partial<EvaluatedCompletion> = {},
            org = scope,
            writer?: RunDecisionStore,
            as = sent
        ): Promise<boolean | RunCompletion> => {
            const target = writer ?? decisionStore()
            const evidence = { ...input, ...patch }
            if (as === 'rejection') return target.commitRunRejection(org, evidence)
            if (as === 'approval') return target.commitRunApproval(org, evidence)
            // As the boolean the other two answer with; a rerun refusal stays visible.
            const answer = await target.completeRunApproval(org, evidence)
            return answer === 'rerun' ? answer : answer === 'recorded'
        }
        /**
         * For every other attempt. The evidence must pass the shared validation, so that a refusal on its
         * shape cannot pass for one by what the database holds. The PostgreSQL writer also refuses, before
         * any SQL, integers and text that its columns cannot hold.
         */
        const commit = (
            patch: Partial<EvaluatedCompletion> = {},
            org = scope,
            writer?: RunDecisionStore,
            as = sent
        ) => {
            const prepare = {
                rejection: prepareRunRejection,
                approval: prepareRunApproval,
                completion: prepareRunCompletion
            }[as]
            expect(prepare(org, { ...input, ...patch })).toBeDefined()
            return send(patch, org, writer, as)
        }
        const pg = () => store.authDatabase.db as PgDb
        const sqlite = () => store.authDatabase.db as SqliteDb
        const execute = (statement: ReturnType<typeof sql>) =>
            dialect === 'postgres' ? pg().execute(statement) : sqlite().run(statement)
        const rows = async <T extends Record<string, unknown>>(statement: ReturnType<typeof sql>) =>
            dialect === 'postgres'
                ? await pg().execute<T>(statement, 'objects')
                : await sqlite().all<T>(statement)

        beforeEach(async () => {
            const [time] = await rows<{ instant: Date | string }>(
                dialect === 'postgres'
                    ? sql`SELECT clock_timestamp() AS instant`
                    : sql`SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS instant`
            )
            if (!time) throw new Error('test database must provide its clock')
            const dbNow = new Date(time.instant).getTime()
            const createdAt = new Date(dbNow - 60_000)
            const expiresAt = new Date(dbNow + 3_600_000)
            const sessionId = ids.next()
            await authDb().insert(table('auth_session')).values({
                id: sessionId,
                token: sessionId,
                userId,
                activeOrganizationId: orgId,
                createdAt,
                updatedAt: createdAt,
                expiresAt
            })
            // Keep the stored JSON's formatting, not a reconstruction from the decoded revision.
            if (dialect !== 'postgres') {
                await execute(
                    sql`UPDATE config_revision SET document = ' ' || document WHERE id = ${configRevisionId}`
                )
            }
            const revision = await decisionStore().getRunDecisionRevision(
                { ...scope, projectId },
                configRevisionId
            )
            if (!revision?.documentHash) throw new Error('test revision must have a stored hash')
            pending = {
                ...press({ approvalsRequired: required, expiresAt, queuedAt: null, dispatchAt: null }),
                now: createdAt,
                status: 'awaiting_approval',
                lockKey: `run:${releaseId}`
            }
            expect(await store.createRun(pending)).toMatchObject({ created: true })
            input = {
                voteId: ids.next(),
                runId: pending.id,
                projectId,
                runVersion: 1,
                requesterActorId: pending.actorId,
                actionId: pending.actionId,
                environmentId: pending.environmentId,
                approvalsRequired: required,
                approvals: 1,
                expiresAt,
                approvedBy: [],
                observed: [
                    { userId, membership: { orgRole: 'owner', verifiedEmail: null, projectRoles: [] } }
                ],
                session: { sessionId, userId, createdAt, validUntil: expiresAt.getTime() },
                admittedRevisionId: configRevisionId,
                admittedHash: revision.documentHash,
                admittedDocument: revision.document,
                policyRevisionId: configRevisionId,
                policyHash: revision.documentHash,
                policyDocument: revision.document,
                releaseId,
                releaseRevision: 1,
                releaseRowVersion: 1,
                stepUpUntil: null,
                comment: 'Wait for the verification results.',
                timeWindow: { from: createdAt.getTime(), until: expiresAt.getTime() },
                rerun: 'after_failure',
                dispatchJobId: ids.next()
            }
        })

        it.each(['cancellation', 'vote'])(
            'lets only one of a cancellation and the vote win, %s first',
            async (first) => {
                const cancellation = () => cancelRun(cancellationOf(pending, input.session))
                const writes = first === 'vote' ? [commit, cancellation] : [cancellation, commit]
                const results = await Promise.all(
                    writes.map((write) => write().catch((error: { code?: string }) => error.code))
                )
                expect(results.filter((result) => result === true)).toHaveLength(1)
                expect(await store.listRunEvents(pending.id)).toHaveLength(2)
            }
        )

        it('takes a rejection in an archived project, and no approval', async () => {
            await execute(sql`UPDATE project SET archived_at = created_at WHERE id = ${projectId}`)
            const vetoed = sent === 'rejection'

            expect(await commit()).toBe(vetoed)
            expect(await store.getRun(pending.id)).toMatchObject({
                status: vetoed ? 'rejected' : 'awaiting_approval',
                version: vetoed ? 2 : 1
            })
        })

        // Only a veto closes the run; approvals racing each other are covered below.
        const veto = it.runIf(sent === 'rejection')
        veto('commits only one veto and one event across concurrent attempts without dispatch', async () => {
            const results = await Promise.all(
                [commit(), commit({ voteId: ids.next() })].map((write) =>
                    // A stalled PostgreSQL runner can make the loser give up on the run lock.
                    write.catch((error: { code?: string }) => error.code)
                )
            )
            expect(results.filter((result) => result === true)).toHaveLength(1)
            expect([false, 'run.busy']).toContain(results.find((result) => result !== true))
            expect(await commit({ voteId: ids.next() })).toBe(false)
            expect(await store.getRun(pending.id)).toMatchObject({ status: 'rejected', version: 2 })
            expect(await store.getRunApprovalDecision(scope, pending.id, userId)).toBe('rejected')
            expect(await rows(sql`SELECT comment FROM approval WHERE subject_id = ${pending.id}`)).toEqual([
                { comment: input.comment }
            ])
            const events = await store.listRunEvents(pending.id)
            expect(events).toHaveLength(2)
            expect(events[1]).toMatchObject({
                type: 'status_changed',
                fromStatus: 'awaiting_approval',
                toStatus: 'rejected',
                actor: `user:${userId}`
            })
            expect(events[1]?.createdAt).toEqual((await store.getRunDetail(pending.id))?.finishedAt)
            expect(await jobsOf(pending.id)).toEqual([])
            expect(
                await store.createRun({ ...pending, id: ids.next(), idempotencyKey: ids.next() })
            ).toMatchObject({ created: true })
        })

        it('uses the superseded admission document and current policy from different revisions', async () => {
            const previous = parseConfig((await store.getPublished(projectId))?.document).config
            if (!previous) throw new Error('test project must have a valid revision')
            const document = { ...previous, project: { ...previous.project, name: 'Renamed' } }
            const policyRevisionId = ids.next()
            const now = clock.now()
            expect(
                await store.openDraft({
                    id: policyRevisionId,
                    projectId,
                    orgId,
                    document,
                    baseRevisionId: configRevisionId,
                    schemaVersion: SCHEMA_VERSION,
                    authorId: 'publisher',
                    now
                })
            ).toMatchObject({ created: true })
            expect(
                await store.publish({
                    id: policyRevisionId,
                    expectedStatus: 'draft',
                    expectedVersion: 1,
                    document,
                    documentHash: await documentHash(document),
                    schemaVersion: SCHEMA_VERSION,
                    changeSummary: summarizeChanges(diffConfig(previous, document), previous, document),
                    projections: projectConfig(document),
                    project: document.project,
                    publishedBy: 'reviewer',
                    now
                })
            ).toMatchObject({ published: true })
            expect(await store.getRun(pending.id)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            expect(await commit()).toBe(false)
            const policy = await decisionStore().getRunDecisionRevision(
                { ...scope, projectId },
                policyRevisionId
            )
            if (!policy) throw new Error('test policy revision must be published')
            expect(
                await commit({
                    policyRevisionId,
                    policyHash: policy.documentHash,
                    policyDocument: policy.document
                })
            ).toBe(true)
        })

        it('records the fresh session and decision time without moving the run clock back', async () => {
            const stepUpUntil = input.expiresAt.getTime() - 1_000
            const future = new Date(stepUpUntil + 1000).toISOString()
            await execute(sql`UPDATE run SET updated_at = ${future} WHERE id = ${pending.id}`)
            expect(await send({ stepUpUntil, session: { ...input.session, validUntil: Infinity } })).toBe(
                false
            )
            expect(await commit({ stepUpUntil })).toBe(true)
            const [vote] = await rows<{ step_up_at: string | Date; created_at: string | Date }>(sql`
                SELECT step_up_at, created_at FROM approval WHERE subject_id = ${pending.id}`)
            expect(new Date(vote?.step_up_at ?? '').toISOString()).toBe(input.session.createdAt.toISOString())
            expect(new Date(vote?.created_at ?? '').getTime()).toBeLessThan(stepUpUntil)
            const stamped = sent === 'rejection' ? 'finishedAt' : 'updatedAt'
            expect((await store.getRunDetail(pending.id))?.[stamped]?.toISOString()).toBe(future)
            if (!completing) return
            const admission = await store.getRunAdmission(scope, pending.id)
            const due = [admission?.queuedAt, admission?.dispatchAt, (await jobsOf(pending.id))[0]?.runAt]
            expect(due).toEqual([new Date(future), new Date(future), new Date(future)])
        })

        it('refuses stale scope, identity, release, revision and eligibility evidence', async () => {
            expect(await commit({}, { orgId: ids.next() })).toBe(false)
            expect(await commit({ runVersion: 2 })).toBe(false)
            expect(await commit({ runVersion: 2_147_483_648 })).toBe(false)
            expect(await commit({ releaseRevision: 2_147_483_648 })).toBe(false)
            expect(await commit({ actionId: 'ship\u0000' })).toBe(false)
            expect(
                await commit({
                    observed: [
                        {
                            userId,
                            membership: { orgRole: 'owner\u0000', verifiedEmail: null, projectRoles: [] }
                        }
                    ]
                })
            ).toBe(false)
            // A higher quorum is not evidence for a completing vote at all: change the stored one.
            if (completing) {
                await execute(sql`UPDATE run SET approvals_required = 2 WHERE id = ${pending.id}`)
                expect(await commit()).toBe(false)
                await execute(sql`UPDATE run SET approvals_required = 1 WHERE id = ${pending.id}`)
            } else expect(await commit({ approvalsRequired: 2 })).toBe(false)
            expect(await commit({ expiresAt: new Date(input.expiresAt.getTime() + 1) })).toBe(false)
            expect(await commit({ releaseRevision: 2 })).toBe(false)
            expect(await commit({ releaseRowVersion: 2 })).toBe(false)
            expect(await commit({ admittedHash: '0'.repeat(64) })).toBe(false)
            expect(await commit({ policyHash: '0'.repeat(64) })).toBe(false)
            expect(await commit({ policyDocument: ` ${input.policyDocument}` })).toBe(false)
            expect(await commit({ admittedDocument: ` ${input.admittedDocument}` })).toBe(false)
            expect(
                await decisionStore().getRunDecisionRevision(
                    { ...scope, projectId: ids.next() },
                    configRevisionId
                )
            ).toBeUndefined()
            expect(await commit({ policyRevisionId: ids.next() })).toBe(false)
            expect(
                await commit({
                    session: { ...input.session, validUntil: input.session.createdAt.getTime() + 1 }
                })
            ).toBe(false)
            await execute(sql`UPDATE auth_member SET role = 'member' WHERE id = ${memberId}`)
            expect(await commit()).toBe(false)
            expect(await store.getRun(pending.id)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            expect(await store.getRunApprovalDecision(scope, pending.id, userId)).toBeUndefined()
            expect(await store.listRunEvents(pending.id)).toHaveLength(1)
            await execute(sql`UPDATE auth_member SET role = 'owner' WHERE id = ${memberId}`)
            await execute(sql`DELETE FROM auth_session WHERE id = ${input.session.sessionId}`)
            expect(await commit()).toBe(false)
        })

        it('refuses an expired run or step-up and changes to a revision without a new hash', async () => {
            const previousDeadline = input.expiresAt.toISOString()
            expect(await commit({ stepUpUntil: input.session.createdAt.getTime() + 1 })).toBe(false)
            const pastDeadline = new Date('2000-01-01T00:00:00.000Z')
            await execute(
                sql`UPDATE run SET expires_at = ${pastDeadline.toISOString()} WHERE id = ${pending.id}`
            )
            expect(await commit({ expiresAt: pastDeadline })).toBe(false)
            const futureCreation = new Date(input.expiresAt.getTime() - 1_000).toISOString()
            await execute(sql`UPDATE run SET expires_at = ${previousDeadline}, created_at = ${futureCreation}
                WHERE id = ${pending.id}`)
            expect(await commit()).toBe(false)
            await execute(
                sql`UPDATE run SET created_at = ${pending.now.toISOString()} WHERE id = ${pending.id}`
            )
            await execute(sql`UPDATE config_revision SET document = '{}' WHERE id = ${configRevisionId}`)
            expect(await commit()).toBe(false)
            expect(await store.getRun(pending.id)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            expect(await store.getRunApprovalDecision(scope, pending.id, userId)).toBeUndefined()
            expect(await store.listRunEvents(pending.id)).toHaveLength(1)
        })

        it('refuses changed targets and an existing veto from another voter', async () => {
            await execute(sql`UPDATE run SET actor_id = ${`user:${userId}`} WHERE id = ${pending.id}`)
            expect(await commit()).toBe(false)
            await execute(sql`UPDATE run SET actor_id = ${pending.actorId}, action_id = 'another'
                WHERE id = ${pending.id}`)
            expect(await commit()).toBe(false)
            await execute(sql`UPDATE run SET action_id = ${pending.actionId}, environment_id = 'other'
                WHERE id = ${pending.id}`)
            expect(await commit()).toBe(false)
            await execute(
                sql`UPDATE run SET environment_id = ${pending.environmentId} WHERE id = ${pending.id}`
            )
            await execute(sql`INSERT INTO approval (id, org_id, subject_type, subject_id, decision, approver_id, source, created_at)
                VALUES (${ids.next()}, ${orgId}, 'run', ${pending.id}, 'rejected', ${ids.next()}, 'web', ${input.session.createdAt.toISOString()})`)
            expect(await commit()).toBe(false)
            expect(await store.getRun(pending.id)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            expect(await store.listRunEvents(pending.id)).toHaveLength(1)
        })

        it('checks historical votes even when a previous approver account is gone', async () => {
            const previous = ids.next()
            await execute(sql`INSERT INTO approval (id, org_id, subject_type, subject_id, decision, approver_id, source, created_at)
                VALUES (${ids.next()}, ${orgId}, 'run', ${pending.id}, 'approved', ${previous}, 'web', ${input.session.createdAt.toISOString()})`)
            expect(await commit()).toBe(false)
            const evidence = {
                approvedBy: [previous],
                observed: [...input.observed, { userId: previous, membership: null }]
            }
            // The absent account takes a table lock, which PostgreSQL's autovacuum can briefly be holding.
            for (let attempt = 1; ; attempt++) {
                const answer = await commit(evidence).catch((error: { code?: string }) => error.code ?? error)
                if (answer === 'run.busy' && attempt < 5) {
                    await new Promise((resolve) => setTimeout(resolve, 100))
                    continue
                }
                expect(answer).toBe(true)
                break
            }
            expect(await store.listRunStandardApprovers(scope, pending.id)).toEqual(
                sent === 'rejection' ? [previous] : expect.arrayContaining([previous, userId])
            )
        })

        it.runIf(dialect === 'postgres')('refuses a concurrent historical account creation', async () => {
            const previous = ids.next()
            const at = input.session.createdAt.toISOString()
            await execute(sql`INSERT INTO approval (id, org_id, subject_type, subject_id, decision, approver_id, source, created_at)
                VALUES (${ids.next()}, ${orgId}, 'run', ${pending.id}, 'approved', ${previous}, 'web', ${at})`)
            const evidence = {
                approvedBy: [previous],
                observed: [...input.observed, { userId: previous, membership: null }]
            }
            await pg().transaction(async (tx) => {
                await tx.execute(sql`INSERT INTO auth_user (id, name, email, created_at, updated_at)
                    VALUES (${previous}, 'Other', ${`${previous}@acme.test`}, ${at}, ${at})`)
                await expect(commit(evidence)).rejects.toMatchObject({ code: 'run.busy' })
                await tx.execute(sql`INSERT INTO auth_member (id, organization_id, user_id, role, created_at)
                    VALUES (${ids.next()}, ${orgId}, ${previous}, 'member', ${at})`)
            })
            expect(await commit(evidence)).toBe(false)
            expect(await store.getRun(pending.id)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            expect(
                await commit({
                    ...evidence,
                    observed: [
                        ...input.observed,
                        {
                            userId: previous,
                            membership: { orgRole: 'member', verifiedEmail: null, projectRoles: [] }
                        }
                    ]
                })
            ).toBe(true)
        })

        it.runIf(dialect === 'postgres')(
            'rolls back all writes when the session is no longer live after insertion',
            async () => {
                await execute(sql`CREATE FUNCTION expire_decision_session() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN
                    UPDATE auth_session SET expires_at = created_at WHERE user_id = NEW.approver_id;
                    RETURN NEW;
                END;
            $$`)
                try {
                    await execute(sql`CREATE TRIGGER expire_decision_session AFTER INSERT ON approval
                    FOR EACH ROW EXECUTE FUNCTION expire_decision_session()`)
                    expect(await commit()).toBe(false)
                    expect(await store.getRun(pending.id)).toMatchObject({
                        status: 'awaiting_approval',
                        version: 1
                    })
                    expect(await store.getRunApprovalDecision(scope, pending.id, userId)).toBeUndefined()
                    expect(await store.listRunEvents(pending.id)).toHaveLength(1)
                } finally {
                    await execute(sql`DROP TRIGGER IF EXISTS expire_decision_session ON approval`)
                    await execute(sql`DROP FUNCTION expire_decision_session()`)
                }
                expect(await commit()).toBe(true)
            }
        )

        it.runIf(dialect === 'postgres')('does not commit when a write did not create its row', async () => {
            await execute(sql`CREATE FUNCTION skip_decision_insert() RETURNS trigger LANGUAGE plpgsql
                AS $$ BEGIN RETURN NULL; END; $$`)
            try {
                await execute(sql`CREATE TRIGGER skip_decision_insert BEFORE INSERT ON approval
                    FOR EACH ROW EXECUTE FUNCTION skip_decision_insert()`)
                await expect(commit()).rejects.toThrow(`Could not commit the run ${word}.`)
                expect(await store.getRun(pending.id)).toMatchObject({
                    status: 'awaiting_approval',
                    version: 1
                })
                expect(await store.getRunApprovalDecision(scope, pending.id, userId)).toBeUndefined()
                expect(await store.listRunEvents(pending.id)).toHaveLength(1)
            } finally {
                await execute(sql`DROP TRIGGER IF EXISTS skip_decision_insert ON approval`)
                await execute(sql`DROP FUNCTION skip_decision_insert()`)
            }
            expect(await commit()).toBe(true)
        })

        it('rolls back the run update if the vote insert fails', async () => {
            const at = input.session.createdAt.toISOString()
            await execute(sql`INSERT INTO approval (id, org_id, subject_type, subject_id, decision, approver_id, source, created_at)
                VALUES (${input.voteId}, ${orgId}, 'run', ${ids.next()}, 'approved', ${userId}, 'web', ${at})`)
            const thrown = (await commit().catch((error: Error) => error)) as Error
            // D1 errors carry no code.
            const named =
                dialect === 'postgres'
                    ? ' (SQLSTATE 23505)'
                    : dialect === 'sqlite'
                      ? ' (SQLITE_CONSTRAINT_PRIMARYKEY)'
                      : ''
            // The whole message: no comment, document or id from the failed statement.
            expect(thrown.message).toBe(
                `Could not commit the run ${word}${named}. Read the current run before retrying.`
            )
            expect(thrown.cause).toBeUndefined()
            expect(await store.getRun(pending.id)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            expect(await store.getRunApprovalDecision(scope, pending.id, userId)).toBeUndefined()
            expect(await store.listRunEvents(pending.id)).toHaveLength(1)
            expect(await commit({ voteId: ids.next() })).toBe(true)
        })

        // A trigger is the only way to fail the event insert: no input reaches a run_event constraint.
        it('rolls back every write if the event insert fails, naming no bound value', async () => {
            if (dialect === 'postgres') {
                await execute(sql`CREATE FUNCTION fail_decision_event() RETURNS trigger LANGUAGE plpgsql
                    AS $$ BEGIN RAISE EXCEPTION 'refused %', NEW.payload; END; $$`)
            }
            const named = {
                postgres: ' (SQLSTATE P0001)',
                sqlite: ' (SQLITE_CONSTRAINT_TRIGGER)',
                d1: ''
            }[dialect]
            try {
                await execute(
                    dialect === 'postgres'
                        ? sql`CREATE TRIGGER fail_decision_event BEFORE INSERT ON run_event
                            FOR EACH ROW EXECUTE FUNCTION fail_decision_event()`
                        : sql`CREATE TRIGGER fail_decision_event BEFORE INSERT ON run_event
                            BEGIN SELECT RAISE(ABORT, 'refused'); END`
                )
                const thrown = (await commit().catch((error: Error) => error)) as Error
                expect(thrown.message).toBe(
                    `Could not commit the run ${word}${named}. Read the current run before retrying.`
                )
                expect(thrown.cause).toBeUndefined()
                await expectUnwritten()
            } finally {
                const on = dialect === 'postgres' ? sql`ON run_event` : sql``
                await execute(sql`DROP TRIGGER IF EXISTS fail_decision_event ${on}`)
                if (dialect === 'postgres') await execute(sql`DROP FUNCTION fail_decision_event()`)
            }
            expect(await commit()).toBe(true)
        })

        // A trigger can drop a row without an error, which each insert of a vote must notice.
        it.each(
            [
                ['approval', 'is ignored'],
                ['run_event', 'is ignored'],
                ['job', 'is ignored'],
                ['job', 'fails']
            ].filter(([table]) => completing || table !== 'job')
        )('rolls back every write when the %s insert %s', async (table, how) => {
            const fails = how === 'fails'
            const named = {
                postgres: fails ? ' (SQLSTATE P0001)' : '',
                sqlite: fails ? ' (SQLITE_CONSTRAINT_TRIGGER)' : ' (SQLITE_ERROR)',
                d1: ''
            }[dialect as 'postgres' | 'sqlite' | 'd1']
            const target = sql.raw(table as string)
            if (dialect === 'postgres') {
                const body = sql.raw(fails ? "RAISE EXCEPTION 'refused';" : 'RETURN NULL;')
                await execute(sql`CREATE FUNCTION break_insert() RETURNS trigger
                    LANGUAGE plpgsql AS $$ BEGIN ${body} END; $$`)
            }
            try {
                const action = sql.raw(fails ? "RAISE(ABORT, 'refused')" : 'RAISE(IGNORE)')
                await execute(
                    dialect === 'postgres'
                        ? sql`CREATE TRIGGER break_insert BEFORE INSERT ON ${target}
                            FOR EACH ROW EXECUTE FUNCTION break_insert()`
                        : sql`CREATE TRIGGER break_insert BEFORE INSERT ON ${target}
                            BEGIN SELECT ${action}; END`
                )
                await expect(commit()).rejects.toThrow(`Could not commit the run ${word}${named}.`)
                await expectUnwritten()
            } finally {
                const on = dialect === 'postgres' ? sql`ON ${target}` : sql``
                await execute(sql`DROP TRIGGER IF EXISTS break_insert ${on}`)
                if (dialect === 'postgres') await execute(sql`DROP FUNCTION break_insert()`)
            }
            expect(await commit()).toBe(true)
        })

        const complete = (
            patch: Partial<EvaluatedCompletion> = {},
            writer: RunDecisionStore = decisionStore()
        ) => {
            const evidence = { ...input, ...patch }
            expect(prepareRunCompletion(scope, evidence)).toBeDefined()
            return writer.completeRunApproval(scope, evidence)
        }

        /** Another run of the pending one's target, numbered after it or before it. */
        async function otherRun(
            status: 'queued' | 'running' | 'failed' | 'succeeded',
            admitted: 'before' | 'after' = 'after'
        ) {
            const other = press({ rerun: 'always' })
            expect(await store.createRun(other)).toMatchObject({ created: true })
            if (status !== 'queued') {
                const change = { id: other.id, from: ['queued' as const], to: status, now: other.now }
                expect(await store.transition(change)).toBe(true)
            }
            if (admitted === 'before') await moveLast()
            return other
        }

        /** Before it by number: the pending run moves past every other, which keep their order. */
        async function moveLast() {
            const next = sql`(SELECT MAX(number) + 1 FROM run WHERE project_id = ${projectId})`
            await execute(sql`UPDATE run SET number = ${next} WHERE id = ${pending.id}`)
        }

        /** Ends the pending run, lets another one time out, and asks again: the vote is then for that. */
        async function askAfterTimedOutRun() {
            const { id, now } = pending
            const cancel = { id, from: ['awaiting_approval' as const], to: 'cancelled' as const, now }
            expect(await store.transition(cancel)).toBe(true)
            const earlier = await otherRun('queued')
            const timedOut = { id: earlier.id, from: ['queued' as const], to: 'timed_out' as const, now }
            expect(await store.transition(timedOut)).toBe(true)
            pending = { ...pending, id: ids.next(), idempotencyKey: ids.next() }
            expect(await store.createRun(pending)).toMatchObject({ created: true })
            input = { ...input, runId: pending.id }
            const lateSuccess = {
                id: earlier.id,
                from: ['timed_out' as const],
                to: 'succeeded' as const,
                now
            }
            return { earlier, lateSuccess }
        }

        const code = (error: { code?: string }) => error.code
        const databaseTime = () => (store as Store & GuardedCallbackResultStore).databaseTime()

        describe.runIf(sent !== 'rejection')('an approval', () => {
            const short = it.runIf(approving)
            const final = it.runIf(completing)
            const runRow = async () => {
                const [row] = await rows(sql`SELECT * FROM run WHERE id = ${pending.id}`)
                if (!row) throw new Error('test run must exist')
                // op_token only marks which SQLite write won.
                const { version, updated_at, op_token, ...kept } = row
                return { version, kept }
            }

            /** A veto while the run waits for approvals, its evidence checked like every other attempt. */
            const reject = (patch: Partial<EvaluatedCompletion> = {}) =>
                commit(patch, scope, undefined, 'rejection')

            type Voter = Pick<EvaluatedCompletion, 'session' | 'observed'>
            /** What `voter` sends on reading the run again, after `approver`'s approval. */
            const reread = (voter: Voter, approver: Voter) => ({
                ...voter,
                runVersion: 2,
                approvedBy: [approver.session.userId],
                observed: [...approver.observed, ...voter.observed],
                approvals: 2
            })

            /** Starts two writes in either order, and answers in the order they are given. */
            async function race(
                first: () => Promise<unknown>,
                second: () => Promise<unknown>,
                swap: boolean
            ) {
                const started = swap ? [second(), first()] : [first(), second()]
                const answers = await Promise.all(started.map((write) => write.catch(code)))
                return swap ? answers.reverse() : answers
            }

            /** Bob, another owner with a live session, and what his vote sends on reading the run first. */
            async function secondApprover() {
                const id = ids.next()
                const sessionId = ids.next()
                const { createdAt } = input.session
                await authDb()
                    .insert(table('auth_user'))
                    .values({ id, name: 'Bob', email: `${id}@acme.test`, createdAt, updatedAt: createdAt })
                await authDb()
                    .insert(table('auth_member'))
                    .values({ id: ids.next(), organizationId: orgId, userId: id, role: 'owner', createdAt })
                await authDb().insert(table('auth_session')).values({
                    id: sessionId,
                    token: sessionId,
                    userId: id,
                    activeOrganizationId: orgId,
                    createdAt,
                    updatedAt: createdAt,
                    expiresAt: input.expiresAt
                })
                const membership = { orgRole: 'owner', verifiedEmail: null, projectRoles: [] }
                return {
                    voteId: ids.next(),
                    session: { ...input.session, sessionId, userId: id },
                    // Only Bob: evidence names the voter and the people in approvedBy, nobody else.
                    observed: [{ userId: id, membership }],
                    comment: null,
                    dispatchJobId: ids.next()
                }
            }

            const time = (value: unknown) => new Date(value as string).toISOString()

            it('records the vote, version, update time, event and, when final, the dispatch job', async () => {
                const before = await runRow()
                const from = await databaseTime()
                expect(await commit()).toBe(true)
                const to = await databaseTime()

                const detail = await store.getRunDetail(pending.id)
                const at = detail?.updatedAt as Date
                expect(at.getTime()).toBeGreaterThanOrEqual(from.getTime())
                expect(at.getTime()).toBeLessThanOrEqual(to.getTime())
                expect(detail).toMatchObject({ status, version: 2, finishedAt: null })
                // Deadline, lock key, finish time and every other column are as they were.
                const { kept } = await runRow()
                const queued = { status, queued_at: kept.queued_at, dispatch_at: kept.dispatch_at }
                expect(kept).toEqual({ ...before.kept, ...(completing && queued) })
                if (completing)
                    expect([kept.queued_at, kept.dispatch_at].map(time)).toEqual([time(at), time(at)])

                const votes = await rows<{ created_at: string | Date }>(
                    sql`SELECT * FROM approval WHERE subject_id = ${pending.id}`
                )
                expect(votes).toEqual([
                    {
                        id: input.voteId,
                        org_id: orgId,
                        subject_type: 'run',
                        subject_id: pending.id,
                        kind: 'standard',
                        decision: 'approved',
                        approver_id: userId,
                        comment: input.comment,
                        source: 'web',
                        step_up_at: null,
                        created_at: expect.anything()
                    }
                ])
                expect(new Date(votes[0]?.created_at ?? '')).toEqual(at)
                const events = await store.listRunEvents(pending.id)
                expect(events).toHaveLength(2)
                expect(events[1]).toEqual({
                    id: expect.any(Number),
                    runId: pending.id,
                    type: completing ? 'status_changed' : 'approval',
                    fromStatus: completing ? 'awaiting_approval' : null,
                    toStatus: completing ? 'queued' : null,
                    payload: { decision: 'approved', approvalId: input.voteId, approvals: 1, required },
                    actor: `user:${userId}`,
                    createdAt: at
                })
                const job = {
                    id: input.dispatchJobId,
                    orgId,
                    type: 'run.dispatch',
                    status: 'pending',
                    attempts: 0,
                    maxAttempts: 5,
                    payload: { runId: pending.id },
                    dedupeKey: `run:${pending.id}:dispatch`,
                    runAt: at,
                    createdAt: at,
                    lastError: null
                }
                expect(await jobsOf(pending.id)).toEqual(completing ? [job] : [])
                const stored = await rows(
                    sql`SELECT priority, updated_at FROM job WHERE id = ${input.dispatchJobId}`
                )
                expect(stored.map((row) => [row.priority, time(row.updated_at)])).toEqual(
                    completing ? [[10, time(at)]] : []
                )

                // A run that approval queued is left to the job made with it.
                expect(await jobless()).not.toContain(pending.id)
                if (completing) {
                    await execute(sql`DELETE FROM job WHERE id = ${input.dispatchJobId}`)
                    expect(await jobless()).toContain(pending.id)
                }
            })

            short(
                'never records an expiry before the approval, though the caller clock is behind',
                async () => {
                    expect(await commit()).toBe(true)
                    const approved = (await store.getRunDetail(pending.id))?.updatedAt as Date
                    await failRelease(pending.now)
                    expect(await store.getRun(pending.id)).toMatchObject({ status: 'expired', version: 3 })
                    await expectRecorded(pending.id, approved.toISOString())
                }
            )

            short('takes the second approval only with the new version and history', async () => {
                const bob = await secondApprover()
                expect(await commit()).toBe(true)
                const fresh = reread(bob, input)
                // As Bob first read it, then with only the history new, then with only the version new.
                expect(await commit(bob)).toBe(false)
                expect(await commit({ ...fresh, runVersion: 1 })).toBe(false)
                expect(await commit({ ...bob, runVersion: 2 })).toBe(false)
                expect(await store.listRunStandardApprovers(scope, pending.id)).toEqual([userId])
                expect(await store.listRunEvents(pending.id)).toHaveLength(2)

                expect(await commit(fresh)).toBe(true)
                expect(await store.getRun(pending.id)).toMatchObject({
                    status: 'awaiting_approval',
                    version: 3
                })
                expect(await store.listRunStandardApprovers(scope, pending.id)).toHaveLength(2)
                expect((await store.listRunEvents(pending.id))[2]).toMatchObject({
                    payload: { approvals: 2, required: 3 },
                    actor: `user:${bob.session.userId}`
                })
                expect(await jobsOf(pending.id)).toEqual([])
            })

            // SQLite writes in the order asked, so starting either vote first shows both outcomes.
            it.each(['Alice', 'Bob'])(
                'records one of two approvers voting from the same evidence, %s writing first',
                async (first) => {
                    const bob = await secondApprover()
                    const answers = await race(
                        () => commit(),
                        () => commit(bob),
                        first === 'Bob'
                    )
                    expect(answers.filter((answer) => answer === true)).toHaveLength(1)
                    expect([false, 'run.busy']).toContain(answers.find((answer) => answer !== true))
                    const aliceWon = answers[0] === true
                    if (dialect === 'sqlite') expect(aliceWon).toBe(first === 'Alice')
                    const [winner, loser] = aliceWon ? [input, bob] : [bob, input]
                    expect(await store.listRunStandardApprovers(scope, pending.id)).toEqual([
                        winner.session.userId
                    ])
                    expect(await store.listRunEvents(pending.id)).toHaveLength(2)
                    expect(await jobsOf(pending.id)).toHaveLength(completing ? 1 : 0)
                    // A queued run takes no more votes.
                    if (completing) return

                    // Read again, the other vote counts.
                    expect(await commit({ ...reread(loser, winner), voteId: loser.voteId })).toBe(true)
                    expect(await store.listRunStandardApprovers(scope, pending.id)).toHaveLength(2)
                }
            )

            it.each(['approval', 'rejection'])(
                'lets exactly one of an approval and a rejection from the same evidence win, the %s writing first',
                async (first) => {
                    const bob = await secondApprover()
                    const answers = await race(
                        () => commit(),
                        () => reject(bob),
                        first === 'rejection'
                    )
                    expect(answers.filter((answer) => answer === true)).toHaveLength(1)
                    expect([false, 'run.busy']).toContain(answers.find((answer) => answer !== true))
                    const approved = answers[0] === true
                    if (dialect === 'sqlite') expect(approved).toBe(first === 'approval')
                    expect(await store.getRun(pending.id)).toMatchObject({
                        status: approved ? status : 'rejected',
                        version: 2
                    })
                    expect(await jobsOf(pending.id)).toHaveLength(approved && completing ? 1 : 0)
                    expect(
                        await rows(sql`SELECT decision FROM approval WHERE subject_id = ${pending.id}`)
                    ).toEqual([{ decision: approved ? 'approved' : 'rejected' }])
                    expect(await store.listRunEvents(pending.id)).toHaveLength(2)
                }
            )

            short('refuses a second vote by the same person, with old or fresh evidence', async () => {
                expect(await commit()).toBe(true)
                const voteId = ids.next()
                for (const again of [{ voteId }, { voteId, runVersion: 2 }]) {
                    expect(await commit(again)).toBe(false)
                    expect(await reject(again)).toBe(false)
                }
                // A history that names the voter is not evidence at all, and is refused as it stands.
                expect(await send({ voteId, runVersion: 2, approvedBy: [userId], approvals: 2 })).toBe(false)
                expect(await store.getRun(pending.id)).toMatchObject({ version: 2 })
                expect(await store.listRunStandardApprovers(scope, pending.id)).toEqual([userId])
                expect(await store.listRunEvents(pending.id)).toHaveLength(2)
            })

            short('refuses an approval after the same person rejected', async () => {
                expect(await reject()).toBe(true)
                expect(await commit({ voteId: ids.next(), runVersion: 2 })).toBe(false)
                // Also while the run waits: the recorded veto alone refuses it.
                await execute(
                    sql`UPDATE run SET status = 'awaiting_approval', finished_at = NULL WHERE id = ${pending.id}`
                )
                expect(await commit({ voteId: ids.next(), runVersion: 2 })).toBe(false)
                expect(await store.getRunApprovalDecision(scope, pending.id, userId)).toBe('rejected')
                expect(await store.listRunEvents(pending.id)).toHaveLength(2)
            })

            short(
                'throws for a count that completes the quorum and refuses any other impossible one',
                async () => {
                    for (const approvals of [3, 4]) {
                        await expect(send({ approvals })).rejects.toThrow('would complete the quorum')
                    }
                    for (const approvals of [0, -1, 1.5, Number.NaN, 2]) {
                        expect(await send({ approvals })).toBe(false)
                    }
                    await expectUnwritten()
                    expect(await commit()).toBe(true)
                }
            )

            final('queues after the first of two required approvals', async () => {
                await execute(sql`UPDATE run SET approvals_required = 2 WHERE id = ${pending.id}`)
                input = { ...input, approvalsRequired: 2 }
                const bob = await secondApprover()
                expect(await commit({}, scope, undefined, 'approval')).toBe(true)
                expect(await complete(reread(bob, input))).toBe('recorded')
                expect(await store.getRun(pending.id)).toMatchObject({ status: 'queued', version: 3 })
                expect(await store.listRunStandardApprovers(scope, pending.id)).toHaveLength(2)
                expect((await store.listRunEvents(pending.id))[2]).toMatchObject({
                    type: 'status_changed',
                    payload: { approvals: 2, required: 2 },
                    actor: `user:${bob.session.userId}`
                })
                expect(await jobsOf(pending.id)).toHaveLength(1)
            })

            it.runIf(completing).each(['completion', 'approval'])(
                'lets exactly one of a completion and a short approval win, the %s writing first',
                async (first) => {
                    await execute(sql`UPDATE run SET approvals_required = 2 WHERE id = ${pending.id}`)
                    input = { ...input, approvalsRequired: 2 }
                    expect(await commit({}, scope, undefined, 'approval')).toBe(true)
                    const bob = reread(await secondApprover(), input)
                    // Carol's evaluation no longer counted the first approval, so hers stays short.
                    const carol = { ...reread(await secondApprover(), input), approvals: 1 }
                    const answers = await race(
                        () => commit(bob),
                        () => commit(carol, scope, undefined, 'approval'),
                        first === 'approval'
                    )
                    expect(answers.filter((answer) => answer === true)).toHaveLength(1)
                    expect([false, 'run.busy']).toContain(answers.find((answer) => answer !== true))
                    const queued = answers[0] === true
                    if (dialect === 'sqlite') expect(queued).toBe(first === 'completion')
                    expect(await store.getRun(pending.id)).toMatchObject({
                        status: queued ? 'queued' : 'awaiting_approval',
                        version: 3
                    })
                    expect(await store.listRunStandardApprovers(scope, pending.id)).toHaveLength(2)
                    expect(await jobsOf(pending.id)).toHaveLength(queued ? 1 : 0)
                }
            )

            /** The database's clock now, with a window from and until these offsets of it. */
            const windowAround = async (from: number, until: number) => {
                const now = (await databaseTime()).getTime()
                return { from: now + from, until: now + until }
            }

            final('writes nothing while the database clock is outside the time window', async () => {
                for (const [from, until] of [
                    [60_000, 120_000],
                    [-60_000, 0],
                    [-60_000, -1]
                ] as const) {
                    expect(await complete({ timeWindow: await windowAround(from, until) })).toBe('stale')
                }
                await expectUnwritten()
                expect(await complete({ timeWindow: await windowAround(0, 60_000) })).toBe('recorded')
            })

            // The other runs of the target, in number order, all before or all after the waiting one.
            it.runIf(completing).each([
                ['always', ['succeeded'], 'before', 'recorded'],
                ['always', ['queued'], 'after', 'recorded'],
                ['never_after_success', ['succeeded'], 'before', 'rerun'],
                ['never_after_success', ['succeeded'], 'after', 'rerun'],
                ['never_after_success', ['queued'], 'after', 'recorded'],
                ['never_after_success', ['failed'], 'before', 'recorded'],
                ['never_after_success', ['succeeded', 'failed'], 'before', 'rerun'],
                ['after_failure', ['succeeded'], 'before', 'rerun'],
                ['after_failure', ['running'], 'before', 'rerun'],
                ['after_failure', ['failed'], 'before', 'recorded'],
                ['after_failure', ['succeeded', 'failed'], 'before', 'recorded'],
                ['after_failure', ['succeeded'], 'after', 'rerun'],
                ['after_failure', ['queued'], 'after', 'rerun'],
                ['after_failure', ['failed'], 'after', 'recorded']
            ] as const)('under %s, with %s admitted %s it, answers %s', async (rerun, others, at, answer) => {
                for (const other of others) await otherRun(other, at)
                expect(await complete({ rerun })).toBe(answer)
                if (answer === 'rerun') await expectUnwritten()
                else expect(await jobsOf(pending.id)).toHaveLength(1)
            })

            it.runIf(completing).each(HISTORIES)(
                'under after_failure, after %j, queues the waiting run: %s',
                async (endings, allowed) => {
                    for (const ending of endings) await endedRun(ending)
                    await moveLast()
                    expect(await complete({ rerun: 'after_failure' })).toBe(allowed ? 'recorded' : 'rerun')
                    if (!allowed) await expectUnwritten()
                }
            )

            it.runIf(completing).each(['after_failure', 'never_after_success'] as const)(
                'under %s, refuses once the run it was admitted after succeeds late',
                async (rerun) => {
                    const { lateSuccess } = await askAfterTimedOutRun()
                    expect(await store.transition(lateSuccess)).toBe(true)
                    expect(await complete({ rerun })).toBe('rerun')
                    await expectUnwritten()
                    expect(await complete({ rerun: 'always' })).toBe('recorded')
                }
            )

            final('refuses that late success even when a later run has failed since', async () => {
                const { lateSuccess } = await askAfterTimedOutRun()
                await otherRun('failed')
                expect(await store.transition(lateSuccess)).toBe(true)
                expect(await complete()).toBe('rerun')
                await expectUnwritten()
            })

            it.runIf(completing).each(['environment_id', 'release_revision', 'action_id', 'release_id'])(
                'does not count a success with another %s',
                async (column) => {
                    const other = await otherRun('succeeded')
                    const value = column === 'release_revision' ? 2 : ids.next()
                    await execute(
                        sql`UPDATE run SET ${sql.identifier(column)} = ${value} WHERE id = ${other.id}`
                    )
                    expect(await complete({ rerun: 'never_after_success' })).toBe('recorded')
                }
            )

            final('reports changed evidence before the rerun rule', async () => {
                await otherRun('succeeded')
                expect(await complete({ runVersion: 2 })).toBe('stale')
                expect(await complete({ releaseRowVersion: 2 })).toBe('stale')
                expect(await complete({ timeWindow: await windowAround(-60_000, 0) })).toBe('stale')
                await execute(sql`UPDATE auth_member SET role = 'member' WHERE id = ${memberId}`)
                expect(await complete()).toBe('stale')
                await execute(sql`UPDATE auth_member SET role = 'owner' WHERE id = ${memberId}`)
                await expectUnwritten()
                expect(await complete()).toBe('rerun')
            })

            final('rolls back every write when a dispatch job for the run is already open', async () => {
                const open = { ...jobFor(pending), dedupeKey: `run:${pending.id}:dispatch` }
                expect(await store.enqueue(open)).toBe(true)
                const named = { postgres: ' (SQLSTATE 23505)', sqlite: ' (SQLITE_CONSTRAINT_UNIQUE)', d1: '' }
                await expect(complete()).rejects.toThrow(
                    `Could not commit the run approval${named[dialect as keyof typeof named]}.`
                )
                await expectUnwritten([open.id])
                await execute(sql`DELETE FROM job WHERE id = ${open.id}`)
                expect(await complete()).toBe('recorded')
            })

            // The window is open at the run's UPDATE and closed once the last insert has run.
            it.runIf(completing && dialect === 'postgres')(
                'rolls back when the time window closes while the inserts run',
                async () => {
                    await execute(sql`CREATE SEQUENCE reached_dispatch_job`)
                    try {
                        await execute(sql`CREATE FUNCTION outlast_window() RETURNS trigger
                            LANGUAGE plpgsql AS $$ BEGIN
                                PERFORM nextval('reached_dispatch_job');
                                PERFORM pg_sleep(GREATEST(0,
                                    TG_ARGV[0]::float8 / 1000 - extract(epoch FROM clock_timestamp())));
                                RETURN NEW;
                            END; $$`)
                        // A stalled runner can reach the job insert too late, or find a row busy.
                        for (let attempt = 1; ; attempt++) {
                            await execute(sql`ALTER SEQUENCE reached_dispatch_job RESTART`)
                            const timeWindow = await windowAround(-60_000, 1000)
                            const until = sql.raw(`'${timeWindow.until + 10}'`)
                            await execute(sql`CREATE OR REPLACE TRIGGER outlast_window BEFORE INSERT ON job
                                FOR EACH ROW EXECUTE FUNCTION outlast_window(${until})`)
                            const outcome = await complete({ timeWindow }).catch(code)
                            // A sequence keeps its value through the rollback.
                            const [sequence] = await rows(sql`SELECT is_called FROM reached_dispatch_job`)
                            const reached = sequence?.is_called
                            if ((outcome === 'run.busy' || !reached) && attempt < 5) continue
                            expect([reached, outcome]).toEqual([true, 'stale'])
                            break
                        }
                        await expectUnwritten()
                    } finally {
                        await execute(sql`DROP TRIGGER IF EXISTS outlast_window ON job`)
                        await execute(sql`DROP FUNCTION IF EXISTS outlast_window()`)
                        await execute(sql`DROP SEQUENCE reached_dispatch_job`)
                    }
                }
            )
        })

        async function expectUnwritten(jobs: string[] = []) {
            expect(await store.getRun(pending.id)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            expect(await store.getRunApprovalDecision(scope, pending.id, userId)).toBeUndefined()
            expect(await store.listRunEvents(pending.id)).toHaveLength(1)
            expect((await jobsOf(pending.id)).map((job) => job.id)).toEqual(jobs)
        }

        // In WAL another writer stops the first write. Under a rollback journal a reader stops COMMIT.
        it.runIf(dialect === 'sqlite').each([
            ['a write', 'wal', 'BEGIN IMMEDIATE'],
            ['COMMIT', 'delete', 'BEGIN; SELECT count(*) FROM run']
        ])('reports another connection blocking %s as busy, writing nothing', async (_at, journal, lock) => {
            const client = (store.authDatabase.db as unknown as { $client: Database.Database }).$client
            const holder = new Database(client.name)
            try {
                client.pragma(`journal_mode = ${journal}`)
                // Answer at once instead of after better-sqlite3's synchronous five seconds.
                client.pragma('busy_timeout = 0')
                holder.exec(lock)
                await expect(commit()).rejects.toMatchObject({ code: 'run.busy' })
                expect(client.inTransaction).toBe(false)
                holder.exec('ROLLBACK')
                await expectUnwritten()
            } finally {
                holder.close()
                // The other tests share this store.
                client.pragma('busy_timeout = 5000')
                client.pragma('journal_mode = wal')
            }
            expect(await commit()).toBe(true)
        })

        describe.runIf(dialect === 'postgres')('contention', () => {
            const locks = lockWaits(() => pg().$client)

            /** Waits until `write` ends, or `waiter` is seen waiting for `holder`: true for the latter. */
            async function seenWaiting(write: Promise<unknown>, waiter: number, holder: number) {
                let ended = false
                const end = () => {
                    ended = true
                }
                void write.then(end, end)
                while (!ended) {
                    const [seen] = await rows<{ waits: boolean }>(
                        sql`SELECT ${holder}::integer = ANY(pg_blocking_pids(${waiter}::integer)) AS waits`
                    )
                    if (seen?.waits) return true
                    await new Promise((resolve) => setTimeout(resolve, 5))
                }
                return false
            }

            // The vote waits at most 250 ms for the lock: a stalled runner's attempt is repeated.
            it.runIf(completing)('writes nothing when the window closes during its lock wait', async () => {
                const holder = await locks.connect()
                const writer = await locks.connect()
                for (let attempt = 1; ; attempt++) {
                    await locks.holdRunLock(holder, projectId)
                    const until = (await databaseTime()).getTime() + 100
                    const timeWindow = { from: until - 60_000, until }
                    const voting = locks.start(
                        complete({ timeWindow }, createPgRunDecisionStore(writer.db)).catch(code)
                    )
                    const waited = await seenWaiting(voting, writer.pid, holder.pid)
                    const open = (await databaseTime()).getTime() < until
                    while ((await databaseTime()).getTime() < until) {
                        await new Promise((resolve) => setTimeout(resolve, 5))
                    }
                    await holder.client.query('ROLLBACK')
                    const outcome = await voting
                    if ((outcome === 'run.busy' || !open) && attempt < 5) continue
                    expect([waited, open, outcome]).toEqual([true, true, 'stale'])
                    break
                }
                await expectUnwritten()
            })

            it.runIf(completing)('waits for a late success under way, then refuses the rerun', async () => {
                const { earlier, lateSuccess } = await askAfterTimedOutRun()
                const holder = await locks.connect()
                const finisher = await locks.connect()
                const voter = await locks.connect()
                for (let attempt = 1; ; attempt++) {
                    // The success takes the project lock, then waits for its run's row.
                    await holder.client.query('BEGIN')
                    await holder.client.query('SELECT id FROM run WHERE id = $1 FOR UPDATE', [earlier.id])
                    const finishing = locks.start(createPgStore(finisher.db).transition(lateSuccess))
                    expect(await seenWaiting(finishing, finisher.pid, holder.pid)).toBe(true)
                    const voting = locks.start(complete({}, createPgRunDecisionStore(voter.db)).catch(code))
                    const waited = await seenWaiting(voting, voter.pid, finisher.pid)
                    await holder.client.query('ROLLBACK')
                    expect(await finishing).toBe(true)
                    const outcome = await voting
                    if (outcome === 'run.busy' && attempt < 5) {
                        await execute(sql`UPDATE run SET status = 'timed_out' WHERE id = ${earlier.id}`)
                        continue
                    }
                    expect([waited, outcome]).toEqual([true, 'rerun'])
                    break
                }
                await expectUnwritten()
            })

            it('gives up on a held project lock with nothing written', async () => {
                const holder = await locks.connect()
                await locks.holdRunLock(holder, projectId)
                await expect(commit()).rejects.toMatchObject({ code: 'run.busy' })
                await expectUnwritten()
                await holder.client.query('ROLLBACK')
                expect(await commit()).toBe(true)
            })

            it('commits when the project lock is released during its wait', async () => {
                const holder = await locks.connect()
                const writer = await locks.connect()
                const deciding = createPgRunDecisionStore(writer.db)
                // A stalled runner can release after the writer's lock_timeout: that attempt is repeated.
                for (let attempt = 1; ; attempt++) {
                    await locks.holdRunLock(holder, projectId)
                    let settled = false
                    const committing = locks.start(
                        commit({}, scope, deciding)
                            .catch((error: { code?: string }) => error.code)
                            .finally(() => {
                                settled = true
                            })
                    )
                    // waitsFor cannot repeat an attempt: it fails for good once a write has ended.
                    let waited = false
                    while (!waited && !settled) {
                        const { rows } = await holder.client.query<{ waits: boolean }>(
                            'SELECT $2::integer = ANY(pg_blocking_pids($1::integer)) AS waits',
                            [writer.pid, holder.pid]
                        )
                        waited = rows[0]?.waits === true
                        if (!waited) await new Promise((resolve) => setTimeout(resolve, 5))
                    }
                    await holder.client.query('ROLLBACK')
                    const outcome = await committing
                    if (outcome === 'run.busy' && attempt < 5) continue
                    expect(outcome).toBe(true)
                    expect(waited).toBe(true)
                    break
                }
                expect(await store.getRun(pending.id)).toMatchObject(recorded)
            })

            // The organization row is first needed by the vote insert's foreign key, after the run UPDATE.
            it.each(['project', 'session', 'historical voter', 'organization'] as const)(
                'gives up on a locked %s row with nothing written, and the same input then commits',
                async (row) => {
                    const previous = ids.next()
                    const at = input.session.createdAt
                    await authDb()
                        .insert(table('auth_user'))
                        .values({
                            id: previous,
                            name: 'Bob',
                            email: `${previous}@acme.test`,
                            createdAt: at,
                            updatedAt: at
                        })
                    await execute(sql`INSERT INTO approval (id, org_id, subject_type, subject_id, decision, approver_id, source, created_at)
                        VALUES (${ids.next()}, ${orgId}, 'run', ${pending.id}, 'approved', ${previous}, 'web', ${at.toISOString()})`)
                    const evidence = {
                        approvedBy: [previous],
                        observed: [...input.observed, { userId: previous, membership: null }]
                    }
                    const [from, lockedId] = {
                        project: ['project', projectId],
                        session: ['auth_session', input.session.sessionId],
                        'historical voter': ['auth_user', previous],
                        organization: ['auth_organization', orgId]
                    }[row]
                    const holder = await locks.connect()
                    await holder.client.query('BEGIN')
                    await holder.client.query(`SELECT id FROM ${from} WHERE id = $1 FOR UPDATE`, [lockedId])
                    await expect(commit(evidence)).rejects.toMatchObject({ code: 'run.busy' })
                    await expectUnwritten()
                    await holder.client.query('ROLLBACK')
                    expect(await commit(evidence)).toBe(true)
                }
            )
        })
    })

    describe('session-guarded run admission', () => {
        let session: NonNullable<NonNullable<NewRun['admission']>['session']>
        /** The database's time when the session was made, in epoch milliseconds. */
        let dbNow: number
        const pg = () => store.authDatabase.db as PgDb
        const sqlite = () => store.authDatabase.db as SqliteDb
        const write = (statement: ReturnType<typeof sql>) =>
            dialect === 'postgres' ? pg().execute(statement) : sqlite().run(statement)
        const request = (patch: Partial<typeof session> = {}) => ({
            ...press({ session: { ...session, ...patch }, rerun: 'always' }),
            actorId: `user:${userId}`
        })
        const noWrites = async (input: NewRun) => {
            expect(await store.getRun(input.id)).toBeUndefined()
            expect(await store.listRunEvents(input.id)).toEqual([])
            expect(await jobsOf(input.id)).toEqual([])
        }
        const refuses = async (input: NewRun) => {
            expect(await store.createRun(input, [jobFor(input)])).toEqual({
                created: false,
                reason: 'session_changed'
            })
            await noWrites(input)
        }

        beforeEach(async () => {
            // This guard compares the real database clock, not the fixture's domain Clock.
            const [time] =
                dialect === 'postgres'
                    ? await pg().execute<{ instant: Date }>(
                          sql`SELECT clock_timestamp() AS instant`,
                          'objects'
                      )
                    : await sqlite().all<{ instant: string }>(
                          sql`SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS instant`
                      )
            if (!time) throw new Error('test database must provide its clock')
            const at = new Date(time.instant).getTime()
            dbNow = at
            const createdAt = new Date(at - 60_000)
            const expiresAt = new Date(at + 3_600_000)
            const sessionId = ids.next()
            await authDb().insert(table('auth_session')).values({
                id: sessionId,
                token: sessionId,
                userId,
                activeOrganizationId: orgId,
                createdAt,
                updatedAt: createdAt,
                expiresAt
            })
            session = { sessionId, userId, createdAt, validUntil: expiresAt.getTime() }
        })

        it('commits with live evidence without persisting it and refuses a replay after revocation', async () => {
            const input = request()
            expect(await store.createRun(input, [jobFor(input)])).toMatchObject({ created: true })
            const snapshot = await store.getRunAdmission(scope, input.id)
            expect(snapshot).toBeDefined()
            expect(snapshot).not.toHaveProperty('session')
            expect(await store.createRun({ ...input, id: ids.next() }, [jobFor(input)])).toMatchObject({
                created: false,
                reason: 'duplicate',
                existing: { id: input.id },
                requestHash: 'fingerprint'
            })
            await write(sql`DELETE FROM auth_session WHERE id = ${session.sessionId}`)
            expect(await store.createRun(input, [jobFor(input)])).toEqual({
                created: false,
                reason: 'session_changed'
            })
            expect(await store.listRunEvents(input.id)).toHaveLength(1)
            expect(await jobsOf(input.id)).toHaveLength(1)
            await refuses(request())
        })

        it('does not disclose a cross-scope run or a different actor on id collision', async () => {
            for (const alternate of [
                { orgId: ids.next() },
                { projectId: ids.next() },
                { actorId: `user:${ids.next()}` }
            ]) {
                const input = request()
                const { admission: _admission, ...legacy } = input
                expect(await store.createRun({ ...legacy, ...alternate })).toMatchObject({ created: true })
                expect(await store.createRun(input, [jobFor(input)])).toEqual({
                    created: false,
                    reason: 'key_conflict'
                })
                if (!('orgId' in alternate)) {
                    const retry = { ...input, id: ids.next() }
                    expect(await store.createRun(retry, [jobFor(retry)])).toEqual({
                        created: false,
                        reason: 'key_conflict'
                    })
                    await noWrites(retry)
                }
                expect(await store.listRunEvents(input.id)).toEqual([])
                expect(await jobsOf(input.id)).toEqual([])
            }
        })

        it('reports a stale revision before an out-of-scope key collision', async () => {
            const input = request()
            const { admission: _admission, ...legacy } = input
            expect(await store.createRun({ ...legacy, id: ids.next(), projectId: ids.next() })).toMatchObject(
                { created: true }
            )
            await write(sql`UPDATE project SET published_revision_id = ${ids.next()} WHERE id = ${projectId}`)
            expect(await store.createRun(input, [jobFor(input)])).toEqual({ created: false, reason: 'stale' })
            await noWrites(input)
        })

        it('keeps replay across publication but not after the project changes owner', async () => {
            const input = request()
            expect(await store.createRun(input)).toMatchObject({ created: true })
            // A different published pointer is stale for a new run, but not for a scoped replay.
            await write(sql`UPDATE project SET published_revision_id = ${ids.next()} WHERE id = ${projectId}`)
            expect(await store.createRun({ ...input, id: ids.next() })).toMatchObject({
                created: false,
                reason: 'duplicate',
                existing: { id: input.id }
            })
            await write(
                sql`UPDATE project SET archived_at = ${session.createdAt.toISOString()} WHERE id = ${projectId}`
            )
            expect(await store.createRun({ ...input, id: ids.next() })).toMatchObject({
                created: false,
                reason: 'duplicate',
                existing: { id: input.id }
            })
            await write(sql`UPDATE project SET org_id = ${ids.next()} WHERE id = ${projectId}`)
            expect(await store.createRun({ ...input, id: ids.next() })).toEqual({
                created: false,
                reason: 'stale'
            })
        })

        it('refuses admission when the session loses its working membership', async () => {
            await write(sql`DELETE FROM auth_member WHERE id = ${memberId}`)
            await refuses(request())
        })

        // PostgreSQL asks again once it has read the run.
        it.runIf(dialect !== 'postgres').each([
            ['the session ends', () => sql`DELETE FROM auth_session WHERE id = ${session.sessionId}`],
            ['a project role goes', () => sql`DELETE FROM role_binding WHERE project_id = ${projectId}`]
        ] as const)('names no run when %s between the refusal and its read', async (what, broken) => {
            const roles = ['deployer'] as const
            const bound = { projectId, userId, roles, ids: [ids.next()], expiresAt: null }
            await store.setProjectRoles(scope, { ...bound, by: 'admin', now: clock.now() })
            const pressed = (rerun: 'always' | 'after_failure') => ({
                ...press({
                    session,
                    rerun,
                    projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles }
                }),
                actorId: `user:${userId}`
            })
            const done = pressed('always')
            expect(await store.createRun(done)).toMatchObject({ created: true })
            expect(
                await store.transition({ id: done.id, from: ['queued'], to: 'succeeded', now: clock.now() })
            ).toBe(true)
            expect(await store.createRun(pressed('after_failure'))).toMatchObject({
                reason: 'rerun',
                blocker: { id: done.id }
            })

            const all = sqlite().all.bind(sqlite())
            const rendered = new SQLiteDialect()
            let revoked = false
            const spy = vi.spyOn(sqlite(), 'all').mockImplementation((async (query: SQL) => {
                // Of the statements a refusal reads with, only the one for the run to name quotes this alias.
                if (!revoked && rendered.sqlToQuery(query).sql.includes('AS "lockKey"')) {
                    revoked = true
                    await write(broken())
                }
                return all(query)
            }) as never)
            const input = pressed('after_failure')
            try {
                expect(await store.createRun(input, [jobFor(input)])).toEqual({
                    created: false,
                    reason: what === 'the session ends' ? 'session_changed' : 'access_changed'
                })
            } finally {
                spy.mockRestore()
            }
            expect(revoked).toBe(true)
            await noWrites(input)
        })

        it('compares binding expiry with the database clock in a guarded insert', async () => {
            const expiresAt = new Date(session.createdAt.getTime() + 1)
            await store.setProjectRoles(scope, {
                projectId,
                userId,
                roles: ['deployer'],
                ids: [ids.next()],
                expiresAt,
                by: 'admin',
                now: session.createdAt
            })
            const input = {
                ...press({
                    session,
                    projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles: ['deployer'] },
                    clock: { now: () => session.createdAt }
                }),
                actorId: `user:${userId}`
            }
            expect(await store.createRun(input, [jobFor(input)])).toEqual({
                created: false,
                reason: 'access_changed'
            })
            await noWrites(input)
        })

        it('preserves the request fingerprint even for an empty stored key', async () => {
            const input = { ...request(), idempotencyKey: '' }
            expect(await store.createRun(input)).toMatchObject({ created: true })
            expect(await store.createRun({ ...input, id: ids.next() })).toMatchObject({
                created: false,
                reason: 'duplicate',
                existing: { id: input.id },
                requestHash: 'fingerprint'
            })
        })

        it('requires both a live session and an open admission window', async () => {
            const input = {
                ...press({ session, timeWindow: { from: 0, until: 1 } }),
                actorId: `user:${userId}`
            }
            expect(await store.createRun(input, [jobFor(input)])).toEqual({
                created: false,
                reason: 'outside_window'
            })
            await noWrites(input)
        })

        it('says an account id is one it cannot use, not that the session changed', async () => {
            for (const unusable of ['imported-account', `ABCD${ids.next().slice(4)}`]) {
                const input = request({ userId: unusable })
                await expect(store.createRun(input, [jobFor(input)])).rejects.toThrow(RunIdUnusableError)
                await noWrites(input)
            }
            // A session id that is no UUID is still only a session that does not match.
            await refuses(request({ sessionId: 'not-a-session' }))
        })

        it('refuses mismatched identity, an expired observed bound and a shortened session', async () => {
            await refuses(request({ sessionId: ids.next() }))
            await refuses(request({ userId: ids.next() }))
            await refuses({ ...request(), actorId: `user:${ids.next()}` })
            await refuses({ ...request(), source: 'api' })
            await refuses(request({ createdAt: new Date(session.createdAt.getTime() + 1) }))
            await refuses(request({ validUntil: session.createdAt.getTime() + 1 }))
            await refuses(request({ validUntil: Infinity }))
            await write(
                sql`UPDATE auth_session SET expires_at = ${session.createdAt.toISOString()} WHERE id = ${session.sessionId}`
            )
            await refuses(request())
        })

        it('rejects a switched working organization but supports sole membership fallback', async () => {
            const other = ids.next()
            const at = session.createdAt
            await authDb()
                .insert(table('auth_organization'))
                .values({ id: other, name: 'Other', slug: other, createdAt: at })
            await write(
                sql`UPDATE auth_session SET active_organization_id = ${other} WHERE id = ${session.sessionId}`
            )
            expect(await store.createRun(request())).toMatchObject({ created: true })
            await authDb()
                .insert(table('auth_member'))
                .values({ id: ids.next(), organizationId: other, userId, role: 'member', createdAt: at })
            await refuses(request())
        })

        it('reports an opaque lock conflict for a holder outside the current scope', async () => {
            const input = { ...request(), lockKey: `run:${releaseId}` }
            const { admission: _admission, ...legacy } = input
            const holder = { ...legacy, id: ids.next(), idempotencyKey: ids.next(), orgId: ids.next() }
            expect(await store.createRun(holder)).toMatchObject({ created: true })
            expect(await store.createRun(input, [jobFor(input)])).toEqual({
                created: false,
                reason: 'lock_conflict'
            })
            await noWrites(input)
        })

        it.each(['locked', 'lock_conflict', 'rerun'])('reports a closed window before %s', async (reason) => {
            const lockKey = reason === 'rerun' ? null : `run:${releaseId}`
            const { admission, ...legacy } = press()
            // Only a holder outside the caller's scope is an opaque conflict.
            const holder =
                reason === 'lock_conflict' ? { ...legacy, orgId: ids.next() } : { ...legacy, admission }
            expect(await store.createRun({ ...holder, lockKey })).toMatchObject({ created: true })
            const rerun = reason === 'rerun' ? 'after_failure' : 'always'
            for (const [timeWindow, answered] of [
                [{ from: 0, until: 1 }, 'outside_window'],
                [openWindow(), reason]
            ] as const) {
                const input = { ...press({ session, rerun, timeWindow }), actorId: `user:${userId}`, lockKey }
                expect(await store.createRun(input, [jobFor(input)])).toMatchObject({ reason: answered })
                await noWrites(input)
            }
        })

        it('reports a duplicate, a key conflict and stale evidence before a closed window', async () => {
            const late = {
                ...press({ session, timeWindow: { from: 0, until: 1 } }),
                actorId: `user:${userId}`
            }
            const { admission, ...legacy } = late
            expect(await store.createRun({ ...legacy, orgId: ids.next() })).toMatchObject({ created: true })
            expect(await store.createRun(late)).toEqual({ created: false, reason: 'key_conflict' })
            const next = { ...late, id: ids.next(), idempotencyKey: ids.next() }
            const stale = { ...next, admission: { ...admission, releaseRowVersion: 2 } } as NewRun
            expect(await store.createRun(stale)).toEqual({ created: false, reason: 'stale' })
            const open = { ...next, admission: { ...admission, timeWindow: openWindow() } } as NewRun
            expect(await store.createRun(open)).toMatchObject({ created: true })
            expect(await store.createRun(next)).toMatchObject({ reason: 'duplicate' })
        })

        /** A run holding the release, whose approval deadline is `offset` ms from the database's time. */
        async function holder(offset: number) {
            const expiresAt = new Date(dbNow + offset)
            const held: NewRun = {
                ...press({ approvalsRequired: 1, expiresAt, queuedAt: null, dispatchAt: null }),
                status: 'awaiting_approval',
                lockKey: `run:${releaseId}`
            }
            expect(await store.createRun(held)).toMatchObject({ created: true })
            return held
        }
        const untouched = async (held: NewRun) => {
            expect(await store.getRun(held.id)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            expect(await store.listRunEvents(held.id)).toHaveLength(1)
        }

        it.each([
            ['lock', false],
            ['rerun policy', false],
            ['lock', true]
        ] as const)('expires an overdue holder of the %s (window: %s)', async (held, windowed) => {
            const overdue = await holder(-60_000)
            const input = {
                ...press({
                    session,
                    rerun: held === 'lock' ? 'always' : 'after_failure',
                    timeWindow: windowed ? openWindow() : undefined,
                    // Behind the deadline: the caller's clock does not decide it.
                    clock: { now: () => new Date(dbNow - 3_600_000) }
                }),
                actorId: `user:${userId}`,
                ...(held === 'lock' && { lockKey: overdue.lockKey })
            }
            const made = await store.createRun(input, [jobFor(input)])
            expect(made).toMatchObject({ created: true, expired: [overdue.id] })
            expect(await store.getRun(overdue.id)).toMatchObject({ status: 'expired', version: 2 })
            expect((await store.listRunEvents(overdue.id)).slice(1)).toMatchObject([
                {
                    type: 'status_changed',
                    fromStatus: 'awaiting_approval',
                    toStatus: 'expired',
                    actor: 'system',
                    payload: { reason: 'approval_expired' }
                }
            ])
            expect(await jobsOf(overdue.id)).toEqual([])
        })

        it('keeps a holder that is not due by the database clock, whatever the caller’s says', async () => {
            const held = await holder(3_600_000)
            const input = {
                ...press({ session, rerun: 'always' }),
                now: new Date(dbNow + 7_200_000),
                actorId: `user:${userId}`,
                lockKey: held.lockKey
            }
            expect(await store.createRun(input)).toMatchObject({ reason: 'locked', holder: { id: held.id } })
            await untouched(held)
        })

        type Change = () => Promise<Partial<NonNullable<NewRun['admission']>>>
        const changes: [string, string, Change][] = [
            [
                'a revoked session',
                'session_changed',
                async () => {
                    await write(sql`DELETE FROM auth_session WHERE id = ${session.sessionId}`)
                    return {}
                }
            ],
            [
                'a bound already past',
                'session_changed',
                async () => ({ session: { ...session, validUntil: dbNow - 1 } })
            ],
            [
                'a changed organization role',
                'access_changed',
                async () => ({
                    projectAccess: { userId, orgRole: 'member', verifiedEmail: null, roles: [] }
                })
            ],
            [
                'a project role it no longer has',
                'access_changed',
                async () => ({
                    projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles: ['deployer'] }
                })
            ],
            [
                'a project role that ran out by the database clock',
                'access_changed',
                async () => {
                    const roles = ['deployer'] as const
                    const expiresAt = new Date(dbNow - 1)
                    const ran = { projectId, userId, roles, expiresAt, ids: [ids.next()] }
                    await store.setProjectRoles(scope, { ...ran, by: 'admin', now: clock.now() })
                    return { projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles } }
                }
            ],
            ['a changed release', 'stale', async () => ({ releaseRowVersion: 2 })],
            ['a new published revision', 'stale', async () => ({ configRevisionId: ids.next() })],
            ['a closed window', 'outside_window', async () => ({ timeWindow: { from: 0, until: 1 } })]
        ]

        it.each(changes)('expires nothing and writes nothing with %s', async (_what, reason, change) => {
            const held = await holder(-60_000)
            const base = request()
            const admission = { ...base.admission, ...(await change()) } as NonNullable<NewRun['admission']>
            const input = { ...base, admission, lockKey: held.lockKey }
            expect(await store.createRun(input, [jobFor(input)])).toEqual({ created: false, reason })
            await untouched(held)
            await noWrites(input)
            // It was due all along.
            expect(await store.expireRunApproval(scope, held.id, null)).toBe(true)
        })

        it.runIf(dialect === 'postgres').each([
            [
                'the session ends as the approval expires',
                'run_event',
                'UPDATE auth_session SET expires_at = created_at',
                'session_changed'
            ],
            [
                'the session ends once the run is in',
                'run',
                'UPDATE auth_session SET expires_at = created_at',
                'session_changed'
            ],
            ['a project role goes once the run is in', 'run', 'DELETE FROM role_binding', 'access_changed'],
            [
                'the window closes as the approval expires',
                'run_event',
                'PERFORM pg_sleep(1)',
                'outside_window'
            ]
        ])('rolls the expiry back when %s', async (_when, table, breaks, reason) => {
            // Before the role: the holder is written as someone without one.
            const held = await holder(-60_000)
            const roles = ['deployer'] as const
            await store.setProjectRoles(scope, {
                projectId,
                userId,
                roles,
                ids: [ids.next()],
                expiresAt: null,
                by: 'admin',
                now: clock.now()
            })
            const until = (await databaseNow()) + 500
            const input = {
                ...press({
                    session,
                    rerun: 'always',
                    projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles },
                    timeWindow: reason === 'outside_window' ? { from: 0, until } : undefined
                }),
                actorId: `user:${userId}`,
                lockKey: held.lockKey
            }
            const when = table === 'run_event' ? "WHEN (NEW.to_status = 'expired')" : ''
            await write(
                sql.raw(`CREATE FUNCTION break_admission() RETURNS trigger LANGUAGE plpgsql
                    AS $$ BEGIN ${breaks}; RETURN NEW; END; $$`)
            )
            try {
                await write(
                    sql.raw(`CREATE TRIGGER break_admission AFTER INSERT ON ${table}
                        FOR EACH ROW ${when} EXECUTE FUNCTION break_admission()`)
                )
                const started = Date.now()
                expect(await store.createRun(input, [jobFor(input)])).toEqual({ created: false, reason })
                // A window that closed before the expiry answers the same, with the sleep never reached.
                expect(Date.now() - started).toBeGreaterThanOrEqual(reason === 'outside_window' ? 1000 : 0)
            } finally {
                await write(sql.raw(`DROP TRIGGER IF EXISTS break_admission ON ${table}`))
                await write(sql`DROP FUNCTION break_admission()`)
            }
            await untouched(held)
            await noWrites(input)
            expect(await store.expireRunApproval(scope, held.id, null)).toBe(true)
        })

        it.runIf(dialect === 'postgres')(
            'answers access_busy rather than wait past its limit for another writer',
            async () => {
                const held = await holder(-60_000)
                const input = { ...request(), lockKey: held.lockKey }
                const other = await pg().$client.connect()
                try {
                    // The row of the overdue approval, then the project's run lock.
                    for (const [lock, value] of [
                        ['SELECT id FROM run WHERE id = $1 FOR UPDATE', held.id],
                        ['SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', `run:${projectId}`]
                    ] as const) {
                        await other.query('BEGIN')
                        await other.query(lock, [value])
                        expect(await store.createRun(input, [jobFor(input)])).toEqual({
                            created: false,
                            reason: 'access_busy'
                        })
                        await other.query('ROLLBACK')
                        await untouched(held)
                        await noWrites(input)
                    }
                    expect(await store.createRun(input, [jobFor(input)])).toMatchObject({ created: true })
                    expect((await store.getRun(held.id))?.status).toBe('expired')
                } finally {
                    try {
                        await other.query('ROLLBACK')
                    } finally {
                        other.release()
                    }
                }
            }
        )

        it.runIf(dialect === 'postgres')(
            'does not wait on a locked session and retries only with live evidence',
            async () => {
                const input = request()
                const job = jobFor(input)
                const writer = await pg().$client.connect()
                let reader: PoolClient | undefined
                try {
                    reader = await pg().$client.connect()
                    await reader.query("SET statement_timeout = '2s'")
                    const guarded = createPgStore(drizzle({ client: reader }) as unknown as PgDb)
                    await writer.query('BEGIN')
                    await writer.query('SELECT id FROM auth_session WHERE id = $1 FOR UPDATE', [
                        session.sessionId
                    ])
                    expect(await guarded.createRun(input, [job])).toEqual({
                        created: false,
                        reason: 'access_busy'
                    })
                    await noWrites(input)
                    await writer.query('COMMIT')
                    expect(await guarded.createRun(input, [job])).toMatchObject({ created: true })
                    await writer.query('BEGIN')
                    await writer.query('SELECT id FROM auth_session WHERE id = $1 FOR UPDATE', [
                        session.sessionId
                    ])
                    expect(await guarded.createRun({ ...input, id: ids.next() })).toEqual({
                        created: false,
                        reason: 'access_busy'
                    })
                    await writer.query('COMMIT')
                } finally {
                    try {
                        await writer.query('ROLLBACK')
                    } finally {
                        reader?.release(true)
                        writer.release()
                    }
                }
            }
        )

        it.runIf(dialect === 'postgres')(
            'captures the authenticated actor and times out blocked side effects',
            async () => {
                const input = request()
                const actor = input.actorId
                const payload = { runId: input.id }
                const job = { ...jobFor(input), payload, runAt: new Date(input.now) }
                const at = new Date(job.runAt)
                const writer = await pg().$client.connect()
                try {
                    await writer.query('BEGIN')
                    await writer.query('LOCK TABLE job IN ACCESS EXCLUSIVE MODE')
                    const pending = store.createRun(input, [job])
                    input.actorId = `user:${ids.next()}`
                    expect(await pending).toEqual({ created: false, reason: 'access_busy' })
                    await writer.query('COMMIT')
                    await noWrites(input)
                    await writer.query('BEGIN')
                    await writer.query('SELECT id FROM project WHERE id = $1 FOR UPDATE', [projectId])
                    input.actorId = actor
                    const labels = ['original']
                    if (!input.admission) throw new Error('test request must carry admission evidence')
                    input.admission.inputs.labels = labels
                    const captured = store.createRun(input, [job])
                    input.actorId = `user:${ids.next()}`
                    input.source = 'api'
                    labels[0] = 'replacement'
                    payload.runId = ids.next()
                    job.runAt.setTime(at.getTime() + 10_000)
                    // The write remains bound to the identity captured before waiting for the project.
                    await writer.query('COMMIT')
                    expect(await captured).toMatchObject({ created: true, run: { actorId: actor } })
                    expect(await store.listRunEvents(input.id)).toMatchObject([{ actor }])
                    expect(await jobsOf(input.id)).toMatchObject([
                        { payload: { runId: input.id }, runAt: at }
                    ])
                    expect(await store.getRunAdmission(scope, input.id)).toMatchObject({
                        inputs: { labels: ['original'] }
                    })
                } finally {
                    try {
                        await writer.query('ROLLBACK')
                    } finally {
                        writer.release()
                    }
                }
            }
        )

        it.runIf(dialect === 'postgres')(
            'rolls back run, event and job when session validity changes during the write',
            async () => {
                const input = request()
                await write(sql`CREATE FUNCTION expire_admission_session() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN
                    UPDATE auth_session SET expires_at = created_at WHERE user_id = substring(NEW.actor_id from 6)::uuid;
                    RETURN NEW;
                END;
            $$`)
                try {
                    await write(sql`CREATE TRIGGER expire_admission_session AFTER INSERT ON run
                    FOR EACH ROW EXECUTE FUNCTION expire_admission_session()`)
                    await refuses(input)
                } finally {
                    await write(sql`DROP TRIGGER IF EXISTS expire_admission_session ON run`)
                    await write(sql`DROP FUNCTION expire_admission_session()`)
                }
                expect(await store.createRun(input, [jobFor(input)])).toMatchObject({ created: true })
            }
        )
    })

    it('leaves a run that admission queued to the job queued with it', async () => {
        const run = press()
        await store.createRun(run, [{ ...jobFor(run), dedupeKey: runJobKey(run.id, 'dispatch') }])
        expect(await jobless()).not.toContain(run.id)

        const [job] = await jobsOf(run.id)
        const claimed = await store.claimJobs('worker', 1000, run.now, ['run.dispatch'])
        const held = claimed.find((each) => each.id === job?.id)
        if (!held) throw new Error('the job was not claimed')
        // Claimed it is still open, and once it is over the run has none.
        expect(await jobless()).not.toContain(run.id)
        const claim = { id: held.id, worker: 'worker', attempts: held.attempts }
        await store.failJob(claim, { code: 'internal', message: 'no', retryable: false }, null, run.now)
        expect(await jobless()).toContain(run.id)
    })

    it('keeps what a card shows of the release with the run, and reads it back', async () => {
        const releaseSnapshot = {
            v: 1 as const,
            commitSha: 'a'.repeat(40),
            ref: 'refs/heads/main',
            url: 'https://acme.test/build/1',
            fields: { image: 'web:1', size: 7 },
            authors: [{ name: 'Ann', login: null, commits: 2 }]
        }
        const kept = press({ releaseSnapshot, rerun: 'always' })
        const without = press({ rerun: 'always' })

        expect(await store.createRun(kept, [jobFor(kept)])).toMatchObject({ created: true })
        expect(await store.createRun(without, [jobFor(without)])).toMatchObject({ created: true })
        expect((await store.getRunAdmission(scope, kept.id))?.releaseSnapshot).toEqual(releaseSnapshot)
        expect(await store.getRunAdmission(scope, without.id)).not.toHaveProperty('releaseSnapshot')
    })

    it('records the first event and returns the original run on duplicate admission', async () => {
        const run = press()
        const repeated = { ...run, id: ids.next() }
        const results = await Promise.all([
            store.createRun(run, [jobFor(run)]),
            store.createRun(repeated, [jobFor(repeated)])
        ])
        const admitted = results.find((result) => result.created)
        if (!admitted?.created) throw new Error('no admitted run')
        expect(results).toContainEqual({
            created: false,
            reason: 'duplicate',
            existing: admitted.run,
            requestHash: 'fingerprint'
        })
        expect(await store.createRun({ ...run, id: admitted.run.id })).toEqual({
            created: false,
            reason: 'duplicate',
            existing: admitted.run,
            requestHash: 'fingerprint'
        })
        expect(await store.findRunRequest(scope, run.idempotencyKey as string)).toEqual({
            run: admitted.run,
            requestHash: 'fingerprint'
        })
        expect(
            await store.findRunRequest({ orgId: ids.next() }, run.idempotencyKey as string)
        ).toBeUndefined()
        expect(await store.listRunEvents(admitted.run.id)).toMatchObject([
            { type: 'status_changed', toStatus: 'queued', actor: 'user:alice' }
        ])
        expect(await jobsOf(admitted.run.id)).toHaveLength(1)
        expect(await store.getRunAdmission(scope, admitted.run.id)).toEqual({
            projectId,
            releaseId,
            actionId: run.actionId,
            environmentId: null,
            configRevisionId,
            releaseRevision: 1,
            inputs: { version: 'v1' },
            reason: 'Release window',
            approvalsRequired: 0,
            expiresAt: null,
            queuedAt: run.now,
            dispatchAt: run.now
        })
        expect(await store.getRunAdmission({ orgId: ids.next() }, admitted.run.id)).toBeUndefined()
    })

    // The database's clock is real time, which the fixed Clock of this harness cannot stand in for.
    const realNow = () => Date.now()

    it('admits only while the database clock is inside the time window of what was evaluated', async () => {
        const run = press()
        const now = realNow()
        const passed = { from: 0, until: now - 60_000 }
        const ahead = { from: now + 60_000, until: now + 120_000 }
        const around = { from: now - 60_000, until: now + 60_000 }
        for (const timeWindow of [passed, ahead]) {
            const refused = press({ timeWindow })
            expect(await store.createRun(refused, [jobFor(refused)])).toEqual({
                created: false,
                reason: 'outside_window'
            })
            expect(await store.getRun(refused.id)).toBeUndefined()
            expect(await jobsOf(refused.id)).toEqual([])
            expect(await store.listRunEvents(refused.id)).toEqual([])
        }
        // The window refuses, not the run: the same run is admitted inside one.
        expect(await store.createRun({ ...run, admission: press({ timeWindow: passed }).admission })).toEqual(
            { created: false, reason: 'outside_window' }
        )
        expect(
            (
                await store.createRun({ ...run, admission: press({ timeWindow: around }).admission }, [
                    jobFor(run)
                ])
            ).created
        ).toBe(true)
        // A replay is answered with its run once the window has closed.
        const replay = { ...run, admission: press({ timeWindow: passed }).admission }
        expect(await store.createRun(replay, [jobFor(run)])).toMatchObject({
            created: false,
            reason: 'duplicate',
            existing: { id: run.id }
        })
        expect(await jobsOf(run.id)).toHaveLength(1)
    })

    // A closed window kept the write from expiring an overdue approval, so it is reported before the lock and
    // the rerun rule: the caller judges again, and then hears of a holder that is still there.
    it.each([
        ['locked', 'always'],
        ['rerun', 'after_failure']
    ] as const)('reports a closed window before %s, on every database', async (reason, rerun) => {
        const lockKey = reason === 'locked' ? `run:${releaseId}` : null
        expect(await store.createRun({ ...press(), lockKey })).toMatchObject({ created: true })
        for (const [timeWindow, answered] of [
            [{ from: 0, until: 1 }, 'outside_window'],
            [openWindow(), reason]
        ] as const) {
            const blocked = { ...press({ timeWindow, rerun }), lockKey }
            expect(await store.createRun(blocked, [jobFor(blocked)])).toMatchObject({ reason: answered })
            expect(await jobsOf(blocked.id)).toEqual([])
        }
    })

    it('reports lost access and stale evidence before a closed window', async () => {
        const projectAccess = { userId, orgRole: 'member', verifiedEmail: null, roles: [] }
        for (const [admission, reason] of [
            [{ projectAccess }, 'access_changed'],
            [{ releaseRowVersion: 2 }, 'stale']
        ] as const) {
            const late = press({ ...admission, timeWindow: { from: 0, until: 1 } })
            expect(await store.createRun(late)).toEqual({ created: false, reason })
        }
    })

    it.each(['lock', 'rerun policy'])(
        'expires the overdue approval holding the %s for a windowed admission',
        async (held) => {
            const holder = await overdueRun()
            const next = {
                ...press({ timeWindow: openWindow(), rerun: held === 'lock' ? 'always' : 'after_failure' }),
                ...(held === 'lock' && { lockKey: holder.lockKey })
            }
            const made = await store.createRun(next, [jobFor(next)])
            expect(made).toMatchObject({ created: true, expired: [holder.id] })
            expect((await store.getRun(holder.id))?.status).toBe('expired')
            expect((await store.listRunEvents(holder.id)).at(-1)).toMatchObject({
                toStatus: 'expired',
                payload: { reason: 'approval_expired' }
            })
        }
    )

    it('says which overdue approval it expired although it refused the run', async () => {
        const waiting = await overdueRun()
        // Neither is judged by the rerun rule, which would end the waiting run for its target alone.
        const on = (lockKey: string) => ({ ...press({ rerun: 'always' }), lockKey, envKey: 'held' })
        const deploying = { ...on('another'), envExclusive: true }
        expect(await store.createRun(deploying)).not.toHaveProperty('expired')
        const next = on(waiting.lockKey as string)

        expect(await store.createRun(next)).toMatchObject({
            created: false,
            reason: 'locked',
            expired: [waiting.id]
        })
        expect((await store.getRun(waiting.id))?.status).toBe('expired')
        // Nothing left to expire: nothing is said.
        expect(await store.createRun(next)).not.toHaveProperty('expired')
    })

    it('judges the deadline of a windowed admission by the database clock, not the caller’s', async () => {
        const due = new Date(realNow() + 3_600_000)
        const holder: NewRun = {
            ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null }),
            lockKey: `run:${releaseId}`,
            status: 'awaiting_approval'
        }
        expect((await store.createRun(holder)).created).toBe(true)
        const later = { now: () => new Date(due.getTime() + 1) }
        const next = { ...press({ clock: later, timeWindow: openWindow() }), lockKey: holder.lockKey }
        expect(await store.createRun(next)).toMatchObject({ created: false, reason: 'locked' })
        expect((await store.getRun(holder.id))?.status).toBe('awaiting_approval')
    })

    it.each(['org_id', 'project_id'])(
        'leaves an overdue approval of another %s to the sweep',
        async (column) => {
            const holder = await overdueRun()
            const other = ids.next()
            const moved = sql`UPDATE run SET ${sql.identifier(column)} = ${other} WHERE id = ${holder.id}`
            await (dialect === 'postgres' ? authDb().execute(moved) : authDb().run(moved))
            const next = { ...press({ timeWindow: openWindow() }), lockKey: holder.lockKey }
            expect(await store.createRun(next)).toMatchObject({ created: false })
            expect((await store.getRun(holder.id))?.status).toBe('awaiting_approval')
            // It was overdue all along: the sweep, which is not scoped, takes it.
            expect(await store.expireDueApprovals(null, 1000)).not.toHaveLength(0)
            expect((await store.getRun(holder.id))?.status).toBe('expired')
        }
    )

    it('leaves overdue approvals untouched when the window of a guarded admission is closed', async () => {
        const due = new Date(clock.now().getTime() + 60_000)
        const holder: NewRun = {
            ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null }),
            lockKey: `run:${releaseId}`,
            status: 'awaiting_approval'
        }
        expect((await store.createRun(holder)).created).toBe(true)
        const next = {
            ...press({ clock: { now: () => due }, timeWindow: { from: 0, until: 1 } }),
            now: due,
            lockKey: holder.lockKey
        }
        // Not 'locked': the closed window is why the holder was not expired.
        expect(await store.createRun(next, [jobFor(next)])).toEqual({
            created: false,
            reason: 'outside_window'
        })
        expect((await store.getRun(holder.id))?.status).toBe('awaiting_approval')
        expect(await store.listRunEvents(holder.id)).toHaveLength(1)
        expect(await jobsOf(next.id)).toEqual([])
        expect(await store.expireRunApproval(scope, holder.id, due)).toBe(true)
    })

    it.runIf(dialect === 'postgres')(
        'rolls back guarded admission when a blocked job write outlasts the window',
        async () => {
            const holder = await overdueRun()
            const pool = (store.authDatabase.db as PgDb).$client
            const writer = await pool.connect()
            let pending: ReturnType<Store['createRun']> | undefined
            try {
                await writer.query('BEGIN')
                await writer.query('LOCK TABLE job IN ACCESS EXCLUSIVE MODE')
                const { rows } = await writer.query<{ pid: number; now: number }>(
                    'SELECT pg_backend_pid() AS pid, floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now'
                )
                const sample = rows[0]
                if (!sample) throw new Error('test writer has no clock sample')
                const until = sample.now + 2500
                const run = { ...press({ timeWindow: { from: sample.now, until } }), lockKey: holder.lockKey }
                pending = store.createRun(run, [jobFor(run)])
                await Promise.race([
                    vi.waitFor(
                        async () => {
                            const blocked = await pool.query(
                                'SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))',
                                [sample.pid]
                            )
                            expect(blocked.rowCount).toBeGreaterThan(0)
                        },
                        { timeout: 2000 }
                    ),
                    pending.then(() => {
                        throw new Error('admission returned before the job lock was released')
                    })
                ])
                await writer.query(
                    'SELECT pg_sleep(GREATEST(0, $1::float8 / 1000 - extract(epoch FROM clock_timestamp())))',
                    [until + 10]
                )
                await writer.query('ROLLBACK')
                expect(await pending).toEqual({ created: false, reason: 'outside_window' })
                expect(await store.getRun(run.id)).toBeUndefined()
                expect(await store.listRunEvents(run.id)).toEqual([])
                expect(await jobsOf(run.id)).toEqual([])
                // The expiry that let the run in is rolled back with it.
                expect(await store.getRun(holder.id)).toMatchObject({
                    status: 'awaiting_approval',
                    version: 1
                })
                expect(await store.listRunEvents(holder.id)).toHaveLength(1)
                // Later sweeps count what they expire: do not leave this one overdue.
                expect(await store.expireRunApproval(scope, holder.id, clock.now())).toBe(true)
            } finally {
                try {
                    await writer.query('ROLLBACK')
                    await pending?.catch(() => undefined)
                } finally {
                    writer.release()
                }
            }
        },
        10_000
    )

    describe.runIf(dialect === 'postgres')('an overdue holder that is decided during the write', () => {
        const locks = lockWaits(() => (store.authDatabase.db as PgDb).$client)

        it('is not expired by the windowed admission that waited for its row', async () => {
            const holder = await overdueRun()
            const decider = await locks.connect()
            const admitter = await locks.connect()
            await decider.client.query('BEGIN')
            await decider.client.query("UPDATE run SET status = 'queued' WHERE id = $1", [holder.id])
            const next = { ...press({ timeWindow: openWindow(), rerun: 'always' }), lockKey: holder.lockKey }
            const write = locks.start(createPgStore(admitter.db).createRun(next))
            await locks.waitsFor(admitter.pid, decider.pid)
            await decider.client.query('COMMIT')
            expect(await write).toMatchObject({
                reason: 'locked',
                holder: { id: holder.id, status: 'queued' }
            })
            expect(await store.getRun(holder.id)).toMatchObject({ status: 'queued' })
            expect(await store.listRunEvents(holder.id)).toHaveLength(1)
        })
    })

    it.runIf(dialect === 'postgres')(
        'rolls back a guarded transition at the exclusive deadline',
        async () => {
            const run = press()
            expect(await store.createRun(run)).toMatchObject({ created: true })
            const pool = (store.authDatabase.db as PgDb).$client
            const client = await pool.connect()
            try {
                // Substitute clock samples on this test connection only; execute the actual SQL otherwise.
                let samples = 0
                const statements: string[] = []
                const guardedClient = new Proxy(client, {
                    get(target, key) {
                        if (key !== 'query') return Reflect.get(target, key)
                        return new Proxy(target.query, {
                            apply(query, _receiver, args) {
                                const config = args[0]
                                if (config && typeof config.text === 'string') {
                                    statements.push(config.text)
                                    args[0] = {
                                        ...config,
                                        text: config.text.replaceAll(
                                            'pg_catalog.clock_timestamp()',
                                            () => `pg_catalog.to_timestamp(${++samples})`
                                        )
                                    }
                                }
                                return Reflect.apply(query, target, args)
                            }
                        })
                    }
                })
                const guarded = createPgStore(drizzle({ client: guardedClient }) as unknown as PgDb)
                expect(
                    await guarded.transition(
                        {
                            id: run.id,
                            from: ['queued'],
                            to: 'running',
                            now: run.now,
                            expectedVersion: 1,
                            timeWindow: { from: 1000, until: 2000 },
                            events: [{ type: 'status_changed', toStatus: 'running', actor: 'system' }]
                        },
                        [jobFor(run)]
                    )
                ).toBe(false)
                expect(samples).toBe(2)
                const finalSample = statements.findLastIndex((text) =>
                    text.includes('pg_catalog.clock_timestamp()')
                )
                for (const table of ['run_event', 'job']) {
                    const inserted = statements.findIndex((text) =>
                        new RegExp(`insert into "?${table}\\b`, 'i').test(text)
                    )
                    expect(inserted).toBeGreaterThanOrEqual(0)
                    expect(inserted).toBeLessThan(finalSample)
                }
                expect(await store.getRun(run.id)).toMatchObject({ status: 'queued', version: 1 })
                expect(await store.listRunEvents(run.id)).toMatchObject([{ toStatus: 'queued' }])
                expect(await jobsOf(run.id)).toEqual([])
            } finally {
                client.release(true)
            }
        }
    )

    it('refuses a time window its clock cannot be compared with', async () => {
        for (const timeWindow of [
            null as never,
            { from: 0, until: Number.NaN },
            { from: 0, until: 0.5 },
            { from: 0, until: Number.POSITIVE_INFINITY },
            { from: 10, until: 10 },
            { from: 20, until: 10 }
        ]) {
            const run = press({ timeWindow })
            await expect(store.createRun(run, [jobFor(run)])).rejects.toThrow(TIME_WINDOW_ERROR)
            expect(await store.getRun(run.id)).toBeUndefined()
            expect(await jobsOf(run.id)).toEqual([])
        }
    })

    it('preserves the selected environment in the snapshot and omits snapshots for legacy runs', async () => {
        const withEnvironment = { ...press(), environmentId: 'staging' }
        expect(await store.createRun(withEnvironment)).toMatchObject({ created: true })
        expect(await store.getRunAdmission(scope, withEnvironment.id)).toMatchObject({
            environmentId: 'staging'
        })

        const { admission: _admission, ...legacy } = press()
        expect(await store.createRun(legacy)).toMatchObject({ created: true })
        expect(await store.getRunAdmission(scope, legacy.id)).toBeUndefined()
    })

    it('does not read an admission snapshot after the project changes organization', async () => {
        const run = press()
        expect(await store.createRun(run)).toMatchObject({ created: true })
        expect(await store.getRunAdmission(scope, run.id)).toMatchObject({ projectId, configRevisionId })
        const newOrg = ids.next()
        const statement = sql`UPDATE project SET org_id = ${newOrg} WHERE id = ${projectId}`
        if (dialect === 'postgres') await authDb().execute(statement)
        else await authDb().run(statement)
        expect(await store.getRunAdmission(scope, run.id)).toBeUndefined()
        expect(await store.getRunAdmission({ orgId: newOrg }, run.id)).toBeUndefined()
    })

    it('does not read an admission snapshot after its project is removed', async () => {
        const run = press()
        expect(await store.createRun(run)).toMatchObject({ created: true })
        const statement = sql`DELETE FROM project WHERE id = ${projectId}`
        if (dialect === 'postgres') await authDb().execute(statement)
        else await authDb().run(statement)
        expect(await store.getRun(run.id)).toBeDefined()
        expect(await store.getRunAdmission(scope, run.id)).toBeUndefined()
    })

    it.runIf(dialect !== 'postgres')('requires exact stored ownership for admission snapshots', async () => {
        const owner = `a${ids.next().slice(1)}`
        const otherOwner = owner.toUpperCase()
        for (const id of [owner, otherOwner]) {
            await authDb()
                .insert(table('auth_organization'))
                .values({ id, name: 'Owner', slug: id, createdAt: clock.now() })
        }
        const run = press()
        expect(await store.createRun(run)).toMatchObject({ created: true })
        await authDb().run(sql`UPDATE run SET org_id = ${otherOwner} WHERE id = ${run.id}`)
        await authDb().run(sql`UPDATE project SET org_id = ${otherOwner} WHERE id = ${projectId}`)
        expect(await store.getRunAdmission({ orgId: otherOwner }, run.id)).toMatchObject({
            projectId,
            configRevisionId
        })
        expect(await store.getRunAdmission({ orgId: owner }, run.id)).toBeUndefined()
        await authDb().run(sql`UPDATE project SET org_id = ${owner} WHERE id = ${projectId}`)
        expect(await store.getRunAdmission({ orgId: otherOwner }, run.id)).toBeUndefined()
        expect(await store.getRunAdmission({ orgId: owner }, run.id)).toBeUndefined()
    })

    it('stores the actual callback deadline and reads valid legacy SQLite timestamps without coercion', async () => {
        const input = press()
        expect(await store.createRun(input)).toMatchObject({ created: true })
        class OverriddenDate extends Date {
            override toISOString() {
                return '2030-01-01T10:00:00.000-02:00'
            }
        }
        const expiresAt = new Date(input.now.getTime() + 3_600_000)
        expect(
            await store.transition({
                id: input.id,
                from: ['queued'],
                to: 'running',
                now: input.now,
                patch: {
                    callbackTokenHash: 'test-hash',
                    callbackTokenExpiresAt: new OverriddenDate(expiresAt)
                }
            })
        ).toBe(true)
        expect(await store.getRunDetail(input.id)).toMatchObject({ callbackTokenExpiresAt: expiresAt })

        if (dialect === 'postgres') return
        const db = store.authDatabase.db as SqliteDb
        for (const legacy of [
            '2030-01-01T10:00:00.000-02:00',
            '2030-01-01T10:00:00.000-0200',
            '2030-01-01T10:00:00-02:00',
            '2030-01-01T12:00Z',
            '2030-01-01 10:00:00.000-02:00',
            '2030-01-01  12:00:00  +00:00',
            '2030-01-01 12:00:00+00',
            '+002030-01-01T12:00:00Z',
            '2029-12-31T24:00:00-12:00',
            '2030-01-01T12:00:00Z',
            '2030-01-01T12:00:00.000000Z'
        ]) {
            await db.run(sql`UPDATE run SET callback_token_expires_at = ${legacy} WHERE id = ${input.id}`)
            expect(await store.getRunDetail(input.id)).toMatchObject({
                callbackTokenExpiresAt: new Date('2030-01-01T12:00:00.000Z')
            })
        }
        for (const [legacy, canonical] of [
            ['0049-01-01 12:00Z', '0049-01-01T12:00:00.000Z'],
            ['2000-02-29T00:00Z', '2000-02-29T00:00:00.000Z'],
            ['-271821-04-19T23:30:00.000-01:00', '-271821-04-20T00:30:00.000Z'],
            ['+275760-09-13T00:30:00.000+01:00', '+275760-09-12T23:30:00.000Z']
        ] as const) {
            await db.run(sql`UPDATE run SET callback_token_expires_at = ${legacy} WHERE id = ${input.id}`)
            expect(await store.getRunDetail(input.id)).toMatchObject({
                callbackTokenExpiresAt: new Date(canonical)
            })
        }
        for (const malformed of [
            '9999',
            '1900-02-29T00:00Z',
            '2030-04-31T12:00:00Z',
            '+275760-09-13T00:00:00.001Z',
            '+275760-09-13T00:00:00.0001Z',
            'Tue, 01 Jan 2030 12:00:00 GMT',
            '2030-01-01 24:00:00.0001Z',
            '2030-01-01T12:00:00 +00:00',
            '2030-01-01T12:00:00+00',
            '2030-02-31T12:00:00.000Z',
            '2030-02-31T10:00:00.000-02:00',
            '2030-01-01T10:00:00.000'
        ]) {
            await db.run(sql`UPDATE run SET callback_token_expires_at = ${malformed} WHERE id = ${input.id}`)
            expect(await store.getRunDetail(input.id)).toMatchObject({
                callbackTokenExpiresAt: null,
                status: 'running'
            })
        }
        await db.run(sql`UPDATE run SET callback_token_expires_at = X'32303330' WHERE id = ${input.id}`)
        expect(await store.getRunDetail(input.id)).toMatchObject({ callbackTokenExpiresAt: null })
    })

    it('refuses malformed stored input maps', async () => {
        const malformed: unknown[] = [null, [], { notes: { nested: true } }, { items: ['valid', 2] }]
        for (const inputs of malformed) {
            // Deliberately write invalid data to model rows imported outside the supported API.
            const run = press({
                inputs: inputs as NonNullable<NewRun['admission']>['inputs'],
                rerun: 'always'
            })
            expect(await store.createRun(run)).toMatchObject({ created: true })
            expect(await store.getRunAdmission(scope, run.id)).toBeUndefined()
        }
    })

    it.runIf(dialect === 'postgres')(
        'does not expose admission timestamps outside the JavaScript Date range',
        async () => {
            const run = press()
            expect(await store.createRun(run)).toMatchObject({ created: true })
            const original = await store.getRunAdmission(scope, run.id)
            expect(original).toMatchObject({ expiresAt: null, queuedAt: run.now, dispatchAt: run.now })
            for (const [invalid, repair] of [
                [sql`expires_at = 'infinity'::timestamptz`, sql`expires_at = NULL`],
                [sql`expires_at = '290000-01-01 00:00:00+00'::timestamptz`, sql`expires_at = NULL`],
                [sql`queued_at = '-infinity'::timestamptz`, sql`queued_at = ${run.now}::timestamptz`],
                [sql`dispatch_at = 'infinity'::timestamptz`, sql`dispatch_at = ${run.now}::timestamptz`]
            ] as const) {
                await authDb().execute(sql`UPDATE run SET ${invalid} WHERE id = ${run.id}::uuid`)
                expect(await store.getRunAdmission(scope, run.id)).toBeUndefined()
                await authDb().execute(sql`UPDATE run SET ${repair} WHERE id = ${run.id}::uuid`)
                expect(await store.getRunAdmission(scope, run.id)).toEqual(original)
            }
            expect(await store.getRun(run.id)).toMatchObject({ status: 'queued', version: 1 })
        }
    )

    it.runIf(dialect !== 'postgres')('does not expose invalid SQLite admission dates', async () => {
        const run = press()
        const admitted = await store.createRun(run, [jobFor(run)])
        expect(admitted).toMatchObject({ created: true })
        const original = await store.getRunAdmission(scope, run.id)
        expect(original).toMatchObject({ expiresAt: null, queuedAt: run.now, dispatchAt: run.now })
        const now = run.now.toISOString()
        for (const [invalid, repair] of [
            [sql`expires_at = 'not-a-date'`, sql`expires_at = NULL`],
            [sql`queued_at = 'not-a-date'`, sql`queued_at = ${now}`],
            [sql`dispatch_at = 'not-a-date'`, sql`dispatch_at = ${now}`]
        ] as const) {
            await authDb().run(sql`UPDATE run SET ${invalid} WHERE id = ${run.id}`)
            expect(await store.getRunAdmission(scope, run.id)).toBeUndefined()
            const retry = { ...run, id: ids.next() }
            expect(await store.createRun(retry, [jobFor(retry)])).toMatchObject({
                created: false,
                reason: 'duplicate',
                existing: { id: run.id },
                requestHash: 'fingerprint'
            })
            expect(await store.getRun(retry.id)).toBeUndefined()
            expect(await jobsOf(retry.id)).toEqual([])
            await authDb().run(sql`UPDATE run SET ${repair} WHERE id = ${run.id}`)
            expect(await store.getRunAdmission(scope, run.id)).toEqual(original)
        }
        expect(await store.listRunEvents(run.id)).toHaveLength(1)
        expect(await jobsOf(run.id)).toHaveLength(1)
    })

    it.runIf(dialect !== 'postgres')(
        'does not count a noncanonical stored role in candidate reads or admission',
        async () => {
            const now = clock.now()
            const id = ids.next()
            await store.setProjectRoles(scope, {
                projectId,
                userId,
                roles: ['deployer'],
                ids: [id],
                expiresAt: null,
                by: 'admin',
                now
            })
            await (store.authDatabase.db as SqliteDb).run(sql`
            UPDATE role_binding SET expires_at = '2099-01-01T00:00:00+00:00' WHERE id = ${id}`)
            expect(await store.listApprovalCandidates(scope, projectId, now, userId)).toMatchObject([
                { userId, projectRoles: [], roleExpiries: {} }
            ])
            const stale = press({
                projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles: ['deployer'] }
            })
            expect(await store.createRun(stale, [jobFor(stale)])).toEqual({
                created: false,
                reason: 'access_changed'
            })
            expect(await store.listRunEvents(stale.id)).toEqual([])
            expect(await jobsOf(stale.id)).toEqual([])
            const current = press()
            expect(await store.createRun(current)).toMatchObject({ created: true })
        }
    )

    it('requires the exact live user-role set that was used to evaluate admission', async () => {
        const binding = { projectId, userId, expiresAt: null, by: 'admin', now: clock.now() }
        const grantDeployer = () =>
            store.setProjectRoles(scope, { ...binding, roles: ['deployer'], ids: [ids.next()] })
        const check = () =>
            press({ projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles: ['deployer'] } })
        await grantDeployer()
        const revoked = check()
        await store.setProjectRoles(scope, { ...binding, roles: [], ids: [] })
        expect(await store.createRun(revoked, [jobFor(revoked)])).toEqual({
            created: false,
            reason: 'access_changed'
        })
        expect(await store.listRunEvents(revoked.id)).toEqual([])
        expect(await jobsOf(revoked.id)).toEqual([])

        await store.setProjectRoles(scope, { ...binding, roles: ['viewer'], ids: [ids.next()] })
        expect(await store.createRun(check())).toEqual({ created: false, reason: 'access_changed' })
        const added = press()
        expect(await store.createRun(added)).toEqual({ created: false, reason: 'access_changed' })
        await grantDeployer()
        const admitted = check()
        expect((await store.createRun(admitted)).created).toBe(true)

        await store.setProjectRoles(scope, {
            ...binding,
            roles: ['deployer'],
            ids: [ids.next()],
            expiresAt: binding.now
        })
        const expired = check()
        expect(await store.createRun(expired, [jobFor(expired)])).toEqual({
            created: false,
            reason: 'access_changed'
        })
        expect(await store.getRun(expired.id)).toBeUndefined()
        expect(await jobsOf(expired.id)).toEqual([])
    })

    it.runIf(dialect === 'postgres')(
        'reads project roles after the writer commits even with a repeatable-read default',
        async () => {
            await store.setProjectRoles(scope, {
                projectId,
                userId,
                roles: ['deployer'],
                ids: [ids.next()],
                expiresAt: null,
                by: 'admin',
                now: clock.now()
            })
            const pool = (store.authDatabase.db as PgDb).$client
            const writer = await pool.connect()
            let reader: PoolClient | undefined
            let admission: ReturnType<Store['createRun']> | undefined
            try {
                // A dedicated client configures only this caller's default, not the shared pool.
                const client = await pool.connect()
                reader = client
                await client.query("SET default_transaction_isolation = 'repeatable read'")
                await client.query('SET statement_timeout = 5000')
                await writer.query('BEGIN')
                await writer.query('SELECT id FROM project WHERE id = $1 FOR UPDATE', [projectId])
                await writer.query(
                    'DELETE FROM role_binding WHERE org_id = $1 AND project_id = $2 AND subject_id = $3',
                    [orgId, projectId, userId]
                )
                const { rows } = await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
                const pid = rows[0]?.pid
                if (!pid) throw new Error('test writer has no backend pid')
                const request = press({
                    projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles: ['deployer'] }
                })
                admission = createPgStore(drizzle({ client }) as unknown as PgDb).createRun(request, [
                    jobFor(request)
                ])
                await Promise.race([
                    vi.waitFor(
                        async () => {
                            const waiting = await pool.query(
                                'SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))',
                                [pid]
                            )
                            expect(waiting.rowCount).toBeGreaterThan(0)
                        },
                        { timeout: 3000 }
                    ),
                    admission.then(() => {
                        throw new Error('admission returned before the project lock was released')
                    })
                ])
                await writer.query('COMMIT')
                expect(await admission).toEqual({ created: false, reason: 'access_changed' })
                expect(await store.getRun(request.id)).toBeUndefined()
                expect(await jobsOf(request.id)).toEqual([])
            } finally {
                try {
                    await writer.query('ROLLBACK')
                    await admission?.catch(() => undefined)
                } finally {
                    writer.release()
                    reader?.release(true)
                }
            }
        }
    )

    /** Opens a draft, and returns a publish of it over a base that can no longer be read. */
    async function unreadableBase() {
        const document = parseConfig((await store.getPublished(projectId))?.document).config
        if (!document) throw new Error('test project has no published configuration')
        const now = clock.now()
        const draft = ids.next()
        expect(
            await store.openDraft({
                id: draft,
                projectId,
                orgId,
                baseRevisionId: configRevisionId,
                document,
                schemaVersion: SCHEMA_VERSION,
                authorId: 'publisher',
                now
            })
        ).toMatchObject({ created: true })

        /** Answers the runs the publish says it ended. */
        return async () => {
            const broken = JSON.stringify({ ...document, schemaVersion: 999 })
            if (dialect === 'postgres') {
                await authDb().execute(
                    sql`UPDATE config_revision SET document = ${broken}::jsonb WHERE id = ${configRevisionId}::uuid`
                )
            } else {
                await authDb().run(
                    sql`UPDATE config_revision SET document = ${broken} WHERE id = ${configRevisionId}`
                )
            }
            const result = await store.publish({
                id: draft,
                expectedStatus: 'draft',
                expectedVersion: 1,
                document,
                documentHash: await documentHash(document),
                schemaVersion: SCHEMA_VERSION,
                changeSummary: summarizeChanges(diffConfig({}, document), undefined, document),
                projections: projectConfig(document),
                project: document.project,
                publishedBy: 'reviewer',
                now
            })
            expect(result).toMatchObject({ published: true })

            return result.published ? result.expired : undefined
        }
    }

    it('expires waiting approvals when a valid publish repairs an unreadable base', async () => {
        const publishRepair = await unreadableBase()
        const waiting: NewRun = {
            ...press({ approvalsRequired: 1, rerun: 'always' }),
            status: 'awaiting_approval'
        }
        const { admission: _admission, ...legacy } = {
            ...waiting,
            id: ids.next(),
            idempotencyKey: ids.next()
        }
        const queued = press({ rerun: 'always' })
        for (const run of [waiting, legacy, queued])
            expect(await store.createRun(run)).toMatchObject({ created: true })
        await publishRepair()
        expect(await store.getRun(waiting.id)).toMatchObject({ status: 'expired', version: 2 })
        expect(await store.listRunEvents(waiting.id)).toMatchObject([
            { toStatus: 'awaiting_approval' },
            { toStatus: 'expired', payload: { reason: 'config_changed' } }
        ])
        expect(await store.getRun(legacy.id)).toMatchObject({ status: 'expired', version: 2 })
        expect(await store.getRun(queued.id)).toMatchObject({ status: 'queued', version: 1 })
    })

    it.runIf(dialect === 'postgres')(
        'expires approvals committed while publish waits, even with a repeatable-read default',
        async () => {
            const previous = parseConfig((await store.getPublished(projectId))?.document).config
            if (!previous) throw new Error('test project has no published configuration')
            const oldAction = {
                id: 'ship',
                label: 'Ship',
                availability: { releaseTypes: ['web'], environments: [] },
                executor: { kind: 'manual.checklist' },
                result: { mode: 'manual' }
            }
            const before = parseConfig({ ...previous, actions: [oldAction] }).config
            const after = parseConfig({
                ...previous,
                actions: [{ ...oldAction, label: 'Changed', guards: { reasonRequired: true } }]
            }).config
            if (!before || !after) throw new Error('test action configuration is invalid')
            // Install the initial action through normal publish, then prepare its replacement.
            async function prepare(
                document: ProjectConfig,
                baseRevisionId: string,
                previousDocument: ProjectConfig
            ) {
                const id = ids.next()
                const now = clock.now()
                expect(
                    (
                        await store.openDraft({
                            id,
                            orgId,
                            projectId,
                            baseRevisionId,
                            document,
                            schemaVersion: SCHEMA_VERSION,
                            authorId: 'publisher',
                            now
                        })
                    ).created
                ).toBe(true)
                return {
                    id,
                    expectedStatus: 'draft' as const,
                    expectedVersion: 1,
                    document,
                    documentHash: await documentHash(document),
                    schemaVersion: SCHEMA_VERSION,
                    changeSummary: summarizeChanges(
                        diffConfig(previousDocument, document),
                        previousDocument,
                        document
                    ),
                    projections: projectConfig(document),
                    project: document.project,
                    publishedBy: 'reviewer',
                    now
                }
            }
            const original = await prepare(before, configRevisionId, previous)
            expect((await store.publish(original)).published).toBe(true)
            const replacement = await prepare(after, original.id, before)
            const pool = (store.authDatabase.db as PgDb).$client
            const writer = await pool.connect()
            let publisher: PoolClient | undefined
            let publishing: ReturnType<Store['publish']> | undefined
            try {
                const client = await pool.connect()
                publisher = client
                await client.query("SET default_transaction_isolation = 'repeatable read'")
                await client.query('SET statement_timeout = 5000')
                await writer.query('BEGIN')
                await writer.query('SELECT id FROM project WHERE id = $1 FOR SHARE', [projectId])
                const { rows } = await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
                const pid = rows[0]?.pid
                if (!pid) throw new Error('test writer has no backend pid')
                const runId = ids.next()
                const now = clock.now()
                // Mirror the relevant admission insert while holding the same shared project lock.
                await writer.query(
                    `INSERT INTO run (id, org_id, project_id, number, action_id, release_id, status,
                actor_id, source, config_revision_id, approvals_required, expires_at, created_at, updated_at)
                VALUES ($1, $2, $3, 1, 'ship', $4, 'awaiting_approval', 'user:alice', 'web', $5, 1, $6, $7, $7)`,
                    [runId, orgId, projectId, releaseId, original.id, new Date(now.getTime() + 60_000), now]
                )
                publishing = createPgConfigStore(drizzle({ client }) as unknown as PgDb).publish(replacement)
                await Promise.race([
                    vi.waitFor(
                        async () => {
                            const waiting = await pool.query(
                                'SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))',
                                [pid]
                            )
                            expect(waiting.rowCount).toBeGreaterThan(0)
                        },
                        { timeout: 3000 }
                    ),
                    publishing.then(() => {
                        throw new Error('publish returned before the project lock was released')
                    })
                ])
                await writer.query('COMMIT')
                expect((await publishing).published).toBe(true)
                expect(await store.getRun(runId)).toMatchObject({ status: 'expired' })
                expect(await store.listRunEvents(runId)).toMatchObject([
                    { toStatus: 'expired', payload: { reason: 'config_changed' } }
                ])
            } finally {
                try {
                    await writer.query('ROLLBACK')
                    await publishing?.catch(() => undefined)
                } finally {
                    writer.release()
                    publisher?.release(true)
                }
            }
        }
    )

    it('does not use a demoted or removed organization membership, even with live project roles', async () => {
        const membership = store.authDatabase.schema.auth_member as { id: Parameters<typeof eq>[0] } & object
        await store.setProjectRoles(scope, {
            projectId,
            userId,
            roles: ['deployer'],
            ids: [ids.next()],
            expiresAt: null,
            by: 'admin',
            now: clock.now()
        })
        const run = press({
            projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles: ['deployer'] }
        })
        await authDb().update(membership).set({ role: 'member' }).where(eq(membership.id, memberId))
        expect(await store.createRun(run, [jobFor(run)])).toEqual({
            created: false,
            reason: 'access_changed'
        })
        const removed = press({
            projectAccess: { userId, orgRole: 'member', verifiedEmail: null, roles: ['deployer'] }
        })
        await authDb().delete(membership).where(eq(membership.id, memberId))
        expect(await store.createRun(removed, [jobFor(removed)])).toEqual({
            created: false,
            reason: 'access_changed'
        })
        expect(await jobsOf(run.id)).toEqual([])
        expect(await jobsOf(removed.id)).toEqual([])
    })

    it('refuses replaced or unverified email evidence without writing a run, event or job', async () => {
        const users = store.authDatabase.schema.auth_user as { id: Parameters<typeof eq>[0] } & object
        const update = (email: string, emailVerified: boolean) =>
            authDb().update(users).set({ email, emailVerified }).where(eq(users.id, userId))
        const before = `${userId}@acme.test`
        const after = `changed-${userId}@acme.test`
        const request = (verifiedEmail: string | null) =>
            press({ projectAccess: { userId, orgRole: 'owner', verifiedEmail, roles: [] }, rerun: 'always' })
        const refuses = async (input: NewRun) => {
            expect(await store.createRun(input, [jobFor(input)])).toEqual({
                created: false,
                reason: 'access_changed'
            })
            expect(await store.getRun(input.id)).toBeUndefined()
            expect(await store.listRunEvents(input.id)).toEqual([])
            expect(await jobsOf(input.id)).toEqual([])
        }
        await update(before, true)
        const replaced = request(before)
        await update(after, true)
        await refuses(replaced)
        await refuses(request(null))
        await refuses(request(undefined as never))
        expect(await store.createRun(request(after))).toMatchObject({ created: true })
        const unverified = request(after)
        await update(after, false)
        await refuses(unverified)
        expect(await store.createRun(request(null))).toMatchObject({ created: true })
    })

    it.runIf(dialect === 'postgres')(
        'does not wait for a locked account or admit stale email after retry',
        async () => {
            const pool = (store.authDatabase.db as PgDb).$client
            const writer = await pool.connect()
            let reader: PoolClient | undefined
            const original = `${userId}@acme.test`
            const request = press({
                projectAccess: { userId, orgRole: 'owner', verifiedEmail: original, roles: [] }
            })
            const job = jobFor(request)
            try {
                reader = await pool.connect()
                await reader.query("SET statement_timeout = '2s'")
                const guarded = createPgStore(drizzle({ client: reader }) as unknown as PgDb)
                const admission = request.admission
                if (!admission) throw new Error('test request must carry admission evidence')
                const attempt = (verifiedEmail: string | null = original) =>
                    guarded.createRun(
                        {
                            ...request,
                            admission: {
                                ...admission,
                                projectAccess: { userId, orgRole: 'owner', verifiedEmail, roles: [] }
                            }
                        },
                        [job]
                    )
                await writer.query('UPDATE auth_user SET email_verified = true WHERE id = $1', [userId])
                await writer.query('BEGIN')
                await writer.query('UPDATE auth_user SET email_verified = false WHERE id = $1', [userId])
                expect(await attempt()).toEqual({
                    created: false,
                    reason: 'access_busy'
                })
                await writer.query('COMMIT')
                expect(await attempt()).toEqual({
                    created: false,
                    reason: 'access_changed'
                })
                await writer.query('BEGIN')
                await writer.query('SELECT id FROM auth_member WHERE id = $1 FOR UPDATE', [memberId])
                expect(await attempt()).toEqual({ created: false, reason: 'access_changed' })
                expect(await attempt(null)).toEqual({ created: false, reason: 'access_busy' })
                await writer.query('COMMIT')
                expect(await store.getRun(request.id)).toBeUndefined()
                expect(await store.listRunEvents(request.id)).toEqual([])
                expect(await jobsOf(request.id)).toEqual([])
            } finally {
                try {
                    await writer.query('ROLLBACK')
                } finally {
                    writer.release()
                    reader?.release(true)
                }
            }
        }
    )

    it('refuses stale config and release rows without leaving any side effect', async () => {
        for (const overrides of [
            { configRevisionId: ids.next() },
            { releaseRowVersion: 2 },
            { releaseRevision: 2 }
        ]) {
            const run = press(overrides)
            expect(await store.createRun(run, [jobFor(run)])).toEqual({ created: false, reason: 'stale' })
            expect(await store.getRun(run.id)).toBeUndefined()
            expect(await jobsOf(run.id)).toEqual([])
            expect(await store.listRunEvents(run.id)).toEqual([])
        }
    })

    it('checks the expected published revision hash before writing a run, event or job', async () => {
        const revision = await store.getRevision(configRevisionId)
        if (!revision?.documentHash) throw new Error('test configuration must have a stored hash')
        const due = new Date(clock.now().getTime() + 60_000)
        const holder: NewRun = {
            ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null }),
            lockKey: `run:${releaseId}`,
            status: 'awaiting_approval'
        }
        expect((await store.createRun(holder)).created).toBe(true)
        const stale = {
            ...press({ configDocumentHash: '0'.repeat(64), clock: { now: () => due } }),
            lockKey: holder.lockKey,
            now: due
        }
        expect(await store.createRun(stale, [jobFor(stale)])).toEqual({ created: false, reason: 'stale' })
        expect(await store.getRun(stale.id)).toBeUndefined()
        expect(await jobsOf(stale.id)).toEqual([])
        expect(await store.listRunEvents(stale.id)).toEqual([])

        expect((await store.getRun(holder.id))?.status).toBe('awaiting_approval')
        expect(await store.listRunEvents(holder.id)).toHaveLength(1)

        expect(await store.expireRunApproval(scope, holder.id, due)).toBe(true)
        const current = press({ configDocumentHash: revision.documentHash })
        expect((await store.createRun(current, [jobFor(current)])).created).toBe(true)
        expect(await jobsOf(current.id)).toHaveLength(1)
    })

    it.runIf(dialect === 'postgres').each(['row', 'table'])(
        'does not wait for a %s lock on the revision and preserves replay',
        async (lock) => {
            const revision = await store.getRevision(configRevisionId)
            if (!revision?.documentHash) throw new Error('test configuration must have a stored hash')
            const accepted = press({ configDocumentHash: revision.documentHash })
            expect((await store.createRun(accepted, [jobFor(accepted)])).created).toBe(true)
            const pool = (store.authDatabase.db as PgDb).$client
            const writer = await pool.connect()
            let reader: PoolClient | undefined
            const request = press({ configDocumentHash: revision.documentHash })
            try {
                reader = await pool.connect()
                await reader.query('SET statement_timeout = 3000')
                await writer.query('BEGIN')
                if (lock === 'row')
                    await writer.query('SELECT id FROM config_revision WHERE id = $1 FOR UPDATE', [
                        configRevisionId
                    ])
                else await writer.query('LOCK TABLE config_revision IN EXCLUSIVE MODE')
                const caller = createPgStore(drizzle({ client: reader }) as unknown as PgDb)
                expect(await caller.createRun(request, [jobFor(request)])).toEqual({
                    created: false,
                    reason: 'revision_busy'
                })
                expect(
                    await caller.createRun({ ...request, idempotencyKey: accepted.idempotencyKey })
                ).toMatchObject({
                    created: false,
                    reason: 'duplicate',
                    existing: { id: accepted.id }
                })
                expect(await store.getRun(request.id)).toBeUndefined()
                expect(await jobsOf(request.id)).toEqual([])
                expect(await store.listRunEvents(request.id)).toEqual([])
            } finally {
                try {
                    await writer.query('ROLLBACK')
                } finally {
                    writer.release()
                    reader?.release(true)
                }
            }
        }
    )

    it.each(['status', 'org', 'project', 'access'])(
        'refuses a guarded write when %s changes',
        async (change) => {
            const revision = await store.getRevision(configRevisionId)
            if (!revision?.documentHash) throw new Error('test configuration must have a stored hash')
            const run = press({ configDocumentHash: revision.documentHash })
            const other = ids.next()
            const statement =
                change === 'org'
                    ? sql`UPDATE config_revision SET org_id = ${other} WHERE id = ${configRevisionId}`
                    : change === 'project'
                      ? sql`UPDATE config_revision SET project_id = ${other} WHERE id = ${configRevisionId}`
                      : sql`UPDATE config_revision SET status = 'superseded' WHERE id = ${configRevisionId}`
            if (change === 'project')
                await store.createProject({
                    id: other,
                    orgId,
                    slug: `other-${other}`,
                    name: 'Other',
                    now: clock.now()
                })
            if (dialect === 'postgres') await authDb().execute(statement)
            else await authDb().run(statement)
            if (change === 'access') {
                const remove = sql`DELETE FROM auth_member WHERE id = ${memberId}`
                if (dialect === 'postgres') await authDb().execute(remove)
                else await authDb().run(remove)
            }
            expect(await store.createRun(run, [jobFor(run)])).toEqual({
                created: false,
                reason: change === 'access' ? 'access_changed' : 'stale'
            })
            expect(await store.getRun(run.id)).toBeUndefined()
            expect(await jobsOf(run.id)).toEqual([])
            expect(await store.listRunEvents(run.id)).toEqual([])
        }
    )

    it.runIf(dialect !== 'postgres')(
        'refuses a guarded write for a case-distinct revision owner',
        async () => {
            const revision = await store.getRevision(configRevisionId)
            if (!revision?.documentHash) throw new Error('test configuration must have a stored hash')
            const due = new Date(clock.now().getTime() + 60_000)
            const holder: NewRun = {
                ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null }),
                lockKey: `run:${releaseId}`,
                status: 'awaiting_approval'
            }
            expect((await store.createRun(holder)).created).toBe(true)
            const otherOrg = orgId.toUpperCase()
            await authDb()
                .insert(table('auth_organization'))
                .values({ id: otherOrg, name: 'Other', slug: otherOrg, createdAt: clock.now() })
            await authDb().run(
                sql`UPDATE config_revision SET org_id = ${otherOrg} WHERE id = ${configRevisionId}`
            )
            const run = {
                ...press({ configDocumentHash: revision.documentHash, clock: { now: () => due } }),
                lockKey: holder.lockKey,
                now: due
            }
            expect(await store.createRun(run, [jobFor(run)])).toEqual({ created: false, reason: 'stale' })
            expect(await store.getRun(run.id)).toBeUndefined()
            expect(await jobsOf(run.id)).toEqual([])
            expect(await store.listRunEvents(run.id)).toEqual([])
            expect((await store.getRun(holder.id))?.status).toBe('awaiting_approval')
            expect(await store.listRunEvents(holder.id)).toHaveLength(1)
            expect(await store.expireRunApproval(scope, holder.id, due)).toBe(true)
        }
    )

    it('reads what would hold a run back, as the write would find it, and writes nothing', async () => {
        const lockKey = `run:${releaseId}`
        const asked = (more: Partial<RunHoldQuery> = {}): RunHoldQuery => ({
            orgId,
            projectId,
            releaseId,
            actionId: 'ship',
            environmentId: null,
            lockKey,
            envKey: null,
            envExclusive: false,
            releaseRevision: 1,
            rerun: 'after_failure',
            now: clock.now(),
            ...more
        })

        expect(await store.findRunHolds(asked())).toEqual({ lock: null, rerun: null })
        const first = { ...press(), lockKey }
        const made = await store.createRun(first)
        expect(made.created).toBe(true)
        const events = await store.listRunEvents(first.id)
        const holder = { id: first.id, number: made.created ? made.run.number : 0, status: 'queued' }

        expect(await store.findRunHolds(asked())).toEqual({ lock: holder, rerun: holder })
        // Another target, no lock and no rule: nothing holds it.
        expect(await store.findRunHolds(asked({ lockKey: null, rerun: 'always' }))).toEqual({
            lock: null,
            rerun: null
        })
        expect(await store.findRunHolds(asked({ releaseId: ids.next(), lockKey: 'run:other' }))).toEqual({
            lock: null,
            rerun: null
        })
        expect(await store.findRunHolds(asked({ orgId: ids.next() }))).toEqual({ lock: null, rerun: null })
        expect(await store.listRunEvents(first.id)).toEqual(events)

        expect(
            await store.transition({ id: first.id, from: ['queued'], to: 'succeeded', now: clock.now() })
        ).toBe(true)
        expect(await store.findRunHolds(asked())).toEqual({
            lock: null,
            rerun: { ...holder, status: 'succeeded' }
        })
    })

    /** A run of `ship` in no environment, which takes no lock and may always be run again. */
    const holdTarget = (more: Partial<HoldTarget> = {}): HoldTarget => ({
        actionId: 'ship',
        environmentId: null,
        lockKey: null,
        envKey: null,
        envExclusive: false,
        rerun: 'always',
        ...more
    })
    const holdQuery = (targets: HoldTarget[], more: Partial<ReleaseHoldQuery> = {}): ReleaseHoldQuery => ({
        orgId,
        projectId,
        releaseId,
        releaseRevision: 1,
        now: clock.now(),
        targets,
        ...more
    })
    /** What the single read says of each target, which the read of them all has to say too. */
    const oneByOne = ({ targets, ...query }: ReleaseHoldQuery) =>
        Promise.all(targets.map((target) => store.findRunHolds({ ...query, ...target })))

    it.each(HISTORIES)(
        'reads for many targets what it reads for each, after %j',
        async (endings, allowed) => {
            for (const ending of endings) await endedRun(ending)
            const query = holdQuery(
                RERUN_POLICIES.flatMap((rerun) => [
                    holdTarget({ rerun }),
                    holdTarget({ rerun, actionId: 'rollback' }),
                    holdTarget({ rerun, environmentId: 'prod' })
                ])
            )
            const all = await store.findReleaseHolds(query)

            expect(all).toEqual(await oneByOne(query))
            const afterFailure = query.targets.findIndex(({ rerun }) => rerun === 'after_failure')
            expect(all[afterFailure]?.rerun === null).toBe(allowed)
        }
    )

    it('names for each target what holds its lock or its environment', async () => {
        const holder = async (over: Partial<NewRun>) => {
            const run: NewRun = { ...press({ rerun: 'always' }), ...over }
            const made = await store.createRun(run)
            if (!made.created) throw new Error(made.reason)

            return { id: run.id, number: made.run.number, status: run.status }
        }
        const staging = await holder({ lockKey: 'a', envKey: 'staging' })
        const production = await holder({ lockKey: 'prod', envKey: 'prod', envExclusive: true })
        const qa = await holder({ lockKey: 'b', envKey: 'qa' })
        const alsoQa = await holder({ lockKey: 'c', envKey: 'qa' })
        const ended = await holder({ lockKey: 'd', envKey: 'dev' })
        await store.transition({ id: ended.id, from: ['queued'], to: 'succeeded', now: clock.now() })
        const expected = [
            [{ lockKey: 'a' }, staging],
            [{ envKey: 'staging', envExclusive: true }, staging],
            // Shared with a run that shares it too.
            [{ lockKey: 'free', envKey: 'staging' }, null],
            [{ lockKey: 'free', envKey: 'prod' }, production],
            [{ lockKey: 'd', envKey: 'dev', envExclusive: true }, null],
            [{}, null]
        ] as const
        const query = holdQuery(expected.map(([target]) => holdTarget(target)))
        const all = await store.findReleaseHolds(query)

        expect(all).toEqual(expected.map(([, lock]) => ({ lock, rerun: null })))
        expect(all).toEqual(await oneByOne(query))
        // Two are in the way of one: the lower number is named.
        const whole = holdQuery([holdTarget({ envKey: 'qa', envExclusive: true })])
        expect(qa.number).toBeLessThan(alsoQa.number)
        expect(await store.findReleaseHolds(whole)).toEqual([{ lock: qa, rerun: null }])
    })

    it('reads nothing held for another organization, project or release revision, or for no target', async () => {
        const lockKey = `run:${releaseId}`
        expect(await store.createRun({ ...press(), lockKey })).toMatchObject({ created: true })
        const targets = [holdTarget({ lockKey, rerun: 'after_failure' })]
        const nothing = [{ lock: null, rerun: null }]

        expect(await store.findReleaseHolds(holdQuery(targets))).not.toEqual(nothing)
        expect(await store.findReleaseHolds(holdQuery(targets, { orgId: ids.next() }))).toEqual(nothing)
        expect(await store.findReleaseHolds(holdQuery(targets, { projectId: ids.next() }))).toEqual(nothing)
        // The lock is the release's whatever its revision; what was run of it is not.
        const rebuilt = await store.findReleaseHolds(holdQuery(targets, { releaseRevision: 2 }))
        expect(rebuilt).toMatchObject([{ lock: { number: 1 }, rerun: null }])
        expect(await store.findReleaseHolds(holdQuery([]))).toEqual([])
    })

    it('counts no run whose approval is overdue, as the write expires it first', async () => {
        const lockKey = `run:${releaseId}`
        const { run, due } = await waitingRun('after_failure', lockKey)
        const at = (now: Date): RunHoldQuery => ({
            orgId,
            projectId,
            releaseId,
            actionId: 'ship',
            environmentId: null,
            lockKey,
            envKey: null,
            envExclusive: false,
            releaseRevision: 1,
            rerun: 'after_failure',
            now
        })
        const waiting = { id: run.id, number: 1, status: 'awaiting_approval' }

        expect(await store.findRunHolds(at(new Date(due.getTime() - 1)))).toEqual({
            lock: waiting,
            rerun: waiting
        })
        expect(await store.findRunHolds(at(due))).toEqual({ lock: null, rerun: null })
        for (const [now, held] of [
            [new Date(due.getTime() - 1), waiting],
            [due, null]
        ] as const) {
            const target = holdTarget({ lockKey, rerun: 'after_failure' })
            expect(await store.findReleaseHolds(holdQuery([target], { now }))).toEqual([
                { lock: held, rerun: held }
            ])
        }
        // Nothing was written: it still waits for the sweep or the next write.
        expect((await store.getRun(run.id))?.status).toBe('awaiting_approval')
    })

    it('reads the documents of a project’s runs that are not sent yet, each once', async () => {
        const unsent = (of = projectId, org = orgId) => store.unsentRunDocuments({ orgId: org }, of)
        const document = (await store.getPublished(projectId))?.document
        expect(await unsent()).toEqual([])

        const { run } = await waitingRun()
        expect(await unsent()).toEqual([document])
        const queued = press({ rerun: 'always' })
        expect(await store.createRun(queued)).toMatchObject({ created: true })
        expect(await unsent()).toEqual([document])

        expect(await unsent(projectId, ids.next())).toEqual([])
        expect(await unsent(ids.next())).toEqual([])
        expect(await unsent('not-a-uuid')).toEqual([])

        expect(await cancelRun(cancellationOf(run, await liveSession()))).toBe(true)
        expect(await unsent()).toEqual([document])
        const walk = ['queued', 'blocked', 'created', 'queued', 'running'] as const
        for (const [step, from] of walk.slice(0, -1).entries()) {
            const to = walk[step + 1] as (typeof walk)[number]
            const moved = { id: queued.id, from: [from], to, now: queued.now }
            expect(await store.transition(moved)).toBe(true)
            expect(await unsent(), to).toEqual(to === 'running' ? [] : [document])
        }
    })

    it('does not bypass rerun policy even with no lock, and allows a retry after failure', async () => {
        const first = press()
        expect((await store.createRun(first)).created).toBe(true)
        expect(await store.createRun(press())).toMatchObject({
            reason: 'rerun',
            blocker: { id: first.id, status: 'queued' }
        })
        expect(
            await store.transition({ id: first.id, from: ['queued'], to: 'failed', now: clock.now() })
        ).toBe(true)
        const retry = press()
        expect((await store.createRun(retry)).created).toBe(true)
        expect(
            await store.transition({ id: retry.id, from: ['queued'], to: 'succeeded', now: clock.now() })
        ).toBe(true)
        for (const rerun of ['never_after_success', 'after_failure'] as const) {
            expect(await store.createRun(press({ rerun })), rerun).toMatchObject({
                created: false,
                reason: 'rerun',
                blocker: { id: retry.id, status: 'succeeded' }
            })
        }
        expect((await store.createRun(press({ rerun: 'always' }))).created).toBe(true)
    })

    it.each(HISTORIES)('under after_failure, after %j, admits another run: %s', async (endings, allowed) => {
        for (const ending of endings) await endedRun(ending)
        const answer = allowed ? { created: true } : { created: false, reason: 'rerun' }
        expect(await store.createRun(press())).toMatchObject(answer)
    })

    it.each(['cancelled', 'rejected', 'expired'] as const)(
        'refuses a rerun when the run before a %s one, never sent, succeeds late',
        async (ending) => {
            const first = await timedOutRun()
            const second = await waitingRun('after_failure')
            expect(await store.transition(success(first, 'timed_out'))).toBe(true)
            await endWaiting(second, ending)
            // The newer run says nothing of its target, so the one named is the success before it.
            expect(await store.createRun(press())).toMatchObject({
                reason: 'rerun',
                blocker: { id: first.id }
            })
        }
    )

    it.each(['no lock', 'the lock'])(
        'judges the success behind an overdue run the sweep has not reached, holding %s',
        async (holding) => {
            await endedRun('succeeded')
            const lockKey = holding === 'the lock' ? `run:${releaseId}` : null
            const { run, due } = await waitingRun('always', lockKey)
            const next = { ...press({ clock: { now: () => due } }), lockKey }
            expect(await store.createRun(next)).toMatchObject({ created: false, reason: 'rerun' })
            expect((await store.getRun(run.id))?.status).toBe('expired')
        }
    )

    it.each(['environment_id', 'release_revision', 'action_id', 'release_id'])(
        'keeps a success with another %s out of what it judges',
        async (column) => {
            const other = await endedRun('succeeded')
            await endedRun('cancelled')
            const value = column === 'release_revision' ? 2 : ids.next()
            const move = sql`UPDATE run SET ${sql.identifier(column)} = ${value} WHERE id = ${other.id}`
            await (dialect === 'postgres' ? authDb().execute(move) : authDb().run(move))
            expect(await store.createRun(press())).toMatchObject({ created: true })
        }
    )

    it.runIf(dialect === 'postgres')(
        'uses the same project run lock for alternate UUID spellings',
        async () => {
            const pool = (store.authDatabase.db as PgDb).$client
            const canonical = `a${projectId.slice(1)}`
            const owner = await pool.connect()
            let contender: PoolClient | undefined
            try {
                contender = await pool.connect()
                const tx = drizzle({ client: contender }) as unknown as PgDb
                await owner.query('BEGIN')
                // Preserve the key used by existing writers for canonical IDs during a rolling upgrade.
                await owner.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
                    `run:${canonical}`
                ])
                await contender.query("SET lock_timeout = '100ms'")
                for (const alternate of [
                    canonical.toUpperCase(),
                    `{${canonical}}`,
                    canonical.replaceAll('-', '')
                ]) {
                    await expect(
                        tx.transaction((write) => lockProjectRuns(write, alternate))
                    ).rejects.toMatchObject({
                        cause: { code: '55P03' }
                    })
                }
                await tx.transaction((write) => lockProjectRuns(write, ids.next()))
                await owner.query('ROLLBACK')
                await tx.transaction((write) => lockProjectRuns(write, canonical.toUpperCase()))
            } finally {
                try {
                    await owner.query('ROLLBACK')
                } finally {
                    contender?.release(true)
                    owner.release()
                }
            }
        }
    )

    it.runIf(dialect === 'postgres')(
        'expires approvals with read committed even under a repeatable-read default',
        async () => {
            const client = await (store.authDatabase.db as PgDb).$client.connect()
            const now = clock.now()
            const waiting: NewRun = {
                ...press({ approvalsRequired: 1, expiresAt: now }),
                status: 'awaiting_approval'
            }
            try {
                expect((await store.createRun(waiting)).created).toBe(true)
                await client.query("SET default_transaction_isolation = 'repeatable read'")
                const sweepDb = drizzle({ client }) as unknown as PgDb
                const transaction = sweepDb.transaction.bind(sweepDb)
                const levels: string[] = []
                vi.spyOn(sweepDb, 'transaction').mockImplementation((work, options) =>
                    transaction(async (tx) => {
                        const setting = await tx.execute<{ transaction_isolation: string }>(
                            sql`SHOW transaction_isolation`
                        )
                        levels.push(setting.rows[0]?.transaction_isolation ?? '')
                        return work(tx)
                    }, options)
                )
                const expirer = createPgStore(sweepDb)
                expect(await expirer.expireDueApprovals(now, 10)).toHaveLength(1)
                expect(await expirer.expireRunApproval(scope, waiting.id, now)).toBe(false)
                expect(levels).toEqual(['read committed', 'read committed'])
                expect(await store.listRunEvents(waiting.id)).toHaveLength(2)
            } finally {
                client.release(true)
            }
        }
    )

    const databaseNow = async (): Promise<number> => {
        const row =
            dialect === 'postgres'
                ? (
                      await authDb().execute(
                          sql`SELECT extract(epoch FROM clock_timestamp())::double precision * 1000 AS ms`
                      )
                  ).rows[0]
                : await authDb().get(
                      sql`SELECT CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4) AS INTEGER) AS ms`
                  )
        if (typeof row?.ms !== 'number') throw new Error('Database did not return a clock sample')
        return Math.floor(row.ms)
    }

    it.each(['after_failure', 'never_after_success'] as const)(
        'refuses a rerun under %s after a late success recorded by transition',
        async (rerun) => {
            const first = await timedOutRun()
            expect(await store.transition(success(first, 'timed_out'))).toBe(true)
            const retry = press({ rerun })
            expect(await store.createRun(retry, [jobFor(retry)])).toMatchObject({
                reason: 'rerun',
                blocker: { id: first.id, status: 'succeeded' }
            })
            expect(await store.getRun(retry.id)).toBeUndefined()
            expect(await jobsOf(retry.id)).toEqual([])
        }
    )

    async function timedOutRun() {
        const first = press()
        expect((await store.createRun(first)).created).toBe(true)
        expect(
            await store.transition({ id: first.id, from: ['queued'], to: 'timed_out', now: first.now })
        ).toBe(true)
        return first
    }

    const success = ({ id, now }: NewRun, from: 'queued' | 'timed_out' = 'queued'): Transition => ({
        id,
        from: [from],
        to: 'succeeded',
        now,
        events: [{ type: 'status_changed', fromStatus: from, toStatus: 'succeeded', actor: 'system' }]
    })

    describe.runIf(dialect === 'postgres')('serializing a new success with admission', () => {
        const pool = () => (store.authDatabase.db as PgDb).$client
        const locks = lockWaits(pool)
        const { start, waitsFor } = locks

        /** A connection of its own, and a store that writes on it. */
        async function connect() {
            const own = await locks.connect()
            return { ...own, store: createPgStore(own.db) }
        }

        const holdRunLock = (holder: { client: PoolClient }) => locks.holdRunLock(holder, projectId)

        async function expectUnwritten({ id }: NewRun) {
            expect(await store.getRun(id)).toMatchObject({ status: 'queued', version: 1 })
            expect(await store.listRunEvents(id)).toHaveLength(1)
            expect(await jobsOf(id)).toEqual([])
        }

        it.each(['after_failure', 'never_after_success'] as const)(
            'refuses a rerun under %s that waited for a late success',
            async (rerun) => {
                const first = await timedOutRun()
                const holder = await connect()
                const writer = await connect()
                const admitter = await connect()
                // The success takes the project lock, then waits for the run's row.
                await holder.client.query('BEGIN')
                await holder.client.query('SELECT id FROM run WHERE id = $1 FOR UPDATE', [first.id])
                const finishing = start(writer.store.transition(success(first, 'timed_out')))
                await waitsFor(writer.pid, holder.pid)
                const retry = press({ rerun })
                const admitting = start(admitter.store.createRun(retry, [jobFor(retry)]))
                await waitsFor(admitter.pid, writer.pid)
                await holder.client.query('ROLLBACK')
                expect(await finishing).toBe(true)
                expect(await admitting).toMatchObject({
                    reason: 'rerun',
                    blocker: { id: first.id, status: 'succeeded' }
                })
                expect(await store.getRun(retry.id)).toBeUndefined()
                expect(await store.listRunEvents(retry.id)).toEqual([])
                expect(await jobsOf(retry.id)).toEqual([])
            }
        )

        it('holds a success until an earlier admission commits, and keeps both', async () => {
            const first = await timedOutRun()
            const holder = await connect()
            const admitter = await connect()
            const writer = await connect()
            // The admission takes the project lock, then waits for the project row.
            await holder.client.query('BEGIN')
            await holder.client.query('SELECT id FROM project WHERE id = $1 FOR UPDATE', [projectId])
            const retry = press()
            const admitting = start(admitter.store.createRun(retry, [jobFor(retry)]))
            await waitsFor(admitter.pid, holder.pid)
            const finishing = start(writer.store.transition(success(first, 'timed_out')))
            await waitsFor(writer.pid, admitter.pid)
            await holder.client.query('ROLLBACK')
            expect(await admitting).toMatchObject({ created: true })
            expect(await finishing).toBe(true)
            expect(await store.getRun(first.id)).toMatchObject({ status: 'succeeded' })
            expect(await jobsOf(retry.id)).toHaveLength(1)
        })

        it('does not write a run that moved to another project while the success waited', async () => {
            const first = press()
            expect((await store.createRun(first)).created).toBe(true)
            const holder = await connect()
            const writer = await connect()
            await holdRunLock(holder)
            const finishing = start(writer.store.transition(success(first), [jobFor(first)]))
            await waitsFor(writer.pid, holder.pid)
            await holder.client.query('UPDATE run SET project_id = $1 WHERE id = $2', [ids.next(), first.id])
            await holder.client.query('COMMIT')
            expect(await finishing).toBe(false)
            await expectUnwritten(first)
        })

        it('does not wait for the project lock to keep a success or to record another status', async () => {
            const done = press()
            expect((await store.createRun(done)).created).toBe(true)
            expect(await store.transition(success(done))).toBe(true)
            const open = press({ rerun: 'always' })
            expect((await store.createRun(open)).created).toBe(true)
            const holder = await connect()
            const writer = await connect()
            await holdRunLock(holder)
            // Each would end at the statement timeout if it waited for the holder.
            for (const [id, from, to] of [
                [done.id, 'succeeded', 'succeeded'],
                [open.id, 'queued', 'running'],
                [open.id, 'running', 'failed']
            ] as const) {
                expect(await writer.store.transition({ id, from: [from], to, now: open.now })).toBe(true)
            }
        })

        it('writes nothing when the time window closes while the success waits', async () => {
            const first = press()
            expect((await store.createRun(first)).created).toBe(true)
            const holder = await connect()
            const writer = await connect()
            await holdRunLock(holder)
            const until = (await databaseNow()) + 1000
            const timeWindow = { from: until - 60_000, until }
            const finishing = start(
                writer.store.transition({ ...success(first), timeWindow }, [jobFor(first)])
            )
            await waitsFor(writer.pid, holder.pid)
            await vi.waitFor(async () => expect(await databaseNow()).toBeGreaterThanOrEqual(until), {
                timeout: 5000
            })
            await holder.client.query('ROLLBACK')
            expect(await finishing).toBe(false)
            await expectUnwritten(first)
        })
    })

    it('does not return a scoped run when the observed replay access no longer matches', async () => {
        const input = press()
        const created = await store.createRun(input)
        if (!created.created || !input.idempotencyKey || !input.admission) {
            throw new Error('test expected an admitted run with access evidence')
        }
        const key = input.idempotencyKey
        const access = { ...input.admission.projectAccess, at: input.now }
        const target = { projectId, releaseId, access }
        expect(await store.findRunRequest(scope, key, target)).toMatchObject({ run: created.run })
        expect(
            await store.findRunRequest(scope, key, { ...target, access: { ...access, orgRole: 'member' } })
        ).toBeUndefined()
        const binding = { projectId, userId, roles: ['deployer'] as const, by: userId, now: input.now }
        const expiresAt = new Date(access.at.getTime() + 1000)
        await store.setProjectRoles(scope, { ...binding, ids: [ids.next()], expiresAt })
        expect(await store.findRunRequest(scope, key, target)).toBeUndefined()
        const withRole = {
            ...target,
            access: { ...access, roles: binding.roles, roleExpiries: { deployer: expiresAt } }
        }
        expect(
            await store.findRunRequest(scope, key, {
                ...target,
                access: { ...withRole.access, roleExpiries: { deployer: null } }
            })
        ).toBeUndefined()
        expect(await store.findRunRequest(scope, key, withRole)).toMatchObject({ run: created.run })
        expect(
            await store.findRunRequest(scope, key, {
                ...withRole,
                access: { ...withRole.access, at: expiresAt }
            })
        ).toBeUndefined()
        await store.setProjectRoles(scope, { ...binding, roles: [], ids: [], expiresAt: null })
        expect(await store.findRunRequest(scope, key, withRole)).toBeUndefined()
        const email = `${userId}@acme.test`
        const statement = (verified: boolean) =>
            sql`UPDATE auth_user SET email_verified = ${dialect === 'postgres' ? verified : Number(verified)} WHERE id = ${userId}`
        if (dialect === 'postgres') await authDb().execute(statement(true))
        else await authDb().run(statement(true))
        const verified = { ...target, access: { ...access, verifiedEmail: email } }
        expect(await store.findRunRequest(scope, key, verified)).toMatchObject({ run: created.run })
        expect(await store.findRunRequest(scope, key, target)).toBeUndefined()
        if (dialect === 'postgres') await authDb().execute(statement(false))
        else await authDb().run(statement(false))
        expect(await store.findRunRequest(scope, key, verified)).toBeUndefined()
    })

    describe('guarded replay approval expiry', () => {
        async function pending(overdue: boolean) {
            const at = await databaseNow()
            const createdAt = new Date(at - 120_000)
            const expiresAt = new Date(at + (overdue ? -60_000 : 3_600_000))
            const input: NewRun = {
                ...press({
                    approvalsRequired: 1,
                    expiresAt,
                    queuedAt: null,
                    dispatchAt: null,
                    requestHash: 'a'.repeat(64),
                    rerun: 'always'
                }),
                now: createdAt,
                status: 'awaiting_approval',
                actorId: `user:${userId}`,
                idempotencyKey: `user:${userId}:${ids.next()}`
            }
            expect(await store.createRun(input)).toMatchObject({ created: true })
            const sessionId = ids.next()
            const validUntil = at + 3_600_000
            await authDb()
                .insert(table('auth_session'))
                .values({
                    id: sessionId,
                    token: sessionId,
                    userId,
                    activeOrganizationId: orgId,
                    createdAt,
                    updatedAt: createdAt,
                    expiresAt: new Date(validUntil)
                })
            return {
                runId: input.id,
                runVersion: 1,
                projectId,
                releaseId,
                requestKey: input.idempotencyKey as string,
                requestHash: 'a'.repeat(64),
                access: { userId, orgRole: 'owner', verifiedEmail: null, roles: [] },
                session: { sessionId, userId, createdAt, validUntil }
            }
        }
        const write = (statement: ReturnType<typeof sql>) =>
            dialect === 'postgres' ? authDb().execute(statement) : authDb().run(statement)

        it('expires only the due matching run and writes one event without jobs', async () => {
            const due = await pending(true)
            const live = await pending(false)
            expect(await store.expireRunApprovalForReplay(scope, live)).toBe(false)
            expect(
                await store.expireRunApprovalForReplay(scope, { ...due, requestHash: 'b'.repeat(64) })
            ).toBe(false)
            expect(
                await store.expireRunApprovalForReplay(scope, { ...due, requestKey: live.requestKey })
            ).toBe(false)
            expect(await store.expireRunApprovalForReplay(scope, { ...due, releaseId: ids.next() })).toBe(
                false
            )
            expect(
                await store.expireRunApprovalForReplay(scope, {
                    ...due,
                    access: { ...due.access, roles: [null] as never }
                })
            ).toBe(false)
            const updated = new Date(due.session.validUntil + 60_000)
            await write(sql`UPDATE run SET updated_at = ${updated.toISOString()} WHERE id = ${due.runId}`)
            expect(await store.expireRunApprovalForReplay(scope, due)).toBe(true)
            expect(await store.expireRunApprovalForReplay(scope, due)).toBe(false)
            expect(await store.getRunDetail(due.runId)).toMatchObject({ finishedAt: updated })
            expect(await store.getRun(due.runId)).toMatchObject({ status: 'expired', version: 2 })
            expect(await store.listRunEvents(due.runId)).toMatchObject([
                { toStatus: 'awaiting_approval' },
                { toStatus: 'expired', actor: 'system', payload: { reason: 'approval_expired' } }
            ])
            expect(await jobsOf(due.runId)).toEqual([])
            expect(await store.getRun(live.runId)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            expect(await store.listRunEvents(live.runId)).toHaveLength(1)
        })

        it('uses the supplied approval cutoff without using it to authorize the session', async () => {
            const due = await pending(true)
            const live = await pending(false)
            const early = new Date(due.session.createdAt)
            expect(await store.expireRunApprovalForReplay(scope, due, early)).toBe(false)
            expect(await store.expireRunApprovalForReplay(scope, due, new Date(NaN))).toBe(false)
            expect(await store.expireRunApprovalForReplay(scope, due, '9999-01-01' as unknown as Date)).toBe(
                false
            )
            expect(
                await store.expireRunApprovalForReplay(scope, due, new Date('+010000-01-01T00:00:00.000Z'))
            ).toBe(false)
            expect(await store.getRun(due.runId)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            // Beyond the observed session deadline, but the live database time still authorizes the write.
            const late = new Date(live.session.validUntil + 60_000)
            expect(await store.expireRunApprovalForReplay(scope, live, late)).toBe(true)
            expect(await store.getRunDetail(live.runId)).toMatchObject({
                finishedAt: late,
                status: 'expired'
            })
            expect(await store.listRunEvents(live.runId)).toHaveLength(2)
            expect(await jobsOf(live.runId)).toEqual([])
            expect(await store.expireRunApprovalForReplay(scope, due)).toBe(true)
        })

        it('checks a qualifying role without requiring unrelated bindings to stay live', async () => {
            const due = await pending(true)
            const orgRole = await pending(true)
            const at = new Date(await databaseNow())
            const roles = ['deployer'] as const
            await store.setProjectRoles(scope, {
                projectId,
                userId,
                roles,
                ids: [ids.next()],
                by: userId,
                expiresAt: null,
                now: at
            })
            const allowed = {
                ...due,
                qualifyingRoles: ['deployer', 'project_admin'] as const,
                access: { ...due.access, roles: ['deployer', 'project_admin', 'viewer'] as const }
            }
            expect(
                await store.expireRunApprovalForReplay(scope, {
                    ...allowed,
                    qualifyingRoles: ['project_admin']
                })
            ).toBe(false)
            expect(await store.expireRunApprovalForReplay(scope, allowed)).toBe(true)
            expect(await store.expireRunApprovalForReplay(scope, { ...orgRole, qualifyingRoles: null })).toBe(
                true
            )
            expect(await store.listRunEvents(due.runId)).toHaveLength(2)
            expect(await store.listRunEvents(orgRole.runId)).toHaveLength(2)
        })

        it('refuses stale versions and refuses to copy unusable imported timestamps into the event', async () => {
            const input = await pending(true)
            expect(await store.expireRunApprovalForReplay(scope, { ...input, runVersion: 2 })).toBe(false)
            const invalid = dialect === 'postgres' ? 'infinity' : 'not a timestamp'
            await write(sql`UPDATE run SET updated_at = ${invalid} WHERE id = ${input.runId}`)
            expect(await store.expireRunApprovalForReplay(scope, input)).toBe(false)
            expect(await store.getRun(input.runId)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            expect(await store.listRunEvents(input.runId)).toHaveLength(1)
            expect(await jobsOf(input.runId)).toEqual([])
        })

        it.each(['skipped', 'removed'] as const)('rolls back when the expiry event is %s', async (mode) => {
            const input = await pending(true)
            if (dialect === 'postgres') {
                await write(
                    mode === 'skipped'
                        ? sql`CREATE FUNCTION skip_replay_expiry_event() RETURNS trigger LANGUAGE plpgsql
                        AS $$ BEGIN RETURN NULL; END; $$`
                        : sql`CREATE FUNCTION skip_replay_expiry_event() RETURNS trigger LANGUAGE plpgsql
                        AS $$ BEGIN DELETE FROM run_event WHERE id = NEW.id; RETURN NEW; END; $$`
                )
            }
            try {
                await write(
                    dialect === 'postgres'
                        ? sql`CREATE TRIGGER skip_replay_expiry_event ${mode === 'skipped' ? sql`BEFORE` : sql`AFTER`} INSERT ON run_event
                        FOR EACH ROW WHEN (NEW.to_status = 'expired') EXECUTE FUNCTION skip_replay_expiry_event()`
                        : mode === 'skipped'
                          ? sql`CREATE TRIGGER skip_replay_expiry_event BEFORE INSERT ON run_event
                                WHEN NEW.to_status = 'expired' BEGIN SELECT RAISE(IGNORE); END`
                          : sql`CREATE TRIGGER skip_replay_expiry_event AFTER INSERT ON run_event
                                WHEN NEW.to_status = 'expired' BEGIN DELETE FROM run_event WHERE id = NEW.id; END`
                )
                await expect(store.expireRunApprovalForReplay(scope, input)).rejects.toThrow(
                    'Could not confirm replay approval expiry'
                )
                expect(await store.getRun(input.runId)).toMatchObject({
                    status: 'awaiting_approval',
                    version: 1
                })
                expect(await store.listRunEvents(input.runId)).toHaveLength(1)
            } finally {
                if (dialect === 'postgres') {
                    await write(sql`DROP TRIGGER IF EXISTS skip_replay_expiry_event ON run_event`)
                    await write(sql`DROP FUNCTION skip_replay_expiry_event()`)
                } else await write(sql`DROP TRIGGER IF EXISTS skip_replay_expiry_event`)
            }
            expect(await store.expireRunApprovalForReplay(scope, input)).toBe(true)
        })

        it.runIf(dialect !== 'postgres')('does not trust an update whose write token was lost', async () => {
            const input = await pending(true)
            await write(sql`CREATE TRIGGER clear_replay_expiry_token AFTER UPDATE OF status ON run
                WHEN NEW.status = 'expired' BEGIN UPDATE run SET op_token = NULL WHERE id = NEW.id; END`)
            try {
                await expect(store.expireRunApprovalForReplay(scope, input)).rejects.toThrow(
                    'Could not confirm replay approval expiry'
                )
                expect(await store.getRun(input.runId)).toMatchObject({
                    status: 'awaiting_approval',
                    version: 1
                })
                expect(await store.listRunEvents(input.runId)).toHaveLength(1)
            } finally {
                await write(sql`DROP TRIGGER clear_replay_expiry_token`)
            }
        })

        it.runIf(dialect !== 'postgres')(
            'reports the guarded write, not additional writes by a trigger',
            async () => {
                const input = await pending(true)
                await write(sql`CREATE TABLE replay_expiry_test_audit (run_id TEXT NOT NULL)`)
                try {
                    await write(sql`CREATE TRIGGER record_replay_expiry_audit AFTER UPDATE OF status ON run
                    WHEN NEW.status = 'expired' BEGIN INSERT INTO replay_expiry_test_audit VALUES (NEW.id); END`)
                    expect(await store.expireRunApprovalForReplay(scope, input)).toBe(true)
                    expect(await store.listRunEvents(input.runId)).toHaveLength(2)
                } finally {
                    await write(sql`DROP TRIGGER IF EXISTS record_replay_expiry_audit`)
                    await write(sql`DROP TABLE replay_expiry_test_audit`)
                }
            }
        )

        it.runIf(dialect === 'postgres')(
            'rolls back both writes if the session becomes invalid before commit',
            async () => {
                const input = await pending(true)
                await write(sql`CREATE FUNCTION revoke_replay_expiry_session() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN
                    UPDATE auth_session SET expires_at = created_at WHERE user_id = (
                        SELECT substring(actor_id FROM 6)::uuid FROM run WHERE id = NEW.run_id
                    );
                    RETURN NEW;
                END; $$`)
                try {
                    await write(sql`CREATE TRIGGER revoke_replay_expiry_session AFTER INSERT ON run_event
                    FOR EACH ROW WHEN (NEW.to_status = 'expired') EXECUTE FUNCTION revoke_replay_expiry_session()`)
                    await expect(store.expireRunApprovalForReplay(scope, input)).rejects.toThrow(
                        'Could not confirm replay approval expiry'
                    )
                    expect(await store.getRun(input.runId)).toMatchObject({
                        status: 'awaiting_approval',
                        version: 1
                    })
                    expect(await store.listRunEvents(input.runId)).toHaveLength(1)
                } finally {
                    await write(sql`DROP TRIGGER IF EXISTS revoke_replay_expiry_session ON run_event`)
                    await write(sql`DROP FUNCTION revoke_replay_expiry_session()`)
                }
                expect(await store.expireRunApprovalForReplay(scope, input)).toBe(true)
            }
        )

        it.each([
            'revoked',
            'expired',
            'observed deadline',
            'organization',
            'membership',
            'email',
            'role',
            'project',
            'release'
        ] as const)('refuses a due write after %s changes without emitting an event', async (change) => {
            const input = await pending(true)
            const { sessionId } = input.session
            if (change === 'revoked') await write(sql`DELETE FROM auth_session WHERE id = ${sessionId}`)
            if (change === 'expired') {
                const prior = input.session.createdAt.toISOString()
                await write(sql`UPDATE auth_session SET expires_at = ${prior} WHERE id = ${sessionId}`)
            }
            if (change === 'observed deadline') input.session.validUntil = await databaseNow()
            if (change === 'email')
                await write(sql`UPDATE auth_user SET email_verified = TRUE WHERE id = ${userId}`)
            if (change === 'membership')
                await write(sql`UPDATE auth_member SET role = 'member' WHERE id = ${memberId}`)
            if (change === 'role')
                await store.setProjectRoles(scope, {
                    projectId,
                    userId,
                    roles: ['deployer'],
                    ids: [ids.next()],
                    by: userId,
                    expiresAt: null,
                    now: clock.now()
                })
            if (change === 'organization' || change === 'release' || change === 'project') {
                const other = ids.next()
                const at = clock.now()
                await authDb()
                    .insert(table('auth_organization'))
                    .values({ id: other, name: 'Other', slug: other, createdAt: at })
                if (change === 'release')
                    await write(sql`UPDATE release SET org_id = ${other} WHERE id = ${releaseId}`)
                else if (change === 'project')
                    await write(sql`UPDATE project SET org_id = ${other} WHERE id = ${projectId}`)
                else {
                    await authDb().insert(table('auth_member')).values({
                        id: ids.next(),
                        organizationId: other,
                        userId,
                        role: 'owner',
                        createdAt: at
                    })
                    await write(
                        sql`UPDATE auth_session SET active_organization_id = ${other} WHERE id = ${sessionId}`
                    )
                }
            }
            expect(await store.expireRunApprovalForReplay(scope, input)).toBe(false)
            expect(await store.getRun(input.runId)).toMatchObject({
                status: 'awaiting_approval',
                version: 1
            })
            expect(await store.listRunEvents(input.runId)).toHaveLength(1)
            expect(await jobsOf(input.runId)).toEqual([])
            // The independent sweep still handles the due run, even without the caller's authority.
            expect(await store.expireDueApprovals(null, 1000)).not.toHaveLength(0)
            expect(await store.getRun(input.runId)).toMatchObject({ status: 'expired', version: 2 })
        })
    })

    it('checks the stored session and working organization in the scoped replay snapshot', async () => {
        const input = press()
        const created = await store.createRun(input)
        if (!created.created || !input.idempotencyKey || !input.admission) {
            throw new Error('test expected an admitted run with access evidence')
        }
        const sessionId = ids.next()
        const other = ids.next()
        const at = input.now
        const expiresAt = new Date(at.getTime() + 60_000)
        await authDb()
            .insert(table('auth_organization'))
            .values({ id: other, name: 'Other', slug: other, createdAt: at })
        await authDb()
            .insert(table('auth_member'))
            .values({ id: ids.next(), organizationId: other, userId, role: 'member', createdAt: at })
        await authDb().insert(table('auth_session')).values({
            id: sessionId,
            token: sessionId,
            userId,
            activeOrganizationId: orgId,
            createdAt: at,
            updatedAt: at,
            expiresAt
        })
        const access = {
            ...input.admission.projectAccess,
            at,
            session: { sessionId, userId, createdAt: at, validUntil: expiresAt.getTime() }
        }
        const read = (evidence = access) =>
            store.findRunRequest(scope, input.idempotencyKey as string, {
                projectId,
                releaseId,
                access: evidence
            })
        const write = (statement: ReturnType<typeof sql>) =>
            dialect === 'postgres' ? authDb().execute(statement) : authDb().run(statement)
        expect(await read()).toMatchObject({ run: created.run })
        expect(await read({ ...access, at: expiresAt })).toBeUndefined()
        expect(
            await read({ ...access, session: { ...access.session, createdAt: new Date(at.getTime() - 1) } })
        ).toBeUndefined()
        await write(sql`UPDATE auth_session SET active_organization_id = ${other} WHERE id = ${sessionId}`)
        expect(await read()).toBeUndefined()
        await write(sql`UPDATE auth_session SET active_organization_id = ${orgId} WHERE id = ${sessionId}`)
        expect(await read()).toMatchObject({ run: created.run })
        await write(sql`DELETE FROM auth_session WHERE id = ${sessionId}`)
        expect(await read()).toBeUndefined()
    })

    it('uses the same deadline ordering for replay and expiry of imported timestamps', async () => {
        const due = new Date('2000-01-01T10:00:00.000Z')
        const input: NewRun = {
            ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null }),
            status: 'awaiting_approval'
        }
        expect(await store.createRun(input)).toMatchObject({ created: true })
        const key = input.idempotencyKey as string
        const target = { projectId, releaseId }
        const read = () => store.findRunRequest(scope, key, target)
        if (dialect === 'postgres') {
            await authDb().execute(
                sql`UPDATE run SET expires_at = '2000-01-01T10:00:00.000001Z' WHERE id = ${input.id}`
            )
            expect(await read()).toMatchObject({ approvalDueAt: due.getTime() + 1 })
            expect(await store.expireRunApproval(scope, input.id, due)).toBe(false)
            await authDb().execute(sql`UPDATE run SET expires_at = 'infinity' WHERE id = ${input.id}`)
            expect(await read()).toMatchObject({ approvalDueAt: Number.POSITIVE_INFINITY })
            expect(await store.expireRunApproval(scope, input.id, due)).toBe(false)
            await authDb().execute(sql`UPDATE run SET expires_at = '-infinity' WHERE id = ${input.id}`)
            expect(await read()).toMatchObject({ approvalDueAt: Number.NEGATIVE_INFINITY })
            expect(await store.expireRunApproval(scope, input.id, due)).toBe(true)
        } else {
            await authDb().run(sql`UPDATE run SET expires_at = X'30' WHERE id = ${input.id}`)
            expect(await read()).toMatchObject({ approvalDueAt: Number.POSITIVE_INFINITY })
            expect(await store.expireRunApproval(scope, input.id, due)).toBe(false)
            const written = '2000-01-01T12:00:00+02:00'
            await authDb().run(sql`UPDATE run SET expires_at = ${written} WHERE id = ${input.id}`)
            expect(await read()).toMatchObject({ approvalDueAt: written })
            expect(await store.expireRunApproval(scope, input.id, due)).toBe(false)
            expect(await store.expireRunApproval(scope, input.id, new Date('2000-01-01T12:00:01.000Z'))).toBe(
                true
            )
        }
        expect(await store.listRunEvents(input.id)).toHaveLength(2)
        expect(await jobsOf(input.id)).toEqual([])
    })

    it.each(['project', 'release'] as const)('scopes replay reads to the current %s owner', async (owner) => {
        const input = press()
        const created = await store.createRun(input)
        if (!created.created || !input.idempotencyKey) throw new Error('test expected an admitted run')
        const key = input.idempotencyKey
        const target = { projectId, releaseId }
        const expected = { run: created.run, requestHash: 'fingerprint' }
        expect(await store.findRunRequest(scope, key, target)).toEqual({ ...expected, approvalDueAt: null })
        expect(await store.findRunRequest(scope, key, { ...target, projectId: ids.next() })).toBeUndefined()
        expect(await store.findRunRequest(scope, key, { ...target, releaseId: ids.next() })).toBeUndefined()
        if (dialect !== 'postgres') {
            expect(await store.findRunRequest({ orgId: orgId.toUpperCase() }, key, target)).toBeUndefined()
        }
        const other = ids.next()
        await authDb()
            .insert(table('auth_organization'))
            .values({ id: other, name: 'Other', slug: other, createdAt: clock.now() })
        const statement =
            owner === 'project'
                ? sql`UPDATE project SET org_id = ${other} WHERE id = ${projectId}`
                : sql`UPDATE release SET org_id = ${other} WHERE id = ${releaseId}`
        if (dialect === 'postgres') await authDb().execute(statement)
        else await authDb().run(statement)
        expect(await store.findRunRequest(scope, key, target)).toBeUndefined()
        expect(await store.findRunRequest(scope, key)).toEqual(expected)
    })

    it.each(['moved', 'missing'] as const)(
        'leaves approval expiry for a %s project to the sweep',
        async (owner) => {
            const due = new Date('2000-01-01T00:00:00.000Z')
            const waiting: NewRun = {
                ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null }),
                status: 'awaiting_approval'
            }
            expect(await store.createRun(waiting)).toMatchObject({ created: true })
            const other = `b${ids.next().slice(1)}`
            await authDb()
                .insert(table('auth_organization'))
                .values({ id: other, name: 'Other', slug: other, createdAt: due })
            const statement =
                owner === 'moved'
                    ? sql`UPDATE project SET org_id = ${other} WHERE id = ${projectId}`
                    : sql`DELETE FROM project WHERE id = ${projectId}`
            if (dialect === 'postgres') await authDb().execute(statement)
            else await authDb().run(statement)

            for (const cut of [due, null]) {
                expect(await store.expireRunApproval(scope, waiting.id, cut)).toBe(false)
                expect(await store.expireRunApproval({ orgId: other }, waiting.id, cut)).toBe(false)
            }
            expect(await store.getRun(waiting.id)).toMatchObject({ status: 'awaiting_approval', version: 1 })
            expect(await store.listRunEvents(waiting.id)).toHaveLength(1)
            expect(await store.expireDueApprovals(due, 10)).toHaveLength(1)
            expect(await store.getRun(waiting.id)).toMatchObject({ status: 'expired', version: 2 })
            expect(await store.listRunEvents(waiting.id)).toHaveLength(2)
            expect(await jobsOf(waiting.id)).toEqual([])
        }
    )

    it.runIf(dialect === 'postgres')(
        'does not expire an approval after a concurrent project transfer',
        async () => {
            const due = new Date('2000-01-01T00:00:00.000Z')
            const waiting: NewRun = {
                ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null }),
                status: 'awaiting_approval'
            }
            expect(await store.createRun(waiting)).toMatchObject({ created: true })
            const pool = (store.authDatabase.db as PgDb).$client
            const other = ids.next()
            await authDb()
                .insert(table('auth_organization'))
                .values({ id: other, name: 'Other', slug: other, createdAt: due })
            const writer = await pool.connect()
            let reader: PoolClient | undefined
            try {
                reader = await pool.connect()
                await reader.query("SET statement_timeout = '2s'")
                const expirer = createPgStore(drizzle({ client: reader }) as unknown as PgDb)
                await writer.query('BEGIN')
                await writer.query('UPDATE project SET org_id = $1 WHERE id = $2', [other, projectId])
                // Busy must fail rather than report that expiry was checked. The transaction is rolled back.
                await expect(expirer.expireRunApproval(scope, waiting.id, due)).rejects.toMatchObject({
                    cause: { code: '55P03' }
                })
                await writer.query('COMMIT')
                expect(await expirer.expireRunApproval(scope, waiting.id, due)).toBe(false)
                expect(await store.getRun(waiting.id)).toMatchObject({
                    status: 'awaiting_approval',
                    version: 1
                })
                expect(await store.listRunEvents(waiting.id)).toHaveLength(1)
                expect(await store.expireDueApprovals(due, 10)).toHaveLength(1)
            } finally {
                try {
                    await writer.query('ROLLBACK')
                } finally {
                    writer.release()
                    reader?.release(true)
                }
            }
        }
    )

    it.runIf(dialect === 'postgres')(
        'holds project ownership and the original cutoff until expiry commits',
        async () => {
            const due = clock.now()
            const cutoff = new Date(due)
            const waiting: NewRun = {
                ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null }),
                status: 'awaiting_approval'
            }
            expect(await store.createRun(waiting)).toMatchObject({ created: true })
            const pool = (store.authDatabase.db as PgDb).$client
            const writer = await pool.connect()
            let expiry: Promise<boolean> | undefined
            try {
                await writer.query('BEGIN')
                await writer.query('SELECT id FROM run WHERE id = $1 FOR UPDATE', [waiting.id])
                const { rows } = await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
                const pid = rows[0]?.pid
                if (!pid) throw new Error('test writer has no backend pid')
                expiry = store.expireRunApproval(scope, waiting.id, cutoff)
                await Promise.race([
                    vi.waitFor(
                        async () => {
                            const blocked = await pool.query(
                                'SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))',
                                [pid]
                            )
                            expect(blocked.rowCount).toBeGreaterThan(0)
                        },
                        { timeout: 2000 }
                    ),
                    expiry.then(() => {
                        throw new Error('expiry did not wait for the run lock')
                    })
                ])
                // Ownership cannot change after expiry has locked the project, even before expiry can write.
                await expect(
                    pool.query('SELECT id FROM project WHERE id = $1 FOR UPDATE NOWAIT', [projectId])
                ).rejects.toMatchObject({ code: '55P03' })
                cutoff.setTime(due.getTime() + 60_000)
                await writer.query('COMMIT')
                expect(await expiry).toBe(true)
                expect(await store.getRunDetail(waiting.id)).toMatchObject({
                    status: 'expired',
                    finishedAt: due
                })
                expect(await store.listRunEvents(waiting.id)).toHaveLength(2)
            } finally {
                try {
                    await writer.query('ROLLBACK')
                    await expiry?.catch(() => undefined)
                } finally {
                    writer.release()
                }
            }
        }
    )

    it.runIf(dialect === 'postgres')(
        'does not wait on project ownership for approvals with no expiry work',
        async () => {
            const due = clock.now()
            const live: NewRun = {
                ...press({
                    approvalsRequired: 1,
                    expiresAt: new Date(due.getTime() + 60_000),
                    rerun: 'always'
                }),
                status: 'awaiting_approval'
            }
            const noDeadline: NewRun = {
                ...press({ approvalsRequired: 1, expiresAt: null, rerun: 'always' }),
                status: 'awaiting_approval'
            }
            expect(await store.createRun(live)).toMatchObject({ created: true })
            expect(await store.createRun(noDeadline)).toMatchObject({ created: true })
            const pool = (store.authDatabase.db as PgDb).$client
            const writer = await pool.connect()
            let reader: PoolClient | undefined
            try {
                reader = await pool.connect()
                await reader.query("SET statement_timeout = '2s'")
                const expirer = createPgStore(drizzle({ client: reader }) as unknown as PgDb)
                await writer.query('BEGIN')
                await writer.query('SELECT id FROM project WHERE id = $1 FOR UPDATE', [projectId])
                expect(await expirer.expireRunApproval(scope, live.id, due)).toBe(false)
                expect(await expirer.expireRunApproval(scope, noDeadline.id, null)).toBe(false)
                await writer.query('COMMIT')
                expect(await store.expireRunApproval(scope, live.id, live.admission?.expiresAt ?? null)).toBe(
                    true
                )
                expect(await store.listRunEvents(noDeadline.id)).toHaveLength(1)
            } finally {
                try {
                    await writer.query('ROLLBACK')
                } finally {
                    writer.release()
                    reader?.release(true)
                }
            }
        }
    )

    it.each(['sweep', 'scoped'] as const)(
        'uses the database clock for %s expiry and its timestamps',
        async (mode) => {
            const before = await databaseNow()
            const past = new Date(before - 60_000)
            const future = new Date(before + 60_000)
            const waiting = (expiresAt: Date): NewRun => ({
                ...press({ expiresAt, approvalsRequired: 1, rerun: 'always' }),
                now: past,
                status: 'awaiting_approval'
            })
            const overdue = waiting(past)
            const live = waiting(future)
            expect((await store.createRun(overdue)).created).toBe(true)
            expect((await store.createRun(live)).created).toBe(true)
            const unrelated = mode === 'scoped' ? waiting(past) : null
            if (unrelated) expect((await store.createRun(unrelated)).created).toBe(true)
            vi.useFakeTimers({ toFake: ['Date'] })
            vi.setSystemTime(new Date(before - 120_000))
            try {
                if (mode === 'sweep') {
                    expect(await store.expireDueApprovals(null, 10)).toHaveLength(1)
                } else {
                    expect(await store.expireRunApproval({ orgId: ids.next() }, overdue.id, null)).toBe(false)
                    expect(await store.expireRunApproval(scope, live.id, null)).toBe(false)
                    expect(await store.expireRunApproval(scope, overdue.id, null)).toBe(true)
                    expect(await store.expireRunApproval(scope, overdue.id, null)).toBe(false)
                }
            } finally {
                vi.useRealTimers()
            }
            const expired = await store.getRunDetail(overdue.id)
            expect(expired?.status).toBe('expired')
            const finishedAt = expired?.finishedAt
            expect(expired?.updatedAt).toEqual(finishedAt)
            expect(finishedAt?.getTime()).toBeGreaterThanOrEqual(before)
            expect(finishedAt?.getTime()).toBeLessThanOrEqual(await databaseNow())
            expect(await store.listRunEvents(overdue.id)).toMatchObject([
                { toStatus: 'awaiting_approval' },
                { toStatus: 'expired', createdAt: finishedAt }
            ])
            expect((await store.getRun(live.id))?.status).toBe('awaiting_approval')
            if (unrelated) {
                expect((await store.getRun(unrelated.id))?.status).toBe('awaiting_approval')
                expect(await store.listRunEvents(unrelated.id)).toHaveLength(1)
                expect(await store.expireRunApproval(scope, unrelated.id, past)).toBe(true)
            }
            expect(await store.expireRunApproval(scope, live.id, future)).toBe(true)
        }
    )

    it.runIf(dialect === 'postgres')(
        'checks the deadline after waiting for the run lock',
        async () => {
            const pool = (store.authDatabase.db as PgDb).$client
            const writer = await pool.connect()
            let expiry: Promise<boolean> | undefined
            const waiting: NewRun = { ...press({ approvalsRequired: 1 }), status: 'awaiting_approval' }
            try {
                expect((await store.createRun(waiting)).created).toBe(true)
                const { rows } = await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
                const pid = rows[0]?.pid
                if (!pid) throw new Error('test writer has no backend pid')
                const deadline = await writer.query<{ expires_at: Date }>(
                    "UPDATE run SET expires_at = clock_timestamp() + interval '4 seconds' WHERE id = $1 RETURNING expires_at",
                    [waiting.id]
                )
                const due = deadline.rows[0]?.expires_at
                if (!due) throw new Error('test run has no approval deadline')
                await writer.query('BEGIN')
                await writer.query('SELECT id FROM run WHERE id = $1 FOR UPDATE', [waiting.id])
                expiry = store.expireRunApproval(scope, waiting.id, null)
                await Promise.race([
                    vi.waitFor(
                        async () => {
                            const blocked = await pool.query(
                                'SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))',
                                [pid]
                            )
                            expect(blocked.rowCount).toBeGreaterThan(0)
                        },
                        { timeout: 2000 }
                    ),
                    expiry.then(() => {
                        throw new Error('expiry did not wait for the run lock')
                    })
                ])
                await writer.query(
                    'SELECT pg_sleep(GREATEST(0, extract(epoch FROM ($1::timestamptz - clock_timestamp())) + 0.02))',
                    [due]
                )
                await writer.query('COMMIT')
                expect(await expiry).toBe(true)
                expect((await store.getRunDetail(waiting.id))?.finishedAt?.getTime()).toBeGreaterThanOrEqual(
                    due.getTime()
                )
            } finally {
                try {
                    await writer.query('ROLLBACK')
                    await expiry?.catch(() => undefined)
                } finally {
                    writer.release()
                }
            }
        },
        10_000
    )

    it('expires due approval requests in bounded batches once, without touching live or queued runs', async () => {
        const now = clock.now()
        const due = new Date(now.getTime() + 60_000)
        const later = new Date(due.getTime() + 1)
        const waiting = (deadline: Date | null): NewRun => ({
            ...press({
                approvalsRequired: 1,
                expiresAt: deadline,
                queuedAt: null,
                dispatchAt: null,
                rerun: 'always'
            }),
            status: 'awaiting_approval'
        })
        const first = waiting(due)
        const second = waiting(due)
        const live = waiting(later)
        const noDeadline = waiting(null)
        const queued = press({ expiresAt: due, rerun: 'always' })
        for (const candidate of [first, second, live, noDeadline, queued]) {
            expect((await store.createRun(candidate)).created).toBe(true)
        }
        expect(await store.expireDueApprovals(now, 2)).toHaveLength(0)
        expect(await store.expireDueApprovals(due, 1)).toHaveLength(1)
        expect((await store.getRun(first.id))?.status).toBe('expired')
        expect((await store.getRun(second.id))?.status).toBe('awaiting_approval')
        const expired = await Promise.all([
            store.expireDueApprovals(due, 5),
            store.expireDueApprovals(due, 5)
        ])
        // Between them, the one that was still waiting, named once.
        expect(expired.flat()).toEqual([second.id])
        for (const candidate of [first, second]) {
            expect(await store.getRunDetail(candidate.id)).toMatchObject({
                status: 'expired',
                version: 2,
                finishedAt: due
            })
            expect(await store.listRunEvents(candidate.id)).toMatchObject([
                { toStatus: 'awaiting_approval' },
                {
                    fromStatus: 'awaiting_approval',
                    toStatus: 'expired',
                    payload: { reason: 'approval_expired' },
                    actor: 'system',
                    createdAt: due
                }
            ])
            expect(await jobsOf(candidate.id)).toEqual([])
        }
        expect((await store.getRun(live.id))?.status).toBe('awaiting_approval')
        expect((await store.getRun(noDeadline.id))?.status).toBe('awaiting_approval')
        expect((await store.getRun(queued.id))?.status).toBe('queued')
        expect(await store.expireRunApproval(scope, live.id, later)).toBe(true)
    })

    it.each(['scoped', 'sweep', 'admission', 'database'] as const)(
        'keeps %s expiry at or after creation when the cutoff clock is behind',
        async (path) => {
            const databaseSample = path === 'database' ? await databaseNow() : undefined
            const cutoff = databaseSample === undefined ? clock.now() : new Date(databaseSample - 60_000)
            const createdAt = new Date(cutoff.getTime() + 120_000)
            const holder: NewRun = {
                ...press({ approvalsRequired: 1, expiresAt: cutoff, queuedAt: null, dispatchAt: null }),
                now: createdAt,
                lockKey: `run:${releaseId}`,
                status: 'awaiting_approval'
            }
            expect(await store.createRun(holder)).toMatchObject({ created: true })
            // Being past the deadline still decides expiry; the timestamp floor must not change that.
            const before = new Date(cutoff.getTime() - 1)
            expect(await store.expireRunApproval(scope, holder.id, before)).toBe(false)
            if (path === 'scoped') expect(await store.expireRunApproval(scope, holder.id, cutoff)).toBe(true)
            if (path === 'database') expect(await store.expireRunApproval(scope, holder.id, null)).toBe(true)
            if (path === 'sweep') expect(await store.expireDueApprovals(cutoff, 1)).toHaveLength(1)
            if (path === 'admission') {
                const next = { ...press(), lockKey: holder.lockKey }
                expect(await store.createRun(next, [jobFor(next)])).toMatchObject({ created: true })
            }
            expect(await store.getRunDetail(holder.id)).toMatchObject({
                status: 'expired',
                finishedAt: createdAt,
                updatedAt: createdAt
            })
            expect(await store.listRunEvents(holder.id)).toMatchObject([
                { toStatus: 'awaiting_approval', createdAt },
                { toStatus: 'expired', createdAt, payload: { reason: 'approval_expired' } }
            ])
        }
    )

    it('expires a lock holder inside admission and rolls back that expiry if a side effect fails', async () => {
        const now = clock.now()
        const due = new Date(now.getTime() + 60_000)
        const first: NewRun = {
            ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null }),
            lockKey: `run:${releaseId}`,
            status: 'awaiting_approval'
        }
        expect((await store.createRun(first)).created).toBe(true)
        const next = { ...press({ clock: { now: () => due } }), now: due, lockKey: first.lockKey }
        const job = jobFor(next)
        await expect(store.createRun(next, [job, job])).rejects.toThrow()
        expect((await store.getRun(first.id))?.status).toBe('awaiting_approval')
        expect(await store.listRunEvents(first.id)).toHaveLength(1)
        expect(await store.getRun(next.id)).toBeUndefined()
        expect((await store.createRun(next, [job])).created).toBe(true)
        expect((await store.getRun(first.id))?.status).toBe('expired')
        expect(await jobsOf(next.id)).toHaveLength(1)
    })

    it.runIf(dialect === 'postgres')(
        'rolls back admission if a project role expires during the write',
        async () => {
            const now = clock.now()
            const due = new Date(now.getTime() + 1000)
            const deadline = new Date(due.getTime() + 1000)
            const holder: NewRun = {
                ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null }),
                lockKey: `run:${releaseId}`,
                status: 'awaiting_approval'
            }
            expect((await store.createRun(holder)).created).toBe(true)
            await store.setProjectRoles(scope, {
                projectId,
                userId,
                roles: ['deployer'],
                ids: [ids.next()],
                expiresAt: deadline,
                by: 'admin',
                now
            })
            let at = due
            const attempt: NewRun = {
                ...press({
                    projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles: ['deployer'] },
                    clock: { now: () => at }
                }),
                now: due,
                lockKey: holder.lockKey
            }
            const pool = (store.authDatabase.db as PgDb).$client
            const writer = await pool.connect()
            let pending: ReturnType<Store['createRun']> | undefined
            try {
                await writer.query('BEGIN')
                await writer.query('LOCK TABLE job IN ACCESS EXCLUSIVE MODE')
                const { rows } = await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
                const pid = rows[0]?.pid
                if (!pid) throw new Error('test writer has no backend pid')
                pending = store.createRun(attempt, [jobFor(attempt)])
                await Promise.race([
                    vi.waitFor(
                        async () => {
                            const blocked = await pool.query(
                                'SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))',
                                [pid]
                            )
                            expect(blocked.rowCount).toBeGreaterThan(0)
                        },
                        { timeout: 3000 }
                    ),
                    pending.then(() => {
                        throw new Error('admission returned before the job lock was released')
                    })
                ])
                at = deadline
                await writer.query('ROLLBACK')
                expect(await pending).toEqual({ created: false, reason: 'access_changed' })
            } finally {
                try {
                    await writer.query('ROLLBACK')
                    await pending?.catch(() => undefined)
                } finally {
                    writer.release()
                }
            }
            expect(await store.getRun(attempt.id)).toBeUndefined()
            expect(await store.listRunEvents(attempt.id)).toEqual([])
            expect(await jobsOf(attempt.id)).toEqual([])
            expect(await store.getRun(holder.id)).toMatchObject({ status: 'awaiting_approval' })
            expect(await store.listRunEvents(holder.id)).toHaveLength(1)
            expect(await store.expireRunApproval(scope, holder.id, due)).toBe(true)
        }
    )

    it.runIf(dialect === 'postgres')(
        'does not commit approval expiry if admission loses access on conflict',
        async () => {
            const now = clock.now()
            const due = new Date(now.getTime() + 1000)
            const deadline = new Date(due.getTime() + 1000)
            const holder: NewRun = {
                ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null }),
                lockKey: `run:${releaseId}`,
                status: 'awaiting_approval'
            }
            expect((await store.createRun(holder)).created).toBe(true)
            await store.setProjectRoles(scope, {
                projectId,
                userId,
                roles: ['deployer'],
                ids: [ids.next()],
                expiresAt: deadline,
                by: 'admin',
                now
            })
            const attempt: NewRun = {
                ...press({
                    projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles: ['deployer'] },
                    clock: { now: vi.fn(() => deadline).mockReturnValueOnce(due) }
                }),
                idempotencyKey: holder.idempotencyKey,
                lockKey: holder.lockKey
            }
            expect(await store.createRun(attempt, [jobFor(attempt)])).toEqual({
                created: false,
                reason: 'access_changed'
            })
            expect(await store.getRun(attempt.id)).toBeUndefined()
            expect(await jobsOf(attempt.id)).toEqual([])
            expect(await store.getRun(holder.id)).toMatchObject({ status: 'awaiting_approval' })
            expect(await store.listRunEvents(holder.id)).toHaveLength(1)
            expect(await store.expireRunApproval(scope, holder.id, due)).toBe(true)
        }
    )

    it.runIf(dialect === 'postgres')(
        'rejects admission if the final role clock sample is invalid',
        async () => {
            const attempt = press({
                clock: { now: vi.fn(() => new Date(Number.NaN)).mockReturnValueOnce(clock.now()) }
            })
            expect(await store.createRun(attempt, [jobFor(attempt)])).toEqual({
                created: false,
                reason: 'access_changed'
            })
            expect(await store.getRun(attempt.id)).toBeUndefined()
            expect(await store.listRunEvents(attempt.id)).toEqual([])
            expect(await jobsOf(attempt.id)).toEqual([])
        }
    )

    it.runIf(dialect === 'postgres')('compares fractional role expiry to integer clock samples', async () => {
        const now = new Date('2038-01-19T03:14:08.004Z')
        await store.setProjectRoles(scope, {
            projectId,
            userId,
            roles: ['deployer'],
            ids: [ids.next()],
            expiresAt: now,
            by: 'admin',
            now: clock.now()
        })
        const pool = (store.authDatabase.db as PgDb).$client
        const attemptAt = (at: Date) =>
            press({
                projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles: ['deployer'] },
                clock: { now: () => at },
                rerun: 'always'
            })
        expect(await store.createRun(attemptAt(now))).toEqual({ created: false, reason: 'access_changed' })
        await pool.query(
            "UPDATE role_binding SET expires_at = expires_at + interval '1 microsecond' WHERE project_id = $1 AND subject_id = $2",
            [projectId, userId]
        )
        expect(await store.listApprovalCandidates(scope, projectId, now, userId)).toMatchObject([
            { projectRoles: ['deployer'], roleExpiries: { deployer: new Date(now.getTime() + 1) } }
        ])
        expect(await store.createRun(attemptAt(now))).toMatchObject({ created: true })
        expect(await store.createRun(attemptAt(new Date(now.getTime() + 1)))).toEqual({
            created: false,
            reason: 'access_changed'
        })
        const setExpiry = (at: string) =>
            pool.query(
                'UPDATE role_binding SET expires_at = $3::timestamptz WHERE project_id = $1 AND subject_id = $2',
                [projectId, userId, at]
            )
        await setExpiry('275760-09-13 00:00:00+00')
        expect(await store.listApprovalCandidates(scope, projectId, now, userId)).toMatchObject([
            { projectRoles: ['deployer'], roleExpiries: { deployer: new Date(8_640_000_000_000_000) } }
        ])
        expect(await store.createRun(attemptAt(now))).toMatchObject({ created: true })
        for (const invalid of ['infinity', '275760-09-13 00:00:00.000001+00']) {
            await setExpiry(invalid)
            expect(await store.listApprovalCandidates(scope, projectId, now, userId)).toMatchObject([
                { projectRoles: [], roleExpiries: {} }
            ])
            expect(await store.createRun(attemptAt(now))).toEqual({
                created: false,
                reason: 'access_changed'
            })
        }
        expect(await store.createRun(press({ clock: { now: () => now }, rerun: 'always' }))).toMatchObject({
            created: true
        })
    })

    it('expires due rerun history without a lock, but leaves unrelated approvals to the sweep', async () => {
        const due = new Date(clock.now().getTime() + 60_000)
        const past = {
            ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null }),
            status: 'awaiting_approval' as const
        }
        const unrelated = { ...past, actionId: 'other', id: ids.next(), idempotencyKey: ids.next() }
        expect((await store.createRun(past)).created).toBe(true)
        expect((await store.createRun(unrelated)).created).toBe(true)
        const next = press({ clock: { now: () => due } })
        expect((await store.createRun(next)).created).toBe(true)
        expect((await store.getRun(past.id))?.status).toBe('expired')
        expect((await store.getRun(unrelated.id))?.status).toBe('awaiting_approval')
        expect(await store.expireDueApprovals(due, 1)).toHaveLength(1)
    })

    it('can admit against one release while a newer release supersedes it and expires its own requests', async () => {
        const due = new Date(clock.now().getTime() + 60_000)
        const previous = await store.getRelease(scope, releaseId)
        const nextId = ids.next()
        const nextVersion = parseVersion('v2.0.0', { scheme: 'semver' })
        if (!previous || !nextVersion) throw new Error('test release missing')
        await store.createRelease(
            {
                ...previous,
                id: nextId,
                version: nextVersion,
                tag: 'v2.0.0',
                status: 'building',
                readyAt: null,
                versionSort: versionSortKey(nextVersion, clock.now())
            },
            { events: [], jobs: [] }
        )
        const lockKey = `shared:${projectId}`
        const hold = {
            ...press({ approvalsRequired: 1, expiresAt: due, queuedAt: null, dispatchAt: null }),
            releaseId: nextId,
            lockKey,
            status: 'awaiting_approval' as const
        }
        expect((await store.createRun(hold)).created).toBe(true)
        const candidate = { ...press({ clock: { now: () => due } }), lockKey }
        const [admitted, updated] = await Promise.all([
            store.createRun(candidate),
            store.updateRelease(
                scope,
                {
                    id: nextId,
                    expected: { rowVersion: 1 },
                    set: { revision: 2, status: 'ready', readyAt: due },
                    expireOpenRuns: 'release_changed',
                    now: due
                },
                { events: [], jobs: [], supersede: true, cardSeed: ids.next() }
            )
        ])
        expect(admitted.created || admitted.reason === 'stale').toBe(true)
        expect(updated?.status).toBe('ready')
        expect((await store.getRelease(scope, releaseId))?.status).toBe('superseded')
        expect((await store.getRun(hold.id))?.status).toBe('expired')
        expect(await store.listRunEvents(hold.id)).toHaveLength(2)
    })

    it('rolls back the run and its first event when a dispatch job cannot be inserted', async () => {
        const run = press()
        const job = jobFor(run)
        await expect(store.createRun(run, [job, job])).rejects.toThrow()
        expect(await store.getRun(run.id)).toBeUndefined()
        expect(await jobsOf(run.id)).toEqual([])
        expect(await store.listRunEvents(run.id)).toEqual([])
    })

    describe('cancelling a run that has not been sent', () => {
        const execute = (statement: ReturnType<typeof sql>) =>
            dialect === 'postgres' ? authDb().execute(statement) : authDb().run(statement)
        const yes = dialect === 'postgres' ? sql`true` : sql`1`
        let session: EvaluatedCancellation['session']

        beforeEach(async () => {
            session = await liveSession()
        })

        /** A run in `status` that holds its lock; a queued one with its pending dispatch job. */
        async function held(
            status: 'awaiting_approval' | 'blocked' | 'queued',
            patch: Partial<NewRun> = {},
            expiresAt = new Date(session.validUntil)
        ) {
            const waits = status !== 'queued'
            const run: NewRun = {
                ...press(waits ? { approvalsRequired: 1, expiresAt, queuedAt: null, dispatchAt: null } : {}),
                actorId: `user:${userId}`,
                lockKey: `run:${releaseId}`,
                status: waits ? 'awaiting_approval' : 'queued',
                ...patch
            }
            const job = { ...jobFor(run), dedupeKey: `run:${run.id}:dispatch` }
            expect(await store.createRun(run, waits ? [] : [job])).toMatchObject({ created: true })
            if (status !== 'blocked') return { ...run, held: status, version: 1 }
            const blocked = {
                id: run.id,
                from: [run.status as 'awaiting_approval'],
                to: status,
                now: run.now
            }
            expect(await store.transition(blocked)).toBe(true)
            return { ...run, held: status, version: 2 }
        }

        const cancel = (
            run: Awaited<ReturnType<typeof held>>,
            patch: Partial<EvaluatedCancellation> = {},
            org = scope
        ) =>
            cancelRun(
                cancellationOf(run, session, { runVersion: run.version, status: run.held, ...patch }),
                org
            )

        /** Nothing but the admission's event, and the job still to be claimed. */
        async function unwritten(run: { id: string }) {
            expect((await store.getRun(run.id))?.status).not.toBe('cancelled')
            expect(await store.listRunEvents(run.id)).toHaveLength(1)
            expect((await jobsOf(run.id)).map((job) => job.status)).toEqual(['pending'])
        }

        it.each(['awaiting_approval', 'blocked', 'queued'] as const)(
            'cancels a %s run with one event and no runnable job, freeing its lock',
            async (status) => {
                const run = await held(status)
                const next = { ...press(), lockKey: run.lockKey }
                expect(await store.createRun(next)).toMatchObject({ created: false, reason: 'locked' })
                expect(await cancel(run, { comment: 'Wrong build' })).toBe(true)
                const done = await store.getRunDetail(run.id)
                expect(done).toMatchObject({ status: 'cancelled', version: run.version + 1 })
                expect((await store.listRunEvents(run.id)).at(-1)).toMatchObject({
                    type: 'status_changed',
                    fromStatus: status,
                    toStatus: 'cancelled',
                    actor: `user:${userId}`,
                    payload: { cancelReason: 'requester', comment: 'Wrong build' },
                    createdAt: done?.finishedAt
                })
                expect(await jobsOf(run.id)).toMatchObject(
                    status === 'queued' ? [{ status: 'dead', lastError: { code: 'run_cancelled' } }] : []
                )
                expect(await cancel(run, { runVersion: run.version + 1 })).toBe(false)
                expect(await store.createRun(next)).toMatchObject({ created: true })
            }
        )

        it('takes another person’s run only with a role that is still live', async () => {
            const run = await held('queued', { actorId: 'user:someone' })
            await execute(sql`UPDATE auth_member SET role = 'member' WHERE id = ${memberId}`)
            const admin = {
                access: { userId, orgRole: 'member', verifiedEmail: null, roles: ['project_admin' as const] },
                qualifyingRoles: ['project_admin' as const]
            }
            const bind = (expiresAt: Date | null) =>
                store.setProjectRoles(scope, {
                    projectId,
                    userId,
                    roles: ['project_admin'],
                    expiresAt,
                    ids: [ids.next()],
                    by: 'admin',
                    now: clock.now()
                })
            expect(await cancel(run, admin)).toBe(false)
            await bind(new Date((await databaseNow()) - 1000))
            expect(await cancel(run, admin)).toBe(false)
            await unwritten(run)
            await bind(null)
            expect(await cancel(run, admin)).toBe(true)
            const [, event] = await store.listRunEvents(run.id)
            expect(event?.payload).toEqual({ cancelReason: 'admin' })
        })

        it.each([
            'ended session',
            'expired session',
            'switched organization',
            'removed membership',
            'changed organization role',
            'verified email',
            'moved run',
            'running run',
            'other requester',
            'dispatch claim',
            'run of another organization',
            'run of another project',
            'project of another organization'
        ])('writes nothing after a %s', async (change) => {
            const run = await held('queued')
            const elsewhere = ids.next()
            await authDb()
                .insert(table('auth_organization'))
                .values({ id: elsewhere, name: 'Other', slug: elsewhere, createdAt: clock.now() })
            const sibling = ids.next()
            await store.createProject({ id: sibling, orgId, slug: sibling, name: 'Other', now: clock.now() })
            if (change === 'switched organization') {
                await authDb().insert(table('auth_member')).values({
                    id: ids.next(),
                    organizationId: elsewhere,
                    userId,
                    role: 'owner',
                    createdAt: clock.now()
                })
                await execute(sql`UPDATE auth_session SET active_organization_id = ${elsewhere}
                    WHERE id = ${session.sessionId}`)
            }
            const statement = {
                'ended session': sql`DELETE FROM auth_session WHERE id = ${session.sessionId}`,
                'expired session': sql`UPDATE auth_session SET expires_at = created_at
                    WHERE id = ${session.sessionId}`,
                'removed membership': sql`DELETE FROM auth_member WHERE id = ${memberId}`,
                'changed organization role': sql`UPDATE auth_member SET role = 'admin' WHERE id = ${memberId}`,
                'verified email': sql`UPDATE auth_user SET email_verified = ${yes} WHERE id = ${userId}`,
                'moved run': sql`UPDATE run SET version = version + 1 WHERE id = ${run.id}`,
                'running run': sql`UPDATE run SET status = 'running' WHERE id = ${run.id}`,
                'other requester': sql`UPDATE run SET actor_id = 'user:other' WHERE id = ${run.id}`,
                'dispatch claim': sql`UPDATE run SET dispatch_uncertain = ${yes} WHERE id = ${run.id}`,
                'run of another organization': sql`UPDATE run SET org_id = ${elsewhere} WHERE id = ${run.id}`,
                'run of another project': sql`UPDATE run SET project_id = ${sibling} WHERE id = ${run.id}`,
                'project of another organization': sql`UPDATE project SET org_id = ${elsewhere}
                    WHERE id = ${projectId}`
            }[change]
            if (statement) await execute(statement)
            expect(await cancel(run)).toBe(false)
            await unwritten(run)
        })

        it.each(RUN_STATUSES.filter((status) => !CANCELLABLE_RUN_STATUSES.some((one) => one === status)))(
            'never cancels a %s run, whatever status the caller names',
            async (status) => {
                const run = await held('queued')
                await execute(sql`UPDATE run SET status = ${status} WHERE id = ${run.id}`)
                expect(await cancel(run, { status })).toBe(false)
                expect(await cancel(run)).toBe(false)
                expect((await store.getRun(run.id))?.status).toBe(status)
                expect(await store.listRunEvents(run.id)).toHaveLength(1)
            }
        )

        it('writes nothing for another scope or evidence it cannot store', async () => {
            // An id with letters, so that its upper case is another spelling.
            const run = await held('queued', { id: `abcd${ids.next().slice(4)}` })
            expect(await cancel(run, {}, { orgId: ids.next() })).toBe(false)
            // Another member's access must not stand for the person whose session this is.
            const admin = ids.next()
            const at = clock.now()
            await authDb()
                .insert(table('auth_user'))
                .values({ id: admin, name: 'Bo', email: `${admin}@acme.test`, createdAt: at, updatedAt: at })
            await authDb().insert(table('auth_member')).values({
                id: ids.next(),
                organizationId: orgId,
                userId: admin,
                role: 'admin',
                createdAt: at
            })
            const borrowed = { userId: admin, orgRole: 'admin', verifiedEmail: null, roles: [] }
            expect(await cancel(run, { access: borrowed })).toBe(false)
            for (const patch of [
                { projectId: ids.next() },
                { runId: run.id.toUpperCase() },
                { status: 'running' as const },
                { runVersion: 1.5 },
                { session: { ...session, validUntil: session.createdAt.getTime() + 1 } },
                { comment: '  ' },
                { comment: 'x'.repeat(2001) },
                { comment: 'a\u0000' },
                { comment: '\uD800' }
            ])
                expect(await cancel(run, patch)).toBe(false)
            await unwritten(run)
            expect(await cancel(run, { comment: 'x'.repeat(2000) })).toBe(true)
        })

        it('never cancels a run a dispatch may have sent, and never sends a cancelled one', async () => {
            const dispatch = vi.fn(async () => {
                // Claimed and not yet answered: refused at the very version the claim left.
                expect(await cancel(sent, { runVersion: 2 })).toBe(false)
                const options = { retryable: true, sentToProvider: 'no', retryAfterMs: 0 }
                throw Object.assign(new Error('rate limited'), { code: 'rate_limited', options })
            })
            let beforeClaim = async () => {}
            const ports = {
                runs: store,
                clock: { now: async () => new Date(await databaseNow()) },
                tokens: {
                    issue: async () => {
                        await beforeClaim()
                        return { token: 'token', hash: 'a'.repeat(64) }
                    },
                    verify: async () => false
                }
            }
            const send = (runId: string, attempt = 1) =>
                dispatchRun(ports, { runId, target: { dispatch }, attempt })
            const sent = await held('queued')
            expect(await send(sent.id)).toMatchObject({ kind: 'retry' })
            // The claim was released: the request certainly never left.
            expect(await cancel(sent, { runVersion: 3 })).toBe(true)
            expect(await send(sent.id, 2)).toEqual({ kind: 'skipped', status: 'cancelled' })
            // Cancelled between the engine's read and its claim: the claim loses.
            const early = await held('queued')
            beforeClaim = async () => expect(await cancel(early)).toBe(true)
            expect(await send(early.id)).toEqual({ kind: 'skipped', status: 'cancelled' })
            expect(dispatch).toHaveBeenCalledOnce()
        })

        it('leaves a job a worker has claimed for it to finish', async () => {
            const run = await held('queued')
            const now = new Date(await databaseNow())
            const claimed = await store.claimJobs('worker', 1000, now, ['run.dispatch'])
            const job = claimed.find((item) => (item.payload as { runId: string }).runId === run.id)
            expect(await cancel(run)).toBe(true)
            expect(await jobsOf(run.id)).toMatchObject([{ status: 'running' }])
            const claim = { id: job?.id as string, worker: 'worker', attempts: job?.attempts as number }
            expect(await store.completeJob(claim, now)).toBe(true)
        })

        it('lets one of two cancellations at once win', async () => {
            const run = await held('awaiting_approval')
            const results = await Promise.all(
                [cancel(run), cancel(run)].map((write) =>
                    write.catch((error: { code?: string }) => error.code)
                )
            )
            expect(results.filter((result) => result === true)).toHaveLength(1)
            expect(await store.listRunEvents(run.id)).toHaveLength(2)
        })

        it('cancels an overdue run the sweep has not reached, and never one it has', async () => {
            const past = new Date(session.createdAt)
            const first = await held('awaiting_approval', {}, past)
            expect(await cancel(first)).toBe(true)
            expect(await store.expireRunApproval(scope, first.id, null)).toBe(false)
            const second = await held('awaiting_approval', {}, past)
            expect(await store.expireRunApproval(scope, second.id, null)).toBe(true)
            expect(await cancel(second)).toBe(false)
            expect(await cancel(second, { runVersion: 2 })).toBe(false)
            expect((await store.getRun(second.id))?.status).toBe('expired')
        })

        it.each(['created_at', 'updated_at'] as const)(
            'never finishes a run before its %s, ahead of the database clock',
            async (column) => {
                const run = await held('queued')
                const ahead = new Date((await databaseNow()) + 3_600_000).toISOString()
                await writeTime(run.id, column, ahead)
                expect(await cancel(run)).toBe(true)
                await expectRecorded(run.id, ahead, 'cancelled')
                const query = sql`SELECT finished_at, updated_at FROM job
                    WHERE dedupe_key = ${`run:${run.id}:dispatch`}`
                const [job] =
                    dialect === 'postgres'
                        ? await authDb().execute(query, 'objects')
                        : ((await authDb().all(query)) as Record<string, string>[])
                const times = [job?.finished_at, job?.updated_at].map((at) =>
                    new Date(at as string).toISOString()
                )
                expect(times).toEqual([ahead, ahead])
            }
        )

        it('refuses a user id that is not spelled as it is stored', async () => {
            // Letters, so that upper case is another spelling: SQLite can hold it, PostgreSQL lowers it.
            const shouting = `abcd${ids.next().slice(4)}`.toUpperCase()
            const at = clock.now()
            await authDb()
                .insert(table('auth_user'))
                .values({
                    id: shouting,
                    name: 'Cy',
                    email: `${shouting}@acme.test`,
                    createdAt: at,
                    updatedAt: at
                })
            await authDb().insert(table('auth_member')).values({
                id: ids.next(),
                organizationId: orgId,
                userId: shouting,
                role: 'owner',
                createdAt: at
            })
            const run = await held('queued', { actorId: `user:${shouting.toLowerCase()}` })
            session = await liveSession(shouting)
            const access = { userId: shouting, orgRole: 'owner', verifiedEmail: null, roles: [] }
            // Said, not answered as stale: reading again would not help.
            await expect(cancel(run, { access })).rejects.toThrow(RunIdUnusableError)
            await unwritten(run)
        })

        it.each([
            ['run_event', 'INSERT', 'is ignored'],
            ['run_event', 'INSERT', 'fails'],
            ['job', 'UPDATE', 'fails']
        ])('rolls back every write when the %s %s %s', async (target, verb, how) => {
            const run = await held('queued')
            const fails = how === 'fails'
            const body = sql.raw(fails ? "RAISE EXCEPTION 'refused';" : 'RETURN NULL;')
            const action = sql.raw(fails ? "RAISE(ABORT, 'refused')" : 'RAISE(IGNORE)')
            const event = sql.raw(`BEFORE ${verb} ON ${target}`)
            if (dialect === 'postgres') {
                await execute(sql`CREATE FUNCTION break_cancel() RETURNS trigger
                    LANGUAGE plpgsql AS $$ BEGIN ${body} END; $$`)
            }
            try {
                await execute(
                    dialect === 'postgres'
                        ? sql`CREATE TRIGGER break_cancel ${event} FOR EACH ROW EXECUTE FUNCTION break_cancel()`
                        : sql`CREATE TRIGGER break_cancel ${event} BEGIN SELECT ${action}; END`
                )
                await expect(cancel(run)).rejects.toThrow('Could not commit the run cancellation')
                await unwritten(run)
            } finally {
                const on = sql.raw(dialect === 'postgres' ? `ON ${target}` : '')
                await execute(sql`DROP TRIGGER IF EXISTS break_cancel ${on}`)
                if (dialect === 'postgres') await execute(sql`DROP FUNCTION break_cancel()`)
            }
            expect(await cancel(run)).toBe(true)
        })

        /** A queued run as a dispatch claim leaves it: marked as possibly sent, with its token's hash. */
        async function claimed() {
            const run = await held('queued')
            const claim = {
                id: run.id,
                from: ['queued' as const],
                to: 'queued' as const,
                now: run.now,
                patch: {
                    dispatchUncertain: true,
                    callbackTokenHash: 'a'.repeat(64),
                    nextReconcileAt: run.now
                }
            }
            expect(await store.transition(claim)).toBe(true)
            return { ...run, version: 2 }
        }
        const confirmed = { mayStillBeRunning: true }

        it('cancels a run marked as possibly sent only when told it may still be running', async () => {
            const run = await claimed()
            const next = { ...press(), lockKey: run.lockKey }
            expect(await cancel(run)).toBe(false)
            expect(await cancel(run, { mayStillBeRunning: false })).toBe(false)
            expect(await store.createRun(next)).toMatchObject({ created: false, reason: 'locked' })
            expect(await cancel(run, { ...confirmed, comment: 'Checked the target' })).toBe(true)
            expect(await store.getRunDetail(run.id)).toMatchObject({
                status: 'cancelled',
                version: 3,
                dispatchUncertain: false,
                nextReconcileAt: null,
                // Kept, so that the workflow can still report.
                callbackTokenHash: 'a'.repeat(64),
                result: { error: { code: CANCELLED_UNCONFIRMED } }
            })
            expect((await store.listRunEvents(run.id)).at(-1)).toMatchObject({
                type: 'status_changed',
                fromStatus: 'queued',
                toStatus: 'cancelled',
                actor: `user:${userId}`,
                payload: {
                    cancelReason: 'requester',
                    confirmedMayStillBeRunning: true,
                    comment: 'Checked the target'
                }
            })
            expect(await jobsOf(run.id)).toMatchObject([
                { status: 'dead', lastError: { message: expect.stringContaining('was not known') } }
            ])
            expect(await cancel(run, { ...confirmed, runVersion: 3 })).toBe(false)
            expect(await store.listRunEvents(run.id)).toHaveLength(2)
            expect(await store.createRun(next)).toMatchObject({ created: true })
        })

        it.each(['queued', 'blocked', 'awaiting_approval'] as const)(
            'takes no confirmation for a %s run that is not marked as possibly sent',
            async (status) => {
                const run = await held(status)
                expect(await cancel(run, confirmed)).toBe(false)
                expect((await store.getRun(run.id))?.status).toBe(status)
                expect(await store.listRunEvents(run.id)).toHaveLength(1)
                expect(await cancel(run)).toBe(true)
            }
        )

        it.each<[string, Partial<Transition>, string]>([
            ['a report that it started', { to: 'running', patch: { dispatchUncertain: false } }, 'running'],
            ['a report of its end', { to: 'succeeded', patch: { dispatchUncertain: false } }, 'succeeded'],
            ['a claim given back', { to: 'queued', patch: { dispatchUncertain: false } }, 'queued']
        ])('loses a confirmed cancellation to %s', async (_what, change, status) => {
            const run = await claimed()
            const settle = { id: run.id, from: ['queued' as const], to: 'running' as const, now: run.now }
            expect(await store.transition({ ...settle, ...change })).toBe(true)
            expect(await cancel(run, confirmed)).toBe(false)
            expect((await store.getRun(run.id))?.status).toBe(status)
            expect(await store.listRunEvents(run.id)).toHaveLength(1)
        })

        it('lets one of two confirmed cancellations at once win', async () => {
            const run = await claimed()
            const results = await Promise.all(
                [cancel(run, confirmed), cancel(run, confirmed)].map((write) =>
                    write.catch((error: { code?: string }) => error.code)
                )
            )
            expect(results.filter((result) => result === true)).toHaveLength(1)
            expect(await store.listRunEvents(run.id)).toHaveLength(2)
        })

        describe.runIf(dialect === 'postgres')('under contention', () => {
            const locks = lockWaits(() => (store.authDatabase.db as PgDb).$client)

            it('loses a confirmed cancellation to a write that settles the run first', async () => {
                const run = await claimed()
                const holder = await locks.connect()
                await holder.client.query('BEGIN')
                await holder.client.query(
                    `UPDATE run SET status = 'running', dispatch_uncertain = false, version = version + 1
                     WHERE id = $1`,
                    [run.id]
                )
                await expect(cancel(run, confirmed)).rejects.toMatchObject({ code: 'run.busy' })
                await holder.client.query('COMMIT')
                expect(await cancel(run, confirmed)).toBe(false)
                expect(await store.listRunEvents(run.id)).toHaveLength(1)
            })

            it('writes nothing while a claim holds the run, and loses once it commits', async () => {
                const run = await held('queued')
                const holder = await locks.connect()
                await holder.client.query('BEGIN')
                await holder.client.query(
                    'UPDATE run SET dispatch_uncertain = true, version = version + 1 WHERE id = $1',
                    [run.id]
                )
                await expect(cancel(run)).rejects.toMatchObject({ code: 'run.busy' })
                await unwritten(run)
                await holder.client.query('COMMIT')
                expect(await cancel(run)).toBe(false)
                expect(await cancel(run, { runVersion: 2 })).toBe(false)
                await unwritten(run)
            })

            it('gives up on a held project lock with nothing written', async () => {
                const run = await held('queued')
                const holder = await locks.connect()
                await locks.holdRunLock(holder, projectId)
                await expect(cancel(run)).rejects.toMatchObject({ code: 'run.busy' })
                await unwritten(run)
                await holder.client.query('ROLLBACK')
                expect(await cancel(run)).toBe(true)
            })

            it('rolls back when the session lapses after the event is written', async () => {
                const run = await held('queued')
                await execute(sql`CREATE FUNCTION end_cancel_session() RETURNS trigger LANGUAGE plpgsql AS $$
                    BEGIN
                        UPDATE auth_session SET expires_at = created_at
                        WHERE user_id = replace(NEW.actor, 'user:', '')::uuid;
                        RETURN NEW;
                    END; $$`)
                try {
                    await execute(sql`CREATE TRIGGER end_cancel_session AFTER INSERT ON run_event
                        FOR EACH ROW EXECUTE FUNCTION end_cancel_session()`)
                    expect(await cancel(run)).toBe(false)
                    await unwritten(run)
                } finally {
                    await execute(sql`DROP TRIGGER IF EXISTS end_cancel_session ON run_event`)
                    await execute(sql`DROP FUNCTION end_cancel_session()`)
                }
                expect(await cancel(run)).toBe(true)
            })
        })
    })
}
