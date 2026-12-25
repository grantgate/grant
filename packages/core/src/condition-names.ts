// SPDX-License-Identifier: Apache-2.0
// The names a CEL condition reads, judged at publish by the catalog templates are judged by (run-names.ts)
// and by CEL's own meaning (`judgeNames`): an error when no evaluation can succeed, a warning when some can
// fail or a guard is never true. Each kind of condition is given its own names:
//
// | condition                | given by                                | release facts Grant does not record |
// | ------------------------ | --------------------------------------- | ----------------------------------- |
// | rules[].when             | runRuleContext, action-rules.ts         | every look at one fails             |
// | availability.visibleWhen | the same, with `action`                 | every look at one fails             |
// | inputs[].visibleWhen     | run-start.ts, run-inputs.ts             | left out                            |
// | routing[].when           | releaseEventNamespace, release-cards.ts | null or empty                       |
//
// `inputs[].default.expr` is not judged: nothing evaluates it.

import type { Action, ProjectConfig, ReleaseStatus, Rule } from '@grantgate/config-model'
import { type Issue, judgeNames, type NameRead, type PresenceOf } from '@grantgate/expression'
import { defaultFills } from './release-type.ts'
import { RUN_INPUT_NAMES, RUN_NAMES, type RunName } from './run-names.ts'
import {
    type Field,
    fieldsOf,
    listed,
    MAX_SUGGESTIONS,
    offered,
    type Suggest,
    suggester,
    written
} from './template-names.ts'

export type ConditionPlace =
    | { context: 'rule.when'; rule: Rule }
    | { context: 'action.visibleWhen' | 'input.visibleWhen'; action: Action }
    | { context: 'routing.when' }

type Segment = string | number

/** What one condition is judged by. */
interface Scope {
    place: ConditionPlace
    vars: ReadonlySet<string>
    shapes: Readonly<Record<string, RunName>>
    /** Of the release types a release here may be of; absent when there is none to judge by. */
    fields?: ReadonlyMap<string, Field>
    /** The statuses it may have besides `ready`, in which a required field may be missing. */
    unready: readonly ReleaseStatus[]
    /** Of what is under `environment`: a run of an action without one has none. */
    environment: 'always' | 'sometimes' | 'never'
    inputs: ReadonlyMap<string, Action['inputs'][number]>
    suggest: Suggest
}

/** How a release fact Grant does not record is found: `empty` as a release event holds it, `sometimes` as
 * it will be once recorded. */
type Unrecorded = 'refused' | 'never' | 'empty' | 'sometimes'

/** Why a name may not be there, and what to do about it. */
interface Absent {
    presence: 'sometimes' | 'never' | 'refused'
    code: 'CFG-209' | 'CFG-210' | 'EXP-112'
    cause: string
    fix: string
    /** A name that is right, of a fact Grant does not record yet. */
    unrecorded?: boolean
}

const EVENT_KEYS = ['type', 'status', 'release', 'environment', 'action', 'run', 'actor']
/** What a release event has none of (07 §4.8), so that nothing under them is judged. */
const EVENT_PARTS = new Set<Segment>(['environment', 'action', 'run', 'actor'])
/** The statuses whose release events are routed (releaseCardEvent), besides `ready`. */
const ROUTED_UNREADY: readonly ReleaseStatus[] = ['failed']

/** What a release event holds of each fact Grant does not record: null or empty (07 D-07.16). */
const factShapes = (environments: ProjectConfig['environments']): Record<string, RunName> => ({
    buildUrl: 'value',
    'commit.message': 'value',
    changes: { list: 'open' },
    changesTruncated: 'value',
    changedPaths: { list: 'value' },
    authors: { list: 'open' },
    pullRequests: { list: 'open' },
    deployments: {
        keys: Object.fromEntries(
            environments.map(({ id }) => [
                id,
                { keys: { status: 'value', runNumber: 'value', finishedAt: 'value' } }
            ])
        )
    },
    succeededEnvironments: { list: 'value' }
})

const unknown = (name: readonly Segment[], meant = '', code: Absent['code'] = 'EXP-112'): Absent => ({
    presence: 'never',
    code,
    cause: `There is no \`${written(name)}\``,
    fix: `Correct the name.${meant}`
})

const guard = (name: readonly Segment[]) => `Guard it with \`has(${written(name)})\`.`

