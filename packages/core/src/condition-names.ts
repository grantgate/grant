// SPDX-License-Identifier: Apache-2.0
// The names a CEL condition reads, judged at publish by the catalog templates are judged by (RUN_NAMES, config-model)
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
//
// Nor are these, which are therefore never warned of: a position in a list (`changes[0]`), save in a list a
// release event always has empty, and a namespace reached other than by its written name
// (`dyn(environment)`, `size(environment)`, a computed key, a comprehension over it).

import type { Action, ProjectConfig, ReleaseStatus, Rule } from '@grantgate/config-model'
import { deploymentNames, RUN_INPUT_NAMES, RUN_NAMES, type RunName } from '@grantgate/config-model'
import {
    CONTEXTS,
    compileCel,
    type Issue,
    judgeNames,
    mentionedNames,
    type NameRead,
    nullRulesOutTrue,
    type PresenceOf,
    type TemplateAst
} from '@grantgate/expression'
import { EVENT_PARTS, RELEASE_EVENT_NULLS } from './release-card.ts'
import { defaultFills } from './release-type.ts'
import {
    type Field,
    fieldsOf,
    listed,
    MAX_NAME,
    MAX_SUGGESTIONS,
    offered,
    type Suggest,
    suggester,
    textOn,
    written
} from './template-names.ts'

export type ConditionPlace =
    | { context: 'rule.when'; rule: Rule }
    | { context: 'action.visibleWhen' | 'input.visibleWhen'; action: Action }
    | { context: 'routing.when'; route: ProjectConfig['routing'][number] }

type Segment = string | number

/** What one condition is judged by. */
interface Scope {
    place: ConditionPlace
    vars: ReadonlySet<string>
    shapes: Readonly<Record<string, RunName>>
    /** What stands under `release.deployments`, by the project's environments. */
    deployments: RunName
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
    /** A position in a list, which a guard the walk cannot read may keep the condition from. */
    position?: true
    /** A name that is right, under an `environment` there never is. */
    environmentless?: true
}

const EVENT_KEYS = ['type', 'status', 'release', ...EVENT_PARTS]
/** What a release event has none of (07 §4.8), so that nothing under them is judged. */
const isPart = (name: Segment) => typeof name === 'string' && EVENT_PARTS.includes(name)
/** The values of the catalog that are no text: numbers, bools and times. */
const NOT_TEXT =
    /^(release\.(revision|createdAt|changesTruncated|authors\.\d+\.commits|changes\.\d+\.pr|version\.(major|minor|patch)|deployments\..+\.(runNumber|finishedAt))|environment\.(order|protected|frozen|locked|withinBusinessHours))$/
/** The texts that are never null; any other is ruled out as null before it is looked in. */
const ALWAYS_TEXT =
    /^(release\.(id|tag|type|typeName|status|source|version\.(raw|scheme)|authors\.\d+\.name|succeededEnvironments\.\d+|changes\.\d+\.(sha|shortSha|message|issues\.\d+)|fields\..+)|project\.(id|slug|name|vars\..+)|environment\.(id|name)|action\..+|actor\.(id|name|source|roles\.\d+)|event\.(type|status))$/
/** The input types whose values are text. */
const TEXT_INPUTS = new Set(['text', 'textarea', 'select'])
const IDENTIFIER = /^[A-Za-z_]\w*$/
/** Words that are no identifier, though they are written as one. */
const RESERVED = new Set(['true', 'false', 'null', 'in'])
/** The statuses whose release events are routed (releaseCardEvent), besides `ready`. */
const ROUTED_UNREADY: readonly ReleaseStatus[] = ['failed']

/** What a release event holds of each fact Grant does not record: null or empty (07 D-07.16). */
export const factShapes: Readonly<Record<string, RunName>> = {
    'commit.message': 'value',
    changedPaths: { list: 'value' },
    pullRequests: { list: 'open' }
}

const unknown = (name: readonly Segment[], meant = '', code: Absent['code'] = 'EXP-112'): Absent => ({
    presence: 'never',
    code,
    cause: `There is no \`${written(name)}\``,
    fix: `Correct the name.${meant}`
})

/** A name as CEL reads it back: a position, and a key that is no identifier, in brackets. */
export const code = (path: readonly Segment[]) =>
    path
        .map((part, at) => {
            if (typeof part === 'number') return `[${part}]`
            if (at === 0) return part

            return IDENTIFIER.test(part) && !RESERVED.has(part) ? `.${part}` : `[${JSON.stringify(part)}]`
        })
        .join('')

