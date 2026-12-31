// SPDX-License-Identifier: Apache-2.0
// The names a run's templates read, judged at publish, so that a template no run can render is not published.
// The rule: an error means no run of the action can render the template; a warning means some can. The one
// exception is a fact set only after sending (`run.startedAt`): it renders, as nothing, and is refused.
// What the project names, and how a message says a name, is shared with condition-names.ts.

import type { Action, ProjectConfig } from '@grantgate/config-model'
import { deploymentNames, RUN_INPUT_NAMES, RUN_NAMES, type RunName } from '@grantgate/config-model'
import { type Issue, nearestName, render, type TemplateAst, type TemplatePart } from '@grantgate/expression'
import { said } from '@grantgate/words'
import { defaultFills } from './release-type.ts'
import { type Found, nothing, piece, type Told, told, worded } from './told.ts'

type Segment = string | number
type Interpolation = Extract<TemplatePart, { kind: 'interpolation' }>

type FieldDef = ProjectConfig['releaseTypes'][number]['fields'][number]

/** What the release types an action allows say of one field: each list names the types where it is so. */
export interface Field {
    /** Without it. */
    lacking: string[]
    /** Not required, and no `default` fills it. */
    optional: string[]
    /** Required with no `default` to fill it, which only a `ready` release is sure to have met. */
    required: string[]
    /** Where it is not JSON, so that nothing stands under it. */
    scalar: string[]
    /** JSON, with a `default`: what that fills in is stored as text, with nothing under it. */
    defaulted: string[]
    /** Some type takes JSON in it, so a path may stand under it. */
    json: boolean
    /** Some type takes a number in it. */
    number: boolean
}

/** Why a field that some release type takes JSON in may hold text, and on which types. */
export function textOn(key: string, { scalar, defaulted }: Field): Told {
    const field = written([key])

    if (defaulted.length === 0) {
        return piece(
            said('field.scalar', {
                params: { field, types: scalar },
                message: `Field \`${field}\` does not always hold JSON on release types ${listed(scalar)}`
            })
        )
    }

    const filled = `holds text where its \`default\` fills it on release types ${listed(defaulted)}, as a default is stored as text`

    return piece(
        scalar.length === 0
            ? said('field.defaulted', {
                  params: { field, types: defaulted },
                  message: `Field \`${field}\` ${filled}`
              })
            : said('field.scalar_defaulted', {
                  params: { field, scalar, defaulted },
                  message: `Field \`${field}\` does not always hold JSON on release types ${listed(scalar)}, and ${filled}`
              })
    )
}

export const lackingOn = (key: string, types: string[]) =>
    piece(
        said('field.lacking', {
            params: { field: written([key]), types },
            message: `Field \`${written([key])}\` is not defined on release types ${listed(types)}`
        })
    )

export const optionalOn = (key: string, types: string[]) =>
    piece(
        said('field.optional', {
            params: { field: written([key]), types },
            message: `Field \`${written([key])}\` is optional on release types ${listed(types)}`
        })
    )

export const requiredOnReady = (key: string) =>
    piece(
        said('field.required_ready', {
            params: { field: written([key]) },
            message: `Only a \`ready\` release is sure to have the required field \`${written([key])}\``
        })
    )

export const noFieldOf = (action: string, key: string) =>
    piece(
        said('field.none_action', {
            params: { action, field: written([key]) },
            message: `No release type of the action \`${action}\` has the field \`${written([key])}\``
        })
    )

export const noInput = (input: string, action: string) =>
    piece(
        said('input.none', {
            params: { input: written([input]), action },
            message: `Input \`${written([input])}\` is not defined on action \`${action}\``
        })
    )

export const correctName = piece(said('name.correct', { message: 'Correct the name.' }))
export const addField = piece(
    said('field.add', { message: 'Add the field to a release type, or correct the name.' })
)
export const addInput = piece(said('input.add', { message: 'Add the input, or correct the name.' }))
export const removeIt = piece(said('name.remove', { message: 'Remove it.' }))
export const removeOrDefault = piece(
    said('name.remove_or_default', { message: 'Remove it, or give it a `default` filter.' })
)

interface Scope {
    action: Action
    vars: ReadonlySet<string>
    environments: readonly string[]
    inputs: ReadonlyMap<string, Action['inputs'][number]>
    /** Absent when the action lists no type there is, which is said of the list itself (CFG-204). */
    fields?: ReadonlyMap<string, Field>
    suggest: Suggest
}

/** ` Did you mean `prefix.name`?` for the candidate nearest to `name`, or nothing. */
export type Suggest = (prefix: string, name: Segment, candidates: () => Iterable<string>) => Told

const didYouMean = (name: string) =>
    piece(said('suggest.meant', { params: { name }, message: ` Did you mean \`${name}\`?` }))

