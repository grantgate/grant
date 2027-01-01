// SPDX-License-Identifier: Apache-2.0

import type { ProjectRow } from '@grantgate/db'
import { type Context, Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { problem } from './problem.ts'
import * as refusals from './project-secret-refusals.ts'

/** A value typed where the project, the connection or the name belongs. */
const MARK = 'SK_LIVE_NEVER_SAY_THIS'
const FIXED = '/api/v1/projects/{project}/secrets'

const answer = async (path: string, refuse: (c: Context) => Response) => {
    const app = new Hono()

    app.all('*', (c) => refuse(c))

    const response = await app.request(path)

    return response.text()
}

describe("the refusals of a project's secrets", () => {
    const project = { slug: 'web' } as ProjectRow

    it.each<[string, (c: Context) => Response]>([
        ['no project', refusals.noProject],
        ['a body too large', refusals.tooLarge],
        ['a name that is not one', refusals.badName],
        ['no connection', refusals.noConnection],
        ['no value', refusals.noValue],
        ['an archived project', (c) => refusals.archived(c, project)],
        ['a value changed', refusals.changed],
        ['a connection changed', (c) => refusals.connectionChanged(c, false)],
        ['a chat connection changed', (c) => refusals.connectionChanged(c, true)],
        ['a value an action reads', (c) => refusals.actionReads(c, 'API_TOKEN')],
        ['a value a channel posts to', (c) => refusals.channelPostsThere(c, 'ROOM_HOOK')],
        ['a name the connection keeps', (c) => refusals.nameReserved(c, 'SERVICE_ACCOUNT_KEY')],
        ['a text that is no address', (c) => refusals.notAnAddress(c, { hint: 'Copy it.' })],
        ['a wrong request', (c) => refusals.invalid(c, [])],
        [
            'anything else that refuses there, such as a cross-site request or a failure',
            (c) => problem(c, { status: 403, code: 'auth.forbidden', title: 'No', detail: 'No.' })
        ]
    ])('repeats nothing of the address: %s', async (_, refuse) => {
        for (const path of [
            `/api/v1/projects/${MARK}/secrets`,
            `/api/v1/projects/web/secrets/${MARK}/API_TOKEN`,
            `/api/v1/projects/web/secrets/0193/${MARK}`,
            `/api/v1/projects/${MARK}/more/secrets/x/`,
            `/api/v1/projects/${MARK}/Secrets/a/b`
        ]) {
            const text = await answer(path, refuse)

            expect(JSON.parse(text)).toMatchObject({ instance: FIXED })
            expect(text).not.toContain(MARK)
        }
    })

    it('leaves the address of every other request as it is', async () => {
        for (const path of ['/api/v1/projects/web/config/draft', '/api/v1/projects/secrets']) {
            const text = await answer(path, refusals.noProject)

            expect(JSON.parse(text)).toMatchObject({ instance: path })
        }
    })
})
