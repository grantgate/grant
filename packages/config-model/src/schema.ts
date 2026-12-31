// SPDX-License-Identifier: Apache-2.0
// The project config document (.plan/03 §2–§13, §17). Strict everywhere: an unknown field is an error, so a
// typo never silently does nothing (D-03.10). Limits follow §16.

import { said } from '@grantgate/words'
import { z } from 'zod'
import { parseCalverFormat } from './calver.ts'
import {
    ACTION_STYLES,
    CARD_EVENTS,
    CARD_UPDATE_MODES,
    CHANNEL_MODES,
    CONFIRM_LEVELS,
    EXECUTOR_KINDS,
    GUARD_FREEZE,
    INPUT_TYPES,
    LOCK_SCOPES,
    NOTIFIER_KINDS,
    PROJECT_ROLES,
    RELEASE_SOURCE_KINDS,
    RELEASE_STATUSES,
    RERUN_POLICIES,
    RESULT_MODES,
    SOURCE_KINDS
} from './enums.ts'
import {
    BUSINESS_HOURS_END,
    cel,
    cfg,
    colorToken,
    connectionRef,
    cron,
    duration,
    glob,
    hhmm,
    iconName,
    inputKey,
    isoDate,
    label,
    line,
    ownSlug,
    pattern,
    rfc3339,
    slug,
    template,
    text,
    timeZone,
    userRef,
    varName
} from './primitives.ts'

/** The `schemaVersion` this release writes (D-02.10). Older documents are migrated on read (§20). */
export const SCHEMA_VERSION = 1
/** The highest configurable quorum for a run approval. */
export const MAX_RUN_APPROVALS = 5

export const LIMITS = {
    documentBytes: 256 * 1024,
    /** Nesting of the document, including free-form executor config and mapping trees. */
    depth: 32,
    environments: 20,
    releaseTypes: 20,
    fields: 30,
    actions: 50,
    inputs: 20,
    githubInputs: 25,
    /** Characters of a result's title and note once rendered (03 §8.8): a card cuts what is longer. */
    resultTitle: 150,
    resultNote: 500,
    /** Entries of an action's `notify`. */
    notifyEntries: 10,
    rules: 100,
    channels: 20,
    routing: 50,
    variables: 100,
    secrets: 100,
    freeze: 20,
    freezeDates: 100,
    users: 100
} as const

// zod copies only the top level of a literal default. One that holds an object or an array is written as a
// function, or every parsed document shares it and a write to one changes what later parses return.

const principals = z.strictObject({
    roles: z.array(z.enum(PROJECT_ROLES)).default([]),
    // An email, or a `${NAME}` placeholder in exports and templates (03 §21.2).
    users: z.array(userRef).max(LIMITS.users).default([]),
    groups: z.array(line(200, 1)).max(50).default([])
})

// ── environments (§6) ──────────────────────────────────────────────────────────────────────────────

const freezeWindow = z.strictObject({
    id: slug,
    cron,
    duration: duration('1m', '14d'),
    timezone: timeZone.optional(),
    reason: line(200, 1)
})

const freezeDate = z.strictObject({ id: slug, start: rfc3339, end: rfc3339, reason: line(200, 1) }).refine(
    ({ start, end }) => {
        const span = Date.parse(end) - Date.parse(start)
        return span > 0 && span <= 30 * 86_400_000
    },
    {
        ...cfg(
            'CFG-103',
            said('CFG-103.freeze_end', { message: '`end` must be after `start` and at most 30 days later' })
        ),
        path: ['end']
    }
)

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const

// Midnight belongs to the next day; allow it only as an exclusive end.
const businessHoursEnd = z.string().regex(BUSINESS_HOURS_END)

const businessHours = z.strictObject({
    timezone: timeZone.optional(),
    days: z.partialRecord(
        z.enum(WEEKDAYS),
        z
            .array(
                z
                    .tuple([hhmm, businessHoursEnd])
                    .refine(
                        ([from, to]) => from < to,
                        cfg('CFG-103', said('CFG-103.hours', { message: '`from` must be before `to`' }))
                    )
            )
            .max(10)
    ),
    holidays: z.array(isoDate).max(100).default([]),
    outside: z.enum(['block', 'break_glass', 'require_approval']).default('block')
})