/** How many names are looked for: each search reads every candidate, and a document can misspell thousands. */
export const MAX_SUGGESTIONS = 20

/** One action's suggestions, kept as its names are, and counted with every other's. */
export function suggester(budget: { left: number }): Suggest {
    const found = new Map<string, Told>()

    return (prefix, name, candidates) => {
        if (typeof name !== 'string' || name.length > MAX_NAME) return nothing

        const at = `${prefix}.${name}`
        let hint = found.get(at)

        if (hint === undefined) {
            if (budget.left === 0) return nothing
            budget.left -= 1

            const meant = nearestName(name, candidates())

            hint = meant ? didYouMean(`${prefix}.${meant}`) : nothing
            found.set(at, hint)
        }

        return hint
    }
}

/** A name longer than any a project gives is not repeated: it may be a value pasted where a name belongs. */
export const MAX_NAME = 64

export const written = (path: readonly Segment[]) =>
    path
        .map((part, at) => {
            if (typeof part === 'number') return `[${part}]`

            const name = part.length > MAX_NAME ? `(a name of ${part.length} characters)` : part

            return at === 0 ? name : `.${name}`
        })
        .join('')

const hasDefault = (part: Interpolation) => part.filters.some((filter) => filter.name === 'default')

const alwaysDefault = piece(
    said('template.always_default', { message: ', so this always renders its default.' })
)

/** For a name nothing has: with a `default` the template renders, and always that. */
const missing = (part: Interpolation, code: string, what: Told, fix: Told): Found =>
    hasDefault(part)
        ? { code, severity: 'warning', ...worded(told`${what}${alwaysDefault} ${fix}`) }
        : { code, severity: 'error', ...worded(told`${what}. ${fix}`) }

/** For a name there is that no run has a value for: a `default` is the way to read it. */
const never = (part: Interpolation, what: Told): Found | undefined =>
    hasDefault(part)
        ? undefined
        : { code: 'TPL-110', severity: 'error', ...worded(told`${what} ${removeOrDefault}`) }

const unknown = (part: Interpolation, meant: Told = nothing) =>
    missing(
        part,
        'TPL-110',
        piece(
            said('name.none', {
                params: { name: written(part.path) },
                message: `There is no \`${written(part.path)}\``
            })
        ),
        told`${correctName}${meant}`
    )

export const listed = (ids: readonly string[]) => ids.map((id) => `\`${id}\``).join(', ')

/** The names to suggest of these: none that publishing then refuses. */
export const offered = (names: Readonly<Record<string, RunName>>) =>
    Object.keys(names).filter((name) => {
        const held = names[name]

        return (
            held !== 'unrecorded' &&
            held !== 'after_sending' &&
            !(
                typeof held === 'object' &&
                'list' in held &&
                (held.list === 'unrecorded' || held.list === 'after_sending')
            )
        )
    })

/** The inputs a template can send: not a secret one. */
const sendable = ({ inputs }: Scope) =>
    [...inputs].flatMap(([key, { type }]) => (RUN_INPUT_NAMES[type] === null ? [] : key))

const environmentless = (action: Action) => action.availability.environments.length === 0

const mayFail = (code: string, why: Told): Found => ({ code, severity: 'warning', ...worded(why) })

/** `release.fields.<key>` and what follows it. */
function field(scope: Scope, part: Interpolation): Found | undefined {
    const [, , key, ...rest] = part.path
    const { fields, action } = scope

    if (typeof key !== 'string') return unknown(part)
    if (!fields) return undefined

    const known = fields.get(key)

    if (!known) {
        const meant = scope.suggest('release.fields', key, () => fields.keys())

        return missing(part, 'CFG-210', noFieldOf(action.id, key), told`${addField}${meant}`)
    }
    if (rest.length > 0 && !known.json) return unknown(part)
    if (hasDefault(part)) return undefined
    if (known.lacking.length > 0) {
        const then = said('template.lacking_fails', {
            message:
                ', so a run of their releases fails. Add the field to them, or give it a `default` filter.'
        })

        return mayFail('CFG-210', told`${lackingOn(key, known.lacking)}${piece(then)}`)
    }
    if (rest.length > 0 && known.scalar.length + known.defaulted.length > 0) {
        const then = said('template.under_fails', {
            message:
                ', so nothing stands under it there and a run of such a release fails. Give it a `default` filter.'
        })

        return mayFail('TPL-111', told`${textOn(key, known)}${piece(then)}`)
    }
    if (known.optional.length > 0) {
        const then = said('template.optional_fails', {
            message:
                ', so a run of a release without it fails. Make it required, or give it a `default` filter.'
        })

        return mayFail('TPL-111', told`${optionalOn(key, known.optional)}${piece(then)}`)
    }

    const unready = action.availability.releaseStatuses.filter((status) => status !== 'ready')

    if (known.required.length === 0 || unready.length === 0) return undefined

    const then = said('template.unready', {
        params: { action: action.id, statuses: unready },
        message: `, and the action \`${action.id}\` also runs on ${listed(unready)} ones. Give it a \`default\` filter.`
    })

    return mayFail('TPL-111', told`${requiredOnReady(key)}${piece(then)}`)
}

