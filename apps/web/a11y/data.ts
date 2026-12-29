// SPDX-License-Identifier: Apache-2.0
// What every area of the check shares: one organization, one project, two people. All of it is made up.

import { permissionsOfOrgRole } from '../../../packages/auth/src/rbac.ts'
import type { State } from './area.ts'

/** The time the browser is given, so that what is checked does not change with the day. */
export const AT = '2026-12-11T09:00:00.000Z'
/** Later than that, for what has not run out. */
export const LATER = '2027-03-09T09:00:00.000Z'
export const HTTP = '11111111-1111-4111-8111-111111111111'
export const CHAT = '33333333-3333-4333-8333-333333333333'

export const project = { id: 'p-1', slug: 'shop', name: 'Shop' }
export const organization = { id: 'o-1', name: 'Acme', slug: 'acme' }

const person = (id: string, name: string, role: 'owner' | 'member') => ({
    id,
    name,
    email: `${name.split(' ')[0]?.toLowerCase()}@acme.test`,
    role
})

/** Who is signed in: an owner, or where a page may only be read, a member who holds no role here. */
export const signedIn = (state: State) =>
    state.readOnly ? person('u-dana', 'Dana Reyes', 'member') : person('u-alice', 'Alice Moreau', 'owner')

export const organizationPermissions = (state: State) => [...permissionsOfOrgRole(signedIn(state).role)]
