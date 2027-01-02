// SPDX-License-Identifier: Apache-2.0
// What each audit action says, one whole sentence in both languages, and how the names in it are shown.
// Every name the server or a person wrote is put into a sentence as an element, so markup is shown as text.

import { AUDIT_ACTIONS, type AuditAction } from '@grantgate/config-model'
import { Link } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import type { ReactNode } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { ROLES } from './action-sentence.ts'
import type { AuditItem } from './api.ts'

/** The filters' groups of actions, in the order a person looks for them. */
export const AUDIT_GROUPS: ReadonlyArray<{
    key: 'setup' | 'configuration' | 'people' | 'connections' | 'runs' | 'releases'
    actions: readonly AuditAction[]
}> = [
    {
        key: 'setup',
        actions: [
            'setup.completed',
            'project.created',
            'project.renamed',
            'project.archived',
            'project.restored'
        ]
    },
    {
        key: 'configuration',
        actions: [
            'config.revision.submitted',
            'config.revision.approved',
            'config.revision.changes_requested',
            'config.revision.published',
            'config.revision.withdrawn',
            'config.revision.discarded',
            'config.revision.restored',
            'channel.tested'
        ]
    },
    {
        key: 'people',
        actions: [
            'project.role.changed',
            'org.member.invited',
            'org.member.invitation_withdrawn',
            'org.member.joined',
            'org.member.removed',
            'org.member.role_changed'
        ]
    },
    {
        key: 'connections',
        actions: [
            'connection.created',
            'connection.updated',
            'connection.limited',
            'connection.deleted',
            'secret.written',
            'secret.deleted',
            'token.created',
            'token.revoked',
            'legacy_shim.settings_saved',
            'legacy_shim.secret_written'
        ]
    },
    {
        key: 'runs',
        actions: [
            'run.started',
            'run.warning_acknowledged',
            'run.approved',
            'run.rejected',
            'run.cancelled',
            'run.finished'
        ]
    },
    { key: 'releases', actions: ['release.announced', 'release.reannounced'] }
]

/** The one sentence key of each action the server records. */
export const AUDIT_SENTENCE_KEYS = {
    'setup.completed': 'sentence.setupCompleted',
    'project.created': 'sentence.projectCreated',
    'project.renamed': 'sentence.projectRenamed',
    'project.archived': 'sentence.projectArchived',
    'project.restored': 'sentence.projectRestored',
    'config.revision.submitted': 'sentence.configSubmitted',
    'config.revision.approved': 'sentence.configApproved',
    'config.revision.changes_requested': 'sentence.configChangesRequested',
    'config.revision.published': 'sentence.configPublished',
    'config.revision.withdrawn': 'sentence.configWithdrawn',
    'config.revision.discarded': 'sentence.configDiscarded',
    'config.revision.restored': 'sentence.configRestored',
    'project.role.changed': 'sentence.roleChanged',
    'org.member.invited': 'sentence.memberInvited',
    'org.member.invitation_withdrawn': 'sentence.invitationWithdrawn',
    'org.member.joined': 'sentence.memberJoined',
    'org.member.removed': 'sentence.memberRemoved',
    'org.member.role_changed': 'sentence.memberRoleChanged',
    'connection.created': 'sentence.connectionCreated',
    'connection.updated': 'sentence.connectionUpdated',
    'connection.limited': 'sentence.connectionLimited',
    'connection.deleted': 'sentence.connectionDeleted',
    'secret.written': 'sentence.secretWritten',
    'secret.deleted': 'sentence.secretDeleted',
    'channel.tested': 'sentence.channelTested',
    'token.created': 'sentence.tokenCreated',
    'token.revoked': 'sentence.tokenRevoked',
    'legacy_shim.settings_saved': 'sentence.legacySettingsSaved',
    'legacy_shim.secret_written': 'sentence.legacySecretWritten',
    'run.started': 'sentence.runStarted',
    'run.warning_acknowledged': 'sentence.runWarningAcknowledged',
    'run.approved': 'sentence.runApproved',
    'run.rejected': 'sentence.runRejected',
    'run.cancelled': 'sentence.runCancelled',
    'run.finished': 'sentence.runFinished',
    'release.announced': 'sentence.releaseAnnounced',
    'release.reannounced': 'sentence.releaseReannounced'
} as const satisfies Record<AuditAction, string>

