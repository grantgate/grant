// SPDX-License-Identifier: Apache-2.0
// An organization's connections over HTTP (.plan/09 §13, 11 §3, 13 §8). Every member may read them, to
// choose one while building a project; only people with `org.connections.manage` (owners and admins)
// create, change and delete them. Secrets are write-only: a value is sealed as it arrives, and nothing
// here ever returns, logs or renders one, only its name, version and fingerprint.

import { isFresh } from '@grantgate/auth'
import { type ConnectionLimits, connectionRefusal } from '@grantgate/config-model'
import type { ConnectorManifest, ExecutorManifest, Logger } from '@grantgate/connector-sdk'
import type { Clock, IdGenerator } from '@grantgate/core'
import {
    type ConfigStore,
    type ConnectionRow,
    type ConnectionStore,
    isConnectionNameClash,
    keptProjectIds,
    type ProjectRoleStore,
    type ProjectRow,
    type ProjectSecretRemoval,
    type SealedSecretRow
} from '@grantgate/db'
import { type Joined, said, type Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { type Caller, type ClientIp, callerOf } from './client-ip.ts'
import {
    checkConfig,
    checkSecrets,
    checkSentSecrets,
    keepsProjectAddresses,
    movesEverySecret
} from './connection-form.ts'
import {
    loosens,
    MAX_LIMIT_PROJECTS,
    type Stops,
    sameProjects,
    stoppedUses
} from './connection-limit-writes.ts'
import { type ConnectionLists, connectionLists, lookupRoutes, type ReadLookup } from './connection-lookups.ts'
import { type ConnectionTester, createConnectionTester, type RunTest } from './connection-test.ts'
import * as api from './connections.docs.ts'
import { hookUrlOf, takesHooks } from './connector-runtime.ts'
import { CONNECTORS, type ConnectorRegistry, LOCAL_EXECUTOR_MANIFESTS } from './connectors.ts'
import {
    forbidden,
    inProject,
    type OrgAccess,
    type OrgAuth,
    orgAccess,
    stepUpRefusal,
    wordedStepUp
} from './org-access.ts'
import { problem } from './problem.ts'
import { unstorable } from './project-config.ts'
import type { ProjectSecretEvent } from './project-secret-event.ts'
import { rateLimit } from './rate-limit.ts'
import type { SecretVault } from './secret-vault.ts'
import { UNSTORABLE } from './unstorable.ts'

export type ConnectionEvent = {
    type: 'connection.created' | 'connection.updated' | 'connection.deleted'
    connectionId: string
    orgId: string
    actor: string
    /** The connector's kind: `github`, `google_chat`, … */
    kind?: string
    /** Deleted only: its name, which can no longer be looked up once the row is gone. */
    name?: string
    /** Secrets written (created or given a new version) and removed, by name: never their values. */
    secretsWritten?: string[]
    secretsRemoved?: string[]
} & Caller

/** A project as a change of limits records it: its slug as it was then, where it is still there. */
export interface ListedProject {
    id: string
    slug?: string
}

/** Who may use a connection was changed: only the limits that changed, from and to. */
export type ConnectionLimitEvent = {
    type: 'connection.limited'
    connectionId: string
    orgId: string
    actor: string
    name: string
    projects?: { before: ListedProject[] | null; after: ListedProject[] | null }
    protectedOnly?: { before: boolean; after: boolean }
} & Caller

export interface ConnectionRouteOptions {
    auth: OrgAuth
    /** GRANT_BASE_URL, for the address a service is given to send its events to. */
    baseUrl: string
    store: Pick<
        ConnectionStore,
        | 'listConnections'
        | 'getConnection'
        | 'createConnection'
        | 'updateConnection'
        | 'deleteConnection'
        | 'readConnectionSecret'
        | 'recordConnectionStatus'
    > &
        Pick<ConnectionStore, 'projectsKeeping'> &
        Pick<ConfigStore, 'connectionUsages' | 'findProject' | 'getPublished' | 'listProjects'> &
        Pick<ProjectRoleStore, 'projectRolesOf'>
    vault: Pick<SecretVault, 'seal' | 'holds'>
    clock: Clock
    ids: IdGenerator
    registry?: ConnectorRegistry
    /** Runs the connector's test of a connection (11 §5.2); undefined when it has none. */
    test?: RunTest
    /** Shared with the health job, so in one process the two never test a version at once; else made from `test`. */
    tester?: ConnectionTester
    /** Reads one of a connection's lists with its connector (11 D-11.11). */
    lookup?: ReadLookup
    /** `lookup` behind its memory and limit, where another route shares them. */
    lists?: ConnectionLists
    /** Told of a list that could not be read, never of what it was of. */
    log?: Pick<Logger, 'warn'>
    /** GRANT_TRUST_PROXY's address of the caller, kept with each event. */
    clientIp: ClientIp
    onEvent?: (event: ConnectionEvent | ConnectionLimitEvent | ProjectSecretEvent) => void
}

/** An abort or a timeout: how a test stopped by its caller ends. */
const stoppedBy = (error: unknown) =>
    error instanceof DOMException && (error.name === 'AbortError' || error.name === 'TimeoutError')

/** A secret's value: a PEM private key is a few KB, so 32 KB leaves room without inviting files. */
export const MAX_SECRET_BYTES = 32 * 1024
export const MAX_SECRETS = 20
/** A connection's settings as JSON; secrets do not belong in them. */
export const MAX_CONFIG_BYTES = 16 * 1024
/** Tests of one connection in a minute: each signs in to the provider with its credentials. */
export const TEST_RATE = { max: 6, windowMs: 60_000 }
/** Every secret and the settings at their largest, with room to escape them as JSON (line breaks, quotes). */
const BODY_LIMIT = 2 * (MAX_SECRETS * MAX_SECRET_BYTES + MAX_CONFIG_BYTES) + 64 * 1024
/** The places a connection in use is named at, in the answer that refuses to delete it. */
const USAGES_SHOWN = 50
const NOT_ALLOWED = said('auth.forbidden.connections', {
    title: 'Needs org.connections.manage',
    detail: 'Only owners and admins of the organization can manage its connections.'
})
/** The title of every request for a connection that does not fit. */
const INVALID = 'Invalid connection'

/** The same names a configuration's `secrets[]` takes (03 §11). */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/

const NAME_MAX = 100
const NAME_LINE = said('validation.connection.name_line', { message: 'One line of text' })
const DEPTH = said('validation.connection.depth', {
    message: 'Nested too deep: keep settings a few levels deep'
})
const NOT_STORABLE = said('validation.connection.unstorable', {
    message: 'Has U+0000 or half of a surrogate pair, which cannot be stored: remove it'
})
const CONFIG_SIZE = said('validation.connection.config_size', {
    params: { kb: MAX_CONFIG_BYTES / 1024 },
    message: `At most ${MAX_CONFIG_BYTES / 1024} KB as JSON`
})
const HALVED = said('validation.connection.half_pair', {
    message:
        'Has half of a surrogate pair, which would be stored as another character: send the value as it is'
})
const SECRET_SIZE = said('validation.connection.secret_size', {
    params: { kb: MAX_SECRET_BYTES / 1024 },
    message: `At most ${MAX_SECRET_BYTES / 1024} KB`
})
const SECRET_NAMED = said('validation.connection.secret_name', {
    message: 'An upper-case name such as PRIVATE_KEY'
})
const SECRETS_MAX = said('validation.connection.secrets_max', {
    params: { max: MAX_SECRETS },
    message: `At most ${MAX_SECRETS} secrets`
})
/** What the schemas below say, by their English: an issue carries no more than that. */
const SAID_BY_SCHEMA = new Map(
    [NAME_LINE, DEPTH, NOT_STORABLE, CONFIG_SIZE, HALVED, SECRET_SIZE, SECRET_NAMED, SECRETS_MAX].map(
        (each) => [each.message, each.words]
    )
)

/** The issues of a body, each named where Grant has a sentence for it. */
const worded = (issues: readonly { pointer: string; code: string; message: string; words?: Words }[]) =>
    issues.map((issue) => {
        const { pointer, code, message } = issue
        // Of the name's length the schema's library writes the English.
        const length =
            pointer !== '/name'
                ? undefined
                : code === 'too_big'
                  ? said('validation.connection.name_long', { params: { max: NAME_MAX }, message }).words
                  : code === 'too_small'
                    ? said('validation.connection.name_empty', { message }).words
                    : undefined
        const words = issue.words ?? SAID_BY_SCHEMA.get(message) ?? length

        return words ? { ...issue, words } : issue
    })

const name = z
    .string()
    .trim()
    .min(1)
    .max(NAME_MAX)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value) && !UNSTORABLE.test(value), NAME_LINE.message)
