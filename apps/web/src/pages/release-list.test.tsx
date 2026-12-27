// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What the releases list says of each release beyond its own fields, and what to do when there is none to
// show.

import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    alert,
    button,
    container,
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

beforeEach(() => {
    server.releases = [releaseAt('v1.2.0')]
})

const open = () => render('/projects/web/releases')
const cell = (tag: string, label: string) => {
    const row = [...container.querySelectorAll('tbody tr')].find(
        (each) => each.querySelector('a')?.textContent === tag
    ) as HTMLElement
    const headings = [...container.querySelectorAll('thead th')].map((each) => each.textContent)

    return row.children[headings.indexOf(label)] as HTMLElement
}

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
    /** The next `times` reads of the list are answered with this status. */
    const refuse = (status: number, times = Number.POSITIVE_INFINITY, code = 'unexpected') => {
        const rest = globalThis.fetch
        let left = times
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string, init?: RequestInit) => {
                if (url.startsWith('/api/v1/projects/web/releases?') && left > 0) {
                    left -= 1

                    return new Response(JSON.stringify({ code, detail: 'No answer.' }), { status })
                }

                return rest(url, init)
            })
        )
    }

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
