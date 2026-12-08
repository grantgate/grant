// SPDX-License-Identifier: Apache-2.0
// The google_chat connection (.plan/11 §20.2). Chat sends add-on events signed by the add-on's service
// agent and plain Chat app events signed for the Chat system account, so the signer also tells which
// registration the app has.

import { ConnectorError } from '@grantgate/connector-sdk'

export type Registration = 'addon' | 'chat_app'

export interface GoogleChatConfig {
    registration: Registration
    /** Who signs Chat's requests: `service-{project}@gcp-sa-gsuiteaddons…` or `chat@system.gserviceaccount.com`. */
    signer: string
    /** Accepted `aud` values: the endpoint URL, and the project number for an app set up that way. */
    audiences: string[]
    /** The posting service account; read from the JSON key when not set. */
    clientEmail?: string
}

export const CHAT_SYSTEM_SIGNER = 'chat@system.gserviceaccount.com'
const ADDON_SIGNER = /^service-\d+@gcp-sa-gsuiteaddons\.iam\.gserviceaccount\.com$/

const invalid = (message: string, hint: string) =>
    new ConnectorError('invalid_request', message, { retryable: false, sentToProvider: 'no', hint })

/** The registration a signer belongs to, or undefined for an address that signs neither. */
export function detectRegistration(signer: string): Registration | undefined {
    return ADDON_SIGNER.test(signer) ? 'addon' : signer === CHAT_SYSTEM_SIGNER ? 'chat_app' : undefined
}

export function parseConfig(config: unknown, hookUrl: string): GoogleChatConfig {
    const raw = (config ?? {}) as Record<string, unknown>
    const given = raw.registration

    if (given !== undefined && given !== 'addon' && given !== 'chat_app') {
        throw invalid(
            'The Google Chat connection’s registration must be addon or chat_app.',
            'Leave it empty to detect it from the signer.'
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
            'The Google Chat connection has no signer.',
            'Copy the Service Account Email from the Chat API configuration page: service-<project number>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com.'
        )
    }

    const registration = (given as Registration | undefined) ?? detectRegistration(signer)

    if (!registration) {
        throw invalid(
            `${signer} does not sign Google Chat requests.`,
            'Use the Service Account Email from the Chat API configuration page, or chat@system.gserviceaccount.com for a Chat app that is not an add-on.'
        )
    }

    const audiences = Array.isArray(raw.audiences)
        ? raw.audiences.filter((value): value is string => typeof value === 'string' && value.trim() !== '')
        : []
    const clientEmail =
        typeof raw.clientEmail === 'string' && raw.clientEmail !== '' ? raw.clientEmail : undefined

    return {
        registration,
        signer,
        audiences: audiences.length > 0 ? audiences : [hookUrl],
        ...(clientEmail && { clientEmail })
    }
}