const config = z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
    const cannot = unstorable(value)

    // Checked first: JSON.stringify of a document nested thousands deep throws instead of answering.
    if (cannot) {
        ctx.addIssue({
            code: 'custom',
            path: cannot.pointer,
            message: cannot.reason === 'depth' ? DEPTH.message : NOT_STORABLE.message
        })
        return
    }

    if (new TextEncoder().encode(JSON.stringify(value)).length > MAX_CONFIG_BYTES) {
        ctx.addIssue({ code: 'custom', message: CONFIG_SIZE.message })
    }
})
/** Half of a surrogate pair: UTF-8 cannot hold it, so sealing would store another value without a word. */
const HALF_PAIR = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
export const secretValue = z
    .string()
    .min(1)
    .refine((value) => !HALF_PAIR.test(value), HALVED.message)
    .refine((value) => new TextEncoder().encode(value).length <= MAX_SECRET_BYTES, SECRET_SIZE.message)
const secretMap = <T extends z.ZodType>(value: T) =>
    z
        .record(z.string().regex(SECRET_NAME, SECRET_NAMED.message), value)
        .refine((map) => Object.keys(map).length <= MAX_SECRETS, SECRETS_MAX.message)

/** Who may use it, as `ConnectionLimits` keeps it. */
const limitFields = {
    projectIds: z
        .array(z.guid())
        .max(MAX_LIMIT_PROJECTS)
        .nullable()
        .optional()
        .describe('The projects of the organization that may use it: null for every project, [] for none.'),
    protectedOnly: z
        .boolean()
        .optional()
        .describe('Whether its actions are sent only to protected environments.')
}

