// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { createInvitationTokens } from './invitation-token.ts'

const key = (byte: number) => Buffer.alloc(32, byte).toString('base64')
const invited = { id: 'invitation', organizationId: 'organization', email: 'a@acme.test', role: 'member' }

describe('the token of an invitation link', () => {
    const tokens = createInvitationTokens([key(1), key(2)])
    const token = tokens.sign(invited)

    it('is for one invitation of one organization, to one address and for one role', () => {
        expect(tokens.matches(token, invited)).toBe(true)
        for (const other of [
            { id: 'x' },
            { organizationId: 'x' },
            { email: 'b@acme.test' },
            { role: 'admin' }
        ]) {
            expect(tokens.matches(token, { ...invited, ...other })).toBe(false)
        }
        expect(tokens.matches(`${token}=`, invited)).toBe(false)
        expect(tokens.matches('', invited)).toBe(false)
    })

    it('is signed by the first master key alone', () => {
        expect(createInvitationTokens([key(1)]).matches(token, invited)).toBe(true)
        expect(createInvitationTokens([key(3), key(1)]).matches(token, invited)).toBe(false)
    })
})
