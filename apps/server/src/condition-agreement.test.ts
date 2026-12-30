// SPDX-License-Identifier: Apache-2.0
// Publishing judges the names a condition reads (core condition-names.ts). Here each condition is also run by
// the code a server runs it with, over a table of releases, environments and inputs, and the two must agree.

import {
    deploymentNames,
    type ProjectConfig,
    parseConfig,
    RELEASE_STATUSES,
    type ReleaseStatus,
    RUN_NAMES,
    type RunName,
    SCHEMA_VERSION
} from '@grantgate/config-model'
import {
    actionAvailability,
    checkConfig,
    DEFAULT_GUARDRAILS,
    evaluateActionRules,
    projectNamespace,
    type ReleaseRecord,
    releaseCardEvent,
    releaseEventNamespace,
    resolveFields,
    routeEvent,
    runRuleContext,
    validateRunInputs
} from '@grantgate/core'
import type { ProjectRow } from '@grantgate/db'
import { evaluateCondition, judgeNames } from '@grantgate/expression'
import { describe, expect, it } from 'vitest'

const CONNECTION = '0193f2c4-0000-7000-8000-0000000000aa'
const CHAT = '0193f2c4-0000-7000-8000-0000000000cc'
const connections = new Map([
    [CONNECTION, { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }],
    [CHAT, { kind: 'google_chat', capabilities: ['notifier'], executorKinds: [] }]
])
const NOW = new Date('2030-01-07T09:00:00Z')

const options = { static: [{ value: 'a', label: 'A' }] }
const declared = [
    { key: 'ticket', label: 'Ticket', type: 'text' },
    { key: 'count', label: 'Count', type: 'number' },
    { key: 'dry', label: 'Dry', type: 'boolean' },
    { key: 'at', label: 'At', type: 'datetime' },
    { key: 'tags', label: 'Tags', type: 'multiselect', options },
    { key: 'api_key', label: 'Key', type: 'secret' },
    { key: 'target', label: 'Target', type: 'release' },
    { key: 'where', label: 'Where', type: 'environment' },
    { key: 'who', label: 'Who', type: 'user' },
    // Required, and never shown.
    { key: 'gone', label: 'Gone', type: 'environment', required: true, visibleWhen: 'false' }
]
/** A submitter may send these, or leave them all out. The other types cannot be submitted yet. */
const SUBMITTED = [{}, { ticket: 'T-1', count: 1, dry: true, at: '2030-01-08T00:00:00Z', tags: ['a'] }]

const field = (key: string, required: boolean, type = 'text') => ({ key, label: key, type, required })
const releaseType = (id: string, fields: object[]) => ({
    id,
    name: id,
    detection: { sources: [{ kind: 'api' }] },
    matching: { tagPattern: { value: `${id}-v*` } },
    fields
})

interface Change {
    statuses?: readonly ReleaseStatus[]
    visibleWhen?: string
    inputs?: object[]
    rule?: string
    route?: string
    /** Of the route, which one that always matches follows. */
    stop?: boolean
    /** The project has a default channel. */
    fallback?: boolean
    /** More fields of the release type `api`. */
    apiFields?: object[]
}

function documentOf({
    statuses = ['ready', 'failed'],
    visibleWhen,
    inputs = [],
    rule,
    route,
    stop,
    fallback,
    apiFields = []
}: Change = {}) {
    const action = (id: string, availability: object, more: object = {}) => ({
        id,
        label: id,
        availability,
        executor: { connection: CONNECTION, kind: 'http.request', config: { path: '/go' } },
        ...more
    })

    return {
        schemaVersion: SCHEMA_VERSION,
        project: {
            slug: 'web',
            name: 'Web',
            timezone: 'Asia/Bangkok',
            ...(fallback && { defaultChannel: 'fallback' })
        },
        variables: [{ key: 'REGION', value: 'eu' }],
        // Nothing is ever deployed to production here.
        environments: [
            { id: 'staging', name: 'Staging' },
            { id: 'production', name: 'Production' }
        ],
        releaseTypes: [
            releaseType('web', [
                field('image', true),
                field('note', false),
                field('meta', false, 'json'),
                field('only_web', true)
            ]),
            releaseType('api', [field('image', true), ...apiFields])
        ],
        actions: [
            action(
                'ship',
                {
                    releaseTypes: ['web', 'api'],
                    environments: ['staging'],
                    releaseStatuses: statuses,
                    ...(visibleWhen !== undefined && { visibleWhen })
                },
                { inputs: [...declared, ...inputs] }
            ),
            action('tell', { releaseTypes: ['api'], environments: [] }, { lock: { scope: 'release' } })
        ],
        rules: rule
            ? [
                  {
                      id: 'gate',
                      name: 'Gate',
                      when: rule,
                      // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
                      then: { warn: ['ship', 'tell'] },
                      reason: 'No.'
                  }
              ]
            : [],
        channels: ['team', 'rest', 'fallback'].map((id) => ({
            id,
            kind: 'google_chat',
            connection: CHAT,
            target: 'spaces/AAAA'
        })),
        routing: route
            ? [
                  { id: 'all', when: route, channels: ['team'], stop },
                  ...(stop === undefined ? [] : [{ id: 'rest', when: 'true', channels: ['rest'] }])
              ]
            : []
    }
}

