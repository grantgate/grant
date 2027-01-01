// SPDX-License-Identifier: Apache-2.0
// Trying the routes of a draft (04 §13.2): where an event picked by hand would go. Nothing is posted or written.

import { type ProjectConfig, parseConfig } from '@grantgate/config-model'
import { type RouteTrial, TRIED_EVENTS, tryRoutes } from '@grantgate/core'
import { said } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import {
    type ConfigToolPorts,
    configInvalid,
    configurableProject,
    INVALID,
    triedConfig
} from './config-tools.ts'
import { problem } from './problem.ts'
import { CONFIG_BODY_LIMIT } from './project-config.ts'
import { rateLimit } from './rate-limit.ts'
import * as api from './route-test.docs.ts'
import { pause } from './tag-test.ts'

const NO_DRAFT = 'Send the configuration to try as `document`, or open a draft first.'
/** A person's tests in a minute, to each server process. */
const PER_MINUTE = 30

export type RouteTestOptions = ConfigToolPorts

type Asked = z.infer<typeof api.testRoutesBody>

interface Wrong {
    pointer: string
    code: string
    message: string
}

/** The event asked of as the routes are read with it, or what of it the configuration does not have. */
function picked(
    config: ProjectConfig,
    { event, status, releaseType, environment, action }: Asked
): { trial: RouteTrial } | { wrong: Wrong[] } {
    const statuses: readonly string[] = TRIED_EVENTS[event]
    const onRun = event.startsWith('run.')
    const wrong: Wrong[] = []
    const no = (pointer: string, code: string, message: string) => wrong.push({ pointer, code, message })
    const listed = (items: readonly { id: string }[]) =>
        items.length ? `Name one of: ${items.map(({ id }) => id).join(', ')}.` : 'It has none.'
    const known = (items: readonly { id: string }[], id: string) => items.some((item) => item.id === id)

    if (status === undefined ? statuses.length > 1 : !statuses.includes(status)) {
        no('/status', 'invalid', `${event} is read with the status ${statuses.join(' or ')}.`)
    }
    if (!known(config.releaseTypes, releaseType)) {
        const message = `The configuration has no release type ${releaseType}. ${listed(config.releaseTypes)}`
        no('/releaseType', 'unknown', message)
    }
    if (!onRun) {
        const none = (what: string) => `A release event has no ${what}: leave it out.`
        if (environment != null) no('/environment', 'invalid', none('environment'))
        if (action !== undefined) no('/action', 'invalid', none('action'))
    } else {
        if (environment != null && !known(config.environments, environment)) {
            const message = `The configuration has no environment ${environment}. ${listed(config.environments)}`
            no('/environment', 'unknown', message)
        }
        if (action !== undefined && !known(config.actions, action)) {
            const message = `The configuration has no action ${action}. ${listed(config.actions)}`
            no('/action', 'unknown', message)
        }
    }
    if (wrong.length) return { wrong }

    return {
        trial: {
            event,
            status: status ?? (statuses[0] as string),
            releaseType,
            environmentId: environment ?? null,
            actionId: action ?? null
        }
    }
}

export function routeTestRoutes(ports: RouteTestOptions): Hono {
    const app = new Hono()
    const { store, clock } = ports
    const rate = rateLimit({ max: PER_MINUTE, windowMs: 60_000, clock })
    // Conditions run on this process's one thread: a second trial beside one would take as much of it again.
    // The worst of them hold it for 1 to 1.5 s, one at a time, which the rule tester allows too.
    let testing = false
    const later = (c: Context, detail: string, seconds: number) =>
        problem(
            c,
            { status: 429, code: 'rate_limited', title: 'Too many route tests', detail },
            { 'retry-after': String(seconds) }
        )

    app.post('/:project/routes/test', describe(api.testRoutes, api.testRoutesBody))
    app.post(
        '/:project/routes/test',
        bodyLimit({
            maxSize: CONFIG_BODY_LIMIT,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    title: 'Body too large',
                    detail: `A route test can be at most ${CONFIG_BODY_LIMIT / 1024} KB.`
                })
        }),
        async (c) => {
            c.header('cache-control', 'no-store')
            const configurable = () => configurableProject(c, ports, 'test its routes', 'routes')
            const before = await configurable()
            if (!before.ok) return before.response

            if (!rate.take(before.userId)) {
                return later(
                    c,
                    `You can send up to ${PER_MINUTE} route tests per minute. Wait a minute, then send this one again.`,
                    60
                )
            }
            const body = await readBody(c, api.testRoutesBody)
            const invalid = (detail: string, errors: Wrong[]) =>
                problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    title: 'The test is not valid',
                    detail,
                    errors
                })

            if (!body.ok) {
                return invalid('Send `event` and `releaseType`, and what else the event has.', body.issues)
            }
            // Asked again: a slow body leaves time to lose the role.
            const allowed = await configurable()
            if (!allowed.ok) return allowed.response
            let config: ProjectConfig
            let revisionId: string | null = null

            if (body.value.document) {
                const parsed = parseConfig(body.value.document)
                if (!parsed.config) {
                    return configInvalid(
                        c,
                        said('config.invalid.route_document', {
                            title: INVALID,
                            detail: 'The document cannot be read as a configuration, so no route was tried. Fix these errors first.'
                        }),
                        parsed.issues
                    )
                }
                config = parsed.config
            } else {
                const read = await triedConfig(c, store, allowed.project, 'draft', NO_DRAFT)
                if (!read.ok) return read.response
                ;({ config, revisionId } = read)
            }
            const asked = picked(config, body.value)

            if ('wrong' in asked) {
                return invalid(asked.wrong.map(({ message }) => message).join(' '), asked.wrong)
            }

            if (testing) {
                return later(c, 'Another route test is running. Send this one again in a few seconds.', 5)
            }
            testing = true

            try {
                await pause()
                const tried = tryRoutes(config, allowed.project, asked.trial, clock.now())

                return c.json({ revisionId, ...tried } satisfies z.infer<typeof api.routesTested>)
            } finally {
                testing = false
            }
        }
    )

    return app
}
