// SPDX-License-Identifier: Apache-2.0
// Grant's auth on Workers for the Workers test: Better Auth over D1, built per request from the bindings.
import { openD1 } from '@grantgate/db/d1'
import { createAuth } from './better-auth.ts'

interface Env {
    DB: Parameters<typeof openD1>[0]
    SECRET: string
    BASE_URL: string
    IDP_DISCOVERY: string
    IDP_CLIENT_ID: string
    IDP_CLIENT_SECRET: string
}

export default {
    fetch(request: Request, env: Env): Promise<Response> {
        const auth = createAuth({
            database: openD1(env.DB).authDatabase,
            baseURL: env.BASE_URL,
            secret: env.SECRET,
            oidc: [
                {
                    id: 'corp',
                    discoveryUrl: env.IDP_DISCOVERY,
                    clientId: env.IDP_CLIENT_ID,
                    clientSecret: env.IDP_CLIENT_SECRET
                }
            ],
            canCreateOrganization: () => true
        })
        // Cloudflare sets cf-connecting-ip itself; clients cannot forge it.
        return auth.handler(request, request.headers.get('cf-connecting-ip'))
    }
}