function configOf(change: Change): ProjectConfig {
    const { config, issues } = parseConfig(documentOf(change))

    if (!config) throw new Error(JSON.stringify(issues))

    return config
}

const CONFIG = configOf({})

/** A release as an announce stores it: none is `ready` without its type's required fields. */
function release(type: string, status: ReleaseStatus, sent: Record<string, unknown>): ReleaseRecord {
    const defs = CONFIG.releaseTypes.find(({ id }) => id === type)?.fields ?? []
    const { fields, missing, issues } = resolveFields(defs, { fields: sent }, {})

    if (issues.length > 0 || (status === 'ready' && missing.length > 0)) {
        throw new Error(`no announce makes a ${status} ${type} release of ${JSON.stringify(sent)}`)
    }

    return {
        id: `${type}-${status}`,
        orgId: 'org',
        projectId: 'project',
        releaseTypeId: type,
        tag: `${type}-v1.2.0`,
        version: { raw: '1.2.0', scheme: 'semver', major: 1, minor: 2, patch: 0, prerelease: [], build: [] },
        versionSort: '',
        commitSha: null,
        ref: null,
        url: null,
        status,
        source: 'api',
        fields,
        authors: [],
        changes: [],
        changesCount: 0,
        buildUrl: null,
        revision: 1,
        configRevisionId: 'revision',
        announcedBy: 'token:ci',
        supersededBy: null,
        enrichedAt: null,
        readyAt: null,
        createdAt: NOW,
        updatedAt: NOW,
        rowVersion: 1,
        buildPending: false,
        buildAttempt: null
    }
}

const ALL = { image: 'web:1', note: 'hi', meta: { x: 1 }, only_web: 'y' }

/** Releases of each status: with every field, and with the fewest an announce leaves them. */
const RELEASES = RELEASE_STATUSES.flatMap((status) => [
    release('web', status, ALL),
    release('web', status, status === 'ready' ? { image: 'web:1', only_web: 'y' } : {}),
    release('api', status, status === 'ready' ? { image: 'api:1' } : {})
])

const project = { id: 'project', name: 'Web', slug: 'web' } as ProjectRow
const calendar = {
    frozen: false,
    freezeReason: null,
    freezeEndsAt: null,
    withinBusinessHours: null,
    outsideHoursPolicy: null,
    validFrom: 0,
    validUntil: 1
}
const contextOf = (config: ProjectConfig, of: ReleaseRecord, environment: string | null) =>
    runRuleContext({
        deploymentRuns: [],
        release: of,
        config,
        project,
        environment: config.environments.find(({ id }) => id === environment) ?? null,
        calendar,
        now: NOW
    })

const [ship, tell] = CONFIG.actions as [ProjectConfig['actions'][number], ProjectConfig['actions'][number]]
/** `actor` and `action` as admission gives them; that these are their names is checked against it below. */
const actor = {
    id: 'u',
    email: null,
    name: 'Alex',
    orgRole: 'member',
    roles: ['deployer'],
    groups: [],
    source: 'web'
}
const action = { id: 'ship', label: 'ship', style: ship.style, executorKind: 'http.request' }

/** What one evaluation came to. */
type Came = boolean | 'failed'

interface Place {
    change(condition: string): Change
    /** Every row of the table, run by the server's own code. */
    run(condition: string, statuses: readonly ReleaseStatus[]): Came[]
}

const of = (statuses: readonly ReleaseStatus[]) => RELEASES.filter(({ status }) => statuses.includes(status))

