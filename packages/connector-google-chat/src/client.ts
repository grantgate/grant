// SPDX-License-Identifier: Apache-2.0
// Google Chat API calls as the posting service account (.plan/11 §20.6). Access tokens come from the
// JWT bearer grant and are cached for 55 minutes in ctx.kv; every error says what to fix (BH-16).

import {
    type ConnectorContext,
    ConnectorError,
    GOOGLE_CHAT_SPACE,
    parseRetryAfter,
    said,
    type Words
} from '@grantgate/connector-sdk'

export const CHAT_API = 'https://chat.googleapis.com/v1'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const SCOPE = 'https://www.googleapis.com/auth/chat.bot'
const TOKEN_TTL_SECONDS = 55 * 60
const ASSERTION_TTL_SECONDS = 3600

/** `spaces/AAAA`, the only shape a space name has. */
export const SPACE = GOOGLE_CHAT_SPACE
/** `spaces/AAAA/messages/BBBB.CCCC`. */
export const MESSAGE = /^spaces\/[A-Za-z0-9_-]+\/messages\/[A-Za-z0-9_.-]+$/

const notConfigured = ({ message, hint, words }: { message: string; hint: string; words: Words }) =>
    new ConnectorError('auth_failed', message, { retryable: false, sentToProvider: 'no', hint, words })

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
        // The same decoding for the email as for the key: a JSON key, or base64 of one, names its account.
        const { pem, clientEmail: fromKey } = this.#ctx.crypto.readPrivateKey(raw, 'SERVICE_ACCOUNT_KEY')

        if (fromKey && this.#configuredEmail && fromKey !== this.#configuredEmail) {
            const params = { key: fromKey, connection: this.#configuredEmail }

            throw notConfigured(
                said('google_chat.key_of_another', {
                    params,
                    message: `The service account key is for ${fromKey}, but the connection says ${this.#configuredEmail}.`,
                    hint: 'Clear the client email on the connection, or paste the key of the account it names.'
                })
            )
        }

        const clientEmail = fromKey ?? this.#configuredEmail

        if (!clientEmail) {
            throw notConfigured(
                said('google_chat.no_account', {
                    message: 'The Google Chat connection does not say which service account posts messages.',
                    hint: 'Paste the service account’s JSON key, which includes its email, or set the client email on the connection.'
                })
            )
        }

        return { clientEmail, pem }
    }

    /** `fresh` signs in even when a token is cached: a health check must not report an old success. */
    async accessToken(options: { fresh?: boolean } = {}): Promise<string> {
        return (await this.#token(options.fresh ?? false)).token
    }

    /** The token and the cache key it is kept under, so a 401 can drop exactly that one. */
    async #token(fresh = false): Promise<{ token: string; cacheKey: string }> {
        const { clientEmail, pem } = await this.#credentials()
        const cacheKey = `google_chat:token:${this.#ctx.connection.id}:${clientEmail}`
        const cached = fresh ? undefined : await this.#ctx.kv.get<string>(cacheKey)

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

        // A limit, a timeout or a failure of Google's own says nothing about the key.
        const limited = response.status === 429

        if (limited || response.status === 408 || response.status >= 500) {
            const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), this.#ctx.clock.now())

            const { message, hint, words } = said(
                limited ? 'google_chat.sign_in_limited' : 'google_chat.sign_in_unavailable',
                {
                    params: { status: response.status, email: clientEmail },
                    message: `Google ${limited ? 'is limiting sign-ins' : 'is unavailable'} (HTTP ${response.status}), so ${clientEmail} could not sign in.`,
                    hint: 'Keep the key: this says nothing about it, and signing in works again once this passes.'
                }
            )

            throw new ConnectorError(limited ? 'rate_limited' : 'unavailable', message, {
                retryable: true,
                sentToProvider: 'yes',
                providerStatus: response.status,
                ...(retryAfterMs !== undefined && { retryAfterMs }),
                hint,
                words
            })
        }

        if (!response.ok) {
            const description = (await jsonObject(response))?.error_description
            // Google says so when iat/exp are outside its window: the host's clock, not the key, is wrong.
            const clock = typeof description === 'string' && /timeframe|\biat\b|\bexp\b/i.test(description)

            const refusal = {
                params: { email: clientEmail },
                message: `Google refused the sign-in of ${clientEmail}.`
            }
            const { message, hint, words } = clock
                ? said('google_chat.sign_in_clock', {
                      ...refusal,
                      hint: 'Check the clock of the server Grant runs on (NTP): Google refuses sign-ins from a clock more than a minute off.'
                  })
                : said('google_chat.sign_in_refused', {
                      ...refusal,
                      hint: 'Create a new JSON key for the service account in Google Cloud > IAM > Service accounts and paste it in Grant.'
                  })

            throw new ConnectorError('auth_failed', message, {
                retryable: false,
                sentToProvider: 'yes',
                providerStatus: response.status,
                hint,
                words
            })
        }

        const token = (await jsonObject(response))?.access_token

        if (typeof token !== 'string') {
            const { message, hint, words } = said('google_chat.no_access_token', {
                message: 'Google answered the sign-in without an access token.',
                hint: 'Check for a proxy between Grant and oauth2.googleapis.com that changes responses.'
            })

            throw new ConnectorError('unknown', message, {
                retryable: true,
                sentToProvider: 'yes',
                hint,
                words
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
        const send = (token: string | undefined) =>
            this.#ctx.http(url, {
                method,
                headers: {
                    ...(token && { authorization: `Bearer ${token}` }),
                    ...(options.body !== undefined && { 'content-type': 'application/json; charset=utf-8' })
                },
                ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
                operation: options.operation,
                signal: this.#ctx.signal,
                // A post sent on as a GET would answer 200 with nothing posted: a redirect is a failure.
                followRedirects: 0
            })
        // Signing in is not the call: whatever went wrong there, the call itself was never sent, so a caller
        // deciding whether the message may already be there is not misled by the sign-in's own outcome.
        const signIn = async (fresh: boolean) => {
            try {
                return await this.#token(fresh)
            } catch (error) {
                if (error instanceof ConnectorError) throw error.amended({ sentToProvider: 'no' })

                const { message, hint, words } = said('google_chat.sign_in_failed', {
                    message: 'Signing in to Google failed unexpectedly.',
                    hint: 'If it keeps happening, check that the service account key is complete and that Grant can reach oauth2.googleapis.com.'
                })

                throw new ConnectorError(
                    'unknown',
                    message,
                    { retryable: true, sentToProvider: 'no', hint, words },
                    error
                )
            }
        }
        const auth = options.auth ?? true
        let signedIn = auth ? await signIn(false) : undefined
        let response = await send(signedIn?.token)

        if (response.status === 401 && signedIn) {
            // A cached token Google no longer accepts (a rotated key): sign in again and try once more.
            await this.#ctx.kv.delete(signedIn.cacheKey)
            signedIn = await signIn(true)
            response = await send(signedIn.token)
        }

        const google = response.ok ? undefined : await googleError(response)

        // No direct message with that user yet is an answer, not an error; a missing Chat app is an error.
        if (
            response.ok ||
            (response.status === 404 &&
                options.operation === 'google_chat.find_dm' &&
                !appMissing(google ?? { reasons: [] }))
        ) {
            return response
        }

        const info = google ?? { reasons: [] }
        const explained = explain(response.status, info, options)

        // A 403 Google marks as quota is a rate limit: Grant waits and retries, it is not a permission.
        if (response.status === 403 && info.status === 'RESOURCE_EXHAUSTED') {
            const limiting = said('google_chat.limiting', { message: 'Google Chat is limiting requests.' })

            throw new ConnectorError('rate_limited', explained.message ?? limiting.message, {
                retryable: true,
                sentToProvider: 'yes',
                providerStatus: 403,
                ...(info.message && { providerMessage: info.message }),
                ...(explained.hint && { hint: explained.hint }),
                words: explained.words ?? limiting.words
            })
        }

        const operation = `Google Chat ${options.operation}`
        const failed = said('google_chat.failed', {
            params: { operation: options.operation, status: response.status },
            message: `${operation} failed: the provider answered HTTP ${response.status}.`
        }).words

        throw await ConnectorError.fromResponse(response, operation, {
            ...explained,
            failed,
            now: this.#ctx.clock.now()
        })
    }
}

