// SPDX-License-Identifier: Apache-2.0
// The export envelope and its placeholders (.plan/03 §21, 14 §2): reading an export or a template, where its
// `${NAME}` placeholders stand, and binding them to the values someone importing it chose. Pure: the server
// decides who may import and stores the result as a draft, never published straight away (04 D-04.8).

import { said, type Words } from '@grantgate/words'
import { z } from 'zod'
import { type ConfigIssue, configIssue, headerNameHider, type Segment, type Written } from './issues.ts'
import { cloneJson, walkJson } from './json.ts'
import { migrate } from './migrate.ts'
import { type ParseResult, parseConfig, toIssues } from './parse.ts'
import { cfg, FORBIDDEN_KEYS, iconName, label, line, PLACEHOLDER, text, VAR_NAME } from './primitives.ts'
import type { OrgConnection } from './references.ts'
import { EXECUTOR_CONFIG_KEYS, LIMITS } from './schema.ts'
import { postsToWebhook } from './target.ts'
import { holdsUrl } from './url.ts'

export const EXPORT_VERSION = 1
export const EXPORT_KINDS = ['grant.project', 'grant.template'] as const

/** A placeholder's name: as long as a variable's at most, so every name an export may declare can be bound. */
const NAME = /^[A-Z][A-Z0-9_]{0,63}$/
/** A built-in template's id, as the export schema allows it. */
export const TEMPLATE_ID = /^[a-z0-9][a-z0-9-]{1,47}$/
const SEMVER = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
/** What an import accepts besides the document: placeholders, secrets and a template's docs. */
export const EXPORT_LIMITS = {
    placeholders: 100,
    options: 50,
    readmeChars: 20_000,
    /** Everything but the document: placeholders, secrets, metadata and docs. */
    envelopeBytes: 128 * 1024
} as const

const isVersion = (value: string) => SEMVER.test(value)

/** Why a value chosen for a placeholder does not fit. */
type Why = { message: string; words: Words }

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
    /** Only in a list of people (`guards.*.users[]`, environment approvers): one element becomes every email. */
    multiple: z.boolean().default(false),
    /**
     * May be left empty, which removes its element from a list of people. A single field cannot be left
     * empty; `default` fills a value that is not given at all.
     */
    optional: z.boolean().default(false)
})

export const placeholderSchema = z.discriminatedUnion('type', [connectionPlaceholder, valuePlaceholder])

export type PlaceholderDeclaration = z.output<typeof placeholderSchema>

