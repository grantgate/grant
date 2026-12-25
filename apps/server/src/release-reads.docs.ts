// SPDX-License-Identifier: Apache-2.0

import { anyObject, paging, type RouteDoc } from './api-docs.ts'

export const listReleases: RouteDoc = {
    id: 'listReleases',
    summary: "A project's releases, newest first.",
    caller: 'member',
    answers: { 200: anyObject },
    query: [
        { name: 'type', description: 'The id of a release type.' },
        { name: 'status', description: 'One or more release statuses, separated by commas.' },
        { name: 'q', description: 'Text to search for.' },
        ...paging
    ]
}

export const release: RouteDoc = {
    id: 'getRelease',
    summary: 'One release and what happened to it.',
    caller: 'member',
    answers: { 200: anyObject }
}
