// SPDX-License-Identifier: Apache-2.0

import { anyObject, paging, type RouteDoc } from './api-docs.ts'

export const list: RouteDoc = {
    id: 'listTokens',
    summary: 'API tokens, without their secrets.',
    caller: 'member',
    answers: { 200: anyObject },
    query: [{ name: 'project', description: 'The id or slug of a project.' }, ...paging]
}

export const create: RouteDoc = {
    id: 'createToken',
    summary: 'Create a project CI token, shown once.',
    caller: 'member',
    answers: { 201: anyObject }
}

export const revoke: RouteDoc = {
    id: 'revokeToken',
    summary: 'Revoke a token.',
    caller: 'member',
    answers: { 204: null }
}
