// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The script that sets the theme before the first paint, and the page that loads it.

/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import page from '../index.html?raw'
import script from '../public/theme.js?raw'

function load(getItem: (key: string) => string | null) {
    vi.stubGlobal('localStorage', { getItem })
    new Function(script)()

    return document.documentElement.getAttribute('data-theme')
}

afterEach(() => {
    vi.unstubAllGlobals()
    document.documentElement.removeAttribute('data-theme')
})

describe('the theme script', () => {
    it.each(['light', 'dark'])('sets the chosen theme: %s', (theme) => {
        expect(load((key) => (key === 'grant-theme' ? theme : null))).toBe(theme)
    })

    it.each([null, 'system', '"><img>'])('leaves it to the device for %s', (stored) => {
        expect(load(() => stored)).toBeNull()
    })

    it('leaves it to the device where storage throws', () => {
        const blocked = () => {
            throw new DOMException('blocked', 'SecurityError')
        }

        expect(load(blocked)).toBeNull()
    })

    it('is a file the head loads before anything is drawn, and the page holds no inline script', () => {
        const head = page.slice(page.indexOf('<head>'), page.indexOf('</head>'))

        expect(head).toContain('<script src="/theme.js"></script>')
        expect([...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1])).toEqual([
            '',
            ''
        ])
    })
})

describe('the styles', () => {
    it('keeps the text of fields at 16 px by touch and on a phone, over any utility', () => {
        // Read from disk: a test is given no CSS through an import.
        const styles = readFileSync(join(import.meta.dirname, 'styles.css'), 'utf8')

        // At the start of a line: in no layer, so that it wins over `text-sm`.
        expect(styles).toMatch(/^@media \(max-width: 47\.99rem\), \(pointer: coarse\) \{\n {4}input,/m)
    })
})
