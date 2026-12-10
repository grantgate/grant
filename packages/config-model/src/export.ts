// SPDX-License-Identifier: Apache-2.0
// The export envelope and its placeholders (.plan/03 §21, 14 §2): reading an export or a template, where its
// `${NAME}` placeholders stand, and binding them to the values someone importing it chose. Pure: the server
// decides who may import and stores the result as a draft, never published straight away (04 D-04.8).

import { z } from 'zod'
import { type ConfigIssue, configIssue, type Segment } from './issues.ts'
import { cloneJson } from './json.ts'
import { type ParseResult, parseConfig, toIssues } from './parse.ts'
import { iconName, label, line, PLACEHOLDER, text, VAR_NAME } from './primitives.ts'
import { LIMITS } from './schema.ts'

export const EXPORT_VERSION = 1
export const EXPORT_KINDS = ['grant.project', 'grant.template'] as const

const NAME = /^[A-Z][A-Z0-9_]*$/
const SEMVER = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
/** What an import accepts besides the document: placeholders, secrets and a template's docs. */
export const EXPORT_LIMITS = { placeholders: 100, options: 50, readmeChars: 20_000 } as const

const cfg = (code: string) => ({ params: { cfg: code } })

const connectionPlaceholder = z.strictObject({
    type: z.literal('connection'),
    capability: z.enum(['executor', 'notifier', 'source']).optional(),
    connectorKind: z
        .string()
        .regex(/^[a-z][a-z0-9_-]{0,39}$/)
        .optional(),
    description: text(300).default('')
})

const valuePlaceholder = z.strictObject({
    type: z.literal('value'),
    description: text(300).default(''),
    example: line(1000).optional(),
    // Shown as a hint only: a pattern from an untrusted file is never run on the server (13).
    pattern: line(500).optional(),
    default: line(1000).optional(),
    options: z.array(line(1000, 1)).min(1).max(EXPORT_LIMITS.options).optional(),
    format: z.literal('email').optional(),
    /** Only in `guards.*.users[]`: one element becomes every email chosen. */
    multiple: z.boolean().default(false),
    /** Skipped: a list element is removed, a single field takes `default`. */
    optional: z.boolean().default(false)
})

const placeholder = z.discriminatedUnion('type', [connectionPlaceholder, valuePlaceholder])

export type PlaceholderDeclaration = z.output<typeof placeholder>

const envelopeSchema = z.strictObject({
    kind: z.enum(EXPORT_KINDS),
    exportVersion: z.int().min(1),
    grantVersion: z
        .string()
        .regex(SEMVER, { message: 'Expected a version such as 0.1.0', ...cfg('CFG-103') }),
    exportedAt: z.iso.datetime({ offset: true }).optional(),
    // Template-only (14 §2.2): read and kept, not used by the import itself.
    metadata: z
        .strictObject({
            id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,47}$/),
            name: label,
            version: z.string().regex(SEMVER),
            description: text(200),
            tags: z.array(line(40, 1)).max(8).default([]),
            icon: iconName.optional(),
            author: line(100).optional(),
            license: line(40).optional(),
            requires: z
                .strictObject({
                    connectors: z.array(line(40, 1)).max(20).default([]),
                    executorKinds: z.array(line(60, 1)).max(20).default([])
                })
                .optional()
        })
        .optional(),
    docs: z
        .strictObject({ summary: text(300).optional(), readme: text(EXPORT_LIMITS.readmeChars).optional() })
        .optional(),
    placeholders: z
        .record(
            z.string().regex(NAME, { message: 'Expected a name such as REPO', ...cfg('CFG-104') }),
            placeholder
        )
        .refine((all) => Object.keys(all).length <= EXPORT_LIMITS.placeholders, {
            message: `At most ${EXPORT_LIMITS.placeholders} placeholders`,
            ...cfg('CFG-113')
        })
        .default({}),
    secrets: z
        .array(z.strictObject({ name: z.string().regex(VAR_NAME), description: text(300).default('') }))
        .max(LIMITS.secrets)
        .default([]),
    document: z.unknown()
})