/** `release.fields.<key>` and what follows it: `name` is the whole way to it, `below` the steps under it. */
function fieldName(scope: Scope, name: readonly Segment[], below: number): Absent | undefined {
    const { fields, unready, place, suggest } = scope

    if (!fields) return undefined

    const key = name[name.length - 1 - below] as Segment
    const known = typeof key === 'string' ? fields.get(key) : undefined
    const field = `\`${written([key])}\``
    const sometimes = (cause: string): Absent => ({
        presence: 'sometimes',
        code: 'CFG-210',
        cause,
        fix: guard(name)
    })

    if (below > 0) {
        if (!known?.json) return unknown(name, '', 'CFG-210')

        // What JSON holds is the project's own; only that it is JSON at all is looked at.
        return below === 1 && known.scalar.length > 0
            ? sometimes(
                  `Field ${field} does not always hold JSON on release types ${listed(known.scalar)}, so nothing may stand under it`
              )
            : undefined
    }
    if (!known) {
        const whose =
            place.context === 'routing.when'
                ? 'No release type'
                : place.context === 'rule.when'
                  ? 'No release type of the actions of this rule'
                  : `No release type of the action \`${place.action.id}\``

        return {
            presence: 'never',
            code: 'CFG-210',
            cause: `${whose} has the field ${field}`,
            fix: `Add the field to a release type, or correct the name.${suggest(written(name.slice(0, -1)), key, () => fields.keys())}`
        }
    }
    if (known.lacking.length > 0) {
        return sometimes(`Field ${field} is not defined on release types ${listed(known.lacking)}`)
    }
    if (known.optional.length > 0) {
        return sometimes(`Field ${field} is optional on release types ${listed(known.optional)}`)
    }

    return known.required.length > 0 && unready.length > 0
        ? sometimes(
              `Only a \`ready\` release is sure to have the required field ${field}, and ${listed(unready)} ones are seen here too`
          )
        : undefined
}

/** A name under `environment`, where a run may have none. */
function environmentName({ place, environment }: Scope, name: readonly Segment[]): Absent | undefined {
    if (environment === 'always') return undefined
    if (environment === 'sometimes') {
        return {
            presence: 'sometimes',
            code: 'EXP-112',
            cause: 'Some actions of this rule have no environment',
            fix: guard(name)
        }
    }

    const cause =
        'action' in place
            ? `The action \`${place.action.id}\` has no environment`
            : 'No action of this rule has an environment'

    return { presence: 'never', code: 'EXP-112', cause, fix: 'Remove it.' }
}

/** A fact of the release that Grant does not record yet, as a condition of `scope` finds it. */
const unrecordedFact = (scope: Scope, presence: Absent['presence'], fact: string): Absent => ({
    presence,
    code: 'EXP-112',
    cause: `Grant does not record \`release.${fact}\` yet`,
    fix:
        scope.place.context === 'rule.when'
            ? 'Publish it only if that is what the rule is to do until then.'
            : 'Remove it.',
    unrecorded: true
})

