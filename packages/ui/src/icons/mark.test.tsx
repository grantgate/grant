// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// The mark is drawn once, in mark.svg. MarkIcon and MARK_PATH must draw the same.

/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MARK_PATH, MarkIcon } from './icons.tsx'

const drawing = readFileSync(new URL('./mark.svg', import.meta.url), 'utf8')

describe('the mark', () => {
    it('has the outline of mark.svg, on its grid', () => {
        expect(drawing).toContain(`d="${MARK_PATH}"`)
        expect(drawing).toContain('viewBox="0 0 24 24"')
    })

    it('is drawn by MarkIcon filled, in the colour of the text around it', () => {
        expect(renderToStaticMarkup(<MarkIcon />)).toBe(
            `<svg class="mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${MARK_PATH}" fill="currentColor"></path></svg>`
        )
    })
})
