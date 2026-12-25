// SPDX-License-Identifier: Apache-2.0
// What a server needs to run runs (09 §3, §7–§9): the `run.dispatch` and `run.reconcile` handlers, the
// reconciler's scan and what the run callbacks are answered from, in one place and by the process's role
// (D-09.1, D-09.33). main.ts does not call it yet: no server sends a run or takes a callback.

import { createRunTokens } from '@grantgate/auth'
import type { ConnectorModule } from '@grantgate/connector-sdk'
import type { CallbackPorts, Clock, IdGenerator } from '@grantgate/core'
import type { GuardedCallbackResultStore, Store } from '@grantgate/db'
import type { Config } from './config.ts'
import type { ConnectorRuntimeOptions } from './connector-runtime.ts'
import { logFields } from './error-text.ts'
import type { JobHandler } from './jobs.ts'
import { rateLimit } from './rate-limit.ts'
import { runDispatchHandler } from './run-dispatch-job.ts'
import { readResultMode } from './run-dispatch-snapshot.ts'
import { warnOfMismatch } from './run-mismatch.ts'
import { runReconcileHandler } from './run-reconcile-job.ts'
import { RUN_RECONCILE_JOB, runReconcileScan } from './run-reconcile-scan.ts'
import type { ScheduledTask } from './scheduler.ts'

export const RUN_DISPATCH_JOB = 'run.dispatch'

/** Lines a minute about callbacks whose token could not be checked, which anyone can bring about. */
export const UNCHECKED_LINES_PER_MINUTE = 60

export interface RunCompositionOptions {
    role: Config['GRANT_ROLE']
    store: Store & GuardedCallbackResultStore
    /** What connectors are given; its `baseUrl` is also where runs and their callbacks are found. */
    runtime: ConnectorRuntimeOptions
    /** The queue's clock. */
    clock: Clock
    ids: IdGenerator
    modules?: ReadonlyMap<string, ConnectorModule>
    log: { warn(fields: object, message: string): void; error(fields: object, message: string): void }
}

export interface RunComposition {
    /** For the job runner: none in a `web` process, which runs no jobs. */
    handlers: Record<string, JobHandler>
    /** For the scheduler: none in a `web` process. */
    tasks: ScheduledTask[]
    /** `createApp`'s `runs`: none in a `worker` process, which answers no API. */
    callbacks: CallbackPorts | undefined
}

export function composeRuns(options: RunCompositionOptions): RunComposition {
    const { role, store, runtime, clock, ids, modules, log } = options
    const tokens = createRunTokens()
    const work = role !== 'web'
    const unchecked = rateLimit({ max: UNCHECKED_LINES_PER_MINUTE, windowMs: 60_000, clock })
    const handlers: Record<string, JobHandler> = work
        ? {
              [RUN_DISPATCH_JOB]: runDispatchHandler({ store, runtime, tokens, clock, modules, log }),
              [RUN_RECONCILE_JOB]: runReconcileHandler({ store, runtime, clock, modules, log })
          }
        : {}

    return {
        handlers,
        tasks: work ? [runReconcileScan({ store, ids })] : [],
        callbacks:
            role === 'worker'
                ? undefined
                : {
                      results: store,
                      resultMode: ({ orgId, id }) => readResultMode(store, { orgId }, id),
                      tokens,
                      // The database's clock, by which the guarded writers judge a token's deadline.
                      clock: { now: () => store.databaseTime() },
                      // For the operator only: the caller has its own answer.
                      onResultIssue(issue) {
                          if (issue.kind === 'mismatch') return warnOfMismatch(log, issue)

                          const { kind, operation, runId } = issue
                          // While the database cannot be read, every request with a token of the right shape
                          // makes a line, good or not. Past a token check the limit per run bounds them.
                          const beforeToken = operation === 'authenticate'

                          if (beforeToken && !unchecked.take(operation)) return

                          log.warn(
                              {
                                  kind,
                                  operation,
                                  // As the caller sent it when the token was not checked yet: an id's length.
                                  runId: runId.slice(0, 36),
                                  ...('recorded' in issue && { recorded: issue.recorded }),
                                  ...('error' in issue && logFields(issue.error))
                              },
                              'a run callback may not have been recorded as it was sent'
                          )

                          if (beforeToken && unchecked.spent(operation)) {
                              log.warn(
                                  { kind, operation },
                                  'further run tokens that cannot be checked are not logged for a minute'
                              )
                          }
                      }
                  }
    }
}
