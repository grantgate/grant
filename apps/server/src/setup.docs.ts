// SPDX-License-Identifier: Apache-2.0

import { anyObject, type RouteDoc } from './api-docs.ts'

export const setupState: RouteDoc = {
    id: 'getSetup',
    summary: 'Check a setup token, and say when it expires.',
    caller: 'setup',
    answers: { 200: anyObject }
}

export const completeSetup: RouteDoc = {
    id: 'completeSetup',
    summary: 'Create the first organization of a new instance.',
    caller: 'setupSignedIn',
    answers: { 201: anyObject }
}
