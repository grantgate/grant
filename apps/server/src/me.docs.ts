// SPDX-License-Identifier: Apache-2.0

import { anyObject, type RouteDoc } from './api-docs.ts'

export const me: RouteDoc = {
    id: 'getMe',
    summary: 'Who is signed in, their organizations and what they may do.',
    caller: 'session',
    answers: { 200: anyObject }
}

export const chooseOrganization: RouteDoc = {
    id: 'chooseOrganization',
    summary: 'Choose the organization to work in.',
    caller: 'session',
    answers: { 200: anyObject }
}