export type ExportEnvelope = z.output<typeof envelopeSchema>

/** Where a placeholder may stand (03 §21.2): never in CEL, a template, an id or a label. */
export type PlaceholderSlot = 'connection' | 'channel_target' | 'user' | 'variable' | 'repo'

/** The slot a value at `pointer` of the document fills, or null where a placeholder is not allowed. */
export function placeholderSlot(pointer: readonly Segment[]): PlaceholderSlot | null {
    const [first, index, field, ...rest] = pointer
    const n = pointer.length

    if (pointer[n - 1] === 'connection') {
        return 'connection'
    }

    if (typeof index === 'number' && rest.length === 0) {
        if (first === 'channels' && field === 'target') {
            return 'channel_target'
        }

        if (first === 'variables' && field === 'value') {
            return 'variable'
        }

        if (first === 'sources' && field === 'repo') {
            return 'repo'
        }
    }

    // guards.<run|approve>.users[i], wherever guards stand (actions today).
    if (
        n >= 4 &&
        typeof pointer[n - 1] === 'number' &&
        pointer[n - 2] === 'users' &&
        pointer[n - 4] === 'guards'
    ) {
        return 'user'
    }

    return null
}

export interface PlaceholderUse {
    name: string
    pointer: Segment[]
    slot: PlaceholderSlot | null
}

/** Every string of the document that is a whole `${NAME}` placeholder, in document order. */
export function findPlaceholders(document: unknown): PlaceholderUse[] {
    const uses: PlaceholderUse[] = []
    const stack: [unknown, Segment[]][] = [[document, []]]

    while (stack.length > 0) {
        const [value, pointer] = stack.pop() as [unknown, Segment[]]

        if (typeof value === 'string') {
            const match = PLACEHOLDER.exec(value)

            if (match) {
                uses.push({ name: match[1] as string, pointer, slot: placeholderSlot(pointer) })
            }
        } else if (Array.isArray(value)) {
            for (let index = value.length - 1; index >= 0; index--) {
                stack.push([value[index], [...pointer, index]])
            }
        } else if (value !== null && typeof value === 'object') {
            for (const key of Object.keys(value).reverse()) {
                stack.push([(value as Record<string, unknown>)[key], [...pointer, key]])
            }
        }
    }

    return uses
}

export interface ReadExport {
    /** Present when the envelope itself is sound, even if its document has issues. */
    envelope?: ExportEnvelope
    /** The document as parsed and normalized, when it has no error. */
    parsed?: ParseResult
    /** Each declared placeholder, with where the document uses it. */
    placeholders: Array<{ name: string; declaration: PlaceholderDeclaration; uses: string[] }>
    /** Pointers start at the envelope: `document.actions[ota]…` for the document's own. */
    issues: ConfigIssue[]
}

/** Major, minor and patch of a version, for comparing. */
const versionParts = (version: string) => (SEMVER.exec(version) ?? []).slice(1, 4).map(Number)

/** `a` is newer than `b`, by major, minor and patch (pre-release tags are not compared). */
export function isNewerVersion(a: string, b: string) {
    const [x, y] = [versionParts(a), versionParts(b)]

    for (let at = 0; at < 3; at++) {
        if ((x[at] ?? 0) !== (y[at] ?? 0)) {
            return (x[at] ?? 0) > (y[at] ?? 0)
        }
    }

    return false
}

/**
 * Reads an export or template envelope (03 §21.1): the envelope, its document as any draft would be read
 * (migrated to the current schemaVersion, 03 §20), and where its placeholders stand. Placeholders outside
 * the fields 03 §21.2 allows, undeclared ones, and ones of the wrong type are errors.
 *
 * `grantVersion` is the server's own: an export that needs a newer Grant is refused. A development build
 * (0.0.0, with any pre-release tag) refuses none.
 */
