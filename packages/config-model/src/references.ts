// SPDX-License-Identifier: Apache-2.0
// Cross-reference validation (.plan/03 §14) and the warnings that need nothing but the document (§15.7).
// Checks that need CEL or templates (CFG-209, CFG-210, CFG-3xx, secret use) or members (CFG-700, CFG-713)
// run in core's publish pipeline, which has @grantgate/expression and the database.

import { said } from '@grantgate/words'
import { connectionLimitIssues, type ProjectInQuestion } from './connection-limits.ts'
import { isSentKind, narrowedFields, type SentKind, takesSent, unsentFields } from './detection.ts'
import type { ExecutorKind, ResultMode } from './enums.ts'
import { type ConfigIssue, configIssue, type Segment, type Written } from './issues.ts'
import { analyzeCron, PLACEHOLDER } from './primitives.ts'
import { LIMITS, type ProjectConfig } from './schema.ts'

/** What each executor kind supports (03 §8.4). The first mode is the default. */
export const EXECUTOR_CAPABILITIES: Record<
    ExecutorKind,
    { modes: readonly ResultMode[]; mapping: 'inputs' | 'body' | 'variables' | null; connection: boolean }
> = {
    'github.workflow_dispatch': {
        modes: ['provider_status', 'callback', 'manual', 'fire_and_forget'],
        mapping: 'inputs',
        connection: true
    },
    'http.request': { modes: ['callback', 'manual', 'fire_and_forget'], mapping: 'body', connection: true },
    'manual.checklist': { modes: ['manual'], mapping: null, connection: false },
    'grant.internal': { modes: ['fire_and_forget'], mapping: null, connection: false },
    'gitlab.pipeline': {
        modes: ['provider_status', 'callback', 'fire_and_forget'],
        mapping: 'variables',
        connection: true
    },
    'jenkins.job': {
        modes: ['provider_status', 'callback', 'fire_and_forget'],
        mapping: 'variables',
        connection: true
    },
    'argocd.sync': { modes: ['provider_status'], mapping: null, connection: true },
    'eas.workflow': { modes: ['provider_status', 'callback'], mapping: 'inputs', connection: true },
    'vercel.deploy': { modes: ['provider_status'], mapping: null, connection: true },
    'gitea.workflow_dispatch': {
        modes: ['provider_status', 'callback', 'fire_and_forget'],
        mapping: 'inputs',
        connection: true
    }
}

export interface OrgConnection {
    /** Connector kind, such as `github` or `google_chat`. */
    kind: string
    /** `scm`, `executor`, `notifier`, `health`. */
    capabilities: readonly string[]
    /** Executor kinds the connector provides, such as `github.workflow_dispatch`. */
    executorKinds?: readonly string[]
    /** False when this installation no longer offers its connector: it can be used for nothing (CFG-201). */
    offered?: boolean
    /** As people know it: a limit's finding says it in place of the id. */
    name?: string
    /** The limits on who may use it (`ConnectionLimits`); left out, it has none. */
    projectIds?: readonly string[] | null
    protectedOnly?: boolean
}

export interface Guardrails {
    /** Minimum approvals on protected environments (CFG-601). */
    minApprovalsOnProtected?: number
    /** Self-approval may not be allowed on protected environments (CFG-603). */
    preventSelfApprovalOnProtected?: boolean
}

export interface ReferenceContext {
    /**
     * Organization connections by id; every connection a document names must be one of them (CFG-200, CFG-201).
     * Omit only where no organization is in question: a check of the document alone skips them.
     */
    connections?: ReadonlyMap<string, OrgConnection>
    /**
     * The project whose configuration it is, for the limits on connections (CFG-215, CFG-216). Omit where
     * none is in question.
     */
    project?: ProjectInQuestion
    guardrails?: Guardrails
    /** Placeholders must all be bound (publish). Import leaves them for the user to bind. */
    requireBound?: boolean
    /** Warn about legacy cron expressions when checking a transferable file. */
    allowLegacyFreezeCron?: boolean
}

const KEY = (pointer: Segment[]) => pointer

/** The code of a name that nothing in the document has. */
type Unknown = 'CFG-202' | 'CFG-203' | 'CFG-204' | 'CFG-205' | 'CFG-206'

type DetectionSource = ProjectConfig['releaseTypes'][number]['detection']['sources'][number]