const PLACES: Record<string, Place> = {
    'action.visibleWhen': {
        change: (visibleWhen) => ({ visibleWhen }),
        run: (condition, statuses) => {
            const config = configOf({ statuses, visibleWhen: condition })
            const [shipped] = config.actions

            return of(statuses).map((each) => {
                const shown = actionAvailability(shipped as typeof ship, contextOf(config, each, 'staging'))

                return !shown.visible && shown.expressionError ? 'failed' : shown.visible
            })
        }
    },
    'rule.when': {
        change: (rule) => ({ rule }),
        run: (condition, statuses) => {
            const config = configOf({ statuses, rule: condition })
            const rows = [
                ...of(statuses).map((each) => contextOf(config, each, 'staging')),
                // `tell` has no environment, and runs on ready `api` releases.
                ...of(['ready'])
                    .filter(({ releaseTypeId }) => releaseTypeId === tell.availability.releaseTypes[0])
                    .map((each) => contextOf(config, each, null))
            ]

            return rows.map((context) => {
                const [applied] = evaluateActionRules(config.rules, context).applied

                return applied?.expressionError ? 'failed' : applied !== undefined
            })
        }
    },
    'input.visibleWhen': {
        change: (condition) => ({
            inputs: [{ key: 'asked', label: 'Asked', type: 'text', visibleWhen: condition }]
        }),
        // Two inputs, shown where the condition holds and where it does not: one that fails shows both.
        run: (condition, statuses) => {
            const probe = (key: string, visibleWhen: string) => ({
                key,
                label: key,
                type: 'text',
                visibleWhen
            })
            const config = configOf({
                statuses,
                inputs: [probe('yes', condition), probe('no', `!(${condition})`)]
            })
            const [shipped] = config.actions

            return of(statuses).flatMap((each) =>
                SUBMITTED.map((sent) => {
                    const checked = validateRunInputs(
                        (shipped as typeof ship).inputs,
                        { ...sent, yes: 'x', no: 'x' },
                        { ...contextOf(config, each, 'staging'), action, actor }
                    )
                    const hidden = new Set(checked.ok ? [] : checked.issues.map(({ pointer }) => pointer))

                    return hidden.has('/inputs/yes') ? false : hidden.has('/inputs/no') ? true : 'failed'
                })
            )
        }
    },
    'routing.when': {
        change: (route) => ({ route }),
        // Only a release whose status has an event is routed.
        run: (condition) => {
            const config = configOf({ route: condition })

            return RELEASES.flatMap((each): Array<boolean | 'failed'> => {
                const event = releaseCardEvent(each.status)

                if (!event) return []

                const activation = {
                    event: releaseEventNamespace(each, config, event, []),
                    project: projectNamespace(project, config),
                    now: NOW
                }
                const routed = routeEvent(config, activation)

                if (routed.channels.length > 0) return [true]
                if (routed.failed.length > 0) return ['failed']

                // False, or failed over a null and passed over: publishing speaks of the condition failing.
                if (readsUnderAPart(condition)) return [false]
                try {
                    return [evaluateCondition(condition, activation, 'routing.when')]
                } catch {
                    return ['failed']
                }
            })
        }
    }
}

type Said = 'error' | 'always fails' | 'may fail' | 'never true' | 'nothing'

/** The findings of the names in the one condition a change adds. */
function findings(change: Change) {
    const checked = checkConfig(documentOf(change), { connections, guardrails: DEFAULT_GUARDRAILS })
    // Advice on the lists of a release (EXP-123) claims nothing of what the condition comes to.
    const names = [...checked.errors, ...checked.warnings].filter(
        ({ code }) => /^(EXP-|CFG-209|CFG-210)/.test(code) && code !== 'EXP-123'
    )

    // The action declares inputs of every type, to read their names: some can't be run yet (CFG-506).
    const errors = checked.errors.filter(({ code }) => code !== 'CFG-506')

    if (errors.length > names.filter(({ severity }) => severity === 'error').length) {
        throw new Error(JSON.stringify(errors))
    }

    return names
}

/** A note to a route of an event's change list, which claims nothing of what the condition comes to. */
const isNote = (message: string) =>
    message.startsWith('An event carries no change list') && !message.includes(' fail')