export function readExport(input: unknown, options: { grantVersion?: string } = {}): ReadExport {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        return {
            placeholders: [],
            issues: [configIssue(input, 'CFG-100', [], 'An export must be a JSON object')]
        }
    }

    const result = envelopeSchema.safeParse(input)

    if (!result.success) {
        return { placeholders: [], issues: result.error.issues.flatMap((item) => toIssues(input, item)) }
    }

    const envelope = result.data
    const at = (code: string, pointer: Segment[], message: string, params?: Record<string, unknown>) =>
        configIssue(input, code, pointer, message, params)

    if (envelope.exportVersion > EXPORT_VERSION) {
        return {
            placeholders: [],
            issues: [
                at(
                    'CFG-107',
                    ['exportVersion'],
                    `exportVersion ${envelope.exportVersion} is newer than this server reads`,
                    {
                        n: envelope.exportVersion
                    }
                )
            ]
        }
    }

    const server = options.grantVersion

    if (server && isNewerVersion(server, '0.0.0') && isNewerVersion(envelope.grantVersion, server)) {
        return {
            placeholders: [],
            issues: [
                at('CFG-107', ['grantVersion'], `This export needs Grant ${envelope.grantVersion} or newer`, {
                    needs: envelope.grantVersion
                })
            ]
        }
    }

    const issues: ConfigIssue[] = []
    const parsed = parseConfig(envelope.document)

    for (const issue of parsed.issues) {
        issues.push(at(issue.code, ['document', ...issue.pointer], issue.message, issue.params))
    }

    const uses = findPlaceholders(envelope.document)
    const used = new Map<string, string[]>()

    for (const use of uses) {
        const pointer = ['document', ...use.pointer]
        const declaration = envelope.placeholders[use.name]
        const path = at('', pointer, '').path

        used.set(use.name, [...(used.get(use.name) ?? []), path])

        if (use.slot === null) {
            issues.push(
                at(
                    'CFG-605',
                    pointer,
                    `Placeholder \`${use.name}\` cannot stand here: only in a connection, channels[].target, guards.*.users[], variables[].value or sources[].repo`,
                    { name: use.name }
                )
            )
        } else if (!declaration) {
            issues.push(
                at('CFG-606', pointer, `Placeholder \`${use.name}\` is not declared in \`placeholders\``, {
                    name: use.name
                })
            )
        } else if ((declaration.type === 'connection') !== (use.slot === 'connection')) {
            issues.push(
                at(
                    'CFG-607',
                    pointer,
                    `Placeholder \`${use.name}\` is a ${declaration.type} placeholder and cannot fill this field`,
                    { name: use.name, type: declaration.type }
                )
            )
        } else if (declaration.type === 'value' && declaration.multiple && use.slot !== 'user') {
            issues.push(
                at(
                    'CFG-607',
                    pointer,
                    `Placeholder \`${use.name}\` takes several values: only in guards.*.users[]`,
                    {
                        name: use.name,
                        type: 'value'
                    }
                )
            )
        }
    }

    for (const name of Object.keys(envelope.placeholders)) {
        if (!used.has(name)) {
            issues.push(
                at('CFG-706', ['placeholders', name], `placeholder \`${name}\` is declared but never used`, {
                    kind: 'placeholder',
                    name
                })
            )
        }
    }

    return {
        envelope,
        parsed,
        placeholders: Object.entries(envelope.placeholders).map(([name, declaration]) => ({
            name,
            declaration,
            uses: used.get(name) ?? []
        })),
        issues
    }
}

/** What someone importing chose for a value placeholder: text, several emails (`multiple`), or skipped. */
export type Binding = string | string[] | null

export interface BoundExport {
    /** The document with every chosen value in place; unbound placeholders stay as `${NAME}`. */
    document?: unknown
    /** Connection placeholders nobody could bind yet: they stay, and publishing reports them (CFG-604). */
    unboundConnections: string[]
    /** Pointers start at the envelope, as in `readExport`. */
    issues: ConfigIssue[]
}

const EMAIL = z.email()
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
const CONTROL = /[\u0000-\u001f\u007f]/

/**
 * Puts the chosen values in place of the envelope's value placeholders (14 §2.3). Every required value
 * placeholder needs a value (CFG-604); a value must be one of `options` and an email where `format` says
 * so (CFG-608). Connection placeholders stay until the organization has connections to bind them to.
 */
