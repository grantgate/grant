// SPDX-License-Identifier: Apache-2.0
// Turns what routes tell of a change into an audit row. Routes know nothing of the table: they call `onEvent`
// with what happened, and main.ts sends it to the log line and here. A failed write is logged with the whole
// event and never fails the request, whose change is already stored.

import { createHash } from 'node:crypto'
import type { AuthConfig } from '@grantgate/auth'
import type { Clock, IdGenerator } from '@grantgate/core'
import { AUDIT_ACTOR_TYPES, type AuditActorType, type AuditStore } from '@grantgate/db'
import type { ChannelTestEvent } from './channel-test-event.ts'
import { type Caller, MAX_USER_AGENT } from './client-ip.ts'
import type { ConnectionEvent, ConnectionLimitEvent } from './connections.ts'
import type { InvitationEvent } from './invitations.ts'
import type { LegacyReleaseEvent } from './legacy-release-settings-routes.ts'
import type { ProjectAccessEvent } from './project-access.ts'
import type { ConfigEvent } from './project-config.ts'
import type { ProjectSecretEvent } from './project-secret-event.ts'
import type { ProjectEvent } from './projects.ts'
import type { ReleaseEvent } from './releases.ts'
import type { RunAuditEvent } from './run-audit.ts'
import type { SetupCompletedEvent } from './setup.ts'
import type { TokenEvent } from './tokens.ts'

type SetupEvent = SetupCompletedEvent & { type: 'setup.completed' }

/** A member who is gone, and the organization role they held. */
export type MemberRemovedEvent = {
    type: 'org.member.removed'
    orgId: string
    userId: string
    role: string
    actor: string
} & Caller

/** A member's stored organization role, before and after. */
export type MemberRoleChangedEvent = {
    type: 'org.member.role_changed'
    orgId: string
    userId: string
    before: string
    after: string
    actor: string
} & Caller

/** Everything the governance routes tell of, as one shape to record. */
export type AuditEvent =
    | ProjectEvent
    | ConfigEvent
    | ProjectAccessEvent
    | InvitationEvent
    | MemberRemovedEvent
    | MemberRoleChangedEvent
    | ConnectionEvent
    | ConnectionLimitEvent
    | ProjectSecretEvent
    | ChannelTestEvent
    | TokenEvent
    | LegacyReleaseEvent
    | RunAuditEvent
    | ReleaseEvent
    | SetupEvent

export { MAX_USER_AGENT }

/** Who acted: an id with its kind, never a name or an address. `system` stands for what no person did. */
export function actorOf(actor: string): { type: AuditActorType; id: string } {
    for (const type of AUDIT_ACTOR_TYPES) {
        const prefix = `${type}:`

        if (actor.startsWith(prefix)) return { type, id: actor.slice(prefix.length) }
    }

    return { type: 'system', id: actor }
}