/** What publishing says of them. */
function publishing(change: Change): Said {
    const names = findings(change)

    if (names.some(({ severity }) => severity === 'error')) return 'error'

    const said = names
        .map(({ message }) => message)
        .filter((message) => !isNote(message))
        .join(' ')

    if (said.includes('always fails')) return 'always fails'
    if (said.includes('may fail')) return 'may fail'

    return said ? 'never true' : 'nothing'
}

/** A read under a part a release event lacks: publishing judges nothing there, and it is passed over. */
const readsUnderAPart = (condition: string) =>
    judgeNames(condition, 'routing.when', (path, length, in_, notNull) =>
        !in_ && !notNull && length === 3 && /^(environment|action|run|actor)$/.test(String(path[1]))
            ? 'never'
            : 'always'
    ).reads.length > 0

/** Why what publishing says does not fit what the server's runs came to, or nothing. */
function disagreement(
    place: Place,
    condition: string,
    statuses: readonly ReleaseStatus[] = ['ready', 'failed']
) {
    const said = publishing({ statuses, ...place.change(condition) })
    const came = place.run(condition, statuses)
    const failed = came.filter((each) => each === 'failed').length
    const fits = {
        error: failed === came.length,
        'always fails': failed === came.length,
        'may fail': failed > 0,
        'never true': came.every((each) => each === false),
        nothing: failed === 0
    }[said]

    return came.length > 0 && fits
        ? []
        : [`${condition}: publishing says ${said}, ${failed} of ${came.length} fail`]
}

/** The names under a map, and whether it is one `in` can ask. */
interface Name {
    name: string
    /** The last step, and what holds it: present for a name in a map. */
    in?: [key: string, holder: string]
}

const inMap = (holder: string, ...keys: string[]): Name[] =>
    keys.map((key) => ({ name: `${holder}.${key}`, in: [key, holder] }))

/** Every name the catalog has under `prefix`, and one it has not under each of them. */
function catalog(prefix: string, holds: RunName): Name[] {
    if (holds === 'value') return [{ name: `${prefix}.nope` }]
    if (holds === 'deployments') return catalog(prefix, deploymentNames(['staging', 'production']))
    if (typeof holds !== 'object') return []
    if ('list' in holds) return [{ name: `${prefix}.nope` }]

    return [
        ...inMap(prefix, 'nope'),
        ...Object.entries(holds.keys).flatMap(([key, each]) => [
            ...inMap(prefix, key),
            ...catalog(`${prefix}.${key}`, each)
        ])
    ]
}

const namespace = (name: keyof typeof RUN_NAMES) => catalog(name, RUN_NAMES[name])

const FIELDS = (release: string): Name[] => [
    ...inMap(release, 'fields'),
    ...inMap(`${release}.fields`, 'image', 'note', 'meta', 'only_web', 'nope'),
    { name: `${release}.fields.image.nope` },
    ...inMap(`${release}.fields.meta`, 'x')
]
/** What Grant does not record yet, and what a release event holds of it. */
const FACTS = (release: string): Name[] => [
    ...inMap(release, 'buildUrl', 'changes', 'changesTruncated', 'changedPaths', 'authors', 'pullRequests'),
    ...inMap(release, 'deployments', 'succeededEnvironments'),
    ...inMap(`${release}.commit`, 'message'),
    ...['staging', 'production'].flatMap((id) => [
        ...inMap(`${release}.deployments`, id),
        ...inMap(`${release}.deployments.${id}`, 'status', 'runNumber', 'finishedAt')
    ])
]
const SHARED: Name[] = [
    ...namespace('release'),
    ...FIELDS('release'),
    ...FACTS('release'),
    ...namespace('project'),
    ...inMap('project.vars', 'REGION', 'nope'),
    { name: 'now.year' }
]
const RULES: Name[] = [...SHARED, ...namespace('environment')]
const EVENT_KEYS = ['type', 'status', 'release', 'environment', 'action', 'run', 'actor']