/** A path under an input that a run may leave empty: the input is null there, with nothing under it. */
function emptied({ inputs }: Scope, part: Interpolation): Found | undefined {
    const input = inputs.get(part.path[1] as string)

    if (!input || hasDefault(part) || (input.required && input.visibleWhen === null)) return undefined

    const params = { input: written([input.key]), name: written(part.path) }

    return {
        code: 'TPL-111',
        severity: 'warning',
        ...said('template.input_empty', {
            params,
            message: `Input \`${params.input}\` may be left empty, and a run that leaves it so has no \`${params.name}\` and fails. Make it required and always shown, or give it a \`default\` filter.`
        })
    }
}

function judge(scope: Scope, part: Interpolation): Found | undefined {
    const [namespace, ...rest] = part.path

    // `secrets`, or a namespace the context does not allow: the context check speaks of those.
    if (typeof namespace !== 'string' || !Object.hasOwn(RUN_NAMES, namespace)) return undefined

    let name: RunName = RUN_NAMES[namespace as keyof typeof RUN_NAMES]
    const absent = namespace === 'environment' && environmentless(scope.action)

    for (const [at, segment] of rest.entries()) {
        if (name === 'open') break
        if (name === 'deployments') name = deploymentNames(scope.environments)
        if (name === 'fields') return field(scope, part)
        if (name === 'vars') {
            const last = at === rest.length - 1

            if (typeof segment === 'string' && scope.vars.has(segment)) {
                return last ? undefined : unknown(part)
            }

            return unknown(part, last ? scope.suggest('project.vars', segment, () => scope.vars) : nothing)
        }
        if (name === 'inputs') {
            const type = typeof segment === 'string' ? scope.inputs.get(segment)?.type : undefined

            if (typeof segment !== 'string') return unknown(part)
            if (type === undefined) {
                const meant = scope.suggest('inputs', segment, () => sendable(scope))
                const what = noInput(segment, scope.action.id)

                return missing(part, 'CFG-209', what, told`${addInput}${meant}`)
            }

            const holds: RunName | null = RUN_INPUT_NAMES[type]

            if (holds === null) {
                const what = said('template.secret_input', {
                    params: { name: written(part.path) },
                    message: `A template cannot send the secret input \`${written(part.path)}\``
                })

                return missing(part, 'TPL-120', piece(what), removeIt)
            }
            name = holds
        } else if (typeof name === 'object' && 'list' in name && typeof segment === 'number') {
            name = name.list
        } else if (
            typeof name === 'object' &&
            'keys' in name &&
            typeof segment === 'string' &&
            Object.hasOwn(name.keys, segment)
        ) {
            name = name.keys[segment] as RunName
        } else {
            const names = typeof name === 'object' && 'keys' in name && !absent ? name.keys : undefined
            const prefix = written(part.path.slice(0, at + 1))

            return unknown(part, names && scope.suggest(prefix, segment, () => offered(names)))
        }

        if (name === 'unrecorded') {
            const what = said('template.unrecorded', {
                params: { name: written(part.path) },
                message: `Grant does not record \`${written(part.path)}\` yet, so it is never known when a run is sent.`
            })

            return never(part, piece(what))
        }
        if (name === 'after_sending' && at === rest.length - 1) {
            const what = said('template.after_sending', {
                params: { name: written(part.path) },
                message: `\`${written(part.path)}\` is never known when the run is sent.`
            })

            return never(part, piece(what))
        }
    }

    if (namespace === 'inputs' && rest.length > 1) return emptied(scope, part)
    if (!absent || rest.length === 0) return undefined

    const what = said('template.no_environment', {
        params: { action: scope.action.id, name: written(part.path) },
        message: `The action \`${scope.action.id}\` has no environment, so \`${written(part.path)}\` is never known when its run is sent.`
    })

    return never(part, piece(what))
}

/** A name no run has a value for: nothing has it, or what it names is always empty. */
function unfilled(scope: Scope, part: Interpolation) {
    const path = written(part.path)

    if (path === 'actor.groups') return true
    if (path === 'environment') return environmentless(scope.action)

    return judge(scope, { ...part, filters: [] })?.severity === 'error'
}

