// SPDX-License-Identifier: Apache-2.0
// A project's setup checklist (14 §7): what the server finds still to do, from what is stored now. Nothing is
// ticked here and nothing is written; the workflow files are read only when the person asks for them.

import { Stamp } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Api, SetupChecklistAnswer, SetupItem } from '../api.ts'
import { type PinnedOrganization, useAskAgainOnError, useAskAgainWhenRefused } from '../org-gate.tsx'
import {
    blocksCompletion,
    checklistFingerprint,
    completeLine,
    configurationLines,
    doneCount,
    itemLines,
    markOf,
    nameOf,
    refusedCount,
    setupNamesOf,
    stepLabel,
    workflowCheckable
} from '../setup-words.ts'
import { ErrorNote } from '../ui.tsx'

/** The ids of the page's own controls; nothing is found by words or class. */
export interface SetupControls {
    editor: string
    opener: string
    publish: string
    problems: string
    check: string
}

/** Whether the step names a connection that is missing or not working. */
function needsConnections(item: SetupItem): boolean {
    if (item.key === 'workflow') {
        return (
            item.facts?.problems.some(
                ({ reason }) => reason === 'no_connection' || reason === 'not_allowed'
            ) ?? false
        )
    }
    if (item.key === 'source' || item.key === 'first_action' || item.key === 'channels') {
        return (item.facts?.unhealthy.length ?? 0) > 0
    }

    return false
}

function ItemLabel({
    item,
    project,
    focusEditor,
    focusPublish
}: {
    item: SetupItem
    project: string
    focusEditor: () => void
    focusPublish: () => void
}) {
    const { t } = useTranslation('settings')

    if (item.key === 'source') {
        return (
            <button type="button" className="underline text-start" onClick={focusEditor}>
                {stepLabel(item.key, t)}
            </button>
        )
    }

    if (item.key === 'environments') {
        return (
            <Link to="/projects/$project/configure/environments" params={{ project }} className="underline">
                {stepLabel('environments', t)}
            </Link>
        )
    }

    if (item.key === 'channels') {
        return (
            <Link to="/projects/$project/configure/channels" params={{ project }} className="underline">
                {stepLabel('channels', t)}
            </Link>
        )
    }

    if (item.key === 'release_types') {
        // To the type that nothing brings a release into, where that is what is left to do.
        const type = item.facts?.withoutSource[0]

        return type ? (
            <Link
                to="/projects/$project/configure/release-types/$type"
                params={{ project, type }}
                className="underline"
            >
                {stepLabel('release_types', t)}
            </Link>
        ) : (
            <Link to="/projects/$project/configure/release-types" params={{ project }} className="underline">
                {stepLabel('release_types', t)}
            </Link>
        )
    }

    if (item.key === 'access') {
        const facts = item.facts
        const action = facts?.nobodyRuns[0] ?? facts?.tooFewApprovers[0]?.action

        return action ? (
            <Link
                to="/projects/$project/configure/actions/$action"
                params={{ project, action }}
                search={{ section: 'guards' }}
                className="underline"
            >
                {stepLabel('access', t)}
            </Link>
        ) : (
            <Link to="/projects/$project/configure/actions" params={{ project }} className="underline">
                {stepLabel('access', t)}
            </Link>
        )
    }

    if (item.key === 'publish') {
        return (
            <button type="button" className="underline text-start" onClick={focusPublish}>
                {stepLabel('publish', t)}
            </button>
        )
    }

    if (item.key === 'first_action' || item.key === 'workflow') {
        return (
            <Link to="/projects/$project/configure/actions" params={{ project }} className="underline">
                {stepLabel(item.key, t)}
            </Link>
        )
    }

    return (
        <Link to="/projects/$project/releases" params={{ project }} className="underline">
            {stepLabel('first_release', t)}
        </Link>
    )
}

const hiddenKey = (organization: string, project: string, viewer: string) =>
    `grant.setupChecklistHidden.${organization}.${project}.${viewer}`

