// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Signing out from a page that holds edits: asked first, and the session ends only for someone who leaves.

import { describe, expect, it, onTestFinished } from 'vitest'
import {
    alert,
    button,
    container,
    draftAt,
    editor,
    press,
    render,
    scriptedPages,
    sent,
    server,
    type
} from './pages/project-pages.fixtures.tsx'

scriptedPages()

/** The configuration editor with an edit, and what the browser was asked before each way out. */
async function edited(answers: boolean[]) {
    const asked: string[] = []
    Object.defineProperty(window, 'confirm', {
        value: (question: string) => {
            asked.push(question)
            return answers.shift()
        },
        configurable: true,
        writable: true
    })
    onTestFinished(() => {
        Reflect.deleteProperty(window, 'confirm')
    })
    server.draft = draftAt(1)
    const router = await render('/projects/web', true)
    await type(editor(), '{"v": 2}')

    return { router, asked }
}

const signOuts = () => sent('POST', '/api/auth/sign-out').length

describe('signing out of a page with unsaved edits', () => {
    it('changes nothing for someone who stays', async () => {
        const { router, asked } = await edited([false])

        await press('Sign out')

        expect(asked).toEqual(['Leave this page? Edits not saved here are lost.'])
        expect(signOuts()).toBe(0)
        expect(router.state.location.pathname).toBe('/projects/web')
        expect(editor().value).toBe('{"v": 2}')
    })

    it('ends the session for someone who leaves, without asking again', async () => {
        const { router, asked } = await edited([true])

        await press('Sign out')

        expect(asked).toHaveLength(1)
        expect(signOuts()).toBe(1)
        expect(router.state.location.pathname).toBe('/login')
    })

    it('keeps the page, its edits and its question when the server refuses', async () => {
        server.signOut = 429
        const { router, asked } = await edited([true, false])

        await press('Sign out')

        expect(alert()).toContain('Too many requests.')
        expect(router.state.location.pathname).toBe('/projects/web')
        expect(editor().value).toBe('{"v": 2}')
        expect(button('Sign out')?.getAttribute('aria-disabled')).toBeNull()

        await press('Sign out')

        expect(asked).toHaveLength(2)
        expect(signOuts()).toBe(1)
        expect(container.querySelector('textarea')).not.toBeNull()
    })
})

describe('signing out once someone else is signed in', () => {
    it('is refused for the person the menu shows, and the page asks who is signed in', async () => {
        await render('/projects/web', true)
        const shown = server.userId
        server.userId = 'u-2'
        const read = sent('GET', '/api/v1/me').length

        await press('Sign out')

        expect(sent('POST', '/api/auth/sign-out').map((request) => request.viewer)).toEqual([shown])
        expect(sent('GET', '/api/v1/me').length).toBeGreaterThan(read)
    })
})
