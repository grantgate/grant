// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The releases pages against a scripted server (05 §5–6): filters kept in the URL, pages loaded on demand,
// and a release with its fields and what happened to it.

import { act } from 'react'
import { describe, expect, it } from 'vitest'
import {
    alert,
    button,
    container,
    press,
    releaseAt,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'
import { actorText, ageText, readReleaseSearch } from './releases.tsx'

scriptedPages()

/** Two release types: web lists its channel and its preview link, mobile its store build. */
const published = (fields: unknown[] = []) => ({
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
                fields: [
                    { key: 'channel', label: 'Channel', type: 'text', showOnList: true },
                    { key: 'preview', label: 'Preview', type: 'url', showOnList: true },
                    { key: 'notes', label: 'Notes', type: 'text' },
                    ...fields
                ]
            },
            { id: 'mobile', name: 'Mobile app' }
        ]
    }
})

const releasesSent = () => sent('GET', '').filter((request) => request.url.includes('/releases?'))
const lastQuery = () => new URL(releasesSent().at(-1)?.url as string, 'https://grant.test').searchParams
const rows = () => [...container.querySelectorAll('tbody tr')].map((row) => row.textContent)
const select = (label: string) =>
    [...container.querySelectorAll('label')]
        .find((element) => element.querySelector('span')?.textContent === label)
        ?.querySelector('select') as HTMLSelectElement