/** Whether a name is short enough to say again. */
const short = (part: Segment) => typeof part === 'number' || part.length <= MAX_NAME

const compiles = ({ place }: Scope, source: string) => compileCel(source, place.context).program !== undefined

/**
 * How to guard a name that may not be there: with `has()`, or where CEL takes none of it, with `in` on a map
 * that is always one. Where neither can ask, `otherwise` says what to do instead.
 */
function guard(scope: Scope, name: readonly Segment[], otherwise = ''): string {
    if (!name.every(short)) return 'Guard it with `has()`.'

    const holder = name.slice(0, -1)
    const key = name.at(-1) as Segment

    if (compiles(scope, `has(${code(name)})`)) return `Guard it with \`has(${code(name)})\`.`
    if (typeof key === 'string' && !noMap(scope, 'refused', name, holder.length, false)) {
        return `Guard it with \`${JSON.stringify(key)} in ${code(holder)}\`.`
    }

    return otherwise
}

/** What to change where nothing in a condition can ask for a name under a field that may hold text. */
const makeJson = ({ defaulted }: Field) =>
    `Make the field JSON${defaulted.length > 0 ? ', with no `default`,' : ''} on every release type that has it.`

/** `release.fields.<key>` and what follows it: `name` is the whole way to it, `below` the steps under it. */
function fieldName(scope: Scope, name: readonly Segment[], below: number): Absent | undefined {
    const { fields, unready, place, suggest } = scope

    if (!fields) return undefined

    const key = name[name.length - 1 - below] as Segment
    const known = typeof key === 'string' ? fields.get(key) : undefined
    const field = `\`${written([key])}\``
    const sometimes = (cause: string, otherwise?: string): Absent => ({
        presence: 'sometimes',
        code: 'CFG-210',
        cause,
        fix: guard(scope, name, otherwise)
    })

    if (below > 0) {
        if (!known?.json) return unknown(name, '', 'CFG-210')

        // What JSON holds is the project's own; only that it is JSON at all is looked at.
        return below === 1 && known.scalar.length + known.defaulted.length > 0
            ? sometimes(`Field ${field} ${textOn(key as string, known).message}`, makeJson(known))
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
            fix: `Add the field to a release type, or correct the name.${suggest(written(name.slice(0, -1)), key, () => fields.keys()).message}`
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

/** Why there may be no environment where the condition is read; undefined when there always is one. */
function noEnvironment({ place, environment }: Scope): Omit<Absent, 'fix'> | undefined {
    if (environment === 'always') return undefined
    if (environment === 'sometimes') {
        return {
            presence: 'sometimes',
            code: 'EXP-112',
            cause: 'Some actions of this rule have no environment'
        }
    }

    const cause =
        'action' in place
            ? `The action \`${place.action.id}\` has no environment`
            : 'No action of this rule has an environment'

    return { presence: 'never', code: 'EXP-112', cause, environmentless: true }
}

/** A name under `environment`, where a run may have none. */
function environmentName(scope: Scope, name: readonly Segment[]): Absent | undefined {
    const absent = noEnvironment(scope)

    return absent && { ...absent, fix: absent.presence === 'never' ? 'Remove it.' : guard(scope, name) }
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

/**
 * Why `in` may find no map and no list at `path.slice(0, length)`, which is there to be read. `path[length]`
 * is the key looked for, where it is written out.
 */
function noMap(
    scope: Scope,
    unrecorded: Unrecorded,
    path: readonly Segment[],
    length: number,
    notNull: boolean
): Absent | undefined {
    const name = path.slice(0, length)
    const key = path[length]
    // `event.release` holds what `release` does.
    const root = name[0] === 'event' ? 1 : 0
    const [namespace, ...rest] = name.slice(root) as [string | undefined, ...Segment[]]
    const input = namespace === 'inputs' ? scope.inputs.get(rest[0] as string) : undefined

    /** What holds null where there is none of it, which `has()` answers false under. */
    const nothing = (absent: Omit<Absent, 'fix'>): Absent | undefined => {
        if (notNull) return undefined

        const asked = typeof key === 'string' && short(key) ? `has(${code([...name, key])})` : undefined
        const fix =
            asked && compiles(scope, asked)
                ? `Use \`${asked}\`, which answers false there.`
                : `Check \`${code(name)} != null\` first.`

        return { ...absent, fix }
    }
    /** One value, which `in` never looks in; `empty` is the null a release event holds of a fact. */
    const single = (text: boolean, empty = false): Absent => {
        const said = typeof key === 'string' && short(key) && name.every(short)
        const full = (root === 1 && name.length === 2 ? name : [namespace, ...rest]).join('.')
        const nullable = input ? mayBeEmpty(input) : !ALWAYS_TEXT.test(full)
        const there = nullable ? `${code(name)} != null` : ''
        const contains = said
            ? `\`${there && `${there} && `}${code(name)}.contains(${JSON.stringify(key)})\``
            : `\`.contains()\` on \`${written(name)}\`${there && `, after \`${there}\``}`

        return {
            presence: 'never',
            code:
                namespace === 'inputs'
                    ? 'CFG-209'
                    : namespace === 'release' && rest[0] === 'fields'
                      ? 'CFG-210'
                      : 'EXP-112',
            cause: `\`in\` looks in a map or a list, and \`${written(name)}\` is neither`,
            fix: empty
                ? 'Remove it.'
                : text
                  ? `For text within it, use ${contains}.`
                  : 'Compare it with `==` instead.'
        }
    }

    if (root === 1 && name.length > 1 && name[1] !== 'release') {
        const part = name[1] as Segment

        if (!isPart(part)) return single(true)

        // Nothing under them is judged; only that there is one.
        return name.length === 2
            ? nothing({
                  presence: 'sometimes',
                  code: 'EXP-112',
                  cause: `A release event has no \`${written(name)}\`, and \`in\` fails on nothing`
              })
            : undefined
    }
    if (namespace === 'environment' && rest.length === 0) {
        const absent = noEnvironment(scope)

        return absent && nothing(absent)
    }
    if (namespace === 'release' && rest[0] === 'fields' && rest.length > 1) {
        const field = rest[1] as string
        const known = scope.fields?.get(field)

        // What JSON holds is the project's own.
        if (!known || rest.length > 2) return undefined
        if (!known.json) return single(!known.number)
        if (known.scalar.length + known.defaulted.length === 0) return undefined

        const asked = typeof key === 'string' && short(key) ? `has(${code([...name, key])})` : undefined

        return {
            presence: 'sometimes',
            code: 'CFG-210',
            cause: `Field \`${written([field])}\` ${textOn(field, known).message}, and \`in\` fails on text`,
            fix:
                asked && compiles(scope, asked)
                    ? `Where it holds a map, use \`${asked}\`, which answers false on text.`
                    : makeJson(known)
        }
    }

    // A secret input holds nothing a name could be under.
    let node: RunName | undefined = input
        ? (RUN_INPUT_NAMES[input.type] ?? 'value')
        : namespace
          ? RUN_NAMES[namespace as keyof typeof RUN_NAMES]
          : undefined
    let empty = false

    for (let at = input ? 1 : 0; node !== undefined && at < rest.length; at++) {
        const segment = rest[at] as Segment

        if (node === 'deployments') node = scope.deployments
        if (node === 'vars') node = 'value'
        else if (typeof node === 'object' && 'list' in node && typeof segment === 'number') node = node.list
        else if (typeof node === 'object' && 'keys' in node) node = node.keys[segment]
        else return undefined

        // Where its reading does not fail, a fact Grant does not record has the shape it will have.
        if (node === 'unrecorded') {
            node = scope.shapes[rest.slice(0, at + 1).join('.')]
            empty = unrecorded === 'empty'
        }
    }

    if (node === 'value') {
        const text = input ? TEXT_INPUTS.has(input.type) : !NOT_TEXT.test([namespace, ...rest].join('.'))

        return single(text, empty)
    }
    // A list left empty is a value that is null, which is not judged.
    return input && typeof node === 'object' && 'keys' in node && rest.length === 1 && mayBeEmpty(input)
        ? nothing({
              presence: 'sometimes',
              code: 'CFG-209',
              cause: `Input \`${written([input.key])}\` may be left empty, and \`in\` fails on nothing`
          })
        : undefined
}

export const mayBeEmpty = (input: Action['inputs'][number]) => !input.required || input.visibleWhen !== null

/** What keeps `path[length - 1]` from being there, given that all before it is; undefined when nothing. */
function lookup(
    scope: Scope,
    unrecorded: Unrecorded,
    path: readonly Segment[],
    length: number,
    in_?: 'map' | 'name',
    notNull = false
): Absent | undefined {
    if (in_ === 'map') return noMap(scope, unrecorded, path, length, notNull)

    const member = in_ === 'name'
    const name = path.slice(0, length)
    const last = name.at(-1) as Segment
    const meant = (names: () => Iterable<string>) =>
        scope.suggest(written(name.slice(0, -1)), last, names).message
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
        if (name[1] !== 'release') return isPart(name[1] as Segment) ? undefined : unknown(name)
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
    /** Whether what is looked into stands for a fact Grant does not record, so that a list of it is empty. */
    let empty = false

    for (let at = input ? 1 : 0; at < rest.length; at++) {
        const segment = rest[at] as Segment
        const final = at === rest.length - 1

        // 07 §4.8: an event carries no change list, whatever its release has.
        const uncarried = root === 1 && namespace === 'release' && at === 1 && rest[0] === 'changes'

        if (
            (empty || uncarried) &&
            typeof node === 'object' &&
            'list' in node &&
            typeof segment === 'number'
        ) {
            const list = written(name.slice(0, root + 1 + at))

            return {
                presence: 'never',
                code: 'EXP-112',
                cause: uncarried
                    ? `${UNCARRIED}, so \`${list}\` is always empty`
                    : `A release event always has an empty \`${list}\`, as Grant does not record it yet`,
                fix: 'Remove it.',
                position: true
            }
        }
        if (node === 'open') return undefined
        if (node === 'deployments') node = scope.deployments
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
            empty = unrecorded === 'empty'
        }
    }

    if (rest.length === 1 && namespace === 'environment') {
        return notNull ? undefined : environmentName(scope, name)
    }

    // An input left empty is null, with nothing under it.
    return input && mayBeEmpty(input) && rest.length === 2 && typeof last === 'string' && !member && !notNull
        ? {
              presence: 'sometimes',
              code: 'CFG-209',
              cause: `Input \`${written([input.key])}\` may be left empty`,
              fix: guard(scope, name)
          }
        : undefined
}