const NAMES: Record<keyof typeof PLACES, Name[]> = {
    'rule.when': RULES,
    'action.visibleWhen': [...RULES, ...namespace('action')],
    'input.visibleWhen': [
        ...RULES,
        ...namespace('action'),
        ...namespace('actor'),
        { name: 'actor.groups.nope' },
        ...inMap('inputs', ...declared.map(({ key }) => key), 'nope'),
        ...['ticket', 'count', 'dry', 'at', 'api_key'].map((key) => ({ name: `inputs.${key}.nope` })),
        // Nothing can submit these types yet, so they are always left empty.
        ...['target', 'where', 'who', 'gone'].flatMap((key) => inMap(`inputs.${key}`, 'id', 'nope'))
    ],
    'routing.when': [
        ...inMap('event', ...EVENT_KEYS, 'nope'),
        ...catalog('event.release', RUN_NAMES.release).filter(
            ({ name }) => !name.startsWith('event.release.fields')
        ),
        ...FIELDS('event.release'),
        ...FACTS('event.release'),
        ...inMap('event.environment', 'id'),
        ...inMap('event.run', 'status'),
        ...namespace('project'),
        ...inMap('project.vars', 'REGION', 'nope'),
        { name: 'now.year' }
    ]
}

/**
 * A read, `has()`, `in` where the name is one in a map, and `in` on the name itself, which only a map or a
 * list takes. A list left empty is null, which is not judged.
 */
const forms = ({ name, in: asked }: Name) => [
    `[${name}].size() > 0`,
    `has(${name})`,
    ...(asked ? [`"${asked[0]}" in ${asked[1]}`] : []),
    // What JSON holds is the project's own, so what stands under it is not judged.
    ...(name === 'inputs.tags' || name === 'now.year' || name.includes('.fields.meta.')
        ? []
        : [`"nope" in ${name}`])
]