/** What lets releases of `kind` in: taking from its source what nothing sends, or adding one. */
function opening(sources: readonly DetectionSource[], kind: SentKind) {
    const fields = narrowedFields(sources, kind)
    const named = fields.map((field) => `\`${field}\``).join(' and ')
    const how = fields.length > 1 ? ('both' as const) : (fields[0] ?? ('add' as const))

    return { how, text: named ? `remove ${named} from its \`${kind}\` source` : `add the source \`${kind}\`` }
}

/** What to do about a source that nothing acts on, by what else its release type lists. */
function instead(type: string, sources: readonly DetectionSource[]) {
    const announced = 'from CI over the API'
    const byHand = sources.some((source) => takesSent(source, 'manual'))

    if (sources.some((source) => takesSent(source, 'api'))) {
        const also = byHand ? ', or create them by hand' : ''
        const text = `this source creates nothing: announce releases of \`${type}\` ${announced}${also}`

        return { text, api: 'listed' as const, manual: byHand ? ('listed' as const) : ('none' as const) }
    }
    const api = opening(sources, 'api')
    if (byHand) {
        const text = `this source creates nothing: create releases of \`${type}\` by hand, or ${api.text} to announce them ${announced}`

        return { text, api: api.how, manual: 'listed' as const }
    }
    const manual = opening(sources, 'manual')
    const text = `nothing can create a release of \`${type}\`: ${api.text} to announce them ${announced}, or ${manual.text} to create them by hand`

    return { text, api: api.how, manual: manual.how }
}

/** An environment that is protected lets nobody approve their own run. */
const selfApproval = (env: string) =>
    said('CFG-603', {
        params: { env },
        message: `Self-approval cannot be allowed on protected environment \`${env}\``
    })

