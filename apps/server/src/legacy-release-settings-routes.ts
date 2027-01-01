// SPDX-License-Identifier: Apache-2.0
// The older release route's settings (.plan/15 §7.2), for the owners of the one organization it serves:
// which project each repository belongs to, and the shared secret. The secret only goes in: nothing here
// returns, logs or renders it, and setting it needs a passkey confirmation (12 §6).

import { createHash } from 'node:crypto'
import { isFresh } from '@grantgate/auth'
import { canonicalJson, narrowedFields, type ReleaseType, takesSent } from '@grantgate/config-model'
import type { Clock, IdGenerator } from '@grantgate/core'
import type { ConfigStore, LegacyShimStore, OrgSecretRow } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { type Caller, type ClientIp, callerOf } from './client-ip.ts'
import { LEGACY_SECRET_NAME } from './legacy-release-routes.ts'
import { legacyReleaseSetting } from './legacy-release-setting.ts'
import * as api from './legacy-release-settings-routes.docs.ts'
import { type OrgAuth, orgAccess, stepUpRefusal, wordedStepUp } from './org-access.ts'
import { problem } from './problem.ts'
import { releaseTypeReader } from './releases.ts'
import type { SecretVault } from './secret-vault.ts'

type Mapping = z.infer<typeof legacyReleaseSetting>['repositories'][string]

/** A repository a save mapped, or no longer does: what it was mapped to, and what it is now. None is secret. */
export interface RepositoryChange {
    repository: string
    /** `unreadable`: what was saved could not be read, so it is not known. */
    before: Mapping | 'unreadable' | null
    after: Mapping | null
}

export type LegacyReleaseEvent = { orgId: string; actor: string } & Caller &
    (
        | { type: 'legacy_shim.settings_saved'; repositories: RepositoryChange[] }
        | { type: 'legacy_shim.secret_written'; version: number; fingerprint: string }
    )

export interface LegacyReleaseSettingsOptions {
    auth: OrgAuth
    /** GRANT_LEGACY_SHIM_ORG: without it, or in another organization, there are no settings. */
    organization: string | undefined
    store: Pick<
        LegacyShimStore,
        | 'findOrganizationBySlug'
        | 'getLegacyShimSetting'
        | 'saveLegacyShimSetting'
        | 'readOrgSecret'
        | 'writeOrgSecret'
    > &
        Pick<ConfigStore, 'findProject' | 'getPublished'>
    vault: Pick<SecretVault, 'seal' | 'holds'>
    clock: Clock
    ids: IdGenerator
    /** GRANT_TRUST_PROXY's address of the caller, kept with each event. */
    clientIp: ClientIp
    onEvent?: (event: LegacyReleaseEvent) => void
}

const BODY_LIMIT = 64 * 1024
const MAX_REPOSITORIES = 100
/** Long enough that guessing is hopeless, whatever the limits let through. */
const MIN_SECRET = 32
const MAX_SECRET = 1024

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
const UNFIT = /[\u0000-\u001f\u007f]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

const EDGES = 'Has a space or a line break at an end: remove it'
const UNFIT_TEXT = 'Has a control character or half of a surrogate pair: remove it'
const atMost = (max: number) => `At most ${max} characters`
const AT_LEAST = `At least ${MIN_SECRET} characters`
const TOO_MANY = `At most ${MAX_REPOSITORIES} repositories`
/** Zod's own words, set here because a page can send an empty name and says them in its language. */
const EMPTY = 'Too small: expected string to have >=1 characters'

/** What names each message of the schemas below, so that a page can say it in another language. */
const SCHEMA_WORDS = new Map<string, Words>(
    [
        said('validation.older_release.empty', { message: EMPTY }),
        said('validation.older_release.edges', { message: EDGES }),
        said('validation.older_release.unfit', { message: UNFIT_TEXT }),
        ...[100, 200, MAX_SECRET].map((max) =>
            said('validation.older_release.long', { params: { max }, message: atMost(max) })
        ),
        said('validation.older_release.short', { params: { min: MIN_SECRET }, message: AT_LEAST }),
        said('validation.older_release.repositories', {
            params: { max: MAX_REPOSITORIES },
            message: TOO_MANY
        })
    ].map(({ message, words }) => [message, words])
)

/** One line without control characters or half of a surrogate pair, with no space at either end. */
const oneLine = (max: number) =>
    z
        .string()
        .min(1, EMPTY)
        .max(max, atMost(max))
        .refine((value) => value === value.trim(), EDGES)
        .refine((value) => !UNFIT.test(value), UNFIT_TEXT)