/** What a rule that cannot be evaluated does to the actions it applies to (`evaluateActionRules`). */
function effects({ then }: Rule, applied: ReadonlySet<string | undefined>) {
    const each = (ids: readonly string[], one: string, more: string) => {
        const named = ids.filter((id) => applied.has(id))

        return named.length > 0 ? [`${listed(named)} ${named.length > 1 ? more : one}`] : []
    }

    return [
        ...each([...new Set([...then.disable, ...then.hide])], 'is disabled', 'are disabled'),
        ...each(then.warn, 'is warned about', 'are warned about'),
        ...each(then.requireApproval, 'needs approval', 'need approval'),
        ...each(then.recommend ? [then.recommend] : [], 'is not recommended', '')
    ].join(', ')
}

/** What follows `so this condition always fails` and `so this condition may fail`. */
export function consequences(
    config: ProjectConfig,
    place: ConditionPlace
): [certain: string, possible: string] {
    switch (place.context) {
        case 'rule.when': {
            const done = effects(place.rule, new Set(whereOf(config, place).map(({ action }) => action)))

            return [
                ` and the rule fails closed for every release it applies to: ${done}`,
                `, and then the rule fails closed: ${done}`
            ]
        }
        case 'action.visibleWhen':
            return [' and the action can never be shown', ', and then the action is hidden']
        case 'input.visibleWhen':
            return [' and the input is always shown', ', and then the input is shown']
        case 'routing.when': {
            const held = heldBack(config, place.route)
            const never = 'the route never sends anything'
            const nowhere = 'the route sends nowhere'

            if (held.length === 0) return [` and ${never}`, `, and then ${nowhere}`]

            const unused = `${held.join(' and ')} ${held.join() === DEFAULT ? 'is' : 'are'} not used`

            return [
                ` and ${never}, and ${unused} for any event`,
                `, and then ${nowhere}, and ${unused} for that event`
            ]
        }
    }
}

