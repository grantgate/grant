// SPDX-License-Identifier: Apache-2.0
// The places a project's releases go to, in the order they get there (04 §7): how each one opens, which
// actions run there, and the way to add, name, protect and reorder them.

import { LIMITS } from '@grantgate/config-model'
import { Button, ErrorIcon, PlusIcon, ShieldIcon } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { actionsOf, strings } from '../action-facts.ts'
import { isItemList, keyOf, member, type Path } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import type { DraftWord } from '../draft-saver.ts'
import {
    colorOf,
    environmentItems,
    type Item,
    knownColor,
    movedEnvironments,
    newEnvironment,
    opensWith,
    orderedEnvironments,
    PRESET_ENVIRONMENTS,
    switchedBack,
    textOf,
    withProtection
} from '../environment-facts.ts'
import { inZone, weeklyWords } from '../freeze-words.ts'
import { HelpButton } from '../help-button.tsx'
import { useLocale } from '../i18n.ts'
import { type Builder, useBuilder } from './configure.tsx'
import { EnvironmentName, type Named } from './environment-name.tsx'
import { EnvironmentPolicies } from './environment-policies.tsx'
import { RemoveEnvironment } from './environment-remove.tsx'
import { OrderButtons, useOrder } from './order-buttons.tsx'
import { Problems } from './problems.tsx'

/** What the organization holds every project to, as the server says it. */
function useGuardrails({ client, organization, project }: Builder) {
    return useQuery({
        queryKey: ['guardrails', organization, project],
        queryFn: () => client.guardrails(project)
    })
}

