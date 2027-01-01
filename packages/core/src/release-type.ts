// SPDX-License-Identifier: Apache-2.0
// Which release type a tag belongs to (.plan/03 §7.2–§7.4) and the custom fields it carries (§7.5).
// Pure: no I/O. Tag patterns go through RE2 (D-07.1); field defaults through the template engine (07).

import type { ReleaseSourceKind, ReleaseType } from '@grantgate/config-model'
import {
    compilingFreely,
    ExpressionError,
    globMatches,
    parseTemplate,
    parseTimestamp,
    re2FullMatch,
    render
} from '@grantgate/expression'
import { said, type Words } from '@grantgate/words'
import { parseVersion, type ReleaseVersion, VersionFormatError } from './release-version.ts'

/** Tags longer than this are refused before any pattern runs on them. */
export const MAX_TAG_LENGTH = 255

/** A UTF-16 surrogate without its other half: not Unicode, and Postgres refuses it in jsonb. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

/**
 * Text Grant does not store: a C0 control or DEL (never part of a tag, ref or URL; Postgres refuses NUL
 * in text and jsonb), or broken Unicode. `lines` lets tab, line feed and carriage return through, for
 * text that may span lines.
 */
/**
 * Characters a name people read must not hold: any control (C0, DEL, C1) or format character (bidi
 * overrides such as U+202E, zero-width joiners), which hide or reorder what is shown, or broken Unicode.
 */
export const hasHiddenChars = (text: string) => /[\p{Cc}\p{Cf}]/u.test(text) || LONE_SURROGATE.test(text)

export function hasUnsafeChars(text: string, lines = false): boolean {
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index)

        if ((code < 0x20 || code === 0x7f) && !(lines && (code === 0x09 || code === 0x0a || code === 0x0d))) {
            return true
        }
    }

    return LONE_SURROGATE.test(text)
}

