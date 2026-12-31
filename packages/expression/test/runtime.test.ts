// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// The package must stay small enough for the dashboard and run the same in workerd (.plan/07 §14, 09 §5.2).
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { Miniflare } from 'miniflare'
import { build } from 'vite'
import { describe, expect, it } from 'vitest'
import { golden } from './golden.ts'

// re2js is ~50 KB of it (Unicode tables) and has no smaller build; the dashboard loads this package as a
// lazy chunk on builder and preview pages only (.plan/07 §10, D-07.18). Raised from 90 KB for what holds
// the library to what a condition may do (cel-library.ts, calls.ts) and keeps it from reading more loosely
// than CEL does (strict.ts), and from 96 KB for what keeps the library from filling the memory: what it keeps
// of types and templates, and from 97 KB, of compiled patterns (re2-library.ts), which left almost no room
// under 98 KB. Raised from 99 KB for what tells which names a condition takes for true or false
// (comparisons.ts), which did not fit in the 46 bytes left. Raised from 100 KB for the ids and parameters that
// name each refusal, so that a page can say it in another language, and from 102 KB for the shapes that name
// the library's own sentences: about 3 KB of it.
const GZIP_BUDGET = 104 * 1024

async function bundle(entry: string): Promise<string> {
    const output = await build({
        configFile: false,
        logLevel: 'silent',
        build: {
            write: false,
            minify: true,
            target: 'es2023',
            lib: {
                entry: fileURLToPath(new URL(entry, import.meta.url)),
                formats: ['es'],
                fileName: 'bundle'
            }
        }
    })
    const [result] = Array.isArray(output) ? output : [output]
    const chunk = (result as { output: { type: string; code?: string }[] }).output.find(
        (item) => item.type === 'chunk'
    )
    return chunk?.code ?? ''
}

describe('runtime', () => {
    it(`bundles to at most ${GZIP_BUDGET / 1024} KB gzip`, async () => {
        const size = gzipSync(await bundle('../src/index.ts')).length
        expect(size).toBeGreaterThan(1024)
        expect(size).toBeLessThanOrEqual(GZIP_BUDGET)
    }, 60_000)

    it('gives the same golden results in workerd as in Node', async () => {
        const script = await bundle('./worker.ts')
        const mf = new Miniflare({ modules: true, script, compatibilityDate: '2026-07-01' })

        try {
            const response = await mf.dispatchFetch('http://golden.test/')
            const inWorkers = await response.json()
            expect(inWorkers).toEqual(golden())
            expect(golden()).toMatchSnapshot()
        } finally {
            await mf.dispose()
        }
    }, 60_000)
})