const DEFAULT = 'the default channel'

/** What else gets nothing of an event whose route fails (routeEvent). */
function heldBack(config: ProjectConfig, route: ProjectConfig['routing'][number]): string[] {
    // Only release events are routed, and they pass over a route that could not match them anyway.
    if (nullRulesOutTrue(route.when, 'routing.when', { event: RELEASE_EVENT_NULLS })) return []

    const followed = config.routing.indexOf(route) < config.routing.length - 1

    return [
        ...(config.project.defaultChannel ? [DEFAULT] : []),
        ...(route.stop && followed ? ['the routes after it'] : [])
    ]
}

/** One place a condition is read: of an action there, or of a route. */
interface Where {
    /** Of a rule, the action it applies to. */
    action?: string
    types: readonly string[]
    unready: readonly ReleaseStatus[]
    environments: readonly string[]
}

/** Where a condition may be evaluated: the release types, statuses and environments of each action there. */
export function whereOf(config: ProjectConfig, place: ConditionPlace): Where[] {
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

        return nowhere ? [] : [{ action: action.id, types, unready: unready(action), environments }]
    })
}

/** Said of a route that reads the change list of its event. */
const UNCARRIED = 'An event carries no change list'

/** What each condition of a config is judged by; what the project names is read once. */
function scopes(config: ProjectConfig) {
    const vars = new Set(config.variables.map((variable) => variable.key))
    const deployments = deploymentNames(config.environments.map(({ id }) => id))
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

    function scopeOf(place: ConditionPlace): Scope | undefined {
        const where = whereOf(config, place)

        // A rule that applies to no action it names, which is said of its actions (CFG-712).
        if (where.length === 0) return undefined

        const without = where.filter(({ environments }) => environments.length === 0).length
        const known = fieldsFor(new Set(where.flatMap(({ types }) => types)))

        return {
            place,
            vars,
            shapes: factShapes,
            deployments,
            ...(known && { fields: known }),
            unready: [...new Set(where.flatMap(({ unready }) => unready))],
            environment: without === 0 ? 'always' : without === where.length ? 'never' : 'sometimes',
            inputs: new Map('action' in place ? place.action.inputs.map((input) => [input.key, input]) : []),
            suggest: suggester(searches)
        }
    }

    return scopeOf
}

