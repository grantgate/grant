// SPDX-License-Identifier: Apache-2.0
// What of a Better Auth log call may be written (13). It passes errors, their messages and request values
// the same way as its own text, so only the texts known here are repeated. After an upgrade, a text that
// is new or has changed is written as UNKNOWN until it is added.

const UNKNOWN =
    'Better Auth logged a message that Grant does not repeat, because it can quote request or database values'

const TEXTS: ReadonlySet<string> = new Set([
    '[Adapter Factory] Failed to convert string to date',
    'Better auth was unable to query your database.\nError: ',
    'Blocked cross-site navigation login attempt (CSRF protection)',
    'Change email is disabled.',
    'Code not found',
    'Could not update user info during OAuth sign in; preserving existing user for session.',
    'Could not update user info on account link',
    'Delete user is disabled. Enable it in the options',
    'Error parsing JSON',
    'Failed to create provider logout URL',
    'Failed to create verification',
    'Failed to delete session from database',
    'Failed to get user info',
    'Failed to parse state',
    'Failed to read session from database',
    'Failed to run background task:',
    'Failed to validate authorization code',
    'Failed to verify authentication',
    'Failed to verify registration',
    'GitHub OAuth token exchange failed:',
    'INTERNAL_SERVER_ERROR',
    'INVALID_CALLBACK_REQUEST',
    'Invalid id token',
    'JWKS fetch failed:',
    'No callback URL found',
    'OAuth account references a missing user. Repair the account before retrying authentication.',
    'OAuth id_token nonce binding required but no expected nonce was found in state',
    'OAuth issuer mismatch',
    'OAuth provider not found',
    'Provider does not support id token verification',
    'Provider not found. Make sure to add the provider in your auth config',
    'State not found',
    'Unable to create OAuth user',
    'Unable to derive provider account identity',
    'Unable to get user info',
    'Unable to link account',
    'Unable to link account - untrusted provider',
    "Verification email isn't enabled.",
    // Why the OAuth callback refused a sign-in.
    'account_not_linked',
    'email_not_verified',
    'signup_disabled',
    'unable_to_create_session',
    'unable_to_create_user',
    'unable_to_link_account',
    'unable_to_update_account'
])

/** Texts that go on to quote something: the group is what may be kept. */
const STARTS = [
    /^(Email and password is not enabled)\./,
    /^(Reset password isn't enabled)\./,
    /^(Rate limiting could not determine a client IP)/,
    /^(Invalid (?:callbackURL|redirectURL|errorCallbackURL|newUserCallbackURL)): /,
    /^(Failed to query fallback join for model auth_[a-z_]+):$/
]

/** Texts that name a provider: the match is kept when the group is the id of a configured one. */
const PROVIDER_STARTS = [
    /^Discovery fetch failed for "([^"]*)"/,
    /^Provider "([^"]*)": (?:discovery left no usable authorization endpoint or token exchange|requires verified ID tokens|id_token failed verification against the discovery JWKS or expected nonce|invalid jwks_uri)/,
    /^(?:Generic OAuth provider|Provider) "([^"]*)" did not return an email/,
    /^Failed to create logout URL for provider "([^"]*)"/
]

/** The texts whose first detail is the token endpoint's answer to the code exchange. */
const REFUSALS: ReadonlySet<string> = new Set([
    'Failed to validate authorization code',
    'GitHub OAuth token exchange failed:'
])

/** The token endpoint's `error` codes that may be repeated: RFC 6749 §5.2, then GitHub's own. */
const TOKEN_ERRORS: ReadonlySet<unknown> = new Set([
    'invalid_client',
    'invalid_grant',
    'invalid_request',
    'invalid_scope',
    'unauthorized_client',
    'unsupported_grant_type',
    'bad_verification_code',
    'incorrect_client_credentials',
    'redirect_uri_mismatch',
    'unverified_user_email'
])

export interface LogContext {
    /** The configured providers' ids. */
    providers: ReadonlySet<string>
    /** The origin of GRANT_BASE_URL. */
    origin: string
    /** The id in the path of the OAuth callback being served, as the request gave it. */
    callback?: string
}

/** A property of a value from outside, whose getter may itself throw. */
function read(value: unknown, key: string): unknown {
    try {
        return (value as Record<string, unknown>)[key]
    } catch {
        return undefined
    }
}

function fixedText(message: unknown, { providers, origin }: LogContext): string {
    if (typeof message !== 'string') {
        return UNKNOWN
    }

    if (TEXTS.has(message)) {
        return message
    }

    // The usual cause is a wrong GRANT_BASE_URL. The origin that was sent is request data.
    if (message.startsWith('Invalid origin: ')) {
        return `Invalid origin: requests must come from ${origin}, the origin of GRANT_BASE_URL`
    }

    const named = PROVIDER_STARTS.map((start) => start.exec(message)).find((match) =>
        providers.has(match?.[1] ?? '')
    )

    return named?.[0] ?? STARTS.map((start) => start.exec(message)?.[1]).find(Boolean) ?? UNKNOWN
}

/** Who refused the code, with the two facts that tell a wrong client secret from a used or expired code. */
function refusal(answer: unknown, { providers, callback }: LogContext): string {
    const status = read(answer, 'status')
    const error = read(answer, 'error')
    const facts = [
        providers.has(callback ?? '') ? `provider "${callback}"` : 'provider not known',
        ...(typeof status === 'number' && Number.isInteger(status) ? [`HTTP ${status}`] : []),
        ...(TOKEN_ERRORS.has(error) ? [error] : [])
    ]

    return `(${facts.join(', ')})`
}

/**
 * A log call as it may be passed on: a text made of fixed parts and configuration, then the errors that
 * were thrown, which Better Auth gives as the message, as a detail or as a detail's `error`. Other details
 * are dropped. The errors are as thrown, so whoever writes them must keep to class names and codes.
 */
export function safeLogLine(message: unknown, details: unknown[], context: LogContext): [string, ...Error[]] {
    const thrown = [message, ...details]
        .map((value) => (value instanceof Error ? value : read(value, 'error')))
        .filter((value) => value instanceof Error)
    const text = fixedText(message, context)

    return [REFUSALS.has(text) ? `${text} ${refusal(details[0], context)}` : text, ...thrown]
}