/** Google's answer when the project has the Chat API but no Chat app set up. */
const appMissing = (google: GoogleErrorInfo) =>
    /chat app not found|app (is )?not (found|configured)/i.test(google.message ?? '')

/** A JSON object from a response, or undefined for anything else (HTML from a proxy, `null`, nothing). */
export async function jsonObject(response: Response): Promise<Record<string, unknown> | undefined> {
    const body = (await response.json().catch(() => undefined)) as unknown

    return body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : undefined
}

interface GoogleErrorInfo {
    /** `PERMISSION_DENIED`, `NOT_FOUND`, `RESOURCE_EXHAUSTED`, … */
    status?: string
    /** From `details[].reason`, such as `SERVICE_DISABLED`. */
    reasons: string[]
    message?: string
}

/** Google's `{ error: { status, message, details } }`, read from a copy so the response stays readable. */
async function googleError(response: Response): Promise<GoogleErrorInfo> {
    const body = (await jsonObject(response.clone())) as
        | { error?: { status?: unknown; message?: unknown; details?: unknown } }
        | undefined
    const error = body?.error && typeof body.error === 'object' ? body.error : {}
    const details = Array.isArray(error.details) ? error.details : []

    return {
        ...(typeof error.status === 'string' && { status: error.status }),
        ...(typeof error.message === 'string' && { message: error.message }),
        reasons: details.flatMap((detail) =>
            detail &&
            typeof detail === 'object' &&
            typeof (detail as { reason?: unknown }).reason === 'string'
                ? [(detail as { reason: string }).reason]
                : []
        )
    }
}