export function ProjectEnvironments() {
    const { t } = useTranslation('build')
    const builder = useBuilder()
    const { document: draft, published, canEdit, edit, issues } = builder
    const items = environmentItems(draft)
    const shown = orderedEnvironments(draft)
    // Written as something else, on the JSON page: shown as none, a new one would take its place.
    const written = member(draft, 'environments')
    const unreadable = written !== undefined && !isItemList(written)
    const [naming, setNaming] = useState<string | 'new' | null>(null)
    const [removing, setRemoving] = useState<string | null>(null)
    const [opened, setOpened] = useState<string | null>(null)
    const [refused, setRefused] = useState<DraftWord | undefined>()
    const list = useRef<HTMLOListElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    const order = useOrder(list)
    // What each press of the Protected switch made of what, while the page is open, for the way back.
    const flipped = useRef(new Map<string, { before: Item; after: Item }>())
    const guardrails = useGuardrails(builder)
    const called = (each: Item) => textOf(each.name) || textOf(each.id) || t('environments.unnamed')

    /** Why the draft did not take it, if it did not; said above the list. */
    const change = (path: Path, value: unknown) => {
        const no = edit(path, value, 'choice')
        setRefused(no)

        return no
    }
    const move = (key: string, way: -1 | 1) => {
        const next = movedEnvironments(items, key, way)
        const at = shown.findIndex((each) => keyOf(each) === key)
        if (next && !change(['environments'], next))
            order.moved(key, way, called(shown[at] as Item), at + way + 1)
    }
    const others = (key: string | null) =>
        items.filter((each) => keyOf(each) !== key).map((each) => textOf(each.name))
    const addOne = ({ name, color }: Named) => {
        // What opened the dialog goes with the empty page: the keyboard is put on the heading.
        if (!items.length) order.focusNext(() => heading.current)

        return change(
            ['environments'],
            [...items, newEnvironment(name ?? '', color ?? 'gray', items, environmentItems(published))]
        )
    }
    const protect = (environment: Item, on: boolean) => {
        const key = keyOf(environment) as string
        const last = flipped.current.get(key)
        const was = environmentItems(published).find((each) => each.id === environment.id)
        const next =
            (last && switchedBack(last.before, last.after, environment, on)) ??
            withProtection(environment, was, on)
        if (!change(['environments', { key }], next))
            flipped.current.set(key, { before: environment, after: next })
    }
    const rename = (key: string, { name, color }: Named) => {
        const item = items.find((each) => keyOf(each) === key)
        if (!item) return undefined
        // Only what was changed is written.
        const next: Item = { ...item }
        if (name !== undefined && name !== item.name) next.name = name
        if (color && color !== colorOf(item, items)) next.color = color

        return change(['environments', { key }], next)
    }
    const preset = () => {
        order.focusNext(() => heading.current)
        change(
            ['environments'],
            PRESET_ENVIRONMENTS.map((each) => ({ ...each }))
        )
    }
    const remove = (key: string) => {
        const at = shown.findIndex((each) => keyOf(each) === key)
        // The remove button that is in its place then, or in the last one's; the heading where none is left.
        order.focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove]') ?? [])]
            return left[Math.min(at, left.length - 1)] ?? heading.current
        })
        change(['environments', { key }], undefined)
    }
    const doomed = items.find((each) => keyOf(each) === removing)
    const policied = items.find((each) => keyOf(each) === opened)
    const doomedName = naming && naming !== 'new' ? items.find((each) => keyOf(each) === naming) : undefined
    const full = items.length >= LIMITS.environments
    const add = canEdit && !unreadable && (
        <Button variant="main" className="edits" disabled={full} onClick={() => setNaming('new')}>
            <PlusIcon />
            {t('environments.add')}
        </Button>
    )
    const whole = issuesAt(issues, ['environments']).filter((issue) => issue.at.length === 1)
    const rails = guardrails.data

    return (
        <div className="space-y-4" data-help="environments">
            <div className="toolbar">
                <div className="helphead">
                    <h1 className="title" ref={heading} tabIndex={-1}>
                        {t('environments.title')}
                    </h1>
                    <HelpButton topic="environments" name={t('environments.title')} />
                </div>
                {add}
            </div>
            <p className="lede">{t('environments.lede')}</p>
            {canEdit && <p className="soft phone-only">{t('environments.phoneOnly')}</p>}
            {canEdit && full && (
                <p className="soft">{t('environments.full', { count: LIMITS.environments })}</p>
            )}
            {refused && (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{t(refused)}</span>
                </p>
            )}
            {whole.length > 0 && <Problems found={whole} />}
            {unreadable ? (
                <p className="soft">{t('environments.unreadable')}</p>
            ) : items.length === 0 ? (
                <div className="empty">
                    <span className="empty__line" aria-hidden="true">
                        <ShieldIcon />
                    </span>
                    <h2 className="h">{t('environments.none')}</h2>
                    <p>{t('environments.noneBody')}</p>
                    {canEdit && (
                        <>
                            <Button variant="main" className="edits" onClick={preset}>
                                {t('environments.preset')}
                            </Button>
                            <Button className="edits" onClick={() => setNaming('new')}>
                                {t('environments.add')}
                            </Button>
                        </>
                    )}
                </div>
            ) : (
                <ol className="envs" ref={list}>
                    {shown.map((environment, at) => (
                        <Row
                            key={keyOf(environment)}
                            builder={builder}
                            environment={environment}
                            list={items}
                            onName={() => setNaming(keyOf(environment) as string)}
                            onOpen={() => setOpened(keyOf(environment) as string)}
                            onProtect={(on) => protect(environment, on)}
                            buttons={
                                <>
                                    <OrderButtons
                                        name={called(environment)}
                                        first={at === 0}
                                        last={at === shown.length - 1}
                                        onMove={(way) => move(keyOf(environment) as string, way)}
                                    />
                                    <Button
                                        variant="quiet"
                                        size="s"
                                        data-remove
                                        aria-label={t('environments.removeNamed', {
                                            name: called(environment)
                                        })}
                                        onClick={() => setRemoving(keyOf(environment) as string)}
                                    >
                                        {t('environments.removeButton')}
                                    </Button>
                                </>
                            }
                        />
                    ))}
                </ol>
            )}
            {rails && rails.minApprovalsOnProtected > 0 && (
                <p className="held">
                    <ShieldIcon />
                    <span>{t('environments.rails.approvals', { count: rails.minApprovalsOnProtected })}</span>
                </p>
            )}
            {rails?.preventSelfApprovalOnProtected && (
                <p className="held">
                    <ShieldIcon />
                    <span>{t('environments.rails.self')}</span>
                </p>
            )}
            {rails?.requireApprovalForProtectedScope && (
                <p className="held">
                    <ShieldIcon />
                    <span>{t('environments.rails.changes')}</span>
                </p>
            )}
            {guardrails.isError && <p className="soft">{t('environments.rails.unread')}</p>}
            {!unreadable && items.length > 0 && <p className="soft">{t('environments.protectHint')}</p>}
            {order.status}
            {naming === 'new' && (
                <EnvironmentName
                    color={nextColor(items)}
                    others={others(null)}
                    canEdit={canEdit}
                    onSave={addOne}
                    onClose={() => setNaming(null)}
                />
            )}
            {doomedName && (
                <EnvironmentName
                    environment={doomedName}
                    color={colorOf(doomedName, items)}
                    others={others(naming)}
                    canEdit={canEdit}
                    found={issuesAt(issues, ['environments', { key: naming as string }, 'name'])}
                    onSave={(named) => rename(naming as string, named)}
                    onClose={() => setNaming(null)}
                />
            )}
            {policied && (
                <EnvironmentPolicies
                    builder={builder}
                    environment={policied}
                    name={called(policied)}
                    rails={rails}
                    onClose={() => setOpened(null)}
                />
            )}
            {doomed && (
                <RemoveEnvironment
                    builder={builder}
                    environment={doomed}
                    name={called(doomed)}
                    onClose={() => setRemoving(null)}
                    onRemove={() => {
                        setRemoving(null)
                        remove(removing as string)
                    }}
                />
            )}
        </div>
    )
}

