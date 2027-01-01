// SPDX-License-Identifier: Apache-2.0
// Trying the routes of a draft (04 §13.2): where an event picked by hand would go. Nothing is posted or written.

import { type ProjectConfig, parseConfig } from '@grantgate/config-model'
import { type RouteTrial, TRIED_EVENTS, tryRoutes } from '@grantgate/core'
import { said, type Words } from '@grantgate/words'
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
import { filterReason } from './paging.ts'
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
    words: Words
}

/** The event asked of as the routes are read with it, or what of it the configuration does not have. */
function picked(
    config: ProjectConfig,
    { event, status, releaseType, environment, action }: Asked
): { trial: RouteTrial } | { wrong: Wrong[] } {
    const statuses: readonly string[] = TRIED_EVENTS[event]
    const onRun = event.startsWith('run.')
    const wrong: Wrong[] = []
    const no = (pointer: string, code: string, why: Pick<Wrong, 'message' | 'words'>) =>
        wrong.push({ pointer, code, ...why })
    /** That the configuration has no such thing, and which it has. */
    const absent = (
        kind: 'releaseType' | 'environment' | 'action',
        name: string,
        id: string,
        items: readonly { id: string }[]
    ) => {
        const ids = items.map((item) => item.id)
        const listed = ids.length ? `Name one of: ${ids.join(', ')}.` : 'It has none.'
        const message = `The configuration has no ${name} ${id}. ${listed}`

        return filterReason(message, (detail) =>
            ids.length
                ? said('route.test.absent', { params: { kind, id, ids }, detail })
                : said('route.test.absent_none', { params: { kind, id }, detail })
        )
    }
    const known = (items: readonly { id: string }[], id: string) => items.some((item) => item.id === id)

    if (status === undefined ? statuses.length > 1 : !statuses.includes(status)) {
        const message = `${event} is read with the status ${statuses.join(' or ')}.`
        no(
            '/status',
            'invalid',
            filterReason(message, (detail) =>
                said('route.test.status', { params: { event, statuses: [...statuses] }, detail })
            )
        )
    }
    if (!known(config.releaseTypes, releaseType)) {
        no('/releaseType', 'unknown', absent('releaseType', 'release type', releaseType, config.releaseTypes))
    }
    if (!onRun) {
        const none = (what: 'environment' | 'action') =>
            filterReason(`A release event has no ${what}: leave it out.`, (detail) =>
                said('route.test.not_of_release', { params: { what }, detail })
            )
        if (environment != null) no('/environment', 'invalid', none('environment'))
        if (action !== undefined) no('/action', 'invalid', none('action'))
    } else {
        if (environment != null && !known(config.environments, environment)) {
            no(
                '/environment',
                'unknown',
                absent('environment', 'environment', environment, config.environments)
            )
        }
        if (action !== undefined && !known(config.actions, action)) {
            no('/action', 'unknown', absent('action', 'action', action, config.actions))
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
    const title = 'Too many route tests'
    const later = (c: Context, answer: { title: string; detail: string; words: Words }, seconds: number) =>
        problem(c, { status: 429, code: 'rate_limited', ...answer }, { 'retry-after': String(seconds) })

    app.post('/:project/routes/test', describe(api.testRoutes, api.testRoutesBody))
    app.post(
        '/:project/routes/test',
        bodyLimit({
            maxSize: CONFIG_BODY_LIMIT,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    ...said('request.too_large.route_test', {
                        params: { kb: CONFIG_BODY_LIMIT / 1024 },
                        title: 'Body too large',
                        detail: `A route test can be at most ${CONFIG_BODY_LIMIT / 1024} KB.`
                    })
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
                    said('rate_limited.route_tests', {
                        params: { max: PER_MINUTE },
                        title,
                        detail: `You can send up to ${PER_MINUTE} route tests per minute. Wait a minute, then send this one again.`
                    }),
                    60
                )
            }
            const body = await readBody(c, api.testRoutesBody)
            const invalid = (detail: string, parts: Words[], errors: unknown) => {
                const heading = said('validation.failed.test', { title: 'The test is not valid' })

                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    title: heading.title,
                    detail,
                    words: { title: [heading.words], detail: parts },
                    errors
                })
            }

            if (!body.ok) {
                const how = said('validation.failed.route_test', {
                    detail: 'Send `event` and `releaseType`, and what else the event has.'
                })

                return invalid(how.detail, [how.words], body.issues)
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
                const { wrong } = asked
                const detail = wrong.map(({ message }) => message).join(' ')

                return invalid(
                    detail,
                    wrong.map(({ words }) => words),
                    wrong
                )
            }

            if (testing) {
                return later(
                    c,
                    said('rate_limited.route_test_running', {
                        title,
                        detail: 'Another route test is running. Send this one again in a few seconds.'
                    }),
                    5
                )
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