/** The filter's label for each action. */
export const AUDIT_ACTION_LABELS = {
    'setup.completed': 'actions.setupCompleted',
    'project.created': 'actions.projectCreated',
    'project.renamed': 'actions.projectRenamed',
    'project.archived': 'actions.projectArchived',
    'project.restored': 'actions.projectRestored',
    'config.revision.submitted': 'actions.configSubmitted',
    'config.revision.approved': 'actions.configApproved',
    'config.revision.changes_requested': 'actions.configChangesRequested',
    'config.revision.published': 'actions.configPublished',
    'config.revision.withdrawn': 'actions.configWithdrawn',
    'config.revision.discarded': 'actions.configDiscarded',
    'config.revision.restored': 'actions.configRestored',
    'project.role.changed': 'actions.roleChanged',
    'org.member.invited': 'actions.memberInvited',
    'org.member.invitation_withdrawn': 'actions.invitationWithdrawn',
    'org.member.joined': 'actions.memberJoined',
    'org.member.removed': 'actions.memberRemoved',
    'org.member.role_changed': 'actions.memberRoleChanged',
    'connection.created': 'actions.connectionCreated',
    'connection.updated': 'actions.connectionUpdated',
    'connection.limited': 'actions.connectionLimited',
    'connection.deleted': 'actions.connectionDeleted',
    'secret.written': 'actions.secretWritten',
    'secret.deleted': 'actions.secretDeleted',
    'channel.tested': 'actions.channelTested',
    'token.created': 'actions.tokenCreated',
    'token.revoked': 'actions.tokenRevoked',
    'legacy_shim.settings_saved': 'actions.legacySettingsSaved',
    'legacy_shim.secret_written': 'actions.legacySecretWritten',
    'run.started': 'actions.runStarted',
    'run.warning_acknowledged': 'actions.runWarningAcknowledged',
    'run.approved': 'actions.runApproved',
    'run.rejected': 'actions.runRejected',
    'run.cancelled': 'actions.runCancelled',
    'run.finished': 'actions.runFinished',
    'release.announced': 'actions.releaseAnnounced',
    'release.reannounced': 'actions.releaseReannounced'
} as const satisfies Record<AuditAction, string>

export type AuditSentenceKey = (typeof AUDIT_SENTENCE_KEYS)[AuditAction]
export type AuditActionLabelKey = (typeof AUDIT_ACTION_LABELS)[AuditAction]
export type RoleClearedKey = 'sentence.roleCleared'
export type MemberLeftKey = 'sentence.memberLeft'
type AuditT = TFunction<'audit'>

const known = new Set<string>(AUDIT_ACTIONS)

export const isAuditAction = (action: string): action is AuditAction => known.has(action)

export const sentenceKeyOf = (action: string): AuditSentenceKey | undefined =>
    isAuditAction(action) ? AUDIT_SENTENCE_KEYS[action] : undefined

/** The whole sentence of one item, where a member leaving by themselves is a sentence of its own too. */
export const sentenceKeyFor = (
    item: AuditItem
): AuditSentenceKey | RoleClearedKey | MemberLeftKey | undefined => {
    if (item.action === 'project.role.changed') {
        const after = item.payload.after
        const left = Array.isArray(after) ? after.filter((role) => typeof role === 'string') : []

        if (left.length === 0) return 'sentence.roleCleared'
    }

    if (
        item.action === 'org.member.removed' &&
        item.actor.type === item.subject.type &&
        item.actor.id === item.subject.id
    ) {
        return 'sentence.memberLeft'
    }

    return sentenceKeyOf(item.action)
}

export const actionLabelKey = (action: AuditAction): AuditActionLabelKey => AUDIT_ACTION_LABELS[action]

/** A project role's word, as the builder and this page say it. */
export const roleWord = (role: string): string =>
    Object.hasOwn(ROLES, role) ? ROLES[role as keyof typeof ROLES] : role

const ORG_ROLE_KEYS = {
    owner: 'roles.owner',
    admin: 'roles.admin',
    member: 'roles.member'
} as const

export const isOrgRole = (role: unknown): role is keyof typeof ORG_ROLE_KEYS =>
    typeof role === 'string' && Object.hasOwn(ORG_ROLE_KEYS, role)