/** An export file: what import reads and export writes (14 §2). */
export const exportEnvelopeSchema = z
    .strictObject({
        kind: z.enum(EXPORT_KINDS),
        exportVersion: z.int().min(1),
        grantVersion: z
            .string()
            .refine(
                isVersion,
                cfg('CFG-103', said('CFG-103.grant_version', { message: 'Expected a version such as 0.1.0' }))
            ),
        exportedAt: z.iso.datetime({ offset: true }).optional(),
        // Template-only (14 §2.2): read and kept, not used by the import itself.
        metadata: z
            .strictObject({
                id: z.string().regex(TEMPLATE_ID),
                name: label,
                version: z
                    .string()
                    .refine(
                        isVersion,
                        cfg(
                            'CFG-103',
                            said('CFG-103.template_release', { message: 'Expected a version such as 1.2.0' })
                        )
                    ),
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
            .strictObject({
                summary: text(300).optional(),
                readme: text(EXPORT_LIMITS.readmeChars).optional()
            })
            .optional(),
        placeholders: z
            .record(z.string(), placeholderSchema)
            .superRefine((all, context) => {
                for (const name of Object.keys(all)) {
                    if (!NAME.test(name)) {
                        context.addIssue({
                            code: 'custom',
                            path: [name],
                            ...cfg(
                                'CFG-104',
                                said('CFG-104.placeholder', {
                                    message:
                                        'Expected a placeholder name such as REPO: capitals, digits and _'
                                })
                            )
                        })
                    }
                }
            })
            .refine(
                (all) => Object.keys(all).length <= EXPORT_LIMITS.placeholders,
                cfg(
                    'CFG-113',
                    said('CFG-113.placeholders', {
                        params: { max: EXPORT_LIMITS.placeholders },
                        message: `At most ${EXPORT_LIMITS.placeholders} placeholders`
                    })
                )
            )
            .default({}),
        secrets: z
            .array(z.strictObject({ name: z.string().regex(VAR_NAME), description: text(300).default('') }))
            .max(LIMITS.secrets)
            .default([]),
        // The document itself, never JSON text of it: what is bound and stored is this object.
        document: z
            .unknown()
            .refine(
                (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
                cfg(
                    'CFG-100',
                    said('CFG-100.export_document', {
                        message: 'The document must be a JSON object: { "schemaVersion": …, "project": … }'
                    })
                )
            )
            .meta({ type: 'object' })
    })
    .superRefine((envelope, context) => {
        // 14 §2.2: a template says what it is, so a gallery can list it and a project can be updated from it.
        if (envelope.kind === 'grant.template' && !envelope.metadata) {
            context.addIssue({
                code: 'custom',
                path: ['metadata'],
                ...cfg(
                    'CFG-102',
                    said('CFG-102.metadata', {
                        message: 'A template needs `metadata` with its id, name, version and description'
                    })
                )
            })
        }
    })

export type ExportEnvelope = z.output<typeof exportEnvelopeSchema>

/** Where a placeholder may stand (03 §21.2): never in CEL, a template, an id or a label. */
export type PlaceholderSlot = 'connection' | 'channel_target' | 'user' | 'variable' | 'repo'

/** A path of the schema: `#` is any list index, a list of names any one of them. */
type Shape = ReadonlyArray<string | readonly string[]>

/** Exactly the fields 03 §21.2 names, at their place in the schema: never a key of a free-form record. */
const SLOTS: ReadonlyArray<readonly [PlaceholderSlot, Shape]> = [
    ['connection', ['sources', '#', 'connection']],
    ['connection', ['channels', '#', 'connection']],
    ['connection', ['environments', '#', 'health', 'connection']],
    ['connection', ['actions', '#', 'executor', 'connection']],
    ['connection', ['actions', '#', 'inputs', '#', 'options', 'remote', 'connection']],
    ['channel_target', ['channels', '#', 'target']],
    ['variable', ['variables', '#', 'value']],
    ['repo', ['sources', '#', 'repo']],
    // The repository a workflow action dispatches to, a source's own more often than not. Only for the
    // executors in REPO_EXECUTORS: to any other, `config.repo` is a free-form key (findPlaceholders checks).
    ['repo', ['actions', '#', 'executor', 'config', EXECUTOR_CONFIG_KEYS.repo]],
    ['user', ['actions', '#', 'guards', ['run', 'approve'], 'users', '#']],
    ['user', ['environments', '#', 'policies', 'approvals', 'approvers', 'users', '#']]
]

type ChannelLike = { kind: string; mode?: string | undefined; target: string }

/**
 * A webhook channel whose target names the secret holding its URL, as it should: shaped as a secret's name.
 * Nothing else checks that it is one, so a target that is the URL itself, its token in it, is not.
 */
export const targetIsSecretName = (channel: ChannelLike) =>
    postsToWebhook(channel) &&
    // A whole `${NAME}` is a secret's name still to be given: an export puts one there for a URL it left out.
    (VAR_NAME.test(channel.target.trim()) || PLACEHOLDER.test(channel.target.trim()))

/**
 * A secret input with a default of any kind. It would be plain text in the configuration, which every member
 * of the organization can read, an expression that spells the value out included.
 */
export const holdsSecretDefault = (input: { type: string; default: unknown }) =>
    input.type === 'secret' && input.default !== null

/** The executors whose `config.repo` names the repository they dispatch to (a `repo` slot, 03 §21.2). */
export const REPO_EXECUTORS: readonly string[] = ['github.workflow_dispatch', 'gitea.workflow_dispatch']

/**
 * The slot a value at `pointer` of `document` fills, or null where a placeholder is not allowed. The
 * document decides one case: `config.repo` is a `repo` slot only for the executors in REPO_EXECUTORS.
 */
export function placeholderSlot(pointer: readonly Segment[], document: unknown): PlaceholderSlot | null {
    const fits = (shape: Shape) =>
        shape.length === pointer.length &&
        shape.every((part, at) => {
            const segment = pointer[at]

            return part === '#'
                ? typeof segment === 'number'
                : typeof part === 'string'
                  ? segment === part
                  : typeof segment === 'string' && part.includes(segment)
        })

    const slot = SLOTS.find(([, shape]) => fits(shape))?.[0] ?? null

    if (slot === 'repo' && pointer[0] === 'actions') {
        const actions = (document as { actions?: unknown } | null)?.actions
        const action = Array.isArray(actions)
            ? (actions[pointer[1] as number] as { executor?: { kind?: unknown } } | undefined)
            : undefined

        return typeof action?.executor?.kind === 'string' && REPO_EXECUTORS.includes(action.executor.kind)
            ? slot
            : null
    }

    return slot
}

export interface PlaceholderUse {
    name: string
    pointer: Segment[]
    slot: PlaceholderSlot | null
}

/**
 * Every string of the document that is a whole `${NAME}` placeholder (spaces around it too, as the fields
 * that trim them read it), in document order. Nothing deeper than a document may be is visited: an export
 * nested further is refused anyway (CFG-407), and walking it would only cost time.
 */
export function findPlaceholders(document: unknown): PlaceholderUse[] {
    const uses: PlaceholderUse[] = []

    walkJson(document, (value, path) => {
        if (path.length > LIMITS.depth + 1) {
            return 'skip'
        }

        if (typeof value === 'string') {
            const match = PLACEHOLDER.exec(value.trim())

            if (match) {
                uses.push({
                    name: match[1] as string,
                    pointer: [...path],
                    slot: placeholderSlot(path, document)
                })
            }
        }

        return undefined
    })

    return uses
}

export interface ReadExport {
    /** Present when the envelope itself is sound, even if its document has issues. */
    envelope?: ExportEnvelope
    /**
     * The document migrated to the current schemaVersion (03 §20), as placeholders are found and bound in:
     * their places are the current schema's. Absent when it could not be read that far.
     */
    document?: Record<string, unknown>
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

/** At most this many placeholder issues are listed: the first ones say what to fix. */
const MAX_PLACEHOLDER_ISSUES = 100
/** At most this many places a placeholder is used are listed. */
const MAX_USES_LISTED = 20
const EMAIL = z.email()
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
const CONTROL = /[\u0000-\u001f\u007f]/

const VALUE_PROBLEMS = {
    empty: 'is empty',
    lines: 'spans lines or holds control characters',
    long: 'is longer than 1000 characters',
    spaces: 'has spaces around it'
}

/**
 * Which way a value could not be given for a value placeholder and bound back as it is, or null when it can:
 * one line, trimmed, of 1 to 1000 characters (as `misfit` and the import page read a value).
 */
export function valuePlaceholderFault(value: string): keyof typeof VALUE_PROBLEMS | null {
    if (value === '') {
        return 'empty'
    }

    if (CONTROL.test(value)) {
        return 'lines'
    }

    if (value.length > 1000) {
        return 'long'
    }

    return value.trim() === value ? null : 'spaces'
}

/** The same, as the sentence says it. */
export function valuePlaceholderProblem(value: string): string | null {
    const fault = valuePlaceholderFault(value)

    return fault && VALUE_PROBLEMS[fault]
}

/** A value placeholder's default, which fills it when no value is given. */
function fallbackOf(envelope: ExportEnvelope, name: string) {
    const declaration = Object.hasOwn(envelope.placeholders, name) ? envelope.placeholders[name] : undefined

    return declaration?.type === 'value' ? declaration.default : undefined
}

/** Why `value` cannot fill a value placeholder, or null when it can. */
function misfit(name: string, declaration: PlaceholderDeclaration, value: unknown): Why | null {
    if (declaration.type !== 'value') {
        return null
    }

    if (
        typeof value !== 'string' ||
        value.length > 1000 ||
        CONTROL.test(value) ||
        PLACEHOLDER.test(value.trim())
    ) {
        return said('CFG-608.line', {
            params: { name },
            message: `Placeholder \`${name}\` takes one line of text up to 1000 characters, not another placeholder`
        })
    }

    if (declaration.options !== undefined && !declaration.options.includes(value)) {
        const options = declaration.options.map((each) => `\`${each}\``)
        const message = `Placeholder \`${name}\` must be one of ${options.join(', ')}`

        return said('CFG-608.option', { params: { name, options }, message })
    }

    if (declaration.format === 'email' && !EMAIL.safeParse(value).success) {
        const message = `Placeholder \`${name}\` must be an email address`

        return said('CFG-608.email', { params: { name }, message })
    }

    return null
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
        const why = said('CFG-100.export', { message: 'An export must be a JSON object' })

        return { placeholders: [], issues: [configIssue(input, 'CFG-100', [], why)] }
    }

    const at = (code: string, pointer: Segment[], message: Written, params?: Record<string, unknown>) =>
        configIssue(input, code, pointer, message, params)
    const refused = (issue: ConfigIssue): ReadExport => ({ placeholders: [], issues: [issue] })

    // Versions first, before anything a newer format may have added is refused as unknown.
    const { exportVersion, grantVersion } = input as { exportVersion?: unknown; grantVersion?: unknown }

    if (
        typeof exportVersion === 'number' &&
        Number.isInteger(exportVersion) &&
        exportVersion > EXPORT_VERSION
    ) {
        const why = said('CFG-107.export', {
            params: { n: exportVersion },
            message: `exportVersion ${exportVersion} is newer than this server reads: upgrade Grant to import it`
        })

        return refused(at('CFG-107', ['exportVersion'], why, { n: exportVersion }))
    }

    const server = options.grantVersion

    if (
        server &&
        typeof grantVersion === 'string' &&
        isVersion(grantVersion) &&
        isNewerVersion(server, '0.0.0') &&
        isNewerVersion(grantVersion, server)
    ) {
        const why = said('CFG-107.grant', {
            params: { needs: grantVersion },
            message: `This export needs Grant ${grantVersion} or newer`
        })

        return refused(at('CFG-107', ['grantVersion'], why, { needs: grantVersion }))
    }

    // Everything but the document is small: measured before anything reads it item by item, so a huge
    // list of placeholders costs no more than one at the limit.
    let bytes = 0
    // A reserved key would set the prototype of what zod builds rather than be read (§3.3).
    let reserved: Segment[] | null = null

    walkJson(input, (value, path) => {
        if (path.length === 1 && path[0] === 'document') {
            return 'skip'
        }

        const key = path[path.length - 1]

        if (typeof key === 'string' && (FORBIDDEN_KEYS as readonly string[]).includes(key)) {
            reserved = [...path]
            return 'stop'
        }

        bytes +=
            (typeof key === 'string' ? key.length + 3 : 0) +
            (typeof value === 'string' ? value.length + 2 : 1)
        return bytes > EXPORT_LIMITS.envelopeBytes ? 'stop' : undefined
    })

    if (bytes > EXPORT_LIMITS.envelopeBytes) {
        const kb = EXPORT_LIMITS.envelopeBytes / 1024
        const why = said('CFG-407.envelope', {
            params: { kb },
            message: `The export's placeholders, secrets and docs are larger than ${kb} KB`
        })

        return refused(at('CFG-407', [], why))
    }

    if (reserved) {
        const key = (reserved as Segment[])[(reserved as Segment[]).length - 1]

        const why = said('CFG-114.reserved_key', {
            params: { key: String(key) },
            message: `Reserved key \`${key}\``
        })

        return refused(at('CFG-114', reserved, why, { key }))
    }

    const result = exportEnvelopeSchema.safeParse(input)

    if (!result.success) {
        return {
            placeholders: [],
            issues: result.error.issues
                .slice(0, MAX_PLACEHOLDER_ISSUES)
                .flatMap((item) => toIssues(input, item))
        }
    }

    const envelope = result.data
    const issues: ConfigIssue[] = []
    const parsed = parseConfig(envelope.document)

    for (const issue of parsed.issues) {
        issues.push(at(issue.code, ['document', ...issue.pointer], issue, issue.params))
    }

    // Only a document read within its limits, with no reserved key: anything else is refused anyway, and
    // walking it would cost. Placeholders stand where the current schema puts its fields: in the document as
    // migrated, as it is validated.
    const migrated = parsed.issues.some((issue) => issue.code === 'CFG-407' || issue.code === 'CFG-114')
        ? undefined
        : migrate(envelope.document as Record<string, unknown>)
    const document = migrated && !migrated.issue ? migrated.document : undefined
    const scanned = document !== undefined
    const uses = document ? findPlaceholders(document) : []
    const used = new Map<string, string[]>()
    const problems: ConfigIssue[] = []
    const unnamed = headerNameHider(input)

    for (const use of uses) {
        const pointer = ['document', ...use.pointer]
        const declaration = Object.hasOwn(envelope.placeholders, use.name)
            ? envelope.placeholders[use.name]
            : undefined
        const { path } = unnamed(at('', pointer, ''))
        const paths = used.get(use.name)

        // Where it is used, as far as anyone reads: a few places say enough.
        if (!paths) {
            used.set(use.name, [path])
        } else if (paths.length < MAX_USES_LISTED) {
            paths.push(path)
        }

        if (problems.length >= MAX_PLACEHOLDER_ISSUES) {
            continue
        }

        if (use.slot === null) {
            const why = said('CFG-605', {
                params: { name: use.name },
                message: `Placeholder \`${use.name}\` cannot stand here: only in a connection, channels[].target, guards.*.users[], environments[].policies.approvals.approvers.users[], variables[].value, sources[].repo or actions[].executor.config.repo`
            })

            problems.push(at('CFG-605', pointer, why, { name: use.name }))
        } else if (!declaration) {
            const why = said('CFG-606.undeclared', {
                params: { name: use.name },
                message: `Placeholder \`${use.name}\` is not declared in \`placeholders\``
            })

            problems.push(at('CFG-606', pointer, why, { name: use.name }))
        } else if ((declaration.type === 'connection') !== (use.slot === 'connection')) {
            const why = said('CFG-607.type', {
                params: { name: use.name, type: declaration.type },
                message: `Placeholder \`${use.name}\` is a ${declaration.type} placeholder and cannot fill this field`
            })

            problems.push(at('CFG-607', pointer, why, { name: use.name, type: declaration.type }))
        } else if (declaration.type === 'value' && declaration.multiple && use.slot !== 'user') {
            const why = said('CFG-607.several', {
                params: { name: use.name },
                message: `Placeholder \`${use.name}\` takes several values: only in guards.*.users[] or environment approvers`
            })

            problems.push(at('CFG-607', pointer, why, { name: use.name, type: 'value' }))
        } else if (
            declaration.type === 'value' &&
            declaration.optional &&
            declaration.default === undefined &&
            use.slot !== 'user'
        ) {
            // Skipped, it would leave this field empty: only a list element can go away.
            const why = said('CFG-607.optional', {
                params: { name: use.name },
                message: `Placeholder \`${use.name}\` is optional with no default, but this field needs a value: give it a default, or make it required`
            })

            problems.push(at('CFG-607', pointer, why, { name: use.name, type: 'value' }))
        }
    }

    issues.push(...problems)

    const targets = new Set(uses.filter((use) => use.slot === 'channel_target').map((use) => use.name))

    /** Placeholders that fill a target and hold a URL in the file itself: what they hold is shown to no one. */
    const withUrls = new Set<string>()

    for (const [name, declaration] of Object.entries(envelope.placeholders)) {
        // What a channel's target is filled from is shown to whoever imports: never a URL.
        const url =
            declaration.type === 'value' &&
            targets.has(name) &&
            [declaration.default, declaration.example, ...(declaration.options ?? [])].some(
                (each) => each !== undefined && holdsUrl(each)
            )
        const wrong =
            declaration.type === 'value' && declaration.default !== undefined && !url
                ? misfit(name, declaration, declaration.default)
                : null

        if (url) {
            withUrls.add(name)
            const why = said('CFG-611.placeholder', {
                params: { name },
                message: `Placeholder \`${name}\` fills a channel’s target, and its default, example or options hold a URL. Take the URL out, and replace that webhook in the chat if the file has been shared.`
            })

            issues.push(at('CFG-611', ['placeholders', name], why, { name }))
        }

        if (wrong) {
            const lead = said('CFG-608.default', { message: 'The default does not fit:' })
            const why = {
                message: `${lead.message} ${wrong.message}`,
                words: { message: [lead.words, wrong.words] }
            }

            issues.push(at('CFG-608', ['placeholders', name, 'default'], why, { name }))
        }

        if (scanned && !used.has(name)) {
            const why = said('CFG-706.placeholder', {
                params: { name },
                message: `placeholder \`${name}\` is declared but never used`
            })

            issues.push(at('CFG-706', ['placeholders', name], why, { kind: 'placeholder', name }))
        }
    }

    return {
        envelope,
        ...(document && { document }),
        parsed,
        placeholders: Object.entries(envelope.placeholders).map(([name, declaration]) => ({
            name,
            declaration:
                declaration.type === 'value' && withUrls.has(name)
                    ? { ...declaration, default: undefined, example: undefined, options: undefined }
                    : declaration,
            uses: used.get(name) ?? []
        })),
        issues: issues.map(unnamed)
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

export interface BindOptions {
    /**
     * The organization's connections by id. A connection placeholder binds to one of them that can be used
     * as the placeholder says; without them, none can be bound.
     */
    connections?: ReadonlyMap<string, OrgConnection>
}

/** A connection placeholder's `capability`, as connectors name it (a source reads a repository: `scm`). */
const CONNECTION_CAPABILITY = { executor: 'executor', notifier: 'notifier', source: 'scm' } as const

/**
 * What is wrong with the value given for a connection placeholder, the connection it binds to, or nothing
 * (left out, so it stays a placeholder).
 */
function connectionMisfit(
    name: string,
    declaration: { capability?: keyof typeof CONNECTION_CAPABILITY; connectorKind?: string },
    given: Binding | undefined,
    connections: ReadonlyMap<string, OrgConnection> | undefined
): Why | { id: string } | undefined {
    // Blank is left out, as an empty value is, not refused as an id.
    if (given === undefined || given === null || (typeof given === 'string' && given.trim() === '')) {
        return undefined
    }

    if (!connections) {
        return said('CFG-608.unbindable', {
            params: { name },
            message: `Connection placeholder \`${name}\` cannot be bound here: leave it out, and publishing reports it until it is bound`
        })
    }

    if (typeof given !== 'string') {
        const message = `Placeholder \`${name}\` takes one connection`

        return said('CFG-608.one_connection', { params: { name }, message })
    }

    const id = given.trim().toLowerCase()
    const found = connections.get(id)

    if (!found) {
        return said('CFG-608.not_one', {
            params: { name, id },
            message: `Placeholder \`${name}\` needs one of this organization's connections: \`${id}\` is not one`
        })
    }

    // What is bound here goes into a project being created, which no connection's list can name.
    if ((found.projectIds ?? null) !== null) {
        const connection = found.name ?? id

        return said('CFG-608.limited', {
            params: { name, connection },
            message: `Placeholder \`${name}\` needs a connection every project may use, as a new project is in no list yet: \`${connection}\` is for some projects only. Choose another, or leave it out and ask an owner or admin of the organization to allow the project once it is created`
        })
    }

    // An executor's connector kind is its kind's prefix (`eas` of `eas.workflow`), which another connector
    // may provide: such a connection fits as publishing would take it.
    if (
        declaration.connectorKind !== undefined &&
        found.kind !== declaration.connectorKind &&
        !found.executorKinds?.some((kind) => kind.split('.')[0] === declaration.connectorKind)
    ) {
        const { connectorKind: wanted } = declaration

        return said('CFG-608.kind', {
            params: { name, wanted, found: found.kind },
            message: `Placeholder \`${name}\` needs a ${wanted} connection, not a ${found.kind} one`
        })
    }

    if (
        declaration.capability !== undefined &&
        !found.capabilities.includes(CONNECTION_CAPABILITY[declaration.capability])
    ) {
        const { capability: use } = declaration

        return said('CFG-608.capability', {
            params: { name, use, found: found.kind },
            message: `Placeholder \`${name}\` needs a connection that can be used as ${use}: a ${found.kind} connection cannot`
        })
    }

    return { id }
}

/**
 * Puts the chosen values in place of the envelope's placeholders (14 §2.3). Every required value
 * placeholder needs a value (CFG-604); a value must be one of `options` and an email where `format` says
 * so (CFG-608). A connection placeholder takes the id of one of the organization's connections that fits
 * it (CFG-608); one left out stays, and publishing reports it until it is bound.
 */
export function bindExport(
    read: ReadExport,
    bindings: Readonly<Record<string, Binding | undefined>>,
    options: BindOptions = {}
): BoundExport {
    const envelope = read.envelope
    const errors = read.issues.filter((issue) => issue.severity === 'error')

    // A read with errors may have placeholders where values must never go (CEL, a template, an id).
    if (!envelope || errors.length > 0) {
        return { unboundConnections: [], issues: errors }
    }

    const issues: ConfigIssue[] = []
    const at = (code: string, pointer: Segment[], message: Written, params?: Record<string, unknown>) =>
        configIssue(envelope, code, pointer, message, params)
    /** Connection placeholders bound, to the connection's id. */
    const connections = new Map<string, string>()

    for (const name of Object.keys(bindings)) {
        if (issues.length >= MAX_PLACEHOLDER_ISSUES) {
            break
        }

        const declaration = Object.hasOwn(envelope.placeholders, name)
            ? envelope.placeholders[name]
            : undefined

        if (!declaration) {
            const message = `There is no placeholder \`${name}\` to bind`
            const why = said('CFG-606.unknown', { params: { name }, message })

            issues.push(at('CFG-606', ['placeholders'], why, { name }))
        } else if (declaration.type === 'connection') {
            const wrong = connectionMisfit(name, declaration, bindings[name], options.connections)

            if (wrong && 'id' in wrong) {
                connections.set(name, wrong.id)
            } else if (wrong) {
                issues.push(at('CFG-608', ['placeholders', name], wrong, { name }))
            }
        }
    }

    const chosen = new Map<string, string[] | null>()
    const usedNames = new Set(
        read.placeholders.filter((each) => each.uses.length > 0).map((each) => each.name)
    )

    for (const [name, declaration] of Object.entries(envelope.placeholders)) {
        // Connections were bound above, against the organization's; nothing to fill for a value never used.
        if (declaration.type !== 'value' || !usedNames.has(name)) {
            continue
        }

        const given = bindings[name]
        const pointer = ['placeholders', name]

        // Not given at all: the default, if any. Given empty: skipped, which only an optional one may be.
        if (given === undefined && declaration.default !== undefined) {
            chosen.set(name, [declaration.default])
            continue
        }

        const values = given === undefined || given === null ? [] : Array.isArray(given) ? given : [given]

        if (values.length === 0 || values.every((value) => value === '')) {
            if (declaration.optional) {
                chosen.set(name, null)
                continue
            }

            const message = `Placeholder \`${name}\` is not bound`

            issues.push(at('CFG-604', pointer, said('CFG-604', { params: { name }, message }), { name }))
            continue
        }

        if (values.length > 1 && !declaration.multiple) {
            const message = `Placeholder \`${name}\` takes one value`
            const why = said('CFG-608.one_value', { params: { name }, message })

            issues.push(at('CFG-608', pointer, why, { name }))
            continue
        }

        const wrong = values.map((value) => misfit(name, declaration, value)).find((each) => each !== null)

        if (wrong) {
            issues.push(at('CFG-608', pointer, wrong, { name }))
            continue
        }

        chosen.set(name, values)
    }

    // A webhook channel's target names the secret holding its URL: a URL given for it would put its token in
    // plain configuration, and the channel would name no secret.
    for (const use of findPlaceholders(read.document ?? envelope.document)) {
        const channels = (read.document as { channels?: unknown } | undefined)?.channels
        const channel = Array.isArray(channels)
            ? (channels[use.pointer[1] as number] as Record<string, unknown>)
            : undefined
        const value = chosen.get(use.name)?.[0] ?? fallbackOf(envelope, use.name)

        if (
            use.slot === 'channel_target' &&
            channel &&
            typeof channel.kind === 'string' &&
            postsToWebhook({
                kind: channel.kind,
                mode: typeof channel.mode === 'string' ? channel.mode : undefined
            }) &&
            typeof value === 'string' &&
            !VAR_NAME.test(value.trim())
        ) {
            const id = String(channel.id)
            const why = said('CFG-608.webhook', {
                params: { name: use.name, channel: id },
                message: `Placeholder \`${use.name}\` names the secret that holds the webhook URL of channel ${id}: give the secret's name, such as RELEASE_HOOK_URL, never the URL`
            })

            issues.push(at('CFG-608', ['placeholders', use.name], why, { name: use.name }))
        }
    }

    if (issues.length > 0) {
        return { unboundConnections: [], issues: issues.slice(0, MAX_PLACEHOLDER_ISSUES) }
    }

    const document = cloneJson(read.document ?? envelope.document)
    // Deepest and last first, so removing a list element leaves the pointers still to visit intact.
    const uses = findPlaceholders(document).reverse()

    // Skipped, a placeholder leaves a list without its element; a single field takes the default instead
    // (one with neither is refused when the export is read).
    const fallback = (name: string) => {
        const declaration = Object.hasOwn(envelope.placeholders, name)
            ? envelope.placeholders[name]
            : undefined

        return declaration?.type === 'value' ? declaration.default : undefined
    }

    for (const use of uses) {
        if (chosen.get(use.name) === null && use.slot !== 'user' && fallback(use.name) === undefined) {
            const message = `Placeholder \`${use.name}\` needs a value here`
            const why = said('CFG-604', { params: { name: use.name }, message })

            issues.push(at('CFG-604', ['document', ...use.pointer], why, { name: use.name }))
        }
    }

    if (issues.length > 0) {
        return { unboundConnections: [], issues: issues.slice(0, MAX_PLACEHOLDER_ISSUES) }
    }

    for (const use of uses) {
        const connection = connections.get(use.name)

        if (connection !== undefined && use.slot === 'connection') {
            const parent = use.pointer
                .slice(0, -1)
                .reduce<unknown>(
                    (node, segment) => (node as Record<string | number, unknown>)[segment],
                    document
                ) as Record<string | number, unknown>

            parent[use.pointer.at(-1) as string | number] = connection
            continue
        }

        const values = chosen.get(use.name)

        // Values go only where a value placeholder may stand (03 §21.2).
        if (values === undefined || use.slot === null || use.slot === 'connection') {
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
        } else {
            ;(parent as Record<string | number, unknown>)[last] =
                values === null ? fallback(use.name) : values[0]
        }
    }

    return {
        document,
        unboundConnections: read.placeholders
            .filter(
                (each) =>
                    each.declaration.type === 'connection' &&
                    each.uses.length > 0 &&
                    !connections.has(each.name)
            )
            .map((each) => each.name),
        issues: []
    }
}