export function SetupChecklist({
    project,
    organization,
    client,
    viewer,
    draft,
    published,
    controls,
    version,
    canManageAccess = false,
    hasProblems = true
}: {
    project: string
    organization: PinnedOrganization
    client: Api
    viewer: string
    /** The draft, for the names when the facts are of it. */
    draft?: unknown
    /** The published document, for the names when the facts are of it. */
    published?: unknown
    controls: SetupControls
    /** Which draft and published revision there are: a workflow answer is of one configuration. */
    version: string
    /** Whether the reader may see and change who holds roles here. */
    canManageAccess?: boolean
    /** Whether this page renders `controls.problems` for the checklist to point at. */
    hasProblems?: boolean
}) {
    const { t } = useTranslation('settings')
    const askAgain = useAskAgainWhenRefused()
    const checklist = useQuery({
        queryKey: ['setup-checklist', organization.id, project, viewer],
        queryFn: () => client.setupChecklist(project),
        enabled: !organization.stopped
    })
    useAskAgainOnError(checklist.error)
    const storageKey = hiddenKey(organization.id, project, viewer)
    const [hidden, setHidden] = useState(() => {
        try {
            return window.localStorage.getItem(storageKey) === '1'
        } catch {
            return false
        }
    })
    const [checking, setChecking] = useState(false)
    const [workflow, setWorkflow] = useState<{
        /** The configuration and steps this answer was made on. */
        read: string
        answer: SetupChecklistAnswer
    } | null>(null)
    const [workflowError, setWorkflowError] = useState<unknown>(null)

    async function checkWorkflow() {
        if (checking || !checklist.data) return

        setChecking(true)
        setWorkflowError(null)

        try {
            const read = checklistFingerprint(checklist.data, version)
            const checked = await client.setupChecklist(project, 'workflow')
            setWorkflow({ read, answer: checked })
        } catch (caught) {
            askAgain(caught)
            setWorkflowError(caught)
        } finally {
            setChecking(false)
        }
    }

    const hide = () => {
        setHidden(true)
        try {
            window.localStorage.setItem(storageKey, '1')
        } catch {
            // Storage is blocked: hiding lasts for this visit.
        }
    }

    const focusControl = (id: string) => {
        const control = window.document.getElementById(id) as (HTMLElement & { disabled?: boolean }) | null

        if (!control || control.disabled === true) return false
        control.focus()
        return window.document.activeElement === control
    }

    const focusEditor = () => {
        if (focusControl(controls.editor)) return
        focusControl(controls.opener)
    }

    const focusPublish = () => {
        if (focusControl(controls.publish)) return
        if (focusControl(controls.opener)) return
        focusControl(controls.editor)
    }

    const showProblems = () => {
        const list = window.document.getElementById(controls.problems)

        if (list) {
            list.tabIndex = -1
            list.scrollIntoView?.({ block: 'center' })
            list.focus()
            return
        }
        if (!focusControl(controls.check)) focusEditor()
    }

    if (checklist.isPending) {
        return (
            <section aria-label={t('checklist.aria')} className="space-y-2">
                <p>{t('checklist.loading')}</p>
            </section>
        )
    }

    if (checklist.isError) {
        return (
            <section aria-label={t('checklist.aria')} className="space-y-2">
                <ErrorNote error={checklist.error}>
                    <button type="button" className="underline" onClick={() => void checklist.refetch()}>
                        {t('checklist.tryAgain')}
                    </button>
                </ErrorNote>
            </section>
        )
    }

    const read = checklistFingerprint(checklist.data, version)
    const current = workflow !== null && workflow.read === read ? workflow.answer : null
    const moved = workflow !== null && workflow.read !== read
    const answer = current ?? checklist.data
    const { items, configuration } = answer
    const names = setupNamesOf(configuration.from === 'published' ? published : draft)
    const complete = items.length > 0 && items.every((item) => !blocksCompletion(item))
    const unknown = items.find((item) => item.state === 'not_known')
    const workflowItem = items.find((item) => item.key === 'workflow')
    // The one-line form claims what is true only when the configuration itself was read and checked.
    if (complete && configuration.checked && configuration.unreadable.length === 0) {
        if (hidden) return null

        return (
            <section aria-label={t('checklist.aria')} className="space-y-2">
                <div className="toolbar">
                    <p>{completeLine(unknown, t, names)}</p>
                    <div className="flex items-center gap-3">
                        {workflowCheckable(workflowItem) && (
                            <button
                                type="button"
                                className="underline"
                                disabled={checking || organization.stopped}
                                onClick={() => void checkWorkflow()}
                            >
                                {checking ? t('checklist.checkingWorkflow') : t('checklist.checkWorkflow')}
                            </button>
                        )}
                        <button type="button" className="underline" onClick={hide}>
                            {t('checklist.hide')}
                        </button>
                    </div>
                </div>
                {configurationLines(configuration, t).map((line) => (
                    <p key={line} className="help">
                        {line}
                    </p>
                ))}
                {moved && <p className="help">{t('checklist.changed')}</p>}
                {workflowError ? <ErrorNote error={workflowError} /> : null}
            </section>
        )
    }

    const done = doneCount(items)

    return (
        <section aria-label={t('checklist.aria')} className="space-y-3">
            <div className="toolbar">
                <div className="space-y-1">
                    <h2 className="h">{t('checklist.heading')}</h2>
                    <p className="help">{t('checklist.help')}</p>
                </div>
                <p className="help">{t('checklist.doneCount', { done, total: items.length })}</p>
            </div>
            {configurationLines(configuration, t).map((line) => (
                <p key={line} className="help">
                    {line}
                </p>
            ))}
            {moved && <p className="help">{t('checklist.changed')}</p>}
            <ul className="rows">
                {items.map((item) => {
                    const mark = markOf(item, t)
                    const refused = refusedCount(item)

                    return (
                        <li key={item.key}>
                            <div className="rows__main">
                                <span className="rows__name">
                                    <ItemLabel
                                        item={item}
                                        project={project}
                                        focusEditor={focusEditor}
                                        focusPublish={focusPublish}
                                    />
                                    {item.skippable && (
                                        <span className="soft">{t('checklist.optional')}</span>
                                    )}
                                </span>
                                {itemLines(item, names, t).map((line) => (
                                    <span key={line} className="rows__under">
                                        {line}
                                    </span>
                                ))}
                                {item.key === 'access' && canManageAccess && (
                                    <Link
                                        to="/projects/$project/access"
                                        params={{ project }}
                                        className="rows__under underline"
                                    >
                                        {t('checklist.accessPage')}
                                    </Link>
                                )}
                                {refused > 0 && hasProblems && (
                                    <button type="button" className="underline" onClick={showProblems}>
                                        {t('checklist.showProblems')}
                                    </button>
                                )}
                                {item.key === 'workflow' &&
                                    item.facts?.problems.map((problem) => (
                                        <span
                                            key={`${problem.action}:${problem.reason}`}
                                            className="rows__under"
                                        >
                                            <Link
                                                to="/projects/$project/configure/actions/$action"
                                                params={{ project, action: problem.action }}
                                                search={{ section: 'executor' }}
                                                className="underline"
                                            >
                                                {t('checklist.openWorkflow', {
                                                    action: nameOf(names.actions, problem.action)
                                                })}
                                            </Link>
                                        </span>
                                    ))}
                                {needsConnections(item) && (
                                    <Link to="/connections" className="underline">
                                        {t('checklist.connections')}
                                    </Link>
                                )}
                            </div>
                            <Stamp tone={mark.tone} glyph={mark.glyph}>
                                {mark.word}
                            </Stamp>
                            {item.key === 'workflow' &&
                                item.state !== 'done' &&
                                (item.facts?.count ?? 0) > 0 && (
                                    <button
                                        type="button"
                                        className="underline"
                                        disabled={checking || organization.stopped}
                                        onClick={() => void checkWorkflow()}
                                    >
                                        {checking
                                            ? t('checklist.checkingWorkflow')
                                            : t('checklist.checkWorkflow')}
                                    </button>
                                )}
                        </li>
                    )
                })}
            </ul>
            {workflowError ? <ErrorNote error={workflowError} /> : null}
        </section>
    )
}
