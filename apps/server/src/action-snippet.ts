// SPDX-License-Identifier: Apache-2.0
// The snippet of an action (.plan/09 §13.3, 11 §17.5): what to add to a repository so that the action can be
// run, written by its connector from the names in the action's settings. No secret or value goes into it.
// Nothing is written here, and no provider is asked.

import { resultModeOf } from '@grantgate/config-model'
import type { SnippetInput } from '@grantgate/connector-sdk'
import { type ExecutorChecks, executorIssues } from '@grantgate/core'
import { Hono } from 'hono'
import type { z } from 'zod'
import * as api from './action-snippet.docs.ts'
import { describe } from './api-docs.ts'
import {
    type ConfigToolPorts,
    configInvalid,
    configurableProject,
    TRIED_CONFIGS,
    triedConfig
} from './config-tools.ts'
import type { ExecutorSnippets } from './connectors.ts'
import { problem } from './problem.ts'

/** A mapped value that is the release's tag and nothing else. */
const THE_TAG = /^\{\{\s*release\.tag\s*\}\}$/

export interface SnippetRouteOptions extends ConfigToolPorts {
    snippets: ExecutorSnippets
    checks: ExecutorChecks
}

export function snippetRoutes(ports: SnippetRouteOptions): Hono {
    const app = new Hono()

    app.get('/:project/actions/:actionId/snippet', describe(api.actionSnippet))
    app.get('/:project/actions/:actionId/snippet', async (c) => {
        c.header('cache-control', 'no-store')
        const allowed = await configurableProject(c, ports, 'read its workflow snippets', 'snippets')
        if (!allowed.ok) return allowed.response
        const { project } = allowed
        const asked = c.req.query('config') ?? 'draft'
        const which = TRIED_CONFIGS.find((each) => each === asked)

        if (!which) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'No such configuration',
                detail: 'Set config to draft or published, or leave it out for the draft.'
            })
        }
        const read = await triedConfig(c, ports.store, project, which)
        if (!read.ok) return read.response
        const actionId = c.req.param('actionId')
        const index = read.config.actions.findIndex(({ id }) => id === actionId)
        const action = read.config.actions[index]

        if (!action) {
            return problem(c, {
                status: 404,
                code: 'not_found',
                title: 'Action not found',
                detail: `${which === 'draft' ? 'The draft' : 'The published configuration'} of project ${project.slug} has no action ${actionId}.`
            })
        }
        const write = ports.snippets.get(action.executor.kind)

        if (!write) {
            return problem(c, {
                status: 422,
                code: 'snippet.unavailable',
                title: 'No snippet for this action',
                detail: `Action ${action.id} runs as ${action.executor.kind}, which Grant writes no snippet for. Only actions that start a workflow have one.`
            })
        }
        // The names go into the file as they are: what publish refuses in them would break it, or add to it.
        const names = executorIssues(read.config, ports.checks, []).filter(
            ({ severity, pointer }) =>
                severity === 'error' && pointer[1] === index && pointer[2] === 'mapping'
        )

        if (names.length > 0) {
            return configInvalid(
                c,
                `The snippet of action ${action.id} cannot be written until its input names are fixed.`,
                names
            )
        }
        const { language, title, content, notes } = write({
            action: { id: action.id, label: action.label },
            project: { slug: project.slug },
            config: action.executor.config,
            mappingKeys: Object.keys(action.mapping),
            tagKey: Object.entries(action.mapping).find(
                ([, value]) => typeof value === 'string' && THE_TAG.test(value)
            )?.[0],
            // Every kind has a mode of its own, which the type of the table cannot say.
            resultMode: resultModeOf(action) as SnippetInput['resultMode']
        })

        return c.json({
            config: which,
            revisionId: read.revisionId,
            language,
            title,
            content,
            notes
        } satisfies z.infer<typeof api.snippet>)
    })

    return app
}