/** What tells the story of one event, of the fields it carries: nothing else is kept. */
function described(event: AuditEvent): {
    orgId: string
    actor: string
    subjectType: string
    subjectId: string
    projectId: string | null
    payload: Record<string, unknown>
} {
    switch (event.type) {
        case 'setup.completed':
            return {
                orgId: event.organizationId,
                actor: `user:${event.userId}`,
                subjectType: 'organization',
                subjectId: event.organizationId,
                projectId: null,
                payload: {}
            }
        case 'project.created':
        case 'project.archived':
        case 'project.restored':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'project',
                subjectId: event.projectId,
                projectId: event.projectId,
                payload: {}
            }
        case 'project.renamed':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'project',
                subjectId: event.projectId,
                projectId: event.projectId,
                payload: event.name === undefined ? {} : { name: event.name }
            }
        case 'config.revision.submitted':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'config_revision',
                subjectId: event.revisionId,
                projectId: event.projectId,
                payload: event.summary === undefined ? {} : { summary: event.summary }
            }
        case 'config.revision.approved':
        case 'config.revision.published':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'config_revision',
                subjectId: event.revisionId,
                projectId: event.projectId,
                payload: {
                    ...(event.number !== undefined && { number: event.number }),
                    ...(event.summary !== undefined && { summary: event.summary })
                }
            }
        case 'config.revision.changes_requested':
        case 'config.revision.withdrawn':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'config_revision',
                subjectId: event.revisionId,
                projectId: event.projectId,
                payload: event.reason === undefined ? {} : { reason: event.reason }
            }
        case 'config.revision.discarded':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'config_revision',
                subjectId: event.revisionId,
                projectId: event.projectId,
                payload: {}
            }
        case 'config.revision.restored':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'config_revision',
                subjectId: event.revisionId,
                projectId: event.projectId,
                payload: event.source === undefined ? {} : { source: event.source }
            }
        case 'project.role.changed':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'user',
                subjectId: event.userId,
                projectId: event.projectId,
                payload: {
                    before: event.before,
                    after: event.roles,
                    ...(event.expiresAt !== null && { expiresAt: event.expiresAt })
                }
            }
        case 'org.member.invited':
        case 'org.member.invitation_withdrawn':
        case 'org.member.joined':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'invitation',
                subjectId: event.invitationId,
                projectId: null,
                payload: event.role === undefined ? {} : { role: event.role }
            }
        case 'org.member.removed':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'user',
                subjectId: event.userId,
                projectId: null,
                payload: { role: event.role }
            }
        case 'org.member.role_changed':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'user',
                subjectId: event.userId,
                projectId: null,
                payload: { before: event.before, after: event.after }
            }
        case 'connection.created':
        case 'connection.updated':
        case 'connection.deleted':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'connection',
                subjectId: event.connectionId,
                projectId: null,
                payload: {
                    ...(event.kind !== undefined && { kind: event.kind }),
                    ...(event.name !== undefined && { name: event.name }),
                    ...(event.secretsWritten && { secretsWritten: event.secretsWritten }),
                    ...(event.secretsRemoved && { secretsRemoved: event.secretsRemoved })
                }
            }
        case 'connection.limited':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'connection',
                subjectId: event.connectionId,
                projectId: null,
                payload: {
                    name: event.name,
                    ...(event.projects && { projects: event.projects }),
                    ...(event.protectedOnly && { protectedOnly: event.protectedOnly })
                }
            }
        case 'secret.written':
        case 'secret.deleted':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'secret',
                subjectId: event.secretId,
                projectId: event.projectId,
                payload: {
                    name: event.name,
                    connectionId: event.connectionId,
                    version: event.version,
                    fingerprint: event.fingerprint
                }
            }
        case 'token.created':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'token',
                subjectId: event.tokenId,
                projectId: event.projectId ?? null,
                payload: {
                    ...(event.scopes !== undefined && { scopes: event.scopes }),
                    ...(event.projectId !== undefined && { projectId: event.projectId })
                }
            }
        case 'token.revoked':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'token',
                subjectId: event.tokenId,
                projectId: event.projectId ?? null,
                payload: {}
            }
        case 'legacy_shim.settings_saved':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'organization',
                subjectId: event.orgId,
                projectId: null,
                payload: { repositories: event.repositories }
            }
        case 'legacy_shim.secret_written':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'organization',
                subjectId: event.orgId,
                projectId: null,
                payload: { version: event.version, fingerprint: event.fingerprint }
            }
        case 'run.started':
        case 'run.warning_acknowledged':
        case 'run.approved':
        case 'run.rejected':
        case 'run.cancelled':
        case 'run.finished':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'run',
                subjectId: event.runId,
                projectId: event.projectId,
                payload: {
                    actionId: event.actionId,
                    environmentId: event.environmentId,
                    number: event.number,
                    releaseTag: event.releaseTag,
                    ...(event.reason !== undefined && { reason: event.reason }),
                    ...(event.ruleIds !== undefined && { rules: event.ruleIds })
                }
            }
        case 'release.announced':
        case 'release.reannounced':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'release',
                subjectId: event.releaseId,
                projectId: event.projectId,
                payload: { tag: event.tag, source: event.source }
            }
        case 'channel.tested':
            return {
                orgId: event.orgId,
                actor: event.actor,
                subjectType: 'channel',
                // The channel's id in the configuration.
                subjectId: event.channelId,
                projectId: event.projectId,
                payload: {
                    outcome: event.outcome,
                    ...(event.target !== undefined && {
                        connection: event.connection,
                        mode: event.mode,
                        target: event.target
                    })
                }
            }
        default: {
            const unknown: never = event
            throw new Error(`unhandled audit event ${JSON.stringify(unknown)}`)
        }
    }
}

