// SPDX-License-Identifier: Apache-2.0
// Comparisons in a CEL condition that cannot answer as written because the two sides are of different types:
// `==` is never true, so a rule that disables an action silently never applies, `!=` is never false, and
// `<` or `>` fails. Judged by the types of the names (`NAMESPACE_TYPES`, config-model), of the project's own
// fields and inputs and of a few calls. A warning has to be certainly true: of a side whose type is not
// certain nothing is said, and neither of null.

import type { ProjectConfig } from '@grantgate/config-model'
import { FIELD_VALUE_TYPES, NAMESPACE_TYPES, RUN_INPUT_TYPES, type ValueType } from '@grantgate/config-model'
import { type Comparison, comparisonsOf, type Issue, type Operand, yesOrNoNames } from '@grantgate/expression'
import { said } from '@grantgate/words'
import { type ConditionPlace, code, whereOf } from './condition-names.ts'
import { hasHiddenChars } from './release-type.ts'
import { MAX_NAME } from './template-names.ts'
import { type Found, piece, type Told, told, worded } from './told.ts'

type Kind = 'string' | 'number' | 'bool' | 'timestamp' | 'duration' | 'list' | 'map' | 'null'

/**
 * One side of a comparison, with what is known of it: of a list, the kind of its items where they have one;
 * `code` as a message says it; `text` of a text written out; `named`, a name or a call, or a list with one;
 * `stored`, a field of the release, which one announced before its type changed still holds in the old type.
 */
interface Side {
    kind?: Kind
    items?: Kind
    code?: string
    text?: string
    name?: true
    named?: boolean
    written?: true
    stored?: boolean
}

type Types = Readonly<Record<string, ValueType>>

const WORDS: Record<Kind, [one: string, more: string]> = {
    string: ['text', 'text'],
    number: ['a number', 'numbers'],
    bool: ['true or false', 'true or false'],
    timestamp: ['a time', 'times'],
    duration: ['a length of time', 'lengths of time'],
    list: ['a list', 'lists'],
    map: ['a map', 'maps'],
    null: ['null', 'null']
}
/** What a function answers, whatever it is given. */
const CALLS: Readonly<Record<string, Kind>> = {
    size: 'number',
    int: 'number',
    double: 'number',
    string: 'string',
    timestamp: 'timestamp',
    duration: 'duration',
    semverCompare: 'number',
    timeOfDay: 'string'
}
const same = () => piece(said('types.same', { message: 'Compare values of the same type.' }))
/** A text that is a whole number, plainly written. */
const WHOLE = /^-?(0|[1-9]\d{0,14})$/

const kindOf = (type: ValueType): Kind => (typeof type === 'string' ? type : 'list' in type ? 'list' : 'map')

function under(type: ValueType | undefined, step: string | number): ValueType | undefined {
    if (typeof type !== 'object') return undefined
    if ('list' in type) return typeof step === 'number' ? type.list : undefined

    return Object.hasOwn(type.keys, step) ? type.keys[step] : type.keys['*']
}

/** A written value as a message says it: not a long one, nor one that hides characters. */
function shown(value: string | number | bigint | boolean): string | undefined {
    const text = typeof value === 'string' ? JSON.stringify(value) : String(value)

    return text.length <= MAX_NAME && !hasHiddenChars(text) ? text : undefined
}

function sideOfName(path: (string | number)[], types: Types): Side {
    const [first, ...steps] = path
    const root = Object.hasOwn(types, first as string) ? types[first as string] : undefined
    const type = steps.reduce(under, root)

    if (!type) return {}

    return {
        kind: kindOf(type),
        ...(typeof type === 'object' && 'list' in type && { items: kindOf(type.list) }),
        code: code(path),
        name: true,
        named: true,
        stored: /^(event\.)?release\.fields\./.test(path.join('.'))
    }
}

function sideOf(operand: Operand, types: Types): Side {
    if ('name' in operand) return sideOfName(operand.name, types)
    if ('literal' in operand) {
        const { literal } = operand

        if (literal === null) return { kind: 'null' }

        const said = shown(literal)
        const kind = typeof literal === 'string' ? 'string' : typeof literal === 'boolean' ? 'bool' : 'number'

        return {
            kind,
            ...(said !== undefined && { code: said }),
            ...(typeof literal === 'string' && { text: literal })
        }
    }
    if ('call' in operand) {
        const kind = Object.hasOwn(CALLS, operand.call) ? CALLS[operand.call] : undefined

        return { ...(kind && { kind }), code: `${operand.call}()`, named: true }
    }
    if (!('list' in operand)) return {}

    const items = operand.list.map((each) => sideOf(each, types))
    const kind = items[0]?.kind
    const said = items.length <= 5 && items.every((each) => each.code !== undefined)

    return {
        kind: 'list',
        ...(kind && items.every((each) => each.kind === kind) && { items: kind }),
        ...(said && { code: `[${items.map((each) => each.code).join(', ')}]` }),
        named: items.some((each) => each.named),
        stored: items.some((each) => each.stored),
        written: true
    }
}

const named = (side: Side) =>
    side.code !== undefined ? `\`${side.code}\`` : side.kind === 'list' ? 'the list' : 'the other side'