const payloadText = (value: unknown): string | undefined =>
    typeof value === 'string' && value !== '' ? value : undefined

const payloadNumber = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined

const numberFromName = (name: string | undefined): number | undefined => {
    const found = /^#(\d+)$/.exec(name ?? '')

    return found ? Number(found[1]) : undefined
}

const runNumber = (item: AuditItem): number | undefined =>
    payloadNumber(item.payload.number) ?? numberFromName(item.subject.name)

/** What the actor is called in a sentence: never an empty place. */
export function actorName(actor: AuditItem['actor'], t: AuditT): ReactNode {
    const name = actor.name || ''

    switch (actor.type) {
        case 'user':
            return name ? <>{name}</> : <>{t('gone.user')}</>
        case 'system':
            return <>{t('actor.system')}</>
        case 'token':
            return name ? (
                <Trans i18nKey="actor.token" ns="audit" values={{ name: <>{name}</> }} />
            ) : (
                <>{t('actor.tokenGone')}</>
            )
        case 'connection':
            return name ? (
                <Trans i18nKey="actor.connection" ns="audit" values={{ name: <>{name}</> }} />
            ) : (
                <>{t('actor.connectionGone')}</>
            )
        // The server looks up no name for these: they are said without one, never as deleted.
        case 'run_token':
            return <>{t('actor.runToken')}</>
        case 'agent':
            return <>{t('actor.agent')}</>
        default:
            return name ? <>{name}</> : <>{t('actor.unknown')}</>
    }
}

/** The same words as a string, for a select's option and other places that take text. */
export function actorText(actor: AuditItem['actor'], t: AuditT): string {
    const name = actor.name || ''

    switch (actor.type) {
        case 'user':
            return name || t('gone.user')
        case 'system':
            return t('actor.system')
        case 'token':
            return name ? t('actor.token', { name }) : t('actor.tokenGone')
        case 'connection':
            return name ? t('actor.connection', { name }) : t('actor.connectionGone')
        case 'run_token':
            return t('actor.runToken')
        case 'agent':
            return t('actor.agent')
        default:
            return name || t('actor.unknown')
    }
}

/** A name the actor filter may be set by, clicking it in a sentence. */
export function ActorName({
    actor,
    onPick,
    t
}: {
    actor: AuditItem['actor']
    /** Offered where clicking a name narrows the list by that actor. */
    onPick?: (actor: AuditItem['actor']) => void
    t: AuditT
}) {
    const said = actorName(actor, t)
    if (!onPick || !actor.id) return <>{said}</>

    return (
        <button
            type="button"
            className="underline"
            title={t('filters.byActor')}
            onClick={() => onPick(actor)}
        >
            {said}
        </button>
    )
}

/** What a subject is called in details: a gone name says so, and its id stands beside it. */
export function subjectName(item: AuditItem, t: AuditT): ReactNode {
    const { action, payload, project, subject } = item
    const name = subject.name || ''

    switch (subject.type) {
        case 'user':
            return name ? <>{name}</> : <>{t('gone.user')}</>
        case 'project': {
            const called = project?.name || name
            return called ? <>{called}</> : <>{t('generic.project')}</>
        }
        case 'connection': {
            const called = name || payloadText(payload.name) || ''
            if (action === 'connection.deleted') {
                return called ? (
                    <Trans
                        i18nKey="named.deletedConnectionNamed"
                        ns="audit"
                        values={{ name: <>{called}</> }}
                    />
                ) : (
                    <>{t('named.deletedConnection')}</>
                )
            }
            return called ? (
                <Trans i18nKey="named.connection" ns="audit" values={{ name: <>{called}</> }} />
            ) : (
                <>{t('generic.connection')}</>
            )
        }
        case 'token':
            return name ? (
                <Trans i18nKey="named.token" ns="audit" values={{ name: <>{name}</> }} />
            ) : (
                <>{t('generic.token')}</>
            )
        case 'secret':
            return <SecretName item={item} t={t} />
        // Known by its id alone: a channel is part of a configuration, and may since be gone from it.
        case 'channel':
            return <>{subject.id}</>
        case 'run': {
            const number = runNumber(item)
            return number === undefined ? (
                <>{t('generic.run')}</>
            ) : (
                <>{t('runName', { number: `#${number}` })}</>
            )
        }
        case 'release': {
            const tag = payloadText(payload.tag) || name
            return tag ? <>{tag}</> : <>{t('generic.release')}</>
        }
        case 'config_revision': {
            const number =
                name ||
                (payloadNumber(payload.number) === undefined ? '' : `#${payloadNumber(payload.number)}`)
            return number ? <>{t('revisionName', { number })}</> : <>{t('generic.revision')}</>
        }
        case 'invitation':
            return <>{t('generic.invitation')}</>
        case 'organization':
            return name ? <>{name}</> : <>{t('generic.organization')}</>
        default:
            return name ? <>{name}</> : <>{subject.type || t('actor.unknown')}</>
    }
}