const createBody = z.strictObject({
    kind: z.string().min(1).max(100),
    name,
    config: config.optional(),
    secrets: secretMap(secretValue).optional(),
    ...limitFields
})
const updateBody = z.strictObject({
    /** The `rowVersion` read: a change made since, and this one is refused. */
    rowVersion: z.number().int().min(1).max(2_147_483_647),
    name: name.optional(),
    config: config.optional(),
    /** A value writes a secret (a new version when it exists); null removes it. */
    secrets: secretMap(secretValue.nullable()).optional(),
    confirmRemovedProjectSecrets: z
        .int()
        .min(1)
        .max(2_147_483_647)
        .optional()
        .describe(
            'With a change of address: how many secret values of projects the refusal said it removes. Refused again when there are another number by now.'
        ),
    ...limitFields,
    confirmStoppedUses: z
        .string()
        .max(64)
        .optional()
        .describe(
            'With tighter limits: the code the refusal gave with what they stop. Refused again when that is something else by now.'
        )
})

/** JSON with every object's keys in order, so two settings that differ only in key order compare equal. */
const canonical = (value: unknown): unknown =>
    Array.isArray(value)
        ? value.map(canonical)
        : value !== null && typeof value === 'object'
          ? Object.fromEntries(
                Object.keys(value)
                    .sort()
                    .map((key) => [key, canonical((value as Record<string, unknown>)[key])])
            )
          : value

const sameJson = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))

/** What may be shown of a connection: never a secret's value. */
export const connectionView = (
    row: ConnectionRow,
    baseUrl: string,
    registry: ConnectorRegistry = CONNECTORS,
    /** The reader manages the organization's connections, and so is told which projects may use it. */
    manages = false
) => {
    const manifest = registry.get(row.kind)

    return {
        id: row.id,
        kind: row.kind,
        kindName: manifest?.displayName ?? row.kind,
        name: row.name,
        config: row.config,
        // Not which projects: only whether one that is being created, in no list yet, may use it.
        everyProject: row.projectIds === null,
        ...(manages && { projectIds: row.projectIds && [...row.projectIds] }),
        // Told to every member, as a choice of connection for an action has to say it.
        protectedOnly: row.protectedOnly,
        status: row.status,
        statusDetail: row.statusDetail,
        ...(row.statusWords ? { statusWords: row.statusWords as Words | Joined } : {}),
        connectorVersion: row.connectorVersion,
        lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
        rowVersion: row.rowVersion,
        createdBy: row.createdBy,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        hookUrl: manifest && takesHooks(manifest) ? hookUrlOf(baseUrl, row.id) : null,
        secrets: row.secrets.map((item) => ({
            name: item.name,
            version: item.version,
            fingerprint: item.fingerprint,
            updatedAt: item.updatedAt.toISOString()
        }))
    }
}

/** What a builder is told of one executor kind: its manifest, named as a kind of connection is. */
const executorView = (executor: ExecutorManifest) => ({
    kind: executor.kind,
    name: executor.displayName,
    description: executor.description,
    mapping: executor.mapping,
    resultModes: executor.resultModes,
    defaultResultMode: executor.defaultResultMode,
    supportsCancel: executor.supportsCancel,
    supportsStatus: executor.supportsStatus,
    correlation: executor.correlation,
    snippet: executor.snippet,
    ...(executor.settings && { settings: executor.settings })
})

/** The kinds an organization may create, for the dashboard to offer. */
export const kindView = (manifest: ConnectorManifest) => ({
    kind: manifest.id,
    name: manifest.displayName,
    version: manifest.version,
    capabilities: manifest.capabilities,
    executorKinds: manifest.executors?.map((executor) => executor.kind) ?? [],
    executors: manifest.executors?.map(executorView) ?? [],
    /** Its settings and secrets, for the dashboard's form; null when it cannot be set up there. */
    connection: manifest.connection
        ? { ...manifest.connection, ...(keepsProjectAddresses(manifest) && { keepsAddresses: true }) }
        : null
})

/** The refusal of settings or secrets that do not fit the connector of a kind. */
const misfit = (kind: string) =>
    said('validation.failed.connection_misfit', {
        params: { kind },
        title: INVALID,
        detail: `Some settings do not fit ${kind} connections.`
    })

