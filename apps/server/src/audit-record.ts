// SPDX-License-Identifier: Apache-2.0
// Turns what routes tell of a change into an audit row. Routes know nothing of the table: they call `onEvent`
// with what happened, and main.ts sends it to the log line and here. A failed write is logged with the whole
// event and never fails the request, whose change is already stored.

import type { Clock, IdGenerator } from '@grantgate/core'
import { AUDIT_ACTOR_TYPES, type AuditActorType, type AuditStore } from '@grantgate/db'
import { MAX_USER_AGENT } from './client-ip.ts'
import type { ConfigEvent } from './project-config.ts'
import type { ProjectEvent } from './projects.ts'
import type { SetupCompletedEvent } from './setup.ts'

type SetupEvent = SetupCompletedEvent & { type: 'setup.completed' }

/** Everything the governance routes tell of, as one shape to record. */
export type AuditEvent = ProjectEvent | ConfigEvent | SetupEvent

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
