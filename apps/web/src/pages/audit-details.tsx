// SPDX-License-Identifier: Apache-2.0
// What lies under one audit row when it is opened: the exact time, who and what, where the server tells,
// the reason and the payload said as labelled values. What the page does not know of a payload is JSON.

import type { TFunction } from 'i18next'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { AuditItem } from '../api.ts'
import { actorName, orgRoleNode, rolesNode, subjectName, testOutcome } from '../audit-words.tsx'
import { timeText } from './shown.ts'

type AuditT = TFunction<'audit'>

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

const jsonNode = (value: unknown): ReactNode => <code>{JSON.stringify(value) ?? String(value)}</code>

/** A list of names as the page joins them. */
function listed(value: unknown, t: AuditT): ReactNode {
    const words = Array.isArray(value)
        ? value.filter(
              (each): each is string | number => typeof each === 'string' || typeof each === 'number'
          )
        : []
    if (!Array.isArray(value)) return jsonNode(value)
    if (!words.length) return <>{t('payload.none')}</>

    const said = words.map(String).join(t('list.separator'))

    return words.length > 1 ? (
        <>
            {words.slice(0, -1).map(String).join(t('list.separator'))}
            {t('list.and')}
            {String(words.at(-1))}
        </>
    ) : (
        <>{said}</>
    )
}

/** Who could use a connection: every project, or the ones listed by their slugs as they were then. */
function projectList(value: unknown, t: AuditT): ReactNode {
    if (value === null) return <>{t('payload.everyProject')}</>
    if (!Array.isArray(value)) return jsonNode(value)

    return listed(
        value.map((each) => (isRecord(each) ? (each.slug ?? each.id) : each)),
        t
    )
}

/** A limit, from and to; anything else is shown as JSON. */
function change(value: unknown, said: (side: unknown) => ReactNode, t: AuditT): ReactNode {
    if (!isRecord(value) || !('before' in value) || !('after' in value)) return jsonNode(value)

    return (
        <>
            {said(value.before)} {t('payload.became')} {said(value.after)}
        </>
    )
}

/** A change summary, where it is written as one; anything else is shown as JSON. */
function changeSummary(value: unknown, t: AuditT): ReactNode {
    if (!isRecord(value)) return jsonNode(value)
    const { added, removed, changed, touchesProtected } = value
    if (
        typeof added !== 'number' ||
        typeof removed !== 'number' ||
        typeof changed !== 'number' ||
        typeof touchesProtected !== 'boolean'
    ) {
        return jsonNode(value)
    }

    return (
        <>
            {t('summary.value', {
                added,
                removed,
                changed,
                protection: t(touchesProtected ? 'summary.protected' : 'summary.plain')
            })}
        </>
    )
}

function source(value: unknown, t: AuditT): ReactNode {
    if (typeof value === 'string') {
        return value === 'api' ? (
            <>{t('source.api')}</>
        ) : value === 'manual' ? (
            <>{t('source.manual')}</>
        ) : (
            <>{value}</>
        )
    }
    if (isRecord(value) && typeof value.number === 'number') {
        return <>{t('source.revision', { number: `#${value.number}` })}</>
    }

    return jsonNode(value)
}

/** The label of a payload field; one the page does not know is named as written. */
function payloadLabel(key: string, t: AuditT): ReactNode {
    switch (key) {
        case 'name':
            return t('payload.name')
        case 'kind':
            return t('payload.kind')
        case 'before':
            return t('payload.before')
        case 'after':
            return t('payload.after')
        case 'expiresAt':
            return t('payload.expiresAt')
        case 'scopes':
            return t('payload.scopes')
        case 'projectId':
            return t('payload.projectId')
        case 'connectionId':
        case 'connection':
            return t('payload.connectionId')
        case 'outcome':
            return t('payload.outcome')
        case 'mode':
            return t('payload.mode')
        case 'target':
            return t('payload.target')
        case 'secretsWritten':
            return t('payload.secretsWritten')
        case 'secretsRemoved':
            return t('payload.secretsRemoved')
        case 'summary':
            return t('payload.summary')
        case 'role':
            return t('payload.role')
        case 'number':
            return t('payload.number')
        case 'source':
            return t('payload.source')
        case 'repositories':
            return t('payload.repositories')
        case 'version':
            return t('payload.version')
        case 'fingerprint':
            return t('payload.fingerprint')
        case 'actionId':
            return t('payload.actionId')
        case 'environmentId':
            return t('payload.environmentId')
        case 'releaseTag':
            return t('payload.releaseTag')
        case 'rules':
            return t('payload.rules')
        case 'projects':
            return t('payload.projects')
        case 'protectedOnly':
            return t('payload.protectedOnly')
        case 'tag':
            return t('payload.tag')
        default:
            return <code>{key}</code>
    }
}