export function connectionRoutes(
    options: ConnectionRouteOptions
): Hono<{ Variables: { access: OrgAccess } }> {
    const app = new Hono<{ Variables: { access: OrgAccess } }>()
    const { store, vault, clock, ids, registry = CONNECTORS, clientIp } = options
    const view = (row: ConnectionRow, manages: boolean) =>
        connectionView(row, options.baseUrl, registry, manages)
    const manages = (access: OrgAccess) => access.permissions.has('org.connections.manage')

    const member = async (c: Context, next: () => Promise<void>) => {
        const allowed = await orgAccess(c, options.auth)

        if (!allowed.ok) {
            return allowed.response
        }

        c.set('access', allowed.access)
        await next()
    }

    // Who may change connections is decided before the body is read (09 §12).
    const manager = async (c: Context, next: () => Promise<void>) => {
        const allowed = await orgAccess(c, options.auth)

        if (!allowed.ok) {
            return allowed.response
        }

        if (!allowed.access.permissions.has('org.connections.manage')) {
            return forbidden(c, 'org.connections.manage', NOT_ALLOWED.detail, NOT_ALLOWED.words)
        }

        c.set('access', allowed.access)
        await next()
    }

    const limit = bodyLimit({
        maxSize: BODY_LIMIT,
        onError: (c) => {
            const max = Math.floor(BODY_LIMIT / 1024)

            return problem(c, {
                status: 413,
                code: 'request.too_large',
                ...said('request.too_large.connection', {
                    params: { max },
                    title: 'Body too large',
                    detail: `A connection request may be at most ${max} KB.`
                })
            })
        }
    })

    const notFound = (c: Context) =>
        problem(c, {
            status: 404,
            code: 'not_found',
            ...said('not_found.connection', {
                title: 'Connection not found',
                detail: 'There is no such connection in this organization.'
            })
        })

    const nameTaken = (c: Context, taken: string) =>
        problem(c, {
            status: 409,
            code: 'connection.name_taken',
            ...said('connection.name_taken', {
                params: { name: taken },
                title: 'Name in use',
                detail: `The organization already has a connection named "${taken}". Choose another name.`
            })
        })

    const invalid = (
        c: Context,
        answer: { title: string; detail: string; words: Words },
        errors: unknown[]
    ) => problem(c, { status: 422, code: 'validation.failed', ...answer, errors })

    /** What projects kept for a connection, told one by one: each was a value of one project. */
    const tellRemoved = (
        c: Context<{ Variables: { access: OrgAccess } }>,
        connectionId: string,
        removed: readonly ProjectSecretRemoval[]
    ) => {
        const { orgId, session } = c.get('access')

        for (const { id, ...value } of removed) {
            options.onEvent?.({
                type: 'secret.deleted',
                orgId,
                connectionId,
                secretId: id,
                ...value,
                actor: `user:${session.user.id}`,
                ...callerOf(c, clientIp)
            })
        }
    }

    /** Nothing was saved: the change of address would remove values the request did not say it knew of. */
    const holdsProjectSecrets = (c: Context, held: readonly ProjectSecretRemoval[]) => {
        const projects = new Set(held.map((value) => value.projectId)).size
        const values = held.length

        return problem(c, {
            status: 409,
            code: 'connection.project_secrets',
            ...said('connection.project_secrets', {
                params: { projects, values },
                title: 'Projects keep secrets for this address',
                detail: `Changing the address removes the secret values projects keep for this connection (values: ${values}, projects: ${projects}), so nothing was saved.`,
                hint: `To remove them and save, send the change again with "confirmRemovedProjectSecrets": ${values}. Each project then sets its values again.`
            }),
            projectSecrets: { projects, values }
        })
    }

    /** All of the organization's projects: a list names them by id, and records name them by slug. */
    const projectsOf = (orgId: string) => store.listProjects(orgId, { limit: Number.MAX_SAFE_INTEGER })

    /** The answer to a list that names what is no project of the organization. */
    const unknownProjects = (c: Context, projects: readonly ProjectRow[], listed: readonly string[]) => {
        const known = new Set(projects.map(({ id }) => id.toLowerCase()))
        const errors = listed.flatMap((id, index) =>
            known.has(id.toLowerCase())
                ? []
                : [
                      {
                          pointer: `/projectIds/${index}`,
                          code: 'unknown_project',
                          ...said('validation.failed.connection_project', {
                              params: { id },
                              message: `This organization has no project ${id}`
                          })
                      }
                  ]
        )

        return errors.length === 0
            ? undefined
            : problem(c, {
                  status: 422,
                  code: 'validation.failed',
                  ...said('validation.failed.connection_limits', {
                      title: 'Invalid connection',
                      detail: 'Only projects of this organization can be listed for a connection.'
                  }),
                  errors
              })
    }

    /** What changed of the limits, for the record; nothing where neither did. */
    const limited = (
        c: Context<{ Variables: { access: OrgAccess } }>,
        connection: { id: string; name: string },
        projects: readonly ProjectRow[],
        before: ConnectionLimits,
        after: ConnectionLimits
    ) => {
        const lists = !sameProjects(before.projectIds, after.projectIds)
        const protects = before.protectedOnly !== after.protectedOnly
        if (!lists && !protects) return

        const { orgId, session } = c.get('access')
        const slugs = new Map(projects.map(({ id, slug }) => [id, slug]))
        const named = (ids: readonly string[] | null) =>
            ids &&
            ids.map((id) => {
                const slug = slugs.get(id.toLowerCase())

                return { id: id.toLowerCase(), ...(slug !== undefined && { slug }) }
            })

        options.onEvent?.({
            type: 'connection.limited',
            connectionId: connection.id,
            orgId,
            actor: `user:${session.user.id}`,
            name: connection.name,
            ...(lists && { projects: { before: named(before.projectIds), after: named(after.projectIds) } }),
            ...(protects && {
                protectedOnly: { before: before.protectedOnly, after: after.protectedOnly }
            }),
            ...callerOf(c, clientIp)
        })
    }

    /** Nothing was saved: tighter limits stop what is published, which the request did not say it knew of. */
    const stopsUses = (c: Context, { stops, confirm }: { stops: Stops; confirm: string }) => {
        // Those past what was read are counted too, and said apart in `stops`.
        const projects = stops.projects.length + stops.unread

        return problem(c, {
            status: 409,
            code: 'connection.limits_stop_uses',
            ...said('connection.limits_stop_uses', {
                params: { projects, unread: stops.unread, confirm },
                title: 'Projects would stop using it',
                detail: `Saving this would stop what projects have published from going through this connection, so nothing was saved (projects: ${projects}, of which too many to look into, and so only possible: ${stops.unread}).`,
                hint: `To save anyway, send the change again with "confirmStoppedUses": "${confirm}".`
            }),
            stops,
            confirm
        })
    }

    /** Routes that name a connection always have the parameter; middleware typing loses that. */
    const idOf = (c: Context) => c.req.param('id') ?? ''

    /** A value sealed for this connection, the name and the version it will have. */
    const seal = (
        orgId: string,
        secretName: string,
        version: number,
        value: string,
        id = ids.next()
    ): SealedSecretRow => ({
        id,
        name: secretName,
        version,
        ...vault.seal({ orgId, secretId: id, version }, value)
    })

    app.get('/kinds', describe(api.kinds))
    app.get('/kinds', member, (c) =>
        c.json({
            items: [...registry.values()].map(kindView),
            localExecutors: LOCAL_EXECUTOR_MANIFESTS.map(executorView)
        })
    )

    app.get('/', describe(api.list))
    app.get('/', member, async (c) => {
        const { orgId } = c.get('access')
        const ref = c.req.query('project')
        const project = ref === undefined ? undefined : await store.findProject(orgId, ref)

        if (ref !== undefined && !project) {
            return problem(c, {
                status: 404,
                code: 'not_found',
                ...said('not_found.project', {
                    title: 'Project not found',
                    detail: 'There is no such project in this organization.'
                })
            })
        }

        // Of the project named, whether each may be used, and only to who configures it: asked of every
        // project in turn, it would tell a member which ones a connection lists.
        const there = project && (await inProject(c.get('access'), store, project.id, clock.now()))
        const asked = there?.permissions.has('project.configure') ? project : undefined
        const rows = await store.listConnections({ orgId })
        const own = manages(c.get('access'))
        const items = rows.map((row) => ({
            ...view(row, own),
            ...(asked && { projectMayUse: !connectionRefusal(row, asked.id, 'not_judged') })
        }))

        return c.json({ items } satisfies z.infer<typeof api.connectionList>)
    })

    app.get('/:id', describe(api.one))
    app.get('/:id', member, async (c) => {
        const { orgId } = c.get('access')
        const row = await store.getConnection({ orgId }, idOf(c))

        return row ? c.json(view(row, manages(c.get('access')))) : notFound(c)
    })

    app.post('/', describe(api.create, createBody))
    app.post('/', manager, limit, async (c) => {
        const { orgId, session } = c.get('access')
        const body = await readBody(c, createBody)

        if (!body.ok) {
            return invalid(
                c,
                said('validation.failed.connection_create', {
                    title: INVALID,
                    detail: 'Send {"kind": "…", "name": "…"}, and optionally "config" and "secrets" ({"NAME": "value"}).'
                }),
                worded(body.issues)
            )
        }

        const manifest = registry.get(body.value.kind)

        if (!manifest) {
            const { kind } = body.value
            const kinds = [...registry.keys()]
            const refusal = said('validation.failed.connection_kind', {
                params: { kind },
                title: INVALID,
                detail: `Grant has no connector "${kind}".`
            })

            return invalid(c, refusal, [
                {
                    pointer: '/kind',
                    code: 'unknown_kind',
                    ...said('validation.connection.use_kinds', {
                        params: { kinds },
                        message: `Use one of ${kinds.join(', ')}`
                    })
                }
            ])
        }

        if (!manifest.connection) {
            const refusal = said('validation.failed.connection_no_setup', {
                params: { kind: manifest.displayName },
                title: INVALID,
                detail: `${manifest.displayName} connections cannot be set up from here.`
            })

            return invalid(c, refusal, [
                {
                    pointer: '/kind',
                    code: 'no_setup',
                    ...said('validation.connection.no_setup', {
                        message: 'This connector declares no settings to fill in'
                    })
                }
            ])
        }

        const written = Object.keys(body.value.secrets ?? {})
        const checked = checkConfig(manifest.displayName, manifest.connection, body.value.config ?? {})
        const misfits = [
            ...checked.issues,
            ...checkSecrets(manifest.displayName, manifest.connection, written, new Set(written))
        ]

        if (misfits.length > 0) {
            return invalid(c, misfit(manifest.displayName), misfits)
        }

        const open: ConnectionLimits = { projectIds: null, protectedOnly: false }
        const limits: ConnectionLimits = {
            projectIds: keptProjectIds(body.value.projectIds) ?? null,
            protectedOnly: body.value.protectedOnly ?? false
        }
        const projects = limits.projectIds?.length ? await projectsOf(orgId) : []
        const unknownProject = unknownProjects(c, projects, limits.projectIds ?? [])

        if (unknownProject) return unknownProject

        const id = ids.next()
        const secrets = Object.entries(body.value.secrets ?? {}).map(([secretName, value]) =>
            seal(orgId, secretName, 1, value)
        )

        try {
            await store.createConnection({
                id,
                orgId,
                kind: manifest.id,
                name: body.value.name,
                config: checked.config,
                connectorVersion: manifest.version,
                createdBy: session.user.id,
                now: clock.now(),
                secrets,
                ...limits
            })
        } catch (error) {
            if (isConnectionNameClash(error)) {
                return nameTaken(c, body.value.name)
            }

            throw error
        }

        const row = await store.getConnection({ orgId }, id)

        if (!row) {
            throw new Error('A connection just created could not be read back.')
        }

        options.onEvent?.({
            type: 'connection.created',
            connectionId: id,
            orgId,
            actor: `user:${session.user.id}`,
            kind: manifest.id,
            secretsWritten: secrets.map((item) => item.name),
            ...callerOf(c, clientIp)
        })
        // A new connection had no limit, so one made with any is recorded as limited too.
        limited(c, row, projects, open, limits)
        return c.json(view(row, true), 201)
    })

    app.patch('/:id', describe(api.update, updateBody))
    app.patch('/:id', manager, limit, async (c) => {
        const { orgId, session } = c.get('access')
        const body = await readBody(c, updateBody)

        if (!body.ok) {
            return invalid(
                c,
                said('validation.failed.connection_update', {
                    title: INVALID,
                    detail: 'Send {"rowVersion": n}, with "name", "config" or "secrets" ({"NAME": "value"}, or null to remove one) to change.'
                }),
                worded(body.issues)
            )
        }

        const current = await store.getConnection({ orgId }, idOf(c))

        if (!current) {
            return notFound(c)
        }

        const stale = (rowVersion: number | undefined) =>
            problem(c, {
                status: 409,
                code: 'connection.changed',
                ...said('connection.changed.edit', {
                    title: 'Changed since you read it',
                    detail: 'Someone changed this connection after you opened it, so nothing was saved.',
                    hint: 'Open it again, then make your change.'
                }),
                ...(rowVersion !== undefined && { rowVersion })
            })

        // Versions come from what was read: a write since then is refused, by the store as well as here.
        if (body.value.rowVersion !== current.rowVersion) {
            return stale(current.rowVersion)
        }

        const existing = new Map(current.secrets.map((item) => [item.name, item]))
        const entries = Object.entries(body.value.secrets ?? {})
        const unknown = entries.filter(([secretName, value]) => value === null && !existing.has(secretName))

        if (unknown.length > 0) {
            return invalid(
                c,
                said('validation.failed.connection_secret_absent', {
                    title: INVALID,
                    detail: 'A secret to remove is not on this connection.'
                }),
                unknown.map(([secretName]) => ({
                    pointer: `/secrets/${secretName}`,
                    code: 'not_found',
                    ...said('validation.connection.no_secret', { message: 'No secret of this name' })
                }))
            )
        }

        // What the connection would hold: those it has, less those removed, with those added.
        const after = new Set(existing.keys())

        for (const [secretName, value] of entries) {
            if (value === null) {
                after.delete(secretName)
            } else {
                after.add(secretName)
            }
        }

        if (after.size > MAX_SECRETS) {
            const refusal = said('validation.failed.connection_secrets', {
                params: { max: MAX_SECRETS },
                title: INVALID,
                detail: `A connection has at most ${MAX_SECRETS} secrets.`
            })

            return invalid(c, refusal, [{ pointer: '/secrets', code: 'too_big', ...SECRETS_MAX }])
        }

        // Checked against what its connector declares, while this Grant still offers it.
        const connector = registry.get(current.kind)
        const checked =
            connector?.connection && body.value.config !== undefined
                ? checkConfig(connector.displayName, connector.connection, body.value.config, current.config)
                : undefined
        const misfits = connector?.connection
            ? [
                  ...(checked?.issues ?? []),
                  // Secrets are checked when they change, as settings are when sent: a rename alone is not
                  // refused for a secret the connection lacked before its connector declared it.
                  ...(body.value.secrets === undefined
                      ? []
                      : checkSecrets(
                            connector.displayName,
                            connector.connection,
                            entries.filter(([, value]) => value !== null).map(([secretName]) => secretName),
                            after
                        ))
              ]
            : []

        if (misfits.length > 0) {
            return invalid(c, misfit(`${connector?.displayName}`), misfits)
        }

        const config = checked?.config ?? body.value.config
        const retype =
            connector?.connection && config !== undefined
                ? checkSentSecrets(
                      connector.connection,
                      current.config,
                      config,
                      // Those kept from before: one removed now is sent nowhere.
                      new Set([...existing.keys()].filter((secretName) => after.has(secretName))),
                      entries.filter(([, value]) => value !== null).map(([secretName]) => secretName)
                  )
                : []

        if (retype.length > 0) {
            const kind = `${connector?.displayName}`
            const refusal = said('validation.failed.connection_retype', {
                params: { kind },
                title: INVALID,
                detail: `Some secrets of this ${kind} connection are needed again.`
            })

            return invalid(c, refusal, retype)
        }

        const put: SealedSecretRow[] = []
        const remove: string[] = []

        for (const [secretName, value] of entries) {
            const before = existing.get(secretName)

            if (value === null) {
                remove.push(secretName)
            } else if (before) {
                const sealed = (await store.readConnectionSecret({ orgId }, current.id, secretName))?.secret

                // The value it already holds (a form saved with the secret typed again) changes nothing.
                if (
                    sealed &&
                    vault.holds(
                        { slot: { orgId, secretId: sealed.id, version: sealed.version }, sealed },
                        value
                    )
                ) {
                    continue
                }

                put.push(seal(orgId, secretName, before.version + 1, value, before.id))
            } else {
                put.push(seal(orgId, secretName, 1, value))
            }
        }

        // The limits as they would be, judged against the ones stored, whose version the write names.
        const limits: ConnectionLimits = {
            projectIds:
                body.value.projectIds === undefined
                    ? current.projectIds
                    : (keptProjectIds(body.value.projectIds) ?? null),
            protectedOnly: body.value.protectedOnly ?? current.protectedOnly
        }
        const lists = !sameProjects(current.projectIds, limits.projectIds)
        const protects = current.protectedOnly !== limits.protectedOnly

        // Nothing to change: answered as it is, so it neither moves the version under someone else's edit
        // nor reads as an update.
        const edited = !(
            (body.value.name === undefined || body.value.name === current.name) &&
            (config === undefined || sameJson(config, current.config)) &&
            put.length === 0 &&
            remove.length === 0
        )

        if (!edited && !lists && !protects) {
            return c.json(view(current, true))
        }

        const projects = lists || protects ? await projectsOf(orgId) : []
        const unknownProject = unknownProjects(c, projects, lists ? (limits.projectIds ?? []) : [])

        if (unknownProject) return unknownProject

        if (loosens(current, limits) && !isFresh(c.get('access').session, clock.now())) {
            const what = 'Loosening who may use a connection'
            const refusal = await stepUpRefusal(
                options.auth,
                session.user.id,
                what,
                'send it again',
                true,
                'limits'
            )

            return problem(c, wordedStepUp(refusal, 'limits'))
        }

        const stops =
            lists || protects
                ? await stoppedUses(store, { orgId }, current.id, projects, current, limits)
                : undefined

        if (stops && stops.confirm !== body.value.confirmStoppedUses) {
            return stopsUses(c, stops)
        }

        // Sent as it is stored, it is not a change: the last test still holds.
        const moved = config !== undefined && !sameJson(config, current.config) ? config : undefined
        // Without the connector to say what a setting is for, any change may move where the secrets are sent.
        const movesAddress =
            moved && (!connector?.connection || movesEverySecret(connector.connection, current.config, moved))
        // What projects keep for this connection was set for the address it had.
        const settings = moved
            ? {
                  config: moved,
                  movesAddress: movesAddress
                      ? { confirmed: body.value.confirmRemovedProjectSecrets ?? 0 }
                      : (false as const)
              }
            : {}

        let result: Awaited<ReturnType<typeof store.updateConnection>>

        try {
            result = await store.updateConnection(
                { orgId },
                {
                    id: current.id,
                    expectedRowVersion: current.rowVersion,
                    ...(body.value.name !== undefined && { name: body.value.name }),
                    ...settings,
                    put,
                    remove,
                    ...(lists && { projectIds: limits.projectIds }),
                    ...(protects && { protectedOnly: limits.protectedOnly }),
                    by: session.user.id,
                    now: clock.now()
                }
            )
        } catch (error) {
            if (body.value.name !== undefined && isConnectionNameClash(error)) {
                return nameTaken(c, body.value.name)
            }

            throw error
        }

        if (result.status === 'not_found') {
            return notFound(c)
        }

        if (result.status === 'unconfirmed') {
            return holdsProjectSecrets(c, result.projectSecrets)
        }

        if (result.status !== 'updated') {
            // Another write won since this one read it: the version now, not the one read.
            return stale((await store.getConnection({ orgId }, current.id))?.rowVersion)
        }

        // Told before the read below: they are gone whatever it finds.
        tellRemoved(c, current.id, result.projectSecrets)

        // As are these: what was saved is recorded even where the connection is deleted meanwhile.
        if (edited) {
            options.onEvent?.({
                type: 'connection.updated',
                connectionId: current.id,
                orgId,
                actor: `user:${session.user.id}`,
                kind: current.kind,
                secretsWritten: put.map((item) => item.name),
                secretsRemoved: remove,
                ...callerOf(c, clientIp)
            })
        }
        limited(c, { id: current.id, name: body.value.name ?? current.name }, projects, current, limits)

        const row = await store.getConnection({ orgId }, current.id)

        return row ? c.json(view(row, true)) : notFound(c)
    })

    // Reaches the provider with the stored credentials, and records what it found: not an edit, so the
    // connection's version stays and no one's change is made stale by it. One test of a connection version
    // at a time in this process (a second asks the running one, as does the health job here), and a few a
    // minute: each signs in to the provider with the connection's credentials, whose rate limits its runs
    // share.
    const tester = options.tester ?? createConnectionTester({ store, test: options.test })
    const testLimit = rateLimit({ ...TEST_RATE, clock })

    app.post('/:id/test', describe(api.test))
    app.post('/:id/test', manager, async (c) => {
        const { orgId } = c.get('access')
        const row = await store.getConnection({ orgId }, idOf(c))

        if (!row) {
            return notFound(c)
        }

        if (row.status === 'disabled') {
            return problem(c, {
                status: 409,
                code: 'connection.disabled',
                ...said('connection.disabled.test', {
                    title: 'Turned off',
                    detail: 'This connection is turned off, so Grant does not use it, nor test it.',
                    hint: 'Turn it on first.'
                })
            })
        }

        let outcome: Awaited<ReturnType<ConnectionTester['test']>>

        try {
            outcome = await tester.test(row, { admit: () => testLimit.take(row.id) })
        } catch (error) {
            // The test this request joined was stopped by whoever started it (a health check out of time,
            // a shutdown): it found nothing about the connection. Anything else (the database, a bug) is a
            // server error, and is logged as one.
            if (!stoppedBy(error)) {
                throw error
            }

            return problem(c, {
                status: 503,
                code: 'connection.test_interrupted',
                ...said('connection.test_interrupted', {
                    title: 'Test stopped',
                    detail: 'The test of this connection was stopped before it finished, so it found nothing.',
                    hint: 'Test it again.'
                })
            })
        }

        if (outcome === 'limited') {
            c.header('retry-after', String(Math.ceil(testLimit.windowMs / 1000)))
            return problem(c, {
                status: 429,
                code: 'connection.test_limited',
                ...said('connection.test_limited', {
                    params: { max: testLimit.max },
                    title: 'Tested often',
                    detail: `A connection is tested at most ${testLimit.max} times a minute: each test signs in to the provider, whose limits its runs share.`,
                    hint: 'Test it again in a minute.'
                })
            })
        }

        if (!outcome) {
            const kind = registry.get(row.kind)?.displayName ?? row.kind

            return problem(c, {
                status: 422,
                code: 'connection.untestable',
                ...said('connection.untestable', {
                    params: { kind },
                    title: 'Cannot be tested',
                    detail: `${kind} connections cannot be tested from Grant yet.`
                })
            })
        }

        const { result, recorded } = outcome
        const tested = await store.getConnection({ orgId }, row.id)

        return c.json({
            status: result.status,
            checks: result.checks,
            checkedAt: result.checkedAt.toISOString(),
            recorded,
            ...(tested && { connection: view(tested, true) })
        } satisfies z.infer<typeof api.tested>)
    })

    app.delete('/:id', describe(api.remove))
    app.delete('/:id', manager, async (c) => {
        const { orgId, session } = c.get('access')
        // As stored: an id typed in capitals is the same connection, and the event names it as created.
        const id = idOf(c).toLowerCase()
        const current = await store.getConnection({ orgId }, id)
        let { status: result, projectSecrets } = await store.deleteConnection({ orgId }, id)
        let usages = result === 'in_use' ? await store.connectionUsages({ orgId }, id, USAGES_SHOWN) : []

        // Its last use was published away between the two reads: there is nothing left to tell, so try again.
        if (result === 'in_use' && usages.length === 0) {
            ;({ status: result, projectSecrets } = await store.deleteConnection({ orgId }, id))
            usages = result === 'in_use' ? await store.connectionUsages({ orgId }, id, USAGES_SHOWN) : []
        }

        if (result === 'not_found') {
            return notFound(c)
        }

        if (result === 'in_use') {
            const title = 'Connection in use'
            const detail = 'A project’s published configuration uses this connection, so it was not deleted.'

            return problem(c, {
                status: 409,
                code: 'connection.in_use',
                ...(usages.length > 0
                    ? said('connection.in_use.publish', {
                          title,
                          detail,
                          hint: 'Publish those projects without it first.'
                      })
                    : said('connection.in_use.again', {
                          title,
                          detail,
                          hint: 'Projects were published while it was being deleted: try again.'
                      })),
                // Where it is used, so the person knows what to change (the first ones; a project may use it often).
                usages
            })
        }

        tellRemoved(c, id, projectSecrets)
        options.onEvent?.({
            type: 'connection.deleted',
            connectionId: id,
            orgId,
            actor: `user:${session.user.id}`,
            kind: current?.kind,
            name: current?.name,
            ...callerOf(c, clientIp)
        })
        return c.body(null, 204)
    })

    const { lookup, log } = options
    const lists = options.lists ?? (lookup && connectionLists(lookup, { clock, ...(log && { log }) }))
    lookupRoutes(app, member, { store, clock, registry, ...(lists && { lists }), ...(log && { log }) })

    return app
}
