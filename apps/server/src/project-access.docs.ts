// SPDX-License-Identifier: Apache-2.0

import { anyObject, type RouteDoc } from './api-docs.ts'

export const myAccess: RouteDoc = {
    id: 'getMyProjectAccess',
    summary: 'Your roles and permissions in a project.',
    caller: 'member',
    answers: { 200: anyObject }
}

export const listAccess: RouteDoc = {
    id: 'listProjectAccess',
    summary: 'Who holds which roles in a project.',
    caller: 'member',
    answers: { 200: anyObject }
}

export const grantAccess: RouteDoc = {
    id: 'grantProjectAccess',
    summary: 'Set the roles a person holds in a project.',
    caller: 'member',
    answers: { 200: anyObject }
}

export const revokeAccess: RouteDoc = {
    id: 'revokeProjectAccess',
    summary: 'Take away the roles a person holds in a project.',
    caller: 'member',
    answers: { 204: null }
}