export function validateReferences(config: ProjectConfig, context: ReferenceContext = {}): ConfigIssue[] {
    const issues: ConfigIssue[] = []
    const add = (code: string, pointer: Segment[], message: Written, params?: Record<string, unknown>) =>
        issues.push(configIssue(config, code, KEY(pointer), message, params))

    const environments = new Map(config.environments.map((env) => [env.id, env]))
    const releaseTypes = new Set(config.releaseTypes.map((type) => type.id))
    const actions = new Map(config.actions.map((action) => [action.id, action]))
    const channels = new Set(config.channels.map((channel) => channel.id))
    const sources = new Map(config.sources.map((source) => [source.id, source]))

    const ref = (
        set: { has(id: string): boolean },
        code: Unknown,
        what: string,
        id: string | null | undefined,
        pointer: Segment[]
    ) => {
        if (id !== null && id !== undefined && !set.has(id)) {
            add(code, pointer, said(code, { params: { id }, message: `Unknown ${what} \`${id}\`` }), { id })
        }
    }
    const refs = (
        set: { has(id: string): boolean },
        code: Unknown,
        what: string,
        ids: readonly string[],
        pointer: Segment[]
    ) =>
        ids.forEach((id, index) => {
            ref(set, code, what, id, [...pointer, index])
        })

    /** Without a capability, any connection of the organization will do (CFG-200 only). */
    const connection = (
        id: string | undefined,
        capability: string | undefined,
        pointer: Segment[],
        kind?: string
    ) => {
        if (!id || !context.connections || PLACEHOLDER.test(id)) {
            return
        }
        const found = context.connections.get(id)
        if (!found) {
            const message = `Connection \`${id}\` does not exist in this organization`
            add('CFG-200', pointer, said('CFG-200', { params: { id }, message }), { id })
        } else if (found.offered === false) {
            add(
                'CFG-201',
                pointer,
                said('CFG-201.gone', {
                    params: { id, kind: found.kind },
                    message: `Connection \`${id}\` is a ${found.kind} connection, which this Grant no longer offers: choose another connection`
                }),
                { id, capability, kind }
            )
        } else if (capability === 'health' && !found.capabilities.includes('health')) {
            // No connector checks environment health yet (argocd is planned to, 11): say what does work.
            add(
                'CFG-201',
                pointer,
                said('CFG-201.health', {
                    params: { id, kind: found.kind },
                    message: `Connection \`${id}\` cannot check environment health: no ${found.kind} connector does. Use \`health.kind: http\` with a URL that answers when the environment is up`
                }),
                { id, capability, kind }
            )
        } else if (
            (capability !== undefined && !found.capabilities.includes(capability)) ||
            (kind !== undefined && found.kind !== kind && !found.executorKinds?.includes(kind))
        ) {
            const use = String(kind ?? capability)
            const message = `Connection \`${id}\` cannot be used as ${use}`
            add('CFG-201', pointer, said('CFG-201.unusable', { params: { id, use }, message }), {
                id,
                capability,
                kind
            })
        }
    }

    if (context.connections && context.project) {
        issues.push(...connectionLimitIssues(config, context.connections, context.project))
    }

    // project
    ref(channels, 'CFG-206', 'channel', config.project.defaultChannel, ['project', 'defaultChannel'])

    // sources
    config.sources.forEach((source, index) => {
        connection(source.connection, 'scm', ['sources', index, 'connection'], source.kind)
    })

    // environments
    config.environments.forEach((env, index) => {
        // Legacy revisions remain readable. Require an evaluable schedule before publishing again.
        env.policies.freeze.forEach((window, windowIndex) => {
            const cron = analyzeCron(window.cron)
            if (typeof cron === 'string') {
                issues.push(
                    configIssue(
                        config,
                        'CFG-109',
                        ['environments', index, 'policies', 'freeze', windowIndex, 'cron'],
                        cron === 'no_date'
                            ? said('CFG-109.no_date', {
                                  message:
                                      'No selected month contains a selected day. Choose a day that exists in at least one selected month. When either day field begins with `*`, both day fields must match.'
                              })
                            : said('CFG-109.fields', {
                                  message:
                                      'Use five cron fields such as `0 18 * * FRI`. Use `-` and `/` at most once per item, apply steps only to `*` or a range, and keep wildcards out of day lists.'
                              }),
                        undefined,
                        context.allowLegacyFreezeCron ? 'warning' : 'error'
                    )
                )
            }
        })
        if (env.health.kind === 'connector') {
            connection(env.health.connection, 'health', ['environments', index, 'health', 'connection'])
        }
        if (env.protected && env.policies.approvals.required === 0) {
            add(
                'CFG-705',
                ['environments', index, 'policies', 'approvals', 'required'],
                said('CFG-705', {
                    params: { env: env.id },
                    message: `Protected environment \`${env.id}\` requires no approvals`
                }),
                { env: env.id }
            )
        }
        const min = context.guardrails?.minApprovalsOnProtected
        if (env.protected && min !== undefined && (env.policies.approvals.required ?? 0) < min) {
            add(
                'CFG-601',
                ['environments', index, 'policies', 'approvals', 'required'],
                said('CFG-601', {
                    params: { min },
                    message: `Approvals are weaker than the organization guardrail (at least ${min})`
                }),
                { guardrail: min }
            )
        }
        if (
            env.protected &&
            context.guardrails?.preventSelfApprovalOnProtected &&
            !env.policies.approvals.preventSelfApproval
        ) {
            add(
                'CFG-603',
                ['environments', index, 'policies', 'approvals', 'preventSelfApproval'],
                selfApproval(env.id),
                { env: env.id }
            )
        }
    })

    // release types
    config.releaseTypes.forEach((type, index) => {
        if (type.detection.sources.length === 0) {
            add(
                'CFG-708',
                ['releaseTypes', index, 'detection', 'sources'],
                said('CFG-708', {
                    params: { type: type.id },
                    message: `Release type \`${type.id}\` has no detection source`
                }),
                { type: type.id }
            )
        }
        type.detection.sources.forEach((source, sourceIndex) => {
            const at = ['releaseTypes', index, 'detection', 'sources', sourceIndex]

            ref(sources, 'CFG-202', 'source', source.source, [...at, 'source'])

            if (!isSentKind(source.kind)) {
                const { kind } = source
                const { text, api, manual } = instead(type.id, type.detection.sources)
                const message = `Grant does not detect releases from \`${kind}\` yet, so ${text}`
                add(
                    'CFG-714',
                    [...at, 'kind'],
                    said('CFG-714', { params: { kind, type: type.id, api, manual }, message }),
                    { type: type.id, kind: source.kind }
                )
                return
            }
            const { kind } = source
            const sent = kind === 'api' ? 'An announcement' : 'A release made by hand'

            for (const field of unsentFields(source)) {
                add(
                    'CFG-716',
                    [...at, field],
                    said('CFG-716', {
                        params: { kind, field, type: type.id },
                        message: `${sent} names no \`${field}\`, so this \`${source.kind}\` source of \`${type.id}\` never matches: remove \`${field}\``
                    }),
                    { type: type.id, kind: source.kind, field }
                )
            }
        })
        if (type.matching.paths.length > 0) {
            add(
                'CFG-715',
                ['releaseTypes', index, 'matching', 'paths'],
                said('CFG-715', {
                    message:
                        'Grant does not read `paths` yet: which release types a tag goes to is decided without them. Tell types apart by their tag patterns or `branches`, or name the type in the announcement'
                }),
                { type: type.id }
            )
        }
    })

    const patterns = new Map<string, string>()
    config.releaseTypes.forEach((type, index) => {
        const key = `${type.matching.tagPattern.syntax}:${type.matching.tagPattern.value}`
        const other = patterns.get(key)
        if (other) {
            add(
                'CFG-710',
                ['releaseTypes', index, 'matching', 'tagPattern'],
                said('CFG-710', {
                    params: { a: other, b: type.id },
                    message: `Tag patterns of \`${other}\` and \`${type.id}\` may overlap`
                }),
                { a: other, b: type.id }
            )
        }
        patterns.set(key, type.id)
    })

    // actions
    const groups = new Map<string, { scope: string; action: string }>()

    config.actions.forEach((action, index) => {
        const at = (...rest: Segment[]) => ['actions', index, ...rest]
        const capabilities = EXECUTOR_CAPABILITIES[action.executor.kind]
        const protectedEnvs = action.availability.environments.filter((id) => environments.get(id)?.protected)

        refs(
            releaseTypes,
            'CFG-204',
            'release type',
            action.availability.releaseTypes,
            at('availability', 'releaseTypes')
        )
        refs(
            environments,
            'CFG-203',
            'environment',
            action.availability.environments,
            at('availability', 'environments')
        )
        action.notify.forEach((notify, notifyIndex) => {
            refs(channels, 'CFG-206', 'channel', notify.channels, at('notify', notifyIndex, 'channels'))
        })
        action.inputs.forEach((input, inputIndex) => {
            // A remote list is fetched with the connection's credentials: it must be the organization's own,
            // whatever its kind, as every other connection a project names.
            connection(
                input.options?.remote?.connection,
                undefined,
                at('inputs', inputIndex, 'options', 'remote', 'connection')
            )
            refs(
                releaseTypes,
                'CFG-204',
                'release type',
                input.filter.releaseTypes ?? [],
                at('inputs', inputIndex, 'filter', 'releaseTypes')
            )
            refs(
                environments,
                'CFG-203',
                'environment',
                input.filter.environments ?? [],
                at('inputs', inputIndex, 'filter', 'environments')
            )
            refs(
                environments,
                'CFG-203',
                'environment',
                input.filter.deployedTo ?? [],
                at('inputs', inputIndex, 'filter', 'deployedTo')
            )
        })

        if (capabilities.connection && !action.executor.connection) {
            const { kind } = action.executor
            const message = `\`${kind}\` needs a connection`
            add(
                'CFG-102',
                at('executor', 'connection'),
                said('CFG-102.connection', { params: { kind }, message })
            )
        }
        connection(action.executor.connection, 'executor', at('executor', 'connection'), action.executor.kind)

        const mode = action.result.mode
        if (mode !== undefined && !capabilities.modes.includes(mode)) {
            const { kind } = action.executor
            const code = kind === 'manual.checklist' ? 'CFG-505' : 'CFG-500'
            const modes = [...capabilities.modes]
            const message = `Result mode \`${mode}\` is not supported by \`${kind}\`; use ${modes.join(', ')}`
            const refused = said(code, { params: { mode, kind, modes }, message })
            add(code, at('result', 'mode'), refused, { mode, kind })
        }

        const keys = Object.keys(action.mapping)
        if (capabilities.mapping === null && keys.length > 0) {
            const { kind } = action.executor
            const message = `Mapping is not allowed for \`${kind}\``
            add('CFG-501', at('mapping'), said('CFG-501.none', { params: { kind }, message }), { kind })
        }
        if (capabilities.mapping === 'inputs' || capabilities.mapping === 'variables') {
            for (const key of keys) {
                if (
                    key === 'grant_context' ||
                    (capabilities.mapping === 'inputs' && !/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/.test(key))
                ) {
                    add(
                        'CFG-501',
                        at('mapping', key),
                        said('CFG-501.key', {
                            params: { key },
                            message: `Mapping key \`${key}\` is reserved or not a valid input name`
                        }),
                        { key }
                    )
                }
            }
        }
        const withContext = action.executor.config.includeGrantContext !== false
        if (
            action.executor.kind === 'github.workflow_dispatch' &&
            keys.length + (withContext ? 1 : 0) > LIMITS.githubInputs
        ) {
            const [max, n] = [LIMITS.githubInputs, keys.length]
            const message = `GitHub allows ${max} workflow inputs; \`${action.id}\` maps ${n}${withContext ? ' plus grant_context' : ''}`
            const context = withContext ? 'yes' : 'no'
            const over = said('CFG-402', { params: { max, action: action.id, n, context }, message })
            add('CFG-402', at('mapping'), over, { action: action.id, n })
        }

        if (
            (action.lock.scope === 'environment' || action.lock.scope === 'release_environment') &&
            action.availability.environments.length === 0
        ) {
            add(
                'CFG-211',
                at('lock', 'scope'),
                said('CFG-211', {
                    params: { scope: action.lock.scope },
                    message: `Lock scope \`${action.lock.scope}\` needs at least one environment`
                }),
                { scope: action.lock.scope }
            )
        }
        const group = action.lock.group ?? action.id
        const seen = groups.get(group)
        if (seen && seen.scope !== action.lock.scope) {
            add(
                'CFG-212',
                at('lock', 'group'),
                said('CFG-212', {
                    params: { group, action: seen.action, scope: seen.scope },
                    message: `Actions in lock group \`${group}\` must share the same scope (\`${seen.action}\` uses \`${seen.scope}\`)`
                }),
                { group }
            )
        } else if (!seen) {
            groups.set(group, { scope: action.lock.scope, action: action.id })
        }

        if (protectedEnvs.length > 0 && action.guards.confirm === 'none') {
            add(
                'CFG-602',
                at('guards', 'confirm'),
                said('CFG-602', {
                    params: { env: protectedEnvs[0] as string },
                    message: `Protected environment \`${protectedEnvs[0]}\` requires confirmation \`dialog\` or \`typed\``
                }),
                { env: protectedEnvs[0] }
            )
        }
        if (protectedEnvs.length > 0 && action.lock.scope === 'none') {
            add(
                'CFG-709',
                at('lock', 'scope'),
                said('CFG-709', {
                    params: { action: action.id, env: protectedEnvs[0] as string },
                    message: `\`${action.id}\` on protected environment \`${protectedEnvs[0]}\` has lock scope \`none\``
                }),
                { action: action.id, env: protectedEnvs[0] }
            )
        }
        if (
            protectedEnvs.length > 0 &&
            context.guardrails?.preventSelfApprovalOnProtected &&
            action.guards.approvals.preventSelfApproval === false
        ) {
            add(
                'CFG-603',
                at('guards', 'approvals', 'preventSelfApproval'),
                selfApproval(protectedEnvs[0] as string),
                { env: protectedEnvs[0] }
            )
        }
        if ([...action.label].length > 30) {
            add(
                'CFG-701',
                at('label'),
                said('CFG-701', {
                    params: { action: action.id },
                    message: `Label of \`${action.id}\` is longer than 30 characters and will be shortened on chat cards`
                }),
                { action: action.id }
            )
        }
    })

    config.environments.forEach((env, index) => {
        if (!config.actions.some((action) => action.availability.environments.includes(env.id))) {
            add(
                'CFG-704',
                ['environments', index],
                said('CFG-704', {
                    params: { env: env.id },
                    message: `\`${env.id}\` is not used by any action`
                }),
                {
                    env: env.id
                }
            )
        }
    })

    // rules
    config.rules.forEach((rule, index) => {
        const at = (...rest: Segment[]) => ['rules', index, ...rest]
        refs(
            releaseTypes,
            'CFG-204',
            'release type',
            rule.appliesTo.releaseTypes,
            at('appliesTo', 'releaseTypes')
        )
        refs(
            environments,
            'CFG-203',
            'environment',
            rule.appliesTo.environments,
            at('appliesTo', 'environments')
        )
        ref(actions, 'CFG-205', 'action', rule.then.recommend, at('then', 'recommend'))

        for (const outcome of ['warn', 'disable', 'hide', 'requireApproval'] as const) {
            refs(actions, 'CFG-205', 'action', rule.then[outcome], at('then', outcome))
        }

        if (rule.then.recommend && rule.then.warn.includes(rule.then.recommend)) {
            add(
                'CFG-703',
                at('then'),
                said('CFG-703', {
                    params: { action: rule.then.recommend },
                    message: `\`${rule.then.recommend}\` is both recommended and warned`
                }),
                {
                    action: rule.then.recommend
                }
            )
        }

        const targets = [
            rule.then.recommend,
            ...rule.then.warn,
            ...rule.then.disable,
            ...rule.then.hide,
            ...rule.then.requireApproval
        ]
        for (const id of new Set(targets)) {
            const action = id ? actions.get(id) : undefined
            if (!action) {
                continue
            }
            const types = rule.appliesTo.releaseTypes
            const envs = rule.appliesTo.environments
            const typeOverlap =
                types.length === 0 || types.some((type) => action.availability.releaseTypes.includes(type))
            // A run of an action with no environment has none, so a rule limited to some never applies.
            const envOverlap =
                envs.length === 0 || envs.some((env) => action.availability.environments.includes(env))
            if (!typeOverlap || !envOverlap) {
                add(
                    'CFG-712',
                    at('then'),
                    said('CFG-712', {
                        params: { rule: rule.id, action: id as string },
                        message: `Rule \`${rule.id}\` targets \`${id}\` outside its availability`
                    }),
                    {
                        rule: rule.id,
                        action: id
                    }
                )
            }
        }
    })

    // channels, routing, cards
    config.channels.forEach((channel, index) => {
        if (channel.kind !== 'webhook' && !channel.connection) {
            const { kind } = channel
            const message = `\`${kind}\` channels need a connection`
            add(
                'CFG-102',
                ['channels', index, 'connection'],
                said('CFG-102.connection', { params: { kind }, message })
            )
        }
        connection(channel.connection, 'notifier', ['channels', index, 'connection'], channel.kind)
    })
    config.routing.forEach((route, index) => {
        refs(channels, 'CFG-206', 'channel', route.channels, ['routing', index, 'channels'])
    })

    if (config.project.defaultChannel === null && config.routing.length === 0) {
        add(
            'CFG-711',
            ['project', 'defaultChannel'],
            said('CFG-711', { message: 'Events have nowhere to go: no route matches and no default channel' })
        )
    }

    const cardTypes = new Map<string, Set<string>>()
    config.cards.forEach((card, index) => {
        ref(channels, 'CFG-206', 'channel', card.channel, ['cards', index, 'channel'])
        refs(releaseTypes, 'CFG-204', 'release type', card.releaseTypes, ['cards', index, 'releaseTypes'])

        if (card.event === 'environment.frozen' && card.releaseTypes.length > 0) {
            add(
                'CFG-214',
                ['cards', index, 'releaseTypes'],
                said('CFG-214', { message: '`environment.frozen` cards cannot be filtered by release type' }),
                { event: card.event }
            )
        }

        const key = `${card.event}@${card.channel ?? '*'}`
        const seen = cardTypes.get(key) ?? new Set<string>()
        for (const type of card.releaseTypes.length > 0 ? card.releaseTypes : ['*']) {
            if (seen.has(type)) {
                const { event, channel } = card
                const message = `Card templates for \`${event}\` on \`${channel ?? 'every channel'}\` overlap on release type \`${type}\``
                add(
                    'CFG-213',
                    ['cards', index, 'releaseTypes'],
                    channel === null
                        ? said('CFG-213.every', { params: { event, type }, message })
                        : said('CFG-213.channel', { params: { event, channel, type }, message }),
                    {
                        event: card.event,
                        channel: card.channel,
                        type
                    }
                )
            }
            seen.add(type)
        }
        cardTypes.set(key, seen)
    })

    // placeholders left unbound (§21.2)
    if (context.requireBound) {
        const walk = (value: unknown, pointer: Segment[]) => {
            if (typeof value === 'string') {
                // Trimmed, as an export reads it (findPlaceholders): a field that trims would bind it, so a
                // padded one is no plain text either. Publish and import then agree on what a placeholder is.
                const match = PLACEHOLDER.exec(value.trim())
                if (match) {
                    add(
                        'CFG-604',
                        pointer,
                        said('CFG-604', {
                            params: { name: match[1] as string },
                            message: `Placeholder \`${match[1]}\` is not bound`
                        }),
                        { name: match[1] }
                    )
                }
            } else if (Array.isArray(value)) {
                value.forEach((item, index) => {
                    walk(item, [...pointer, index])
                })
            } else if (value !== null && typeof value === 'object') {
                for (const [key, item] of Object.entries(value)) {
                    walk(item, [...pointer, key])
                }
            }
        }
        walk(config, [])
    }

    return issues
}
