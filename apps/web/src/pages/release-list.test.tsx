// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What the releases list says of each release beyond its own fields: where it ran, who made it, and what to
// do when there is none to show.

import { onlineManager } from '@tanstack/react-query'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ListedRelease } from '../api.ts'
import {
    alert,
    button,
    container,
    NEVER_RAN,
    press,
    queries,
    releaseAt,
    render,
    scriptedPages,
    server,
    settle,
    waitInAct
} from './project-pages.fixtures.tsx'

scriptedPages()

/** Reads of the list that were refused, so never reached the server. */
const refused: string[] = []

beforeEach(() => {
    server.releases = [releaseAt('v1.2.0')]
    refused.length = 0
})

const open = () => render('/projects/web/releases')
const cell = (tag: string, label: string) => {
    const row = [...container.querySelectorAll('tbody tr')].find(
        (each) => each.querySelector('a')?.textContent === tag
    ) as HTMLElement
    const headings = [...container.querySelectorAll('thead th')].map((each) => each.textContent)

    return row.children[headings.indexOf(label)] as HTMLElement
}

/** The next `times` reads of the list are answered with this status. */
function refuse(status: number, times = Number.POSITIVE_INFINITY, headers: Record<string, string> = {}) {
    const rest = globalThis.fetch
    let left = times
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            if (url.startsWith('/api/v1/projects/web/releases?') && left > 0) {
                left -= 1
                refused.push(url)

                return new Response(JSON.stringify({ code: 'unexpected', detail: 'No answer.' }), {
                    status,
                    headers
                })
            }

            return rest(url, init)
        })
    )
}

/** Seconds of the tests' clock. */
const pass = async (seconds: number) => {
    await waitInAct(() => vi.advanceTimersByTimeAsync(seconds * 1000))
    await settle()
}

const published = () => ({
    revisionId: 'r-1',
    number: 1,
    publishedAt: '2026-12-10T08:00:00.000Z',
    document: {
        schemaVersion: 1,
        project: { slug: 'web', name: 'Web' },
        releaseTypes: [{ id: 'web', name: 'Web app', fields: [] }],
        // The order is what counts, not the place in the list.
        environments: [
            { id: 'production', name: 'Production', order: 1, color: 'orange', protected: true },
            { id: 'staging', name: 'Staging', order: 0, color: 'yellow', protected: false }
        ]
    }
})

const NAMES: Record<string, string> = { staging: 'Staging', production: 'Production', gone: 'Gone lab' }

type Run = ListedRelease['ran']['runs'][number]

const run = (number: number, environment: string, status: Run['status'], releaseRevision = 1): Run => ({
    id: `run-${number}`,
    number,
    status,
    releaseRevision,
    environment: { id: environment, name: NAMES[environment] as string }
})

const ranAt = (runs: Run[], patch: Partial<ListedRelease['ran']> = {}) => ({
    ran: { ...NEVER_RAN, runs, ...patch }
})

const ran = (tag: string) => cell(tag, 'Where it ran')
const flags = (tag: string) =>
    [...ran(tag).querySelectorAll('.flag')].map((flag) => [flag.getAttribute('data-place'), flag.textContent])
const listReads = () =>
    server.requests.filter(({ url }) => url.startsWith('/api/v1/projects/web/releases?')).length