/** What keeps `path[length - 1]` from being there, given that all before it is; undefined when nothing. */
function lookup(
    scope: Scope,
    unrecorded: Unrecorded,
    path: readonly Segment[],
    length: number,
    member: boolean
): Absent | undefined {
    const name = path.slice(0, length)
    const last = name.at(-1) as Segment
    const meant = (names: () => Iterable<string>) => scope.suggest(written(name.slice(0, -1)), last, names)
    // `event.release` holds what `release` does.
    const root = name[0] === 'event' ? 1 : 0

    if (root === 1) {
        if (length === 2) {
            return EVENT_KEYS.includes(last as string)
                ? undefined
                : unknown(
                      name,
                      meant(() => EVENT_KEYS)
                  )
        }
        if (name[1] !== 'release') return EVENT_PARTS.has(name[1] as Segment) ? undefined : unknown(name)
    }

    const [namespace, ...rest] = name.slice(root) as [keyof typeof RUN_NAMES, ...Segment[]]

    if (namespace === 'release' && rest[0] === 'fields' && rest.length > 1) {
        return fieldName(scope, name, rest.length - 2)
    }

    const input = namespace === 'inputs' ? scope.inputs.get(rest[0] as string) : undefined

    if (namespace === 'inputs' && !input) {
        const action = 'action' in scope.place ? scope.place.action.id : ''

        return {
            presence: 'never',
            code: 'CFG-209',
            cause: `Input \`${written([last])}\` is not defined on action \`${action}\``,
            fix: `Add the input, or correct the name.${meant(() => scope.inputs.keys())}`
        }
    }

    // A secret input holds nothing a name could be under.
    let node: RunName = input ? (RUN_INPUT_NAMES[input.type] ?? 'value') : RUN_NAMES[namespace]

    for (let at = input ? 1 : 0; at < rest.length; at++) {
        const segment = rest[at] as Segment
        const final = at === rest.length - 1

        if (node === 'open') return undefined
        if (node === 'vars') {
            if (typeof segment !== 'string' || !scope.vars.has(segment)) {
                return unknown(
                    name,
                    meant(() => scope.vars)
                )
            }
            node = 'value'
            continue
        }
        if (
            typeof node === 'object' &&
            'list' in node &&
            (typeof segment === 'number' || (final && member))
        ) {
            if (node.list === 'unrecorded') {
                return {
                    presence: 'never',
                    code: 'EXP-112',
                    cause: 'Grant keeps no identity provider groups yet',
                    fix: 'Remove it, or use `actor.roles`.',
                    unrecorded: true
                }
            }
            // A member of a list is a value, not a name.
            if (member) return undefined
            node = node.list
            continue
        }

        const keys = typeof node === 'object' && 'keys' in node ? node.keys : undefined

        if (!keys || typeof segment !== 'string' || !Object.hasOwn(keys, segment)) {
            // No name under `environment` is one to offer where there is none.
            const offer = keys && !(namespace === 'environment' && scope.environment === 'never')

            return unknown(name, offer ? meant(() => offered(keys)) : '')
        }
        node = keys[segment] as RunName

        if (node === 'unrecorded') {
            const fact = rest.slice(0, at + 1).join('.')

            if (unrecorded !== 'empty' && (unrecorded !== 'sometimes' || final)) {
                return unrecordedFact(scope, unrecorded, fact)
            }
            node = scope.shapes[fact] as RunName
        }
    }

    if (rest.length === 1 && namespace === 'environment') return environmentName(scope, name)

    // An input left empty is null, with nothing under it.
    const emptied = input && (!input.required || input.visibleWhen !== null)

    return emptied && rest.length === 2 && typeof last === 'string' && !member
        ? {
              presence: 'sometimes',
              code: 'CFG-209',
              cause: `Input \`${written([input.key])}\` may be left empty`,
              fix: guard(name)
          }
        : undefined
}

/** What a rule that cannot be evaluated does to the actions it names (`evaluateActionRules`). */
function effects({ then }: Rule) {
    const each = (ids: readonly string[], one: string, more: string) =>
        ids.length > 0 ? [`${listed(ids)} ${ids.length > 1 ? more : one}`] : []

    return [
        ...each([...new Set([...then.disable, ...then.hide])], 'is disabled', 'are disabled'),
        ...each(then.warn, 'is warned about', 'are warned about'),
        ...each(then.requireApproval, 'needs approval', 'need approval'),
        ...each(then.recommend ? [then.recommend] : [], 'is not recommended', '')
    ].join(', ')
}

/** What follows `so this condition always fails` and `so this condition can fail`. */
function consequences(place: ConditionPlace): [certain: string, possible: string] {
    switch (place.context) {
        case 'rule.when':
            return [
                ` and the rule fails closed for every release it applies to: ${effects(place.rule)}`,
                `, and then the rule fails closed: ${effects(place.rule)}`
            ]
        case 'action.visibleWhen':
            return [' and the action can never be shown', ', and then the action is hidden']
        case 'input.visibleWhen':
            return [' and the input is always shown', ', and then the input is shown']
        case 'routing.when':
            return [' and the route never sends anything', ', and then the route sends nowhere']
    }
}

/** Where a condition may be evaluated: the release types, statuses and environments of each action there. */
function whereOf(config: ProjectConfig, place: ConditionPlace) {
    if (place.context === 'routing.when') {
        return [{ types: config.releaseTypes.map(({ id }) => id), unready: ROUTED_UNREADY, environments: [] }]
    }

    const unready = (action: Action) => action.availability.releaseStatuses.filter((each) => each !== 'ready')

    if (place.context !== 'rule.when') {
        const { releaseTypes, environments } = place.action.availability

        return [{ types: releaseTypes, unready: unready(place.action), environments }]
    }

    const { then, appliesTo } = place.rule
    const named = new Set([
        ...then.disable,
        ...then.hide,
        ...then.warn,
        ...then.requireApproval,
        ...(then.recommend ? [then.recommend] : [])
    ])
    const within = (own: string[], limit: string[]) =>
        limit.length > 0 ? own.filter((each) => limit.includes(each)) : own

    // A rule is evaluated for other actions too, to no effect: those it names are those that matter.
    return config.actions.flatMap((action) => {
        if (!named.has(action.id)) return []

        const types = within(action.availability.releaseTypes, appliesTo.releaseTypes)
        const environments = within(action.availability.environments, appliesTo.environments)
        const nowhere = types.length === 0 || (appliesTo.environments.length > 0 && environments.length === 0)

        return nowhere ? [] : [{ types, unready: unready(action), environments }]
    })
}

