// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The page tests' shared set-up: a test that runs out of time must not take the rest of its file with it.

import { describe, expect, it } from 'vitest'
import { container, press, render, scriptedPages, settle, waitInAct } from './project-pages.fixtures.tsx'

scriptedPages()

const renders = async () => {
    await render('/projects/web', true)

    expect(container.textContent).toContain('Configuration')
}

// In this order: Vitest leaves a test running when its time is up, and goes on to the next.
describe('after a test that ran out of time', () => {
    let rounds = 0
    let wentOn = false

    // A limit of its own, far under what it does, so that it is still waiting when the limit is reached.
    it.fails('(a test that runs out of time while it settles)', { timeout: 100 }, async () => {
        await render('/projects/web')
        for (let round = 0; round < 40; round += 1) {
            await settle()
            rounds += 1
        }
    })

    it('the next test has a page that renders, and the one left goes no further', async () => {
        const reached = rounds
        await renders()

        expect(rounds).toBe(reached)
    })

    it.fails('(a test that runs out of time in a wait that never ends)', { timeout: 100 }, async () => {
        await render('/projects/web')
        await waitInAct(() => new Promise(() => {}))
        wentOn = true
    })

    it('the next test has a page that renders, and the one left goes no further either', async () => {
        await renders()

        expect(wentOn).toBe(false)
    })

    it('a press whose page is taken down meanwhile goes no further', async () => {
        await render('/projects/web')

        const pressing = press('Show revision history')
        container.remove()

        await expect(pressing).rejects.toThrow('This test is over')
    })
})
