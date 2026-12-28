// SPDX-License-Identifier: Apache-2.0
// Guards (04 §10.7): who can run an action and who can approve a run of it (12 §13.3). Where a list is not set
// here, what holds is said for each of the action's environments, by the rules the server judges a run by.

import {
    type Environment,
    PROJECT_ROLES,
    runApprovalRequirement,
    runApproverPrincipals
} from '@grantgate/config-model'
import { Button } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import { useId, useRef, useState } from 'react'
import { actionsOf, listed, strings } from '../action-facts.ts'
import { ROLES } from '../action-sentence.ts'
import { isObject, member, type Step } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import {
    GUARD_DEFAULTS,
    guardedAction,
    guardedPlaces,
    type Principals,
    principalsOf
} from '../guard-facts.ts'
import type { SectionForm } from './action-basics.tsx'
import { Choices } from './choices.tsx'
import { useBuilder } from './configure.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { messageIds, Problems } from './problems.tsx'

type Item = Record<string, unknown>
type Write = (part: string, value: unknown) => void

/** The fields here that say what is wrong with them, each with all that is in it. */
const SAYS = ['run', 'approve']

export function saidByGuards(path: readonly Step[]) {
    return path[0] === 'guards' && SAYS.includes(String(path[1]))
}

const ROLE_OPTIONS = PROJECT_ROLES.map((role) => ({ id: role, name: ROLES[role] }))

export function GuardsSection({ action, document, published, canEdit, found, put }: SectionForm) {
    const { project } = useBuilder()
    const written = member(action, 'guards')
    if (written !== undefined && !isObject(written)) return <Unreadable what="The guards are" />

    const was = member(
        actionsOf(published).find((each) => each.id === action.id),
        'guards'
    )
    // A part with nothing in it is taken out, and the guards with it, unless they are published so.
    const write: Write = (part, value) => {
        const next: Item = { ...written, [part]: value }
        if (value === undefined) delete next[part]
        const empty = !Object.keys(next).length && !(isObject(was) && !Object.keys(was).length)
        put(empty ? ['guards'] : ['guards', part], empty ? undefined : value, 'choice')
    }
    const places = guardedPlaces(action, document)
    const at = { action, written: written ?? {}, was, write, found, places }

    return (
        <>
            <fieldset className="actform edits" disabled={!canEdit}>
                <Runners {...at} />
                <Approvers {...at} />
            </fieldset>
            {canEdit && (
                <p className="soft">
                    Adding a person, how many approve, confirmation, a passkey, a reason and what a freeze
                    does are changed in{' '}
                    <Link to="/projects/$project" params={{ project }} className="underline">
                        the JSON of the configuration
                    </Link>
                    .
                </p>
            )}
        </>
    )
}

interface Part {
    action: Item
    written: Item
    /** The guards as they are published. */
    was: unknown
    write: Write
    found: SectionForm['found']
    places: ReadonlyArray<Environment | null>
}

const PARTS = ['roles', 'users', 'groups']
/** Whether a list of who may is one this can show, and write again without losing any of it. */
const readable = (value: unknown) =>
    value === undefined ||
    (isObject(value) &&
        Object.entries(value).every(
            ([key, names]) =>
                PARTS.includes(key) && Array.isArray(names) && strings(names).length === names.length
        ))

const nobody = (list: Principals) => !list.roles.length && !list.users.length && !list.groups.length
/** A list that names groups and nothing else: nobody is on it, as Grant keeps no groups yet. */
const groupsOnly = (list: Principals) => !nobody(list) && !list.roles.length && !list.users.length
const sameNames = (a: readonly string[], b: readonly string[]) => {
    const [one, other] = [new Set(a), new Set(b)]

    return one.size === other.size && a.every((each) => other.has(each))
}
/** Whether two lists name the same, in whatever order and however often. */
const sameList = (a: Principals, b: Principals) =>
    sameNames(a.roles, b.roles) && sameNames(a.users, b.users) && sameNames(a.groups, b.groups)
