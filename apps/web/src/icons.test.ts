// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// The icons of the dashboard and of the documentation site: what the pages name is there at the size they
// say, and the colours are those of tokens.css.

/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { MARK_PATH } from '@grantgate/ui'
import { describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(new URL(path, import.meta.url))
const text = (path: string) => read(path).toString('utf8')

const tokens = text('../../../packages/ui/src/styles/tokens.css')
const page = text('../index.html')
const manifest = JSON.parse(text('../public/manifest.webmanifest')) as {
    theme_color: string
    background_color: string
    icons: { src: string; sizes: string; purpose?: string }[]
}

/** `#rrggbb` of an OKLCH colour. */
function hex(oklch = '') {
    const [L = 0, C = 0, h = 0] = oklch.split(' ').map(Number)
    const a = C * Math.cos((h * Math.PI) / 180)
    const b = C * Math.sin((h * Math.PI) / 180)
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
    const channels = [
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
    ]

    return `#${channels
        .map((linear) => (linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055))
        .map((srgb) => Math.round(Math.min(1, Math.max(0, srgb)) * 255))
        .map((value) => value.toString(16).padStart(2, '0'))
        .join('')}`
}

/** A token of tokens.css by day and by night. */
function token(name: string) {
    const found = new RegExp(`--${name}: light-dark\\(oklch\\(([^)]*)\\), oklch\\(([^)]*)\\)\\)`).exec(tokens)

    if (!found) throw new Error(`tokens.css has no --${name} of two OKLCH colours`)

    return { day: hex(found[1]), night: hex(found[2]) }
}

/** The width and height a PNG says it has, in its first chunk. */
function pngSize(path: string) {
    const png = read(path)

    return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`
}

describe('the colours', () => {
    it('are the ground for the bars of the browser, by day and by night, and by day in the manifest', () => {
        const ground = token('ground')
        const bars = [...page.matchAll(/<meta name="theme-color" content="([^"]*)"[^>]*data-ground="(\w+)"/g)]

        expect(bars.map(([, colour, when]) => [when, colour])).toEqual([
            ['light', ground.day],
            ['dark', ground.night]
        ])
        // A manifest holds one of each, so it has the day's.
        expect([manifest.theme_color, manifest.background_color]).toEqual([ground.day, ground.day])
    })

    it('are the ink in the icon of the tab and in the wordmarks', () => {
        const ink = token('ink')
        const favicon = text('../public/favicon.svg')

        expect(favicon).toContain(`path{fill:${ink.day}}`)
        expect(favicon).toContain(`@media (prefers-color-scheme:dark){path{fill:${ink.night}}}`)

        for (const [file, colour] of [
            ['wordmark-light.svg', ink.day],
            ['wordmark-dark.svg', ink.night]
        ]) {
            const wordmark = text(`../../docs/src/assets/${file}`)

            expect([...wordmark.matchAll(/fill="([^"]*)"/g)].map((match) => match[1])).toEqual([
                colour,
                colour
            ])
            // The mark in it is the one the dashboard draws.
            expect(wordmark).toContain(`d="${MARK_PATH}"`)
        }
    })
})

describe('the icons', () => {
    it('are all there for the page, and the manifest', () => {
        const named = [...page.matchAll(/<link rel="[\w-]+" href="\/([^"]+)"/g)].map((match) => match[1])

        expect(named).toEqual(['favicon.ico', 'favicon.svg', 'apple-touch-icon.png', 'manifest.webmanifest'])

        for (const file of named) expect(read(`../public/${file}`).length).toBeGreaterThan(0)
        // Fetched with the cookies: a proxy may let nothing through without one.
        expect(page).toContain('href="/manifest.webmanifest" crossorigin="use-credentials"')
    })

    it('have the sizes they are said to have', () => {
        expect(pngSize('../public/apple-touch-icon.png')).toBe('180x180')
        expect(manifest.icons.map((icon) => [pngSize(`../public${icon.src}`), icon.purpose])).toEqual(
            manifest.icons.map((icon) => [icon.sizes, icon.purpose])
        )
        expect(manifest.icons.map((icon) => `${icon.sizes} ${icon.purpose ?? 'any'}`)).toEqual([
            '192x192 any',
            '512x512 any',
            '512x512 maskable'
        ])

        // An .ico lists its pictures after six bytes, sixteen for each, the width first.
        const ico = read('../public/favicon.ico')
        const widths = Array.from({ length: ico.readUInt16LE(4) }, (_, index) =>
            ico.readUInt8(6 + 16 * index)
        )

        expect(widths).toEqual([16, 32, 48])
    })

    it('of the documentation site are those of the dashboard', () => {
        for (const file of ['favicon.svg', 'favicon.ico']) {
            expect(read(`../../docs/public/${file}`).equals(read(`../public/${file}`))).toBe(true)
        }
    })
})
