// SPDX-License-Identifier: Apache-2.0
// Guards (04 §10.7): who can run an action, who can approve a run of it (12 §13.3) and how many have to. Where
// something is not set here, what holds is said for each of the action's environments, by the rules the server
// judges a run by.

import {
    type Environment,
    MAX_RUN_APPROVALS,
    PROJECT_ROLES,
    preventsSelfApproval,
    ruleApplies,
    runApprovalRequirement,
    runApproverPrincipals
} from '@grantgate/config-model'
import { Button } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useId, useRef, useState } from 'react'
import { actionsOf, listed, strings } from '../action-facts.ts'
import { ROLES } from '../action-sentence.ts'
import { isItemList, isObject, member, type Step } from '../draft-document.ts'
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
import { Labelled, type Tied } from './labelled.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { messageIds, Problems } from './problems.tsx'

type Item = Record<string, unknown>
type Write = (part: string, value: unknown, kind?: 'typing' | 'choice') => void

/** The fields here that say what is wrong with them, each with all that is in it. */
const SAYS = ['run', 'approve', 'approvals']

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
    const write: Write = (part, value, kind = 'choice') => {
        const next: Item = { ...written, [part]: value }
        if (value === undefined) delete next[part]
        const empty = !Object.keys(next).length && !(isObject(was) && !Object.keys(was).length)
        put(empty ? ['guards'] : ['guards', part], empty ? undefined : value, kind)
    }
    const places = guardedPlaces(action, document)
    const at = { action, written: written ?? {}, was, write, found, places }

    return (
        <>
            <fieldset className="actform edits" disabled={!canEdit}>
                <Runners {...at} />
                <Approvers {...at} />
                <Approvals {...at} document={document} />
            </fieldset>
            {canEdit && (
                <p className="soft">
                    Adding a person, confirmation, a passkey, a reason and what a freeze does are changed in{' '}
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
                        {value === 'environment' && !environments.length ? 'Not set here' : words}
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
                        {environments.length
                            ? 'No environment has a list of its own, so anyone'
                            : 'So anyone'}{' '}
                        who can approve in the project can.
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
function Holds({ id, lines }: { id?: string; lines: readonly string[] }) {
    if (!lines.length) return null

    return (
        <ul className="holds" id={id}>
            {lines.map((line, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: two environments may have one name
                <li key={at}>{line}</li>
            ))}
        </ul>
    )
}

/** A field with what it comes to under it, both of which describe it. */
function Held({
    label,
    help,
    found,
    lines,
    children
}: {
    label: string
    help?: string
    found: readonly Located[]
    lines: readonly string[]
    children: (tied: Tied) => ReactNode
}) {
    const id = useId()

    return (
        <Labelled label={label} help={help} found={found}>
            {(tied) => (
                <>
                    {children({
                        ...tied,
                        'aria-describedby':
                            [tied['aria-describedby'], lines.length && id].filter(Boolean).join(' ') ||
                            undefined
                    })}
                    <Holds id={id} lines={lines} />
                </>
            )}
        </Labelled>
    )
}

const UNITS = [
    [86_400_000, 'day'],
    [3_600_000, 'hour'],
    [60_000, 'minute'],
    [1000, 'second']
] as const

/** "1 day", "1 hour 30 minutes". */
function span(ms: number) {
    let left = ms
    const parts = UNITS.flatMap(([size, name]) => {
        const count = Math.floor(left / size)
        left -= count * size
        return count ? [`${count} ${name}${count === 1 ? '' : 's'}`] : []
    })

    return parts.join(' ')
}

/** What is chosen in a list, with what is written there and is none of its choices. */
function Chosen({
    tied,
    value,
    options,
    onChoose
}: {
    tied: Tied
    value: unknown
    /** Each a value as it is written, and its words; the first says nothing is written. */
    options: ReadonlyArray<readonly [value: unknown, words: string]>
    onChoose: (value: unknown) => void
}) {
    const at = options.findIndex(([each]) => each === value)

    return (
        <select
            {...tied}
            className="input"
            value={at < 0 ? 'written' : String(value ?? '')}
            onChange={(event) =>
                onChoose(options.find(([each]) => String(each ?? '') === event.target.value)?.[0])
            }
        >
            {options.map(([each, words]) => (
                <option key={words} value={String(each ?? '')}>
                    {words}
                </option>
            ))}
            {at < 0 && <option value="written">As written: {JSON.stringify(value)}</option>}
        </select>
    )
}

/** The places of `among` where a rule of the draft may ask for an approval of the action. */
function ruledIn(document: unknown, action: Item, among: ReadonlyArray<Environment | null>) {
    const rules = member(document, 'rules')
    const asking = (isItemList(rules) ? rules : []).filter((rule) =>
        strings(member(rule.then, 'requireApproval')).includes(String(action.id))
    )
    // With no kind of release chosen yet, only a rule for every kind is known to reach it.
    const types = strings(member(action.availability, 'releaseTypes'))

    return among.filter((place) =>
        asking.some((rule) => {
            const appliesTo = {
                releaseTypes: strings(member(rule.appliesTo, 'releaseTypes')),
                environments: strings(member(rule.appliesTo, 'environments'))
            }

            return (types.length ? types : ['']).some((type) =>
                ruleApplies({ appliesTo }, { release: { type }, environment: place })
            )
        })
    )
}

function Approvals({ action, written, was, write, found, places, document }: Part & { document: unknown }) {
    const approvals = written.approvals
    if (approvals !== undefined && !isObject(approvals)) {
        return <Unreadable what="The approvals are" found={found(['guards', 'approvals'])} />
    }
    const set = (key: string, value: unknown, kind: 'typing' | 'choice' = 'choice') => {
        const next: Item = { ...approvals, [key]: value }
        if (value === undefined) delete next[key]
        const empty = !Object.keys(next).length && member(was, 'approvals') === undefined
        write('approvals', empty ? undefined : next, kind)
    }
    const guarded = guardedAction(action)
    const environments = places.filter((place): place is Environment => place !== null)
    const needed = (place: Environment | null) => runApprovalRequirement(guarded, place, false)
    const own = member(approvals, 'required')
    const self = member(approvals, 'preventSelfApproval')
    const counts = member(approvals, 'expiresAfter')
    const unset = environments.length ? 'As the environment says' : 'Not set here'
    const whereIs = (place: Environment | null) => place?.name ?? 'Without an environment'

    const numbers = places.flatMap((each) => {
        const { required } = needed(each)
        const hours = required === 0 && member(each?.policies.businessHours, 'outside') === 'require_approval'
        // What is chosen here is said by the list itself.
        if (typeof own === 'number' && required <= own && !hours) return []
        const why =
            required === 0
                ? ''
                : (each?.policies.approvals.required ?? 0) === required
                  ? ', as the environment asks'
                  : ', the least a protected environment takes'

        return [
            `${whereIs(each)}: ${required || 'none'}${why}${hours ? ', and 1 outside business hours' : ''}.`
        ]
    })
    const ruled = ruledIn(
        document,
        action,
        places.filter((place) => needed(place).required === 0)
    )
    if (ruled.length) {
        const names = ruled.flatMap((place) => (place ? [place.name] : []))
        const where = names.length ? ` on ${listed(names)}, where` : ' where'
        numbers.push(`A rule may ask for an approval${where} none is needed.`)
    }

    const selves = environments.flatMap((each) => {
        const kept = preventsSelfApproval(guarded, each)
        if (self === true || (self === false && !kept)) return []
        const why = each.protected
            ? 'as it is protected'
            : each.policies.approvals.preventSelfApproval
              ? 'as the environment says'
              : ''
        const still = self === false ? 'still ' : ''

        return [`${each.name}: they ${kept ? `${still}cannot, ${why}` : 'can'}.`]
    })
    if (!environments.length && places.length && self !== true) {
        const can = preventsSelfApproval(guarded, null) ? 'cannot' : 'can'
        selves.push(`Whoever asked for a run ${can} approve it.`)
    }

    const lasting =
        counts === undefined
            ? places.flatMap((each) => {
                  const { durationMs } = needed(each)
                  return durationMs === null ? [] : [`${whereIs(each)}: ${span(durationMs)}.`]
              })
            : []
    const under = (key: string) => found(['guards', 'approvals', key])
    const apart = ['preventSelfApproval', 'expiresAfter']

    return (
        <>
            <Held
                label="Approvals needed"
                help={`From 0 to ${MAX_RUN_APPROVALS}. An environment or a rule can ask for more.`}
                found={found(['guards', 'approvals']).filter((issue) => !apart.includes(String(issue.at[4])))}
                lines={numbers}
            >
                {(tied) => (
                    <Chosen
                        tied={tied}
                        value={own}
                        options={[
                            [undefined, unset],
                            ...Array.from(
                                { length: MAX_RUN_APPROVALS + 1 },
                                (_, count) => [count, String(count)] as const
                            )
                        ]}
                        onChoose={(value) => set('required', value)}
                    />
                )}
            </Held>
            <Held label="Not by whoever asked for it" found={under('preventSelfApproval')} lines={selves}>
                {(tied) => (
                    <Chosen
                        tied={tied}
                        value={self}
                        options={[
                            [undefined, unset],
                            [true, 'Yes: they cannot approve it'],
                            [false, 'No: they can approve it']
                        ]}
                        onChoose={(value) => set('preventSelfApproval', value)}
                    />
                )}
            </Held>
            <Held
                label="An approval counts for"
                help="Such as 30m, 12h or 7d, up to 30 days. Empty: as the environment says, else a day."
                found={under('expiresAfter')}
                lines={lasting}
            >
                {(tied) => (
                    <input
                        {...tied}
                        className="input"
                        spellCheck={false}
                        // What is no text is shown as it is written; typing over it writes a text.
                        value={typeof counts === 'string' ? counts : (JSON.stringify(counts) ?? '')}
                        onChange={(event) => set('expiresAfter', event.target.value || undefined, 'typing')}
                    />
                )}
            </Held>
        </>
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