/**
 * The names a rule's reason writes that nothing has, so that it is never filled in. Warnings only, as a reason
 * was taken before Grant said so. A name that is there for some releases is not spoken of.
 */
export function reasonNameCheck(config: ProjectConfig) {
    const scopeOf = scopes(config)
    const readable: readonly string[] = CONTEXTS['rule.reason']

    /** Why a name is never filled in: asked prefix by prefix, as of a condition, up to what is not there. */
    function neverThere(
        scope: Scope,
        path: readonly Segment[],
        defaulted: boolean
    ): (Omit<Absent, 'fix'> & { fix?: string }) | undefined {
        // Alone it is a map, which only an environment may be without.
        if (path.length === 1) {
            return path[0] === 'environment' && !defaulted ? noEnvironment(scope) : undefined
        }
        for (let length = 2; length <= path.length; length++) {
            const absent = lookup(scope, 'sometimes', path, length)

            // A right name that no run of the rule has a value for is what a `default` is for.
            if (absent?.presence !== 'never' || (absent.environmentless && defaulted)) continue

            return absent.unrecorded || absent.position ? undefined : absent
        }
    }

    return (rule: Rule, ast: TemplateAst): Issue[] => {
        const scope = scopeOf({ context: 'rule.when', rule })

        if (!scope) return []

        return ast.parts.flatMap((part): Issue[] => {
            // What a reason may not read at all is the context check's to refuse.
            if (part.kind !== 'interpolation' || !readable.includes(part.path[0] as string)) return []

            const defaulted = part.filters.some(({ name }) => name === 'default')
            const absent = neverThere(scope, part.path, defaulted)

            if (absent?.presence !== 'never') return []

            const written = defaulted
                ? 'only its `default` is ever written there'
                : 'nothing is written there'
            const fix = absent.environmentless ? 'Remove it, or give it a `default` filter.' : absent.fix

            return [
                {
                    code: absent.code === 'CFG-210' ? 'CFG-210' : 'TPL-110',
                    severity: 'warning',
                    message: `${absent.cause}, so ${written}. ${fix}`,
                    range: part.range
                }
            ]
        })
    }
}

