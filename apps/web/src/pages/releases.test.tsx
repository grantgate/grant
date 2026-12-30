// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The releases pages against a scripted server (05 §5–6): filters kept in the URL, pages loaded on demand,
// and a release with its fields and what happened to it.

import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { parsePlainSearch, stringifyPlainSearch } from '../search-params.ts'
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
import { actorText, readReleaseSearch } from './releases.tsx'
import { ageText, timeText } from './shown.ts'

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
        expect(container.querySelector('thead')?.textContent).toBe(
            'ReleaseTypeCommitWhere it ranAuthorsAnnounced'
        )

        const link = container.querySelector('tbody a') as HTMLAnchorElement
        expect(link.getAttribute('href')).toBe('/projects/web/releases/rel-v1.3.0')
    })

    it('keeps its filters in the URL, and sends only those it knows', async () => {
        server.published = published()
        server.releases = [releaseAt('v1.10.0', { status: 'failed' }), releaseAt('v1.1.0')]
        // As typed or shared by hand: `1.10` is the text 1.10, not the number 1.1.
        const router = await render('/projects/web/releases?status=failed&q=1.10&extra=1', true)
        const box = () => container.querySelector('input[type="search"]') as HTMLInputElement

        expect(lastQuery().get('status')).toBe('failed')
        expect(lastQuery().get('q')).toBe('1.10')
        expect(box().value).toBe('1.10')
        expect(box().maxLength).toBe(255)
        expect(rows()).toEqual([expect.stringMatching(/^v1\.10\.0Build failed/)])

        await choose(select('Status'), 'all')
        expect(lastQuery().has('status')).toBe(false)
        expect(router.state.location.search).toEqual({ status: 'all', q: '1.10' })
        expect(router.state.location.searchStr).toBe('?status=all&q=1.10')

        await choose(select('Type'), 'mobile')
        expect(lastQuery().get('type')).toBe('mobile')
        expect(container.textContent).toContain('No release matches these filters.')

        await choose(select('Type'), '')
        await type(box(), '  1.1.  ')
        await press('Find')
        expect(lastQuery().get('q')).toBe('1.1.')
        expect(rows()).toEqual([expect.stringMatching(/^v1\.1\.0/)])
        expect(router.state.location.search).toEqual({ status: 'all', q: '1.1.' })

        // Leaving the search by the project's Releases link empties the box with it.
        await act(async () =>
            (container.querySelector('nav a[href="/projects/web/releases"]') as HTMLElement).click()
        )
        await settle()
        expect(router.state.location.searchStr).toBe('')
        expect(box().value).toBe('')
    })

    it('reads search params as the text they are, and writes them so', () => {
        const read = parsePlainSearch('?q=1.40&type=2&q=other&__proto__=x')

        expect(read).toEqual({ q: '1.40', type: '2', ['__proto__']: 'x' })
        expect(Object.getPrototypeOf(read)).toBe(Object.prototype)
        expect(stringifyPlainSearch({ q: '1.4 & more', type: undefined })).toBe('?q=1.4%20%26%20more')
        // A tag's `+` is itself, both ways; escapes that are not UTF-8 stay as written.
        expect(parsePlainSearch('?q=v1.2.0+build&type=%E0%A4%A&empty')).toEqual({
            q: 'v1.2.0+build',
            type: '%E0%A4%A',
            empty: ''
        })
        expect(stringifyPlainSearch({ q: 'v1.2.0+build' })).toBe('?q=v1.2.0%2Bbuild')
        expect(stringifyPlainSearch({})).toBe('')
    })

    it('keeps a status it does not know, for the server to say which there are', async () => {
        expect(readReleaseSearch({ status: 'ready,shipped', type: '', q: 'v1' })).toEqual({
            status: 'ready,shipped',
            q: 'v1'
        })
        expect(readReleaseSearch({ status: 'ready,failed', type: 'web' })).toEqual({
            status: 'ready,failed',
            type: 'web'
        })
        expect(readReleaseSearch({ status: 7 })).toEqual({})

        await render('/projects/web/releases?status=Superseded')
        expect(lastQuery().get('status')).toBe('Superseded')
        expect(alert()).toContain(
            'Change Status (One or more of building, ready, failed, superseded, withdrawn'
        )
        expect(select('Status').value).toBe('Superseded')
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

        expect(container.querySelector('thead')?.textContent).toBe(
            'ReleaseChannelPreviewCommitWhere it ranAuthorsAnnounced'
        )
        expect(rows()[0]).toContain('betahttps://preview.acme.test/1')
        expect(rows()[0]).not.toContain('Hidden')
        expect(container.querySelectorAll('tbody a[target="_blank"]')).toHaveLength(1)
        expect(rows()[1]).toContain('stablejavascript:alert(1)')
    })

    it('tells types apart when a type the configuration no longer has is listed', async () => {
        const current = published()
        current.document.releaseTypes = current.document.releaseTypes.slice(0, 1)
        server.published = current
        server.releases = [releaseAt('v2.0.0'), releaseAt('l1.0.0', { type: 'legacy' })]
        await render('/projects/web/releases')

        expect(container.querySelector('thead')?.textContent).toBe(
            'ReleaseTypeCommitWhere it ranAuthorsAnnounced'
        )
        expect(rows()).toEqual([
            expect.stringMatching(/^v2\.0\.0Web app/),
            expect.stringMatching(/^l1\.0\.0legacy/)
        ])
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
        // Any status, and still none: there is no release yet, not one that filters hide.
        await choose(select('Status'), 'all')
        expect(container.textContent).toContain('This project has no release yet. Announce one from CI')
        // Without a published configuration, the type is shown by its id.
        server.releases = [releaseAt('v1.0.0')]
        await choose(select('Status'), '')
        expect(rows()).toEqual([expect.stringMatching(/^v1\.0\.0web/)])
        // Nor is there a name to head the page with.
        expect(container.querySelector('h1')?.textContent).toBe('Releases')
    })

    it('is headed by the project’s published name, where the URL holds its id', async () => {
        const config = published()

        server.published = {
            ...config,
            document: { ...config.document, project: { slug: 'web', name: 'Acme Web' } }
        }
        await render('/projects/p-1/releases')

        expect(container.querySelector('h1')?.textContent).toBe('Releases of Acme Web')
    })

    it('says when the project is not there', async () => {
        await render('/projects/typo/releases')

        // Said once, though both the releases and the configuration are not found.
        expect([...container.querySelectorAll('[role="alert"]')].map((note) => note.textContent)).toEqual([
            'There is no project typo in this organization.'
        ])
    })
})

