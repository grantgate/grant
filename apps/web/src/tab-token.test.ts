// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { forgetTabToken, takeTabToken, useTabToken } from './tab-token.ts'

let seen: string | null = null
let seenRevision = -1
function Shows() {
    const taken = useTabToken('grant.one')
    seen = taken.token
    seenRevision = taken.revision
    return null
}

function memory(initial: Record<string, string> = {}) {
    const items = new Map(Object.entries(initial))

    return {
        items,
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => {
            items.set(key, value)
        },
        removeItem: (key: string) => {
            items.delete(key)
        }
    }
}

afterEach(() => {
    window.sessionStorage.clear()
    window.history.replaceState(null, '', '/')
})

describe('takeTabToken', () => {
    it('removes the fragment and keeps the token under its own key', () => {
        const storage = memory()
        const replaced: string[] = []
        const taken = takeTabToken(
            'grant.one',
            { hash: '#token=secret-one', pathname: '/invitations/i-1', search: '?x=1' },
            () => storage,
            (url) => replaced.push(url)
        )

        expect(taken).toEqual({ token: 'secret-one', kept: true })
        expect(replaced).toEqual(['/invitations/i-1?x=1'])
        expect(storage.items.get('grant.one')).toBe('secret-one')
        // Another use's key is never read.
        expect(
            takeTabToken(
                'grant.two',
                { hash: '', pathname: '/invitations/i-2', search: '' },
                () => storage,
                () => {}
            )
        ).toEqual({ token: null, kept: true })
        forgetTabToken('grant.one', () => storage)
        expect(
            takeTabToken(
                'grant.one',
                { hash: '', pathname: '/invitations/i-1', search: '' },
                () => storage,
                () => {}
            )
        ).toEqual({ token: null, kept: true })
    })

    it('goes on with the token in memory when storage is blocked', () => {
        const replaced: string[] = []
        const blocked = () => {
            throw new Error('blocked')
        }
        const taken = takeTabToken(
            'grant.one',
            { hash: '#token=secret-one', pathname: '/invitation/i-1', search: '' },
            blocked,
            (url) => replaced.push(url)
        )

        expect(taken).toEqual({ token: 'secret-one', kept: false })
        expect(replaced).toEqual(['/invitation/i-1'])
        expect(
            takeTabToken(
                'grant.one',
                { hash: '', pathname: '/invitation/i-1', search: '' },
                blocked,
                () => {}
            )
        ).toEqual({ token: null, kept: false })
        expect(() => forgetTabToken('grant.one', blocked)).not.toThrow()
    })

    it('asks for the storage inside its guard, so a storage getter that throws is survived', () => {
        const replaced: string[] = []
        const denied = () => {
            throw new DOMException('denied', 'SecurityError')
        }

        expect(
            takeTabToken(
                'grant.one',
                { hash: '#token=secret-one', pathname: '/invitation/i-1', search: '' },
                denied,
                (url) => replaced.push(url)
            )
        ).toEqual({ token: 'secret-one', kept: false })
        expect(replaced).toEqual(['/invitation/i-1'])
        expect(
            takeTabToken('grant.one', { hash: '', pathname: '/invitation/i-1', search: '' }, denied, () => {})
        ).toEqual({ token: null, kept: false })
        expect(() => forgetTabToken('grant.one', denied)).not.toThrow()
    })

    it('takes a token pasted into the fragment of the open page and starts over with it', async () => {
        window.history.replaceState(null, '', '/setup')
        window.sessionStorage.setItem('grant.one', 'old')
        const container = document.body.appendChild(document.createElement('div'))
        const root = createRoot(container)
        await act(async () => root.render(createElement(Shows)))

        expect(seen).toBe('old')
        expect(seenRevision).toBe(0)
        window.history.replaceState(null, '', '/setup#token=other')
        await act(async () => {
            window.dispatchEvent(new Event('hashchange'))
        })
        expect(seen).toBe('other')
        expect(seenRevision).toBe(1)

        window.history.replaceState(null, '', '/setup#notes')
        await act(async () => {
            window.dispatchEvent(new Event('hashchange'))
        })
        expect(seen).toBe('other')
        expect(seenRevision).toBe(1)

        window.history.replaceState(null, '', '/setup#token=new-token')
        await act(async () => {
            window.dispatchEvent(new Event('hashchange'))
        })

        expect(seen).toBe('new-token')
        expect(seenRevision).toBe(2)
        expect(window.location.hash).toBe('')
        expect(window.sessionStorage.getItem('grant.one')).toBe('new-token')
        await act(async () => root.unmount())
        container.remove()
    })
})
