// SPDX-License-Identifier: Apache-2.0
// Checking a project config document before it is published (.plan/03 §14, §19.3 steps 1–6): its shape,
// its references, every CEL condition and `{{ }}` template in the context it runs in, and its card
// templates. Errors stop a publish; warnings need the publisher to acknowledge them.

import { type CardEvent, validateCardTemplate } from '@grantgate/card-model'
import {
    type Action,
    type ChangeSummary,
    type ConfigIssue,
    configIssue,
    connectionRefusal,
    diffConfig,
    EXECUTOR_CAPABILITIES,
    type ExecutorKind,
    type Guardrails,
    headerNameHider,
    holdsSecretDefault,
    jsonByteLength,
    LIMITS,
    type OrgConnection,
    type ProjectConfig,
    parseConfig,
    protectedScope,
    type Segment,
    summarizeChanges,
    targetIssues,
    validateReferences,
    type Written
} from '@grantgate/config-model'
import { type ContextId, checkTemplate, compileCel, parseTemplate, type Target } from '@grantgate/expression'
import { said, type Words } from '@grantgate/words'
import { conditionListCheck } from './condition-lists.ts'
import { type ConditionPlace, conditionNameCheck, reasonNameCheck } from './condition-names.ts'
import { conditionNullCheck } from './condition-nulls.ts'
import { conditionResultCheck, conditionTypeCheck } from './condition-types.ts'
import { executorIssues, isUnbound } from './executor-check.ts'
import { executorFieldPolicy } from './executor-fields.ts'
import { memberIssues } from './member-check.ts'
import { PATTERNS_TOO_LARGE, type PatternCheck, patternCap } from './pattern-cap.ts'
import { readPatterns } from './pattern-check.ts'
import type { ConfigMembers, ExecutorChecks } from './ports.ts'
import { resultNameCheck } from './result-names.ts'
import { defaultRefusal, takesOptions } from './run-inputs.ts'
import { addressOf, named, secretReads } from './secret-uses.ts'
import { runNameCheck, withNamespaceHint } from './template-names.ts'
import { type Finding, type Found, piece, told, worded } from './told.ts'
import { unavailableIssues } from './unavailable.ts'
import { variableNameCheck } from './variable-names.ts'

export { DEFAULT_GUARDRAILS } from '@grantgate/config-model'

/** What may be said of a value a project keeps of its own: never the value. */
export interface OwnSecret {
    /** The name of the connection it goes through. */
    connection: string
    /** Who set it, as a sentence names them before “set it on”, where the account can still be named. */
    setBy: { message: string; words: Words } | undefined
    setAt: Date
    fingerprint: string
}

export interface ConfigCheckContext {
    /** The organization's connections by id: a reference to any other is an error (CFG-200). */
    connections: ReadonlyMap<string, OrgConnection>
    /**
     * The project the document is of, for the limits on connections (CFG-215, CFG-216, CFG-719): its id, or
     * null for one being created, and its published document. `preparePublish` takes the latter from its
     * own. Leave it out where no project is in question.
     */
    project?: { id: string | null; published?: unknown }
    guardrails: Guardrails
    /**
     * Whether a `${NAME}` placeholder left in the document is an error (CFG-604): always at publish; not
     * when checking an export whose placeholders are still to be bound (03 §21.3).
     */
    requireBound?: boolean
    /**
     * The document is being exported or imported, not published: what only a draft needs to repair before
     * publishing is a warning, so that it can be moved and repaired there. That is an older freeze schedule,
     * what a connector finds, and a secret in an HTTP request setting that could hold one before (D-18).
     */
    transfer?: boolean
    /** What the connectors say of their executors' settings; without it they are not asked. */
    executorChecks?: ExecutorChecks
    /** The executor kinds the server can run (CFG-506); without it no kind is refused. */
    executorKinds?: ReadonlySet<ExecutorKind>
    /** What the members may do, for CFG-700 and CFG-713; without it they are not asked. */
    members?: ConfigMembers
    /**
     * By connection id, the secret names a value is kept of for this project, by the project or by the
     * connection: a name read through one of them and not among these is warned of, where an action reads it
     * (CFG-208) and where a webhook channel posts to it (CFG-720). Leave it out where no project is in
     * question.
     */
    keptSecrets?: ReadonlyMap<string, ReadonlySet<string>>
    /**
     * The values the project keeps of its own, by connection id and name. `preparePublish` warns where one
     * would newly be sent for a protected environment (CFG-719).
     */
    ownSecrets?: ReadonlyMap<string, ReadonlyMap<string, OwnSecret>>
}

