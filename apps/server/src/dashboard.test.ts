// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterAll, describe, expect, it } from 'vitest'
import { serveDashboard } from './dashboard.ts'

const root = mkdtempSync(join(tmpdir(), 'grant-web-'))
mkdirSync(join(root, 'assets'))

for (const file of ['index.html', 'favicon.ico', 'favicon.svg', 'icon-192.png', 'manifest.webmanifest'])
    writeFileSync(join(root, file), file)

writeFileSync(join(root, 'assets', 'app-1.js'), 'script')

const app = new Hono()
serveDashboard(app, root)

afterAll(() => rmSync(root, { recursive: true, force: true }))

/** What a browser gets for an address: the status, the content type and the body. */
async function get(path: string) {
    const response = await app.request(path)

    return [response.status, response.headers.get('content-type'), await response.text()]
}

describe('serveDashboard', () => {
    it.each([
        ['/favicon.ico', 'image/x-icon', 'favicon.ico'],
        ['/favicon.svg', 'image/svg+xml; charset=utf-8', 'favicon.svg'],
        ['/icon-192.png', 'image/png', 'icon-192.png'],
        ['/manifest.webmanifest', 'application/manifest+json', 'manifest.webmanifest'],
        ['/assets/app-1.js', 'text/javascript; charset=utf-8', 'script']
    ])('serves the file %s as %s', async (path, type, body) => {
        expect(await get(path)).toEqual([200, type, body])
    })

    it.each(['/', '/login', '/setup', '/l/a.token', '/projects/web/runs', '/connections/new', '/apis'])(
        'gives the page for %s',
        async (path) => {
            expect(await get(path)).toEqual([200, 'text/html; charset=utf-8', 'index.html'])
        }
    )

    const nothing = [404, 'text/plain; charset=UTF-8', '404 Not Found']

    it.each([
        '/apple-touch-icon-precomposed.png',
        '/robots.txt',
        '/assets/app-0.js',
        '/assets/',
        '/licences/OFL-none.txt',
        '/OLD.ICO',
        '/.env',
        '/.env.local',
        '/.git/config'
    ])('answers 404 for the file %s that is not there, not the page', async (path) => {
        expect(await get(path)).toEqual(nothing)
    })

    it.each(['/api', '/api/v1/nope', '/api/auth', '/hooks/nope', '/internal/nope'])(
        'answers 404 for %s, which is the server’s own, not the page',
        async (path) => {
            expect(await get(path)).toEqual(nothing)
        }
    )
})
