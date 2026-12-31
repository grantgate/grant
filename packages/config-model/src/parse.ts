// SPDX-License-Identifier: Apache-2.0
// Structure validation (.plan/03 §15.1, §15.4): raw JSON in, a normalized ProjectConfig or CFG issues out.
// Cross-references (§14) are checked separately by validateReferences(); CEL and templates by the
// publish pipeline in core, which also has @grantgate/expression.

import { type collections, documentTypes, said } from '@grantgate/words'
import type { z } from 'zod'
import {
    type ConfigIssue,
    configIssue,
    headerNameHider,
    identityOf,
    type Segment,
    valueAt,
    type Written
} from './issues.ts'
import { utf8, walkJson } from './json.ts'
import { migrate } from './migrate.ts'
import {
    BUSINESS_HOURS_END,
    BUSINESS_HOURS_START,
    DURATION,
    FORBIDDEN_KEYS,
    INPUT_KEY,
    SLUG,
    VAR_NAME
} from './primitives.ts'
import { EXECUTOR_CONFIG_KEYS, LIMITS, type ProjectConfig, projectConfigSchema } from './schema.ts'

type ArrayLimit = 'CFG-400' | 'CFG-401' | 'CFG-403' | 'CFG-404' | 'CFG-405' | 'CFG-406' | 'CFG-408'

const ARRAY_LIMIT_CODES: Record<string, ArrayLimit> = {
    actions: 'CFG-400',
    inputs: 'CFG-401',
    rules: 'CFG-403',
    environments: 'CFG-404',
    releaseTypes: 'CFG-405',
    fields: 'CFG-406',
    channels: 'CFG-408',
    routing: 'CFG-408'
}

const PATTERN_CODES: [RegExp, string, Written][] = [
    [
        SLUG,
        'CFG-104',
        said('CFG-104.id', {
            message: 'Invalid id: use lower-case letters, digits and `-`, starting with a letter'
        })
    ],
    [
        INPUT_KEY,
        'CFG-104',
        said('CFG-104.key', {
            message: 'Invalid key: use lower-case letters, digits and `_`, starting with a letter'
        })
    ],
    [
        VAR_NAME,
        'CFG-104',
        said('CFG-104.name', {
            message: 'Invalid name: use upper-case letters, digits and `_`, starting with a letter'
        })
    ],
    [
        DURATION,
        'CFG-108',
        said('CFG-108.format', { message: 'Invalid duration: write it like `90s`, `2h` or `1h30m`' })
    ]
]

type ZodIssue = z.core.$ZodIssue

/** What zod calls the type it wanted, where Grant has words for it. */
function wrongType(expected: string): Written {
    const message = `Expected ${expected}`
    const known = documentTypes.find((type) => type === expected)

    return known ? said('CFG-103.type', { params: { expected: known }, message }) : message
}

/** The schema's own words for what zod would say: the one that is no member of a choice, in zod's words. */
function noMember(zodIssue: Extract<ZodIssue, { code: 'invalid_union' }>): Written {
    const { message } = zodIssue
    if (message === 'Invalid input') return said('CFG-106.invalid', { message })

    const options = 'options' in zodIssue ? zodIssue.options : undefined
    if (!options || !message.startsWith('Invalid discriminator value.')) return message

    return said('CFG-106.one_of', { params: { allowed: options.map(String) }, message })
}

/** How many a list or a text may hold at most. */
function tooMany(pointer: readonly Segment[], max: number): [string, Written] {
    const key = [...pointer].reverse().find((segment) => typeof segment === 'string') as string | undefined
    const code = ARRAY_LIMIT_CODES[key ?? ''] ?? 'CFG-113'
    const answer = { params: { max }, message: `Too many items (max ${max})` }

    return [code, said(`${code}.items`, answer)]
}

