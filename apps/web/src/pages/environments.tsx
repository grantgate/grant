// SPDX-License-Identifier: Apache-2.0
// The places a project's releases go to, in the order they get there (04 §7): how each one opens, and which
// actions run there.

import { ShieldIcon } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { actionsOf, strings } from '../action-facts.ts'
import { isItemList, keyOf, member } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import {
    colorOf,
    environmentItems,
    type Item,
    knownColor,
    opensWith,
    orderedEnvironments,
    textOf
} from '../environment-facts.ts'
import { type Builder, useBuilder } from './configure.tsx'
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
    const { document: draft, issues } = builder
    const items = environmentItems(draft)
    const shown = orderedEnvironments(draft)
    // Written as something else, on the JSON page: not to be shown as none.
    const written = member(draft, 'environments')
    const unreadable = written !== undefined && !isItemList(written)
    const guardrails = useGuardrails(builder)
    const whole = issuesAt(issues, ['environments']).filter((issue) => issue.at.length === 1)
    const rails = guardrails.data

    return (
        <div className="space-y-4">
            <h1 className="title">{t('environments.title')}</h1>
            <p className="lede">{t('environments.lede')}</p>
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
                </div>
            ) : (
                <ol className="envs">
                    {shown.map((environment) => (
                        <Row
                            key={keyOf(environment)}
                            builder={builder}
                            environment={environment}
                            list={items}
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
        </div>
    )
}

function Row({ builder, environment, list }: { builder: Builder; environment: Item; list: readonly Item[] }) {
    const { t } = useTranslation('build')
    const { document: draft, issues } = builder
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
            </div>
            <div className="envbig__says">
                <Opens environment={environment} />
                <div className="facts-line">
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
        </li>
    )
}

/** How it opens, in words, by the rules the server judges a run by. */
function Opens({ environment }: { environment: Item }) {
    const { t } = useTranslation('build')
    const { approvals, passkey, weekly, dates, hours } = opensWith(environment)

    return (
        <p className="envbig__sentence">
            {approvals
                ? t('environments.opens.approvals', { count: approvals })
                : t('environments.opens.nobody')}{' '}
            {passkey && `${t('environments.opens.passkey')} `}
            {environment.protected === true && `${t('environments.opens.protected')} `}
            {weekly > 0 && `${t('environments.opens.weekly', { count: weekly })} `}
            {dates > 0 && `${t('environments.opens.dates', { count: dates })} `}
            {hours === 'closed' && t('environments.opens.hoursClosed')}
            {hours === 'approval' && t('environments.opens.hoursApproval')}
            {!hours && !weekly && !dates && t('environments.opens.anyTime')}
        </p>
    )
}
