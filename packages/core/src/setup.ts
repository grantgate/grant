// SPDX-License-Identifier: Apache-2.0
// First-run setup (.plan/12 §3.1, D-12.24): a one-time `grant_setup_` token, printed once in the server log,
// lets the first person who signs in become instance admin and owner of the first organization. Nobody can
// take over a new instance just by reaching its URL first.

import type { Clock, IdGenerator, SetupRepository, SetupTokenRecord, SetupTokens } from './ports.ts'
import { hasHiddenChars } from './release-type.ts'

/** 24 hours from when the server started (12 §3.1). */
export const SETUP_TOKEN_TTL_MS = 24 * 60 * 60 * 1000

export const ORGANIZATION_NAME_MAX = 100
/** Lowercase letters, digits and single hyphens, as in a URL: `acme`, `acme-platform`. */
export const ORGANIZATION_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const ORGANIZATION_SLUG_MAX = 48

export interface SetupPorts {
    setup: SetupRepository
    tokens: SetupTokens
    clock: Clock
}

export interface SetupError {
    code:
        | 'setup.completed'
        | 'setup.invalid_token'
        | 'setup.invalid_organization'
        | 'setup.passkey_required'
        | 'setup.slug_taken'
    status: 401 | 404 | 409 | 422
    message: string
    hint?: string
    details?: unknown
}

export type StartSetupResult =
    | { state: 'completed' }
    /** The token to print once: only its hash is stored. */
    | { state: 'pending'; token: string; expiresAt: Date }

/**
 * At server start, while setup has not completed: a new token joins those of other replicas, so each
 * replica's link works until it expires (D-12.24). `preset` (GRANT_SETUP_TOKEN) is used instead of a random
 * one, for automation; every replica then stores the same one.
 */
export async function startSetup(ports: SetupPorts, preset?: string): Promise<StartSetupResult> {
    const state = await ports.setup.getSetupState()

    if (state.completed) {
        return { state: 'completed' }
    }

    if (preset !== undefined && !ports.tokens.isWellFormed(preset)) {
        throw new Error(
            'GRANT_SETUP_TOKEN is not a valid setup token: it must be grant_setup_ followed by 49 letters and digits with a correct checksum. Leave it unset to have one generated.'
        )
    }

    const { token, hash } =
        preset === undefined
            ? await ports.tokens.issue()
            : { token: preset, hash: await ports.tokens.hash(preset) }
    const createdAt = ports.clock.now()
    const expiresAt = new Date(createdAt.getTime() + SETUP_TOKEN_TTL_MS)

    if (!(await ports.setup.saveSetupToken({ hash, createdAt, expiresAt }))) {
        return { state: 'completed' }
    }

    return { state: 'pending', token, expiresAt }
}

const completedError: SetupError = {
    code: 'setup.completed',
    status: 404,
    message: 'This instance is already set up.',
    hint: 'Sign in instead.'
}

const invalidTokenError: SetupError = {
    code: 'setup.invalid_token',
    status: 401,
    message: 'The setup token is not valid: it is mistyped or expired.',
    hint: 'Open the setup link the server printed on standard output in the last 24 hours, or, if GRANT_SETUP_TOKEN is set, put its value after #token= in the link. Without GRANT_SETUP_TOKEN, restarting the server prints a new link.'
}

/** The token can finish setup now. Says the same for a wrong, an expired and a replaced token. */
export async function checkSetupToken(
    ports: SetupPorts,
    token: string
): Promise<{ ok: true; expiresAt: Date } | { ok: false; error: SetupError }> {
    const state = await ports.setup.getSetupState()

    if (state.completed) {
        return { ok: false, error: completedError }
    }

    const now = ports.clock.now().getTime()
    let found: SetupTokenRecord | undefined

    // Every stored token is checked, matching or not, and once with none stored: the time taken does not
    // say which one matched or whether any is stored.
    for (const stored of state.tokens.length > 0 ? state.tokens : [undefined]) {
        const matches = await ports.tokens.verify(token, stored?.hash ?? '')

        if (stored && matches && stored.expiresAt.getTime() > now) {
            found = stored
        }
    }

    return found ? { ok: true, expiresAt: found.expiresAt } : { ok: false, error: invalidTokenError }
}

export interface CompleteSetupInput {
    token: string
    /** The signed-in user. */
    userId: string
    /** Passkeys are on and the user has none yet: setup asks for one first (D-12.24). */
    passkeyMissing: boolean
    organization: { name: string; slug: string }
}

/** Checks what the person entered for the first organization; the issues name each field. */
export function organizationIssues(organization: { name: unknown; slug: unknown }) {
    const issues: Array<{ field: 'name' | 'slug'; message: string }> = []
    const name = typeof organization.name === 'string' ? organization.name.trim() : ''
    const slug = typeof organization.slug === 'string' ? organization.slug : ''

    if (name === '' || name.length > ORGANIZATION_NAME_MAX || hasHiddenChars(name)) {
        issues.push({
            field: 'name',
            message: `The name must be 1 to ${ORGANIZATION_NAME_MAX} characters, without control or invisible formatting characters.`
        })
    }

    if (slug.length > ORGANIZATION_SLUG_MAX || !ORGANIZATION_SLUG.test(slug)) {
        issues.push({
            field: 'slug',
            message: `The URL name must be 1 to ${ORGANIZATION_SLUG_MAX} lowercase letters, digits and single hyphens, such as acme-platform.`
        })
    }

    return { name, slug, issues }
}

export async function completeSetup(
    ports: SetupPorts & { ids: IdGenerator },
    input: CompleteSetupInput
): Promise<{ ok: true; organizationId: string } | { ok: false; error: SetupError }> {
    const checked = await checkSetupToken(ports, input.token)

    if (!checked.ok) {
        return checked
    }

    const { name, slug, issues } = organizationIssues(input.organization)

    if (issues.length > 0) {
        return {
            ok: false,
            error: {
                code: 'setup.invalid_organization',
                status: 422,
                message: issues.map((issue) => issue.message).join(' '),
                hint: 'Fix the organization name and URL name, then finish setup.',
                details: { issues }
            }
        }
    }

    if (input.passkeyMissing) {
        return {
            ok: false,
            error: {
                code: 'setup.passkey_required',
                status: 409,
                message: 'Add a passkey to your account before you finish setup.',
                hint: 'The instance admin needs a second way to prove who they are. Add a passkey on this device, then finish setup.'
            }
        }
    }

    const organizationId = ports.ids.next()
    const result = await ports.setup.completeSetup({
        tokenHash: await ports.tokens.hash(input.token),
        now: ports.clock.now(),
        userId: input.userId,
        organization: { id: organizationId, name, slug },
        memberId: ports.ids.next()
    })

    if (result === 'completed') {
        return { ok: true, organizationId }
    }

    if (result === 'slug_taken') {
        return {
            ok: false,
            error: {
                code: 'setup.slug_taken',
                status: 409,
                message: `An organization already uses the URL name ${slug}.`,
                hint: 'Choose another URL name.'
            }
        }
    }

    // Another request finished setup with this token first, or it expired meanwhile.
    const state = await ports.setup.getSetupState()

    return { ok: false, error: state.completed ? completedError : invalidTokenError }
}
