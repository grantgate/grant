// SPDX-License-Identifier: Apache-2.0
// Normalized read model of a published revision (.plan/03 §22, 10 §7.3). Rebuilt in full, in the same batch
// as the publish, so it always matches the published document. Pure: the database layer writes the rows.

import type { Change } from './diff.ts'
import { EXECUTOR_CAPABILITIES } from './references.ts'
import type { ProjectConfig } from './schema.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export interface Projections {
    environments: {
        environmentId: string
        name: string
        orderIndex: number
        color: string | null
        protected: boolean
    }[]
    releaseTypes: {
        releaseTypeId: string
        name: string
        sourceKinds: string[]
        tagPattern: string
        tagSyntax: string
        versionScheme: string
    }[]
    actions: {
        actionId: string
        label: string
        style: string
        orderIndex: number
        executorKind: string
        connectionId: string | null
        environmentIds: string[]
        releaseTypeIds: string[]
        lockScope: string
        lockGroup: string
    }[]
    rules: { ruleId: string; actionIds: string[] }[]
    channels: {
        channelId: string
        kind: string
        connectionId: string | null
        target: string
        mode: 'app' | 'webhook'
    }[]
    secretRefs: { name: string }[]
    /** Which connection is used where, to stop deleting a connection that is still in use. */
    connectionUsages: { connectionId: string; path: string }[]
}

export function projectConfig(config: ProjectConfig): Projections {
    const usages: Projections['connectionUsages'] = []
    const use = (id: string | undefined, path: string) => {
        if (id && UUID.test(id)) {
            usages.push({ connectionId: id, path })
        }
    }

    config.sources.forEach((source) => {
        use(source.connection, `sources[${source.id}].connection`)
    })
    config.environments.forEach((env) => {
        use(
            env.health.kind === 'connector' ? env.health.connection : undefined,
            `environments[${env.id}].health.connection`
        )
    })
    config.actions.forEach((action) => {
        use(action.executor.connection, `actions[${action.id}].executor.connection`)
        action.inputs.forEach((input) => {
            use(
                input.options?.remote?.connection,
                `actions[${action.id}].inputs[${input.key}].options.remote.connection`
            )
        })
    })
    config.channels.forEach((channel) => {
        use(channel.connection, `channels[${channel.id}].connection`)
    })

    return {
        environments: config.environments.map((env, index) => ({
            environmentId: env.id,
            name: env.name,
            orderIndex: env.order ?? index,
            color: env.color ?? null,
            protected: env.protected
        })),
        releaseTypes: config.releaseTypes.map((type) => ({
            releaseTypeId: type.id,
            name: type.name,
            sourceKinds: [...new Set(type.detection.sources.map((source) => source.kind))],
            tagPattern: type.matching.tagPattern.value,
            tagSyntax: type.matching.tagPattern.syntax,
            versionScheme: type.version.scheme
        })),
        actions: config.actions.map((action, index) => ({
            actionId: action.id,
            label: action.label,
            style: action.style,
            orderIndex: action.order ?? index,
            executorKind: action.executor.kind,
            connectionId:
                action.executor.connection && UUID.test(action.executor.connection)
                    ? action.executor.connection
                    : null,
            environmentIds: [...action.availability.environments],
            releaseTypeIds: [...action.availability.releaseTypes],
            lockScope: action.lock.scope,
            lockGroup: action.lock.group ?? action.id
        })),
        rules: config.rules.map((rule) => ({
            ruleId: rule.id,
            actionIds: [
                ...new Set(
                    [
                        rule.then.recommend,
                        ...rule.then.warn,
                        ...rule.then.disable,
                        ...rule.then.hide,
                        ...rule.then.requireApproval
                    ].filter((id): id is string => id !== undefined)
                )
            ]
        })),
        channels: config.channels.map((channel) => ({
            channelId: channel.id,
            kind: channel.kind,
            connectionId: channel.connection && UUID.test(channel.connection) ? channel.connection : null,
            target: channel.target,
            mode: channel.mode ?? (channel.connection ? 'app' : 'webhook')
        })),
        secretRefs: config.secrets.map((secret) => ({ name: secret.name })),
        connectionUsages: usages
    }
}

/** Default result mode of an action: the first its executor supports (03 §8.8). */
export const resultModeOf = (action: ProjectConfig['actions'][number]) =>
    action.result.mode ?? EXECUTOR_CAPABILITIES[action.executor.kind].modes[0]

/** Every string inside a value, as written: in JSON text a new line before a word would run into it. */
const strings = (value: unknown): string[] => {
    if (typeof value === 'string') return [value]
    if (value === null || typeof value !== 'object') return []

    return Object.values(value).flatMap(strings)
}

export interface ChangeSummary {
    added: number
    removed: number
    changed: number
    /** Touches the protected scope of 12 §17.1, so publishing may need approval. */
    touchesProtected: boolean
}

/**
 * The protected scope of configurations taken together: the environments any of them marks as protected, and
 * the actions of any of them that are there for one.
 */
export function protectedScope(configs: readonly ProjectConfig[]) {
    const environments = new Set(
        configs
            .flatMap((config) => config.environments)
            .filter((env) => env.protected)
            .map((env) => env.id)
    )
    const actions = configs
        .flatMap((config) => config.actions)
        .filter((action) => action.availability.environments.some((id) => environments.has(id)))

    return { environments, actions }
}

