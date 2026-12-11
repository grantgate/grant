// SPDX-License-Identifier: Apache-2.0
// A connection's settings and secrets checked against what its connector declares (.plan/11 §3): the
// settings it has, of the type it says, and the secrets it keeps. Empty settings are left out, as a form
// left blank means; anything else that does not fit is refused with what to change.

import type { ConnectionField, ConnectionManifest } from '@grantgate/connector-sdk'
import { UNSTORABLE } from './unstorable.ts'

export interface FormIssue {
    pointer: string
    code: string
    message: string
}

const MAX_TEXT = 500
const MAX_LIST = 20

/** Blank, as a form sends what was not filled in: no setting at all. */
const blank = (value: unknown) =>
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '') ||
    (Array.isArray(value) && value.length === 0)

const text = (value: unknown) =>
    typeof value === 'string' &&
    value.trim().length <= MAX_TEXT &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
    !/[\u0000-\u001f\u007f]/.test(value) &&
    !UNSTORABLE.test(value)

function misfit(field: ConnectionField, value: unknown): string | undefined {
    switch (field.type) {
        case 'text':
            return text(value) ? undefined : `One line of text, at most ${MAX_TEXT} characters`
        case 'url': {
            if (!text(value)) {
                return 'An https:// URL'
            }

            try {
                return new URL((value as string).trim()).protocol === 'https:' ? undefined : 'An https:// URL'
            } catch {
                return 'An https:// URL'
            }
        }
        case 'number':
            return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
                ? undefined
                : 'A whole number above 0'
        case 'list':
            return Array.isArray(value) &&
                value.length <= MAX_LIST &&
                value.every((item) => text(item) && (item as string).trim() !== '')
                ? undefined
                : `A list of up to ${MAX_LIST} lines of text`
        case 'choice':
            return typeof value === 'string' && (field.options ?? []).includes(value)
                ? undefined
                : `One of ${(field.options ?? []).join(', ')}`
    }
}

/** The settings as they will be kept: blank ones left out, text trimmed. Issues when any does not fit. */
export function checkConfig(
    kindName: string,
    connection: ConnectionManifest,
    config: Record<string, unknown>
): { config: Record<string, unknown>; issues: FormIssue[] } {
    const fields = new Map(connection.fields.map((field) => [field.key, field]))
    const kept: Record<string, unknown> = {}
    const issues: FormIssue[] = []

    for (const [key, value] of Object.entries(config)) {
        const field = fields.get(key)

        if (!field) {
            issues.push({
                pointer: `/config/${key}`,
                code: 'unknown_setting',
                message: `Not a setting of ${kindName} connections: use ${[...fields.keys()].join(', ')}`
            })
            continue
        }

        if (blank(value)) {
            continue
        }

        const wrong = misfit(field, value)

        if (wrong) {
            issues.push({ pointer: `/config/${key}`, code: 'invalid', message: `${field.label}: ${wrong}` })
            continue
        }

        kept[key] =
            typeof value === 'string'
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
                message: `${field.label} is needed: ${field.help}`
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
        for (const name of written) {
            if (!declared.has(name)) {
                issues.push({
                    pointer: `/secrets/${name}`,
                    code: 'unknown_secret',
                    message: `${kindName} connections keep ${[...declared].join(' and ')} only`
                })
            }
        }
    }

    for (const secret of connection.secrets) {
        if (secret.required && !held.has(secret.name)) {
            issues.push({
                pointer: `/secrets/${secret.name}`,
                code: 'required',
                message: `${secret.label} is needed: ${secret.help}`
            })
        }
    }

    return issues
}
