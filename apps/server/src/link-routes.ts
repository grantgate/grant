// SPDX-License-Identifier: Apache-2.0
// What the confirm page shows for a chat link (08 §10.2). It reads and writes nothing, so opening, previewing
// or prefetching a link starts nothing. The page confirms with `POST /api/v1/runs`.

import type { Action, ColorToken } from '@grantgate/config-model'
import { inputSupported } from '@grantgate/core'
import { said } from '@grantgate/words'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { describe } from './api-docs.ts'
import * as api from './link-routes.docs.ts'
import type { LinkTokens } from './link-token.ts'
import { type OrgAuth, orgAccess } from './org-access.ts'
import { type PressedReads, readPressed } from './pressed.ts'
import { problem } from './problem.ts'

export interface LinkRouteOptions {
    auth: OrgAuth
    store: PressedReads
    tokens: LinkTokens
}

/** A page or answer whose address holds a link: not kept by a cache, and not sent on as a referrer. */
export const confidential: MiddlewareHandler = async (c, next) => {
    await next()
    c.header('cache-control', 'no-store')
    c.header('referrer-policy', 'no-referrer')
}

/** The one answer to a link that is wrong, altered, expired or another organization's. */
const invalid = (c: Context) =>
    problem(c, {
        status: 404,
        code: 'link.invalid',
        ...said('link.invalid', {
            title: 'Link not valid',
            detail: 'This link does not open anything for you. Press the button on the card again, and open the link signed in with an account in the organization the card belongs to.'
        })
    })

/**
 * A field as a page draws it. What only the server works out stays here: an expression, and the condition
 * that shows a field. A conditional field gets no default, which would be refused while the field is hidden.
 */
export function field(input: Action['inputs'][number]) {
    const { key, label, type, help, required, visibleWhen, options, default: preset } = input
    const conditional = visibleWhen !== null
    // An object is an expression, or no default.
    const literal = typeof preset !== 'object' || Array.isArray(preset)

    return {
        key,
        label,
        type,
        help,
        required,
        conditional,
        supported: inputSupported(input),
        default: literal && !conditional && type !== 'secret' ? preset : null,
        options: options?.remote ? [] : (options?.static ?? [])
    }
}

export function linkRoutes({ auth, store, tokens }: LinkRouteOptions): Hono {
    const app = new Hono()

    /** 409 for a member of the link's organization who is not working in it; nothing for anyone else. */
    async function chooseOrganization(c: Context, orgId: string) {
        const organizations = await auth.organizations(c.req.raw.headers)

        if (!organizations?.some((organization) => organization.id === orgId)) return undefined

        return problem(c, {
            status: 409,
            code: 'auth.organization_changed',
            ...said('auth.organization_changed.link', {
                title: 'Working in another organization',
                detail: 'This link belongs to an organization of yours that you are not working in. Choose it, then open the link again.'
            }),
            organizationId: orgId
        })
    }

    app.use('*', confidential)
    app.get('/:token', describe(api.link))
    app.get('/:token', async (c) => {
        const allowed = await orgAccess(c, auth)

        if (!allowed.ok) {
            // Its only 403: there is no organization to work in. A new session of a member of several has
            // none until one is chosen, so the link says which. Anyone else is answered as for any link.
            if (allowed.response.status !== 403) return allowed.response

            const check = tokens.verify(c.req.param('token'))
            const choose =
                check.ok || check.reason === 'expired'
                    ? await chooseOrganization(c, check.link.orgId)
                    : undefined

            return choose ?? allowed.response
        }

        const { session, orgId } = allowed.access
        const check = tokens.verify(c.req.param('token'))

        if (!check.ok && check.reason === 'invalid') return invalid(c)

        const { link } = check

        if (link.orgId !== orgId) return (await chooseOrganization(c, link.orgId)) ?? invalid(c)

        if (!check.ok) {
            return problem(c, {
                status: 410,
                code: 'link.expired',
                ...said('link.expired', {
                    title: 'Link expired',
                    detail: 'This link has ended. Press the button on the card again for a new one.'
                })
            })
        }

        const pressed = await readPressed(store, link)

        // Only Grant signs links, so a release of another project is not one of its own.
        if (pressed && pressed.project.id !== link.projectId) return invalid(c)

        if (!pressed) {
            return problem(c, {
                status: 404,
                code: 'not_found',
                ...said('not_found.link_release', {
                    title: 'Release not found',
                    detail: 'The release this link was made for is no longer in this organization.'
                })
            })
        }

        const { release, project, action, environment } = pressed

        return c.json({
            link: { id: link.id, expiresAt: link.expiresAt.toISOString() },
            organizationId: link.orgId,
            requester: { id: session.user.id, name: session.user.name, email: session.user.email },
            project: { id: project.id, slug: project.slug, name: project.name },
            release: {
                id: release.id,
                tag: release.tag,
                version: release.version.raw,
                type: release.releaseTypeId,
                status: release.status,
                revision: release.revision
            },
            pressedRevision: link.releaseRevision,
            configRevisionId: pressed.revisionId,
            action: action && {
                id: action.id,
                label: action.label,
                style: action.style,
                inputs: action.inputs.map(field)
            },
            environment: environment && {
                id: environment.id,
                name: environment.name,
                protected: environment.protected,
                // Where the document gives none, `parseConfig` fills one, though its type says otherwise.
                color: environment.color as ColorToken
            },
            outdated: pressed.outdated
        })
    })

    return app
}