/** What is wrong with the names a condition that compiles reads. */
export function conditionNameCheck(config: ProjectConfig) {
    const scopeOf = scopes(config)

    /** 07 §4.8: an event carries no change list, so whatever a route asks of one says nothing of the release. */
    const ofEventLists = (place: ConditionPlace, source: string, said: readonly Issue[]): Issue[] => {
        // A position in the list is said of its name.
        if (place.context !== 'routing.when' || said.some(({ message }) => message.includes(UNCARRIED)))
            return []

        const read = mentionedNames(source, place.context)
        const of = (key: string) =>
            read.some(({ path }) => path[0] === 'event' && path[1] === 'release' && path[2] === key)

        return [
            ['changes', 'empty'],
            ['changesTruncated', 'false']
        ].flatMap(([key, held]) =>
            of(key as string)
                ? [
                      {
                          code: 'EXP-112',
                          severity: 'warning' as const,
                          message: `${UNCARRIED}, so \`event.release.${key}\` is always ${held}. Remove it.`
                      }
                  ]
                : []
        )
    }

    return (place: ConditionPlace, source: string): Issue[] => {
        const scope = scopeOf(place)

        if (!scope) return []

        const [certain, possible] = consequences(config, place)
        // What `in` looks in is asked about apart from the name itself.
        const keyOf = (path: readonly Segment[], lookedIn: boolean) => JSON.stringify([lookedIn, ...path])
        const judged = (unrecorded: Unrecorded) => {
            const absences = new Map<string, Absent>()
            /** What is looked at as a whole, as a guard of a list position looks at its list. */
            const whole = new Set<string>()
            const presenceOf: PresenceOf = (path, length, in_, notNull) => {
                // What a comprehension goes over is judged as the read of it.
                if (in_ === 'range') return 'always'
                // `has()` and a comparison with null say nothing of what a list holds.
                const how = in_ === 'asked' ? undefined : in_
                if (length === path.length && in_ !== 'asked') whole.add(JSON.stringify(path))

                const absent = lookup(scope, unrecorded, path, length, how, notNull)

                if (absent) absences.set(keyOf(path.slice(0, length), in_ === 'map'), absent)

                return absent?.presence ?? 'always'
            }
            const { fails, reads } = judgeNames(source, place.context, presenceOf)
            const found = reads.map((read) => {
                const name = keyOf(read.path.slice(0, read.length), read.lookedIn === true)

                return { read, name, absent: absences.get(name) as Absent }
            })

            // Whether the positions fail it by themselves, every other name taken to be there.
            const positionsFail = judgeNames(source, place.context, (path, length, in_, notNull) =>
                in_ !== 'range' &&
                lookup(scope, unrecorded, path, length, in_ === 'asked' ? undefined : in_, notNull)?.position
                    ? 'never'
                    : 'always'
            ).fails
            // Said of a condition the position fails, and of one that does not look at the list otherwise:
            // `size(list) > 0 && list[0]` is taken to be guarded, and so is any condition that looks at it.
            const said = found.filter(
                ({ read, absent }) =>
                    !absent.position ||
                    positionsFail ||
                    !whole.has(JSON.stringify(read.path.slice(0, read.length - 1)))
            )

            return { fails, positionsFail, found: said }
        }
        const say = (
            { read, absent }: { read: NameRead; absent: Absent },
            fails: boolean,
            error: boolean
        ) => {
            const always = fails && read.presence === 'never'
            const so = read.asked
                ? 'so asking for it with `has()` or `in` is never true'
                : `so this condition ${always ? `always fails${certain}` : `may fail${possible}`}`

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
        // A name only asked about says nothing of a read of it that fails.
        const said = ({ read, name }: { read: NameRead; name: string }) => `${read.asked} ${name}`
        const seen = new Set(now.found.map(said))
        const found = [
            ...now.found.map((each) =>
                say(
                    each,
                    each.absent.position ? now.positionsFail : now.fails,
                    stops && !(later && each.absent.unrecorded)
                )
            ),
            // A name misspelt under such a fact, which only shows once the fact is looked into.
            ...(later?.found ?? [])
                .filter((each) => each.read.presence === 'never' && !seen.has(said(each)))
                .map((each) => say(each, now.fails && stops, true))
        ]

        // A name read twice is said once.
        const names = [...new Map(found.map((each) => [each.message, each])).values()]

        return [...names, ...ofEventLists(place, source, names)]
    }
}
