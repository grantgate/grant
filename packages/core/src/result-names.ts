// SPDX-License-Identifier: Apache-2.0
// The names a result's title and note read, warned of at publish (CFG-717): the card of an ended run holds
// what `RESULT_NAMES` gives, and the project's own fields and variables. A result text renders where a name is
// not given, with that name empty, so every finding is a warning.

import type { Action, ProjectConfig } from '@grantgate/config-model'
import { deploymentNames, RESULT_NAMES, type RunName } from '@grantgate/config-model'
import { allows, type TemplateAst, type TemplatePart } from '@grantgate/expression'
import { said } from '@grantgate/words'
import { defaultFills } from './release-type.ts'
import {
    addField,
    correctName,
    type Field,
    fieldsOf,
    lackingOn,
    listed,
    MAX_SUGGESTIONS,
    noFieldOf,
    offered,
    optionalOn,
    requiredOnReady,
    type Suggest,
    suggester,
    textOn,
    written
} from './template-names.ts'
import { type Found, nothing, piece, type Told, told, worded } from './told.ts'

type Interpolation = Extract<TemplatePart, { kind: 'interpolation' }>
type FieldDef = ProjectConfig['releaseTypes'][number]['fields'][number]

const CODE = 'CFG-717'
const NAMESPACES = '`release`, `project`, `environment`, `action`, `actor`, `run` or `now`'

interface Scope {
    action: Action
    vars: ReadonlySet<string>
    environments: readonly string[]
    /** Absent when the action lists no type there is, which is said of the list itself (CFG-204). */
    fields?: ReadonlyMap<string, Field>
    suggest: Suggest
}

const hasDefault = (part: Interpolation) => part.filters.some((filter) => filter.name === 'default')
/** `, so it renders empty.`, after what is wrong. */
const renders = (part: Interpolation) => {
    const then = hasDefault(part) ? 'default' : 'empty'
    const what = then === 'default' ? 'this always renders its default' : 'it renders empty'

    return piece(said('result.renders', { params: { renders: then }, message: `, so ${what}.` }))
}

const warn = (why: Told): Found => ({ code: CODE, severity: 'warning', ...worded(why) })

const removeOrInstead = () =>
    piece(
        said('result.remove_or_instead', {
            message: `Remove it, or write from what the card holds instead: ${NAMESPACES}.`
        })
    )

const writeInstead = () =>
    piece(said('result.write_instead', { message: `Write from what the card holds instead: ${NAMESPACES}.` }))

const unknown = (part: Interpolation, meant: Told = nothing) => {
    const what = said('result.unknown', {
        params: { name: written(part.path) },
        message: `There is no \`${written(part.path)}\` in a result text`
    })

    return warn(told`${piece(what)}${renders(part)} ${correctName}${meant}`)
}

const unavailable = (part: Interpolation) => {
    const what = said('result.unavailable', {
        params: { name: written(part.path) },
        message: `The card of an ended run does not hold \`${written(part.path)}\``
    })

    return warn(told`${piece(what)}${renders(part)} ${removeOrInstead()}`)
}

/**
 * What the card shows for a list or map Grant does not record yet: it holds a value there whatever the text
 * says, and a `default` filter fills only what is missing, null or empty, not a list or a map.
 */
const UNRECORDED_COLLECTIONS: ReadonlyMap<string, string> = new Map([
    ['release.changedPaths', '`[]`'],
    ['release.pullRequests', '`[]`'],
    ['actor.roles', '`[]`'],
    ['actor.groups', '`[]`']
])

const collection = (part: Interpolation) => {
    const shown = UNRECORDED_COLLECTIONS.get(written(part.path))

    if (!shown) return undefined

    const what = said('result.collection', {
        params: { name: written(part.path), shown },
        message: `The card of an ended run does not record \`${written(part.path)}\` yet, so it shows ${shown} there; a \`default\` filter does not fill it.`
    })

    return warn(told`${piece(what)} ${removeOrInstead()}`)
}

const cannotRead = (part: Interpolation, namespace: string) => {
    const name = namespace === 'inputs' ? written(part.path) : String(part.path[0])
    const what =
        namespace === 'inputs'
            ? said('result.no_input', {
                  params: { name },
                  message: `A result text cannot read \`${name}\`: the card of an ended run holds no input`
              })
            : said('result.no_namespace', {
                  params: { name },
                  message: `A result text cannot read \`${name}\`: the card of an ended run does not hold it`
              })

    return warn(told`${piece(what)}${renders(part)} ${writeInstead()}`)
}

