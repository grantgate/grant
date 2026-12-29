// SPDX-License-Identifier: Apache-2.0
// Guards (04 §10.7): who can run an action, who can approve a run of it (12 §13.3) and how many have to, and how
// a press is confirmed. Where something is not set here, what holds is said for each of the action's
// environments, by the rules the server judges a run by.

import {
    CONFIRM_LEVELS,
    confirmationAsked,
    type Environment,
    GUARD_FREEZE,
    type GuardFreeze,
    LIMITS,
    MAX_RUN_APPROVALS,
    needsStepUp,
    PLACEHOLDER,
    PROJECT_ROLES,
    preventsSelfApproval,
    ruleApplies,
    runApprovalRequirement,
    runApproverPrincipals,
    userRef
} from '@grantgate/config-model'
import { Button } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import { type ReactNode, useId, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { actionsOf, environmentsOf, strings } from '../action-facts.ts'
import { inBox } from '../action-sections.ts'
import { ROLES } from '../action-sentence.ts'
import { joinAnd, joinList } from '../builder-words.ts'
import { isItemList, isObject, member, type Step } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import {
    GUARD_DEFAULTS,
    guardedAction,
    guardedPlaces,
    type Principals,
    principalsOf
} from '../guard-facts.ts'
import { HelpBox } from '../help-button.tsx'
import type { SectionForm } from './action-basics.tsx'
import { Choices } from './choices.tsx'
import { useBuilder } from './configure.tsx'
import { Labelled, type Tied } from './labelled.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { messageIds, Problems } from './problems.tsx'

type Item = Record<string, unknown>
type Write = (part: string, value: unknown, kind?: 'typing' | 'choice') => void

/** The fields here that say what is wrong with them, each with all that is in it. */
const SAYS = ['run', 'approve', 'approvals', 'confirm', 'stepUp', 'reasonRequired', 'freeze']

export function saidByGuards(path: readonly Step[]) {
    return path[0] === 'guards' && SAYS.includes(String(path[1]))
}

const ROLE_OPTIONS = PROJECT_ROLES.map((role) => ({ id: role, name: ROLES[role] }))

export function GuardsSection({ action, document, published, canEdit, found, put }: SectionForm) {
    const { t } = useTranslation('build')
    const { project } = useBuilder()
    const written = member(action, 'guards')
    if (written !== undefined && !isObject(written)) {
        return <Unreadable what={t('guards.unreadable.guards')} many />
    }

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
    const places = guardedPlaces(action, environmentsOf(document))
    // By what the action says: one whose environments are gone from the draft does not run without one.
    const nowhere = !strings(member(action.availability, 'environments')).length
    const at = { action, written: written ?? {}, was, write, found, places, nowhere }

    return (
        <>
            <fieldset className="actform edits" disabled={!canEdit}>
                <Runners {...at} />
                <Approvers {...at} />
                <Approvals {...at} document={document} />
                <Confirming {...at} document={document} />
            </fieldset>
            {canEdit && (
                <p className="soft">
                    <Trans
                        i18nKey="guards.jsonNote"
                        ns="build"
                        values={{
                            link: (
                                <Link to="/projects/$project" params={{ project }} className="underline">
                                    {t('guards.jsonLink')}
                                </Link>
                            )
                        }}
                    />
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
    /** Whether a run of the action has no environment. */
    nowhere: boolean
}

const PARTS = ['roles', 'users', 'groups']
/** Whether a list of who may is one this can show, and write again without losing any of it. */
export const readable = (value: unknown) =>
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
function Runners({ written, was, write, found }: Part) {
    const { t } = useTranslation('build')
    if (!readable(written.run)) {
        return <Unreadable what={t('guards.unreadable.run')} found={found(['guards', 'run'])} />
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
            legend={t('guards.run.legend')}
            options={ROLE_OPTIONS}
            chosen={run.roles}
            onChoose={(roles) => choose({ ...run, roles: roles as Principals['roles'] })}
            found={found(['guards', 'run'])}
        >
            <p className="help">{t('guards.run.help')}</p>
            <Named list={run} onChange={choose} what="run" />
            {nobody(run) && (
                <p className="help" role="status">
                    {t('guards.run.nobody')}
                </p>
            )}
            {groupsOnly(run) && (
                <p className="fault fault--care" role="status">
                    {t('guards.run.stuck')}
                </p>
            )}
            {run.groups.length > 0 && <p className="help">{t('guards.run.groups')}</p>}
        </Choices>
    )
}

function Approvers({ action, written, was, write, found, places, nowhere }: Part) {
    const { t } = useTranslation('build')
    const id = useId()
    // "Only these" is chosen before anyone is: nothing is written of it until then.
    const [picking, setPicking] = useState(false)
    const problems = found(['guards', 'approve'])
    if (!readable(written.approve)) {
        return <Unreadable what={t('guards.unreadable.approve')} found={problems} />
    }

    const own = principalsOf(written.approve)
    const list = own ?? { roles: [], users: [], groups: [] }
    const mode = picking || (own && !nobody(own)) ? 'these' : own ? 'anyone' : 'environment'
    const live = principalsOf(member(was, 'approve'))
    const environments = places.filter((place): place is Environment => place !== null)
    const theirs = environments.some((each) => each.policies.approvals.approvers !== undefined)
    const guarded = guardedAction(action)
    const stuck = places.filter((each) => runApprovalRequirement(guarded, each, false).required > 0)
    const named = stuck.flatMap((each) => (each ? [each.name] : []))
    const modes = ['environment', 'anyone', 'these'] as const

    const pick = (next: (typeof modes)[number]) => {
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
        if (!theirs) return t('guards.approve.anyoneWho')
        if (groupsOnly(theirs)) return t('guards.approve.nobodyGroups')
        // Of the table's own: a draft may hold any word.
        const roles = theirs.roles.map((role) => (member(ROLES, role) as string | undefined) ?? role)

        return joinList([...roles, ...theirs.users], t)
    }
    const stuckWhere = named.length
        ? t('guards.approve.stuckWhere', { places: joinAnd(named, t) })
        : t('guards.approve.stuckNowhere')

    return (
        <fieldset className="control" aria-describedby={messageIds(id, problems).join(' ') || undefined}>
            <legend className="label">{t('guards.approve.legend')}</legend>
            <div className="choices">
                {modes.map((value) => (
                    <label key={value} className="check">
                        <input type="radio" name={id} checked={mode === value} onChange={() => pick(value)} />
                        {value === 'environment' && nowhere
                            ? t('guards.approve.notSet')
                            : t(`guards.approve.${value}`)}
                    </label>
                ))}
            </div>
            <p className="help">{t('guards.approve.help')}</p>
            {mode === 'environment' &&
                (theirs ? (
                    <Holds
                        lines={environments.map((each) =>
                            t('guards.holdsLine', { where: each.name, said: whoIn(each) })
                        )}
                    />
                ) : (
                    <p className="help">
                        {nowhere ? t('guards.approve.soAnyone') : t('guards.approve.anyoneCan')}
                    </p>
                ))}
            {mode !== 'environment' && theirs && (mode === 'anyone' || !nobody(list)) && (
                <p className="help">{t('guards.approve.ownLists')}</p>
            )}
            {mode === 'these' && (
                <Choices
                    legend={t('guards.approve.roles')}
                    options={ROLE_OPTIONS}
                    chosen={list.roles}
                    onChoose={(roles) => choose({ ...list, roles: roles as Principals['roles'] })}
                >
                    <Named list={list} onChange={choose} what="approve" />
                    {nobody(list) && (
                        <p className="help" role="status">
                            {own
                                ? t('guards.approve.tickUntilAnyone')
                                : t('guards.approve.tickUntilEnvironments')}
                        </p>
                    )}
                    {groupsOnly(list) && (
                        <p className="fault fault--care" role="status">
                            {t('guards.approve.stuck', { where: stuck.length ? stuckWhere : '' })}
                        </p>
                    )}
                    {list.groups.length > 0 && <p className="help">{t('guards.run.groups')}</p>}
                </Choices>
            )}
            {problems.length > 0 && <Problems id={id} found={problems} />}
        </fieldset>
    )
}

/** The people and groups a list names, each once, with the way to take it out, and one to put in. */
export function Named({
    list,
    onChange,
    what
}: {
    list: Principals
    onChange: (next: Principals) => void
    /** Whether the person is needed to press this action or to approve a run of it. */
    what: 'run' | 'approve'
}) {
    const { t } = useTranslation('build')
    const id = useId()
    const box = useRef<HTMLDivElement>(null)
    const field = useRef<HTMLInputElement>(null)
    const focusNext = useFocusNext()
    const [address, setAddress] = useState('')
    const [problem, setProblem] = useState<'email' | 'limit' | 'already'>()
    const rows = (['users', 'groups'] as const).flatMap((key) =>
        [...new Set(list[key])].map((name) => ({ key, name }))
    )
    const remove = (at: number, key: 'users' | 'groups', name: string) => {
        onChange({ ...list, [key]: list[key].filter((each) => each !== name) })
        // To the one that takes its place, else the one before, else the boxes above.
        focusNext(() => {
            const buttons = box.current?.querySelectorAll<HTMLElement>('[data-remove-name]')
            return (
                buttons?.[at] ?? buttons?.[at - 1] ?? box.current?.closest('fieldset')?.querySelector('input')
            )
        })
    }
    const add = () => {
        const checked = userRef.safeParse(address.trim())

        if (!checked.success || PLACEHOLDER.test(checked.data)) {
            setProblem('email')
            field.current?.focus()

            return
        }
        if (list.users.length >= LIMITS.users) {
            setProblem('limit')
            field.current?.focus()

            return
        }
        // The server compares a guard's addresses with the person's verified email without case.
        if (list.users.some((each) => each.toLowerCase() === checked.data.toLowerCase())) {
            setProblem('already')
            field.current?.focus()

            return
        }
        setProblem(undefined)
        setAddress('')
        onChange({ ...list, users: [...list.users, checked.data] })
        field.current?.focus()
    }

    return (
        <div ref={box} className="contents">
            {rows.length > 0 && (
                <ul className="named">
                    {rows.map(({ key, name }, at) => (
                        <li key={`${key}-${name}`}>
                            <span>{key === 'groups' ? t('guards.named.theGroup', { name }) : name}</span>
                            <Button
                                variant="quiet"
                                size="s"
                                data-remove-name
                                aria-label={t(
                                    key === 'groups'
                                        ? 'guards.named.removeGroup'
                                        : 'guards.named.removePerson',
                                    { name }
                                )}
                                onClick={() => remove(at, key, name)}
                            >
                                {t('guards.named.remove')}
                            </Button>
                        </li>
                    ))}
                </ul>
            )}
            <form
                className="personadd"
                onSubmit={(event) => {
                    event.preventDefault()
                    add()
                }}
            >
                <label className="label" htmlFor={`${id}-person`}>
                    {t('guards.named.addPerson')}
                </label>
                <div className="personadd__row">
                    <input
                        ref={field}
                        className="input"
                        id={`${id}-person`}
                        aria-label={t(
                            what === 'run' ? 'guards.named.addPersonToRun' : 'guards.named.addPersonToApprove'
                        )}
                        aria-describedby={`${id}-person-help`}
                        autoComplete="off"
                        spellCheck={false}
                        inputMode="email"
                        placeholder="name@example.com"
                        value={address}
                        onChange={(event) => {
                            setAddress(event.target.value)
                            setProblem(undefined)
                        }}
                        onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing) return
                            if (event.key === 'Enter') {
                                event.preventDefault()
                                add()
                            }
                        }}
                    />
                    <Button size="s" type="submit">
                        {t('guards.named.add')}
                    </Button>
                </div>
                <p className="help" id={`${id}-person-help`}>
                    {t(what === 'run' ? 'guards.named.helpRun' : 'guards.named.helpApprove')}
                </p>
                {problem && (
                    <p className="fault fault--care" role="alert">
                        {t(
                            problem === 'email'
                                ? 'guards.named.email'
                                : problem === 'limit'
                                  ? 'guards.named.limit'
                                  : 'guards.named.already',
                            { count: LIMITS.users }
                        )}
                    </p>
                )}
            </form>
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
export function span(ms: number, t: TFunction<'build'>) {
    let left = ms
    const parts = UNITS.flatMap(([size, name]) => {
        const count = Math.floor(left / size)
        left -= count * size
        return count ? [t(`guards.span.${name}`, { count })] : []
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
    const { t } = useTranslation('build')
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
            {at < 0 && (
                <option value="written">{t('guards.written', { value: JSON.stringify(value) })}</option>
            )}
        </select>
    )
}

/** The places of `among` where a rule of the draft may do `outcome` to the action. */
function ruledIn(
    document: unknown,
    action: Item,
    outcome: 'warn' | 'requireApproval',
    among: ReadonlyArray<Environment | null>
) {
    const rules = member(document, 'rules')
    const asking = (isItemList(rules) ? rules : []).filter((rule) =>
        strings(member(rule.then, outcome)).includes(String(action.id))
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

const whereIs = (place: Environment | null, t: TFunction<'build'>) => place?.name ?? t('guards.without')
/** " on A and B", or nothing for a run without an environment. */
const among = (places: ReadonlyArray<Environment | null>, t: TFunction<'build'>) => {
    const names = places.flatMap((place) => (place ? [place.name] : []))

    return names.length ? t('guards.among', { places: joinAnd(names, t) }) : ''
}

function Approvals(part: Part & { document: unknown }) {
    const { t } = useTranslation('build')
    const { action, written, was, write, found, places, nowhere, document } = part
    const approvals = written.approvals
    if (approvals !== undefined && !isObject(approvals)) {
        return (
            <Unreadable what={t('guards.unreadable.approvals')} many found={found(['guards', 'approvals'])} />
        )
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
    const unset = nowhere ? t('guards.required.notSet') : t('guards.required.unset')

    const numbers = places.flatMap((each) => {
        const { required } = needed(each)
        const hours = required === 0 && member(each?.policies.businessHours, 'outside') === 'require_approval'
        // What is chosen here is said by the list itself.
        if (typeof own === 'number' && required <= own && !hours) return []
        const why =
            required === 0
                ? ''
                : (each?.policies.approvals.required ?? 0) === required
                  ? t('guards.required.env')
                  : t('guards.required.least')

        return [
            t('guards.required.line', {
                where: whereIs(each, t),
                count: required || t('guards.required.none'),
                why,
                hours: hours ? t('guards.required.hours') : ''
            })
        ]
    })
    const none = places.filter((place) => needed(place).required === 0)
    const ruled = ruledIn(document, action, 'requireApproval', none)
    if (ruled.length) {
        const where = among(ruled, t)
        numbers.push(where ? t('guards.required.ruleWhere', { where }) : t('guards.required.ruleNowhere'))
    }

    const selves = environments.flatMap((each) => {
        const kept = preventsSelfApproval(guarded, each)
        if (self === true || (self === false && !kept)) return []
        const why = each.protected
            ? t('guards.self.protected')
            : each.policies.approvals.preventSelfApproval
              ? t('guards.self.environment')
              : ''

        if (!kept) return [t('guards.self.can', { where: each.name })]
        if (self === false) return [t('guards.self.stillCannotWhy', { where: each.name, why })]

        return [t('guards.self.cannotWhy', { where: each.name, why })]
    })
    if (nowhere && self !== true) {
        selves.push(
            t(preventsSelfApproval(guarded, null) ? 'guards.self.whoeverCannot' : 'guards.self.whoeverCan')
        )
    }

    const lasting =
        counts === undefined
            ? places.flatMap((each) => {
                  const { durationMs } = needed(each)
                  return durationMs === null
                      ? []
                      : [t('guards.counts.line', { where: whereIs(each, t), span: span(durationMs, t) })]
              })
            : []
    const under = (key: string) => found(['guards', 'approvals', key])
    const apart = ['preventSelfApproval', 'expiresAfter']

    return (
        <>
            <HelpBox topic="action.guards.approvals" name={t('guards.required.label')}>
                <Held
                    label={t('guards.required.label')}
                    help={t('guards.required.help', { max: MAX_RUN_APPROVALS })}
                    found={found(['guards', 'approvals']).filter(
                        (issue) => !apart.includes(String(issue.at[4]))
                    )}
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
            </HelpBox>
            <div className="helppart" data-help="action.guards.approvals">
                <Held label={t('guards.self.label')} found={under('preventSelfApproval')} lines={selves}>
                    {(tied) => (
                        <Chosen
                            tied={tied}
                            value={self}
                            options={[
                                [undefined, unset],
                                [true, t('guards.self.yes')],
                                [false, t('guards.self.no')]
                            ]}
                            onChoose={(value) => set('preventSelfApproval', value)}
                        />
                    )}
                </Held>
                <Held
                    label={t('guards.counts.label')}
                    help={t('guards.counts.help')}
                    found={under('expiresAfter')}
                    lines={lasting}
                >
                    {(tied) => (
                        <input
                            {...tied}
                            className="input"
                            spellCheck={false}
                            // What is no text is shown as it is written; typing over it writes a text.
                            value={inBox(counts)}
                            onChange={(event) =>
                                set('expiresAfter', event.target.value || undefined, 'typing')
                            }
                        />
                    )}
                </Held>
            </div>
        </>
    )
}

const FREEZE_KEYS = {
    block: 'block',
    break_glass: 'breakGlass'
} as const satisfies Record<GuardFreeze, string>

/** How a press is confirmed: by a dialog or by typing, with a passkey, with a reason; and in a freeze. */
function Confirming(part: Part & { document: unknown }) {
    const { t } = useTranslation('build')
    const { action, written, was, write, found, places, nowhere, document } = part
    const reason = useId()
    const guarded = guardedAction(action)
    const unset = nowhere ? t('guards.required.notSet') : t('guards.required.unset')
    // What a rule that warns adds is said apart, as it goes by the release.
    const asked = (place: Environment | null) =>
        confirmationAsked(guarded, place, { visibility: 'available' }, '')
    // Left out where that says the same, unless the published action has it written.
    const keep = (part: string, value: unknown, byDefault: unknown) =>
        write(part, value === byDefault && member(was, part) === undefined ? undefined : value)
    const at = (part: string) => found(['guards', part])

    const confirms = places.flatMap((each) => {
        const kind = asked(each).confirm?.kind
        // What is chosen here is said by the list itself.
        if (written.confirm !== undefined && (kind ?? 'none') === written.confirm) return []
        const typed = each ? t('guards.confirm.typedName', { name: each.name }) : t('guards.confirm.typedTag')
        const words =
            kind === 'typed' ? typed : kind ? t('guards.confirm.dialogWord') : t('guards.confirm.noConfirm')
        const danger = kind === 'typed' && action.style === 'danger'
        const why = each?.protected
            ? `${t('guards.confirm.protected')}${danger ? t('guards.confirm.danger') : ''}`
            : ''

        return [t('guards.confirm.line', { where: whereIs(each, t), words, why })]
    })
    const untyped = places.filter((place) => asked(place).confirm?.kind !== 'typed')
    const warned = ruledIn(document, action, 'warn', untyped)
    if (warned.length) confirms.push(t('guards.confirm.rule', { where: among(warned, t) }))

    const passkeys = places.flatMap((each) => {
        const needs = needsStepUp(guarded, each)
        if (written.stepUp === true || (written.stepUp === false && !needs)) return []
        if (!needs) return [t('guards.passkey.notAsked', { where: whereIs(each, t) })]
        const why = each?.protected ? t('guards.passkey.protected') : t('guards.passkey.environment')

        return [
            t(written.stepUp === false ? 'guards.passkey.stillAsked' : 'guards.passkey.asked', {
                where: whereIs(each, t),
                why
            })
        ]
    })

    const odd = written.reasonRequired !== undefined && typeof written.reasonRequired !== 'boolean'
    const reasons = [
        ...(odd ? [t('guards.reason.written', { value: JSON.stringify(written.reasonRequired) })] : []),
        ...(guarded.guards.reasonRequired
            ? []
            : places
                  .filter((each) => asked(each).reasonRequired)
                  .map((each) => t('guards.reason.anyway', { where: whereIs(each, t) })))
    ]

    const problems = at('reasonRequired')
    const tied = [...(reasons.length ? [reason] : []), ...messageIds(`${reason}-found`, problems)]

    return (
        <>
            <HelpBox topic="action.guards.confirm" name={t('guards.confirm.label')}>
                <Held label={t('guards.confirm.label')} found={at('confirm')} lines={confirms}>
                    {(tied) => (
                        <Chosen
                            tied={tied}
                            value={written.confirm}
                            options={[
                                [undefined, unset],
                                ...CONFIRM_LEVELS.map((level) => {
                                    const words =
                                        level === 'typed' && nowhere
                                            ? t('guards.confirm.typedNowhere')
                                            : t(`guards.confirm.${level}`)

                                    return [level, words] as const
                                })
                            ]}
                            onChoose={(value) => write('confirm', value)}
                        />
                    )}
                </Held>
            </HelpBox>
            <Held label={t('guards.passkey.label')} found={at('stepUp')} lines={passkeys}>
                {(tied) => (
                    <Chosen
                        tied={tied}
                        value={written.stepUp}
                        options={[
                            [undefined, unset],
                            [true, t('guards.passkey.yes')],
                            [false, nowhere ? t('guards.passkey.no') : t('guards.passkey.noUnless')]
                        ]}
                        onChoose={(value) => write('stepUp', value)}
                    />
                )}
            </Held>
            <div className="control">
                <label className="check">
                    <input
                        type="checkbox"
                        checked={guarded.guards.reasonRequired}
                        aria-invalid={problems.some(({ severity }) => severity === 'error') || undefined}
                        aria-describedby={tied.join(' ') || undefined}
                        onChange={(event) => keep('reasonRequired', event.target.checked, false)}
                    />
                    {t('guards.reason.label')}
                </label>
                <Holds id={reason} lines={reasons} />
                {problems.length > 0 && <Problems id={`${reason}-found`} found={problems} />}
            </div>
            <Held
                label={t('guards.freeze.label')}
                help={t('guards.freeze.help')}
                found={at('freeze')}
                lines={[]}
            >
                {(tied) => (
                    <Chosen
                        tied={tied}
                        value={written.freeze === undefined ? 'block' : written.freeze}
                        options={GUARD_FREEZE.map(
                            (freeze) => [freeze, t(`guards.freeze.${FREEZE_KEYS[freeze]}`)] as const
                        )}
                        onChoose={(value) => keep('freeze', value, 'block')}
                    />
                )}
            </Held>
        </>
    )
}

/** A part the draft holds as something this cannot show: it is left, and named. */
export function Unreadable({
    what,
    many = false,
    found = []
}: {
    what: string
    /** Whether the part is spoken of in the plural. */
    many?: boolean
    found?: readonly Located[]
}) {
    const { t } = useTranslation('build')

    return (
        <div>
            <p className="soft">
                <Trans i18nKey="guards.unreadable.notShown" ns="build" values={{ what: <>{what}</> }} />{' '}
                {t(many ? 'guards.unreadable.leftMany' : 'guards.unreadable.leftOne')}
            </p>
            {/* A narrow screen lists them above, with all that the form draws. */}
            {found.length > 0 && (
                <div className="edits">
                    <Problems found={found} />
                </div>
            )}
        </div>
    )
}
