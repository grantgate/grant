// SPDX-License-Identifier: Apache-2.0
// A connection's settings and secrets checked against what its connector declares (.plan/11 §3): the
// settings it has, of the type it says, and the secrets it keeps. Empty settings are left out, as a form
// left blank means; anything else that does not fit is refused with what to change.

import { VAR_NAME } from '@grantgate/config-model'
import type { ConnectionField, ConnectionManifest, ConnectorManifest } from '@grantgate/connector-sdk'
import { type Joined, said, type Words } from '@grantgate/words'
import { UNSTORABLE } from './unstorable.ts'

export interface FormIssue {
    pointer: string
    code: string
    message: string
    words?: Words | Joined
}

const MAX_TEXT = 500
const MAX_LIST = 20

/** Blank, as a form sends what was not filled in: no setting at all. */
const blank = (value: unknown) =>
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '') ||
    (Array.isArray(value) && value.length === 0)

/** One line of text, as it will be kept: a line break or tab copied around it is trimmed like a space. */
const text = (value: unknown) =>
    typeof value === 'string' &&
    value.trim().length <= MAX_TEXT &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
    !/[\u0000-\u001f\u007f]/.test(value.trim()) &&
    !UNSTORABLE.test(value)

/**
 * An https:// URL as it will be kept, written the one way connectors read it (`https://host/path`, no
 * trailing slash): or undefined when it is not one. Credentials, a query or a fragment are not part of a
 * base address, and a path is joined to it.
 */
function baseUrl(value: unknown): string | undefined {
    if (!text(value)) {
        return undefined
    }

    try {
        const given = (value as string).trim()
        const url = new URL(given)

        // An empty `?` or `#` leaves search and hash empty but stays in href: refused as written.
        return url.protocol === 'https:' && !url.username && !url.password && !/[?#]/.test(given)
            ? url.href.replace(/\/+$/, '')
            : undefined
    } catch {
        return undefined
    }
}

/** What is wrong with a value of a field, or nothing where it fits. */
function misfit({ label, type, options = [] }: ConnectionField, value: unknown) {
    switch (type) {
        case 'text':
            return text(value)
                ? undefined
                : said('validation.connection.text', {
                      params: { label, max: MAX_TEXT },
                      message: `${label}: One line of text, at most ${MAX_TEXT} characters`
                  })
        case 'url':
            return baseUrl(value)
                ? undefined
                : said('validation.connection.url', {
                      params: { label },
                      message: `${label}: An https:// address, without a user, query or #fragment`
                  })
        case 'number': {
            if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
                return undefined
            }

            // A whole number a form could not send exactly (above 2^53) is too large; one in quotes is text.
            const digits = typeof value === 'string' && /^\d+$/.test(value.trim())
            const tooLarge =
                (typeof value === 'number' && Number.isInteger(value) && value > Number.MAX_SAFE_INTEGER) ||
                (digits && Number(value) > Number.MAX_SAFE_INTEGER)

            return tooLarge
                ? said('validation.connection.number_large', {
                      params: { label, max: Number.MAX_SAFE_INTEGER },
                      message: `${label}: At most ${Number.MAX_SAFE_INTEGER}`
                  })
                : digits
                  ? said('validation.connection.number_quoted', {
                        params: { label },
                        message: `${label}: A number, not text in quotes`
                    })
                  : said('validation.connection.number_whole', {
                        params: { label },
                        message: `${label}: A whole number above 0`
                    })
        }
        case 'list':
            return Array.isArray(value) &&
                value.length <= MAX_LIST &&
                value.every((item) => text(item) && (item as string).trim() !== '')
                ? undefined
                : said('validation.connection.list', {
                      params: { label, max: MAX_LIST },
                      message: `${label}: A list of up to ${MAX_LIST} lines of text`
                  })
        case 'choice':
            return typeof value === 'string' && options.includes(value)
                ? undefined
                : options.length > 0
                  ? said('validation.connection.choice', {
                        params: { label, options: [...options] },
                        message: `${label}: One of ${options.join(', ')}`
                    })
                  : said('validation.connection.no_choices', {
                        params: { label },
                        message: `${label}: This connector offers no choices for it`
                    })
    }
}

/** That something is needed, and what the connector says it is: that sentence is the connector's own. */
function needed({ label, help, helpWords }: { label: string; help: string; helpWords?: Words }) {
    const { message, words } = said('validation.connection.needed', {
        params: { label },
        message: `${label} is needed: ${help}`
    })

    return { message, words: { message: [words, helpWords ?? { english: help }] } }
}

/** JSON with every object's keys in order, so equal settings compare equal whatever their key order. */
const canonical = (value: unknown): string =>
    JSON.stringify(value, (_key, each: unknown) =>
        each !== null && typeof each === 'object' && !Array.isArray(each)
            ? Object.fromEntries(Object.entries(each).sort(([a], [b]) => a.localeCompare(b)))
            : each
    )