/** What sign-in tells of a member, as the events to `tell`: a write no person asked for is Grant's own. */
export function memberReports(
    tell: (event: AuditEvent) => void
): Required<Pick<AuthConfig, 'onRolesTaken' | 'onMemberRemoved' | 'onMemberRoleChanged'>> {
    const by = (actor: string | null) => (actor ? `user:${actor}` : 'system')

    return {
        onRolesTaken: ({ organizationId, roles, actor, ...rest }) =>
            tell({
                type: 'project.role.changed',
                orgId: organizationId,
                before: roles,
                roles: [],
                expiresAt: null,
                actor: by(actor),
                ...rest
            }),
        onMemberRemoved: ({ organizationId, actor, ...rest }) =>
            tell({ type: 'org.member.removed', orgId: organizationId, actor: by(actor), ...rest }),
        onMemberRoleChanged: ({ organizationId, actor, ...rest }) =>
            tell({ type: 'org.member.role_changed', orgId: organizationId, actor: by(actor), ...rest })
    }
}

export interface AuditRecorderOptions {
    audit: Pick<AuditStore, 'recordAuditEvent' | 'getAuditEvent'>
    clock: Clock
    ids: IdGenerator
    log: { error(fields: object, message: string): void }
}

export interface AuditRecorder {
    /** Writes the row, and never rejects: a failure is logged with the whole event. */
    record(event: AuditEvent): Promise<void>
    /** Waits for every write begun: the shutdown asks before the store closes. */
    settled(): Promise<void>
}

/**
 * A UUID for one run action, from the run, the action and the actor. A person can approve a run once, reject
 * it once, cancel it once and finish it once, and a run is started (and sent past a warning) once: so the
 * same three things can only be the same action, and recording it twice can only be the same event.
 */
export function runEventId(runId: string, action: string, actor: string): string {
    const hash = createHash('sha256').update(`grant-audit-run\n${runId}\n${action}\n${actor}`).digest('hex')

    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

const isRunEvent = (event: AuditEvent): event is RunAuditEvent => event.type.startsWith('run.')

export function createAuditRecorder({ audit, clock, ids, log }: AuditRecorderOptions): AuditRecorder {
    const pending = new Set<Promise<void>>()

    async function alreadyRecorded(id: string) {
        try {
            return (await audit.getAuditEvent(id)) !== undefined
        } catch {
            return false
        }
    }

    async function write(event: AuditEvent) {
        const run = isRunEvent(event)
        // A run's event has an id derived from what it is about, so a second record asks after it instead of
        // writing twice; every other event is told once by its route and takes a fresh id.
        const id = run ? runEventId(event.runId, event.type, event.actor) : ids.next()

        try {
            const detail = described(event)
            const actor = actorOf(detail.actor)
            const userAgent = event.userAgent === null ? null : event.userAgent.slice(0, MAX_USER_AGENT)

            await audit.recordAuditEvent({
                id,
                orgId: detail.orgId,
                occurredAt: 'at' in event && event.at instanceof Date ? event.at : clock.now(),
                actorType: actor.type,
                actorId: actor.id,
                ip: event.ip,
                userAgent,
                action: event.type,
                subjectType: detail.subjectType,
                subjectId: detail.subjectId,
                projectId: detail.projectId,
                payload: detail.payload
            })
        } catch (error) {
            // A run event whose derived id is already there was recorded before: that refusal alone is not
            // a failure. Ask with a read of the id rather than matching the error's text.
            if (run && (await alreadyRecorded(id))) return
            log.error(
                { event, errorName: error instanceof Error ? error.name : typeof error },
                'could not record an audit event'
            )
        }
    }

    return {
        record(event) {
            const written = write(event)
            pending.add(written)
            void written.finally(() => pending.delete(written))

            return written
        },

        async settled() {
            while (pending.size > 0) await Promise.all([...pending])
        }
    }
}