const secretBody = z.strictObject({
    value: oneLine(MAX_SECRET).refine((value) => value.length >= MIN_SECRET, AT_LEAST)
})

const settingBody = z.strictObject({
    repositories: z
        .record(
            oneLine(200),
            z.strictObject({
                project: oneLine(100),
                artifactField: z.record(oneLine(100), oneLine(100))
            })
        )
        .refine((map) => Object.keys(map).length <= MAX_REPOSITORIES, TOO_MANY)
})

type Repositories = z.infer<typeof settingBody>['repositories']

const pointerPart = (part: string) => part.replaceAll('~', '~0').replaceAll('/', '~1')

const takesApi = (type: ReleaseType) => type.detection.sources.some((source) => takesSent(source, 'api'))

/** What to change so that `type`, which takes nothing from the API, can be given an artifact. */
function withoutApi(type: ReleaseType) {
    const narrowed = narrowedFields(type.detection.sources, 'api')
    const fields = narrowed.map((field) => `\`${field}\``).join(' and ')
    const change = fields
        ? `its \`api\` source names ${fields}, which no announcement does. Remove ${fields} from that source`
        : 'it has no detection source `api`. Add one'
    const message = `${type.id} does not accept releases from the API: ${change} and publish, or choose no field for it.`

    return fields
        ? said('legacy_shim.type_without_api.source', {
              params: { type: type.id, fields: [...narrowed] },
              message
          })
        : said('legacy_shim.type_without_api.none', { params: { type: type.id }, message })
}

/** Field types the artifact of an old payload, one text, can be. */
const ARTIFACT_FIELDS = new Set(['text', 'url', 'image_ref'])

/** The version of what is saved, or of nothing saved, as `If-Match` names it. */
const etagOf = (stored: unknown) =>
    stored === undefined ? '"none"' : `"${createHash('sha256').update(canonicalJson(stored)).digest('hex')}"`

/** Every repository mapped before the save or after it, those gone included. */
function changes(stored: unknown, repositories: Repositories): RepositoryChange[] {
    const read = stored === undefined ? undefined : legacyReleaseSetting.safeParse(stored)
    const before = read?.data?.repositories ?? {}
    const names = new Set([...Object.keys(before), ...Object.keys(repositories)])

    return [...names].map((repository) => ({
        repository,
        before:
            read?.success === false
                ? 'unreadable'
                : Object.hasOwn(before, repository)
                  ? (before[repository] ?? null)
                  : null,
        after: Object.hasOwn(repositories, repository) ? (repositories[repository] ?? null) : null
    }))
}