/** A schema error as configuration issues, rooted at `raw`. */
export function toIssues(raw: unknown, zodIssue: ZodIssue): ConfigIssue[] {
    const pointer = zodIssue.path as Segment[]
    const at = (code: string, message: Written, params?: Record<string, unknown>) =>
        configIssue(raw, code, pointer, message, params)

    switch (zodIssue.code) {
        case 'unrecognized_keys':
            return zodIssue.keys.map((key) => {
                const message = said('CFG-101', { params: { key }, message: `Unknown field \`${key}\`` })

                return configIssue(raw, 'CFG-101', [...pointer, key], message, { key })
            })
        case 'invalid_type':
            return valueAt(raw, pointer) === undefined
                ? [at('CFG-102', said('CFG-102.required', { message: 'Missing required field' }))]
                : [at('CFG-103', wrongType(zodIssue.expected), { expected: zodIssue.expected })]
        case 'invalid_value': {
            const allowed = zodIssue.values.map(String)
            const message = `Expected one of ${allowed.map((value) => `\`${value}\``).join(', ')}`

            return [
                at('CFG-106', said('CFG-106.one_of', { params: { allowed }, message }), {
                    allowed: zodIssue.values
                })
            ]
        }
        case 'invalid_union':
            return [at('CFG-106', noMember(zodIssue))]
        case 'invalid_key': {
            const { message } = zodIssue

            return [at('CFG-103', said('CFG-103.record_key', { message }))]
        }
        case 'invalid_format': {
            const source = 'pattern' in zodIssue ? String(zodIssue.pattern) : ''
            if (source === String(BUSINESS_HOURS_START)) {
                const message = 'Use a start time from 00:00 through 23:59; 24:00 is only an end time'
                return [at('CFG-103', said('CFG-103.start_time', { message }))]
            }
            if (source === String(BUSINESS_HOURS_END)) {
                const message = 'Use an end time in HH:mm format, or 24:00 to end at midnight'
                return [at('CFG-103', said('CFG-103.end_time', { message }))]
            }
            const match = PATTERN_CODES.find(([pattern]) => String(pattern) === source)
            if (match) return [at(match[1], match[2], { value: valueAt(raw, pointer) })]

            const { format } = zodIssue
            return [
                at(
                    'CFG-103',
                    format === 'regex'
                        ? said('CFG-103.pattern', { message: 'Expected a different format' })
                        : said('CFG-103.format', { params: { format }, message: `Expected ${format}` })
                )
            ]
        }
        case 'too_big': {
            const max = Number(zodIssue.maximum)
            if (zodIssue.origin === 'array') return [at(...tooMany(pointer, max), { max })]

            const params = { max }
            return zodIssue.origin === 'string'
                ? [
                      at(
                          'CFG-113',
                          said('CFG-113.characters', { params, message: `Longer than ${max} characters` }),
                          { max }
                      )
                  ]
                : [
                      at('CFG-103', said('CFG-103.most', { params, message: `Must be at most ${max}` }), {
                          max
                      })
                  ]
        }
        case 'too_small': {
            const min = Number(zodIssue.minimum)
            const params = { min }
            if (zodIssue.origin !== 'string' && zodIssue.origin !== 'array') {
                const message = `Must be at least ${min}`
                return [at('CFG-103', said('CFG-103.least', { params, message }), { min })]
            }

            const message =
                min === 1
                    ? said('CFG-102.empty', { message: 'Cannot be empty' })
                    : said('CFG-102.least', { params, message: `Needs at least ${min}` })

            return [at('CFG-102', message, { min })]
        }
        case 'custom': {
            const { cfg, words } = (zodIssue.params ?? {}) as { cfg?: string; words?: ConfigIssue['words'] }
            const { message } = zodIssue

            return [at(cfg ?? 'CFG-103', words ? { message, words } : message)]
        }
        default:
            return [at('CFG-103', zodIssue.message)]
    }
}

/**
 * Walks the raw document once, without recursion and without copying paths: forbidden keys (`__proto__`,
 * `constructor`, `prototype`) are refused at any depth (§3.3), nesting beyond LIMITS.depth is refused before
 * anything recursive (JSON.stringify, the schema) can run out of stack, and the walk stops as soon as the
 * document is surely larger than LIMITS.documentBytes. So a huge input costs no more than a document at the
 * limit. Cycles in an object input count as too deep.
 */
function inspectRaw(raw: unknown): ConfigIssue[] {
    const issues: ConfigIssue[] = []
    // A lower bound of the compact JSON's UTF-8 size: quotes, colons and brackets, never commas or escapes.
    let bytes = 0
    let refused: ConfigIssue | null = null

    let hasNonFinite = false

    walkJson(raw, (value, path) => {
        const key = path[path.length - 1]
        const container = value !== null && typeof value === 'object'

        // What JSON leaves out (an object input may hold it) counts for nothing, key and all.
        if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
            return 'skip'
        }

        bytes +=
            (typeof key === 'string' ? key.length + 3 : 0) +
            (typeof value === 'string' ? value.length + 2 : container ? 2 : String(value).length)

        if (bytes > LIMITS.documentBytes) {
            refused = configIssue(null, 'CFG-407', [], tooLarge())
            return 'stop'
        }

        if (container && path.length > LIMITS.depth) {
            refused = configIssue(
                raw,
                'CFG-407',
                path.slice(0, LIMITS.depth),
                said('CFG-407.depth', {
                    params: { max: LIMITS.depth },
                    message: `Document is nested more than ${LIMITS.depth} levels deep`
                }),
                { max: LIMITS.depth }
            )
            return 'stop'
        }

        if (!hasNonFinite && typeof value === 'number' && !Number.isFinite(value)) {
            hasNonFinite = true
            const message = 'Use a finite number within the supported JSON range'
            issues.push(configIssue(raw, 'CFG-103', path, said('CFG-103.number', { message })))
        }

        // Reported, and still walked: what is under it counts towards the size like the rest.
        if (typeof key === 'string' && (FORBIDDEN_KEYS as readonly string[]).includes(key)) {
            const message = said('CFG-114.reserved_key', {
                params: { key },
                message: `Reserved key \`${key}\``
            })
            issues.push(configIssue(raw, 'CFG-114', [...path], message, { key }))
        }

        return undefined
    })

    return refused ? [refused] : issues
}

