// SPDX-License-Identifier: Apache-2.0

import { anyObject, type RouteDoc } from './api-docs.ts'

export const announce: RouteDoc = {
    id: 'announceRelease',
    summary: 'Announce a release from CI. Sending it again changes nothing.',
    caller: 'ciToken',
    answers: { 200: anyObject, 201: anyObject }
}
