// SPDX-License-Identifier: Apache-2.0
// The names a result's title and note read, warned of at publish (CFG-717): the card of an ended run holds
// what `RESULT_NAMES` gives, and the project's own fields and variables. A result text renders where a name is
// not given, with that name empty, so every finding is a warning.

import type { Action, ProjectConfig } from '@grantgate/config-model'
import { deploymentNames, RESULT_NAMES, type RunName } from '@grantgate/config-model'
import { allows, type Issue, type TemplateAst, type TemplatePart } from '@grantgate/expression'
import { defaultFills } from './release-type.ts'
import {
    type Field,
    fieldsOf,
    listed,
    MAX_SUGGESTIONS,
    offered,
    type Suggest,
    suggester,
    textOn,
    written
} from './template-names.ts'

type Interpolation = Extract<TemplatePart, { kind: 'interpolation' }>
type FieldDef = ProjectConfig['releaseTypes'][number]['fields'][number]
type Found = Pick<Issue, 'code' | 'severity' | 'message'>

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
const renders = (part: Interpolation) =>
    hasDefault(part) ? 'this always renders its default' : 'it renders empty'

const warn = (message: string): Found => ({ code: CODE, severity: 'warning', message })

const unknown = (part: Interpolation, meant = '') =>
    warn(
        `There is no \`${written(part.path)}\` in a result text, so ${renders(part)}. Correct the name.${meant}`
    )

const unavailable = (part: Interpolation) =>
    warn(
        `The card of an ended run does not hold \`${written(part.path)}\`, so ${renders(part)}. Remove it, or write from what the card holds instead: ${NAMESPACES}.`
    )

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

    return shown
        ? warn(
              `The card of an ended run does not record \`${written(part.path)}\` yet, so it shows ${shown} there; a \`default\` filter does not fill it. Remove it, or write from what the card holds instead: ${NAMESPACES}.`
          )
        : undefined
}

const cannotRead = (part: Interpolation, namespace: string) =>
    warn(
        namespace === 'inputs'
            ? `A result text cannot read \`${written(part.path)}\`: the card of an ended run holds no input, so ${renders(part)}. Write from what the card holds instead: ${NAMESPACES}.`
            : `A result text cannot read \`${String(part.path[0])}\`: the card of an ended run does not hold it, so ${renders(part)}. Write from what the card holds instead: ${NAMESPACES}.`
    )

/** `release.fields.<key>` and what follows it. */
function field(scope: Scope, part: Interpolation): Found | undefined {
    const [, , key, ...rest] = part.path
    const { fields, action, suggest } = scope

    if (typeof key !== 'string') return unknown(part)
    if (!fields) return undefined

    const known = fields.get(key)
    const name = `\`${written([key])}\``

    if (!known) {
        return warn(
            `No release type of the action \`${action.id}\` has the field ${name}, so ${renders(part)}. Add the field to a release type, or correct the name.${suggest('release.fields', key, () => fields.keys())}`
        )
    }
    if (rest.length > 0 && !known.json) {
        return warn(
            `Nothing stands under \`${written(part.path)}\`: the field ${name} does not hold JSON on any release type of the action, so ${renders(part)}. Write \`release.fields.${key}\` instead, or make the field JSON.`
        )
    }
    if (hasDefault(part)) return undefined
    if (known.lacking.length > 0) {
        return warn(
            `Field ${name} is not defined on release types ${listed(known.lacking)}, so the card of an ended run renders it empty for their releases. Add the field to them, or give it a \`default\` filter.`
        )
    }
    if (rest.length > 0 && known.scalar.length + known.defaulted.length > 0) {
        return warn(
            `Field ${name} ${textOn(known)}, so nothing stands under it there and the card of an ended run renders it empty. Give it a \`default\` filter, or make it JSON on every release type that has it.`
        )
    }
    if (known.optional.length > 0) {
        return warn(
            `Field ${name} is optional on release types ${listed(known.optional)}, so the card of an ended run renders it empty for a release without it. Make it required, or give it a \`default\` filter.`
        )
    }

    const unready = action.availability.releaseStatuses.filter((status) => status !== 'ready')

    return known.required.length === 0 || unready.length === 0
        ? undefined
        : warn(
              `Only a \`ready\` release is sure to have the required field ${name}, and the action \`${action.id}\` also runs on ${listed(unready)} ones, so the card of an ended run may render it empty. Give it a \`default\` filter.`
          )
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
                typeof segment === 'string' ? scope.suggest('project.vars', segment, () => scope.vars) : ''

            return warn(
                `The project has no variable \`${written([segment])}\`, so ${renders(part)}. Add it to \`variables\`, or correct the name.${meant}`
            )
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
    if (absent && !hasDefault(part)) {
        return warn(
            `The action \`${scope.action.id}\` has no environment, so the card of an ended run gives no \`${written(part.path)}\` and ${renders(part)}. Remove it, or give the action an environment.`
        )
    }

    return undefined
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
