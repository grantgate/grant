// SPDX-License-Identifier: Apache-2.0
// Checking a project config document before it is published (.plan/03 §14, §19.3 steps 1–6): its shape,
// its references, every CEL condition and `{{ }}` template in the context it runs in, and its card
// templates. Errors stop a publish; warnings need the publisher to acknowledge them.

import { type CardEvent, validateCardTemplate } from '@grantgate/card-model'
import {
    type ChangeSummary,
    type ConfigIssue,
    configIssue,
    diffConfig,
    type Guardrails,
    jsonByteLength,
    LIMITS,
    type OrgConnection,
    type ProjectConfig,
    parseConfig,
    type Segment,
    summarizeChanges,
    validateReferences
} from '@grantgate/config-model'
import {
    type ContextId,
    checkTemplate,
    compileCel,
    type Issue,
    parseTemplate,
    type Target
} from '@grantgate/expression'

export interface ConfigCheckContext {
    /** The organization's connections by id: a reference to any other is an error (CFG-200). */
    connections: ReadonlyMap<string, OrgConnection>
    guardrails: Guardrails
    /**
     * Whether a `${NAME}` placeholder left in the document is an error (CFG-604): always at publish; not
     * when checking an export whose placeholders are still to be bound (03 §21.3).
     */
    requireBound?: boolean
    /** Warn instead of blocking transfer of an older freeze schedule that needs repair. */
    allowLegacyFreezeCron?: boolean
}

export interface ConfigCheck {
    /** The normalized document, when it has no error that stops reading it. */
    config?: ProjectConfig
    errors: ConfigIssue[]
    warnings: ConfigIssue[]
}

/** 12 §16: what an organization enforces until its own guardrails are stored. */
export const DEFAULT_GUARDRAILS: Guardrails & { requireApprovalForProtectedScope: boolean } = {
    minApprovalsOnProtected: 1,
    preventSelfApprovalOnProtected: true,
    requireApprovalForProtectedScope: true
}

/** `blocks[2].items[0].value` as pointer segments. */
const cardPointer = (path: string | undefined): Segment[] =>
    (path ?? '').match(/[^.[\]]+/g)?.map((part) => (/^\d+$/.test(part) ? Number(part) : part)) ?? []

/** Every CEL condition and template of a config, with where it is and the context it is evaluated in. */
function* expressionsOf(config: ProjectConfig): Generator<{
    pointer: Segment[]
    source: string
    context: ContextId
    /** A template, rendered for this target; absent for a CEL condition. */
    target?: Target
    /** Whether `secrets.*` may appear (D-18: only HTTP headers and auth). */
    secrets?: boolean
}> {
    for (const [t, type] of config.releaseTypes.entries()) {
        for (const [f, field] of type.fields.entries()) {
            if (field.default !== null) {
                yield {
                    pointer: ['releaseTypes', t, 'fields', f, 'default'],
                    source: field.default,
                    context: 'field.default',
                    target: 'text'
                }
            }
        }

        if (type.enrich.issues.urlTemplate !== null) {
            yield {
                pointer: ['releaseTypes', t, 'enrich', 'issues', 'urlTemplate'],
                source: type.enrich.issues.urlTemplate,
                context: 'issue.url',
                target: 'text'
            }
        }
    }

    for (const [a, action] of config.actions.entries()) {
        const at = (...rest: Segment[]): Segment[] => ['actions', a, ...rest]

        if (action.availability.visibleWhen !== null) {
            yield {
                pointer: at('availability', 'visibleWhen'),
                source: action.availability.visibleWhen,
                context: 'action.visibleWhen'
            }
        }

        for (const [i, input] of action.inputs.entries()) {
            if (input.default !== null && typeof input.default === 'object' && 'expr' in input.default) {
                yield {
                    pointer: at('inputs', i, 'default', 'expr'),
                    source: input.default.expr,
                    context: 'input.default'
                }
            }

            if (input.visibleWhen !== null) {
                yield {
                    pointer: at('inputs', i, 'visibleWhen'),
                    source: input.visibleWhen,
                    context: 'input.visibleWhen'
                }
            }

            if (input.options?.remote) {
                yield {
                    pointer: at('inputs', i, 'options', 'remote', 'url'),
                    source: input.options.remote.url,
                    context: 'input.remoteUrl',
                    target: 'url'
                }
            }
        }

        yield* mappingTemplates(action.mapping, at('mapping'))

        // Which fields take which target, and which may hold secrets, comes from the connector (CFG-502).
        // Until then every string is checked as text, and only an HTTP request may read secrets.
        for (const leaf of stringLeaves(action.executor.config, at('executor', 'config'))) {
            yield {
                ...leaf,
                context: 'executor.config',
                target: 'text',
                secrets: action.executor.kind === 'http.request'
            }
        }

        for (const [status, title] of Object.entries(action.result.titles)) {
            if (typeof title === 'string') {
                yield {
                    pointer: at('result', 'titles', status),
                    source: title,
                    context: 'result',
                    target: 'text'
                }
            }
        }

        if (action.result.note !== null) {
            yield {
                pointer: at('result', 'note'),
                source: action.result.note,
                context: 'result',
                target: 'text'
            }
        }
    }

    for (const [r, rule] of config.rules.entries()) {
        yield { pointer: ['rules', r, 'when'], source: rule.when, context: 'rule.when' }
        yield { pointer: ['rules', r, 'reason'], source: rule.reason, context: 'rule.reason', target: 'text' }
    }

    for (const [r, route] of config.routing.entries()) {
        yield { pointer: ['routing', r, 'when'], source: route.when, context: 'routing.when' }
    }
}