/**
 * The member actions of an organization record organization roles, where the project's actions record
 * project roles: the action tells the payload's before and after apart.
 */
const ORG_ROLE_ACTIONS = new Set(['org.member.removed', 'org.member.role_changed'])

/** The value of a payload field, where the page knows how to say it; else as JSON. */
function payloadValue(key: string, value: unknown, action: string, t: AuditT): ReactNode {
    switch (key) {
        case 'before':
        case 'after':
            return ORG_ROLE_ACTIONS.has(action) ? orgRoleNode(value, t) : rolesNode(value, t)
        case 'role':
            return orgRoleNode(value, t)
        case 'outcome':
            return action === 'channel.tested' ? testOutcome(value, t) : jsonNode(value)
        case 'scopes':
        case 'secretsWritten':
        case 'secretsRemoved':
        case 'rules':
            return listed(value, t)
        case 'summary':
            return changeSummary(value, t)
        case 'projects':
            return change(value, (side) => projectList(side, t), t)
        case 'protectedOnly':
            return change(value, (side) => t(side === true ? 'payload.on' : 'payload.off'), t)
        case 'source':
            return source(value, t)
        case 'expiresAt':
            return typeof value === 'string' ? (
                <time dateTime={value}>{timeText(value)}</time>
            ) : (
                jsonNode(value)
            )
        case 'name':
        case 'kind':
        case 'tag':
        case 'version':
        case 'fingerprint':
        case 'projectId':
        case 'actionId':
        case 'environmentId':
        case 'releaseTag':
        case 'connection':
        case 'mode':
        case 'target':
            return typeof value === 'string' || typeof value === 'number' ? (
                <>{String(value)}</>
            ) : (
                jsonNode(value)
            )
        case 'number':
            return typeof value === 'number' ? <>{value}</> : jsonNode(value)
        default:
            return jsonNode(value)
    }
}

export function AuditDetails({ item }: { item: AuditItem }) {
    const { t } = useTranslation('audit')
    const payload = item.payload
    const reason = typeof payload.reason === 'string' && payload.reason !== '' ? payload.reason : undefined
    const fields = Object.entries(payload).filter(
        ([key, value]) => key !== 'reason' || typeof value !== 'string'
    )

    return (
        <dl className="facts">
            <div>
                <dt>{t('details.when')}</dt>
                <dd>
                    <time dateTime={item.at}>{timeText(item.at)}</time>
                </dd>
            </div>
            <div>
                <dt>{t('details.actor')}</dt>
                <dd>
                    {actorName(item.actor, t)} <code>{`${item.actor.type}:${item.actor.id}`}</code>
                </dd>
            </div>
            <div>
                <dt>{t('details.subject')}</dt>
                <dd>
                    {subjectName(item, t)} <code>{`${item.subject.type}:${item.subject.id}`}</code>
                </dd>
            </div>
            {/* A project reader has neither field: no empty line stands for them. */}
            {item.ip !== undefined && (
                <div>
                    <dt>{t('details.address')}</dt>
                    <dd>{item.ip || t('details.notKnown')}</dd>
                </div>
            )}
            {item.userAgent !== undefined && (
                <div>
                    <dt>{t('details.browser')}</dt>
                    <dd>{item.userAgent || t('details.notKnown')}</dd>
                </div>
            )}
            {reason !== undefined && (
                <div>
                    <dt>{t('details.reason')}</dt>
                    <dd>{reason}</dd>
                </div>
            )}
            {fields.map(([key, value]) => (
                <div key={key}>
                    <dt>{payloadLabel(key, t)}</dt>
                    <dd>{payloadValue(key, value, item.action, t)}</dd>
                </div>
            ))}
        </dl>
    )
}