describe('where each release of the list ran', () => {
    beforeEach(() => {
        server.published = published()
    })

    afterEach(() => {
        vi.useRealTimers()
        onlineManager.setOnline(true)
        Reflect.deleteProperty(document, 'visibilityState')
    })

    /** Coming back to the tab, and to the network. */
    const comeBack = async () => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
        await act(async () => window.dispatchEvent(new Event('visibilitychange')))
        await act(async () => window.dispatchEvent(new Event('offline')))
        await act(async () => window.dispatchEvent(new Event('online')))
        await settle()
    }

    it('says it of each place in their order, a success by its mark alone', async () => {
        server.releases = [
            releaseAt(
                'v1.2.0',
                ranAt([run(5, 'production', 'awaiting_approval'), run(4, 'staging', 'succeeded')])
            )
        ]
        await open()

        expect(flags('v1.2.0')).toEqual([
            ['yellow', 'Staging'],
            ['orange', 'Production, protected']
        ])
        expect(ran('v1.2.0').textContent).toBe('StagingSucceededProduction, protectedAwaiting approval')
        expect([...ran('v1.2.0').querySelectorAll('.stamp')].map((stamp) => stamp.className)).toEqual([
            'stamp stamp--pass stamp--bare',
            'stamp stamp--wait'
        ])
    })

    it('says of a run of an earlier build which build it was', async () => {
        server.releases = [
            releaseAt('v1.2.0', {
                revision: 2,
                ...ranAt([run(9, 'staging', 'failed', 2), run(7, 'production', 'succeeded', 1)])
            })
        ]
        await open()

        expect(ran('v1.2.0').textContent).toBe('StagingFailedProduction, protectedSucceededof build 1')
    })

    it('shows a place the configuration no longer has, under the name the server gave', async () => {
        server.releases = [
            releaseAt('v1.2.0', ranAt([run(2, 'gone', 'succeeded'), run(1, 'staging', 'failed')]))
        ]
        await open()

        expect(flags('v1.2.0')).toEqual([
            ['yellow', 'Staging'],
            ['gray', 'Gone lab']
        ])
    })

    it('tells a release that ran nowhere from one that ran in no environment', async () => {
        server.releases = [
            releaseAt('v1.2.0'),
            releaseAt('v1.1.0', ranAt([], { onlyWithoutEnvironment: true }))
        ]
        await open()

        expect(ran('v1.2.0').textContent).toBe('Nowhere yet')
        expect(ran('v1.1.0').textContent).toBe('In no environment')
    })

    it('says of a release with more runs than were looked at that older ones were not read', async () => {
        server.releases = [
            releaseAt('v1.2.0', ranAt([run(900, 'staging', 'failed')], { olderRunsNotRead: true })),
            releaseAt('v1.1.0', ranAt([], { olderRunsNotRead: true }))
        ]
        await open()

        expect(ran('v1.2.0').textContent).toBe('StagingFailedOlder runs not read')
        expect(ran('v1.1.0').textContent).toBe('Older runs not read')
    })

    it('reads the list again while a run is under way, and not once all are over', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        server.releases = [releaseAt('v1.2.0', ranAt([run(1, 'staging', 'running')], { unfinished: true }))]
        await open()
        expect(listReads()).toBe(1)

        server.releases = [releaseAt('v1.2.0', ranAt([run(1, 'staging', 'succeeded')]))]
        await pass(5)
        expect(ran('v1.2.0').textContent).toBe('StagingSucceeded')

        await pass(60)
        expect(listReads()).toBe(2)
    })

    it('reads less often while every run shown waits for a person', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        server.releases = [
            releaseAt('v1.2.0', ranAt([run(1, 'staging', 'awaiting_approval')], { unfinished: true }))
        ]
        await open()

        await pass(10)
        expect(listReads()).toBe(1)
        await pass(5)
        expect(listReads()).toBe(2)
    })

    it('reads no more after a refusal, and has the gate say why', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        server.releases = [releaseAt('v1.2.0', ranAt([run(1, 'staging', 'running')], { unfinished: true }))]
        await open()
        server.me = 'ended'
        refuse(401)

        await pass(5)
        await pass(60)

        expect(refused).toHaveLength(1)
        expect(container.textContent).toContain('Your session ended.')
    })

    it('waits as long as it is asked to after too many requests', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        refuse(429, 1, { 'retry-after': '60' })
        await open()
        expect(refused).toHaveLength(1)

        await pass(50)
        // Nor does coming back to the page cut the wait short.
        await comeBack()
        expect(listReads()).toBe(0)
        await pass(10)
        expect(ran('v1.2.0').textContent).toBe('Nowhere yet')
    })

    /** A list of this many pages, all loaded, with one run that stands like this. */
    const loaded = async (pages: number, status: Run['status']) => {
        server.pageSize = 1
        server.releases = Array.from({ length: pages }, (_, at) =>
            releaseAt(`v1.${pages - at}`, {
                ...(at === 0 && ranAt([run(1, 'staging', status)], { unfinished: true }))
            })
        )
        await open()
        while (button('Load more')) await press('Load more')

        return listReads()
    }

    // Each page is a request of its own, so however many are loaded there is one to each wait of one page.
    it.each([1, 2, 10])('waits as many times longer as there are pages loaded: %i', async (pages) => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        const before = await loaded(pages, 'running')

        await pass(5 * pages - 2)
        expect(listReads()).toBe(before)
        await pass(3)
        expect(listReads()).toBe(before + pages)

        server.releases = server.releases.map((each) => ({ ...each, ran: NEVER_RAN }))
        await pass(5 * pages)
        expect(listReads()).toBe(before + 2 * pages)
        await pass(30 * pages)
        expect(listReads()).toBe(before + 2 * pages)
    })

    it('waits as many times longer where every run shown waits for a person', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        const before = await loaded(2, 'awaiting_approval')

        await pass(28)
        expect(listReads()).toBe(before)
        await pass(3)
        expect(listReads()).toBe(before + 2)
    })

    it('reads all that is loaded at a return to the tab, without waiting for its turn', async () => {
        const before = await loaded(3, 'running')

        await comeBack()

        expect(listReads()).toBeGreaterThanOrEqual(before + 3)
    })

    it('says that a list it has not read waits for the network', async () => {
        await open()
        await act(async () => window.dispatchEvent(new Event('offline')))
        const status = container.querySelectorAll('select')[1] as HTMLSelectElement
        await act(async () => {
            status.value = 'all'
            status.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await settle()

        expect(container.textContent).toContain(
            'This browser is offline. The list is read once it is back online.'
        )
        expect(container.querySelector('.waits')).toBeNull()

        await act(async () => window.dispatchEvent(new Event('online')))
        await settle()

        expect(container.textContent).not.toContain('This browser is offline.')
        expect(container.querySelector('tbody a')?.textContent).toBe('v1.2.0')
    })

    it('keeps the rows where reading again fails, and says they may be out of date', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        server.releases = [releaseAt('v1.2.0', ranAt([run(1, 'staging', 'running')], { unfinished: true }))]
        await open()
        refuse(503)

        await pass(5)
        await pass(5)

        expect(ran('v1.2.0').textContent).toBe('StagingRunning')
        expect(alert()).toContain('No answer.')
        expect(alert()).toContain('So this list may be out of date.')
    })

    it('keeps the rows where more cannot be read, and says which are not shown', async () => {
        server.releases = Array.from({ length: 51 }, (_, at) => releaseAt(`v1.0.${50 - at}`))
        await open()
        refuse(503)

        await press('Load more')

        expect(container.querySelectorAll('tbody tr')).toHaveLength(50)
        expect(alert()).toContain('So the older releases are not shown.')
        expect(button('Load more')).toBeDefined()
    })
})