/** The settings as they will be kept: blank ones left out, text trimmed. Issues when any does not fit. */
export function checkConfig(
    kindName: string,
    connection: ConnectionManifest,
    config: Record<string, unknown>,
    /** What is stored now: a setting the connector does not declare, sent back as it is, is kept. */
    stored: Record<string, unknown> = {}
): { config: Record<string, unknown>; issues: FormIssue[] } {
    const fields = new Map(connection.fields.map((field) => [field.key, field]))
    const kept: Record<string, unknown> = {}
    const issues: FormIssue[] = []

    for (const [key, value] of Object.entries(config)) {
        const field = fields.get(key)

        // Left empty is left out, a setting the connector does not declare included (clearing one, say).
        if (blank(value)) {
            continue
        }

        if (!field) {
            // Kept as stored: set by a setup flow (a GitHub App's owner, say) or before the connector said
            // what it takes. Only a new or changed one is refused.
            if (Object.hasOwn(stored, key) && canonical(value) === canonical(stored[key])) {
                kept[key] = stored[key]
                continue
            }

            const keys = [...fields.keys()]

            issues.push({
                pointer: `/config/${key}`,
                code: 'unknown_setting',
                ...(keys.length > 0
                    ? said('validation.connection.unknown_setting', {
                          params: { kind: kindName, keys },
                          message: `Not a setting of ${kindName} connections: use ${keys.join(', ')}`
                      })
                    : said('validation.connection.no_settings', {
                          params: { kind: kindName },
                          message: `${kindName} connections take no settings`
                      }))
            })
            continue
        }

        const wrong = misfit(field, value)

        if (wrong) {
            issues.push({ pointer: `/config/${key}`, code: 'invalid', ...wrong })
            continue
        }

        kept[key] =
            field.type === 'url'
                ? baseUrl(value)
                : typeof value === 'string'
                  ? value.trim()
                  : Array.isArray(value)
                    ? value.map((item: string) => item.trim())
                    : value
    }

    for (const field of connection.fields) {
        if (
            field.required &&
            kept[field.key] === undefined &&
            !issues.some((each) => each.pointer === `/config/${field.key}`)
        ) {
            issues.push({
                pointer: `/config/${field.key}`,
                code: 'required',
                ...needed(field)
            })
        }
    }

    return { config: kept, issues }
}

/**
 * Secrets named as the connector declares them, or under other names where it takes them; and every secret
 * it needs, among those the connection will hold after the change.
 */
export function checkSecrets(
    kindName: string,
    connection: ConnectionManifest,
    written: readonly string[],
    held: ReadonlySet<string>
): FormIssue[] {
    const declared = new Set(connection.secrets.map((secret) => secret.name))
    const issues: FormIssue[] = []

    if (!connection.otherSecrets) {
        const names = [...declared]

        for (const name of written) {
            if (!declared.has(name)) {
                issues.push({
                    pointer: `/secrets/${name}`,
                    code: 'unknown_secret',
                    ...(names.length > 0
                        ? said('validation.connection.unknown_secret', {
                              params: { kind: kindName, names },
                              message: `${kindName} connections keep ${names.join(' and ')} only`
                          })
                        : said('validation.connection.no_secrets', {
                              params: { kind: kindName },
                              message: `${kindName} connections keep no secrets`
                          }))
                })
            }
        }
    }

    for (const secret of connection.secrets) {
        if (secret.required && !held.has(secret.name)) {
            issues.push({
                pointer: `/secrets/${secret.name}`,
                code: 'required',
                ...needed(secret)
            })
        }
    }

    return issues
}

/** Whether a change of settings moves the address that every secret of the connection is sent to (`*`). */
export const movesEverySecret = (
    connection: ConnectionManifest,
    before: Record<string, unknown>,
    after: Record<string, unknown>
) =>
    connection.fields.some(
        (field) =>
            field.sendsSecrets?.includes('*') && canonical(before[field.key]) !== canonical(after[field.key])
    )

/**
 * Whether a project can keep values of its own for this connector's connections: its actions read secrets of
 * names their authors choose, and a setting says where every secret is sent (`*`). A change of that setting
 * is what removes a project's values: without one, nothing would.
 */
export const keepsProjectSecrets = (manifest: ConnectorManifest) =>
    Boolean(
        manifest.connection?.otherSecrets &&
            manifest.connection.fields.some((field) => field.sendsSecrets?.includes('*')) &&
            manifest.executors?.some((executor) => executor.mapping.secretsAllowed === 'headers_auth')
    )

/**
 * Whether what a project keeps for this connector's connections is where to post to: the connector says its
 * webhook channels read their address under a name of their own choosing.
 */
export const keepsProjectAddresses = (manifest: ConnectorManifest) =>
    Boolean(manifest.notifier?.webhookSecret && manifest.connection?.otherSecrets)

/**
 * Whether a project may keep its own value of `name` as such an address: the connector declares no secret of
 * its own under that name, which a project's value would stand in for (a key signed with, say).
 */
export const projectKeepsAddress = (manifest: ConnectorManifest, name: string) =>
    keepsProjectAddresses(manifest) &&
    VAR_NAME.test(name) &&
    !manifest.connection?.secrets.some((secret) => secret.name === name)

/**
 * Secrets that must be typed again because an address their credentials are sent to changes (a GitHub App
 * JWT to its API URL): otherwise a person who may write a secret but never read it could send what is made
 * from it to an address of their own.
 */
export function checkSentSecrets(
    connection: ConnectionManifest,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    held: ReadonlySet<string>,
    written: readonly string[]
): FormIssue[] {
    const issues: FormIssue[] = []

    for (const field of connection.fields) {
        if (!field.sendsSecrets || canonical(before[field.key]) === canonical(after[field.key])) {
            continue
        }

        // `*`: whatever their names, every secret the connection holds goes to this address.
        const sent = field.sendsSecrets.includes('*') ? [...held] : field.sendsSecrets

        for (const name of sent) {
            if (held.has(name) && !written.includes(name)) {
                const label = connection.secrets.find((secret) => secret.name === name)?.label ?? name

                issues.push({
                    pointer: `/secrets/${name}`,
                    code: 'retype',
                    ...said('validation.connection.retype', {
                        params: { label, field: field.label },
                        message: `${label} is needed again: changing ${field.label} sends what is made from it to the new address`
                    })
                })
            }
        }
    }

    return issues
}
