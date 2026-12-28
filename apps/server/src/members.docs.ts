// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

const member = z.strictObject({
    id: z.string(),
    userId: z.string(),
    name: z.string(),
    email: z.string(),
    role: z.string()
})

export const members = z.strictObject({ items: z.array(member) })

export const list: RouteDoc = {
    id: 'listMembers',
    summary: 'Who is in the organization, the earliest first: for its owners and admins.',
    caller: 'member',
    answers: { 200: members },
    errors: { 403: ['auth.forbidden'] }
}