async function choose(field: HTMLSelectElement, value: string) {
    await act(async () => {
        field.value = value
        field.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}

describe('the releases list', () => {
    it('lists ready and building releases, newest first, with their type and status', async () => {
        server.published = published()
        server.releases = [
            releaseAt('v1.3.0', { status: 'building' }),
            releaseAt('m1.0.0', { type: 'mobile' }),
            releaseAt('v1.2.0', { status: 'failed' }),
            releaseAt('v1.1.0')
        ]
        await render('/projects/web/releases')

        expect(lastQuery().get('status')).toBe('ready,building')
        expect(rows()).toEqual([
            expect.stringMatching(/^v1\.3\.0BuildingWeb app9f2c1ab4e/),
            expect.stringMatching(/^m1\.0\.0Mobile app/),
            expect.stringMatching(/^v1\.1\.0Web app/)
        ])
        // Several types: no field columns, since each would hold one type's field only.
        expect(container.querySelector('thead')?.textContent).toBe('ReleaseTypeCommitAnnounced')

        const link = container.querySelector('tbody a') as HTMLAnchorElement
        expect(link.getAttribute('href')).toBe('/projects/web/releases/rel-v1.3.0')
    })

    it('keeps its filters in the URL, and sends only those it knows', async () => {
        server.published = published()
        server.releases = [releaseAt('v1.2.0', { status: 'failed' }), releaseAt('v1.1.0')]
        const router = await render('/projects/web/releases?status=failed&q=v1&extra=1')

        expect(lastQuery().get('status')).toBe('failed')
        expect(lastQuery().get('q')).toBe('v1')
        expect(rows()).toEqual([expect.stringMatching(/^v1\.2\.0Build failed/)])

        await choose(select('Status'), 'all')
        expect(lastQuery().has('status')).toBe(false)
        expect(router.state.location.search).toEqual({ status: 'all', q: 'v1' })

        await choose(select('Type'), 'mobile')
        expect(lastQuery().get('type')).toBe('mobile')
        expect(container.textContent).toContain('No release matches these filters.')

        await choose(select('Type'), '')
        await type(container.querySelector('input[type="search"]') as HTMLInputElement, '  1.1  ')
        await press('Find')
        expect(lastQuery().get('q')).toBe('1.1')
        expect(rows()).toEqual([expect.stringMatching(/^v1\.1\.0/)])
        expect(router.state.location.search).toEqual({ status: 'all', q: '1.1' })
    })

    it('drops a status it does not know rather than sending it', () => {
        expect(readReleaseSearch({ status: 'ready,shipped', type: '', q: 'v1' })).toEqual({ q: 'v1' })
        expect(readReleaseSearch({ status: 'ready,failed', type: 'web' })).toEqual({
            status: 'ready,failed',
            type: 'web'
        })
        expect(readReleaseSearch({ status: 7 })).toEqual({})
    })

    it('shows the fields of the one type listed, a link only for a web address', async () => {
        server.published = published()
        server.releases = [
            releaseAt('v1.1.0', {
                fields: { channel: 'beta', preview: 'https://preview.acme.test/1', notes: 'Hidden' }
            }),
            releaseAt('v1.0.0', { fields: { channel: 'stable', preview: 'javascript:alert(1)' } })
        ]
        await render('/projects/web/releases?type=web')

        expect(container.querySelector('thead')?.textContent).toBe('ReleaseChannelPreviewCommitAnnounced')
        expect(rows()[0]).toContain('betahttps://preview.acme.test/1')
        expect(rows()[0]).not.toContain('Hidden')
        expect(container.querySelectorAll('tbody a[target="_blank"]')).toHaveLength(1)
        expect(rows()[1]).toContain('stablejavascript:alert(1)')
    })

    it('loads the next page when asked', async () => {
        server.releases = Array.from({ length: 60 }, (_, at) => releaseAt(`v1.0.${59 - at}`))
        await render('/projects/web/releases')

        expect(rows()).toHaveLength(50)
        await press('Load more')
        expect(rows()).toHaveLength(60)
        expect(lastQuery().get('cursor')).toBe('50')
        expect(button('Load more')).toBeUndefined()
    })

    it('says what to do when nothing is ready or building, and lists releases before any publish', async () => {
        await render('/projects/web/releases')

        expect(container.textContent).toContain('No release is ready or building.')
        // Without a published configuration, the type is shown by its id.
        server.releases = [releaseAt('v1.0.0')]
        await choose(select('Status'), 'all')
        expect(rows()).toEqual([expect.stringMatching(/^v1\.0\.0web/)])
    })

    it('says when the project is not there', async () => {
        await render('/projects/typo/releases')

        expect(container.textContent).toContain('There is no project typo in this organization.')
    })
})

describe('a release', () => {
    it('shows its fields by label, where it came from, and what happened to it', async () => {
        server.published = published()
        server.releases = [
            releaseAt('v1.1.0', {
                status: 'superseded',
                supersededBy: 'rel-v1.2.0',
                revision: 2,
                url: 'https://ci.acme.test/run/9',
                fields: { channel: 'beta', removed: { size: 3 } }
            }),
            releaseAt('v1.2.0')
        ]
        server.releaseEvents['rel-v1.1.0'] = [
            {
                id: 1,
                type: 'announced',
                actor: 'token:t-1',
                payload: {},
                createdAt: '2026-12-10T09:00:00.000Z'
            },
            {
                id: 2,
                type: 'superseded',
                actor: 'system',
                payload: { by: 'rel-v1.2.0' },
                createdAt: '2026-12-10T09:30:00.000Z'
            }
        ]
        await render('/projects/web/releases/rel-v1.1.0')

        const text = container.textContent as string
        expect(text).toContain('Superseded · Web app · announced by a CI token')
        expect(text).toContain('build 2')
        expect(text).toContain('Channelbeta')
        // A value the type no longer defines keeps its key.
        expect(text).toContain('removed{"size":3}')
        expect(text).toContain('2026-12-10 09:00:00 Announced, by a CI token')
        expect(text).toContain('Superseded by a newer release, by Grant{"by":"rel-v1.2.0"}')
        expect(
            (container.querySelector('a[href="/projects/web/releases/rel-v1.2.0"]') as HTMLAnchorElement)
                .textContent
        ).toBe('a newer release')
        expect(container.querySelector('a[href="https://ci.acme.test/run/9"]')).not.toBeNull()
    })

    it('points to the project a release belongs to', async () => {
        server.projects = [...server.projects, { id: 'p-2', slug: 'api', name: 'API' }]
        server.releases = [releaseAt('v1.0.0', { projectId: 'p-2' })]
        await render('/projects/web/releases/rel-v1.0.0')

        expect(alert()).toBe('This release belongs to project API, not web.')
    })

    it('says when there is no such release', async () => {
        await render('/projects/web/releases/rel-nope')

        expect(alert()).toBe('There is no such release in this organization.')
    })
})

describe('moving around a project', () => {
    it('links the releases and the configuration of the project', async () => {
        await render('/projects/web')

        const nav = container.querySelector('nav[aria-label="Project"]') as HTMLElement
        expect(nav.querySelector('a[href="/projects/web/releases"]')?.textContent).toBe('Releases')
        expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe('Configuration')
    })

    it('links each project to its releases', async () => {
        await render('/projects')

        expect(container.querySelector('a[aria-label="Releases of Web"]')?.getAttribute('href')).toBe(
            '/projects/web/releases'
        )
    })

    it('names who announced a release, and how long ago', () => {
        expect(['token:1', 'user:2', 'connection:3', 'system', 'other'].map(actorText)).toEqual([
            'a CI token',
            'a person',
            'a connection',
            'Grant',
            'other'
        ])

        const now = Date.parse('2026-12-10T10:00:00Z')
        expect(ageText('2026-12-10T09:59:58Z', now)).toBe('just now')
        expect(ageText('2026-12-10T09:55:00Z', now)).toBe('5 minutes ago')
        expect(ageText('2026-12-09T10:00:00Z', now)).toBe('yesterday')
        expect(ageText('2026-10-01T10:00:00Z', now)).toBe('2026-10-01')
    })
})