/** Summary stored with a revision (10 §7.2 `change_summary`). */
export function summarizeChanges(
    changes: readonly Change[],
    before: ProjectConfig | undefined,
    after: ProjectConfig
): ChangeSummary {
    const scope = protectedScope(before ? [before, after] : [after])
    const protectedEnvs = scope.environments
    const sensitiveActions = new Set(scope.actions.map((action) => action.id))
    const sensitiveRules = new Set(
        [...(before?.rules ?? []), ...after.rules]
            .filter((rule) =>
                [
                    rule.then.recommend,
                    ...rule.then.warn,
                    ...rule.then.disable,
                    ...rule.then.hide,
                    ...rule.then.requireApproval
                ].some((id) => id !== undefined && sensitiveActions.has(id))
            )
            .map((rule) => rule.id)
    )

    // 12 §17.1 items 4–5: which route, channel or card serves a protected environment's events depends on
    // CEL and on events, and which secret an action reads on its templates, so while any environment is
    // protected every change to them counts, as does a change to where cards go by default.
    const DELIVERY = new Set(['routing', 'channels', 'cards'])
    /** The parts of a release type that decide which tags it takes. */
    const TAKES = new Set(['detection', 'matching', 'version'])
    /** Release types a sensitive action ships: what makes a tag one of them decides what reaches production. */
    const sensitiveTypes = new Set(
        [...(before?.actions ?? []), ...after.actions]
            .filter((action) => sensitiveActions.has(action.id))
            .flatMap((action) => action.availability.releaseTypes)
    )
    const sensitiveIn = (collection: unknown, id: string) =>
        (collection === 'environments' && protectedEnvs.has(id)) ||
        (collection === 'actions' && sensitiveActions.has(id)) ||
        (collection === 'rules' && sensitiveRules.has(id)) ||
        (collection === 'releaseTypes' && sensitiveTypes.has(id))
    /** The text that may read the project's name and act on it (07 §4.2): routes say where cards go. */
    const readers = [before, after]
        .flatMap((config) => [
            ...(config?.actions ?? []).filter((action) => sensitiveActions.has(action.id)),
            ...(config?.rules ?? []).filter((rule) => sensitiveRules.has(rule.id)),
            ...(protectedEnvs.size > 0 ? (config?.routing ?? []) : [])
        ])
        .flatMap(strings)
    /** Any `project` that is not plainly another of its fields counts: `["name"]`, or the whole of it. */
    const readsName = readers.some((text) => /\bproject\b(?!\s*\.\s*(?:id|slug|timezone|vars)\b)/.test(text))
    /**
     * Where a new order matters: among rules that name a sensitive action, what is offered first, beside a
     * protected item. A rule naming none can still take the one recommendation, which is only a suggestion.
     */
    const orderMatters = (collection: unknown) =>
        (collection === 'environments' && protectedEnvs.size > 0) ||
        (collection === 'actions' && sensitiveActions.size > 0) ||
        (collection === 'rules' && sensitiveRules.size > 0)

    const touches = (change: Change) => {
        const [collection, item, field] = change.pointer
        const id = typeof item === 'object' ? item.id : undefined

        if (protectedEnvs.size > 0) {
            if (typeof collection === 'string' && DELIVERY.has(collection)) {
                return true
            }

            // The default channel, and the zone freeze windows and business hours read when they name none (03 §4).
            if (collection === 'project' && (item === 'defaultChannel' || item === 'timezone')) {
                return true
            }
        }

        // What sensitive actions and rules read without naming it by id: secrets, `project.vars`, and the
        // sources, which give a workflow the repository and branch it does not name itself (03 §8.4) and
        // releases the repository they are detected in.
        if (
            (collection === 'secrets' || collection === 'variables' || collection === 'sources') &&
            sensitiveActions.size > 0
        ) {
            return true
        }

        if (collection === 'project' && item === 'name' && readsName) {
            return true
        }

        // The slug is in a run's link, which a workflow is sent without any template asking for it.
        if (collection === 'project' && item === 'slug' && sensitiveActions.size > 0) {
            return true
        }

        // A tag two types take is refused. A type removed, or changed in what it takes, can leave such a tag
        // to a type that reaches production; one added can take a production tag too, so that its later
        // announcement, of a failure say, is refused.
        const wholeType = change.op !== 'reorder' && change.pointer.length === 2
        if (
            collection === 'releaseTypes' &&
            sensitiveTypes.size > 0 &&
            (wholeType || TAKES.has(field as string))
        ) {
            return true
        }

        if (change.op === 'reorder') {
            // A list inside one item (an action's inputs) matters only if that item does.
            return id === undefined ? orderMatters(collection) : sensitiveIn(collection, id)
        }

        if (id === undefined) {
            return false
        }

        // An `order` moves an item beside the protected ones as surely as a new array position does.
        if (field === 'order' && change.pointer.length === 3 && orderMatters(collection)) {
            return true
        }

        return sensitiveIn(collection, id)
    }

    return {
        added: changes.filter((change) => change.op === 'add').length,
        removed: changes.filter((change) => change.op === 'remove').length,
        changed: changes.filter((change) => change.op === 'replace' || change.op === 'reorder').length,
        // A first publish creates every protected environment, so it touches them all.
        touchesProtected: before === undefined ? protectedEnvs.size > 0 : changes.some(touches)
    }
}
