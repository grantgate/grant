// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Run and release states in Thai, while the stamps keep their glyphs and colours.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chooseLocale } from './i18n.ts'
import { runStatusWord, StatusStamp } from './status.tsx'

let container: HTMLElement
let root: Root

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})

afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    await chooseLocale('en', false)
    vi.unstubAllGlobals()
})

describe('the words of a state', () => {
    it('says them in Thai when Thai is chosen, and keeps the mark', async () => {
        await chooseLocale('th')
        await act(async () => {
            root.render(
                <>
                    <StatusStamp run="running" />
                    <StatusStamp release="failed" />
                </>
            )
        })

        expect(container.textContent).toBe('กำลังทำงานบิลด์ล้มเหลว')
        expect(container.querySelector('.stamp--move')).not.toBeNull()
        expect(container.querySelector('.stamp--fail')).not.toBeNull()
        expect(runStatusWord('failed')).toBe('ล้มเหลว')
    })

    it('says them in English before Thai is chosen', () => {
        expect(runStatusWord('running')).toBe('Running')
    })
})