export function bindExport(
    read: ReadExport,
    bindings: Readonly<Record<string, Binding | undefined>>
): BoundExport {
    const envelope = read.envelope

    if (!envelope) {
        return { unboundConnections: [], issues: read.issues }
    }

    const issues: ConfigIssue[] = []
    const at = (code: string, pointer: Segment[], message: string, params?: Record<string, unknown>) =>
        configIssue(envelope, code, pointer, message, params)

    for (const name of Object.keys(bindings)) {
        if (!Object.hasOwn(envelope.placeholders, name)) {
            issues.push(
                at('CFG-606', ['placeholders'], `There is no placeholder \`${name}\` to bind`, { name })
            )
        }
    }

    const chosen = new Map<string, string[] | null>()

    for (const [name, declaration] of Object.entries(envelope.placeholders)) {
        if (declaration.type !== 'value') {
            continue
        }

        const given = bindings[name]
        const values = given === undefined || given === null ? [] : Array.isArray(given) ? given : [given]
        const pointer = ['placeholders', name]

        if (values.length === 0 || values.every((value) => value === '')) {
            if (declaration.optional || declaration.default !== undefined) {
                chosen.set(name, declaration.default !== undefined ? [declaration.default] : null)
                continue
            }

            issues.push(at('CFG-604', pointer, `Placeholder \`${name}\` is not bound`, { name }))
            continue
        }

        if (values.length > 1 && !declaration.multiple) {
            issues.push(at('CFG-608', pointer, `Placeholder \`${name}\` takes one value`, { name }))
            continue
        }

        const wrong = values.find(
            (value) =>
                typeof value !== 'string' ||
                value.length > 1000 ||
                CONTROL.test(value) ||
                PLACEHOLDER.test(value) ||
                (declaration.options !== undefined && !declaration.options.includes(value)) ||
                (declaration.format === 'email' && !EMAIL.safeParse(value).success)
        )

        if (wrong !== undefined) {
            issues.push(
                at(
                    'CFG-608',
                    pointer,
                    declaration.options
                        ? `Placeholder \`${name}\` must be one of ${declaration.options.map((each) => `\`${each}\``).join(', ')}`
                        : declaration.format === 'email'
                          ? `Placeholder \`${name}\` must be an email address`
                          : `Placeholder \`${name}\` must be one line of text up to 1000 characters`,
                    { name }
                )
            )
            continue
        }

        chosen.set(name, values)
    }

    if (issues.length > 0) {
        return { unboundConnections: [], issues }
    }

    const document = cloneJson(envelope.document)
    // Deepest and last first, so removing a list element leaves the pointers still to visit intact.
    const uses = findPlaceholders(document).reverse()

    // A skipped placeholder with no default leaves a list without its element, but a single field empty.
    for (const use of uses) {
        if (chosen.get(use.name) === null && use.slot !== 'user') {
            issues.push(
                at(
                    'CFG-604',
                    ['document', ...use.pointer],
                    `Placeholder \`${use.name}\` needs a value here`,
                    {
                        name: use.name
                    }
                )
            )
        }
    }

    if (issues.length > 0) {
        return { unboundConnections: [], issues }
    }

    for (const use of uses) {
        const values = chosen.get(use.name)

        if (values === undefined) {
            continue
        }

        const parent = use.pointer
            .slice(0, -1)
            .reduce<unknown>(
                (node, segment) => (node as Record<string | number, unknown>)[segment],
                document
            ) as Record<string | number, unknown> | unknown[]
        const last = use.pointer.at(-1) as string | number

        if (Array.isArray(parent) && typeof last === 'number' && use.slot === 'user') {
            parent.splice(last, 1, ...(values ?? []))
        } else if (values !== null) {
            ;(parent as Record<string | number, unknown>)[last] = values[0]
        }
    }

    return {
        document,
        unboundConnections: Object.entries(envelope.placeholders)
            .filter(([, declaration]) => declaration.type === 'connection')
            .map(([name]) => name),
        issues: []
    }
}