const environment = z.strictObject({
    id: ownSlug,
    name: label,
    order: z.int().min(0).max(999).optional(),
    color: colorToken.optional(),
    protected: z.boolean().default(false),
    policies: z
        .strictObject({
            approvals: z
                .strictObject({
                    required: z.int().min(0).max(MAX_RUN_APPROVALS).optional(),
                    preventSelfApproval: z.boolean().default(true),
                    approvers: principals.optional(),
                    expiresAfter: duration('1m', '30d').default('24h')
                })
                .default({ preventSelfApproval: true, expiresAfter: '24h' }),
            freeze: z.array(freezeWindow).max(LIMITS.freeze).default([]),
            freezeDates: z.array(freezeDate).max(LIMITS.freezeDates).default([]),
            freezeBehavior: z.enum(GUARD_FREEZE).default('block'),
            businessHours: businessHours.nullable().default(null),
            stepUp: z.boolean().optional()
        })
        .default(() => ({
            approvals: { preventSelfApproval: true, expiresAfter: '24h' },
            freeze: [],
            freezeDates: [],
            freezeBehavior: 'block' as const,
            businessHours: null
        })),
    health: z
        .discriminatedUnion('kind', [
            z.strictObject({ kind: z.literal('none') }),
            z.strictObject({
                kind: z.literal('http'),
                url: z.url({ protocol: /^https$/ }),
                expectStatus: z.array(z.int().min(100).max(599)).min(1).max(20).default([200]),
                interval: duration('30s', '1h').default('1m')
            }),
            z.strictObject({
                kind: z.literal('connector'),
                connection: connectionRef,
                application: line(200, 1),
                interval: duration('30s', '1h').default('1m')
            })
        ])
        .default({ kind: 'none' })
})

// ── releaseTypes (§7) ──────────────────────────────────────────────────────────────────────────────

const detectionSource = z
    .strictObject({
        kind: z.enum(RELEASE_SOURCE_KINDS),
        source: slug.optional(),
        workflow: line(255, 1).optional(),
        conclusion: z
            .array(z.enum(['success', 'failure']))
            .min(1)
            .default(['success'])
    })
    .superRefine((value, ctx) => {
        if (['scm_tag', 'scm_release', 'ci_run'].includes(value.kind) && !value.source) {
            ctx.addIssue({
                code: 'custom',
                path: ['source'],
                ...cfg(
                    'CFG-102',
                    said('CFG-102.source', {
                        params: { kind: value.kind },
                        message: `\`source\` is required for ${value.kind}`
                    })
                )
            })
        }
        if (value.kind === 'ci_run' && !value.workflow) {
            ctx.addIssue({
                code: 'custom',
                path: ['workflow'],
                ...cfg('CFG-102', said('CFG-102.workflow', { message: '`workflow` is required for ci_run' }))
            })
        }
    })

const fieldDef = z
    .strictObject({
        key: inputKey,
        label,
        type: z.enum(['text', 'url', 'number', 'enum', 'image_ref', 'json', 'datetime']),
        required: z.boolean().default(false),
        options: z.array(line(200, 1)).min(1).max(50).optional(),
        from: line(200, 1).optional(),
        default: template.nullable().default(null),
        showOnCard: z.boolean().default(true),
        showOnList: z.boolean().default(false)
    })
    .refine((value) => value.type !== 'enum' || value.options !== undefined, {
        ...cfg('CFG-102', said('CFG-102.options', { message: '`options` is required for enum fields' })),
        path: ['options']
    })

