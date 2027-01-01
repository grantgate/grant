// SPDX-License-Identifier: Apache-2.0
// The refusals that routes of every area share are named, so that a page can say them in another language.

import type { AuthSession } from '@grantgate/auth'
import { VIEWER_HEADER } from '@grantgate/auth'
import { untold } from '@grantgate/words/testing'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { readJson } from './body.ts'
import { meRoutes } from './me.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import { ORGANIZATION_HEADER, type OrgAuth, orgAccess, stepUpRefusal, wordedStepUp } from './org-access.ts'
import { readPage } from './paging.ts'

const BASE = 'https://grant.test'
const ORG = '01900000-0000-7000-8000-00000000000a'
const OTHER = '01900000-0000-7000-8000-00000000000b'
const THIRD = '01900000-0000-7000-8000-00000000000c'

const session = (active: string | null): AuthSession =>
    ({ user: { id: 'u1' }, session: { activeOrganizationId: active } }) as AuthSession

/** Sign-in as the person's session, organizations and role would have it. */
function auth(
    state: {
        session?: AuthSession | null
        organizations?: { id: string }[] | null
        role?: string | null
    } = {}
) {
    return {
        getSession: async () => ({
            session: state.session === undefined ? session(ORG) : state.session,
            headers: new Headers()
        }),
        organizations: async () => (state.organizations === undefined ? [{ id: ORG }] : state.organizations),
        memberRole: async () => (state.role === undefined ? 'member' : state.role),
        stepUpLacks: async () => 'confirmation' as const,
        setActiveOrganization: async () => null
    } as unknown as OrgAuth & Parameters<typeof meRoutes>[0]
}

type Answer = Parameters<typeof untold>[0] & { words?: { id: string; params?: object } }

async function answered(response: Response) {
    const body = (await response.json()) as Answer
    expect(untold(body)).toEqual([])

    return body.words
}

async function refused(who: ReturnType<typeof auth>, headers: Record<string, string> = {}) {
    const app = new Hono().get('/', async (c) => {
        const found = await orgAccess(c, who)
        return found.ok ? c.json({}) : found.response
    })

    return answered(await app.request('/', { headers }))
}

describe('a refusal of access', () => {
    it.each([
        ['auth.unauthenticated.continue', auth({ session: null }), {}],
        ['auth.unauthenticated.continue', auth({ organizations: null }), {}],
        ['auth.session_changed.change', auth(), { [VIEWER_HEADER]: 'someone-else' }],
        ['auth.organization_changed.session', auth(), { [ORGANIZATION_HEADER]: OTHER }],
        ['auth.no_organization.none', auth({ organizations: [] }), {}],
        [
            'auth.no_organization.chosen',
            auth({ session: session(OTHER), organizations: [{ id: ORG }, { id: THIRD }] }),
            {}
        ],
        [
            'auth.no_organization.several',
            auth({ session: session(null), organizations: [{ id: ORG }, { id: OTHER }] }),
            {}
        ],
        ['auth.no_organization.removed', auth({ role: null }), {}]
    ] as const)('names %s', async (id, who, headers) => {
        expect(await refused(who, headers)).toEqual({ id })
    })
})

describe('the signed-in person’s routes', () => {
    const post = (who: ReturnType<typeof auth>) =>
        meRoutes(who).request('/active-org', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ organizationId: OTHER })
        })

    it('names that nobody is signed in', async () => {
        const nobody = auth({ session: null })

        expect(await answered(await meRoutes(nobody).request('/'))).toEqual({
            id: 'auth.unauthenticated.continue'
        })
        expect(await answered(await post(nobody))).toEqual({ id: 'auth.unauthenticated.continue' })
        // Signed out between reading the session and writing it.
        expect(await answered(await post(auth()))).toEqual({ id: 'auth.unauthenticated.continue' })
    })

    it('names an organization the person is not in', async () => {
        expect(await answered(await post(auth({ role: null })))).toEqual({ id: 'not_found.organization' })
    })
})

describe('a refusal before a route', () => {
    it('names a request from another site', async () => {
        const response = await createApp({ version: 'test', baseUrl: BASE }).request('/api/v1/projects', {
            method: 'POST',
            headers: { cookie: '__Host-grant_session=u1', origin: 'https://elsewhere.test' }
        })

        expect(await answered(response)).toEqual({
            id: 'auth.forbidden.cross_site',
            params: { origin: BASE }
        })
    })

    it('names a body that is not JSON', () => {
        const read = readJson('{', undefined as never)
        const [issue] = read.ok ? [] : read.issues

        expect(issue?.message).toBe('Send a JSON body.')
        expect(issue).toMatchObject({ words: { id: 'request.not_json' } })
    })

    it('names a page that cannot be read, and what is wrong with it', async () => {
        const app = new Hono().get('/', (c) => {
            const page = readPage(c, () => null)
            return page.ok ? c.json({}) : page.response
        })
        const response = await app.request('/?limit=0&cursor=bm8')
        const body = (await response.clone().json()) as { errors: Answer[] }

        expect(await answered(response)).toEqual({ id: 'validation.failed.page', params: { max: 200 } })
        expect(body.errors.map((each) => [each.words, untold(each)])).toEqual([
            [{ id: 'validation.page_cursor' }, []],
            [{ id: 'validation.page_limit', params: { max: 200 } }, []]
        ])
    })
})

describe('a step-up refusal on a page of settings', () => {
    const lacking = (lacks: 'confirmation' | 'passkey' | { unavailable: string }) =>
        ({ stepUpLacks: async () => lacks }) as unknown as OrgAuth
    const minutes = { minutes: 5 }

    describe.each(['invite', 'admin', 'older_release', 'limits', 'secret'] as const)('of %s', (of) => {
        it.each([
            ['auth.step_up_required', 'confirmation', minutes],
            ['auth.passkey_required', 'passkey', minutes],
            [
                'auth.passkey_unavailable',
                { unavailable: 'no address is configured' },
                { ...minutes, why: 'no address is configured' }
            ]
        ] as const)('names %s', async (code, lacks, params) => {
            const refusal = await stepUpRefusal(lacking(lacks), 'u1', 'Inviting', 'retry', true, of)
            const named = wordedStepUp(refusal, of)

            expect(named.words).toEqual({ id: `${code}.${of}`, params })
            expect(untold(named)).toEqual([])
        })
    })
})