describe('who made a release, and its commit', () => {
    const author = (name: string, login: string | null = null) => ({ name, login, commits: 1 })

    it('shows the first three by their initials, and every name to a reader', async () => {
        server.releases = [
            releaseAt('v1.2.0', {
                authors: [
                    author('Alice Moreau'),
                    author('เอกชัย ใจดี'),
                    author('bo'),
                    author('Kim Do'),
                    author('Ann Lee')
                ]
            }),
            releaseAt('v1.1.0')
        ]
        await open()

        expect(
            [...cell('v1.2.0', 'Authors').querySelectorAll('.face')].map((face) => face.textContent)
        ).toEqual(['AM', 'อจ', 'B', '+2'])
        expect(cell('v1.2.0', 'Authors').querySelector('.sr')?.textContent).toBe(
            'Alice Moreau, เอกชัย ใจดี, bo, Kim Do, Ann Lee'
        )
        expect(cell('v1.1.0', 'Authors').textContent).toBe('')
        // Without a name to show, a card on a phone says nothing of authors.
        expect(cell('v1.1.0', 'Authors').hasAttribute('data-label')).toBe(false)
    })

    const clipboard = (writeText?: (text: string) => Promise<void>) =>
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: writeText && { writeText }
        })

    afterEach(() => {
        delete (navigator as { clipboard?: unknown }).clipboard
        vi.useRealTimers()
    })

    const copyButton = () => container.querySelector('button[aria-label^="Copy"]') as HTMLButtonElement
    const said = () => cell('v1.2.0', 'Commit').querySelector('[role="status"]') as HTMLElement
    const clickCopy = async () => {
        await act(async () => copyButton().click())
        await settle()
    }

    it('copies the whole commit, and says that it did', async () => {
        const copied: string[] = []
        clipboard(async (text) => void copied.push(text))
        await open()

        expect(copyButton().getAttribute('aria-label')).toBe('Copy 9f2c1ab4e')
        await clickCopy()

        expect(copied).toEqual(['9f2c1ab4e7d1'])
        expect(said().textContent).toBe('Copied')
    })

    it('stops saying so after a few seconds', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        clipboard(async () => {})
        await open()
        await clickCopy()

        await waitInAct(() => vi.advanceTimersByTimeAsync(2000))
        expect(said().textContent).toBe('Copied')
        await waitInAct(() => vi.advanceTimersByTimeAsync(3000))

        expect(said().textContent).toBe('')
    })

    // A status says only what changes in it: the same word again would pass in silence.
    it('clears what it said before the next copy, so that it is said again', async () => {
        let done = () => {}
        let held = false
        clipboard(() => (held ? new Promise<void>((resolve) => (done = resolve)) : Promise.resolve()))
        await open()
        await clickCopy()
        expect(said().textContent).toBe('Copied')

        held = true
        await clickCopy()
        expect(said().textContent).toBe('')
        await act(async () => done())

        expect(said().textContent).toBe('Copied')
    })

    it('says what to do where the browser does not allow it', async () => {
        clipboard(async () => {
            throw new Error('denied')
        })
        await open()
        await clickCopy()

        expect(said().textContent).toBe(
            'Your browser did not allow copying. Open the release to copy it from there.'
        )
        // A sentence, which wraps in a width of its own where one word would not.
        expect(said().classList.contains('sha__refused')).toBe(true)
    })

    it('keeps the width of the column where the copy worked', async () => {
        clipboard(async () => {})
        await open()
        await clickCopy()

        expect(said().classList.contains('sha__refused')).toBe(false)
    })

    it('has no button to copy without a clipboard, as over plain http', async () => {
        clipboard(undefined)
        await open()

        expect(container.querySelector('button[aria-label^="Copy"]')).toBeNull()
        expect(cell('v1.2.0', 'Commit').textContent).toBe('9f2c1ab4e')
    })
})

