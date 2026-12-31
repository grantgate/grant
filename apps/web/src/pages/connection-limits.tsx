// SPDX-License-Identifier: Apache-2.0
// Who may use a connection: every project or chosen ones, and whether its actions are sent only to protected
// environments. Saved apart from the connection's settings and secrets.

import { Button } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useBlocker } from '@tanstack/react-router'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, type ConnectionView, type ConnectionWrite } from '../api.ts'
import { type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'

/** A list longer than this is searched. */
const SEARCHED_PAST = 8

interface Limits {
    projectIds: string[] | null
    protectedOnly: boolean
}

/** As the form holds them: the ticks stay while every project is chosen, to come back to. */
interface Choices {
    every: boolean
    ticked: string[]
    protectedOnly: boolean
}

const limitsOf = (view: ConnectionView): Limits => ({
    projectIds: view.projectIds ?? null,
    protectedOnly: view.protectedOnly
})
const choicesOf = ({ projectIds, protectedOnly }: Limits): Choices => ({
    every: projectIds === null,
    ticked: projectIds ?? [],
    protectedOnly
})
const chosenBy = ({ every, ticked, protectedOnly }: Choices): Limits => ({
    projectIds: every ? null : ticked,
    protectedOnly
})

const sameList = (a: string[] | null, b: string[] | null) =>
    a === null || b === null ? a === b : a.length === b.length && a.every((id) => b.includes(id))
const sameLimits = (a: Limits, b: Limits) =>
    a.protectedOnly === b.protectedOnly && sameList(a.projectIds, b.projectIds)

/** What every member is told: whether it is limited, not to whom. */
export function ConnectionLimitsNow({ view }: { view: ConnectionView }) {
    const { t } = useTranslation('operate')

    return (
        <section className="space-y-2">
            <h2 className="h">{t('connections.limits.title')}</h2>
            <p>{t(view.everyProject ? 'connections.limits.nowEvery' : 'connections.limits.nowSome')}</p>
            <p>{t(view.protectedOnly ? 'connections.limits.nowProtected' : 'connections.limits.nowAny')}</p>
        </section>
    )
}

export function ConnectionLimits({
    view,
    organization,
    viewer,
    cacheKey
}: {
    view: ConnectionView
    organization: PinnedOrganization
    viewer: string
    cacheKey: readonly unknown[]
}) {
    const { t } = useTranslation('operate')
    const queryClient = useQueryClient()
    const { id: org, client, stopped } = organization
    const askAgain = useAskAgainWhenRefused()
    // What the choices were made from. A write that left the limits alone, of its name say, changes nothing
    // here; one that changed them is someone else's, and saving over it is refused.
    const [base, setBase] = useState(() => ({ rowVersion: view.rowVersion, limits: limitsOf(view) }))
    const [choices, setChoices] = useState(() => choicesOf(base.limits))
    const [busy, setBusy] = useState(false)
    const [confirming, setConfirming] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [saved, setSaved] = useState(false)
    const chosen = chosenBy(choices)
    const stored = limitsOf(view)
    const dirty = !sameLimits(chosen, base.limits)
    const moved = !sameLimits(stored, base.limits)
    const version = moved ? base.rowVersion : view.rowVersion
    const held = busy || confirming

    // With nothing chosen here, or the same as someone else saved, the page shows what is stored now.
    if (moved && (!dirty || sameLimits(chosen, stored))) {
        setBase({ rowVersion: view.rowVersion, limits: stored })
        setChoices(choicesOf(stored))
    }

    useBlocker({
        shouldBlockFn: () => dirty && !window.confirm(t('connections.limits.leave')),
        enableBeforeUnload: () => dirty
    })

    const change = (next: Partial<Choices>) => {
        setChoices((all) => ({ ...all, ...next }))
        setError(null)
        setSaved(false)
    }

    async function save() {
        if (!dirty) return

        setBusy(true)
        setError(null)
        setSaved(false)

        try {
            const write: ConnectionWrite = {
                ...(!sameList(chosen.projectIds, base.limits.projectIds) && {
                    projectIds: chosen.projectIds
                }),
                ...(chosen.protectedOnly !== base.limits.protectedOnly && {
                    protectedOnly: chosen.protectedOnly
                })
            }
            const updated = await client.updateConnection(view.id, version, write)

            // A read that started before the save must not put the old limits back.
            await queryClient.cancelQueries({ queryKey: cacheKey })
            queryClient.setQueryData(cacheKey, updated)
            setBase({ rowVersion: updated.rowVersion, limits: limitsOf(updated) })
            setChoices(choicesOf(limitsOf(updated)))
            setSaved(true)
            await queryClient.invalidateQueries({ queryKey: ['connections', org] })
        } catch (caught) {
            askAgain(caught)
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    return (
        <section className="space-y-3">
            <h2 className="h">{t('connections.limits.title')}</h2>
            {moved && dirty && (
                <p role="status" className="text-sm">
                    {t('connections.limits.changedElsewhere')}
                </p>
            )}
            <WhichProjects
                choices={choices}
                // An archived project that is listed stays, to be taken off.
                listed={base.limits.projectIds ?? []}
                organization={organization}
                disabled={held}
                onChange={change}
            />
            <Check
                type="checkbox"
                label={t('connections.limits.protected')}
                help={t('connections.limits.protectedHelp')}
                checked={choices.protectedOnly}
                disabled={held}
                onChange={() => change({ protectedOnly: !choices.protectedOnly })}
            />
            <p className="help">{t('connections.limits.loosening')}</p>
            <ErrorNote
                error={error}
                confirm={{
                    userId: viewer,
                    disabled: held,
                    begin: () => {
                        setConfirming(true)

                        return (confirmed) => {
                            setConfirming(false)
                            if (confirmed) void save()
                        }
                    }
                }}
            />
            {error instanceof ApiError && error.code === 'connection.changed' && (
                <p className="text-sm">{t('connections.reloadChange')}</p>
            )}
            <Button disabled={held || stopped} onClick={() => void save()}>
                {t('connections.limits.save')}
            </Button>
            {saved && <p role="status">{t('connections.limits.saved')}</p>}
        </section>
    )
}

/** A radio or a tick, with the sentence that says what it means tied to it. */
function Check({
    label,
    help,
    ...input
}: {
    type: 'radio' | 'checkbox'
    name?: string
    label: string
    help: string
    checked: boolean
    disabled: boolean
    onChange: () => void
}) {
    const id = useId()

    return (
        <div>
            <label className="check">
                <input {...input} aria-describedby={id} />
                {label}
            </label>
            <p className="help" id={id}>
                {help}
            </p>
        </div>
    )
}

function WhichProjects({
    choices,
    listed,
    organization,
    disabled,
    onChange
}: {
    choices: Choices
    listed: string[]
    organization: PinnedOrganization
    disabled: boolean
    onChange: (next: Partial<Choices>) => void
}) {
    const { t } = useTranslation('operate')
    const { id: org, client, stopped } = organization
    const name = useId()
    const [query, setQuery] = useState('')
    const projects = useQuery({
        queryKey: ['projects', org],
        queryFn: () => client.projects(),
        enabled: !stopped && !choices.every
    })
    const known = new Set(projects.data?.map((project) => project.id))
    const all = [
        ...(projects.data ?? []).filter((project) => !project.archived || listed.includes(project.id)),
        // Listed and not among them: shown by its id, so that it can be taken off.
        ...(projects.data ? listed.filter((id) => !known.has(id)) : []).map((id) => ({
            id,
            slug: id,
            name: id,
            archived: false
        }))
    ].sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug))
    const wanted = query.trim().toLocaleLowerCase()
    const shown = all.filter(
        (project) =>
            !wanted ||
            project.name.toLocaleLowerCase().includes(wanted) ||
            project.slug.toLocaleLowerCase().includes(wanted)
    )
    const toggle = (id: string) =>
        onChange({
            ticked: choices.ticked.includes(id)
                ? choices.ticked.filter((each) => each !== id)
                : [...choices.ticked, id]
        })

    return (
        <fieldset className="control">
            <legend className="label">{t('connections.limits.projects')}</legend>
            <Check
                type="radio"
                name={name}
                label={t('connections.limits.every')}
                help={t('connections.limits.everyHelp')}
                checked={choices.every}
                disabled={disabled}
                onChange={() => onChange({ every: true })}
            />
            <Check
                type="radio"
                name={name}
                label={t('connections.limits.chosen')}
                help={t('connections.limits.chosenHelp')}
                checked={!choices.every}
                disabled={disabled}
                onChange={() => onChange({ every: false })}
            />
            {!choices.every && (
                <div className="space-y-2 pl-6">
                    <ErrorNote error={projects.error} />
                    {projects.isPending && <p>{t('connections.loading')}</p>}
                    {all.length > SEARCHED_PAST && (
                        <div className="control">
                            <label className="label" htmlFor={`${name}-find`}>
                                {t('connections.limits.find')}
                            </label>
                            <input
                                id={`${name}-find`}
                                type="search"
                                className="input"
                                value={query}
                                onChange={(event) => setQuery(event.target.value)}
                            />
                        </div>
                    )}
                    <p role="status" className="sr-only">
                        {wanted ? t('connections.limits.found', { count: shown.length }) : ''}
                    </p>
                    <ul className="space-y-1">
                        {shown.map((project) => (
                            <li key={project.id}>
                                <label className="check">
                                    <input
                                        type="checkbox"
                                        checked={choices.ticked.includes(project.id)}
                                        disabled={disabled}
                                        onChange={() => toggle(project.id)}
                                    />
                                    <span>
                                        {project.name} <code>{project.slug}</code>
                                        {project.archived && ` (${t('connections.limits.archived')})`}
                                    </span>
                                </label>
                            </li>
                        ))}
                    </ul>
                    {projects.data && (
                        <p className="text-sm">
                            {t('connections.limits.ticked', { count: choices.ticked.length })}
                        </p>
                    )}
                </div>
            )}
        </fieldset>
    )
}