const either = (names: readonly string[]) =>
    names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : names.join('')

function Runners({ written, was, write, found }: Part) {
    if (!readable(written.run)) {
        return <Unreadable what="Who can run it is" found={found(['guards', 'run'])} />
    }
    const run = principalsOf(written.run) ?? (GUARD_DEFAULTS.run as Principals)
    const choose = (next: Principals) => {
        const live = principalsOf(member(was, 'run'))
        // As published, or else as left out: then nothing is changed by having looked.
        if (live && sameList(next, live)) write('run', member(was, 'run'))
        else if (!live && sameList(next, GUARD_DEFAULTS.run as Principals)) write('run', undefined)
        else write('run', next)
    }

    return (
        <Choices
            legend="Who can run it"
            options={ROLE_OPTIONS}
            chosen={run.roles}
            onChoose={(roles) => choose({ ...run, roles: roles as Principals['roles'] })}
            found={found(['guards', 'run'])}
        >
            <p className="help">
                Pressing a button takes the deployer or project admin role, or being an organization owner or
                admin: this list narrows who of them can press this one.
            </p>
            <Named list={run} onChange={choose} />
            {nobody(run) && (
                <p className="help" role="status">
                    Nobody is named, so it is as left out: deployers and project admins can run it.
                </p>
            )}
            {groupsOnly(run) && (
                <p className="fault fault--care" role="status">
                    Nobody can press this button. Tick a role, or remove the groups.
                </p>
            )}
            {run.groups.length > 0 && <p className="help">Groups do not count yet.</p>}
        </Choices>
    )
}

const MODES = [
    ['environment', 'As each environment says'],
    ['anyone', 'Anyone who can approve in the project'],
    ['these', 'Only these']
] as const

function Approvers({ action, written, was, write, found, places }: Part) {
    const id = useId()
    // "Only these" is chosen before anyone is: nothing is written of it until then.
    const [picking, setPicking] = useState(false)
    const problems = found(['guards', 'approve'])
    if (!readable(written.approve)) return <Unreadable what="Who can approve it is" found={problems} />

    const own = principalsOf(written.approve)
    const list = own ?? { roles: [], users: [], groups: [] }
    const mode = picking || (own && !nobody(own)) ? 'these' : own ? 'anyone' : 'environment'
    const live = principalsOf(member(was, 'approve'))
    const environments = places.filter((place): place is Environment => place !== null)
    const theirs = environments.some((each) => each.policies.approvals.approvers !== undefined)
    const guarded = guardedAction(action)
    const stuck = places.filter((each) => runApprovalRequirement(guarded, each, false).required > 0)
    const named = stuck.flatMap((each) => (each ? [each.name] : []))

    const pick = (next: (typeof MODES)[number][0]) => {
        setPicking(next === 'these')
        if (next === 'environment') write('approve', undefined)
        else if (next === 'anyone') {
            const empty = { roles: [], users: [], groups: [] }
            write('approve', live && nobody(live) ? member(was, 'approve') : empty)
        }
    }
    const choose = (next: Principals) => {
        setPicking(true)
        // With nobody left it is not set: an empty list would let anyone, over every environment's own.
        if (nobody(next)) write('approve', undefined)
        else write('approve', live && sameList(next, live) ? member(was, 'approve') : next)
    }
    const whoIn = (environment: Environment) => {
        const theirs = runApproverPrincipals(guarded, environment)
        if (!theirs) return 'anyone who can approve in the project'
        if (groupsOnly(theirs)) return 'nobody, as its list names groups alone and groups do not count yet'
        // Of the table's own: a draft may hold any word.
        const roles = theirs.roles.map((role) => (member(ROLES, role) as string | undefined) ?? role)

        return either([...roles, ...theirs.users])
    }

    return (
        <fieldset className="control" aria-describedby={messageIds(id, problems).join(' ') || undefined}>
            <legend className="label">Who can approve it</legend>
            <div className="choices">
                {MODES.map(([value, words]) => (
                    <label key={value} className="check">
                        <input type="radio" name={id} checked={mode === value} onChange={() => pick(value)} />
                        {words}
                    </label>
                ))}
            </div>
            <p className="help">
                Approving takes the approver or project admin role, or being an organization owner or admin: a
                list narrows who of them can.
            </p>
            {mode === 'environment' &&
                (theirs ? (
                    <Holds lines={environments.map((each) => `${each.name}: ${whoIn(each)}.`)} />
                ) : (
                    <p className="help">
                        No environment has a list of its own, so anyone who can approve in the project can.
                    </p>
                ))}
            {mode !== 'environment' && theirs && (mode === 'anyone' || !nobody(list)) && (
                <p className="help">The environments’ own lists are not used.</p>
            )}
            {mode === 'these' && (
                <Choices
                    legend="Roles that can"
                    options={ROLE_OPTIONS}
                    chosen={list.roles}
                    onChoose={(roles) => choose({ ...list, roles: roles as Principals['roles'] })}
                >
                    <Named list={list} onChange={choose} />
                    {nobody(list) && (
                        <p className="help" role="status">
                            Tick who can: until then{' '}
                            {own ? 'anyone who can approve in the project can' : 'each environment says'}.
                        </p>
                    )}
                    {groupsOnly(list) && (
                        <p className="fault fault--care" role="status">
                            Nobody can approve it
                            {stuck.length > 0 &&
                                `, so a run ${named.length ? `on ${listed(named)} ` : ''}cannot go ahead`}
                            . Tick a role, or remove the groups.
                        </p>
                    )}
                    {list.groups.length > 0 && <p className="help">Groups do not count yet.</p>}
                </Choices>
            )}
            {problems.length > 0 && <Problems id={id} found={problems} />}
        </fieldset>
    )
}

