// SPDX-License-Identifier: Apache-2.0
// The file is whoever can push's: whatever it holds, reading it must not hold the server.

import { describe, expect, it, vi } from 'vitest'
import { MAX_WORKFLOW_BYTES, readWorkflow } from './workflow-file.ts'

// Where the library would put a warning. The package is typed without Node, as it runs on Workers too.
const { process } = globalThis as unknown as { process: { emitWarning: (warning: unknown) => void } }

/** `head`, `unit` as often as the size cap has room for, and `tail`. */
const filled = (unit: string, head = '', tail = '') =>
    head + unit.repeat(Math.floor((MAX_WORKFLOW_BYTES - head.length - tail.length) / unit.length)) + tail

const dispatched = 'on: workflow_dispatch\n'
/** Nine levels of nine aliases each: a few hundred bytes that stand for hundreds of millions of values. */
const bomb = [
    'a0: &a0 [x, x, x, x, x, x, x, x, x]',
    ...Array.from(
        { length: 8 },
        (_, at) => `a${at + 1}: &a${at + 1} [${Array(9).fill(`*a${at}`).join(', ')}]`
    ),
    dispatched
].join('\n')

describe('reading a workflow file that is out to hold the server', () => {
    it.each([
        ['collections as keys, 500 deep', `${dispatched}x:\n  ${'? '.repeat(500)}a`],
        ['collections as keys, to the cap', filled('? ', `${dispatched}x:\n  `, 'a')],
        ['flow sequences never closed', filled('[', `${dispatched}x: `)],
        ['flow sequences closed', `${dispatched}x: ${'['.repeat(30_000)}${']'.repeat(30_000)}`],
        ['flow mappings never closed', filled('{', `${dispatched}x: `)],
        ['block sequences on one line', filled('- ', `${dispatched}x:\n  `, 'a')],
        ['many aliases', filled(', *a', `${dispatched}a: &a x\nx: [*a`, ']')],
        ['aliases of aliases', bomb],
        [
            'aliases of a large node',
            filled(', *a', `${dispatched}a: &a [${'x,'.repeat(10_000)}x]\nx: [*a`, ']')
        ],
        ['an alias inside its own anchor', `${dispatched}x: &a [*a]`],
        ['an error on each line', filled('a: b: c\n', dispatched)],
        ['errors on each character', filled(']', `${dispatched}x: `)],
        ['long runs of spaces', filled(' ', `${dispatched}x: a`, 'b\n  c')],
        [
            'every input aliasing one long description',
            [
                `d: &d "${'x '.repeat(10_000)}"`,
                'on:',
                '  workflow_dispatch:',
                '    inputs:',
                ...Array.from({ length: 1000 }, (_, at) => `      i${at}: { description: *d, options: *d }`)
            ].join('\n')
        ]
    ])(
        'is over at once with %s, and says nothing of it to the process',
        { timeout: 15_000 },
        (_case, text) => {
            const warned = vi.spyOn(process, 'emitWarning')
            const started = performance.now()

            const read = readWorkflow(text.slice(0, MAX_WORKFLOW_BYTES))

            // Loose, for a busy machine: what this is against takes minutes, or never ends.
            expect(performance.now() - started).toBeLessThan(5000)
            expect(read).toBeDefined()
            expect(warned).not.toHaveBeenCalled()
            warned.mockRestore()
        }
    )
})
