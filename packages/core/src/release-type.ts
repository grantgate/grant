// SPDX-License-Identifier: Apache-2.0
// Which release type a tag belongs to (.plan/03 §7.2–§7.4) and the custom fields it carries (§7.5).
// Pure: no I/O. Tag patterns go through RE2 (D-07.1); field defaults through the template engine (07).

import type { ReleaseSourceKind, ReleaseType } from '@grantgate/config-model'
import { globMatches, parseTimestamp, re2FullMatch, render } from '@grantgate/expression'
import { parseVersion, type ReleaseVersion } from './release-version.ts'

/** Tags longer than this are refused before any pattern runs on them. */
export const MAX_TAG_LENGTH = 255

/**
 * C0 controls and DEL: never part of a tag, ref or URL, and Postgres refuses NUL in text and jsonb.
 * `lines` lets tab, line feed and carriage return through, for text that may span lines.
 */
export function hasControl(text: string, lines = false): boolean {
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index)

        if ((code < 0x20 || code === 0x7f) && !(lines && (code === 0x09 || code === 0x0a || code === 0x0d))) {
            return true
        }
    }

    return false
}

/** An https URL without spaces, quotes, angle brackets or control characters. */
export const isHttpsUrl = (value: string) => /^https:\/\/[^\s<>"]{1,2040}$/.test(value) && !hasControl(value)

/** Where a tag came from, as far as the release type's detection sources can tell (03 §7.2). */
export interface TagSource {
    kind: ReleaseSourceKind
    /** `sources[].id` of the repository, for scm_tag, scm_release and ci_run. */
    source?: string
    /** The workflow file, for ci_run. */
    workflow?: string
    /** How the provider says the build ended; only event sources (ci_run) have one. */
    conclusion?: 'success' | 'failure'
}

export interface TagInput {
    tag: string
    source: TagSource
    /** The branch the release was built from, when the source knows it (not for a bare tag push). */
    branch?: string | null
    /** CLI `--type`: the tag must then match this type. */
    typeId?: string
}

export type TypeMatch =
    | { ok: true; type: ReleaseType; version: ReleaseVersion }
    /** Too long, or has control characters. */
    | { ok: false; reason: 'invalid_tag'; message: string }
    /** `typeId` names no release type. */
    | { ok: false; reason: 'unknown_type'; typeId: string }
    /** No release type (or not the named one) takes releases from this source. */
    | { ok: false; reason: 'source_not_accepted'; types: string[] }
    /** No type takes this tag: the patterns that would have, for the error (03 §7.3). */
    | { ok: false; reason: 'no_match'; expected: Array<{ type: string; pattern: string }> }
    /** The tag matches, but the release was built from a branch the types do not take. */
    | {
          ok: false
          reason: 'branch_not_allowed'
          branch: string
          types: Array<{ type: string; branches: string[] }>
      }
    /** More than one type takes it: a config error, never a guess (03 §7.3). */
    | { ok: false; reason: 'ambiguous'; types: string[] }
    /** Nothing matched, and a type's tag pattern or version format could not be used. */
    | { ok: false; reason: 'invalid_pattern'; types: Array<{ type: string; message: string }> }

const takesSource = (type: ReleaseType, source: TagSource) =>
    type.detection.sources.some(
        (detection) =>
            detection.kind === source.kind &&
            (detection.source === undefined || detection.source === source.source) &&
            (detection.workflow === undefined || detection.workflow === source.workflow) &&
            (source.conclusion === undefined || detection.conclusion.includes(source.conclusion))
    )

/** The version when the type's pattern takes the whole tag and its scheme reads a version from it. */
function versionOf(tag: string, type: ReleaseType): ReleaseVersion | undefined {
    const { syntax, value } = type.matching.tagPattern
    const matches = syntax === 'glob' ? globMatches(tag, value) : re2FullMatch(tag, value)

    return matches ? parseVersion(tag, type.version) : undefined
}

/**
 * The release type that takes `tag`: its detection takes the source (kind, repository, workflow and
 * conclusion), its tag pattern matches the whole tag, the tag carries a version of its scheme, and the
 * branch, when known, is one of its branches. `typeId` narrows it to one type.
 */
export function matchReleaseType(releaseTypes: readonly ReleaseType[], input: TagInput): TypeMatch {
    const { tag, source, branch, typeId } = input

    if (tag.length > MAX_TAG_LENGTH) {
        return { ok: false, reason: 'invalid_tag', message: `is longer than ${MAX_TAG_LENGTH} characters` }
    }

    if (tag.trim() === '' || hasControl(tag)) {
        return { ok: false, reason: 'invalid_tag', message: 'is empty or has control characters' }
    }

    const named = typeId === undefined ? releaseTypes : releaseTypes.filter((type) => type.id === typeId)

    if (typeId !== undefined && named.length === 0) {
        return { ok: false, reason: 'unknown_type', typeId }
    }

    const candidates = named.filter((type) => takesSource(type, source))

    if (candidates.length === 0) {
        return { ok: false, reason: 'source_not_accepted', types: named.map((type) => type.id) }
    }

    const broken: Array<{ type: string; message: string }> = []
    const matched = candidates.flatMap((type) => {
        try {
            const version = versionOf(tag, type)

            return version ? [{ type, version }] : []
        } catch (error) {
            broken.push({ type: type.id, message: error instanceof Error ? error.message : String(error) })
            return []
        }
    })
    const matches = matched.filter(
        ({ type }) =>
            !branch ||
            type.matching.branches.length === 0 ||
            type.matching.branches.some((glob) => globMatches(branch, glob))
    )

    if (matches.length === 1) {
        return { ok: true, ...(matches[0] as { type: ReleaseType; version: ReleaseVersion }) }
    }

    if (matches.length > 1) {
        return { ok: false, reason: 'ambiguous', types: matches.map((match) => match.type.id) }
    }

    if (matched.length > 0 && branch) {
        return {
            ok: false,
            reason: 'branch_not_allowed',
            branch,
            types: matched.map(({ type }) => ({ type: type.id, branches: type.matching.branches }))
        }
    }

    if (broken.length > 0) {
        return { ok: false, reason: 'invalid_pattern', types: broken }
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
/** Postgres jsonb refuses U+0000 in any string or key. */
const hasNul = (value: unknown): boolean =>
    typeof value === 'string'
        ? value.includes('\u0000')
        : Array.isArray(value)
          ? value.some(hasNul)
          : value !== null &&
            typeof value === 'object' &&
            Object.entries(value).some(([key, item]) => key.includes('\u0000') || hasNul(item))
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

            if (String(value).length > MAX_TEXT) {
                return { message: `must be at most ${MAX_TEXT} characters` }
            }

            return hasControl(String(value), true)
                ? { message: 'must not contain control characters' }
                : { value: String(value) }
        case 'url':
            return typeof value === 'string' && isHttpsUrl(value)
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

            if (text === undefined || text.length > MAX_JSON) {
                return { message: `must be JSON of at most ${MAX_JSON / 1024} KB` }
            }

            const json = JSON.parse(text) as FieldValue

            return hasNul(json) ? { message: 'must not contain the character U+0000' } : { value: json }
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
