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

describe('one release in Thai', () => {
    it('re-translates a field fault when the language changes', async () => {
        await chooseLocale('en', false)
        server.published = {
            ...published,
            document: {
                ...published.document,
                releaseTypes: [
                    {
                        ...published.document.releaseTypes[0]!,
                        fields: [
                            ...published.document.releaseTypes[0]!.fields,
                            { key: 'extra', label: 'Extra', type: 'json' }
                        ]
                    }
                ]
            }
        }
        server.projectPermissions = ['release.create']

        await render('/projects/web/releases/new')
        await settle()
        await type(control('tag'), 'v1.2.0')
        await type(control('field-extra'), '{')
        await settle()
        const form = container.querySelector('form[aria-label="New release"]')
        form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        await settle()

        expect(text()).toContain('Extra is not JSON')

        await chooseLocale('th')
        await settle()

        expect(text()).toContain('Extra ไม่ใช่ JSON')
        expect(text()).not.toContain('Extra is not JSON')
    })

    it('reads one release in Thai with its server refusal left alone', async () => {
        server.published = published
        server.releases = [releaseAt('v1.2.0', { status: 'failed' })]
        const rest = globalThis.fetch
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string, init?: RequestInit) =>
                url.endsWith('/actions')
                    ? new Response(JSON.stringify({ code: 'unavailable', detail: 'Actions down.' }), {
                          status: 503,
                          headers: { 'content-type': 'application/json' }
                      })
                    : rest(url, init)
            )
        )

        await render('/projects/web/releases/rel-v1.2.0')
        await settle()

        expect(text()).toContain('รายละเอียด')
        expect(text()).toContain('สิ่งที่เกิดขึ้น')
        expect(text()).toContain('Run ของ Release นี้')
        expect(text()).toContain('Actions down.')
    })
})
