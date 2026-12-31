// SPDX-License-Identifier: Apache-2.0
// What an action would do for a release, without doing it (US-024, 09 §13.3): the checks a run start and its
// send make, told of the person asking, and the request its executor would send, its secrets masked. Nothing
// is written or sent: the connector is given a context that can reach no provider and opens no secret, and no
// name is looked up. Nothing of the request is logged.

import { ORG_ROLES, permissionsOfOrgRole } from '@grantgate/auth'
import { parseDuration, resultModeOf } from '@grantgate/config-model'
import { calendarAt, DEFAULT_RUN_TIMEOUT_MS, type ReleaseRecord } from '@grantgate/core'
import type { ReleaseStore, RunReadStore } from '@grantgate/db'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { CHECKS_PER_MINUTE, tooManyChecks } from './check-limit.ts'
import { type ConfigToolPorts, configInvalid, configurableProject, triedConfig } from './config-tools.ts'
import * as api from './dry-run.docs.ts'
import {
    type Check,
    type CheckPorts,
    draftErrors,
    judge,
    judgeConfiguration,
    judgeSend,
    type Say,
    type Tried
} from './dry-run-checks.ts'
import { noRequest, type Previewed, type PreviewPorts, requestOf } from './dry-run-request.ts'
import { sampleRelease } from './dry-run-sample.ts'
import { problem } from './problem.ts'
import { type RateLimit, rateLimit } from './rate-limit.ts'
import type { DispatchFacts } from './run-dispatch-request.ts'
import { liveRoles, projectRolesOf } from './run-shared.ts'

/** As many as a run request is large (09 §13.4). */
const MAX_BODY = 64 * 1024
/** A person's previews of what is published in a minute, to each server process. */
const PER_MINUTE = 30
/**
 * All that a person may ask of this in a minute, refused calls too, counted before the body says which of the
 * two limits is meant: room for both in full, and as much again.
 */
const ASKS_PER_MINUTE = 2 * (PER_MINUTE + CHECKS_PER_MINUTE)

export interface DryRunOptions extends ConfigToolPorts, Omit<PreviewPorts, 'store' | 'clock'> {
    store: ConfigToolPorts['store'] &
        CheckPorts['store'] &
        Pick<ReleaseStore, 'getRelease'> &
        Pick<RunReadStore, 'listDeploymentRuns'>
    /** A person's checks, which trying the draft takes one of. */
    checks: RateLimit
}

type Asked = z.infer<typeof api.dryRunBody>
type Answer = z.infer<typeof api.dryRun>