const revisionLabel = (item: AuditItem, t: AuditT): ReactNode => {
    const number =
        item.subject.name ||
        (payloadNumber(item.payload.number) === undefined ? '' : `#${payloadNumber(item.payload.number)}`)

    return number ? <>{t('revisionName', { number })}</> : <>{t('generic.revision')}</>
}

function ProjectName({ item, name, t }: { item: AuditItem; name?: string; t: AuditT }) {
    const called = name || item.project?.name || item.subject.name || t('generic.project')
    const slug = item.project?.slug

    return slug ? (
        <Link to="/projects/$project" params={{ project: slug }} className="underline">
            {called}
        </Link>
    ) : (
        <>{called}</>
    )
}

function RevisionName({ item, t }: { item: AuditItem; t: AuditT }) {
    const text = revisionLabel(item, t)
    const slug = item.project?.slug

    return slug ? (
        <Link to="/projects/$project" params={{ project: slug }} className="underline">
            {text}
        </Link>
    ) : (
        text
    )
}

function RunName({ item, t }: { item: AuditItem; t: AuditT }) {
    const number = runNumber(item)
    const slug = item.project?.slug
    const text =
        number === undefined ? <>{t('generic.run')}</> : <>{t('runName', { number: `#${number}` })}</>

    return slug && number !== undefined ? (
        <Link
            to="/projects/$project/runs/$number"
            params={{ project: slug, number: String(number) }}
            className="underline"
        >
            {text}
        </Link>
    ) : (
        text
    )
}

function ReleaseName({ item, t }: { item: AuditItem; t: AuditT }) {
    const tag = payloadText(item.payload.tag) || item.subject.name || ''
    const text = tag ? <>{tag}</> : <>{t('generic.release')}</>
    const slug = item.project?.slug

    return slug && item.subject.id ? (
        <Link
            to="/projects/$project/releases/$releaseId"
            params={{ project: slug, releaseId: item.subject.id }}
            className="underline"
        >
            {text}
        </Link>
    ) : (
        text
    )
}

function ConnectionName({ item, t }: { item: AuditItem; t: AuditT }) {
    const name = item.subject.name || payloadText(item.payload.name) || ''

    return name ? (
        <Trans i18nKey="named.connection" ns="audit" values={{ name: <>{name}</> }} />
    ) : (
        <>{t('generic.connection')}</>
    )
}

/** The server looks up no name for a secret: the entry keeps the one it had. */
function SecretName({ item, t }: { item: AuditItem; t: AuditT }) {
    const name = payloadText(item.payload.name)

    return name ? (
        <Trans i18nKey="named.secret" ns="audit" values={{ name: <>{name}</> }} />
    ) : (
        <>{t('generic.secret')}</>
    )
}

function TokenName({ item, t }: { item: AuditItem; t: AuditT }) {
    const name = item.subject.name || ''

    return name ? (
        <Trans i18nKey="named.token" ns="audit" values={{ name: <>{name}</> }} />
    ) : (
        <>{t('generic.token')}</>
    )
}

/** A list of roles as a sentence names it; a role that is unknown is said as it is written. */
export function rolesNode(roles: unknown, t: AuditT): ReactNode {
    const words = Array.isArray(roles)
        ? roles.filter((role): role is string => typeof role === 'string').map(roleWord)
        : []

    if (!words.length) return <>{t('roles.none')}</>
    if (words.length === 1) return <>{words[0]}</>

    return (
        <>
            {words.slice(0, -1).join(t('list.separator'))}
            {t('list.and')}
            {words.at(-1)}
        </>
    )
}