/** The colour publishing would give one more at the end of the list. */
function nextColor(list: readonly Item[]) {
    const fresh = {}

    return colorOf(fresh, [...list, fresh])
}

function Row({
    builder,
    environment,
    list,
    buttons,
    onName,
    onOpen,
    onProtect
}: {
    builder: Builder
    environment: Item
    list: readonly Item[]
    buttons: ReactNode
    onName: () => void
    onOpen: () => void
    onProtect: (protect: boolean) => void
}) {
    const { t } = useTranslation('build')
    const { canEdit, document: draft, issues } = builder
    const key = keyOf(environment) as string
    const name = textOf(environment.name) || textOf(environment.id) || t('environments.unnamed')
    const color = colorOf(environment, list)
    const known = knownColor(color)
    const guarded = environment.protected === true
    const found = issuesAt(issues, ['environments', { key }])
    const users = actionsOf(draft).filter((action) =>
        strings(member(action.availability, 'environments')).includes(textOf(environment.id))
    )

    return (
        <li data-key={key} className="envbig" data-place={known}>
            <div className="envbig__name field">
                <h2 className="envbig__title">
                    <span>{name}</span>
                    {guarded && <ShieldIcon />}
                    {guarded && <span className="sr-only"> ({t('environments.protected')})</span>}
                </h2>
                <p className="envbig__color">
                    {known ? t(`environments.color.${known}`) : t('environments.color.written', { color })}
                </p>
                {canEdit && (
                    <button
                        type="button"
                        className="envbig__rename edits"
                        aria-label={t('environments.renameNamed', { name })}
                        onClick={onName}
                    >
                        {t('environments.rename')}
                    </button>
                )}
            </div>
            <div className="envbig__says">
                <Opens
                    environment={environment}
                    zone={textOf(member(member(draft, 'project'), 'timezone')) || 'UTC'}
                />
                <p>
                    <Button
                        size="s"
                        className="edits"
                        aria-label={t('environments.openNamed', { name })}
                        onClick={onOpen}
                    >
                        {t('environments.open')}
                    </Button>
                </p>
                <div className="facts-line">
                    <label className="switch edits" data-help="environment.protected">
                        <input
                            type="checkbox"
                            role="switch"
                            aria-checked={guarded}
                            checked={guarded}
                            disabled={!canEdit}
                            aria-label={t('environments.protectedNamed', { name })}
                            onChange={(event) => onProtect(event.target.checked)}
                        />
                        <span>{t('environments.protectedSwitch')}</span>
                    </label>
                    {users.length === 0 ? (
                        <span>{t('environments.noActions')}</span>
                    ) : (
                        <details className="envbig__uses">
                            <summary>{t('environments.actions', { count: users.length })}</summary>
                            <ul>
                                {users.map((action) => (
                                    <li key={keyOf(action)}>
                                        {typeof action.id === 'string' && action.id !== '' ? (
                                            <Link
                                                to="/projects/$project/configure/actions/$action"
                                                params={{ project: builder.project, action: action.id }}
                                                className="underline"
                                            >
                                                {textOf(action.label) || action.id}
                                            </Link>
                                        ) : (
                                            textOf(action.label) || t('actions.unnamed')
                                        )}
                                    </li>
                                ))}
                            </ul>
                        </details>
                    )}
                </div>
                {found.length > 0 && <Problems found={found} />}
            </div>
            {canEdit && <span className="envbig__do edits">{buttons}</span>}
        </li>
    )
}

/** How it opens, in words, by the rules the server judges a run by. */
function Opens({ environment, zone }: { environment: Item; zone: string }) {
    const { t } = useTranslation('build')
    const locale = useLocale()
    const { approvals, passkey, weekly, dates, hours } = opensWith(environment)
    // Three in words are read; more than that are counted.
    const said = weekly.flatMap(({ words, zone }) => (words ? [{ words, zone }] : [])).slice(0, 3)
    const unsaid = weekly.length - said.length
    const counted = said.length ? 'environments.opens.weeklyMore' : 'environments.opens.weekly'

    return (
        <p className="envbig__sentence">
            {approvals
                ? t('environments.opens.approvals', { count: approvals })
                : t('environments.opens.nobody')}{' '}
            {passkey && `${t('environments.opens.passkey')} `}
            {environment.protected === true && `${t('environments.opens.protected')} `}
            {said.map(
                (window) =>
                    `${t('environments.opens.frozen', {
                        when: inZone(weeklyWords(window.words, t, locale), window.zone, zone, t)
                    })} `
            )}
            {unsaid > 0 && `${t(counted, { count: unsaid })} `}
            {dates > 0 && `${t('environments.opens.dates', { count: dates })} `}
            {hours === 'closed' && t('environments.opens.hoursClosed')}
            {hours === 'approval' && t('environments.opens.hoursApproval')}
            {!hours && !weekly.length && !dates && t('environments.opens.anyTime')}
        </p>
    )
}
