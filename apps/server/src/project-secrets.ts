// SPDX-License-Identifier: Apache-2.0
// A project's own secret values over HTTP, for a person signed in to the dashboard. A value comes in and is
// sealed; nothing here returns, logs or records one. What is refused is told without anything of the
// request's body. Who may write is asked twice (project admins and builders, and the organization's owners
// and admins), and a name that may reach a protected environment takes a project admin, confirmed with a
// passkey. A value that is where a webhook channel posts always takes a project admin, and the passkey while
// any environment of the project is protected.

import { isFresh, permissionsOfProjectRoles } from '@grantgate/auth'
import { connectionRefusal } from '@grantgate/config-model'
import type { ConnectorManifest } from '@grantgate/connector-sdk'
import { type Clock, type IdGenerator, secretReads } from '@grantgate/core'
import {
    type ConfigStore,
    type ConnectionRow,
    type ConnectionStore,
    MAX_PROJECT_SECRETS,
    type ProjectRoleStore,
    type ProjectRow,
    type ProjectSecretMeta,
    type ProjectSecretStore,
    type RunReadStore
} from '@grantgate/db'
import { said } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { accountName } from './account-name.ts'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { type ClientIp, callerOf } from './client-ip.ts'
import { keepsProjectAddresses, keepsProjectSecrets, projectKeepsAddress } from './connection-form.ts'
import { SECRET_NAME, secretValue } from './connections.ts'
import { CONNECTORS, type ConnectorRegistry } from './connectors.ts'
import {
    forbidden,
    type OrgAccess,
    type OrgAuth,
    orgAccess,
    stepUpRefusal,
    wordedStepUp
} from './org-access.ts'
import { problem } from './problem.ts'
import type { ProjectSecretEvent } from './project-secret-event.ts'
import {
    actionReads,
    archived,
    BODY_LIMIT,
    badName,
    changed,
    channelPostsThere,
    connectionChanged,
    invalid,
    nameReserved,
    noConnection,
    noProject,
    notAnAddress,
    noValue,
    tooLarge,
    WRONG
} from './project-secret-refusals.ts'
import type { ProjectSecretVault } from './project-secret-vault.ts'
import * as api from './project-secrets.docs.ts'

export interface ProjectSecretOptions {
    auth: OrgAuth
    store: Pick<ConfigStore, 'findProject' | 'getPublished' | 'getOpenRevision'> &
        Pick<ProjectRoleStore, 'projectRolesOf'> &
        Pick<ConnectionStore, 'getConnection' | 'listConnections'> &
        ProjectSecretStore &
        Pick<RunReadStore, 'listUserIdentities'>
    vault: ProjectSecretVault
    clock: Clock
    ids: IdGenerator
    registry?: ConnectorRegistry
    /** GRANT_TRUST_PROXY's address of the caller, kept with each event. */
    clientIp: ClientIp
    onEvent?: (event: ProjectSecretEvent) => void
}

const MAX_VERSION = 2_147_483_647

const version = z.int().min(1).max(MAX_VERSION)
const fingerprint = z.string().regex(/^[0-9a-f]{8}$/)

/** A value as the caller saw it. A name deleted and set again has another id, and starts at version 1. */
const seen = z.strictObject({ id: z.uuid(), version, fingerprint })

const putBody = z.strictObject({
    value: secretValue,
    connectionRowVersion: version.describe(
        'The `rowVersion` of the connection as you saw it: nothing is saved where it changed since.'
    ),
    replaces: seen
        .nullable()
        .describe('The id, version and fingerprint of the value you replace; null when you saw none.')
})

/** Whether the value the caller saw is the one kept now: none and none too. */
const isCurrent = (saw: z.infer<typeof seen> | null, kept: ProjectSecretMeta | undefined) =>
    saw?.id.toLowerCase() === kept?.id &&
    saw?.version === kept?.version &&
    saw?.fingerprint === kept?.fingerprint

/**
 * What a value kept for a connection of this connector is: an `address` that webhook channels post to, or a
 * `value` that actions send to the connection's address. Undefined where a project keeps none. A connector
 * of both kinds is held to the rules of an address, which are the stricter.
 */
function keptAs(manifest: ConnectorManifest | undefined): 'address' | 'value' | undefined {
    if (!manifest) return undefined
    if (keepsProjectAddresses(manifest)) return 'address'

    return keepsProjectSecrets(manifest) ? 'value' : undefined
}