/** What a Chat API answer means for Grant's users, and what to do about it (BH-16, PV-28). */
function explain(
    status: number,
    google: GoogleErrorInfo,
    options: { what: string; operation: string }
): { message?: string; hint?: string; words?: Words } {
    const { what, operation } = options
    const params = { what }

    // A webhook whose URL no longer works; a card Chat finds invalid (400) or a quota is not that.
    if (
        operation === 'google_chat.webhook' &&
        [401, 403, 404].includes(status) &&
        google.status !== 'RESOURCE_EXHAUSTED'
    ) {
        // A webhook needs no app membership: its URL is its credential.
        return said('google_chat.webhook_refused', {
            params,
            message: `Google Chat refused the incoming webhook for ${what}: it may have been deleted or its token revoked.`,
            hint: 'Create a webhook again in the space’s Apps & integrations > Webhooks and save its URL in the secret.'
        })
    }

    const disabled =
        google.reasons.includes('SERVICE_DISABLED') ||
        /has not been used in project|is disabled/i.test(google.message ?? '')

    // The service account's project has the Chat API but no Chat app: no space or user can be reached.
    if (appMissing(google)) {
        return said('google_chat.no_app', {
            message: 'The service account’s Cloud project has no Google Chat app configured.',
            hint: 'In Google Cloud > APIs & Services > Google Chat API > Configuration, set up the app in the same project as the service account.'
        })
    }

    if (status === 403 && disabled) {
        return said('google_chat.api_disabled', {
            message: 'The Google Chat API is not enabled in the service account’s Cloud project.',
            hint: 'Enable it in Google Cloud > APIs & Services > Library > Google Chat API, then try again.'
        })
    }

    // The list of spaces has no one space to name: its `what` is a phrase, which no language can take into a
    // sentence of its own, so these have sentences of their own. Nor is a channel's name part of the request.
    const listing = operation === 'google_chat.spaces'
    const listHint =
        'This does not come from a channel’s settings. Test the connection again; if it keeps failing, check for a proxy between Grant and chat.googleapis.com that changes requests.'

    if (google.status === 'RESOURCE_EXHAUSTED' || status === 429) {
        const limited = {
            message: `Google Chat is limiting requests for ${what}.`,
            hint: 'Chat allows about one message per second in a space.'
        }

        return listing
            ? said('google_chat.limiting_list', {
                  message: limited.message,
                  hint: 'Test the connection again in a minute.'
              })
            : said('google_chat.limiting_for', { params, ...limited })
    }

    switch (status) {
        case 400: {
            const invalid = {
                message: `Google Chat refused the request for ${what} as invalid.`,
                hint: 'Check the name: a space looks like spaces/AAAA and a user like users/123.'
            }

            if (listing) {
                return said('google_chat.invalid_list_request', { message: invalid.message, hint: listHint })
            }

            // Only a post or an update carries a card; a lookup's 400 is about the name it asked for.
            return ['google_chat.post', 'google_chat.update', 'google_chat.webhook'].includes(operation)
                ? said('google_chat.invalid_message', {
                      params,
                      message: `Google Chat refused the message for ${what} as invalid.`,
                      hint: 'Check the card in the Card Designer; if it shows no warning, report it with the card’s event.'
                  })
                : said('google_chat.invalid_request', { params, ...invalid })
        }
        case 401:
            return said('google_chat.token_not_accepted', {
                message: 'Google Chat did not accept Grant’s access token, even after signing in again.',
                hint: 'Check that the Google Chat API is enabled in the service account’s Cloud project, or create a new key for the service account.'
            })
        case 403:
            if (operation === 'google_chat.spaces') {
                return said('google_chat.may_not_list', {
                    message: 'Google Chat did not permit the app to list its spaces.',
                    hint: 'Check that the Google Chat API is enabled and its app is configured in the service account’s Cloud project. The app needs no further scope.'
                })
            }

            // Only when Chat says so: a 403 on update can also mean the app left the space.
            if (
                operation === 'google_chat.update' &&
                /did not create|(created|sent|posted) by|not the (author|creator)/i.test(google.message ?? '')
            ) {
                return said('google_chat.not_its_message', {
                    params,
                    message: `Grant cannot update ${what}: an app can only update messages it posted itself.`,
                    hint: 'The card was posted another way; Grant posts a new one instead.'
                })
            }

            return operation === 'google_chat.find_dm'
                ? said('google_chat.no_direct_message', {
                      params,
                      message: `Grant cannot look up a direct message with ${what}.`,
                      hint: 'Check that the user is in the same Google Workspace as the app and may use it (the app’s visibility in the Chat API configuration).'
                  })
                : said('google_chat.not_member', {
                      params,
                      message: `The Grant app cannot reach ${what}: it is not a member of it.`,
                      hint: 'Open the space in Google Chat, choose Apps & integrations, and add the app.'
                  })
        case 404: {
            const missing = { params, message: `${what} was not found in Google Chat.` }
            const spaceHint =
                'Check the space name on the channel, such as spaces/AAAA, and that the space still exists.'

            if (listing) {
                return said('google_chat.list_not_found', {
                    message: 'The list of the spaces the app is in was not found in Google Chat.',
                    hint: listHint
                })
            }

            return operation === 'google_chat.find_dm'
                ? said('google_chat.user_not_found', {
                      ...missing,
                      hint: 'The user may have left the organization; link the Grant account to the user’s current Chat identity.'
                  })
                : operation === 'google_chat.update'
                  ? said('google_chat.message_gone', {
                        params,
                        message: `${what} was not found in Google Chat: it may have been deleted.`,
                        hint: 'Grant posts the card again as a new message.'
                    })
                  : said('google_chat.space_not_found', { ...missing, hint: spaceHint })
        }
        default:
            return {}
    }
}
