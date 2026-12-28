// SPDX-License-Identifier: Apache-2.0
// What the tests of a condition as rows look at and wait for.
import { afterEach, beforeEach, vi } from 'vitest'
import { TYPING_MS } from '../draft-saver.ts'
import { settle, waitInAct } from './project-pages.fixtures.tsx'
import { document_, main, open, page, patch, saved } from './rule.fixtures.tsx'

/** The pause after typing is waited out on a clock that is moved: a test that runs out of time empties the next. */
export function movedClock() {
    beforeEach(() => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
    })
    afterEach(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    })
}

export const holding = (when: string) => open({ ...document_, rules: [{ ...patch, when }] })
/** The condition of the draft, once what was typed has stopped long enough to be saved. */
export const written = async () => {
    await waitInAct(() => vi.advanceTimersByTimeAsync(TYPING_MS + 100))
    await settle()
    return saved()?.[0]?.when
}
export const field = <Element extends HTMLElement = HTMLSelectElement>(label: string) => {
    const found = main().querySelector<HTMLElement>(`[aria-label="${label}"]`)
    if (!found) throw new Error(`No "${label}" in: ${page()}`)
    return found as Element
}
export const value = (row: number) => field<HTMLInputElement>(`Value of condition ${row}`)
export const rows = () => main().querySelectorAll('.cond')
export const radio = (name: string) =>
    [...main().querySelectorAll('.seg label')]
        .find((each) => each.textContent === name)
        ?.querySelector('input')