/** Which of the three `named` wrote, for a sentence of another language. */
const namedAs = (side: Side) =>
    ({
        code: side.code ?? '',
        what: side.code !== undefined ? 'code' : side.kind === 'list' ? 'list' : 'other'
    }) as const

/** `x` is text, `y` is a list of numbers. `lead` is `and` for the second of two. */
const described = (side: Side, lead: 'none' | 'and' = 'none') => {
    const kind = side.kind as Kind
    const holds = side.items ? `a list of ${WORDS[side.items][1]}` : WORDS[kind][0]

    return piece(
        said('types.side', {
            params: { ...namedAs(side), kind, items: side.items ?? 'none', lead },
            message: `${named(side)} is ${holds}`
        })
    )
}

/** The one comparison sure to be what was meant: a number, written without quotes. */
function unquoted(op: Comparison['op'], left: Side, right: Side): Told | undefined {
    const [name, other] = left.name ? [left, right] : [right, left]

    if (!name.name || name.kind !== 'number' || !WHOLE.test(other.text ?? '')) return undefined

    const [first, second] = name === left ? [name.code, other.text] : [other.text, name.code]
    const compared = `${first} ${op} ${second}`

    return piece(said('types.write', { params: { code: compared }, message: `Write \`${compared}\`.` }))
}

function judge(op: Comparison['op'], left: Side, right: Side): Told | undefined {
    // Two written values are the compiler's to refuse.
    if (!left.named && !right.named) return undefined
    if (left.kind === 'null' || right.kind === 'null') return undefined

    const since =
        left.stored || right.stored
            ? piece(said('types.since', { message: ' on releases announced from now on' }))
            : ''
    const says = (what: Told, follows: Told, fix = same()) => told`${what}, ${follows}${since}. ${fix}`
    const neverIn = () => piece(said('types.never_in', { message: 'so this `in` is never true' }))

    if (op === 'in') {
        // A map finds a key by how a value is spelled, as `true`, `["a"]` or a null can spell one, and no
        // number can. A name may be null, so only of a written number or a call is this sure.
        if (right.kind === 'map' && left.kind === 'number' && !left.name) {
            const keys = said('types.and_keys', {
                params: namedAs(right),
                message: `and the keys of ${named(right)} are text`
            })

            return says(told`${described(left)} ${piece(keys)}`, neverIn())
        }

        const { items } = right

        if (!left.kind || right.kind !== 'list' || !items || items === 'null' || items === left.kind) {
            return undefined
        }

        // Two names may both be unset, which the list then holds: only of their values is this so.
        const never =
            left.named && right.written && right.named
                ? piece(
                      said('types.not_found', {
                          params: namedAs(left),
                          message: `so no value of ${named(left)} is found there`
                      })
                  )
                : neverIn()
        const holds = said('types.holds', {
            params: { ...namedAs(right), items },
            message: `and ${named(right)} holds ${WORDS[items][1]}`
        })

        return says(told`${described(left)} ${piece(holds)}`, never)
    }

    const both = left.kind && right.kind ? told`${described(left)} and ${described(right, 'and')}` : undefined

    if (op !== '==' && op !== '!=') {
        const unordered = [left, right].find(({ kind }) => kind === 'list' || kind === 'map')

        if (!unordered && (!both || left.kind === right.kind)) return undefined

        const follows = said('types.unordered', {
            params: { op },
            message: `which CEL cannot order, so this \`${op}\` always fails`
        })

        return says(both ?? described(unordered as Side), piece(follows), unquoted(op, left, right))
    }

    // Two lists of different items are still equal where both are empty, or both unset.
    const items =
        (left.written || right.written) &&
        left.items &&
        right.items &&
        left.items !== 'null' &&
        right.items !== 'null' &&
        left.items !== right.items

    if (!both || (left.kind === right.kind && !items)) return undefined

    // Two names may both be unset, and are then equal.
    const unset = left.named && right.named
    const answer = op === '==' ? 'true' : 'false'
    const follows = said('types.never', {
        params: { op, answer, unset: unset ? 'yes' : 'no' },
        message: `so this \`${op}\` is never ${answer}${unset ? ' where either has a value' : ''}`
    })

    return says(both, piece(follows), unquoted(op, left, right))
}

/**
 * The namespaces' types with what the project names itself, where `place` is: only what it names, so that
 * nothing is said of a name it does not, which the check of names speaks of. A field has a type where every
 * release type a release there may be of gives it the same one.
 */
