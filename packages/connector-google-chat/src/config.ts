// SPDX-License-Identifier: Apache-2.0
// The google_chat connection (.plan/11 §20.2). Chat sends add-on events signed by the add-on's service
// agent and plain Chat app events signed for the Chat system account, so the signer also tells which
// registration the app has.

import { ConnectorError, said, type Words } from '@grantgate/connector-sdk'

export type Registration = 'addon' | 'chat_app'

export interface GoogleChatConfig {
    registration: Registration
    /** Who signs Chat's requests: `service-{project}@gcp-sa-gsuiteaddons…` or `chat@system.gserviceaccount.com`. */
    signer: string
    /**
     * Accepted `aud` values. An add-on: the endpoint URL (the default). A plain Chat app: its Cloud project
     * number, which is required (D-11.26).
     */
    audiences: string[]
    /**
     * `aud` values of the add-on's user ID tokens that may prove who pressed (D-11.23). Empty: no actor
     * gets an email from a token, and people link their account instead (20.7).
     */
    userTokenAudiences: string[]
}

export const CHAT_SYSTEM_SIGNER = 'chat@system.gserviceaccount.com'
const ADDON_SIGNER = /^service-\d+@gcp-sa-gsuiteaddons\.iam\.gserviceaccount\.com$/

const invalid = ({ message, hint, words }: { message: string; hint: string; words: Words }) =>
    new ConnectorError('invalid_request', message, { retryable: false, sentToProvider: 'no', hint, words })

/** The registration a signer belongs to, or undefined for an address that signs neither. */
export function detectRegistration(signer: string): Registration | undefined {
    return ADDON_SIGNER.test(signer) ? 'addon' : signer === CHAT_SYSTEM_SIGNER ? 'chat_app' : undefined
}

export function parseConfig(config: unknown, hookUrl: string): GoogleChatConfig {
    const raw = (config ?? {}) as Record<string, unknown>
    // A cleared field (`''`, `null`) is absent, as the hints say: the signer decides.
    const given =
        raw.registration === null || (typeof raw.registration === 'string' && raw.registration.trim() === '')
            ? undefined
            : raw.registration

    if (given !== undefined && given !== 'addon' && given !== 'chat_app') {
        throw invalid(
            said('google_chat.registration', {
                message: 'The Google Chat connection’s registration must be addon or chat_app.',
                hint: 'Leave it empty to detect it from the signer.'
            })
        )
    }

    const signer =
        typeof raw.signer === 'string' && raw.signer.trim() !== ''
            ? raw.signer.trim()
            : given === 'chat_app'
              ? CHAT_SYSTEM_SIGNER
              : undefined

    if (!signer) {
        throw invalid(
            said('google_chat.no_signer', {
                message: 'The Google Chat connection has no signer.',
                hint: 'Copy the Service Account Email from the Chat API configuration page: service-<project number>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com.'
            })
        )
    }

    const detected = detectRegistration(signer)

    // A registration that contradicts its signer would check one kind of token against the other's
    // rules (an add-on accepting chat@system's tokens, which any project's app can get), so the signer
    // always decides, and a setting that says otherwise is refused (D-11.26).
    if (given !== undefined && detected !== undefined && given !== detected) {
        throw invalid(
            said('google_chat.signer_of_another', {
                params: { signer, detected, given },
                message: `${signer} signs ${detected === 'addon' ? 'Workspace add-on' : 'Chat app'} requests, but the registration says ${given}.`,
                hint: 'Clear the registration to detect it from the signer, or use the signer from the Chat API configuration page.'
            })
        )
    }

    const registration = detected

    if (!registration) {
        throw invalid(
            said('google_chat.not_a_signer', {
                params: { signer },
                message: `${signer} does not sign Google Chat requests.`,
                hint: 'Use the Service Account Email from the Chat API configuration page, or chat@system.gserviceaccount.com for a Chat app that is not an add-on.'
            })
        )
    }

    const audiences = list(raw.audiences, 'audiences')

    // An endpoint-URL token from chat@system says nothing about which Cloud project's app sent it, so any
    // app pointed at this URL would pass. The project number does (D-11.26).
    if (
        registration === 'chat_app' &&
        (audiences.length === 0 || audiences.some((aud) => !/^\d+$/.test(aud)))
    ) {
        throw invalid(
            said('google_chat.audience_number', {
                message:
                    'A Chat app connection needs its Cloud project number as the audience, and only that.',
                hint: 'In the Chat API configuration, set Authentication Audience to Project Number, and enter the project number here.'
            })
        )
    }

    return {
        registration,
        signer,
        audiences: audiences.length > 0 ? audiences : [hookUrl],
        userTokenAudiences: list(raw.userTokenAudiences, 'userTokenAudiences')
    }
}

/** A list setting: absent is empty, anything but a list of non-empty text is refused, not ignored. */
function list(value: unknown, name: string): string[] {
    if (value === undefined || value === null) {
        return []
    }

    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
        throw invalid(
            said('google_chat.list_setting', {
                params: { name },
                message: `The Google Chat connection's ${name} must be a list of values.`,
                hint: `Enter each value of ${name} on its own, such as ["123456789012"].`
            })
        )
    }

    return value.map((item: string) => item.trim())
}

/**
 * The posting service account's email from the connection, when set. Posting needs no signer, so a
 * connection that only uses incoming webhooks needs none of the inbound settings.
 */
export function clientEmailOf(config: unknown): string | undefined {
    const { clientEmail } = (config ?? {}) as Record<string, unknown>

    return typeof clientEmail === 'string' && clientEmail.trim() !== '' ? clientEmail.trim() : undefined
}