/** Whether the caller may set or delete what is kept there: advice for a page, never the check. */
function changeOf(
    address: boolean,
    guarded: boolean,
    admin: boolean,
    fresh: boolean
): 'allowed' | 'step_up' | 'protected' {
    // Who may never change it is told so, whether or not it is guarded now.
    if (!admin && (address || guarded)) return 'protected'

    return guarded && !fresh ? 'step_up' : 'allowed'
}

interface Target {
    access: OrgAccess
    project: ProjectRow
    connection: ConnectionRow
    name: string
    manifest: ConnectorManifest | undefined
    /** The value the project keeps now, if any. */
    existing: ProjectSecretMeta | undefined
    /** Whether the caller may see the addresses of the accounts named to them. */
    addresses: boolean
}

type Found<T> = { ok: true; value: T } | { ok: false; response: Response }

const refused = (response: Response): { ok: false; response: Response } => ({ ok: false, response })

export function projectSecretRoutes(options: ProjectSecretOptions): Hono {
    const { auth, store, vault, clock, ids, registry = CONNECTORS, clientIp, onEvent } = options
    const app = new Hono()

    /** The caller, the project they name, and that they may write its secrets; `admin` for protected ones. */
    async function writerFor(
        c: Context
    ): Promise<Found<{ access: OrgAccess; project: ProjectRow; admin: boolean; addresses: boolean }>> {
        const allowed = await orgAccess(c, auth)

        if (!allowed.ok) {
            return allowed
        }

        const { access } = allowed
        const project = await store.findProject(access.orgId, c.req.param('project') ?? '')

        if (!project) {
            return refused(noProject(c))
        }

        const held = await store.projectRolesOf(
            { orgId: access.orgId },
            project.id,
            access.session.user.id,
            clock.now()
        )
        const ofOrganization = access.permissions.has('secret.write')

        if (!ofOrganization && !permissionsOfProjectRoles(held).has('secret.write')) {
            const text = said('auth.forbidden.secrets', {
                title: 'Needs secret.write',
                detail: 'Only project admins and builders of this project, and owners and admins of the organization, can see and change its secrets.'
            })

            return refused(forbidden(c, 'secret.write', text.detail, text.words))
        }

        const addresses =
            access.permissions.has('project.access.manage') ||
            permissionsOfProjectRoles(held).has('project.access.manage')

        return {
            ok: true,
            value: { access, project, admin: ofOrganization || held.includes('project_admin'), addresses }
        }
    }

    /** The documents whose reads protect a name. */
    async function readingDocuments(orgId: string, projectId: string): Promise<unknown[]> {
        // The open draft first: published between the two reads, it is then the published one. Read the other
        // way round, a draft published in between would be seen in neither. The runs not sent yet last: each
        // goes by the document it was started with, and one started just before a publish is found here.
        const draft = await store.getOpenRevision(projectId)
        const published = await store.getPublished(projectId)
        const waiting = await store.unsentRunDocuments({ orgId }, projectId)

        return [
            ...[draft, published].flatMap((revision) => (revision ? [revision.document] : [])),
            ...waiting
        ]
    }

    /**
     * What a change is made to, after every check of who may make it: against the published configuration,
     * the open draft and what runs not sent yet go by, so that none unprotects what another protects.
     */
    async function targetOf(c: Context): Promise<Found<Target>> {
        const writer = await writerFor(c)

        if (!writer.ok) {
            return writer
        }

        const { access, project, admin, addresses } = writer.value
        const name = c.req.param('name') ?? ''

        if (!SECRET_NAME.test(name)) {
            return refused(badName(c))
        }

        if (project.archived) {
            return refused(archived(c, project))
        }

        const connection = await store.getConnection(
            { orgId: access.orgId },
            c.req.param('connectionId') ?? ''
        )

        if (!connection) {
            return refused(noConnection(c))
        }

        const manifest = registry.get(connection.kind)
        const address = keptAs(manifest) === 'address'
        const reads = secretReads(await readingDocuments(access.orgId, project.id))
        // An address needs no channel that reads it yet: one published later posts to what is kept by then.
        const guarded = address ? reads.anyProtected : reads.of(connection.id, name).protected

        if (address && !admin) {
            const text = said('auth.forbidden.channel_address', {
                title: 'Needs a project admin',
                detail: 'A value kept for a chat connection is where a webhook channel posts, so only a project admin of this project, or an owner or admin of the organization, can set or delete it. Ask one of them.'
            })

            return refused(forbidden(c, 'secret.write', text.detail, text.words))
        }

        if (guarded && !admin) {
            const text = said('auth.forbidden.secret_protected', {
                title: 'Needs a project admin',
                detail: 'An action that can reach a protected environment reads this name, or the configuration does not tell. A run still waiting counts too: it keeps the configuration it was started with, until it is sent or ends. Ask a project admin of this project, or an owner or admin of the organization, to change it.'
            })

            return refused(forbidden(c, 'secret.write', text.detail, text.words))
        }

        if (guarded && !isFresh(access.session, clock.now())) {
            const of = address ? 'address' : 'secret'
            const what = address
                ? 'Changing where a channel posts while an environment is protected'
                : 'Changing a secret that reaches a protected environment'
            const refusal = await stepUpRefusal(auth, access.session.user.id, what, 'send it again', true, of)

            return refused(problem(c, wordedStepUp(refusal, of)))
        }

        const kept = await store.listProjectSecrets({ orgId: access.orgId }, project.id)
        const existing = kept.find((value) => value.connectionId === connection.id && value.name === name)

        return { ok: true, value: { access, project, connection, name, manifest, existing, addresses } }
    }

    /** What may be shown of values: never one of them. */
    async function views(values: readonly ProjectSecretMeta[], addresses: boolean) {
        const writers = [...new Set(values.flatMap((value) => (value.updatedBy ? [value.updatedBy] : [])))]
        const accounts = new Map(
            (await store.listUserIdentities(writers)).map((account) => [account.id, account])
        )
        const named = (id: string | null) => accountName(id ? accounts.get(id) : undefined, addresses)

        return values.map((value) => ({
            id: value.id,
            connectionId: value.connectionId,
            name: value.name,
            version: value.version,
            fingerprint: value.fingerprint,
            updatedAt: value.updatedAt.toISOString(),
            updatedBy: value.updatedBy,
            updatedByName: named(value.updatedBy).name ?? null,
            updatedByEmail: named(value.updatedBy).email ?? null
        }))
    }

    /** Each place a value is kept or read at, and whether the caller may change it. */
    function places(
        reads: ReturnType<typeof secretReads>,
        admin: boolean,
        fresh: boolean,
        connections: readonly { id: string; kind: string; keeps: 'address' | 'value' }[],
        kept: readonly ProjectSecretMeta[]
    ) {
        const offered = new Map(connections.map((connection) => [connection.id, connection]))
        const addresses = new Set(connections.flatMap((each) => (each.keeps === 'address' ? [each.id] : [])))
        const read = [
            ...reads.places.filter(({ connectionId }) => offered.get(connectionId)?.keeps === 'value'),
            ...reads.channelPlaces.filter(({ connectionId, name }) => {
                const connection = offered.get(connectionId)
                const manifest = connection && registry.get(connection.kind)

                return !!manifest && projectKeepsAddress(manifest, name)
            })
        ].filter((place) => SECRET_NAME.test(place.name))
        const all = new Map(
            [...kept, ...read].map(({ connectionId, name }) => [
                `${connectionId} ${name}`,
                { connectionId, name }
            ])
        )
        return [...all.values()].map((place) => {
            const address = addresses.has(place.connectionId)
            const guarded = address ? reads.anyProtected : reads.of(place.connectionId, place.name).protected

            return { ...place, change: changeOf(address, guarded, admin, fresh) }
        })
    }

    function tell(
        c: Context,
        type: ProjectSecretEvent['type'],
        { access, project, connection, name }: Target,
        value: { id: string; version: number; fingerprint: string }
    ) {
        onEvent?.({
            type,
            orgId: access.orgId,
            projectId: project.id,
            secretId: value.id,
            connectionId: connection.id,
            name,
            version: value.version,
            fingerprint: value.fingerprint,
            actor: `user:${access.session.user.id}`,
            ...callerOf(c, clientIp)
        })
    }

    app.get('/:project/secrets', describe(api.list))
    app.get('/:project/secrets', async (c) => {
        const writer = await writerFor(c)

        if (!writer.ok) {
            return writer.response
        }

        const { access, project, admin, addresses } = writer.value
        const kept = await store.listProjectSecrets({ orgId: access.orgId }, project.id)
        const offered = (await store.listConnections({ orgId: access.orgId })).flatMap((connection) => {
            const manifest = registry.get(connection.kind)
            const keeps = keptAs(manifest)
            if (!keeps) return []
            // One the project may not use is offered only for what is kept of it, to be seen and deleted.
            const allowed = !connectionRefusal(connection, project.id, 'not_judged')
            if (!allowed && !kept.some((value) => value.connectionId === connection.id)) return []
            // What is kept for a chat is the address itself: the connection has none to show.
            const to =
                keeps === 'value'
                    ? manifest?.connection?.fields.find((field) => field.sendsSecrets?.includes('*'))
                    : undefined
            const address = connection.config[to?.key ?? '']

            return [
                {
                    kind: connection.kind,
                    view: {
                        id: connection.id,
                        name: connection.name,
                        keeps,
                        address: typeof address === 'string' ? address : null,
                        rowVersion: connection.rowVersion,
                        secrets: connection.secrets.map((each) => each.name),
                        allowed
                    }
                }
            ]
        })

        const reads = secretReads(await readingDocuments(access.orgId, project.id))
        const fresh = isFresh(access.session, clock.now())
        // Said of an address whatever the name: a link may come for one that nothing saved reads yet.
        const ofAddress = changeOf(true, reads.anyProtected, admin, fresh)

        c.header('cache-control', 'no-store')
        return c.json({
            items: await views(kept, addresses),
            connections: offered.map(({ view }) =>
                view.keeps === 'address' ? { ...view, change: ofAddress } : view
            ),
            places: places(
                reads,
                admin,
                fresh,
                offered.map(({ kind, view }) => ({ id: view.id, kind, keeps: view.keeps })),
                kept
            )
        } satisfies z.infer<typeof api.secrets>)
    })

    const limit = bodyLimit({ maxSize: BODY_LIMIT, onError: tooLarge })

    app.put('/:project/secrets/:connectionId/:name', describe(api.set, putBody))
    app.put('/:project/secrets/:connectionId/:name', limit, async (c) => {
        const asked = await writerFor(c)

        if (!asked.ok) {
            return asked.response
        }

        const body = await readBody(c, putBody)

        if (!body.ok) {
            const parts = new Set(body.issues.map((issue) => issue.pointer.split('/')[1] ?? ''))

            return invalid(
                c,
                [...parts].map((part) => {
                    const known = Object.hasOwn(WRONG, part) ? (part as keyof typeof WRONG) : 'body'

                    return { pointer: known === 'body' ? '' : `/${known}`, code: 'invalid', ...WRONG[known] }
                })
            )
        }

        // Once the body is in: a sender may hold it back while roles, the project or the session change.
        const found = await targetOf(c)

        if (!found.ok) {
            return found.response
        }

        const target = found.value
        const { access, project, connection, name, manifest, existing } = target
        const { value, replaces, connectionRowVersion } = body.value
        const orgId = access.orgId

        const keeps = keptAs(manifest)

        if (!manifest || !keeps) {
            return problem(c, {
                status: 422,
                code: 'secret.connection_unsupported',
                ...said('secret.connection_unsupported', {
                    title: 'No secrets for this connection',
                    detail: 'A project keeps no value for this connection. Choose an HTTP request connection, or a chat connection that posts to webhooks.'
                })
            })
        }

        const webhook = keeps === 'address' ? manifest.notifier?.webhookSecret : undefined

        // A value under a name the connector declares would stand in for the connection's own secret.
        if (webhook && !projectKeepsAddress(manifest, name)) {
            return nameReserved(c, name)
        }

        // Deleting stays allowed: what is kept from before is sent nowhere, and can be taken away.
        if (connectionRefusal(connection, project.id, 'not_judged')) {
            return problem(c, {
                status: 403,
                code: 'secret.connection_not_allowed',
                ...said('secret.connection_not_allowed', {
                    title: 'Not for this project',
                    detail: 'This project may not use this connection, so no value is set for it. Ask an owner or admin of the organization to allow the project.'
                })
            })
        }

        if (webhook && !webhook.isAddress(value)) {
            return notAnAddress(c, webhook)
        }

        if (connectionRowVersion !== connection.rowVersion) {
            return connectionChanged(c, !!webhook)
        }

        if (!isCurrent(replaces, existing)) {
            return changed(c)
        }

        const sealedFor = (secretId: string, at: number) => ({
            orgId,
            projectId: project.id,
            connectionId: connection.id,
            name,
            secretId,
            version: at
        })

        // The value it holds already (a form sent twice) makes no new version.
        if (existing) {
            const place = { projectId: project.id, connectionId: connection.id, name }
            const read = await store.readProjectSecret({ orgId }, place)

            if (read?.connectionRowVersion !== connection.rowVersion) {
                return connectionChanged(c, !!webhook)
            }

            const kept = read.secret

            // Replaced meanwhile: what it holds now is not what was seen.
            if (kept?.id !== existing.id || kept.version !== existing.version) {
                return changed(c)
            }

            if (vault.holdsFor(sealedFor(kept.id, kept.version), kept, value)) {
                const [same] = await views([existing], target.addresses)

                return c.json(same satisfies z.infer<typeof api.secret> | undefined)
            }
        }

        // From what the caller saw: the store writes only over exactly that.
        const id = replaces ? replaces.id.toLowerCase() : ids.next()
        const next = (replaces?.version ?? 0) + 1
        const item = { id, name, version: next, ...vault.sealFor(sealedFor(id, next), value) }
        const now = clock.now()
        const by = access.session.user.id
        const result = await store.writeProjectSecret(
            { orgId },
            {
                projectId: project.id,
                connectionId: connection.id,
                connectionRowVersion,
                secret: item,
                by,
                now
            }
        )

        if (result === 'archived') {
            return archived(c, project)
        }

        if (result === 'not_found') {
            return noConnection(c)
        }

        if (result === 'full') {
            return problem(c, {
                status: 422,
                code: 'secret.limit',
                ...said('secret.limit', {
                    params: { max: MAX_PROJECT_SECRETS },
                    title: 'Too many secrets',
                    detail: `A project keeps at most ${MAX_PROJECT_SECRETS} values for one connection. Delete one that nothing reads.`
                })
            })
        }

        if (result === 'stale') {
            const current = await store.getConnection({ orgId }, connection.id)

            return current?.rowVersion === connection.rowVersion
                ? changed(c)
                : connectionChanged(c, !!webhook)
        }

        tell(c, 'secret.written', target, item)

        const [written] = await views(
            [
                {
                    connectionId: connection.id,
                    id,
                    name,
                    version: next,
                    fingerprint: item.fingerprint,
                    updatedAt: now,
                    updatedBy: by
                }
            ],
            target.addresses
        )

        return c.json(written satisfies z.infer<typeof api.secret> | undefined)
    })

    app.delete('/:project/secrets/:connectionId/:name', describe(api.remove))
    app.delete('/:project/secrets/:connectionId/:name', async (c) => {
        const found = await targetOf(c)

        if (!found.ok) {
            return found.response
        }

        const target = found.value
        const { access, project, connection, name, manifest, existing } = target
        const query = z
            .object({ id: z.uuid(), version: z.string().regex(/^[1-9]\d{0,9}$/), fingerprint })
            .safeParse(c.req.query())

        if (!query.success) {
            const wrong = said('secret.invalid.query', {
                message: 'Send ?id=, &version= and &fingerprint= of the value you saw.'
            })

            return invalid(c, [{ pointer: '', code: 'invalid', ...wrong }])
        }

        const saw = { ...query.data, version: Number(query.data.version) }

        if (!existing) {
            return noValue(c)
        }

        // All of it is of the value this name keeps: who may delete was judged by the name, and nothing under
        // another is asked of the store.
        if (!isCurrent(saw, existing)) {
            return changed(c)
        }

        // Without a value of its own the connection keeps, what is published could no longer run. Where the
        // project may not use the connection, nothing runs through it as it is, so the value can go.
        const published = await store.getPublished(project.id)

        if (
            published &&
            !connectionRefusal(connection, project.id, 'not_judged') &&
            !connection.secrets.some((secret) => secret.name === name)
        ) {
            const reads = secretReads([published.document])
            const posted = reads.channelOf(connection.id, name).read
            const read = reads.of(connection.id, name).read

            // A channel that posts to it and an action that reads it each keep it. Where both do, or it cannot
            // be told, the refusal speaks of what the connection keeps.
            if (posted && (!read || keptAs(manifest) === 'address')) return channelPostsThere(c, name)
            if (read) return actionReads(c, name)
        }

        // What the caller saw, under the name judged: the store deletes exactly that or nothing.
        const result = await store.deleteProjectSecret(
            { orgId: access.orgId },
            {
                projectId: project.id,
                connectionId: connection.id,
                name,
                id: saw.id.toLowerCase(),
                version: saw.version
            }
        )

        if (result === 'archived') {
            return archived(c, project)
        }

        if (result !== 'deleted') {
            return result === 'stale' ? changed(c) : noValue(c)
        }

        tell(c, 'secret.deleted', target, existing)

        return c.body(null, 204)
    })

    return app
}
