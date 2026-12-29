// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// Works out from tokens.css the contrast of what is read together, by day and by night, on all places.

/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { COLOR_TOKENS } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8')

type Theme = 'day' | 'night'
type Rgb = [number, number, number]

/** Linear sRGB of an OKLCH colour; a channel outside 0 to 1 means the colour is outside sRGB. */
function linear(oklch: string): Rgb {
    const [L = 0, C = 0, h = 0] = oklch.replace(/\/.*/, '').trim().split(/\s+/).map(Number)
    const a = C * Math.cos((h * Math.PI) / 180)
    const b = C * Math.sin((h * Math.PI) / 180)
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3

    return [
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
    ]
}

function ratio(one: string, other: string): number {
    const [high = 0, low = 0] = [one, other]
        .map((colour) => {
            const [r, g, b] = linear(colour)

            return 0.2126 * r + 0.7152 * g + 0.0722 * b
        })
        .sort((x, y) => y - x)

    return (high + 0.05) / (low + 0.05)
}

/** The custom properties of every rule with this selector, outside media queries. */
function block(css: string, selector: string): Map<string, string> {
    const found = new Map<string, string>()
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, '').split(/^@media/m)[0] ?? ''

    for (const [, name, body = ''] of rules.matchAll(/^([^\s{}][^{}]*?)\s*\{([^{}]*)\}/gm)) {
        if (name !== selector) continue

        for (const [, property = '', value = ''] of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
            found.set(property, value.replace(/\s+/g, ' ').trim())
        }
    }

    return found
}

/** Reads tokens as an element with this `data-place` would see them. */
function reader(css: string, theme: Theme, place?: string) {
    const scope = new Map([
        ...block(css, ':root'),
        ...(place ? [...block(css, '[data-place]'), ...block(css, `[data-place="${place}"]`)] : [])
    ])

    const read = (token: string): string => {
        const value = scope.get(token)

        if (!value) throw new Error(`${token} is not defined`)

        const alias = /^var\((--[\w-]+)\)$/.exec(value)

        if (alias?.[1]) return read(alias[1])

        const pair = /^light-dark\(oklch\(([^)]+)\), oklch\(([^)]+)\)\)$/.exec(value)
        const one = /^oklch\(([^)]+)\)$/.exec(value)
        const colour = pair ? pair[theme === 'day' ? 1 : 2] : one?.[1]

        if (!colour) throw new Error(`${token} is not a colour: ${value}`)

        return colour
    }

    return read
}

const GROUNDS = ['--ground', '--ground-sunken', '--ground-pressed', '--ground-raised']
const STATES = ['pass', 'fail', 'move', 'care']

/** The pairs that are read below the contrast they are promised. */
function tooFaint(css: string): string[] {
    const faint: string[] = []

    for (const theme of ['day', 'night'] as const) {
        const need = (minimum: number, ink: string, under: string, place?: string) => {
            const read = reader(css, theme, place)
            const found = ratio(read(ink), read(under))

            if (found < minimum) {
                faint.push(`${theme}${place ? ` ${place}` : ''}: ${ink} on ${under} is ${found.toFixed(2)}`)
            }
        }

        for (const ground of GROUNDS) {
            need(7, '--ink', ground)
            need(4.5, '--ink-soft', ground)
            // Large muted lines, and the edges of controls and of the focus ring.
            need(3, '--ink-faint', ground)
            need(3, '--line-control', ground)
            need(3, '--focus', ground)

            for (const state of STATES) need(4.5, `--${state}`, ground)
        }

        for (const state of STATES) {
            need(4.5, `--${state}`, `--${state}-wash`)
            need(7, '--ink', `--${state}-wash`)
        }

        need(7, '--on-press', '--press')
        need(4.5, '--on-press', '--press-hover')
        // The last button before a loss is ground on solid red.
        need(4.5, '--ground', '--fail')
        need(4.5, '--ground', '--fail-hover')
        need(4.5, '--chat-on-act', '--chat-act')

        for (const place of COLOR_TOKENS) {
            need(4.5, '--place-on', '--place', place)
            need(4.5, '--place-on-flag', '--place-flag', place)
            need(3, '--place-line', '--ground', place)
            need(7, '--ink', '--place-wash', place)
            need(4.5, '--ink-soft', '--place-wash', place)
        }
    }

    return faint
}