describe('a release', () => {
    it('shows its fields by label, where it came from, and what happened to it', async () => {
        // A field named as a property every object has is shown only when the release has a value for it.
        server.published = published([{ key: 'constructor', label: 'Constructor', type: 'text' }])
        server.releases = [
            releaseAt('v1.1.0', {
                status: 'superseded',
                supersededBy: 'rel-v1.2.0',
                revision: 2,
                url: 'https://ci.acme.test/run/9',
                fields: { channel: 'beta', removed: { size: 3 } },
                authors: [
                    { name: 'Ann <b>Lee</b>', login: 'ann', commits: 6 },
                    { name: 'Bo', login: null, commits: 1 },
                    { name: 'Cy', login: null, commits: 0 }
                ]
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
        expect(container.querySelector('header .stamp')?.textContent).toBe('Superseded')
        expect(text).toContain('Web app')
        expect(text).toContain('announced by a CI token')
        expect(text).toContain('build 2')
        expect(text).toContain('Channelbeta')
        // Names are text, never markup.
        expect(text).toContain('AuthorsAnn <b>Lee</b> (6 commits), Bo (1 commit), Cy')
        // A value the type no longer defines keeps its key.
        expect(text).toContain('removed{"size":3}')
        expect(text).not.toContain('Constructor')
        expect(text).toContain(`${timeText('2026-12-10T09:00:00.000Z')} Announced, by a CI token`)
        expect(text).not.toContain('Older events')
        expect(text).toContain('Superseded by a newer release, by Grant{"by":"rel-v1.2.0"}')
        expect(
            (container.querySelector('a[href="/projects/web/releases/rel-v1.2.0"]') as HTMLAnchorElement)
                .textContent
        ).toBe('a newer release')
        expect(container.querySelector('a[href="https://ci.acme.test/run/9"]')).not.toBeNull()
    })

    const change = (message: string, more: object = {}) => ({
        sha: '',
        message,
        author: null,
        pr: null,
        prUrl: null,
        issues: [],
        committedAt: null,
        ...more
    })

    it('shows a handful of its changes until asked for all, and a link to its build log', async () => {
        server.releases = [releaseAt('v1.0.0', { buildUrl: 'https://ci.acme.test/runs/7', changesCount: 7 })]
        server.releaseChanges['rel-v1.0.0'] = [
            change('feat: add the thing', {
                sha: '0123456789abcdef',
                author: { name: 'Ann', login: 'ann' },
                pr: 12,
                prUrl: 'https://git.acme.test/pulls/12',
                issues: ['WEB-1', 'WEB-2']
            }),
            ...[2, 3, 4, 5, 6, 7].map((number) => change(`fix: number ${number}.`))
        ]
        await render('/projects/web/releases/rel-v1.0.0')

        expect(container.querySelector('a[href="https://ci.acme.test/runs/7"]')).not.toBeNull()
        expect(container.textContent).toContain('Build log')
        expect(container.textContent).toContain('What is in it7 changes')
        // Under what it says it is, and without the type that put it there.
        expect(container.querySelector('section[aria-label="Changes"] h3')?.textContent).toBe('New')
        expect(container.textContent).toContain('add the thingAnn · 0123456 · #12 · WEB-1, WEB-2')
        expect(container.querySelector('a[href="https://git.acme.test/pulls/12"]')?.textContent).toBe('#12')
        expect(container.textContent).toContain('number 5.')
        expect(container.textContent).not.toContain('number 6.')
        expect(button('Show all 7 changes')?.getAttribute('aria-expanded')).toBe('false')

        await press('Show all 7 changes')

        expect(container.textContent).toContain('number 7.')
        expect(button('Show fewer changes')?.getAttribute('aria-expanded')).toBe('true')

        await press('Show fewer changes')

        expect(container.textContent).not.toContain('number 6.')
    })

    it('groups changes by the type they say, and lists them plainly where none says one', async () => {
        server.releases = [releaseAt('v1.0.0', { changesCount: 4 }), releaseAt('v1.1.0', { changesCount: 1 })]
        server.releaseChanges['rel-v1.0.0'] = [
            change('perf(cart): load once'),
            change('chore: update the image'),
            change('feat!: drop the old API'),
            change('fix: keep the cart')
        ]
        server.releaseChanges['rel-v1.1.0'] = [change('Update the readme')]
        const router = await render('/projects/web/releases/rel-v1.0.0')
        const groups = () =>
            [...container.querySelectorAll('section[aria-label="Changes"] > div.grid')].map((group) =>
                [...group.querySelectorAll('h3, li')].map((each) => each.textContent)
            )

        expect(groups()).toEqual([
            ['New', 'Breaking: drop the old API'],
            ['Fixed', 'keep the cart'],
            ['Faster', 'cart: load once'],
            ['Other', 'chore: update the image']
        ])

        const next = { project: 'web', releaseId: 'rel-v1.1.0' }
        await act(() => router.navigate({ to: '/projects/$project/releases/$releaseId', params: next }))
        await settle()

        expect(groups()).toEqual([['Update the readme']])
    })

    it('writes what a change says as text, and links nothing but http and https', async () => {
        server.releases = [releaseAt('v1.0.0', { buildUrl: 'ftp://ci.acme.test/7', changesCount: 2 })]
        server.releaseChanges['rel-v1.0.0'] = [
            change('<img src=x> [link](https://evil.test)', { pr: 3, prUrl: 'javascript:alert(1)' }),
            change('', { sha: 'fedcba9876543210' })
        ]
        await render('/projects/web/releases/rel-v1.0.0')

        expect(container.textContent).toContain('<img src=x> [link](https://evil.test)#3')
        expect(container.textContent).toContain('fedcba9')
        expect(container.textContent).toContain('ftp://ci.acme.test/7')
        expect(
            container.querySelector('img, a[href^="javascript"], a[href^="ftp"], a[href*="evil"]')
        ).toBeNull()
        expect(container.textContent).not.toContain('Show all')
    })

    it('says how many changes were not kept, and lists none where it was told none', async () => {
        server.releases = [releaseAt('v1.0.0', { changesCount: 620 }), releaseAt('v1.1.0')]
        server.releaseChanges['rel-v1.0.0'] = [change('one'), change('two')]
        const router = await render('/projects/web/releases/rel-v1.0.0')

        expect(container.textContent).toContain('620 changes')
        expect(container.textContent).toContain('Grant keeps the first 2 of them.')

        const next = { project: 'web', releaseId: 'rel-v1.1.0' }
        await act(() => router.navigate({ to: '/projects/$project/releases/$releaseId', params: next }))
        await settle()

        expect(container.textContent).toContain('v1.1.0')
        expect(container.textContent).not.toContain('What is in it')
        expect(container.textContent).not.toContain('Build log')
    })

    // A card's link names the organization: the address keeps it, for a reload to ask for the same project.
    it('keeps the organization of a card’s link through its filters', async () => {
        server.releases = [releaseAt('v1.0.0')]
        const router = await render('/projects/web/releases?org=o-1')
        await choose(select('Status'), 'all')

        expect(router.state.location.search).toEqual({ org: 'o-1', status: 'all' })
    })

    // The other organization's project may have the same slug, and another name.
    it('takes the project’s name off the title where the history turns to another organization', async () => {
        server.releases = [releaseAt('v1.0.0')]
        server.published = published()
        const router = await render('/projects/web/releases')
        const heading = () => container.querySelector('h1')?.textContent
        expect(heading()).toBe('Releases of Web')

        await act(async () => router.history.push('/projects/web/releases?org=o-2'))
        await settle()

        expect(button('Switch to Beta')).toBeDefined()
        expect(heading()).toBe('Releases')
    })

    it('keeps the organization where the address moves to the project’s slug', async () => {
        server.releases = [releaseAt('v1.0.0')]
        const router = await render('/projects/shop-old/releases/rel-v1.0.0?org=o-1')

        expect(router.state.location.pathname).toBe('/projects/web/releases/rel-v1.0.0')
        expect(router.state.location.search).toEqual({ org: 'o-1' })
    })

    it('opens under the project’s slug now, from a link written before a rename', async () => {
        server.releases = [releaseAt('v1.0.0')]
        const router = await render('/projects/shop-old/releases/rel-v1.0.0')

        expect(router.state.location.pathname).toBe('/projects/web/releases/rel-v1.0.0')
        expect(container.querySelector('h1')?.textContent).toBe('v1.0.0')
        expect(alert()).toBe('')
    })

    it('says when older events are left out', async () => {
        server.releases = [releaseAt('v1.0.0')]
        server.releaseEvents['rel-v1.0.0'] = Array.from({ length: 55 }, (_, at) => ({
            id: at + 1,
            type: at === 0 ? ('announced' as const) : ('reannounced' as const),
            actor: 'token:t-1',
            payload: { revision: at + 1 },
            createdAt: '2026-12-10T09:00:00.000Z'
        }))
        await render('/projects/web/releases/rel-v1.0.0')

        expect(container.textContent).toContain('Older events are not shown: these are the latest 50.')
        expect(container.querySelectorAll('ol li')).toHaveLength(50)
        expect(container.querySelector('ol li')?.textContent).toContain('{"revision":6}')
    })

    it('says when there is no such release', async () => {
        await render('/projects/web/releases/rel-nope')

        expect(alert()).toBe('There is no such release in this organization.')
    })
})

describe('moving around a project', () => {
    it('links the releases and the configuration of the project', async () => {
        await render('/projects/web', true)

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
        // Past a month, the day in the reader's zone, as a release's page shows its times.
        expect(ageText('2026-10-01T10:00:00Z', now, 'UTC')).toBe('Oct 1, 2026')
        expect(ageText('2026-10-01T20:00:00Z', now, 'Asia/Bangkok')).toBe('Oct 2, 2026')
        // In the reader's zone, which it names.
        expect(timeText('2026-12-10T09:00:00Z', 'Asia/Bangkok')).toBe('Dec 10, 2026, 16:00:00 GMT+7')
    })
})