export function dryRunRoutes(ports: DryRunOptions): Hono {
    const app = new Hono()
    const { store, clock } = ports
    const configurable = (c: Context) => configurableProject(c, ports, 'try its actions')
    const asks = rateLimit({ max: ASKS_PER_MINUTE, windowMs: 60_000, clock })
    const previews = rateLimit({ max: PER_MINUTE, windowMs: 60_000, clock })
    const limited = (c: Context, title: string, detail: string) =>
        problem(c, { status: 429, code: 'rate_limited', title, detail }, { 'retry-after': '60' })
    const notFound = (c: Context, title: string, detail: string) =>
        problem(c, { status: 404, code: 'not_found', title, detail })

    app.post('/:project/actions/:actionId/dry-run', describe(api.dryRunAction, api.dryRunBody))
    app.post(
        '/:project/actions/:actionId/dry-run',
        bodyLimit({
            maxSize: MAX_BODY,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    title: 'Body too large',
                    detail: `Send at most ${MAX_BODY / 1024} KB of inputs and sample fields.`
                })
        }),
        async (c) => {
            c.header('cache-control', 'no-store')
            const before = await configurable(c)
            if (!before.ok) return before.response

            if (!asks.take(before.userId)) {
                return limited(
                    c,
                    'Too many tries',
                    `You can ask to try an action ${ASKS_PER_MINUTE} times a minute, refused calls too. Wait a minute, then try again.`
                )
            }
            const body = await readBody(c, api.dryRunBody)

            if (!body.ok) {
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    title: 'The request is not valid',
                    detail: 'Send {"release": {"id": "…"}} or {"sample": {"tag": "v1.2.3"}}, and what the action takes.',
                    errors: body.issues
                })
            }

            // Asked again: a slow body leaves time to lose the role.
            const allowed = await configurable(c)
            if (!allowed.ok) return allowed.response
            const { project, userId, userName } = allowed
            const asked = body.value
            const which = asked.config ?? ((await store.getOpenRevision(project.id)) ? 'draft' : 'published')

            if (which === 'published' && !previews.take(userId)) {
                return limited(
                    c,
                    'Too many previews',
                    `You can try what is published ${PER_MINUTE} times a minute. Wait a minute, then try again.`
                )
            }
            const read = await triedConfig(c, store, project, which)
            if (!read.ok) return read.response
            const { config, revisionId, revision } = read
            const action = config.actions.find(({ id }) => id === c.req.param('actionId'))
            const environment = config.environments.find(({ id }) => id === asked.environment) ?? null

            if (!action || (asked.environment !== null && !environment)) {
                return notFound(
                    c,
                    'Action or environment not found',
                    `The ${which === 'draft' ? 'draft' : 'published configuration'} of project ${project.slug} has no such action or environment.`
                )
            }

            // Trying the draft checks it, which counts with the person's other checks and not as a preview.
            if (which === 'draft' && !ports.checks.take(userId)) return tooManyChecks(c)
            const scope = { orgId: project.orgId }
            const now = clock.now()
            const errors = which === 'draft' ? await draftErrors(revision, project, now, ports) : []
            const tooLarge = errors.find(({ code }) => code === 'CFG-409')

            // It can't be published, and to try it would compile the patterns that were left out.
            if (tooLarge) {
                return configInvalid(
                    c,
                    'The patterns of the draft are over what a configuration may have, so nothing was tried against it. Correct this first.',
                    [tooLarge]
                )
            }
            const [member] = await store.listApprovalCandidates(scope, project.id, now, userId)
            const orgRole = member?.orgRole ?? ''
            const held = member ? liveRoles(member, now) : []
            const roles = projectRolesOf(held, permissionsOfOrgRole(orgRole).has('org.manage'))
            const person: DispatchFacts['actor'] = {
                id: userId,
                name: userName,
                email: member?.verifiedEmail ?? null,
                orgRole:
                    ORG_ROLES.find((role) => orgRole.split(',').some((each) => each.trim() === role)) ?? null,
                roles
            }
            let release: ReleaseRecord
            const warnings: string[] = []

            if (asked.release) {
                const found = await store.getRelease(scope, asked.release.id)

                // Another project's release is not told apart from none at all.
                if (found?.projectId !== project.id) {
                    return notFound(c, 'Release not found', `Project ${project.slug} has no such release.`)
                }
                release = found
            } else {
                const made = await sampleRelease(asked.sample as NonNullable<Asked['sample']>, {
                    orgId: project.orgId,
                    projectId: project.id,
                    revisionId,
                    releaseTypes: config.releaseTypes,
                    actor: `user:${userId}`,
                    clock
                })

                if (!made.ok) {
                    const { code, message, hint } = made.error

                    return problem(c, {
                        status: 422,
                        code,
                        title: 'The sample is not a release',
                        detail: hint ? `${message} ${hint}` : message
                    })
                }
                release = made.release
                warnings.push(...made.warnings.map(({ message }) => message))
            }

            // A made-up release has not been anywhere.
            const deploymentRuns = asked.release
                ? await store.listDeploymentRuns(scope, project.id, [release.id])
                : []
            const tried: Tried = {
                project,
                config,
                action,
                environment,
                release,
                deploymentRuns,
                sample: !asked.release,
                person,
                orgRole,
                projectRoles: held,
                asked,
                now
            }
            const checks: Check[] = []
            const say: Say = (check, outcome, message) => checks.push({ check, outcome, message })
            const calendar = calendarAt(environment, now, config.project.timezone)
            let sent: Previewed
            let built = false

            if (project.archived) {
                say('project', 'blocks', 'This project is archived, so nothing can be run in it.')
            }
            judgeConfiguration(which, revision, tried, errors, say)

            if (calendar.kind === 'unavailable') {
                // visibleWhen, rules and templates would have no facts to read.
                say('calendar', 'blocks', 'The calendar of the environment cannot be read.')
                sent = noRequest('Correct the calendar of the environment first.')
            } else {
                const { inputs, untold, approvals } = await judge(tried, calendar.state, ports, say)

                built = inputs !== undefined
                sent = inputs
                    ? await requestOf(
                          { ...tried, calendar: calendar.state, inputs, reason: asked.reason, approvals },
                          ports
                      )
                    : noRequest(
                          untold
                              ? 'No request is shown, as whether an input is shown cannot be told. The inputs check says why.'
                              : 'Correct the inputs first.'
                      )
            }
            await judgeSend(tried, sent, built, ports, say)
            // Said as checks above.
            const { blocked: _, ...answered } = sent

            return c.json({
                sent: false,
                configuration: { config: which, revisionId },
                release: {
                    id: asked.release ? release.id : null,
                    tag: release.tag,
                    type: release.releaseTypeId,
                    status: release.status
                },
                checks,
                ...answered,
                notes: [...warnings, ...sent.notes],
                result: {
                    mode: resultModeOf(action) as string,
                    timeoutMs: parseDuration(action.result.timeout) ?? DEFAULT_RUN_TIMEOUT_MS
                }
            } satisfies Answer)
        }
    )

    return app
}
