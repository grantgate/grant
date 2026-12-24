// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { safeLogLine } from './safe-log.ts'

const UNKNOWN =
    'Better Auth logged a message that Grant does not repeat, because it can quote request or database values'
const SECRET = 'bound-secret@acme.test'
const JOIN = 'Failed to query fallback join for model auth_user'
const LOGOUT = 'Failed to create logout URL for provider'
const context = { providers: new Set(['github', 'oidc']), origin: 'https://grant.test', callback: 'oidc' }

describe('safeLogLine', () => {
    it.each([
        ['Failed to parse state', 'Failed to parse state'],
        ['Failed to create provider logout URL', 'Failed to create provider logout URL'],
        ['unable_to_create_user', 'unable_to_create_user'],
        [`Discovery fetch failed for "oidc": Error: ${SECRET}`, 'Discovery fetch failed for "oidc"'],
        [
            'Provider "oidc": requires verified ID tokens, but discovery did not provide them.',
            'Provider "oidc": requires verified ID tokens'
        ],
        [
            'Provider "oidc": discovery left no usable authorization endpoint or token exchange. Skipped.',
            'Provider "oidc": discovery left no usable authorization endpoint or token exchange'
        ],
        [`Provider "oidc": invalid jwks_uri "${SECRET}" in a document.`, 'Provider "oidc": invalid jwks_uri'],
        [
            'Generic OAuth provider "oidc" did not return an email. Either request the scope.',
            'Generic OAuth provider "oidc" did not return an email'
        ],
        [`${LOGOUT} "oidc"`, `${LOGOUT} "oidc"`],
        [`${LOGOUT} "${SECRET}"`, UNKNOWN],
        [`Discovery fetch failed for "${SECRET}": x`, UNKNOWN],
        [`${JOIN}:`, JOIN],
        [`Failed to query fallback join for model ${SECRET}:`, UNKNOWN],
        [`Email and password is not enabled. ${SECRET}`, 'Email and password is not enabled'],
        [
            `Invalid origin: https://evil.test/${SECRET}`,
            'Invalid origin: requests must come from https://grant.test, the origin of GRANT_BASE_URL'
        ],
        [`Invalid callbackURL: https://evil.test/?token=${SECRET}`, 'Invalid callbackURL'],
        [`Failed to parse state: ${SECRET}`, UNKNOWN],
        [`no such table: ${SECRET}`, UNKNOWN],
        ['TypeError', UNKNOWN],
        ['', UNKNOWN]
    ])('keeps only what is known to be fixed or configuration: %j', (message, text) => {
        expect(safeLogLine(message, [], context)).toEqual([text])
    })

    const unreadable = Object.defineProperty({}, 'status', {
        get: () => {
            throw new Error(SECRET)
        }
    })

    it.each([
        [
            'both',
            { status: 401, error: 'invalid_client', error_description: SECRET },
            ', HTTP 401, invalid_client'
        ],
        ["GitHub's, no status", { error: 'incorrect_client_credentials' }, ', incorrect_client_credentials'],
        ['a code of its own', { status: 400, error: SECRET, error_description: SECRET }, ', HTTP 400'],
        ['other fields', { error_uri: SECRET, message: SECRET, statusText: SECRET }, ''],
        ['a status that is no number', { status: SECRET, error: [SECRET] }, ''],
        ['a field that cannot be read', unreadable, ''],
        ['nothing', undefined, '']
    ])("summarizes the token endpoint's answer: %s", (_, answer, facts) => {
        for (const text of ['Failed to validate authorization code', 'GitHub OAuth token exchange failed:']) {
            expect(safeLogLine(text, [answer], context)).toEqual([`${text} (provider "oidc"${facts})`])
        }
    })

    it.each([undefined, SECRET])('says when the provider is not known: %j', (callback) => {
        expect(safeLogLine('Failed to validate authorization code', [], { ...context, callback })).toEqual([
            'Failed to validate authorization code (provider not known)'
        ])
    })

    it('hands on the errors, wherever they came, and no other value', () => {
        const [first, second, third] = [new Error(SECRET), new TypeError(SECRET), new RangeError(SECRET)]
        const details = [{ providerId: SECRET, error: second }, SECRET, null, third]

        expect(safeLogLine(first, details, context)).toEqual([UNKNOWN, first, second, third])
        expect(
            safeLogLine('OAuth issuer mismatch', [{ received: SECRET }, { error: SECRET }], context)
        ).toEqual(['OAuth issuer mismatch'])
    })
})