export interface ConfigCheck {
    /** The normalized document, when it has no error that stops reading it. */
    config?: ProjectConfig
    errors: ConfigIssue[]
    warnings: ConfigIssue[]
}

/** `blocks[2].items[0].value` as pointer segments. */
const cardPointer = (path: string | undefined): Segment[] =>
    (path ?? '').match(/[^.[\]]+/g)?.map((part) => (/^\d+$/.test(part) ? Number(part) : part)) ?? []

interface Expression {
    pointer: Segment[]
    source: string
    context: ContextId
    /** A template, rendered for this target; absent for a CEL condition. */
    target?: Target
    /** Whether `secrets.*` may appear (D-18: only HTTP headers, `auth.secret` and `auth.username`). */
    secrets?: boolean
    /** Findings a document published before them may hold, so a transfer only warns of these. */
    held?: readonly string[]
    /** Of a template a run renders: its action, and whether it must say something (a checklist's item). */
    run?: { action: Action; item: boolean }
    /** Of a result text: its action, as it decides what a card of an ended run holds. */
    result?: Action
    /** Of a condition that is evaluated: which one, as it decides the names there are. */
    place?: ConditionPlace
    /** Of a rule's reason: the rule, as it decides the names there are. */
    reasonOf?: ProjectConfig['rules'][number]
}

/** The condition and the reason of each rule. */
function* ruleExpressions({ rules }: ProjectConfig): Generator<Expression> {
    for (const [r, rule] of rules.entries()) {
        const place: ConditionPlace = { context: 'rule.when', rule }

        yield { pointer: ['rules', r, 'when'], source: rule.when, context: 'rule.when', place }
        yield {
            pointer: ['rules', r, 'reason'],
            source: rule.reason,
            context: 'rule.reason',
            target: 'text',
            reasonOf: rule
        }
    }
}

/** Every CEL condition and template of a config, with where it is and the context it is evaluated in. */
function* expressionsOf(config: ProjectConfig): Generator<Expression> {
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
                context: 'action.visibleWhen',
                place: { context: 'action.visibleWhen', action }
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
                    context: 'input.visibleWhen',
                    place: { context: 'input.visibleWhen', action }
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

        const mapped = EXECUTOR_CAPABILITIES[action.executor.kind].mapping !== null

        for (const leaf of mappingTemplates(action.mapping, at('mapping'))) {
            yield { ...leaf, ...(mapped && { run: { action, item: false } }) }
        }

        // Every string is a template, judged as a run renders it (07 §11.6, D-18). What each setting must hold
        // is for the connector to say (executor-check.ts).
        // A request published before could read a secret anywhere and have any path.
        const held = action.executor.kind === 'http.request' ? ['TPL-120', 'TPL-131'] : []

        for (const leaf of stringLeaves(action.executor.config, at('executor', 'config'))) {
            const path = leaf.pointer.slice(4)
            const policy = executorFieldPolicy(action.executor.kind, path)

            yield { ...leaf, context: 'executor.config', ...policy, held, run: rendered(action, path) }
        }

        for (const [status, title] of Object.entries(action.result.titles)) {
            if (typeof title === 'string') {
                yield {
                    pointer: at('result', 'titles', status),
                    source: title,
                    context: 'result',
                    target: 'text',
                    result: action
                }
            }
        }

        if (action.result.note !== null) {
            yield {
                pointer: at('result', 'note'),
                source: action.result.note,
                context: 'result',
                target: 'text',
                result: action
            }
        }
    }

    yield* ruleExpressions(config)

    for (const [r, route] of config.routing.entries()) {
        const place: ConditionPlace = { context: 'routing.when', route }

        yield { pointer: ['routing', r, 'when'], source: route.when, context: 'routing.when', place }
    }
}