/** A document over the limit of its size, whether it came as text or as a value. */
function tooLarge(): Written {
    const kb = LIMITS.documentBytes / 1024

    return said('CFG-407.size', { params: { kb }, message: `Document is larger than ${kb} KB` })
}

/** Arrays whose items must have distinct ids (§3.2, CFG-105). */
const UNIQUE: [
    Exclude<(typeof collections)[number], 'checklist_items'> | 'checklist items',
    (config: ProjectConfig) => [Segment[], unknown[]][]
][] = [
    ['sources', (c) => [[['sources'], c.sources]]],
    ['environments', (c) => [[['environments'], c.environments]]],
    ['releaseTypes', (c) => [[['releaseTypes'], c.releaseTypes]]],
    ['actions', (c) => [[['actions'], c.actions]]],
    ['rules', (c) => [[['rules'], c.rules]]],
    ['channels', (c) => [[['channels'], c.channels]]],
    ['routing', (c) => [[['routing'], c.routing]]],
    ['variables', (c) => [[['variables'], c.variables]]],
    ['secrets', (c) => [[['secrets'], c.secrets]]],
    ['inputs', (c) => c.actions.map((action, index) => [['actions', index, 'inputs'], action.inputs])],
    ['fields', (c) => c.releaseTypes.map((type, index) => [['releaseTypes', index, 'fields'], type.fields])],
    [
        'freeze',
        (c) =>
            c.environments.flatMap((env, index) => [
                [['environments', index, 'policies', 'freeze'], env.policies.freeze],
                [['environments', index, 'policies', 'freezeDates'], env.policies.freezeDates]
            ])
    ],
    [
        'checklist items',
        (c) =>
            c.actions.map((action, index) => [
                ['actions', index, 'executor', 'config', EXECUTOR_CONFIG_KEYS.items],
                Array.isArray(action.executor.config[EXECUTOR_CONFIG_KEYS.items])
                    ? (action.executor.config[EXECUTOR_CONFIG_KEYS.items] as unknown[])
                    : []
            ])
    ]
]