describe('a list with nothing to show', () => {
    const tokens = () => container.querySelector('a[href="/tokens"]')

    it('points a new project at a CI token, for who may make one', async () => {
        server.releases = []
        server.permissions = ['token.manage']
        await render('/projects/web/releases?status=all')

        expect(container.querySelector('h2')?.textContent).toBe('No release yet')
        expect(container.textContent).toContain('This project has no release yet. Announce one from CI')
        expect(tokens()?.textContent).toBe('Create a CI token')
    })

    it('does not offer a token to who may not make one', async () => {
        server.releases = []
        server.permissions = []
        await render('/projects/web/releases?status=all')

        expect(container.querySelector('h2')?.textContent).toBe('No release yet')
        expect(tokens()).toBeNull()
    })

    it('offers every status where none is ready or building', async () => {
        server.releases = [releaseAt('v1.0.0', { status: 'superseded' })]
        const router = await render('/projects/web/releases')

        expect(container.querySelector('h2')?.textContent).toBe('No release is ready or building.')
        await press('Any status')

        expect(router.state.location.search).toEqual({ status: 'all' })
        expect(container.querySelector('tbody a')?.textContent).toBe('v1.0.0')
    })

    it('offers to undo filters that leave nothing', async () => {
        const router = await render('/projects/web/releases?q=nope')

        expect(container.querySelector('h2')?.textContent).toBe('No release matches these filters.')
        expect(button('Any status')).toBeDefined()
        await press('Reset filters')

        expect(router.state.location.search).toEqual({})
        expect(container.querySelector('tbody a')?.textContent).toBe('v1.2.0')
    })

    it('does not send to reset the filters where any status is listed already', async () => {
        await render('/projects/web/releases?status=all&q=nope')

        expect(container.querySelector('h2')?.textContent).toBe('No release matches these filters.')
        expect(container.querySelector('.empty')?.textContent).toContain('Try other filters, or reset them.')
        expect(container.querySelector('.empty')?.textContent).not.toContain('any status')
        expect(button('Any status')).toBeUndefined()
        expect(button('Reset filters')).toBeDefined()
    })
})

describe('a list that could not be read', () => {
    it('is offered to be read again where asking again may help', async () => {
        // Once and the three tries that follow it.
        refuse(503, 4)
        await open()
        expect(alert()).toContain('No answer.')

        await press('Read again')

        expect(alert()).toBe('')
        expect(container.querySelector('tbody a')?.textContent).toBe('v1.2.0')
    })

    it('offers to reset a filter that was refused, not to ask the same again', async () => {
        const router = await render('/projects/web/releases?status=bogus')

        expect(alert()).toContain('Change Status')
        expect(button('Read again')).toBeUndefined()
        await press('Reset filters')

        expect(router.state.location.search).toEqual({})
        expect(alert()).toBe('')
        expect(container.querySelector('tbody a')?.textContent).toBe('v1.2.0')
    })

    it('has nothing to offer for a refusal where no filter is set', async () => {
        refuse(422)
        await open()

        expect(alert()).toContain('No answer.')
        expect(button('Read again')).toBeUndefined()
        expect(button('Reset filters')).toBeUndefined()
    })

    it('offers no reset where the refusal is not of the filters, and waits for nothing once stopped', async () => {
        await render('/projects/web/releases?q=v1')
        // The session works in another organization now.
        server.working = 'o-2'
        await act(async () => {
            void queries.refetchQueries({ queryKey: ['releases'] })
        })
        await settle()

        expect(button('Reset filters')).toBeUndefined()
        expect(button('Read again')).toBeUndefined()

        // A filter changed on the page that stopped reads nothing, so there is nothing to wait for.
        const status = container.querySelectorAll('select')[1] as HTMLSelectElement
        await act(async () => {
            status.value = 'all'
            status.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await settle()

        expect(container.querySelector('.waits')).toBeNull()
    })

    it('has the gate say that the session ended', async () => {
        await open()
        server.me = 'ended'
        refuse(401)
        await act(async () => {
            void queries.refetchQueries({ queryKey: ['releases'] })
        })
        await settle()

        expect(container.textContent).toContain('Your session ended.')
    })
})
