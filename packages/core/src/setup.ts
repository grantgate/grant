// SPDX-License-Identifier: Apache-2.0
// First-run setup (.plan/12 §3.1, D-12.24): a one-time `grant_setup_` token, printed once in the server log,
// lets the first person who signs in become instance admin and owner of the first organization. Nobody can
// take over a new instance just by reaching its URL first.

import { said, type Words } from '@grantgate/words'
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
    title: string
    message: string
    hint?: string
    /** Names the title, the message and the hint, so that a page can say them in another language. */
    words?: Words
    details?: unknown
}

/** A refusal with its sentences, given as a page's answer names them. */
function refusal(
    code: SetupError['code'],
    status: SetupError['status'],
    { title, detail, hint, words }: { title: string; detail: string; hint: string; words: Words }
): SetupError {
    return { code, status, title, message: detail, hint, words }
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

const completedError = refusal(
    'setup.completed',
    404,
    said('setup.completed', {
        title: 'Already set up',
        detail: 'This instance is already set up.',
        hint: 'Sign in instead.'
    })
)

const INVALID_TOKEN = 'Setup token not valid'

const invalidTokenError = refusal(
    'setup.invalid_token',
    401,
    said('setup.invalid_token.expired', {
        title: INVALID_TOKEN,
        detail: 'The setup token is not valid: it is mistyped or expired.',
        hint: 'Open the setup link the server printed on standard output in the last 24 hours, or, if GRANT_SETUP_TOKEN is set, put its value after #token= in the link. Without GRANT_SETUP_TOKEN, restarting the server prints a new link.'
    })
)

/** The refusal of a request with no setup token at all. */
export const missingSetupTokenError = refusal(
    'setup.invalid_token',
    401,
    said('setup.invalid_token.missing', {
        title: INVALID_TOKEN,
        detail: 'Send the setup token as "Authorization: Bearer grant_setup_…".',
        hint: 'Open the setup URL from the server log.'
    })
)

/** The refusal of what was entered for the organization: one sentence for each field that is wrong. */
function organizationError(issues: ReturnType<typeof organizationIssues>['issues']): SetupError {
    const text = {
        title: 'Organization not valid',
        detail: issues.map((issue) => issue.message).join(' '),
        hint: 'Fix the organization name and URL name, then finish setup.'
    }
    const [first, second] = issues.map((issue) => issue.field)
    const named = second
        ? said('setup.invalid_organization.both', {
              ...text,
              params: { nameMax: ORGANIZATION_NAME_MAX, slugMax: ORGANIZATION_SLUG_MAX }
          })
        : first === 'name'
          ? said('setup.invalid_organization.name', { ...text, params: { max: ORGANIZATION_NAME_MAX } })
          : said('setup.invalid_organization.slug', { ...text, params: { max: ORGANIZATION_SLUG_MAX } })

    return { ...refusal('setup.invalid_organization', 422, named), details: { issues } }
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
        return { ok: false, error: organizationError(issues) }
    }

    if (input.passkeyMissing) {
        const named = said('setup.passkey_required', {
            title: 'Passkey required',
            detail: 'Add a passkey to your account before you finish setup.',
            hint: 'The instance admin needs a second way to prove who they are. Add a passkey on this device, then finish setup.'
        })

        return { ok: false, error: refusal('setup.passkey_required', 409, named) }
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
        const named = said('setup.slug_taken', {
            params: { slug },
            title: 'URL name taken',
            detail: `An organization already uses the URL name ${slug}.`,
            hint: 'Choose another URL name.'
        })

        return { ok: false, error: refusal('setup.slug_taken', 409, named) }
    }

    // Another request finished setup with this token first, or it expired meanwhile.
    const state = await ports.setup.getSetupState()

    return { ok: false, error: state.completed ? completedError : invalidTokenError }
}