function duplicates(config: ProjectConfig): ConfigIssue[] {
    const issues: ConfigIssue[] = []

    for (const [collection, lists] of UNIQUE) {
        for (const [pointer, items] of lists(config)) {
            const seen = new Set<string>()

            items.forEach((item, index) => {
                const id = identityOf(item)

                if (id !== undefined && seen.has(id)) {
                    const list = collection === 'checklist items' ? 'checklist_items' : collection
                    const message = said('CFG-105', {
                        params: { id, collection: list },
                        message: `Duplicate id \`${id}\` in ${collection}`
                    })
                    issues.push(
                        configIssue(config, 'CFG-105', [...pointer, index], message, {
                            value: id,
                            collection
                        })
                    )
                }

                if (id !== undefined) {
                    seen.add(id)
                }
            })
        }
    }

    return issues
}

/** The colour publishing gives an environment that names none, by its place in the list. */
export const ENVIRONMENT_COLORS = ['cyan', 'yellow', 'orange'] as const

/**
 * Fills the defaults that depend on other values (§6.1, §6.2, §8.1), so a published revision says
 * exactly what the engine will do.
 */
function normalize(config: ProjectConfig): ProjectConfig {
    for (const [index, env] of config.environments.entries()) {
        env.order ??= index
        env.color ??= ENVIRONMENT_COLORS[Math.min(index, ENVIRONMENT_COLORS.length - 1)]
        env.policies.approvals.required ??= env.protected ? 1 : 0
        env.policies.stepUp ??= env.protected
    }

    for (const [index, action] of config.actions.entries()) {
        action.order ??= index
    }

    for (const type of config.releaseTypes) {
        type.enrich.commits ??= config.sources.length > 0
    }

    return config
}

export interface ParseResult {
    config?: ProjectConfig
    issues: ConfigIssue[]
    /** The schemaVersion the document was written with, before migration. */
    fromVersion?: number
}

/** Parses JSON text or an already-parsed value. */
export function parseConfig(input: unknown): ParseResult {
    let raw = input

    if (typeof input === 'string') {
        // A loose guard before parsing: formatting whitespace does not count against the real limit, which
        // is checked on compact JSON below.
        if (input.length > LIMITS.documentBytes * 4) {
            return { issues: [configIssue(null, 'CFG-407', [], tooLarge())] }
        }

        try {
            raw = JSON.parse(input)
        } catch (caught) {
            const { message: error } = caught as Error
            const message = said('CFG-100.json', {
                params: { error },
                message: `Document is not valid JSON: ${error}`
            })

            return { issues: [configIssue(null, 'CFG-100', [], message)] }
        }
    }

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        const message = said('CFG-100.object', { message: 'Document must be a JSON object' })

        return { issues: [configIssue(raw, 'CFG-100', [], message)] }
    }

    const structural = inspectRaw(raw)

    if (structural.length > 0) {
        // Only these reach into a header: its value is free-form to the schema.
        return { issues: structural.map(headerNameHider(raw)) }
    }

    if (utf8(JSON.stringify(raw)).length > LIMITS.documentBytes) {
        return { issues: [configIssue(raw, 'CFG-407', [], tooLarge())] }
    }

    const migrated = migrate(raw as Record<string, unknown>)

    if (migrated.issue) {
        return { issues: [migrated.issue] }
    }

    const result = projectConfigSchema.safeParse(migrated.document)

    if (!result.success) {
        return {
            issues: result.error.issues.flatMap((item) => toIssues(migrated.document, item)),
            fromVersion: migrated.from
        }
    }

    const config = normalize(result.data)
    const issues = duplicates(config)

    return issues.length > 0
        ? { issues, fromVersion: migrated.from }
        : { config, issues: [], fromVersion: migrated.from }
}
