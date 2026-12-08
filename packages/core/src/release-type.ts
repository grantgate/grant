// SPDX-License-Identifier: Apache-2.0
// Which release type a tag belongs to (.plan/03 §7.2–§7.4) and the custom fields it carries (§7.5).
// Pure: no I/O. Tag patterns go through RE2 (D-07.1); field defaults through the template engine (07).

import type { ReleaseSourceKind, ReleaseType } from '@grantgate/config-model'
import { globMatches, parseTimestamp, re2FullMatch, render } from '@grantgate/expression'
import { parseVersion, type ReleaseVersion } from './release-version.ts'

/** Tags longer than this are refused before any pattern runs on them. */
export const MAX_TAG_LENGTH = 255

export type TypeMatch =
    | { ok: true; type: ReleaseType; version: ReleaseVersion }
    /** No type takes this tag from this source: the patterns that would have, for the error (03 §7.3). */
    | { ok: false; reason: 'no_match'; expected: Array<{ type: string; pattern: string }> }
    /** More than one type takes it: a config error, never a guess (03 §7.3). */
    | { ok: false; reason: 'ambiguous'; types: string[] }

function tagMatches(tag: string, type: ReleaseType): boolean {
    const { syntax, value } = type.matching.tagPattern

    try {
        return syntax === 'glob' ? globMatches(tag, value) : re2FullMatch(tag, value)
    } catch {
        // Published config is validated; a pattern that still fails to compile matches nothing.
        return false
    }
}

/**
 * The release type that takes `tag` from `source`: its detection lists the source, its tag pattern
 * matches the whole tag, and the tag carries a version of its scheme. `typeId` narrows it to one type.
 */
export function matchReleaseType(
    releaseTypes: readonly ReleaseType[],
    tag: string,
    source: ReleaseSourceKind,
    typeId?: string
): TypeMatch {
    const candidates = releaseTypes.filter(
        (type) =>
            (typeId === undefined || type.id === typeId) &&
            type.detection.sources.some((detection) => detection.kind === source)
    )
    const matches =
        tag.length > MAX_TAG_LENGTH
            ? []
            : candidates.flatMap((type) => {
                  const version = tagMatches(tag, type) ? parseVersion(tag, type.version) : undefined

                  return version ? [{ type, version }] : []
              })

    if (matches.length === 1) {
        return { ok: true, ...(matches[0] as { type: ReleaseType; version: ReleaseVersion }) }
    }

    if (matches.length > 1) {
        return { ok: false, reason: 'ambiguous', types: matches.map((match) => match.type.id) }
    }

    return {
        ok: false,
        reason: 'no_match',
        expected: candidates.map((type) => ({ type: type.id, pattern: type.matching.tagPattern.value }))
    }
}

export type FieldValue = string | number | boolean | null | FieldValue[] | { [key: string]: FieldValue }

export interface FieldIssue {
    field: string
    message: string
}

export interface ResolvedFields {
    fields: Record<string, FieldValue>
    /** Required fields with no value. */
    missing: string[]
    /** Values of the wrong type or shape: the announce is refused with these. */
    issues: FieldIssue[]
    /** Defaults that could not render: the field is left empty, the announce goes on. */
    warnings: FieldIssue[]
}

const MAX_TEXT = 2000
const MAX_JSON = 16 * 1024
const HTTPS = /^https:\/\/[^\s<>"]{1,2040}$/
/** `registry/name:tag` or a digest, with an optional registry port. */
const IMAGE_REF =
    /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::\d{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|@sha256:[a-f0-9]{64})$/

/** `fields.key` or another dot path into the announce payload (03 §7.5: a path, not CEL). */
function pick(payload: Record<string, unknown>, path: string): unknown {
    let value: unknown = payload

    for (const key of path.split('.')) {
        if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, key)) {
            return undefined
        }

        value = (value as Record<string, unknown>)[key]
    }

    return value
}

type FieldDef = ReleaseType['fields'][number]

/** The value as the field's type stores it, or a message saying what is wrong with it. */
function coerce(def: FieldDef, value: unknown): { value: FieldValue } | { message: string } {
    switch (def.type) {
        case 'text':
            if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
                return { message: 'must be text' }
            }

            return String(value).length > MAX_TEXT
                ? { message: `must be at most ${MAX_TEXT} characters` }
                : { value: String(value) }
        case 'url':
            return typeof value === 'string' && HTTPS.test(value)
                ? { value }
                : { message: 'must be an https:// URL' }
        case 'number': {
            const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value

            return typeof number === 'number' && Number.isFinite(number)
                ? { value: number }
                : { message: 'must be a number' }
        }
        case 'enum':
            return typeof value === 'string' && (def.options ?? []).includes(value)
                ? { value }
                : { message: `must be one of ${(def.options ?? []).join(', ')}` }
        case 'image_ref':
            return typeof value === 'string' && value.length <= 512 && IMAGE_REF.test(value)
                ? { value }
                : { message: 'must be an image reference such as registry/name:tag or name@sha256:…' }
        case 'json': {
            const text = JSON.stringify(value)

            return text !== undefined && text.length <= MAX_JSON
                ? { value: JSON.parse(text) as FieldValue }
                : { message: `must be JSON of at most ${MAX_JSON / 1024} KB` }
        }
        case 'datetime':
            return typeof value === 'string' && parseTimestamp(value)
                ? { value }
                : { message: 'must be an RFC 3339 time with Z or an offset' }
    }
}

/**
 * The release's custom fields from the announce payload: each from its `from` path (default
 * `fields.<key>`), else its default template rendered with the `release` namespace (before enrich).
 */
export function resolveFields(
    defs: readonly FieldDef[],
    payload: Record<string, unknown>,
    release: Record<string, unknown>
): ResolvedFields {
    const out: ResolvedFields = { fields: {}, missing: [], issues: [], warnings: [] }

    for (const def of defs) {
        let value = pick(payload, def.from ?? `fields.${def.key}`)

        if ((value === undefined || value === null || value === '') && def.default !== null) {
            const rendered = render(
                def.default,
                { release },
                { context: 'field.default', target: 'text', strict: false }
            )

            if (rendered.error) {
                out.warnings.push({
                    field: def.key,
                    message: `default could not render: ${rendered.error.message}`
                })
            } else if (rendered.value !== '' && rendered.value !== null) {
                value = rendered.value
            }
        }

        if (value === undefined || value === null || value === '') {
            if (def.required) {
                out.missing.push(def.key)
            }

            continue
        }

        const result = coerce(def, value)

        if ('message' in result) {
            out.issues.push({ field: def.key, message: `${def.label} ${result.message}` })
        } else {
            out.fields[def.key] = result.value
        }
    }

    return out
}
