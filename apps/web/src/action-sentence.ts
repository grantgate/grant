// SPDX-License-Identifier: Apache-2.0
// An action said as one sentence (04 §10.1). Each part that comes from the action knows the section of the
// builder that holds it, and whether it is live yet.

import { canonicalJson, type ProjectRole } from '@grantgate/config-model'
import {
    actionsOf,
    capital,
    type Executor,
    listed,
    type Place,
    releaseTypesOf,
    strings,
    summaryOf
} from './action-facts.ts'
import { member } from './draft-document.ts'
import { GUARD_DEFAULTS } from './guard-facts.ts'

export type SectionName =
    | 'basics'
    | 'availability'
    | 'inputs'
    | 'executor'
    | 'mapping'
    | 'guards'
    | 'lock'
    | 'rules'
    | 'result'
    | 'notify'

export type Part = string | { section: SectionName; text: string; changed: boolean; place?: Place }

type Action = Record<string, unknown>

export const ROLES: Record<ProjectRole, string> = {
    project_admin: 'Project admin',
    builder: 'Builder',
    deployer: 'Deployer',
    approver: 'Approver',
    viewer: 'Viewer'
}
const names = (principals: unknown, list: string) => strings(member(principals, list)).length > 0
/** A list with nobody on it is as one left out (12 §13.3): the default's roles may run. */
const unnamed = (run: unknown) => !['roles', 'users', 'groups'].some((list) => names(run, list))
/** Groups do not count yet, so one that names nothing else lets nobody run. */
const stuck = (run: unknown) => names(run, 'groups') && !names(run, 'roles') && !names(run, 'users')

const article = (word: string) => (/^[aeiou]/i.test(word) ? 'an ' : 'a ')
const either = (names: readonly string[]) =>
    names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : names.join('')

function who(principals: unknown): [article: string, name: string] {
    const roles = strings(member(principals, 'roles')).map(
        // Of the table's own: a draft may hold any word.
        (role) => (member(ROLES, role) as string | undefined) ?? role
    )
    const users = strings(member(principals, 'users')).length
    const others = users > 1 ? [`one of ${users} named people`] : users ? ['1 named person'] : []
    const all = either([...roles, ...others])
    const [first] = roles

    return [first ? article(first) : '', all || 'someone']
}

export function sentenceOf(
    action: Action,
    document: unknown,
    published: unknown,
    executors: ReadonlyMap<string, Executor>
): Part[] {
    const was =
        published === undefined ? undefined : actionsOf(published).find((each) => each.id === action.id)
    /** Whether what `read` finds is not what is live. Before the first publish, nothing is marked. */
    const differs = (read: (from: Action) => unknown) =>
        published !== undefined &&
        (!was || canonicalJson(read(action) ?? null) !== canonicalJson(read(was) ?? null))
    const part = (section: SectionName, text: string, changed: boolean, place?: Place): Part => ({
        section,
        text,
        changed,
        ...(place && { place })
    })

    const { places, missing, runs, before, also } = summaryOf(action, document, executors)
    const runners = (from: Action) => {
        const run = member(from.guards, 'run')
        return unnamed(run) ? GUARD_DEFAULTS.run : run
    }
    const [a, name] = who(runners(action))

    const types = releaseTypesOf(document)
    const chosen = strings(member(action.availability, 'releaseTypes')).map(
        (id) => types.find((type) => type.id === id)?.name ?? id
    )
    const releases = (from: Action) => member(from.availability, 'releaseTypes')

    const lived = strings(member(was?.availability, 'environments'))
    const unlived = (id: string) => published !== undefined && !lived.includes(id)
    const where = [
        ...places.map((place) => part('availability', place.name, unlived(place.id), place)),
        ...missing.map((id) => part('availability', `missing: ${id}`, unlived(id)))
    ]

    // What was asked before, each with the places it was asked in.
    const then = was && summaryOf(was, published, executors)
    const asked = (what: string, on: readonly string[] | null, all: ReadonlyArray<{ name: string }>) =>
        canonicalJson([what, on ?? all.map((place) => place.name)])
    const lively = then?.before.map(({ what, on }) => asked(what, on, then.places)) ?? []

    const inputs = Array.isArray(action.inputs) ? action.inputs.length : 0
    const label = String(action.label || action.id || 'Without a name')
    const others = also.join(' or ')

    const opening = stuck(runners(action))
        ? [part('guards', 'Nobody can press it yet', differs(runners)), '. When someone presses ']
        : [`When ${a}`, part('guards', name, differs(runners)), ' presses ']

    return [
        ...opening,
        part(
            'basics',
            label,
            differs((from) => from.label)
        ),
        ' on ',
        ...(chosen.length
            ? [
                  article(chosen[0] as string),
                  part('availability', either(chosen), differs(releases)),
                  ' release'
              ]
            : ['a release of no kind yet']),
        ...where.flatMap((place, at) => [at === 0 ? ' in ' : at === where.length - 1 ? ' or ' : ', ', place]),
        ', Grant ',
        ...before.flatMap(({ what, on }, at) => [
            at === 0 ? 'asks for ' : ' and for ',
            part('guards', what, published !== undefined && !lively.includes(asked(what, on, places))),
            on ? ` on ${listed(on)}` : ''
        ]),
        before.length ? ', then runs ' : 'runs ',
        part(
            'executor',
            runs.value ?? runs.name,
            differs((from) => from.executor)
        ),
        ...(inputs
            ? [
                  ' with ',
                  part(
                      'inputs',
                      `${inputs} ${inputs === 1 ? 'input' : 'inputs'}`,
                      differs((from) => from.inputs)
                  )
              ]
            : []),
        '.',
        ...(others ? [` ${capital(others)} may ask for more.`] : [])
    ]
}