/** What became of a test card, in words; not known where the row does not say. */
export const testOutcome = (outcome: unknown, t: AuditT) =>
    t(outcome === 'sent' || outcome === 'failed' ? `testOutcome.${outcome}` : 'testOutcome.unknown')

/** An organization role, or the several names a stored role holds, as one list. */
export function orgRoleNode(role: unknown, t: AuditT): ReactNode {
    const written = Array.isArray(role)
        ? role.filter((each): each is string => typeof each === 'string')
        : typeof role === 'string'
          ? [role]
          : []
    const names = written.flatMap((each) =>
        each
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean)
    )

    if (!names.length) return <>{t('roles.none')}</>

    const labels = names.map((each) => (isOrgRole(each) ? t(ORG_ROLE_KEYS[each]) : each))

    if (labels.length === 1) return <>{labels[0]}</>

    return (
        <>
            {labels.slice(0, -1).join(t('list.separator'))}
            {t('list.and')}
            {labels.at(-1)}
        </>
    )
}

/** One action as its whole sentence; one the page does not know is shown by its name in code letters. */
export function AuditSentence({
    item,
    onActor
}: {
    item: AuditItem
    /** Where clicking a name narrows the list by that actor. */
    onActor?: (actor: AuditItem['actor']) => void
}) {
    const { t } = useTranslation('audit')
    const key = sentenceKeyFor(item)

    if (!key) return <code className="ledger__free">{item.action}</code>

    const actor = <ActorName actor={item.actor} onPick={onActor} t={t} />

    if (key === 'sentence.roleCleared' || key === 'sentence.memberLeft') {
        return <Trans i18nKey={key} ns="audit" values={{ actor, subject: subjectName(item, t) }} />
    }

    let values: Record<string, ReactNode> = { actor }

    switch (item.action) {
        case 'project.created':
        case 'project.archived':
        case 'project.restored':
            values = { actor, project: <ProjectName item={item} t={t} /> }
            break
        case 'project.renamed':
            values = {
                actor,
                project: <ProjectName item={item} name={payloadText(item.payload.name)} t={t} />
            }
            break
        case 'config.revision.submitted':
        case 'config.revision.approved':
        case 'config.revision.changes_requested':
        case 'config.revision.published':
        case 'config.revision.withdrawn':
        case 'config.revision.discarded':
        case 'config.revision.restored':
            values = { actor, revision: <RevisionName item={item} t={t} /> }
            break
        case 'project.role.changed':
            values = {
                actor,
                subject: subjectName(item, t),
                roles: rolesNode(item.payload.after, t)
            }
            break
        case 'org.member.invited':
        case 'org.member.joined':
            values = { actor, role: orgRoleNode(item.payload.role, t) }
            break
        case 'org.member.removed':
            values = { actor, subject: subjectName(item, t) }
            break
        case 'org.member.role_changed':
            values = {
                actor,
                subject: subjectName(item, t),
                before: orgRoleNode(item.payload.before, t),
                after: orgRoleNode(item.payload.after, t)
            }
            break
        case 'connection.created':
        case 'connection.updated':
        case 'connection.limited':
        case 'connection.deleted':
            values = { actor, connection: <ConnectionName item={item} t={t} /> }
            break
        case 'secret.written':
        case 'secret.deleted':
            values = { actor, secret: <SecretName item={item} t={t} /> }
            break
        case 'channel.tested':
            values = { actor, channel: subjectName(item, t), outcome: testOutcome(item.payload.outcome, t) }
            break
        case 'token.created':
        case 'token.revoked':
            values = { actor, token: <TokenName item={item} t={t} /> }
            break
        case 'run.started':
        case 'run.warning_acknowledged':
        case 'run.approved':
        case 'run.rejected':
        case 'run.cancelled':
        case 'run.finished':
            values = { actor, run: <RunName item={item} t={t} /> }
            break
        case 'release.announced':
        case 'release.reannounced':
            values = { actor, release: <ReleaseName item={item} t={t} /> }
            break
        default:
            break
    }

    return <Trans i18nKey={key} ns="audit" values={values} />
}