function typesAt(config: ProjectConfig, place: ConditionPlace): Types {
    const here = new Set(whereOf(config, place).flatMap(({ types }) => types))
    const fields = new Map<string, ValueType | null>()

    for (const releaseType of config.releaseTypes.filter(({ id }) => here.has(id))) {
        for (const { key, type } of releaseType.fields) {
            const of = FIELD_VALUE_TYPES[type]

            fields.set(key, fields.has(key) && fields.get(key) !== of ? null : of)
        }
    }

    const { release, project, event, ...rest } = NAMESPACE_TYPES as Record<string, { keys: Types }>
    /** A map of these keys and no others, so that nothing is said of another; a null type is none. */
    const named = (entries: Iterable<readonly [string, ValueType | null]>): ValueType => ({
        keys: Object.fromEntries([...entries].filter((each): each is [string, ValueType] => each[1] !== null))
    })
    const deployment = under(release?.keys.deployments, '*') as ValueType
    const releaseKeys: ValueType = {
        keys: {
            ...release?.keys,
            fields: named(fields),
            deployments: named(config.environments.map(({ id }) => [id, deployment]))
        }
    }
    const vars = named(config.variables.map(({ key }) => [key, 'string']))
    const inputs = 'action' in place ? place.action.inputs : []

    return {
        ...rest,
        release: releaseKeys,
        project: { keys: { ...project?.keys, vars } },
        event: { keys: { ...event?.keys, release: releaseKeys } },
        inputs: named(inputs.map(({ key, type }) => [key, RUN_INPUT_TYPES[type]]))
    }
}

/** `release.succeededEnvironments` as a path; the group is there where it is one item of it. */
const SUCCEEDED = /^(?:event\.)?release\.succeededEnvironments(\.\d+)?$/

/** A written text looked for where a release has succeeded that no environment has as its id. */
function noEnvironment({ op, left, right }: Comparison, ids: ReadonlySet<string>): Told | undefined {
    const [held, other] = 'name' in left ? [left, right] : [right, left]

    if (!('name' in held) || !('literal' in other)) return undefined
    const found = SUCCEEDED.exec(held.name.join('.'))
    const { literal } = other
    // The list is looked in with `in`, and one of it is compared with `==` or `!=`.
    const asked = found && (found[1] ? op === '==' || op === '!=' : op === 'in')

    if (!asked || typeof literal !== 'string' || ids.has(literal)) return undefined

    const id = shown(literal)

    return piece(
        said('EXP-120.no_environment', {
            params: { id: id ?? '', shown: id ? 'yes' : 'no' },
            message: `No environment has the id ${id ? `\`${id}\`` : 'written here'}, so \`release.succeededEnvironments\` never holds it. Write the id of an environment.`
        })
    )
}

/** What is wrong with the types a condition that compiles compares. */
export function conditionTypeCheck(config: ProjectConfig) {
    const ids = new Set(config.environments.map(({ id }) => id))

    return (place: ConditionPlace, source: string): Found[] => {
        const comparisons = comparisonsOf(source, place.context)

        if (comparisons.length === 0) return []

        const types = typesAt(config, place)
        const found = comparisons.flatMap(({ op, left, right }) => {
            const why =
                noEnvironment({ op, left, right }, ids) ??
                judge(op, sideOf(left, types), sideOf(right, types))

            return why ? [why] : []
        })

        // A comparison written twice is said once.
        return [...new Map(found.map((why) => [why.message, why])).values()].map((why) => ({
            code: 'EXP-120',
            severity: 'warning',
            ...worded(why)
        }))
    }
}

/** What to write instead of a name that was to say true or false. */
const INSTEAD: Partial<Record<Kind, string>> = {
    list: 'Say what is to hold of it, such as how many it has with `size()`.',
    map: 'Compare a value under it.'
}
const insteadOf = (kind: Kind) => (kind === 'list' || kind === 'map' ? kind : 'other')

/**
 * The names that a condition takes for true or false and that hold something else (CFG-302): an error where
 * the condition can then never answer, a warning where another side of it can decide. The type of a name of
 * Grant's own, of an input or of a variable is certain. A field of a release holds the type of its definition
 * only on releases announced since, so it is only warned of.
 */
export function conditionResultCheck(config: ProjectConfig) {
    return (place: ConditionPlace, source: string): Found[] => {
        let types: Types | undefined
        /** What is known of a name that holds something else than true or false. */
        const other = (path: (string | number)[]) => {
            types ??= typesAt(config, place)
            const side = sideOfName(path, types)

            return side.kind && side.kind !== 'bool' ? { ...side, kind: side.kind } : undefined
        }
        const names = yesOrNoNames(source, place.context, (path) => other(path)?.stored === false)
        const found = new Map<string | undefined, Found & Pick<Issue, 'severity'>>()

        for (const { name, fails } of names) {
            const side = other(name)

            if (!side) continue

            const { kind, code: written = '', stored } = side
            const since = stored ? ' on releases announced from now on' : ''
            const undecided = !fails && !stored
            const so = undecided ? ', so the condition fails wherever the rest of it does not decide' : ''
            const why = said('CFG-302', {
                params: {
                    name: written,
                    kind,
                    since: stored ? 'yes' : 'no',
                    rest: undecided ? 'yes' : 'no',
                    instead: insteadOf(kind)
                },
                message: `\`${written}\` is ${WORDS[kind][0]}${since}, and is used here where only true or false will do${so}. ${INSTEAD[kind] ?? 'Compare it with a value of its type.'}`
            })

            // A name used twice is said once, as an error if a use of it is one.
            if (fails || !found.has(written)) {
                found.set(written, { code: 'CFG-302', severity: fails ? 'error' : 'warning', ...why })
            }
        }

        return [...found.values()]
    }
}
