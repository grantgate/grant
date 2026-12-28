// SPDX-License-Identifier: Apache-2.0
// Lock (04 §10.8): which runs may go on while a run of the action does (10 §15), and whether it can be run
// again on a release.

import { LOCK_SCOPES, type LockScope, RERUN_POLICIES, type RerunPolicy } from '@grantgate/config-model'
import { type ReactNode, useId } from 'react'
import { actionsOf, capital, listed } from '../action-facts.ts'
import { LOCKS } from '../action-sections.ts'
import { isObject, keyOf, member, type Step } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import type { SectionForm } from './action-basics.tsx'
import { Unreadable } from './action-guards.tsx'
import { Labelled } from './labelled.tsx'
import { messageIds, Problems } from './problems.tsx'

type Item = Record<string, unknown>

/** What each lock lets by, as `runLocks` has it. */
const SCOPES: Record<LockScope, string> = {
    release:
        'While it runs, this action, or another in its group, cannot run for the same release, in any environment. A run that holds a whole environment holds it back there.',
    release_environment:
        'While it runs, this action, or another in its group, cannot run for the same release in the same environment; in another environment it can. A run that holds a whole environment holds it back there.',
    environment:
        'While it runs, nothing else that holds a lock runs there, whatever the action or release. A group is not used.',
    none: 'It holds nothing back and any number can run at once, even beside a run that holds its environment. “Running it again” below still says when another run can start for one release in one environment.'
}
const AGAIN: Record<RerunPolicy, readonly [name: string, what: string]> = {
    after_failure: ['Only after a failure', 'Not while one is under way, nor once the last one succeeded.'],
    never_after_success: [
        'Never after a success',
        'Not once any run of this action has succeeded for the release there.'
    ],
    always: ['Any number of times', 'Whatever came of the runs before.']
}

/** What holds: a null that is written is no default, and is shown as what it is. */
const holding = (value: unknown, byDefault: string) => (value === undefined ? byDefault : value)
/** The lock scope of an action as it holds. */
const scopeOf = (lock: unknown) => holding(member(lock, 'scope'), 'release_environment')

/** Whether the lock can be shown field by field: not one the JSON page has left as something else. */
const shown = (lock: unknown) => lock === undefined || isObject(lock)

export function saidByLock(path: readonly Step[], _: string, action: Record<string, unknown>) {
    const [field, part] = path
    if (field !== 'lock') return field === 'rerun'

    // What cannot be shown is said with the words that stand for it.
    return !shown(action.lock) || part === 'scope' || part === 'group'
}

export function LockSection({ action, document, published, canEdit, found, put }: SectionForm) {
    const live = actionsOf(published).find((each) => each.id === action.id)
    const was = member(live, 'lock')
    const lock = action.lock
    // Left out where that says the same, unless the published action has it written.
    const kept = (value: string, byDefault: string, before: unknown) =>
        value === byDefault && before === undefined ? undefined : value
    const setLock = (key: string, value: unknown, kind: 'typing' | 'choice') => {
        const left = Object.keys(isObject(lock) ? lock : {}).filter((each) => each !== key)
        // A lock with nothing left in it is taken out, unless it is published so.
        const empty = value === undefined && !left.length && !(isObject(was) && !Object.keys(was).length)
        put(empty ? ['lock'] : ['lock', key], value, kind)
    }

    return (
        <fieldset className="actform edits" disabled={!canEdit}>
            {shown(lock) ? (
                <>
                    <Ways
                        legend="What runs at once"
                        name="scope"
                        options={LOCK_SCOPES.map((scope) => [scope, capital(LOCKS[scope]), SCOPES[scope]])}
                        chosen={scopeOf(lock)}
                        onChoose={(value) =>
                            setLock(
                                'scope',
                                kept(value, 'release_environment', member(was, 'scope')),
                                'choice'
                            )
                        }
                        found={found(['lock', 'scope'])}
                    />
                    <Group
                        action={action}
                        document={document}
                        found={found(['lock', 'group'])}
                        onChange={(value) => setLock('group', value, 'typing')}
                    />
                </>
            ) : (
                <Unreadable what="The lock is" found={found(['lock'])} />
            )}
            <Ways
                legend="Running it again"
                name="rerun"
                help="Judged for each release in each environment. A release announced again with changes is judged afresh."
                options={RERUN_POLICIES.map((policy) => [policy, ...AGAIN[policy]])}
                chosen={holding(action.rerun, 'after_failure')}
                onChoose={(value) =>
                    put(['rerun'], kept(value, 'after_failure', member(live, 'rerun')), 'choice')
                }
                found={found(['rerun'])}
            />
        </fieldset>
    )
}

