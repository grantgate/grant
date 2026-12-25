// SPDX-License-Identifier: Apache-2.0

import { anyObject, paging, type RouteDoc } from './api-docs.ts'
import { MAX_LIMIT } from './paging.ts'

export const listRuns: RouteDoc = {
    id: 'listRuns',
    summary: "A project's runs, or those of every project that wait for approval, newest first.",
    caller: 'member',
    answers: { 200: anyObject },
    query: [
        {
            name: 'projectId',
            description:
                "The id or slug of a project. Required, except with status=awaiting_approval, which lists every project's waiting runs."
        },
        { name: 'status', description: 'One or more run statuses, separated by commas.' },
        { name: 'actionId', description: 'The id of an action of the project. Needs projectId.' },
        { name: 'environmentId', description: 'The id of an environment of the project. Needs projectId.' },
        ...paging
    ]
}

export const getRun: RouteDoc = {
    id: 'getRun',
    summary: 'One run, with its approval and its latest events.',
    caller: 'member',
    answers: { 200: anyObject }
}

export const getProjectRun: RouteDoc = {
    id: 'getProjectRun',
    summary: 'One run by its number in its project, with its approval and its latest events.',
    caller: 'member',
    answers: { 200: anyObject }
}

export const listRunEvents: RouteDoc = {
    id: 'listRunEvents',
    summary: "A run's events, oldest first: the latest ones, or those after one you have.",
    caller: 'member',
    answers: { 200: anyObject },
    query: [
        {
            name: 'after',
            description:
                'The id of an event, or 0, to page through the history: answers those after it, with newerEvents. Without it, the latest ones, with olderEvents.'
        },
        {
            name: 'limit',
            description: 'How many events to answer with; 50 when not given.',
            schema: { type: 'integer', minimum: 1, maximum: MAX_LIMIT }
        }
    ]
}
