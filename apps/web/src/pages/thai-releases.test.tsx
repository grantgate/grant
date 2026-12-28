// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The releases pages in Thai, with the server’s own words left as they were.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import {
    container,
    releaseAt,
    render,
    scriptedPages,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

const published = {
    revisionId: 'r-1',
    number: 1,
    publishedAt: '2026-12-10T08:00:00.000Z',
    document: {
        schemaVersion: 1,
        project: { slug: 'web', name: 'Web' },
        releaseTypes: [
            {
                id: 'web',
                name: 'Web app',
                detection: { sources: [{ kind: 'manual' }] },
                matching: { tagPattern: { syntax: 'regex', value: 'v\\d+' } },
                fields: [{ key: 'image', label: 'Image', type: 'image_ref', required: true }]
            }
        ],
        environments: [{ id: 'staging', name: 'Staging', order: 1, color: 'yellow', protected: false }]
    }
}

const control = (id: string) => container.querySelector(`#${id}`) as HTMLInputElement
const text = () => container.textContent ?? ''

beforeEach(async () => {
    await chooseLocale('th')
})

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('the releases pages in Thai', () => {
    it('reads the list in Thai and keeps the server’s refusal as it was', async () => {
        server.published = published
        server.releases = [releaseAt('v1.2.0')]
        const rest = globalThis.fetch
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string, init?: RequestInit) =>
                url.startsWith('/api/v1/projects/web/releases?')
                    ? new Response(JSON.stringify({ code: 'unavailable', detail: 'Down for a moment.' }), {
                          status: 503,
                          headers: { 'content-type': 'application/json' }
                      })
                    : rest(url, init)
            )
        )

        await render('/projects/web/releases')
        await settle()

        expect(text()).toContain('Release ของ Web')
        expect(container.querySelector('.bar')?.getAttribute('aria-label')).toBe('กรอง Release')
        expect(text()).toContain('พร้อมและกำลังบิลด์')
        expect(text()).toContain('อ่านอีกครั้ง')
        expect(text()).toContain('Down for a moment.')
    })

    it('reads the new-release form in Thai and says a missing field in Thai', async () => {
        server.published = published
        server.projectPermissions = ['release.create']
        server.releaseProblem = {
            status: 422,
            body: {
                code: 'release.missing_fields',
                message: 'Missing fields.',
                detail: 'Missing fields.',
                details: { missing: ['image'] }
            }
        }

        await render('/projects/web/releases/new')
        await settle()
        // The client sends only filled fields, so the server names what is missing.
        await type(control('tag'), 'v1.2.0')
        await settle()
        const form = container.querySelector('form[aria-label="Release ใหม่"]')
        form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        await settle()

        expect(text()).toContain('สร้าง Release')
        expect(text()).toContain('ชนิด Release')
        expect(text()).toContain('ต้องระบุ Image')
        expect(text()).toContain('Missing fields.')
    })
})