/** An https URL without spaces, quotes, angle brackets, control characters or broken Unicode. */
export const isHttpsUrl = (value: string) =>
    /^https:\/\/[^\s<>"]{1,2040}$/.test(value) && !hasUnsafeChars(value)

/** Where a tag came from, as far as the release type's detection sources can tell (03 §7.2). */
export interface TagSource {
    kind: ReleaseSourceKind
    /** `sources[].id` of the repository, for scm_tag, scm_release and ci_run. */
    source?: string
    /** The workflow file, for ci_run. */
    workflow?: string
    /** How the provider says the build ended; only event sources (ci_run) have one. */
    conclusion?: 'success' | 'failure'
    /**
     * The CI run's attempt: 1 for its first run, one more for each re-run of the same commit (GitHub's
     * `run_attempt`), when the source knows it. Tells a re-run from a late result (03 D-03.32).
     */
    attempt?: number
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
    | { ok: false; reason: 'invalid_tag'; fault: 'long' | 'spaces' | 'unsafe'; message: string }
    /** `typeId` names no release type. */
    | { ok: false; reason: 'unknown_type'; typeId: string }
    /** No release type (or not the named one) takes releases from this source. */
    | {
          ok: false
          reason: 'source_not_accepted'
          /** What each considered type does take, so the error can say what to change. */
          types: Array<{ type: string; sources: TagSource[] }>
      }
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
    /** The tag matches a type's pattern, but carries no version of the type's scheme. */
    | { ok: false; reason: 'version_unreadable'; types: Array<{ type: string; scheme: string }> }
    /**
     * A type that takes this source has a tag pattern, version format or branch glob that cannot be used.
     * It refuses the announce even when another type matches: the broken one might have been the one.
     */
    | {
          ok: false
          reason: 'invalid_pattern'
          types: BrokenType[]
      }

const takesSource = (type: ReleaseType, source: TagSource) =>
    type.detection.sources.some(
        (detection) =>
            detection.kind === source.kind &&
            (detection.source === undefined || detection.source === source.source) &&
            (detection.workflow === undefined || detection.workflow === source.workflow) &&
            (source.conclusion === undefined || detection.conclusion.includes(source.conclusion))
    )

/** The part of a release type that could not be used, for the error that sends the user to it. */
export type TypePart = 'tag pattern' | 'version format' | 'branches'

export interface BrokenType {
    type: string
    part: TypePart
    message: string
    /** What names the message, where it has an id. */
    words?: Words | undefined
}

/**
 * Runs one step on a part of the type, turning an error the settings cause (a pattern RE2 refuses, a
 * version format that cannot be used) into a report of that part. Any other error is a bug, not the
 * user's to fix: it is thrown on.
 */
function checkPart<T>(
    part: TypePart,
    step: () => T
): { ok: true; value: T } | { ok: false; part: TypePart; message: string; words?: Words | undefined } {
    try {
        return { ok: true, value: step() }
    } catch (error) {
        if (error instanceof ExpressionError || error instanceof VersionFormatError) {
            const { message, words } = error

            return { ok: false, part, message, ...(words && { words }) }
        }

        throw error
    }
}

/** The type's tag pattern takes the whole tag. */
function patternMatches(tag: string, type: ReleaseType): boolean {
    const { syntax, value } = type.matching.tagPattern

    return syntax === 'glob' ? globMatches(tag, value) : re2FullMatch(tag, value)
}

/**
 * What one release type makes of a tag on its own: its detection takes the source (kind, repository, workflow
 * and conclusion), its tag pattern matches the whole tag, the tag carries a version of its scheme, and the
 * branch, when known, is one of its branches.
 */
function readType(type: ReleaseType, { tag, source, branch }: TagInput): TypeMatch {
    if (!takesSource(type, source)) {
        return {
            ok: false,
            reason: 'source_not_accepted',
            types: [
                {
                    type: type.id,
                    sources: type.detection.sources.map(({ kind, source, workflow, conclusion }) => ({
                        kind,
                        ...(source && { source }),
                        ...(workflow && { workflow }),
                        ...(conclusion.length < 2 && { conclusion: conclusion[0] })
                    }))
                }
            ]
        }
    }

    const broken = ({ part, message, words }: Omit<BrokenType, 'type'>): TypeMatch => ({
        ok: false,
        reason: 'invalid_pattern',
        types: [{ type: type.id, part, message, ...(words && { words }) }]
    })
    const pattern = checkPart('tag pattern', () => patternMatches(tag, type))

    if (!pattern.ok) return broken(pattern)

    if (!pattern.value) {
        return {
            ok: false,
            reason: 'no_match',
            expected: [{ type: type.id, pattern: type.matching.tagPattern.value }]
        }
    }

    const version = checkPart('version format', () => parseVersion(tag, type.version))

    if (!version.ok) return broken(version)

    if (!version.value) {
        return {
            ok: false,
            reason: 'version_unreadable',
            types: [{ type: type.id, scheme: type.version.scheme }]
        }
    }

    const { branches } = type.matching
    const allowed = checkPart(
        'branches',
        () => !branch || branches.length === 0 || branches.some((glob) => globMatches(branch, glob))
    )

    if (!allowed.ok) return broken(allowed)

    return allowed.value
        ? { ok: true, type, version: version.value }
        : {
              ok: false,
              reason: 'branch_not_allowed',
              branch: branch as string,
              types: [{ type: type.id, branches }]
          }
}

/**
 * What release types come to together, from what each made of the tag on its own: `matchReleaseType` ends
 * here, and so does a caller that reads them one at a time.
 */
export function decideMatch(each: readonly TypeMatch[]): TypeMatch {
    const of = <Reason extends Extract<TypeMatch, { ok: false }>['reason']>(reason: Reason) =>
        each.filter(
            (match): match is Extract<TypeMatch, { reason: Reason }> => !match.ok && match.reason === reason
        )
    // The same for every type: it is about the tag alone.
    const [invalidTag] = of('invalid_tag')

    if (invalidTag) return invalidTag

    const refusedSource = of('source_not_accepted')

    if (refusedSource.length === each.length) {
        return {
            ok: false,
            reason: 'source_not_accepted',
            types: refusedSource.flatMap((match) => match.types)
        }
    }

    // A type that cannot be read might have been the one: refuse rather than hand the tag to another.
    const broken = of('invalid_pattern').flatMap((match) => match.types)

    if (broken.length > 0) return { ok: false, reason: 'invalid_pattern', types: broken }

    const matches = each.filter((match) => match.ok)

    if (matches.length > 1) {
        return { ok: false, reason: 'ambiguous', types: matches.map((match) => match.type.id) }
    }

    if (matches[0]) return matches[0]

    const elsewhere = of('branch_not_allowed')

    if (elsewhere[0]) {
        return {
            ok: false,
            reason: 'branch_not_allowed',
            branch: elsewhere[0].branch,
            types: elsewhere.flatMap((match) => match.types)
        }
    }

    const unreadable = of('version_unreadable').flatMap((match) => match.types)

    if (unreadable.length > 0) return { ok: false, reason: 'version_unreadable', types: unreadable }

    return { ok: false, reason: 'no_match', expected: of('no_match').flatMap((match) => match.expected) }
}

/**
 * The release type that takes `tag` (see `readType` for what taking it asks), or why none does. `typeId`
 * narrows it to one type.
 */
export function matchReleaseType(releaseTypes: readonly ReleaseType[], input: TagInput): TypeMatch {
    const { tag, typeId } = input

    if (tag.length > MAX_TAG_LENGTH) {
        return {
            ok: false,
            reason: 'invalid_tag',
            fault: 'long',
            message: `is longer than ${MAX_TAG_LENGTH} characters`
        }
    }

    if (tag !== tag.trim()) {
        // A tag is the release's identity: `v1.2.3 ` must not become a second release next to `v1.2.3`.
        return {
            ok: false,
            reason: 'invalid_tag',
            fault: 'spaces',
            message: 'has spaces at its start or end'
        }
    }

    if (tag === '' || hasUnsafeChars(tag)) {
        return {
            ok: false,
            reason: 'invalid_tag',
            fault: 'unsafe',
            message: 'is empty, or has control characters or broken Unicode'
        }
    }

    const named = typeId === undefined ? releaseTypes : releaseTypes.filter((type) => type.id === typeId)

    if (typeId !== undefined && named.length === 0) {
        return { ok: false, reason: 'unknown_type', typeId }
    }

    return decideMatch(named.map((type) => readType(type, input)))
}

export type FieldValue = string | number | boolean | null | FieldValue[] | { [key: string]: FieldValue }

export interface FieldIssue {
    field: string
    message: string
    words?: Words
}

export interface ResolvedFields {
    fields: Record<string, FieldValue>
    /** Required fields with no value. */
    missing: string[]
    /** Values of the wrong type or shape: the announce is refused with these. */
    issues: FieldIssue[]
    /** Defaults that could not render: the field is left empty, the announce goes on. */
    warnings: FieldIssue[]
    /** Fields whose value the payload gave, rather than the stored value or a default. */
    given: string[]
}

const MAX_TEXT = 2000
const MAX_JSON = 16 * 1024
const MAX_JSON_DEPTH = 64

/** The value nests arrays or objects more than `max` levels deep; walked without recursion. */
function deeperThan(value: unknown, max: number): boolean {
    const stack: Array<[unknown, number]> = [[value, 0]]

    while (stack.length > 0) {
        const [item, depth] = stack.pop() as [unknown, number]

        if (item !== null && typeof item === 'object') {
            if (depth >= max) {
                return true
            }

            for (const child of Object.values(item)) {
                stack.push([child, depth + 1])
            }
        }
    }

    return false
}

/** Postgres jsonb refuses U+0000 and broken Unicode in any string or key. */
const unsafeJson = (value: unknown): boolean =>
    typeof value === 'string'
        ? value.includes('\u0000') || LONE_SURROGATE.test(value)
        : Array.isArray(value)
          ? value.some(unsafeJson)
          : value !== null &&
            typeof value === 'object' &&
            Object.entries(value).some(([key, item]) => unsafeJson(key) || unsafeJson(item))
/**
 * An image reference in the distribution grammar: an optional registry (any case, with a dot or a port,
 * or localhost),
 * lowercase path components joined by `.`, `_`, `__` or hyphens, then a tag, a digest, or a tag pinned by
 * its digest. Matched with RE2, so its length cannot slow it down.
 */
const IMAGE_REF = (() => {
    const host = '[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?'
    const path = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*'
    const digest = '@sha256:[a-f0-9]{64}'

    // The first component is a registry only when it has a dot or a port, or is localhost.
    const registry = `(?:(?:${host}(?:\\.${host})+|localhost)(?::[0-9]{1,5})?|${host}:[0-9]{1,5})`

    return `(?:${registry}/)?${path}(?:/${path})*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}(?:${digest})?|${digest})`
})()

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

/** Why a value does not fit its field. */
interface Unfit {
    /** Follows the field's label. */
    message: string
    /** The warning of a default that does not fit. */
    ofDefault: () => Omit<FieldIssue, 'field'>
    /** What names the refusal of a value that was sent. */
    sent: (label: string, message: string) => Words
}

/** A default renders as a text, so what only another value can be refused for has no words to name it by. */
const unfit = (
    message: string,
    sent: Unfit['sent'],
    named?: (ofDefault: string) => Omit<FieldIssue, 'field'>
): Unfit => {
    const whole = `default ${message}`

    return { message, sent, ofDefault: () => named?.(whole) ?? { message: whole } }
}

/** A refusal of a sent value that says nothing but the field's label. */
const plain =
    (
        id: `release.field_invalid.${'text' | 'unsafe' | 'url' | 'number' | 'image_ref' | 'json_unsafe' | 'datetime'}`
    ) =>
    (label: string, message: string) =>
        said(id, { params: { label }, message }).words

/** The value as the field's type stores it, or a message saying what is wrong with it. */
function coerce(def: FieldDef, value: unknown): { value: FieldValue } | Unfit {
    switch (def.type) {
        case 'text':
            if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
                return unfit('must be text', plain('release.field_invalid.text'))
            }

            if (String(value).length > MAX_TEXT) {
                return unfit(
                    `must be at most ${MAX_TEXT} characters`,
                    (label, message) =>
                        said('release.field_invalid.long', { params: { label, max: MAX_TEXT }, message })
                            .words,
                    (message) => said('release.default_unfit.long', { params: { max: MAX_TEXT }, message })
                )
            }

            return hasUnsafeChars(String(value), true)
                ? unfit(
                      'must not contain control characters or broken Unicode',
                      plain('release.field_invalid.unsafe'),
                      (message) => said('release.default_unfit.unsafe', { message })
                  )
                : { value: String(value) }
        case 'url':
            return typeof value === 'string' && isHttpsUrl(value)
                ? { value }
                : unfit('must be an https:// URL', plain('release.field_invalid.url'), (message) =>
                      said('release.default_unfit.url', { message })
                  )
        case 'number': {
            // Decimal only: `Number` would also read 0x10, 0o7 and 0b11.
            const number =
                typeof value === 'string'
                    ? /^-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/.test(value.trim())
                        ? Number(value)
                        : undefined
                    : value

            return typeof number === 'number' && Number.isFinite(number)
                ? { value: number }
                : unfit('must be a number', plain('release.field_invalid.number'), (message) =>
                      said('release.default_unfit.number', { message })
                  )
        }
        case 'enum':
            return typeof value === 'string' && (def.options ?? []).includes(value)
                ? { value }
                : unfit(
                      `must be one of ${(def.options ?? []).join(', ')}`,
                      (label, message) =>
                          said('release.field_invalid.enum', {
                              params: { label, options: def.options ?? [] },
                              message
                          }).words,
                      (message) =>
                          said('release.default_unfit.enum', {
                              params: { options: def.options ?? [] },
                              message
                          })
                  )
        case 'image_ref':
            // Grant's own pattern, which is no part of what a config comes to.
            return typeof value === 'string' &&
                value.length <= 512 &&
                compilingFreely(() => re2FullMatch(value, IMAGE_REF))
                ? { value }
                : unfit(
                      'must be an image reference such as registry.example.com/acme/web:v1.4.2, acme/web@sha256:… or acme/web:v1.4.2: a name in lowercase, with a tag, a digest or both',
                      plain('release.field_invalid.image_ref'),
                      (message) => said('release.default_unfit.image_ref', { message })
                  )
        case 'json': {
            // Before anything recursive (stringify, the checks below, canonicalJson later) walks it.
            if (deeperThan(value, MAX_JSON_DEPTH)) {
                return unfit(
                    `must be JSON nested at most ${MAX_JSON_DEPTH} levels deep`,
                    (label, message) =>
                        said('release.field_invalid.json_depth', {
                            params: { label, depth: MAX_JSON_DEPTH },
                            message
                        }).words
                )
            }

            const text = JSON.stringify(value)

            if (text === undefined || text.length > MAX_JSON) {
                return unfit(
                    `must be JSON of at most ${MAX_JSON / 1024} KB`,
                    (label, message) =>
                        said('release.field_invalid.json_size', {
                            params: { label, kb: MAX_JSON / 1024 },
                            message
                        }).words,
                    (message) =>
                        said('release.default_unfit.json_size', { params: { kb: MAX_JSON / 1024 }, message })
                )
            }

            const json = JSON.parse(text) as FieldValue

            return unsafeJson(json)
                ? unfit(
                      'must not contain the character U+0000 or broken Unicode',
                      plain('release.field_invalid.json_unsafe'),
                      (message) => said('release.default_unfit.json_unsafe', { message })
                  )
                : { value: json }
        }
        case 'datetime': {
            // Stored as one instant in one form, so the same time written another way is not a change.
            const instant = typeof value === 'string' ? parseTimestamp(value) : undefined

            return instant
                ? { value: instant.toISOString() }
                : unfit(
                      'must be an RFC 3339 time with Z or an offset',
                      plain('release.field_invalid.datetime'),
                      (message) => said('release.default_unfit.datetime', { message })
                  )
        }
    }
}

const empty = (value: unknown) => value === undefined || value === null || value === ''

/** The names of `release` that every announce has, and never blank. */
const ALWAYS_ANNOUNCED = new Set(['release.tag', 'release.type', 'release.version.raw'])

/**
 * Whether `def.default` gives every release of its type a value, as `resolveFields` applies it: a literal
 * the field takes, or a template that cannot come out blank or fail to render.
 */
export function defaultFills(def: FieldDef): boolean {
    const ast = def.default === null ? undefined : parseTemplate(def.default).ast

    if (!ast) return false
    if (ast.parts.every((part) => part.kind === 'text')) {
        const value = ast.parts.map((part) => part.value).join('')

        return value.trim() !== '' && !('message' in coerce(def, value))
    }

    return (
        // Any other filter may fail on what it is given, and then the field is left out.
        ast.parts.every(
            (part) => part.kind === 'text' || part.filters.every((filter) => filter.name === 'default')
        ) &&
        ast.parts.some((part) =>
            part.kind === 'text'
                ? part.value.trim() !== ''
                : ALWAYS_ANNOUNCED.has(part.path.join('.')) ||
                  part.filters.some((filter) => String(filter.args[0] ?? '').trim() !== '')
        )
    )
}

/**
 * The release's custom fields from the announce payload: each from its `from` path (default
 * `fields.<key>`), else the value already stored for the same build (`stored`), else its default template
 * rendered with the `release` namespace (before enrich). A field an announce leaves out keeps its value.
 */
export function resolveFields(
    defs: readonly FieldDef[],
    payload: Record<string, unknown>,
    release: Record<string, unknown>,
    stored: Readonly<Record<string, FieldValue>> = {}
): ResolvedFields {
    const out: ResolvedFields = { fields: {}, missing: [], issues: [], warnings: [], given: [] }

    for (const def of defs) {
        let value = pick(payload, def.from ?? `fields.${def.key}`)
        const given = !empty(value)

        if (given) {
            out.given.push(def.key)
        } else if (Object.hasOwn(stored, def.key) && !empty(stored[def.key])) {
            // Accepted when it was announced: kept as it is, even if the type's rules have changed since.
            out.fields[def.key] = stored[def.key] as FieldValue
            continue
        }

        if (!given && def.default !== null) {
            const rendered = render(
                def.default,
                { release },
                { context: 'field.default', target: 'text', strict: false }
            )

            if (rendered.error) {
                const why = rendered.error.message

                out.warnings.push({
                    field: def.key,
                    ...said('release.default_not_rendered', {
                        params: { why },
                        message: `default could not render: ${why}`
                    })
                })
            } else if (rendered.value !== '' && rendered.value !== null) {
                value = rendered.value
            }
        }

        if (empty(value)) {
            if (def.required) {
                out.missing.push(def.key)
            }

            continue
        }

        const result = coerce(def, value)

        if (!('message' in result)) {
            out.fields[def.key] = result.value
        } else if (given) {
            const message = `${def.label} ${result.message}`

            out.issues.push({ field: def.key, message, words: result.sent(def.label, message) })
        } else {
            // Only what the caller sent can refuse the announce; a default that does not fit is left out.
            out.warnings.push({ field: def.key, ...result.ofDefault() })

            if (def.required) {
                out.missing.push(def.key)
            }
        }
    }

    // A field the type does not have is ignored, and said so: a typo must not pass for a value.
    // The keys of `fields` some definition reads: the first segment after `fields.` of each path, so
    // `fields.docker.image` reads the key `docker`, and a key `docker.image` sent with a dot in it is read by
    // nothing.
    const read = new Set(
        defs.flatMap((def) => {
            const [root, first] = (def.from ?? `fields.${def.key}`).split('.')

            return root === 'fields' && first !== undefined ? [first] : []
        })
    )
    const sent = payload.fields

    if (sent && typeof sent === 'object' && !Array.isArray(sent)) {
        for (const key of Object.keys(sent)) {
            if (!read.has(key)) {
                out.warnings.push({
                    field: key,
                    ...said('release.field_unknown', {
                        params: { field: key },
                        message: `${key} is not a field of this release type and was ignored`
                    })
                })
            }
        }
    }

    return out
}
