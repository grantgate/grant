// SPDX-License-Identifier: Apache-2.0
// Turns what routes tell of a change into an audit row. Routes know nothing of the table: they call `onEvent`
// with what happened, and main.ts sends it to the log line and here. A failed write is logged with the whole
// event and never fails the request, whose change is already stored.

import type { Clock, IdGenerator } from '@grantgate/core'
import { AUDIT_ACTOR_TYPES, type AuditActorType, type AuditStore } from '@grantgate/db'
import { MAX_USER_AGENT } from './client-ip.ts'
import type { ConnectionEvent } from './connections.ts'
import type { InvitationEvent } from './invitations.ts'
import type { LegacyReleaseEvent } from './legacy-release-settings-routes.ts'
import type { ProjectAccessEvent } from './project-access.ts'
import type { ConfigEvent } from './project-config.ts'
import type { ProjectEvent } from './projects.ts'
import type { SetupCompletedEvent } from './setup.ts'
import type { TokenEvent } from './tokens.ts'

type SetupEvent = SetupCompletedEvent & { type: 'setup.completed' }

/** Everything the governance routes tell of, as one shape to record. */
export type AuditEvent =
    | ProjectEvent
    | ConfigEvent
    | ProjectAccessEvent
    | InvitationEvent
    | ConnectionEvent
    | TokenEvent
    | LegacyReleaseEvent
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
        default: {
            const unknown: never = event
            throw new Error(`unhandled audit event ${JSON.stringify(unknown)}`)
        }
    }
}

export interface AuditRecorderOptions {
    audit: Pick<AuditStore, 'recordAuditEvent'>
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

export function createAuditRecorder({ audit, clock, ids, log }: AuditRecorderOptions): AuditRecorder {
    const pending = new Set<Promise<void>>()

    async function write(event: AuditEvent) {
        try {
            const detail = described(event)
            const actor = actorOf(detail.actor)
            const userAgent = event.userAgent === null ? null : event.userAgent.slice(0, MAX_USER_AGENT)

            await audit.recordAuditEvent({
                id: ids.next(),
                orgId: detail.orgId,
                occurredAt: clock.now(),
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