/** `release.fields.<key>` and what follows it. */
function field(scope: Scope, part: Interpolation): Found | undefined {
    const [, , key, ...rest] = part.path
    const { fields, action, suggest } = scope

    if (typeof key !== 'string') return unknown(part)
    if (!fields) return undefined

    const known = fields.get(key)

    if (!known) {
        const meant = suggest('release.fields', key, () => fields.keys())

        return warn(told`${noFieldOf(action.id, key)}${renders(part)} ${addField}${meant}`)
    }
    if (rest.length > 0 && !known.json) {
        const under = { name: written(part.path), field: written([key]) }
        const instead = `release.fields.${key}`
        const what = said('result.not_json', {
            params: under,
            message: `Nothing stands under \`${under.name}\`: the field \`${under.field}\` does not hold JSON on any release type of the action`
        })
        const then = said('result.write_field', {
            params: { instead },
            message: `Write \`${instead}\` instead, or make the field JSON.`
        })

        return warn(told`${piece(what)}${renders(part)} ${piece(then)}`)
    }
    if (hasDefault(part)) return undefined
    if (known.lacking.length > 0) {
        const then = said('result.lacking_empty', {
            message:
                ', so the card of an ended run renders it empty for their releases. Add the field to them, or give it a `default` filter.'
        })

        return warn(told`${lackingOn(key, known.lacking)}${piece(then)}`)
    }
    if (rest.length > 0 && known.scalar.length + known.defaulted.length > 0) {
        const then = said('result.under_empty', {
            message:
                ', so nothing stands under it there and the card of an ended run renders it empty. Give it a `default` filter, or make it JSON on every release type that has it.'
        })

        return warn(told`${textOn(key, known)}${piece(then)}`)
    }
    if (known.optional.length > 0) {
        const then = said('result.optional_empty', {
            message:
                ', so the card of an ended run renders it empty for a release without it. Make it required, or give it a `default` filter.'
        })

        return warn(told`${optionalOn(key, known.optional)}${piece(then)}`)
    }

    const unready = action.availability.releaseStatuses.filter((status) => status !== 'ready')

    if (known.required.length === 0 || unready.length === 0) return undefined

    const then = said('result.unready', {
        params: { action: action.id, statuses: unready },
        message: `, and the action \`${action.id}\` also runs on ${listed(unready)} ones, so the card of an ended run may render it empty. Give it a \`default\` filter.`
    })

    return warn(told`${requiredOnReady(key)}${piece(then)}`)
}

function judge(scope: Scope, part: Interpolation): Found | undefined {
    const [namespace, ...rest] = part.path

    if (typeof namespace !== 'string') return unknown(part)
    // What the context does not allow is refused already (TPL-110, TPL-120).
    if (!Object.hasOwn(RESULT_NAMES, namespace)) {
        return allows('result', namespace) ? cannotRead(part, namespace) : undefined
    }

    let name: RunName = RESULT_NAMES[namespace as keyof typeof RESULT_NAMES]
    const absent = namespace === 'environment' && scope.action.availability.environments.length === 0

    for (const [at, segment] of rest.entries()) {
        if (name === 'open') break
        if (name === 'deployments') name = deploymentNames(scope.environments)
        if (name === 'fields') return field(scope, part)
        if (name === 'vars') {
            if (typeof segment === 'string' && scope.vars.has(segment)) {
                return at === rest.length - 1 ? undefined : unknown(part)
            }
            if (at !== rest.length - 1) return unknown(part)
            const meant =
                typeof segment === 'string'
                    ? scope.suggest('project.vars', segment, () => scope.vars)
                    : nothing
            const what = said('result.no_variable', {
                params: { name: written([segment]) },
                message: `The project has no variable \`${written([segment])}\``
            })
            const add = said('result.add_variable', {
                message: 'Add it to `variables`, or correct the name.'
            })

            return warn(told`${piece(what)}${renders(part)} ${piece(add)}${meant}`)
        }
        if (typeof name === 'object' && 'list' in name && typeof segment === 'number') {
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
            const collectionHere = at === rest.length - 1 ? collection(part) : undefined

            return collectionHere ?? (hasDefault(part) ? undefined : unavailable(part))
        }
    }

    if (typeof name === 'object' && 'list' in name && name.list === 'unrecorded') {
        return collection(part) ?? unavailable(part)
    }
    if (!absent || hasDefault(part)) return undefined

    const what = said('result.no_environment', {
        params: { action: scope.action.id, name: written(part.path) },
        message: `The action \`${scope.action.id}\` has no environment, so the card of an ended run gives no \`${written(part.path)}\` and it renders empty. Remove it, or give the action an environment.`
    })

    return warn(piece(what))
}

/**
 * What is wrong with the names a result title or note reads: a name the card of an ended run does not hold,
 * or one it holds only for some releases. What the project names is read once per action, however many texts
 * there are.
 */
export function resultNameCheck(config: ProjectConfig) {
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
                ...(allowed.length > 0 && { fields: fieldsOf(allowed, fills) })
            }
            scopes.set(action, scope)
        }

        return scope
    }

    return (action: Action, ast: TemplateAst): Found[] => {
        const scope = scopeOf(action)
        const found = ast.parts.flatMap((part) =>
            part.kind === 'interpolation' ? (judge(scope, part) ?? []) : []
        )

        // A name read twice is said once.
        return [...new Map(found.map((each) => [each.message, each])).values()]
    }
}
