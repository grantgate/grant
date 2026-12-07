// SPDX-License-Identifier: Apache-2.0
// Postgres schema. Must stay logically identical to schema/sqlite.ts (.plan/10 §20, parity check).

import { sql } from 'drizzle-orm'
import {
    boolean,
    check,
    index,
    integer,
    jsonb,
    pgTable,
    smallint,
    text,
    timestamp,
    uniqueIndex,
    uuid
} from 'drizzle-orm/pg-core'
import {
    envHoldingPredicate,
    jobOpenPredicate,
    jobStatusCheck,
    lockHoldingPredicate,
    runSourceCheck,
    runStatusCheck
} from './shared.ts'

const tz = { withTimezone: true, mode: 'date' } as const

export const run = pgTable(
    'run',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id').notNull(),
        projectId: uuid('project_id').notNull(),
        number: integer('number').notNull(),
        actionId: text('action_id').notNull(),
        releaseId: uuid('release_id').notNull(),
        environmentId: text('environment_id'),
        status: text('status').notNull(),
        lockKey: text('lock_key'),
        envKey: text('env_key'),
        envExclusive: boolean('env_exclusive').notNull().default(false),
        // Set by the statement that last wrote the row, so the side effects in the same atomic group
        // can tell whether it was their own write that won (.plan/10 §12.2).
        opToken: text('op_token'),
        actorId: text('actor_id').notNull(),
        source: text('source').notNull(),
        idempotencyKey: text('idempotency_key'),
        createdAt: timestamp('created_at', tz).notNull(),
        updatedAt: timestamp('updated_at', tz).notNull(),
        version: integer('version').notNull().default(1)
    },
    (t) => [
        check('run_status_check', runStatusCheck),
        check('run_source_check', runSourceCheck),
        uniqueIndex('run_project_number').on(t.projectId, t.number),
        uniqueIndex('run_org_idempotency').on(t.orgId, t.idempotencyKey),
        uniqueIndex('run_one_active_per_lock').on(t.lockKey).where(lockHoldingPredicate),
        index('run_env_active').on(t.envKey).where(envHoldingPredicate),
        index('run_project_recent').on(t.projectId, t.createdAt.desc())
    ]
)

export const job = pgTable(
    'job',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id'),
        type: text('type').notNull(),
        payload: jsonb('payload').notNull(),
        status: text('status').notNull().default('pending'),
        priority: smallint('priority').notNull().default(0),
        runAt: timestamp('run_at', tz).notNull(),
        attempts: integer('attempts').notNull().default(0),
        maxAttempts: integer('max_attempts').notNull().default(5),
        lockedBy: text('locked_by'),
        lockedUntil: timestamp('locked_until', tz),
        lastError: jsonb('last_error'),
        dedupeKey: text('dedupe_key'),
        createdAt: timestamp('created_at', tz).notNull(),
        updatedAt: timestamp('updated_at', tz).notNull(),
        finishedAt: timestamp('finished_at', tz)
    },
    (t) => [
        check('job_status_check', jobStatusCheck),
        uniqueIndex('job_dedupe_open').on(t.dedupeKey).where(jobOpenPredicate),
        index('job_ready').on(t.priority.desc(), t.runAt).where(sql`status = 'pending'`)
    ]
)