export function legacyReleaseSettingsRoutes(options: LegacyReleaseSettingsOptions): Hono {
    const { auth, store, vault, clock, ids, clientIp, onEvent } = options
    const releaseTypesOf = releaseTypeReader()
    const app = new Hono()

    app.use(
        '*',
        bodyLimit({
            maxSize: BODY_LIMIT,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    ...said('request.too_large.older_release', {
                        params: { kb: BODY_LIMIT / 1024 },
                        title: 'Body too large',
                        detail: `These settings may be at most ${BODY_LIMIT / 1024} KB.`
                    })
                })
        })
    )

    /** The caller as an owner of the organization the route serves, or the response that refuses them. */
    async function asOwner(c: Context) {
        const found = await orgAccess(c, auth)

        if (!found.ok) return found

        const { orgId, orgRole } = found.access
        const served = options.organization
            ? await store.findOrganizationBySlug(options.organization)
            : undefined

        if (served?.toLowerCase() !== orgId) {
            return {
                ok: false as const,
                response: problem(c, {
                    status: 404,
                    code: 'not_found',
                    ...said('not_found.older_release', {
                        title: 'Not found',
                        detail: 'This Grant does not run the older release route for this organization.'
                    })
                })
            }
        }

        // Owners alone: admins hold every permission, and still not this.
        if (!orgRole.split(',').some((role) => role.trim() === 'owner')) {
            return {
                ok: false as const,
                response: problem(c, {
                    status: 403,
                    code: 'auth.forbidden',
                    ...said('auth.forbidden.older_release', {
                        title: 'Owners only',
                        detail: 'Only owners of the organization can see or change these settings.'
                    })
                })
            }
        }

        return found
    }

    const invalid = (c: Context, errors: Array<{ message: string }>) =>
        problem(c, {
            status: 422,
            code: 'validation.failed',
            ...said('validation.failed.older_release', {
                title: 'Invalid settings',
                detail: 'Fix what is listed and save again.'
            }),
            errors: errors.map((error) => {
                const words = SCHEMA_WORDS.get(error.message)

                return words ? { ...error, words } : error
            })
        })

    const secretView = (row: Pick<OrgSecretRow, 'version' | 'fingerprint' | 'updatedAt'>) => ({
        version: row.version,
        fingerprint: row.fingerprint,
        updatedAt: row.updatedAt.toISOString()
    })

    /** What is wrong with what would be saved, against the projects as they are published now. */
    async function check(orgId: string, repositories: Repositories) {
        const issues: Array<{ pointer: string; code: string; message: string; words: Words }> = []

        for (const [repository, { project: slug, artifactField }] of Object.entries(repositories)) {
            const at = `/repositories/${pointerPart(repository)}`
            const add = (pointer: string, code: string, text: { message: string; words: Words }) => {
                issues.push({ pointer: `${at}/${pointer}`, code, ...text })
            }
            const project = await store.findProject(orgId, slug)

            // By its slug only: that is what the setting holds.
            if (!project || project.slug !== slug) {
                const message = `This organization has no project ${slug}.`
                const params = { project: slug }
                add(
                    'project',
                    'project_not_found',
                    said('legacy_shim.project_not_found', { params, message })
                )
                continue
            }

            const published = await store.getPublished(project.id)

            if (!published) {
                const message = `Publish project ${slug} first, then map it.`
                add(
                    'project',
                    'not_published',
                    said('legacy_shim.not_published', { params: { project: slug }, message })
                )
                continue
            }

            const read = releaseTypesOf(published)

            if (!read.ok) {
                const message = `This version of Grant cannot read the published configuration of project ${slug}. Upgrade Grant, or publish the configuration again.`
                const params = { project: slug }
                add(
                    'project',
                    'config_unreadable',
                    said('legacy_shim.config_unreadable', { params, message })
                )
                continue
            }

            if (!read.types.some(takesApi)) {
                const message = `No release type of ${slug} accepts releases from the API. Give one a detection source \`api\` with no \`source\` or \`workflow\`, and publish.`
                add(
                    'project',
                    'no_api_type',
                    said('legacy_shim.no_api_type', { params: { project: slug }, message })
                )
                continue
            }

            for (const [typeId, key] of Object.entries(artifactField)) {
                const pointer = `artifactField/${pointerPart(typeId)}`
                const type = read.types.find((candidate) => candidate.id === typeId)
                const field = type?.fields.find((candidate) => candidate.key === key)

                if (!type) {
                    const message = `${slug} has no release type ${typeId}.`
                    const params = { project: slug, type: typeId }
                    add(pointer, 'unknown_type', said('legacy_shim.unknown_type', { params, message }))
                } else if (!takesApi(type)) {
                    add(pointer, 'type_without_api', withoutApi(type))
                } else if (!field) {
                    const message = `${typeId} has no field ${key}.`
                    const params = { type: typeId, field: key }
                    add(pointer, 'unknown_field', said('legacy_shim.unknown_field', { params, message }))
                } else if (!ARTIFACT_FIELDS.has(field.type)) {
                    const message = `The field ${key} must be text, a URL or an image reference.`
                    add(
                        pointer,
                        'field_type',
                        said('legacy_shim.field_type', { params: { field: key }, message })
                    )
                }
            }
        }

        return issues
    }

    app.get('/', describe(api.read))
    app.get('/', async (c) => {
        const owner = await asOwner(c)

        if (!owner.ok) return owner.response

        const scope = { orgId: owner.access.orgId }
        const saved = await store.getLegacyShimSetting(scope)
        const read = saved === undefined ? undefined : legacyReleaseSetting.safeParse(saved)
        const secret = await store.readOrgSecret(scope, LEGACY_SECRET_NAME)

        return c.json(
            {
                repositories: read?.data?.repositories ?? {},
                // False: what is saved cannot be read, and saving replaces it.
                readable: read?.success ?? true,
                secret: secret ? secretView(secret) : null
            },
            200,
            { etag: etagOf(saved) }
        )
    })

    const changed = (c: Context, status: 412 | 428, stored: unknown) =>
        problem(
            c,
            {
                status,
                code: 'legacy_shim.changed',
                ...(status === 428
                    ? said('legacy_shim.changed.if_match', {
                          title: 'If-Match required',
                          detail: 'Send If-Match with the ETag that GET answered, so nobody undoes a save they have not seen.'
                      })
                    : said('legacy_shim.changed.meanwhile', {
                          title: 'Changed meanwhile',
                          detail: 'The repositories were saved again after they were read. Load them again and reapply your change.'
                      }))
            },
            { etag: etagOf(stored) }
        )

    app.put('/', describe(api.save, settingBody))
    app.put('/', async (c) => {
        const owner = await asOwner(c)

        if (!owner.ok) return owner.response

        const { orgId, session } = owner.access
        const tag = c.req.header('if-match')?.trim()

        // The caller names the version it read (09 D-09.26): exactly the ETag given, no `W/`, no `*`.
        if (tag !== undefined && !/^"([0-9a-f]{64}|none)"$/.test(tag)) {
            return problem(c, {
                status: 400,
                code: 'validation.failed',
                ...said('validation.failed.older_release_if_match', {
                    title: 'If-Match not understood',
                    detail: 'Send If-Match with exactly the ETag that GET answered: not a weak (W/) one, and not *.'
                })
            })
        }

        const stored = await store.getLegacyShimSetting({ orgId })

        if (tag === undefined) return changed(c, 428, stored)
        if (tag !== etagOf(stored)) return changed(c, 412, stored)

        const body = await readBody(c, settingBody)

        if (!body.ok) return invalid(c, body.issues)

        const { repositories } = body.value
        const issues = await check(orgId, repositories)

        if (issues.length > 0) return invalid(c, issues)

        const setting = { secretName: LEGACY_SECRET_NAME, repositories }

        // Only over what was just compared: a save that got in since would be undone unseen.
        if (!(await store.saveLegacyShimSetting({ orgId }, setting, clock.now(), { read: stored }))) {
            return changed(c, 412, await store.getLegacyShimSetting({ orgId }))
        }

        onEvent?.({
            type: 'legacy_shim.settings_saved',
            orgId,
            actor: `user:${session.user.id}`,
            repositories: changes(stored, repositories),
            ...callerOf(c, clientIp)
        })

        return c.json({ repositories }, 200, { etag: etagOf(setting) })
    })

    app.put('/secret', describe(api.saveSecret, secretBody))
    app.put('/secret', async (c) => {
        const owner = await asOwner(c)

        if (!owner.ok) return owner.response

        // Judged again once the body is in: a sender may hold it back, long enough for the proof the
        // session had to be withdrawn.
        await c.req.text().catch(() => undefined)
        const sent = await asOwner(c)

        if (!sent.ok) return sent.response

        const { orgId, session } = sent.access

        if (!isFresh(session, clock.now())) {
            const what = 'Setting the secret of the older release route'
            const then = 'save it again'
            const refusal = await stepUpRefusal(auth, session.user.id, what, then, true, 'older_release')

            return problem(c, wordedStepUp(refusal, 'older_release'))
        }

        const body = await readBody(c, secretBody)

        if (!body.ok) return invalid(c, body.issues)

        const { value } = body.value
        const stored = await store.readOrgSecret({ orgId }, LEGACY_SECRET_NAME)
        const id = stored?.id ?? ids.next()

        // The same value again changes nothing.
        if (
            stored &&
            vault.holds({ slot: { orgId, secretId: id, version: stored.version }, sealed: stored }, value)
        ) {
            return c.json({ secret: secretView(stored) })
        }

        const version = (stored?.version ?? 0) + 1
        const item = {
            id,
            name: LEGACY_SECRET_NAME,
            version,
            ...vault.seal({ orgId, secretId: id, version }, value)
        }
        const now = clock.now()

        if (!(await store.writeOrgSecret({ orgId }, item, session.user.id, now))) {
            return problem(c, {
                status: 409,
                code: 'legacy_shim.changed',
                ...said('legacy_shim.changed.secret', {
                    title: 'Changed meanwhile',
                    detail: 'The secret was changed at the same moment. Send it again.'
                })
            })
        }

        onEvent?.({
            type: 'legacy_shim.secret_written',
            orgId,
            actor: `user:${session.user.id}`,
            version,
            fingerprint: item.fingerprint,
            ...callerOf(c, clientIp)
        })

        return c.json({ secret: secretView({ ...item, updatedAt: now }) })
    })

    return app
}