/** Every string in a JSON tree, with where it is. */
function* stringLeaves(node: unknown, pointer: Segment[]): Generator<{ pointer: Segment[]; source: string }> {
    if (typeof node === 'string') {
        yield { pointer, source: node }
    } else if (Array.isArray(node)) {
        for (const [index, item] of node.entries()) {
            yield* stringLeaves(item, [...pointer, index])
        }
    } else if (node !== null && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
            yield* stringLeaves(value, [...pointer, key])
        }
    }
}

/** The string leaves of a mapping: each is a template rendered into the executor's inputs (03 §8.5). */
function* mappingTemplates(
    node: unknown,
    pointer: Segment[]
): Generator<{ pointer: Segment[]; source: string; context: ContextId; target: Target }> {
    for (const leaf of stringLeaves(node, pointer)) {
        yield { ...leaf, context: 'mapping', target: 'inputs' }
    }
}

/**
 * Checks a document the way publish does. Executor `config` templates are parsed and checked as text; its
 * shape, and which of its fields may hold secrets, come from the connector of the action's connection
 * (CFG-502, 11) and are checked once connections exist.
 */
export function checkConfig(document: unknown, context: ConfigCheckContext): ConfigCheck {
    const parsed = parseConfig(document)
    const split = (issues: ConfigIssue[]): ConfigCheck => ({
        errors: issues.filter((issue) => issue.severity === 'error'),
        warnings: issues.filter((issue) => issue.severity === 'warning')
    })

    if (!parsed.config) {
        return split(parsed.issues)
    }

    const config = parsed.config
    const issues = [
        ...parsed.issues,
        ...validateReferences(config, {
            connections: context.connections,
            guardrails: context.guardrails,
            requireBound: context.requireBound ?? true,
            allowLegacyFreezeCron: context.allowLegacyFreezeCron ?? false
        })
    ]
    const add = (pointer: Segment[], found: Issue) =>
        issues.push(configIssue(config, found.code, pointer, found.message, undefined, found.severity))

    for (const expression of expressionsOf(config)) {
        if (expression.target === undefined) {
            for (const found of compileCel(expression.source, expression.context).issues) {
                add(expression.pointer, found)
            }

            continue
        }

        const template = parseTemplate(expression.source)

        for (const found of template.issues) {
            add(expression.pointer, found)
        }

        if (template.ast) {
            for (const found of checkTemplate(template.ast, expression.context, expression.target, {
                secrets: expression.secrets ?? false
            })) {
                add(expression.pointer, found)
            }
        }
    }

    const references = {
        actions: config.actions.map((action) => action.id),
        environments: config.environments.map((environment) => environment.id)
    }

    for (const [c, card] of config.cards.entries()) {
        for (const found of validateCardTemplate(
            { event: card.event as CardEvent, blocks: card.blocks },
            references
        )) {
            issues.push(
                configIssue(config, found.code, ['cards', c, ...cardPointer(found.path)], found.message)
            )
        }
    }

    if (jsonByteLength(config) > LIMITS.documentBytes) {
        issues.push(
            configIssue(
                null,
                'CFG-407',
                [],
                `The configuration with defaults exceeds ${LIMITS.documentBytes / 1024} KiB. Shorten it before publishing.`,
                { normalized: true }
            )
        )
    }

    return { config, ...split(issues) }
}

export type PreparedPublish =
    | {
          ok: true
          config: ProjectConfig
          warnings: ConfigIssue[]
          summary: ChangeSummary
          /** It touches a protected environment and the organization wants that approved (12 §17). */
          requiresApproval: boolean
      }
    | { ok: false; errors: ConfigIssue[]; warnings: ConfigIssue[] }

/**
 * §19.3 steps 1–7: checks the document, and against the published one (read the same way) what it changes
 * and whether that needs approval before it is published.
 */
export function preparePublish(
    document: unknown,
    published: unknown,
    context: ConfigCheckContext & { requireApprovalForProtectedScope: boolean }
): PreparedPublish {
    const checked = checkConfig(document, { ...context, allowLegacyFreezeCron: false })

    if (!checked.config || checked.errors.length > 0) {
        return { ok: false, errors: checked.errors, warnings: checked.warnings }
    }

    const before = published === undefined ? undefined : parseConfig(published).config
    const summary = summarizeChanges(diffConfig(before ?? {}, checked.config), before, checked.config)

    // A published document this Grant cannot read hides what the change removes, a protected environment
    // included: someone else looks at it before it goes out.
    if (published !== undefined && before === undefined) {
        summary.touchesProtected = true
    }

    return {
        ok: true,
        config: checked.config,
        warnings: checked.warnings,
        summary,
        requiresApproval: context.requireApprovalForProtectedScope && summary.touchesProtected
    }
}