/** A text no run gives any words: no run has its names, and rendered without them it is blank. */
function rendersNothing(scope: Scope, ast: TemplateAst, source: string) {
    const blank =
        ast.parts.some((part) => part.kind === 'interpolation') &&
        ast.parts.every((part) => (part.kind === 'text' ? part.value.trim() === '' : unfilled(scope, part)))

    if (!blank) return false

    const { value, error } = render(
        source,
        { actor: { groups: [] } },
        { context: 'executor.config', target: 'text', strict: false }
    )

    return !error && String(value ?? '').trim() === ''
}

export function fieldsOf(releaseTypes: ProjectConfig['releaseTypes'], fills: (def: FieldDef) => boolean) {
    const keys = releaseTypes.map((type) => ({
        id: type.id,
        has: new Set(type.fields.map(({ key }) => key))
    }))
    const fields = new Map<string, Field>()

    for (const type of releaseTypes) {
        for (const def of type.fields) {
            const known = fields.get(def.key) ?? {
                lacking: [],
                optional: [],
                required: [],
                scalar: [],
                defaulted: [],
                json: false,
                number: false
            }

            if (!fills(def)) (def.required ? known.required : known.optional).push(type.id)
            if (def.type === 'json') known.json = true
            if (def.type === 'number') known.number = true
            if (def.type !== 'json') known.scalar.push(type.id)
            // A `default` is a template, so what it fills in is text.
            else if (def.default !== null) known.defaulted.push(type.id)
            fields.set(def.key, known)
        }
    }
    for (const [key, known] of fields) {
        known.lacking = keys.filter(({ has }) => !has.has(key)).map(({ id }) => id)
    }

    return fields
}

/**
 * The context check's word on a namespace there is none of, with the one that was probably meant: `secrets`
 * only where the setting may refer to one.
 */
export function withNamespaceHint(
    found: Issue,
    ast: TemplateAst,
    action: Action,
    secrets: boolean
): Issue & Pick<Found, 'words'> {
    if (found.code !== 'TPL-110') return found

    const part = ast.parts.find((each) => each.kind === 'interpolation' && each.range === found.range)

    if (part?.kind !== 'interpolation') return found

    const [namespace] = part.path

    if (typeof namespace !== 'string' || namespace.length > MAX_NAME) return found
    if (Object.hasOwn(RUN_NAMES, namespace)) return found

    const meant = nearestName(namespace, [...Object.keys(RUN_NAMES), ...(secrets ? ['secrets'] : [])])
    // No name under `environment` is one to offer an action that has none.
    const refused = meant === 'environment' && part.path.length > 1 && environmentless(action)

    if (!meant || meant === namespace || refused) return found

    const hint = didYouMean(meant)

    // The compiler's sentence has no id, so it is quoted, with the full stop that closes it here.
    return {
        ...found,
        message: `${found.message}.${hint.message}`,
        words: { message: [{ english: `${found.message}.` }, ...hint.words] }
    }
}

/**
 * What is wrong with the names one template of an action reads. `words` is the source of a text that must say
 * something: a checklist's item. What the project names is read once per action, however many templates
 * there are.
 */
export function runNameCheck(config: ProjectConfig) {
    const vars = new Set(config.variables.map((variable) => variable.key))
    const environments = config.environments.map(({ id }) => id)
    const scopes = new Map<Action, Scope>()
    const searches = { left: MAX_SUGGESTIONS }
    // Each `default` is read once, however many actions allow its type.
    const filled = new Map<FieldDef, boolean>()
    const fills = (def: FieldDef) => {
        let known = filled.get(def)

        if (known === undefined) {
            known = defaultFills(def)
            filled.set(def, known)
        }

        return known
    }
    const scopeOf = (action: Action) => {
        let scope = scopes.get(action)

        if (!scope) {
            const named = new Set(action.availability.releaseTypes)
            const allowed = config.releaseTypes.filter((type) => named.size === 0 || named.has(type.id))

            scope = {
                action,
                vars,
                environments,
                suggest: suggester(searches),
                inputs: new Map(action.inputs.map((input) => [input.key, input])),
                ...(allowed.length > 0 && { fields: fieldsOf(allowed, fills) })
            }
            scopes.set(action, scope)
        }

        return scope
    }

    return (action: Action, ast: TemplateAst, words?: string): Found[] => {
        const scope = scopeOf(action)
        const found = ast.parts.flatMap((part) =>
            part.kind === 'interpolation' ? (judge(scope, part) ?? []) : []
        )

        // A name refused already is why it is blank, and is said once.
        const refused = found.some((each) => each.severity === 'error')

        if (words !== undefined && !refused && rendersNothing(scope, ast, words)) {
            found.push({
                code: 'TPL-111',
                severity: 'error',
                ...said('template.blank_item', {
                    message: 'This item renders to nothing in every run. Write what to do in it.'
                })
            })
        }

        // A name read twice is said once.
        return [...new Map(found.map((each) => [each.message, each])).values()]
    }
}