/** What is wrong with the names a condition that compiles reads. */
export function conditionNameCheck(config: ProjectConfig) {
    const vars = new Set(config.variables.map((variable) => variable.key))
    const shapes = factShapes(config.environments)
    const searches = { left: MAX_SUGGESTIONS }
    const fields = new Map<string, ReadonlyMap<string, Field>>()
    const fieldsFor = (ids: ReadonlySet<string>) => {
        const types = config.releaseTypes.filter((type) => ids.has(type.id))
        const key = types.map((type) => type.id).join()
        let known = fields.get(key)

        if (!known && types.length > 0) {
            known = fieldsOf(types, defaultFills)
            fields.set(key, known)
        }

        return known
    }

    const scopeOf = (place: ConditionPlace): Scope | undefined => {
        const where = whereOf(config, place)

        // A rule that applies to no action it names, which is said of its actions (CFG-712).
        if (where.length === 0) return undefined

        const without = where.filter(({ environments }) => environments.length === 0).length
        const known = fieldsFor(new Set(where.flatMap(({ types }) => types)))

        return {
            place,
            vars,
            shapes,
            ...(known && { fields: known }),
            unready: [...new Set(where.flatMap(({ unready }) => unready))],
            environment: without === 0 ? 'always' : without === where.length ? 'never' : 'sometimes',
            inputs: new Map('action' in place ? place.action.inputs.map((input) => [input.key, input]) : []),
            suggest: suggester(searches)
        }
    }

    return (place: ConditionPlace, source: string): Issue[] => {
        const scope = scopeOf(place)

        if (!scope) return []

        const [certain, possible] = consequences(place)
        const judged = (unrecorded: Unrecorded) => {
            const absences = new Map<string, Absent>()
            const presenceOf: PresenceOf = (path, length, member = false) => {
                const absent = lookup(scope, unrecorded, path, length, member)

                if (absent) absences.set(JSON.stringify(path.slice(0, length)), absent)

                return absent?.presence ?? 'always'
            }
            const { fails, reads } = judgeNames(source, place.context, presenceOf)
            const found = reads.map((read) => {
                const name = JSON.stringify(read.path.slice(0, read.length))

                return { read, name, absent: absences.get(name) as Absent }
            })

            return { fails, found }
        }
        const say = (
            { read, absent }: { read: NameRead; absent: Absent },
            fails: boolean,
            error: boolean
        ) => {
            const always = fails && read.presence === 'never'
            const so = read.asked
                ? 'so asking for it with `has()` or `in` is never true'
                : `so this condition ${always ? `always fails${certain}` : `can fail${possible}`}`

            return {
                code: absent.code,
                severity: error && always && !read.asked ? 'error' : 'warning',
                message: `${absent.cause}, ${so}. ${absent.fix}`
            } as const
        }

        const now = judged(
            place.context === 'routing.when'
                ? 'empty'
                : place.context === 'input.visibleWhen'
                  ? 'never'
                  : 'refused'
        )
        // A rule that reads a fact Grant does not record yet still does what a failed rule does, and its
        // name is right: it is warned of. A misspelt name stops it where it fails even once all is recorded.
        const later = place.context === 'rule.when' ? judged('sometimes') : undefined
        const stops = !later || later.fails
        const seen = new Set(now.found.map(({ name }) => name))
        const found = [
            ...now.found.map((each) => say(each, now.fails, stops && !(later && each.absent.unrecorded))),
            // A name misspelt under such a fact, which only shows once the fact is looked into.
            ...(later?.found ?? [])
                .filter(({ name, read }) => read.presence === 'never' && !seen.has(name))
                .map((each) => say(each, now.fails && stops, true))
        ]

        // A name read twice is said once.
        return [...new Map(found.map((each) => [each.message, each])).values()]
    }
}