/** What the first finding says to do, done: a guard goes before the condition, anything else replaces it. */
function mended(change: (condition: string) => Change, condition: string) {
    const [finding] = findings(change(condition))
    const [, how, said] = /(Guard it with|Use|Check|use) `([^`]+)`/.exec(finding?.message ?? '') ?? []

    if (!said || said === 'actor.roles') return undefined

    return how === 'Guard it with' || how === 'Check' ? `${said} && ${condition}` : said
}

describe('what publishing says of a name, and what the server finds', () => {
    // Slow by nature: publishing and the server are both asked of every name a place knows, in every form.
    it.each(Object.keys(PLACES))(
        'agree on every name of %s',
        (id) => {
            const place = PLACES[id] as Place
            const wrong = (NAMES[id] as Name[])
                .flatMap(forms)
                .flatMap((condition) => disagreement(place, condition))

            expect(wrong).toEqual([])
        },
        30_000
    )

    // A required field may be missing on a release that is not ready, whichever statuses an action allows.
    it.each(Object.keys(PLACES))('agree on a required field of each status in %s', (id) => {
        const place = PLACES[id] as Place
        const name = id === 'routing.when' ? 'event.release.fields.image' : 'release.fields.image'
        const read = `[${name}].size() > 0`

        for (const status of RELEASE_STATUSES) {
            expect(disagreement(place, read, [status])).toEqual([])
            expect(disagreement(place, `has(${name}) && ${read}`, [status])).toEqual([])
        }
        // The rules' rows also have `tell`, on ready releases only.
        expect(publishing({ statuses: ['ready'], ...place.change(read) })).toBe(
            id === 'routing.when' ? 'may fail' : 'nothing'
        )
        expect(publishing({ statuses: ['failed'], ...place.change(read) })).toBe('may fail')
    })

    it.each(Object.keys(PLACES))('agree that the guard a warning names settles it in %s', (id) => {
        const place = PLACES[id] as Place
        const release = id === 'routing.when' ? 'event.release' : 'release'
        const names = [
            `${release}.fields.note`,
            `${release}.fields.only_web`,
            `${release}.fields.meta.x`,
            ...(id === 'input.visibleWhen' ? ['inputs.where.name', 'inputs.gone.name'] : []),
            ...(id === 'rule.when' ? ['environment.name'] : [])
        ]

        for (const name of names) {
            const read = `[${name}].size() > 0`
            const [finding] = findings(place.change(read))
            const named = /Guard it with `(has\([^`]+\))`/.exec(finding?.message ?? '')?.[1]

            expect(publishing(place.change(read))).toBe('may fail')
            expect(disagreement(place, read)).toEqual([])
            expect(publishing(place.change(`${named} && ${read}`))).toBe('nothing')
            expect(disagreement(place, `${named} && ${read}`)).toEqual([])
        }
    })

    // Slow by nature: every name in every form is published again after each thing its finding says to write.
    it.each(Object.keys(PLACES))(
        'agree once a condition does what each finding of it says, in %s',
        (id) => {
            const place = PLACES[id] as Place
            const wrong: string[] = []
            let done = 0

            for (const condition of (NAMES[id] as Name[]).flatMap(forms)) {
                let next = mended(place.change, condition)
                let last = condition

                for (let round = 0; next && round < 3; round++) {
                    done++
                    last = next
                    next = mended(place.change, last)
                }
                if (last !== condition) wrong.push(...disagreement(place, last))
                if (next) wrong.push(`${condition}: still told to write ${next}`)
            }

            expect(done).toBeGreaterThan(0)
            expect(wrong).toEqual([])
        },
        30_000
    )

    it.each<[keyof typeof PLACES, string]>([
        ['rule.when', 'environment != null && environment.name == "x"'],
        ['rule.when', 'environment == null || "name" in environment'],
        ['rule.when', 'release.tag in environment'],
        ['rule.when', 'environment != null && release.tag in environment'],
        ['input.visibleWhen', 'inputs.where != null && inputs.where.name == "x"'],
        ['input.visibleWhen', 'inputs.where == null ? false : "name" in inputs.where'],
        ['routing.when', 'event.environment != null && "id" in event.environment'],
        // Reading a field that is not there fails, so the comparison vouches for nothing.
        ['rule.when', 'release.fields.note != null && release.fields.note == "x"'],
        ['routing.when', 'event.release.fields.note != null && event.release.fields.note == "x"'],
        // Neither is narrowed by a type.
        ['rule.when', 'release.type == "web" && release.fields.only_web == "y"'],
        // Two sides that each ask for what the other reads.
        [
            'action.visibleWhen',
            '(release.fields.note == "p" ? has(release.fields.meta) : has(release.fields.meta)) && (release.fields.meta == "p" ? has(release.fields.note) : has(release.fields.note))'
        ],
        ['action.visibleWhen', '[1].map(x, has(release.fields.note), release.fields.note).size() > 0'],
        [
            'rule.when',
            'has(release.nope) || (size(release.pullRequests) > 0 ? release.nope == 1 : release.nope == 2)'
        ],
        ['rule.when', 'release.tag in release.commit.sha'],
        ['rule.when', '"x" in release.tag || release.type == "web"'],
        // A name that is there has a holder that is no null.
        ['rule.when', 'has(environment.name) && environment.frozen'],
        ['rule.when', '!has(environment.name) || environment.protected'],
        // Passed over however the read of a part is written.
        ['routing.when', 'event.environment["id"] == "x"'],
        ['routing.when', 'event["action"].id == "x"'],
        ['routing.when', '(event).run.status == "x"'],
        ['routing.when', 'event.release.changes[0].sha == "x"'],
        ['routing.when', 'event.release.commit.message == "ship it"']
    ])('agree in %s on %s', (id, condition) => {
        expect(disagreement(PLACES[id] as Place, condition)).toEqual([])
    })

    // What a failed route holds back, run by routeEvent and said by publishing.
    const held = 'the default channel and the routes after it are not used'
    const passed = 'may fail, and then the route sends nowhere.'

    it.each<[string, boolean, boolean, string[], string[], string]>([
        ['event.release.nope == 1', false, false, ['rest'], [], 'the route never sends anything.'],
        ['event.release.nope == 1', true, false, [], [], 'the routes after it are not used for any event'],
        ['event.release.nope == 1', false, true, ['rest'], [], 'the default channel is not used'],
        ['event.release.nope == 1', true, true, [], [], held],
        // Passed over: without an environment it can never match.
        [
            'event.environment.id == "x" && event.release.nope == 1',
            true,
            true,
            ['rest'],
            ['fallback'],
            passed
        ],
        [
            'event.release.nope == 1 && event["environment"].id == "x"',
            true,
            true,
            ['rest'],
            ['fallback'],
            passed
        ],
        // Passed over: a release event holds what Grant does not record as null.
        [
            'event.release.status == "ready" && "a" in event.release.commit.message',
            true,
            true,
            ['rest'],
            ['fallback'],
            passed
        ],
        [
            '"a" in event.release.commit.message',
            true,
            true,
            ['rest'],
            ['fallback'],
            'the route never sends anything.'
        ],
        [
            'event.release.deployments.production.status.startsWith("x") || "a" in event.release.commit.message',
            true,
            true,
            [],
            [],
            held
        ],
        // It could match by the other side, which is what fails.
        ['event.environment.id == "x" || event.release.nope == 1', true, true, [], [], held],
        // The null is ruled out before the read, so what fails is something else.
        [
            '(event.run == null || event.run.status == "x") && event.release.nope == 1',
            true,
            true,
            [],
            [],
            held
        ]
    ])(
        'agree on what `%s` holds back, stop %s, fallback %s',
        (route, stop, fallback, reached, left, said) => {
            const config = configOf({ route, stop, fallback })
            const [first] = RELEASES.filter(({ status }) => status === 'ready')
            const routed = routeEvent(config, {
                event: releaseEventNamespace(first as ReleaseRecord, config, 'release.ready', []),
                project: projectNamespace(project, config),
                now: NOW
            })
            // With no route after it, only the default channel is left to reach.
            const alone = configOf({ route, fallback })

            expect(routed.channels.map(({ id }) => id)).toEqual(reached)
            expect(findings({ route, stop, fallback })[0]?.message).toContain(said)
            expect(
                routeEvent(alone, {
                    event: releaseEventNamespace(first as ReleaseRecord, alone, 'release.ready', []),
                    project: projectNamespace(project, alone),
                    now: NOW
                }).channels.map(({ id }) => id)
            ).toEqual(left)
        }
    )

    // A `default` is a template, so what it fills into a JSON field is text.
    it('agrees on what stands under a JSON field that a `default` filled', () => {
        const apiFields = [{ ...field('meta', false, 'json'), default: '{{ release.tag }}' }]
        const defs = configOf({ apiFields }).releaseTypes[1]?.fields ?? []
        const { fields } = resolveFields(defs, { fields: { image: 'api:1' } }, { tag: 'api-v1.2.0' })
        const filled = { ...release('api', 'ready', { image: 'api:1' }), fields }
        const run = (visibleWhen: string) => {
            const config = configOf({ apiFields, visibleWhen })
            const [shipped] = config.actions
            const shown = actionAvailability(shipped as typeof ship, contextOf(config, filled, 'staging'))

            return !shown.visible && shown.expressionError ? 'failed' : shown.visible
        }
        const said = (visibleWhen: string) =>
            findings({ apiFields, visibleWhen }).map(({ message }) => message)

        expect(fields.meta).toBe('api-v1.2.0')
        for (const read of ['release.fields.meta.a == 1', '"a" in release.fields.meta']) {
            expect(run(`has(release.fields.meta) && ${read}`)).toBe('failed')
            expect(said(`has(release.fields.meta) && ${read}`)[0]).toContain('a default is stored as text')
            expect(said(`has(release.fields.meta) && ${read}`)[0]).toContain('`has(release.fields.meta.a)`')
        }
        expect(run('has(release.fields.meta) && has(release.fields.meta.a)')).toBe(false)
        expect(said('has(release.fields.meta) && has(release.fields.meta.a)')).toEqual([])
    })

    // `in` fails on a map that holds null, which `has()` answers with false.
    it.each<[keyof typeof PLACES, string, string]>([
        ['rule.when', 'id', 'environment'],
        ['input.visibleWhen', 'name', 'inputs.where'],
        ['routing.when', 'id', 'event.environment']
    ])('agree that `in` fails where its map holds null, and `has()` does not, in %s', (id, key, map) => {
        const place = PLACES[id] as Place

        expect(publishing(place.change(`"${key}" in ${map}`))).toBe('may fail')
        expect(disagreement(place, `"${key}" in ${map}`)).toEqual([])
        expect(disagreement(place, `has(${map}.${key})`)).toEqual([])
        expect(publishing(place.change(`has(${map}.${key})`))).toBe('nothing')
    })

    const came = (id: keyof typeof PLACES, condition: string) => [
        ...new Set((PLACES[id] as Place).run(condition, ['ready']))
    ]

    // What the agreement above rests on, said outright.
    it('finds null or empty in a release event for what Grant does not record', () => {
        for (const condition of [
            'event.release.buildUrl == null && event.release.commit.message == null',
            '!event.release.changesTruncated && size(event.release.changes) == 0',
            'size(event.release.changedPaths) + size(event.release.authors) == 0',
            'size(event.release.pullRequests) + size(event.release.succeededEnvironments) == 0',
            // Never deployed to, and there all the same.
            'has(event.release.deployments.production.status)',
            'event.release.deployments.production.status == null',
            'event.release.deployments.staging.runNumber == null'
        ]) {
            expect([condition, came('routing.when', condition)]).toEqual([condition, [true]])
        }
    })

    it.each(['rule.when', 'action.visibleWhen'] as const)(
        'fails every look at what Grant does not record in %s',
        (id) => {
            for (const condition of [
                'has(release.pullRequests)',
                '"pullRequests" in release',
                'size(release.pullRequests) >= 0',
                'has(release.commit.message)'
            ]) {
                expect([condition, came(id, condition)]).toEqual([condition, ['failed']])
            }
        }
    )

    it('leaves it out of the visibleWhen of an input, where `has()` and `in` answer false', () => {
        const asked = 'has(release.pullRequests) || "pullRequests" in release'

        expect(came('input.visibleWhen', asked)).toEqual([false])
        expect(came('input.visibleWhen', 'size(release.pullRequests) >= 0')).toEqual(['failed'])
    })

    // `where` is optional, and `gone` is required and never shown.
    it.each(['where', 'gone'])('holds null for the input `%s` left empty', (key) => {
        expect(came('input.visibleWhen', `inputs.${key} == null`)).toEqual([true])
        expect(came('input.visibleWhen', `has(inputs.${key}.name)`)).toEqual([false])
        expect(came('input.visibleWhen', `inputs.${key}.name != ""`)).toEqual(['failed'])
    })

    // Why `inputs.owner.email` of a required `user` input is not warned of: no run of its action is admitted.
    it('admits no run of an action with an input that must be sent and cannot be', () => {
        const config = configOf({ inputs: [{ key: 'owner', label: 'Owner', type: 'user', required: true }] })
        const [shipped] = config.actions
        const context = { ...contextOf(config, RELEASES[0] as ReleaseRecord, 'staging'), action, actor }

        for (const sent of [{}, { owner: 'u' }]) {
            expect(validateRunInputs((shipped as typeof ship).inputs, sent, context).ok).toBe(false)
        }
    })
})