/** How a run renders the setting at `path`: all of them, but of a checklist only its words. */
function rendered(action: Action, [setting, , part]: readonly Segment[]) {
    const item = action.executor.kind === 'manual.checklist' && setting === 'items' && part === 'text'
    const words = action.executor.kind !== 'manual.checklist' || setting === 'instructions' || item

    return words ? { action, item } : undefined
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

/** The names a setting reads through its action's connection that nothing is kept of. */
function unkept({ secrets, run, source }: Expression, kept: ConfigCheckContext['keptSecrets']): string[] {
    const connection = secrets ? run?.action.executor.connection : undefined
    const names = connection === undefined ? undefined : kept?.get(connection)

    return names ? [...new Set(named(source))].filter((name) => !names.has(name)) : []
}

/** Reads one expression of `config` as publishing does; `forDraft` marks what only a new draft must repair. */
function expressionJudge(config: ProjectConfig, requireBound: boolean) {
    const names = runNameCheck(config)
    const resultNames = resultNameCheck(config)
    const reasonNames = reasonNameCheck(config)
    const conditionNames = conditionNameCheck(config)
    const conditionNulls = conditionNullCheck(config)
    const conditionTypes = conditionTypeCheck(config)
    const conditionResults = conditionResultCheck(config)
    const conditionLists = conditionListCheck(config)

    return (expression: Expression, report: (found: Finding, forDraft?: boolean) => void) => {
        if (expression.target === undefined) {
            // What a condition means is checked more closely than when some were published, so the new draft
            // is to repair those. One that does not parse was never taken; nor was what is not allowed
            // (EXP-130), except where the engine says that it was.
            for (const found of compileCel(expression.source, expression.context).issues) {
                report(found, found.wasAllowed || ['EXP-120', 'EXP-121', 'EXP-122'].includes(found.code))
            }
            const { place, source } = expression

            // A name a published document may hold from before, so the new draft is to repair it.
            for (const found of place ? conditionNames(place, source) : []) {
                report(found, true)
            }
            // Taken before Grant said so, so a transfer only warns of it.
            for (const found of place ? conditionResults(place, source) : []) {
                report(found, true)
            }
            // Advice only, which stops nothing.
            for (const check of place ? [conditionNulls, conditionTypes, conditionLists] : []) {
                for (const found of check(place as ConditionPlace, source)) report(found)
            }
            return
        }

        const template = parseTemplate(expression.source)

        for (const found of template.issues) {
            report(found)
        }

        // Read as text, a value still to be bound would be judged for what it is not.
        if (template.ast && (requireBound || !isUnbound(expression.source))) {
            for (const found of checkTemplate(template.ast, expression.context, expression.target, {
                secrets: expression.secrets ?? false
            })) {
                const said = expression.run
                    ? withNamespaceHint(
                          found,
                          template.ast,
                          expression.run.action,
                          expression.secrets ?? false
                      )
                    : found

                report(said, expression.held?.includes(said.code))
            }
            for (const found of expression.reasonOf ? reasonNames(expression.reasonOf, template.ast) : []) {
                report(found)
            }
            // Result texts render as empty where a name is not given, so these only warn.
            for (const found of expression.result ? resultNames(expression.result, template.ast) : []) {
                report(found)
            }
            // A name a published document may hold from before, so the new draft is to repair it.
            for (const found of expression.run
                ? names(
                      expression.run.action,
                      template.ast,
                      expression.run.item ? expression.source : undefined
                  )
                : []) {
                report(found, true)
            }
        }
    }
}

/** A problem of a condition or a reason, and where in its text it is, when the compiler says. */
export type RuleProblem = ConfigIssue & { range?: { start: number; end: number } }

/**
 * What publishing would find in the condition and the reason of each rule, and nothing else of the document,
 * read as `checkConfig` reads them. Their regexes have as many units as a whole document's have there, and
 * every rule with one that did not fit says so (CFG-409).
 */
export function checkRules(config: ProjectConfig): RuleProblem[] {
    // A value still to be bound, told of by what tells publish of it.
    const found: RuleProblem[] = validateReferences(config, { requireBound: true }).filter(
        ({ code, pointer: [list, , key] }) =>
            code === 'CFG-604' && list === 'rules' && (key === 'when' || key === 'reason')
    )
    const cap = patternCap()

    cap.limit(() => {
        const judge = expressionJudge(config, true)
        // Written twice, a condition is read once in a check, so the second time leaves nothing out anew.
        const short = new Set<string>()

        for (const expression of ruleExpressions(config)) {
            const written = `${expression.context} ${expression.source}`
            const left = cap.leaves(() =>
                judge(expression, (read) => {
                    const { code, severity, range } = read
                    const issue = configIssue(config, code, expression.pointer, read, undefined, severity)
                    found.push({ ...issue, ...(range && { range }) })
                })
            )

            if (left) short.add(written)
            if (short.has(written)) {
                found.push(configIssue(config, 'CFG-409', expression.pointer, PATTERNS_TOO_LARGE))
            }
        }
    })

    return found
}

/**
 * Checks a document the way publish does. Executor `config` templates are checked as a run renders them; what
 * the settings must hold is checked by the connector of each action's kind, when one is given.
 */
export function checkConfig(document: unknown, context: ConfigCheckContext): ConfigCheck {
    const cap = patternCap()

    return cap.limit(() => checkDocument(document, context, cap))
}

function checkDocument(document: unknown, context: ConfigCheckContext, cap: PatternCheck): ConfigCheck {
    const parsed = parseConfig(document)
    const split = (issues: ConfigIssue[]): ConfigCheck => ({
        errors: issues.filter((issue) => issue.severity === 'error'),
        warnings: issues.filter((issue) => issue.severity === 'warning')
    })

    if (!parsed.config) {
        return split(parsed.issues)
    }

    const config = parsed.config
    const requireBound = context.requireBound ?? true
    const { project } = context
    const issues = [
        ...parsed.issues,
        ...validateReferences(config, {
            connections: context.connections,
            ...(project && {
                project: {
                    id: project.id,
                    // One that cannot be read says nothing was used before.
                    published:
                        project.published === undefined ? undefined : parseConfig(project.published).config
                }
            }),
            guardrails: context.guardrails,
            requireBound,
            allowLegacyFreezeCron: context.transfer ?? false
        })
    ]
    /** What stops publishing but not a transfer. */
    const repairable = new Set<ConfigIssue>()
    // A limit is the organization's to change, not the file's: where it is moved to, the draft repairs it.
    for (const issue of issues) {
        if (issue.code === 'CFG-215' || issue.code === 'CFG-216') repairable.add(issue)
    }
    /** Records an issue. One `forDraft` is only warned of in a transfer: the new draft is to repair it. */
    const report = (issue: ConfigIssue, forDraft = false) => {
        issues.push(issue)

        if (forDraft) repairable.add(issue)
    }
    const add = (pointer: Segment[], found: Found, forDraft = false) =>
        report(configIssue(config, found.code, pointer, found, undefined, found.severity), forDraft)

    const judge = expressionJudge(config, requireBound)

    const variables = variableNameCheck(config)
    const kept = context.keptSecrets

    for (const [index, channel] of config.channels.entries()) {
        const address = addressOf(channel)
        const names = address?.through === undefined ? undefined : kept?.get(address.through)
        if (!address || !names || names.has(address.name)) continue

        // A warning, never a refusal: the value can be set after publishing, and before a card.
        const why = said('CFG-720', {
            params: { name: address.name },
            message: `Neither this project nor the channel’s connection has a secret \`${address.name}\`, so its cards would not be sent. Have a project admin set it on the project’s Secrets page, or set it on the connection’s page.`
        })
        report(configIssue(config, 'CFG-720', ['channels', index, 'target'], why, undefined, 'warning'))
    }

    // A URL is a credential in plain sight, so it is refused; a wrong shape only leaves its channel without
    // cards. A file or a draft being moved is newly written, so there both are refused.
    for (const issue of targetIssues(config, { refuse: context.transfer ?? false })) report(issue)

    for (const expression of expressionsOf(config)) {
        const { pointer, source, context } = expression
        judge(expression, (found, forDraft) => add(pointer, found, forDraft))
        for (const name of unkept(expression, kept)) {
            // A warning, never a refusal: the value can be set after publishing, and before a run.
            const why = said('CFG-208', {
                params: { name },
                message: `Neither this project nor the action’s connection has a secret \`${name}\`, so a send would fail. Set it on the project’s Secrets page or the connection’s page.`
            })
            report(configIssue(config, 'CFG-208', pointer, why, undefined, 'warning'))
        }
        if (expression.target === undefined) cap.checked(pointer)

        // Of these, nothing above speaks of a variable that is not there.
        if (context === 'input.default') {
            for (const found of variables.expression(source, context)) add(pointer, found)
        } else if (context === 'issue.url' || context === 'input.remoteUrl') {
            for (const found of variables.template(source)) add(pointer, found)
        }
    }

    const patterns = readPatterns(config, requireBound, cap)

    for (const refusal of patterns.refused) {
        // Published before anything compiled them, so the new draft is to repair them.
        report(configIssue(config, 'CFG-306', refusal.pointer, refusal), true)
    }

    for (const [a, action] of config.actions.entries()) {
        for (const [i, input] of action.inputs.entries()) {
            // A choice with nothing to choose from. Options loaded from a URL are told of as such (CFG-506).
            const bare = takesOptions(input.type) && !input.options?.static && !input.options?.remote
            const noOptions = (message: Written, severity?: 'warning') =>
                configIssue(
                    config,
                    'CFG-102',
                    ['actions', a, 'inputs', i, 'options', 'static'],
                    message,
                    undefined,
                    severity
                )

            const params = { type: input.type }
            const unanswered = said('CFG-102.unanswered', {
                params,
                message: `A required \`${input.type}\` with no options can never be answered, so a run that shows it is refused. List the choices in \`options.static\`, or remove the input.`
            })

            // Shown to every run, it stops every run. With a condition it may stop only some, as below.
            if (bare && input.required && input.visibleWhen === null) {
                // Published before Grant said so, so a transfer only warns of it.
                report(noOptions(unanswered), true)
                continue
            }

            // Both are for a draft to repair: a document published before these checks may hold one.
            const wrong = (code: string, message: Written) =>
                report(configIssue(config, code, ['actions', a, 'inputs', i, 'default'], message), true)

            if (holdsSecretDefault(input)) {
                wrong(
                    'CFG-600',
                    said('CFG-600', {
                        message:
                            'A secret input takes no default: it would be kept in the configuration, which every member can read. Remove it: the input is for a value given when the action is run, which Grant cannot take yet. A value that is always the same belongs in a named secret of the project.'
                    })
                )
                continue
            }

            // A pattern that was not read is not the default's fault, and is not to be compiled here either.
            const { pattern, ...rest } = input.validation
            const judged = patterns.unread.has(`${a}.${i}`) ? { ...input, validation: rest } : input
            const refusal = cap.field(['actions', a, 'inputs', i, 'default'], () => defaultRefusal(judged))

            if (refusal) {
                const lead = said('CFG-103.default_refused', {
                    message: 'A run that keeps this default would be refused.'
                })
                wrong('CFG-103', worded(told`${piece(lead)} ${piece(refusal)}`))
            } else if (bare) {
                const unused = said('CFG-102.unused', {
                    params,
                    message: `This \`${input.type}\` has no options, so nothing can be chosen. List the choices in \`options.static\`, or remove the input.`
                })
                report(noOptions(input.required ? unanswered : unused, 'warning'))
            }
        }
    }

    const leftOut = cap.unchecked()

    // Published before patterns had a cap, so a transfer only warns of it.
    if (leftOut) report(configIssue(config, 'CFG-409', leftOut, PATTERNS_TOO_LARGE), true)

    const references = {
        actions: config.actions.map((action) => action.id),
        environments: config.environments.map((environment) => environment.id),
        actionEnvironments: new Map(
            config.actions.map(({ id, availability }) => [id, availability.environments])
        )
    }

    for (const [c, card] of config.cards.entries()) {
        for (const found of validateCardTemplate(
            { event: card.event as CardEvent, blocks: card.blocks },
            references
        )) {
            const pointer = ['cards', c, ...cardPointer(found.path)]

            issues.push(configIssue(config, found.code, pointer, found, undefined, found.severity))
        }
        // What a card writes is all text, so every text of it is read for a variable.
        for (const { pointer, source } of stringLeaves(card.blocks, ['cards', c, 'blocks'])) {
            for (const found of variables.card(source)) add(pointer, found)
        }
    }

    if (context.members) issues.push(...memberIssues(config, context.members))

    // Published before Grant said so, so a transfer only warns of it.
    for (const issue of unavailableIssues(config, context.executorKinds)) report(issue, true)

    // Last: a connector is not to repeat what has been said above.
    for (const issue of executorIssues(config, context.executorChecks ?? new Map(), issues, requireBound)) {
        report(issue, true)
    }

    if (jsonByteLength(config) > LIMITS.documentBytes) {
        const kb = LIMITS.documentBytes / 1024
        const tooLarge = said('CFG-407.normalized', {
            params: { kb },
            message: `The configuration with defaults exceeds ${kb} KiB. Shorten it before publishing.`
        })
        issues.push(configIssue(null, 'CFG-407', [], tooLarge, { normalized: true }))
    }

    const moved = (issue: ConfigIssue): ConfigIssue =>
        context.transfer && repairable.has(issue) ? { ...issue, severity: 'warning' } : issue

    return { config, ...split(issues.map(moved).map(headerNameHider(config))) }
}

/**
 * The project's own values that a publish would newly put to use for a protected environment, where the
 * published configuration did not protect them (CFG-719): sent by an action that can reach one, or posted to
 * by a webhook channel while there is one. Who may write a value is judged as it is written, so one written
 * before its place was protected may be a builder's, or have been set with no passkey, and it is used instead
 * of the connection's. Once published, the place is protected and is not told of again.
 */
function newlySent(
    config: ProjectConfig,
    published: unknown,
    before: ProjectConfig | undefined,
    { ownSecrets: own, connections, project }: ConfigCheckContext
): ConfigIssue[] {
    if (!own?.size) return []

    // Protected as a publish counts it: an environment protected before the change still is, for this one.
    const scope = protectedScope(before ? [before, config] : [config])
    const guarded = new Set(scope.actions)
    // A first publish, or a published configuration that cannot be read, protects nothing that can be told.
    const was = before && secretReads([published])
    const found: ConfigIssue[] = []

    /** What follows where a project that may not use the connection is told now, ahead of being let in. */
    const onceLetIn = (through: string) => {
        const listed = { projectIds: connections.get(through)?.projectIds ?? null, protectedOnly: false }
        const shut = project && connectionRefusal(listed, project.id ?? '', 'not_judged')

        return shut ? ' once the project may use the connection' : ''
    }

    /** One value: what would newly use it, then who set it, when and which. */
    const tell = (pointer: Segment[], sends: { message: string; words: Words }, value: OwnSecret) => {
        const at = `${value.setAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`
        const by = value.setBy ?? said('setter.gone', { message: 'An account that can no longer be named' })
        const set = said('CFG-719.set_at', {
            params: { setAt: value.setAt.toISOString(), fingerprint: value.fingerprint },
            message: `set it on ${at} (fingerprint \`${value.fingerprint}\`), and the published configuration does not protect that name for this connection. Check that it is the value meant, or have a project admin set it again.`
        })
        const why = worded(told`${piece(sends)} ${piece(by)} ${piece(set)}`)

        found.push(configIssue(config, 'CFG-719', pointer, why, undefined, 'warning'))
    }

    for (const { pointer, source, secrets, run } of expressionsOf(config)) {
        const through = secrets && run && guarded.has(run.action) ? run.action.executor.connection : undefined
        const values = through === undefined ? undefined : own.get(through)
        if (through === undefined || !values) continue

        // A connection for protected environments only sends nothing of an action that has none: it is told of
        // when one is added. A project that may not use the connection is told now, as this publish protects
        // the place and nothing would tell of it once the project is let in.
        const best = config.environments.find(
            (env) => env.protected && run?.action.availability.environments.includes(env.id)
        )
        const only = { projectIds: null, protectedOnly: connections.get(through)?.protectedOnly ?? false }
        if (connectionRefusal(only, '', best ?? null)) continue
        const once = onceLetIn(through)

        for (const name of new Set(named(source))) {
            const value = values.get(name)
            if (!value || was?.of(through, name).protected) continue

            const sends = said('CFG-719.value', {
                params: { name, connection: value.connection, once: once ? 'yes' : 'no' },
                message: `This action can reach a protected environment, and would send the project’s own value of \`${name}\` for the connection \`${value.connection}\`${once}.`
            })
            tell(pointer, sends, value)
        }
    }

    // A channel is of no environment: while any is protected, what it posts may be of that one.
    for (const [index, channel] of scope.environments.size > 0 ? config.channels.entries() : []) {
        const address = addressOf(channel)
        if (address?.through === undefined) continue
        const { through, name } = address
        const value = own.get(through)?.get(name)
        if (!value || was?.channelOf(through, name).protected) continue

        const once = onceLetIn(through)
        const posts = said('CFG-719.channel', {
            params: { name, connection: value.connection, once: once ? 'yes' : 'no' },
            message: `While an environment is protected, this channel would post to the address this project keeps of its own under \`${name}\` for the connection \`${value.connection}\`${once}.`
        })
        tell(['channels', index, 'target'], posts, value)
    }

    return found.map(headerNameHider(config))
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
    const checked = checkConfig(document, {
        ...context,
        transfer: false,
        ...(context.project && { project: { ...context.project, published } })
    })
    const before = published === undefined ? undefined : parseConfig(published).config
    // Told of first, so that it is not lost among lesser ones.
    const warnings = checked.config
        ? [...newlySent(checked.config, published, before, context), ...checked.warnings]
        : checked.warnings

    if (!checked.config || checked.errors.length > 0) {
        return { ok: false, errors: checked.errors, warnings }
    }

    const summary = summarizeChanges(diffConfig(before ?? {}, checked.config), before, checked.config)

    // A published document this Grant cannot read hides what the change removes, a protected environment
    // included: someone else looks at it before it goes out.
    if (published !== undefined && before === undefined) {
        summary.touchesProtected = true
    }

    return {
        ok: true,
        config: checked.config,
        warnings,
        summary,
        requiresApproval: context.requireApprovalForProtectedScope && summary.touchesProtected
    }
}
