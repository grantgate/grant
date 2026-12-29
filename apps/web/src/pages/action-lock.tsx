// SPDX-License-Identifier: Apache-2.0
// Lock (04 §10.8): which runs may go on while a run of the action does (10 §15), and whether it can be run
// again on a release.

import { LOCK_SCOPES, type LockScope, RERUN_POLICIES, type RerunPolicy } from '@grantgate/config-model'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { actionsOf, capital } from '../action-facts.ts'
import { inBox } from '../action-sections.ts'
import { joinAnd } from '../builder-words.ts'
import { isObject, keyOf, member, type Step } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { HelpBox } from '../help-button.tsx'
import type { SectionForm } from './action-basics.tsx'
import { Unreadable } from './action-guards.tsx'
import { Labelled } from './labelled.tsx'
import { holding, kept, Ways } from './ways.tsx'

type Item = Record<string, unknown>

/** What each lock lets by, as `runLocks` has it. */
const SCOPES = {
    release: 'lock.release',
    release_environment: 'lock.releaseEnvironment',
    environment: 'lock.environment',
    none: 'lock.none'
} as const satisfies Record<LockScope, string>
const AGAIN = {
    after_failure: ['lock.afterFailure', 'lock.afterFailureWhat'],
    never_after_success: ['lock.neverAfterSuccess', 'lock.neverAfterSuccessWhat'],
    always: ['lock.always', 'lock.alwaysWhat']
} as const satisfies Record<RerunPolicy, readonly [string, string]>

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
    const { t } = useTranslation('build')
    const live = actionsOf(published).find((each) => each.id === action.id)
    const was = member(live, 'lock')
    const lock = action.lock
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
                        legend={t('lock.atOnce')}
                        name="scope"
                        options={LOCK_SCOPES.map((scope) => [
                            scope,
                            capital(t(`action.line.lockWord.${scope}`)),
                            t(SCOPES[scope])
                        ])}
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
                <Unreadable what={t('lock.unreadable')} found={found(['lock'])} />
            )}
            <HelpBox topic="action.rerun" name={t('lock.again')}>
                <Ways
                    legend={t('lock.again')}
                    name="rerun"
                    help={t('lock.againHelp')}
                    options={RERUN_POLICIES.map((policy) => [
                        policy,
                        t(AGAIN[policy][0]),
                        t(AGAIN[policy][1])
                    ])}
                    chosen={holding(action.rerun, 'after_failure')}
                    onChoose={(value) =>
                        put(['rerun'], kept(value, 'after_failure', member(live, 'rerun')), 'choice')
                    }
                    found={found(['rerun'])}
                />
            </HelpBox>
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
    const { t } = useTranslation('build')
    const id = useId()
    const group = member(action.lock, 'group')
    const others = actionsOf(document).filter((each) => keyOf(each) !== keyOf(action))
    const suggested = new Set(
        others.map((each) => member(each.lock, 'group')).filter((each) => typeof each === 'string' && each)
    )
    const alike = (each: Item) => scopeOf(each.lock) === scopeOf(action.lock)
    const names = (of: readonly Item[]) =>
        of.map((each) => String(each.label || each.id || t('lock.unnamedAction')))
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
        ? t('lock.notUsed')
        : sharing.length
          ? t('lock.shares', { names: joinAnd(sharing, t) })
          : group && !apart.length
            ? t('lock.noOther')
            : undefined
    // The check says this of the later action in the list only: said here where it says nothing.
    const mismatch = apart.length > 0 && !found.some(({ code }) => code === 'CFG-212')

    return (
        <Labelled label={t('lock.group')} help={t('lock.groupHelp')} found={found}>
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
                        value={inBox(group)}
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
                            {t('lock.mismatch', { names: joinAnd(names(apart), t) })}
                            {byId && t('lock.byId')}
                        </p>
                    )}
                </>
            )}
        </Labelled>
    )
}