/** `map.all(k, k in [..])`: true where the map has no key but these. */
const only = (map: string, keys: readonly string[]) => `${map}.all(k, k in ${JSON.stringify(keys)})`
const keysOf = (holds: RunName) =>
    typeof holds === 'object' && 'keys' in holds
        ? Object.entries(holds.keys).flatMap(([key, each]) => (each === 'unrecorded' ? [] : [key]))
        : []
const under = (holds: RunName, key: string) =>
    (typeof holds === 'object' && 'keys' in holds ? holds.keys[key] : undefined) as RunName

const RELEASE = RUN_NAMES.release
/** The conditions that say a namespace holds nothing the catalog lacks. */
const CLOSED = [
    only('release', keysOf(RELEASE)),
    only('release.version', keysOf(under(RELEASE, 'version'))),
    only('release.commit', keysOf(under(RELEASE, 'commit'))),
    only('project', keysOf(RUN_NAMES.project)),
    `environment == null || ${only('environment', keysOf(RUN_NAMES.environment))}`
]

describe('a namespace holds no name publishing does not know', () => {
    it('in a rule and in the visibleWhen of an action', () => {
        const actionNames = only('action', keysOf(RUN_NAMES.action))

        for (const [id, condition] of [
            ...CLOSED.map((each) => ['rule.when', each] as const),
            ...[...CLOSED, actionNames].map((each) => ['action.visibleWhen', each] as const)
        ]) {
            const came = (PLACES[id] as Place).run(condition, ['ready'])

            expect([id, condition, came.filter((each) => each !== true)]).toEqual([id, condition, []])
        }
    })

    it('in a route, whose release event holds what Grant does not record as well', () => {
        const facts = ['buildUrl', 'changes', 'changesTruncated', 'changedPaths', 'authors', 'pullRequests']
        const release = [...keysOf(RELEASE), ...facts, 'deployments', 'succeededEnvironments']
        const conditions = [
            only('event', EVENT_KEYS),
            only('event.release', release),
            only('event.release.commit', [...keysOf(under(RELEASE, 'commit')), 'message']),
            only('event.release.version', keysOf(under(RELEASE, 'version'))),
            only('event.release.deployments', ['staging', 'production']),
            only('event.release.deployments.production', ['status', 'runNumber', 'finishedAt']),
            only('project', keysOf(RUN_NAMES.project))
        ]

        for (const condition of conditions) {
            expect(
                (PLACES['routing.when'] as Place).run(condition, ['ready']).filter((each) => each !== true)
            ).toEqual([])
        }
    })
})
