// SPDX-License-Identifier: Apache-2.0
// Google Chat API calls as the posting service account (.plan/11 §20.6). Access tokens come from the
// JWT bearer grant and are cached for 55 minutes in ctx.kv; every error says what to fix (BH-16).

import { type ConnectorContext, ConnectorError } from '@grantgate/connector-sdk'

export const CHAT_API = 'https://chat.googleapis.com/v1'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const SCOPE = 'https://www.googleapis.com/auth/chat.bot'
const TOKEN_TTL_SECONDS = 55 * 60
const ASSERTION_TTL_SECONDS = 3600

/** `spaces/AAAA`, the only shape a space name has. */
export const SPACE = /^spaces\/[A-Za-z0-9_-]+$/
/** `spaces/AAAA/messages/BBBB.CCCC`. */
export const MESSAGE = /^spaces\/[A-Za-z0-9_-]+\/messages\/[A-Za-z0-9_.-]+$/

const notConfigured = (message: string, hint: string) =>
    new ConnectorError('auth_failed', message, { retryable: false, sentToProvider: 'no', hint })

export class ChatClient {
    readonly #ctx: ConnectorContext
    /** The connection's client email setting, needed only for a PEM key. */
    readonly #configuredEmail: string | undefined

    constructor(ctx: ConnectorContext, configuredEmail: string | undefined) {
        this.#ctx = ctx
        this.#configuredEmail = configuredEmail
    }

    /**
     * The service account's email and PKCS#8 key from SERVICE_ACCOUNT_KEY. A JSON key names its own
     * account, and a setting that says otherwise is refused rather than signed in as the wrong one.
     */
    async #credentials(): Promise<{ clientEmail: string; pem: string }> {
        const raw = await this.#ctx.secrets.get('SERVICE_ACCOUNT_KEY')
        let fromKey: string | undefined

        try {
            const parsed = JSON.parse(raw) as { client_email?: unknown }
            fromKey =
                typeof parsed.client_email === 'string' && parsed.client_email !== ''
                    ? parsed.client_email
                    : undefined
        } catch {
            // A PEM key: the email has to come from the connection's settings.
        }

        if (fromKey && this.#configuredEmail && fromKey !== this.#configuredEmail) {
            throw notConfigured(
                `The service account key is for ${fromKey}, but the connection says ${this.#configuredEmail}.`,
                'Clear the client email on the connection, or paste the key of the account it names.'
            )
        }

        const clientEmail = fromKey ?? this.#configuredEmail

        if (!clientEmail) {
            throw notConfigured(
                'The Google Chat connection does not say which service account posts messages.',
                'Paste the service account’s JSON key, which includes its email, or set the client email on the connection.'
            )
        }

        return { clientEmail, pem: this.#ctx.crypto.normalizePrivateKey(raw, 'SERVICE_ACCOUNT_KEY') }
    }

    async accessToken(): Promise<string> {
        return (await this.#token()).token
    }

    /** The token and the cache key it is kept under, so a 401 can drop exactly that one. */
    async #token(): Promise<{ token: string; cacheKey: string }> {
        const { clientEmail, pem } = await this.#credentials()
        const cacheKey = `google_chat:token:${this.#ctx.connection.id}:${clientEmail}`
        const cached = await this.#ctx.kv.get<string>(cacheKey)

        if (cached) {
            return { token: cached, cacheKey }
        }

        const now = Math.floor(this.#ctx.clock.now().getTime() / 1000)
        const assertion = await this.#ctx.crypto.signJwtRs256(
            { iss: clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + ASSERTION_TTL_SECONDS },
            pem
        )
        const response = await this.#ctx.http(TOKEN_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                assertion
            }).toString(),
            operation: 'google_chat.token',
            signal: this.#ctx.signal
        })

        if (!response.ok) {
            const body = (await response.json().catch(() => ({}))) as { error_description?: unknown }
            const detail =
                typeof body.error_description === 'string' ? ` (${body.error_description.slice(0, 200)})` : ''

            throw new ConnectorError(
                response.status >= 500 ? 'unavailable' : 'auth_failed',
                `Google refused the sign-in of ${clientEmail}${detail}.`,
                {
                    retryable: response.status >= 500,
                    sentToProvider: 'yes',
                    providerStatus: response.status,
                    hint: 'Create a new JSON key for the service account in Google Cloud > IAM > Service accounts and paste it in Grant.'
                }
            )
        }

        const { access_token: token } = (await response.json()) as { access_token?: unknown }

        if (typeof token !== 'string') {
            throw new ConnectorError('unknown', 'Google answered the sign-in without an access token.', {
                retryable: true,
                sentToProvider: 'yes'
            })
        }

        await this.#ctx.kv.set(cacheKey, token, TOKEN_TTL_SECONDS)
        return { token, cacheKey }
    }

    /** A Chat API call; `what` names the space or message in errors. */
    async call(
        method: string,
        url: string,
        options: { body?: unknown; operation: string; what: string; auth?: boolean }
    ): Promise<Response> {
        const signedIn = (options.auth ?? true) ? await this.#token() : undefined
        const response = await this.#ctx.http(url, {
            method,
            headers: {
                ...(signedIn && { authorization: `Bearer ${signedIn.token}` }),
                ...(options.body !== undefined && { 'content-type': 'application/json; charset=utf-8' })
            },
            ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
            operation: options.operation,
            signal: this.#ctx.signal
        })

        if (response.ok || (response.status === 404 && options.operation === 'google_chat.find_dm')) {
            return response
        }

        if (response.status === 401 && signedIn) {
            // A revoked or rotated key: the next call signs in again instead of reusing the token.
            await this.#ctx.kv.delete(signedIn.cacheKey)
        }

        throw await ConnectorError.fromResponse(response, `Google Chat ${options.operation}`, {
            ...explain(response.status, options.what),
            now: this.#ctx.clock.now()
        })
    }
}

/** What a Chat API status means for Grant's users, and what to do about it (BH-16, PV-28). */
function explain(status: number, what: string): { message?: string; hint?: string } {
    switch (status) {
        case 400:
            return {
                message: `Google Chat refused the message for ${what} as invalid.`,
                hint: 'Check the card in the Card Designer; if it shows no warning, report it with the card’s event.'
            }
        case 401:
            return {
                message: 'Google Chat did not accept Grant’s sign-in.',
                hint: 'Check that the Google Chat API is enabled in the service account’s Cloud project.'
            }
        case 403:
            return {
                message: `The Grant app cannot post to ${what}: it is not a member of it.`,
                hint: 'Open the space in Google Chat, choose Apps & integrations, and add the app.'
            }
        case 404:
            return {
                message: `${what} was not found in Google Chat.`,
                hint: 'Check the space name on the channel, such as spaces/AAAA, and that the message was not deleted.'
            }
        case 429:
            return {
                message: `Google Chat is limiting messages to ${what}; Grant retries shortly.`,
                hint: 'Chat allows about one message per second in a space.'
            }
        default:
            return {}
    }
}