const releaseType = z.strictObject({
    id: slug,
    name: label,
    description: text(500).default(''),
    detection: z.strictObject({ sources: z.array(detectionSource).max(10).default([]) }),
    matching: z.strictObject({
        tagPattern: z.strictObject({ syntax: z.enum(['glob', 'regex']).default('glob'), value: pattern }),
        branches: z.array(glob).max(20).default([]),
        paths: z.array(glob).max(50).default([])
    }),
    version: z
        .discriminatedUnion('scheme', [
            z.strictObject({ scheme: z.literal('semver') }),
            z.strictObject({
                scheme: z.literal('calver'),
                calverFormat: line(40, 1)
                    .default('YYYY.MM.DD')
                    .superRefine((value, ctx) => {
                        const format = parseCalverFormat(value)

                        if (!format.ok) {
                            const { message, words } = format
                            ctx.addIssue({
                                code: 'custom',
                                ...cfg('CFG-103', { message: `calverFormat ${message}`, words })
                            })
                        }
                    })
            }),
            z.strictObject({
                scheme: z.literal('regex'),
                // The version is read from a named group (03 §7.4): without one, no tag has a version.
                pattern: pattern.refine(
                    (value) => /\(\?P?<(?:major|value)>/.test(value),
                    cfg(
                        'CFG-103',
                        said('CFG-103.version_group', {
                            message:
                                'The version pattern needs a named group `major` or `value`, such as (?P<major>\\d+)'
                        })
                    )
                )
            }),
            z.strictObject({ scheme: z.literal('none') })
        ])
        .default({ scheme: 'semver' }),
    fields: z.array(fieldDef).max(LIMITS.fields).default([]),
    enrich: z
        .strictObject({
            commits: z.boolean().optional(),
            authors: z.boolean().default(true),
            pullRequests: z.boolean().default(true),
            changedPaths: z.boolean().default(false),
            issues: z
                .strictObject({
                    pattern: pattern.nullable().default(null),
                    urlTemplate: template.nullable().default(null)
                })
                .default({ pattern: null, urlTemplate: null }),
            compareBase: z.enum(['previous_release', 'deployed']).default('previous_release'),
            maxCommits: z.int().min(1).max(1000).default(250)
        })
        .default(() => ({
            authors: true,
            pullRequests: true,
            changedPaths: false,
            issues: { pattern: null, urlTemplate: null },
            compareBase: 'previous_release' as const,
            maxCommits: 250
        })),
    lifecycle: z
        .strictObject({
            supersede: z.boolean().default(true),
            readyOn: z.enum(['announce', 'fields_complete']).default('announce'),
            reannounce: z.enum(['update', 'reject']).default('update')
        })
        .default({ supersede: true, readyOn: 'announce', reannounce: 'update' })
})

// ── actions (§8) ───────────────────────────────────────────────────────────────────────────────────

const input = z.strictObject({
    key: inputKey,
    label,
    type: z.enum(INPUT_TYPES),
    help: text(300).default(''),
    required: z.boolean().default(false),
    default: z
        .union([
            z.string().max(10_000),
            z.number(),
            z.boolean(),
            z.array(z.string().max(200)).max(100),
            z.strictObject({ expr: cel })
        ])
        .nullable()
        .default(null),
    visibleWhen: cel.nullable().default(null),
    section: line(40).nullable().default(null),
    options: z
        .strictObject({
            static: z
                .array(z.strictObject({ value: z.string().max(200), label }))
                .min(1)
                .max(100)
                .optional(),
            remote: z
                .strictObject({
                    connection: connectionRef.optional(),
                    url: template,
                    itemsPath: line(200),
                    valueField: line(200, 1),
                    labelField: line(200, 1),
                    dependsOn: z.array(inputKey).max(20).default([]),
                    cacheFor: duration('0s', '1h').default('5m')
                })
                .optional()
        })
        .optional(),
    validation: z
        .strictObject({
            pattern: pattern.optional(),
            minLength: z.int().min(0).optional(),
            maxLength: z.int().min(1).max(10_000).optional(),
            min: z.number().optional(),
            max: z.number().optional(),
            step: z.number().positive().optional(),
            minItems: z.int().min(0).optional(),
            maxItems: z.int().min(1).optional(),
            after: duration().optional(),
            before: duration().optional()
        })
        .default({}),
    filter: z
        .strictObject({
            releaseTypes: z.array(slug).optional(),
            statuses: z.array(z.enum(RELEASE_STATUSES)).optional(),
            deployedTo: z.array(slug).optional(),
            environments: z.array(slug).optional(),
            roles: z.array(z.enum(PROJECT_ROLES)).optional()
        })
        .default({})
})

/** A JSON tree whose leaves are templates or literals; keys are literal (§8.5). */
const mappingValue: z.ZodType<unknown> = z.lazy(() =>
    z.union([
        z.string().max(10_000),
        z.number(),
        z.boolean(),
        z.null(),
        z.array(mappingValue).max(100),
        z.record(z.string().max(200), mappingValue)
    ])
)

/** The keys of an executor's config that checks here point at. Their names are Grant's own (11 §18). */
export const EXECUTOR_CONFIG_KEYS = { repo: 'repo', items: 'items' } as const

const action = z.strictObject({
    id: ownSlug,
    label,
    description: text(300).default(''),
    icon: iconName.default('play'),
    style: z.enum(ACTION_STYLES).default('default'),
    order: z.int().min(0).max(999).optional(),
    availability: z.strictObject({
        releaseTypes: z.array(slug).min(1),
        environments: z.array(slug).default([]),
        releaseStatuses: z.array(z.enum(RELEASE_STATUSES)).min(1).default(['ready']),
        visibleWhen: cel.nullable().default(null)
    }),
    inputs: z.array(input).max(LIMITS.inputs).default([]),
    executor: z.strictObject({
        connection: connectionRef.optional(),
        kind: z.enum(EXECUTOR_KINDS),
        // Shape per kind comes from the connector manifest (11) and is checked at publish (CFG-502).
        config: z.record(z.string().max(200), z.unknown()).default({})
    }),
    mapping: z.record(z.string().max(200), mappingValue).default({}),
    guards: z
        .strictObject({
            run: principals.default(() => ({
                roles: ['deployer' as const, 'project_admin' as const],
                users: [],
                groups: []
            })),
            approve: principals.optional(),
            approvals: z
                .strictObject({
                    required: z.int().min(0).max(MAX_RUN_APPROVALS).optional(),
                    preventSelfApproval: z.boolean().optional(),
                    expiresAfter: duration('1m', '30d').optional()
                })
                .default({}),
            // Defaults that depend on the environment (confirm, stepUp) stay unset and resolve per environment.
            confirm: z.enum(CONFIRM_LEVELS).optional(),
            freeze: z.enum(GUARD_FREEZE).default('block'),
            stepUp: z.boolean().optional(),
            reasonRequired: z.boolean().default(false)
        })
        .default(() => ({
            run: { roles: ['deployer' as const, 'project_admin' as const], users: [], groups: [] },
            approvals: {},
            freeze: 'block' as const,
            reasonRequired: false
        })),
    lock: z
        .strictObject({ scope: z.enum(LOCK_SCOPES).default('release_environment'), group: slug.optional() })
        .default({ scope: 'release_environment' }),
    rerun: z.enum(RERUN_POLICIES).default('after_failure'),
    // Whether a run of it says where its release is deployed. Left out is true, and has no default here, so
    // that a document without it stays as it is written.
    deploys: z.boolean().optional(),
    result: z
        .strictObject({
            mode: z.enum(RESULT_MODES).optional(),
            timeout: duration('1m', '7d').default('2h'),
            titles: z
                .strictObject({
                    succeeded: template,
                    failed: template,
                    cancelled: template,
                    timedOut: template
                })
                .partial()
                .default({}),
            note: template.nullable().default(null)
        })
        .default(() => ({ timeout: '2h', titles: {}, note: null })),
    notify: z
        .array(
            z.strictObject({
                events: z.array(z.enum(['run.awaiting_approval', 'run.started', 'run.finished'])).min(1),
                channels: z.array(slug).min(1)
            })
        )
        .max(LIMITS.notifyEntries)
        .default([])
})

// ── rules, channels, routing, cards, variables, secrets (§9–§13) ──────────────────────────────────

const rule = z.strictObject({
    id: slug,
    name: label,
    when: cel,
    appliesTo: z
        .strictObject({ releaseTypes: z.array(slug).default([]), environments: z.array(slug).default([]) })
        .default(() => ({ releaseTypes: [], environments: [] })),
    then: z
        .strictObject({
            recommend: slug.optional(),
            warn: z.array(slug).default([]),
            disable: z.array(slug).default([]),
            hide: z.array(slug).default([]),
            requireApproval: z.array(slug).default([])
        })
        .refine(
            (then) =>
                then.recommend !== undefined ||
                [then.warn, then.disable, then.hide, then.requireApproval].some((list) => list.length > 0),
            cfg(
                'CFG-102',
                said('CFG-102.outcome', { message: 'A rule needs at least one outcome in `then`' })
            )
        ),
    reason: template.min(1)
})

const channel = z.strictObject({
    id: ownSlug,
    name: label.optional(),
    connection: connectionRef.optional(),
    kind: z.enum(NOTIFIER_KINDS),
    target: line(1000, 1),
    mode: z.enum(CHANNEL_MODES).optional(),
    locale: z.enum(['en', 'th']).default('en'),
    timezone: timeZone.optional()
})

const route = z.strictObject({
    id: slug,
    name: label.optional(),
    when: cel,
    channels: z.array(slug).min(1),
    stop: z.boolean().default(false)
})

const card = z.strictObject({
    event: z.enum(CARD_EVENTS),
    channel: slug.nullable().default(null),
    releaseTypes: z.array(slug).default([]),
    // Block schema and limits belong to @grantgate/card-model (08) and are checked at publish.
    blocks: z.array(z.unknown()).max(50),
    updateMode: z.enum(CARD_UPDATE_MODES).default('in_place')
})

export const projectConfigSchema = z.strictObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    project: z.strictObject({
        slug,
        name: label,
        icon: iconName.default('box'),
        color: colorToken.default('blue'),
        description: text(500).default(''),
        defaultChannel: slug.nullable().default(null),
        timezone: timeZone.optional()
    }),
    sources: z
        .array(
            z.strictObject({
                id: slug,
                connection: connectionRef,
                kind: z.enum(SOURCE_KINDS),
                repo: line(255, 3).refine(
                    (value) => /^[\w.-]+(?:\/[\w.-]+)+$/.test(value) || /^\$\{[A-Z][A-Z0-9_]*\}$/.test(value),
                    cfg('CFG-103', said('CFG-103.repo', { message: 'Expected `owner/name`' }))
                ),
                defaultBranch: line(255, 1)
                    .refine(
                        (value) => !value.includes('..'),
                        cfg('CFG-103', said('CFG-103.branch', { message: 'Branch cannot contain `..`' }))
                    )
                    .optional()
            })
        )
        .max(10)
        .default([]),
    environments: z.array(environment).min(1).max(LIMITS.environments),
    releaseTypes: z.array(releaseType).min(1).max(LIMITS.releaseTypes),
    actions: z.array(action).max(LIMITS.actions).default([]),
    rules: z.array(rule).max(LIMITS.rules).default([]),
    channels: z.array(channel).max(LIMITS.channels).default([]),
    routing: z.array(route).max(LIMITS.routing).default([]),
    cards: z.array(card).max(60).default([]),
    variables: z
        .array(z.strictObject({ key: varName, value: z.string().max(2048) }))
        .max(LIMITS.variables)
        .default([]),
    secrets: z
        .array(z.strictObject({ name: varName, description: line(200).default('') }))
        .max(LIMITS.secrets)
        .default([])
})

/** A document as authored (defaults may be missing). */
export type ProjectConfigInput = z.input<typeof projectConfigSchema>
/** A validated document with every default filled in: what a published revision stores. */
export type ProjectConfig = z.output<typeof projectConfigSchema>
export type Environment = ProjectConfig['environments'][number]
export type ReleaseType = ProjectConfig['releaseTypes'][number]
export type Action = ProjectConfig['actions'][number]
export type Rule = ProjectConfig['rules'][number]
export type Channel = ProjectConfig['channels'][number]