/** The people and groups a list names, each once, with the way to take it out. */
function Named({ list, onChange }: { list: Principals; onChange: (next: Principals) => void }) {
    const box = useRef<HTMLDivElement>(null)
    const focusNext = useFocusNext()
    const rows = (['users', 'groups'] as const).flatMap((key) =>
        [...new Set(list[key])].map((name) => ({ key, name }))
    )
    const remove = (at: number, key: 'users' | 'groups', name: string) => {
        onChange({ ...list, [key]: list[key].filter((each) => each !== name) })
        // To the one that takes its place, else the one before, else the boxes above.
        focusNext(() => {
            const buttons = box.current?.querySelectorAll('button')
            return (
                buttons?.[at] ?? buttons?.[at - 1] ?? box.current?.closest('fieldset')?.querySelector('input')
            )
        })
    }

    return (
        <div ref={box} className="contents">
            {rows.length > 0 && (
                <ul className="named">
                    {rows.map(({ key, name }, at) => (
                        <li key={`${key}-${name}`}>
                            <span>{key === 'groups' ? `The group ${name}` : name}</span>
                            <Button
                                variant="quiet"
                                size="s"
                                aria-label={`Remove ${key === 'groups' ? 'the group ' : ''}${name}`}
                                onClick={() => remove(at, key, name)}
                            >
                                Remove
                            </Button>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    )
}

/** What holds in each place, under a field that may say less. */
function Holds({ lines }: { lines: readonly string[] }) {
    return (
        <ul className="holds">
            {lines.map((line, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: two environments may have one name
                <li key={at}>{line}</li>
            ))}
        </ul>
    )
}

/** A part the draft holds as something this cannot show: it is left, and named. */
function Unreadable({ what, found = [] }: { what: string; found?: readonly Located[] }) {
    return (
        <div>
            <p className="soft">
                {what} not written as the builder can show. It is left as it is: change it in the JSON of the
                configuration.
            </p>
            {found.length > 0 && <Problems found={found} />}
        </div>
    )
}