const components = readFileSync(new URL('./components.css', import.meta.url), 'utf8').replace(/^[ \t]+/gm, '')

/** Where the colour of a placeholder is too faint for text on the ground of its box. */
function faintPlaceholder(css: string): string[] {
    const token = /\.input::placeholder \{\s*color: var\((--[\w-]+)\)/.exec(css)?.[1]
    if (!token) return ['the placeholder has no colour of its own']

    return (['day', 'night'] as const).flatMap((theme) => {
        const read = reader(source, theme)
        const found = ratio(read(token), read('--ground'))

        return found < 4.5 ? [`${theme}: ${token} is ${found.toFixed(2)}`] : []
    })
}

/** The states of the stamp whose colours are too faint on the field of the open station. */
function lostOnStation(css: string): string[] {
    const lost: string[] = []

    for (const tone of ['pass', 'fail', 'move', 'wait', 'quiet']) {
        const stamp = new Map([
            ['--stamp-ink', 'var(--ink)'],
            ['--stamp-fill', 'var(--ink)'],
            ['--stamp-cut', 'var(--ground)'],
            ...block(css, `.stamp--${tone}`),
            ...block(css, '.station.is-on .stamp'),
            ...block(css, `.station.is-on .stamp--${tone}`)
        ])
        const fill = stamp.get('--stamp-fill') as string

        for (const theme of ['day', 'night'] as const) {
            for (const place of COLOR_TOKENS) {
                const read = reader(source, theme, place)
                const colour = (value: string) => read(/^var\((--[\w-]+)\)$/.exec(value)?.[1] ?? value)
                const need = (minimum: number, what: string, one: string, under: string) => {
                    const found = ratio(colour(one), colour(under))
                    if (found < minimum) lost.push(`${theme} ${place} ${tone}: ${what} ${found.toFixed(2)}`)
                }
                const cut = stamp.get('--stamp-cut') as string

                need(4.5, 'word', stamp.get('--stamp-ink') as string, 'var(--place)')
                // A mark with no fill is its glyph on the field.
                if (fill === 'transparent') need(3, 'glyph', cut, 'var(--place)')
                else {
                    need(3, 'mark', fill, 'var(--place)')
                    need(3, 'glyph', cut, fill)
                }
            }
        }
    }

    return lost
}

describe('tokens.css', () => {
    it('keeps every pair readable by day and by night, on all places', () => {
        expect(tooFaint(source)).toEqual([])
    })

    it('has a block for each colour a project may choose, and no other', () => {
        const places = [...source.matchAll(/^\[data-place="(\w+)"\]/gm)].map((match) => match[1])

        expect(places.toSorted()).toEqual([...COLOR_TOKENS].sort())
    })

    it('holds no colour outside sRGB', () => {
        const colours = [...source.matchAll(/oklch\(([^)]+)\)/g)].map((match) => match[1] ?? '')
        const outside = colours.filter((colour) => linear(colour).some((c) => c < -5e-4 || c > 1.0005))

        expect(colours.length).toBeGreaterThan(100)
        expect(outside).toEqual([])
    })

    it('keeps every state of the open station readable on every field, by day and by night', () => {
        expect(lostOnStation(components)).toEqual([])
    })

    it('shows a placeholder with the contrast of text, by day and by night', () => {
        expect(faintPlaceholder(components)).toEqual([])
        const faint = '.input::placeholder {\ncolor: var(--ink-faint);\n}'
        expect(faintPlaceholder(faint)).toEqual([expect.stringMatching(/^day: --ink-faint is 4\.1/)])
    })

    it('reports a token that was made too faint', () => {
        const soft = source.replace(
            /--ink-soft: light-dark\(oklch\(0\.455/,
            '--ink-soft: light-dark(oklch(0.7'
        )
        const field = source.replace('oklch(0.33 0.134 24)', 'oklch(0.7 0.134 24)')

        expect(tooFaint(soft)).toContainEqual(expect.stringMatching(/^day: --ink-soft on --ground is/))
        expect(tooFaint(field)).toContainEqual(expect.stringMatching(/^night red: --place-on on --place is/))
    })
})