/** One of a few, each with what it means under it. */
function Ways({
    legend,
    name,
    help,
    options,
    chosen,
    onChoose,
    found
}: {
    legend: string
    name: string
    help?: ReactNode
    options: ReadonlyArray<readonly [value: string, name: string, what: string]>
    chosen: unknown
    onChoose: (value: string) => void
    found: readonly Located[]
}) {
    const id = useId()

    return (
        <fieldset className="control" aria-describedby={messageIds(id, found).join(' ') || undefined}>
            <legend className="label">{legend}</legend>
            {help && <p className="help">{help}</p>}
            {options.map(([value, words, what]) => (
                <div key={value}>
                    <label className="check">
                        <input
                            type="radio"
                            name={`${id}-${name}`}
                            checked={chosen === value}
                            aria-describedby={`${id}-${value}`}
                            onChange={() => onChoose(value)}
                        />
                        {words}
                    </label>
                    <p className="help" id={`${id}-${value}`}>
                        {what}
                    </p>
                </div>
            ))}
            {!options.some(([value]) => value === chosen) && (
                <p className="help">Written as {JSON.stringify(chosen)}, which is none of these.</p>
            )}
            {found.length > 0 && <Problems id={id} found={found} />}
        </fieldset>
    )
}

/** Whether an action with this lock takes the lock of its group: not one of a whole environment, or none. */
const grouped = (lock: unknown) => !['environment', 'none'].includes(String(scopeOf(lock)))

function Group({
    action,
    document,
    found,
    onChange
}: {
    action: SectionForm['action']
    document: unknown
    found: readonly Located[]
    onChange: (value: string | undefined) => void
}) {
    const id = useId()
    const group = member(action.lock, 'group')
    const others = actionsOf(document).filter((each) => keyOf(each) !== keyOf(action))
    const suggested = new Set(
        others.map((each) => member(each.lock, 'group')).filter((each) => typeof each === 'string' && each)
    )
    const alike = (each: Item) => scopeOf(each.lock) === scopeOf(action.lock)
    const names = (of: readonly Item[]) =>
        of.map((each) => String(each.label || each.id || 'an action without a name'))
    // Runs share a lock by the group written in both, where the two lock in the same way.
    const sharing = names(
        group ? others.filter((each) => member(each.lock, 'group') === group && alike(each)) : []
    )
    // The check asks more: an action without a group counts as one of the group named by its id.
    const counted = (each: Item) => member(each.lock, 'group') ?? each.id
    const own = counted(action)
    const apart = own ? others.filter((each) => counted(each) === own && !alike(each)) : []
    const byId = !group || apart.some((each) => member(each.lock, 'group') === undefined)
    const said = !grouped(action.lock)
        ? 'Not used with this lock.'
        : sharing.length
          ? `Shares its lock with: ${listed(sharing)}.`
          : group && !apart.length
            ? 'No other action is in this group.'
            : undefined
    // The check says this of the later action in the list only: said here where it says nothing.
    const mismatch = apart.length > 0 && !found.some(({ code }) => code === 'CFG-212')

    return (
        <Labelled
            label="Lock group"
            help="Actions in one group hold one another back, such as two that ship one app. Small letters, digits and hyphens."
            found={found}
        >
            {(tied) => (
                <>
                    <input
                        {...tied}
                        aria-describedby={[tied['aria-describedby'], said && `${id}-said`]
                            .filter(Boolean)
                            .join(' ')}
                        className="input"
                        list={`${id}-groups`}
                        spellCheck={false}
                        // What is no text is shown as it is written.
                        value={typeof group === 'string' ? group : (JSON.stringify(group) ?? '')}
                        onChange={(event) => onChange(event.target.value || undefined)}
                    />
                    <datalist id={`${id}-groups`}>
                        {[...suggested].map((each) => (
                            <option key={each as string} value={each as string} />
                        ))}
                    </datalist>
                    {said && (
                        <p className="help" id={`${id}-said`}>
                            {said}
                        </p>
                    )}
                    {mismatch && (
                        <p className="fault fault--care" role="status">
                            This action locks in another way than {listed(names(apart))}: actions in one group
                            have to lock in the same way.
                            {byId && ' An action without a group counts as a group named by its id.'}
                        </p>
                    )}
                </>
            )}
        </Labelled>
    )
}
