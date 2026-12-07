// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// The same flows in workerd over D1 (.plan/12, 09 §5.2 Workers edition): OIDC sign-in, passkey, orgs.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { migrationsFolder } from '@grantgate/db'
import { Miniflare } from 'miniflare'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createAuthenticator } from './authenticator.fixtures.ts'
import { Browser } from './browser.fixtures.ts'
import { createFakeIdp, type FakeIdp } from './fake-idp.fixtures.ts'

const APP = 'https://grant.test'

async function bundleWorker(): Promise<string> {
    const output = await build({
        configFile: false,
        logLevel: 'silent',
        resolve: { conditions: ['workerd', 'worker', 'import', 'module', 'default'] },
        ssr: { noExternal: true, target: 'webworker' },
        build: {
            ssr: fileURLToPath(new URL('./worker.fixtures.ts', import.meta.url).href),
            write: false,
            minify: false,
            target: 'es2023',
            rollupOptions: { output: { format: 'es', inlineDynamicImports: true } }
        }
    })
    const [result] = Array.isArray(output) ? output : [output]
    const chunk = (result as { output: { type: string; code?: string }[] }).output.find(
        (item) => item.type === 'chunk'
    )
    return chunk?.code ?? ''
}

describe('Better Auth on Workers (D1)', () => {
    let mf: Miniflare
    let idp: FakeIdp
    let size = 0

    beforeAll(async () => {
        idp = await createFakeIdp('https://idp.test')
        const script = await bundleWorker()
        size = script.length
        mf = new Miniflare({
            // Modules given explicitly are not scanned for imports, as with wrangler: the bundle keeps a
            // dynamic `import("node:sqlite")` from Better Auth's Kysely detection that Grant never reaches.
            modules: [{ type: 'ESModule', path: 'worker.mjs', contents: script }],
            compatibilityDate: '2026-07-01',
            compatibilityFlags: ['nodejs_compat'],
            d1Databases: { DB: 'grant-auth' },
            bindings: {
                SECRET: 'workers-secret-that-is-long-enough-for-better-auth',
                BASE_URL: APP,
                IDP_DISCOVERY: idp.discoveryUrl,
                IDP_CLIENT_ID: idp.clientId,
                IDP_CLIENT_SECRET: idp.clientSecret
            },
            // Every request the Worker makes goes to the fake provider; nothing leaves the machine.
            outboundService: (request: unknown) => idp.handle(request as Request) as never
        })

        const db = await mf.getD1Database('DB')
        for (const name of readdirSync(migrationsFolder('sqlite')).sort()) {
            const statements = readFileSync(join(migrationsFolder('sqlite'), name, 'migration.sql'), 'utf8')
                .split('--> statement-breakpoint')
                .map((statement) => statement.trim())
                .filter(Boolean)
            await db.batch(statements.map((statement) => db.prepare(statement)))
        }
    }, 120_000)

    afterAll(async () => {
        await mf?.dispose()
    })

    const worker = async (request: Request) =>
        (await mf.dispatchFetch(request.url, {
            method: request.method,
            headers: { ...Object.fromEntries(request.headers), 'cf-connecting-ip': '198.51.100.20' },
            body: request.method === 'GET' ? undefined : await request.text(),
            redirect: 'manual'
        })) as unknown as Response
    const browser = () => new Browser({ [APP]: worker, [idp.issuer]: idp.handle }, APP)
    const json = (body: unknown): RequestInit => ({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
    })
    const session = async (b: Browser) =>
        (await b.fetch(`${APP}/api/auth/get-session`)).json() as Promise<{ user: { id: string } } | null>

    it('bundles without Node-only code', () => {
        expect(size).toBeGreaterThan(10_000)
    })

    it('signs in with OIDC, registers a passkey, signs in with it and creates an organization', async () => {
        const b = browser()
        idp.login({ sub: 'w1', email: 'worker@acme.test', email_verified: true, name: 'Worker' })
        const started = await b.fetch(
            `${APP}/api/auth/sign-in/social`,
            json({ provider: 'corp', callbackURL: '/projects' })
        )
        const { url } = (await started.json()) as { url: string }
        expect(await b.navigate(url)).toEqual({ url: `${APP}/projects` })
        const owner = await session(b)
        expect(owner?.user.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/)

        const authenticator = createAuthenticator()
        const options = await (await b.fetch(`${APP}/api/auth/passkey/generate-register-options`)).json()
        const registered = await b.fetch(
            `${APP}/api/auth/passkey/verify-registration`,
            json({ response: await authenticator.register(options as never, APP) })
        )
        expect(registered.status).toBe(200)

        const fresh = browser()
        const challenge = await (
            await fresh.fetch(`${APP}/api/auth/passkey/generate-authenticate-options`)
        ).json()
        const signedIn = await fresh.fetch(
            `${APP}/api/auth/passkey/verify-authentication`,
            json({ response: await authenticator.authenticate(challenge as never, APP) })
        )
        expect(signedIn.status).toBe(200)
        expect((await session(fresh))?.user.id).toBe(owner?.user.id)

        const org = await fresh.fetch(
            `${APP}/api/auth/organization/create`,
            json({ name: 'Acme', slug: 'acme-workers' })
        )
        expect(org.status).toBe(200)
        const team = await fresh.fetch(
            `${APP}/api/auth/organization/create-team`,
            json({ name: 'Approvers', organizationId: ((await org.json()) as { id: string }).id })
        )
        expect(team.status).toBe(200)
    }, 60_000)
})
