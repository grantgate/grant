// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// Builds utilities with the dashboard's theme: a colour is a token's, or there is no such class.

/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { compile } from 'tailwindcss'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const tailwind = dirname(require.resolve('tailwindcss/package.json'))
const sheets: Record<string, string> = {
    tailwindcss: resolve(tailwind, 'index.css'),
    theme: require.resolve('@grantgate/ui/theme.css')
}

/** The stylesheet for these class names, as the app's build would make it. */
async function built(classes: string[]) {
    const compiler = await compile('@import "tailwindcss"; @import "theme";', {
        base: tailwind,
        loadStylesheet: async (id, base) => {
            const path = sheets[id] ?? resolve(base, id)

            return { path, base: dirname(path), content: readFileSync(path, 'utf8') }
        }
    })

    return compiler.build(classes)
}

const made = (css: string, name: string) => css.includes(`.${name} {`)

/** Put together here: the app's build reads this file too, and would make what is written whole. */
const named = (pairs: Array<[string, string]>) => pairs.map((pair) => pair.join('-'))

describe('the colours a class can name', () => {
    it('are not those of Tailwind’s palette', async () => {
        const classes = named([
            ['bg', 'red-500'],
            ['text', 'gray-700'],
            ['border', 'amber-300'],
            ['bg', 'white'],
            ['text', 'black']
        ])
        const css = await built(classes)

        expect(classes.filter((name) => made(css, name))).toEqual([])
    })

    it('are the tokens, and what says no colour of its own', async () => {
        const classes = named([
            ['bg', 'ground'],
            ['text', 'ink-soft'],
            ['border', 'care'],
            ['bg', 'place'],
            ['bg', 'transparent'],
            ['text', 'current'],
            ['border', 'inherit']
        ])
        const css = await built(classes)

        expect(classes.filter((name) => !made(css, name))).toEqual([])
    })
})
