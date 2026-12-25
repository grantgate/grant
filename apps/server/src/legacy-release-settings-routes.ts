// SPDX-License-Identifier: Apache-2.0
// The older release route's settings (.plan/15 §7.2), for the owners of the one organization it serves:
// which project each repository belongs to, and the shared secret. The secret only goes in: nothing here
// returns, logs or renders it, and setting it needs a recent sign-in (12 §6).

import { isFresh } from '@grantgate/auth'
import type { ReleaseType } from '@grantgate/config-model'
import type { Clock, IdGenerator } from '@grantgate/core'
import type { ConfigStore, LegacyShimStore, OrgSecretRow } from '@grantgate/db'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { LEGACY_SECRET_NAME } from './legacy-release-routes.ts'
import { legacyReleaseSetting } from './legacy-release-setting.ts'
import * as api from './legacy-release-settings-routes.docs.ts'
import { type OrgAuth, orgAccess, signInTooOld } from './org-access.ts'
import { problem } from './problem.ts'
import { releaseTypeReader } from './releases.ts'
import type { SecretVault } from './secret-vault.ts'

export type LegacyReleaseEvent = { orgId: string; actor: string } & (
    | { type: 'legacy_shim.settings_saved'; repositories: string[] }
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
    onEvent?: (event: LegacyReleaseEvent) => void
}

const BODY_LIMIT = 64 * 1024
const MAX_REPOSITORIES = 100
/** Long enough that guessing is hopeless, whatever the limits let through. */
const MIN_SECRET = 32
const MAX_SECRET = 1024

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
const UNFIT = /[\u0000-\u001f\u007f]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

/** One line without control characters or half of a surrogate pair, with no space at either end. */
const oneLine = (max: number) =>
    z
        .string()
        .min(1)
        .max(max)
        .refine((value) => value === value.trim(), 'Has a space or a line break at an end: remove it')
        .refine(
            (value) => !UNFIT.test(value),
            'Has a control character or half of a surrogate pair: remove it'
        )

const secretBody = z.strictObject({
    value: oneLine(MAX_SECRET).refine(
        (value) => value.length >= MIN_SECRET,
        `At least ${MIN_SECRET} characters`
    )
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
        .refine(
            (map) => Object.keys(map).length <= MAX_REPOSITORIES,
            `At most ${MAX_REPOSITORIES} repositories`
        )
})

type Repositories = z.infer<typeof settingBody>['repositories']

const pointerPart = (part: string) => part.replaceAll('~', '~0').replaceAll('/', '~1')

const takesApi = (type: ReleaseType) => type.detection.sources.some((source) => source.kind === 'api')

/** Field types the artifact of an old payload, one text, can be. */
const ARTIFACT_FIELDS = new Set(['text', 'url', 'image_ref'])

export function legacyReleaseSettingsRoutes(options: LegacyReleaseSettingsOptions): Hono {
    const { auth, store, vault, clock, ids, onEvent } = options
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
                    title: 'Body too large',
                    detail: `These settings may be at most ${BODY_LIMIT / 1024} KB.`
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
                    title: 'Not found',
                    detail: 'This Grant does not run the older release route for this organization.'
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
                    title: 'Owners only',
                    detail: 'Only owners of the organization can see or change these settings.'
                })
            }
        }

        return found
    }

    const invalid = (c: Context, errors: unknown[]) =>
        problem(c, {
            status: 422,
            code: 'validation.failed',
            title: 'Invalid settings',
            detail: 'Fix what errors lists and save again.',
            errors
        })

    const secretView = (row: Pick<OrgSecretRow, 'version' | 'fingerprint' | 'updatedAt'>) => ({
        version: row.version,
        fingerprint: row.fingerprint,
        updatedAt: row.updatedAt.toISOString()
    })

    /** What is wrong with what would be saved, against the projects as they are published now. */
    async function check(orgId: string, repositories: Repositories) {
        const issues: Array<{ pointer: string; code: string; message: string }> = []

        for (const [repository, { project: slug, artifactField }] of Object.entries(repositories)) {
            const at = `/repositories/${pointerPart(repository)}`
            const add = (pointer: string, code: string, message: string) => {
                issues.push({ pointer: `${at}/${pointer}`, code, message })
            }
            const project = await store.findProject(orgId, slug)

            // By its slug only: that is what the setting holds.
            if (!project || project.slug !== slug) {
                add('project', 'project_not_found', `This organization has no project ${slug}.`)
                continue
            }

            const published = await store.getPublished(project.id)

            if (!published) {
                add('project', 'not_published', `Publish project ${slug} first, then map it.`)
                continue
            }

            const read = releaseTypesOf(published)

            if (!read.ok) {
                add(
                    'project',
                    'config_unreadable',
                    `This version of Grant cannot read the published configuration of project ${slug}. Upgrade Grant, or publish the configuration again.`
                )
                continue
            }

            if (!read.types.some(takesApi)) {
                add(
                    'project',
                    'no_api_type',
                    `No release type of ${slug} accepts releases from the API. Add it to a type's detection sources and publish.`
                )
                continue
            }

            for (const [typeId, key] of Object.entries(artifactField)) {
                const pointer = `artifactField/${pointerPart(typeId)}`
                const type = read.types.find((candidate) => candidate.id === typeId)
                const field = type?.fields.find((candidate) => candidate.key === key)

                if (!type) {
                    add(pointer, 'unknown_type', `${slug} has no release type ${typeId}.`)
                } else if (!takesApi(type)) {
                    add(pointer, 'type_without_api', `${typeId} does not accept releases from the API.`)
                } else if (!field) {
                    add(pointer, 'unknown_field', `${typeId} has no field ${key}.`)
                } else if (!ARTIFACT_FIELDS.has(field.type)) {
                    add(pointer, 'field_type', `The field ${key} must be text, a URL or an image reference.`)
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

        return c.json({
            repositories: read?.data?.repositories ?? {},
            // False: what is saved cannot be read, and saving replaces it.
            readable: read?.success ?? true,
            secret: secret ? secretView(secret) : null
        })
    })

    app.put('/', describe(api.save, settingBody))
    app.put('/', async (c) => {
        const owner = await asOwner(c)

        if (!owner.ok) return owner.response

        const body = await readBody(c, settingBody)

        if (!body.ok) return invalid(c, body.issues)

        const { orgId, session } = owner.access
        const { repositories } = body.value
        const issues = await check(orgId, repositories)

        if (issues.length > 0) return invalid(c, issues)

        await store.saveLegacyShimSetting(
            { orgId },
            { secretName: LEGACY_SECRET_NAME, repositories },
            clock.now()
        )
        onEvent?.({
            type: 'legacy_shim.settings_saved',
            orgId,
            actor: `user:${session.user.id}`,
            repositories: Object.keys(repositories)
        })

        return c.json({ repositories })
    })

    app.put('/secret', describe(api.saveSecret, secretBody))
    app.put('/secret', async (c) => {
        const owner = await asOwner(c)

        if (!owner.ok) return owner.response

        const { orgId, session } = owner.access

        if (!isFresh(session, clock.now())) {
            return problem(c, signInTooOld('Setting the secret of the older release route', 'save it again'))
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
                title: 'Changed meanwhile',
                detail: 'The secret was changed at the same moment. Send it again.'
            })
        }

        onEvent?.({
            type: 'legacy_shim.secret_written',
            orgId,
            actor: `user:${session.user.id}`,
            version,
            fingerprint: item.fingerprint
        })

        return c.json({ secret: secretView({ ...item, updatedAt: now }) })
    })

    return app
}
