// SPDX-License-Identifier: Apache-2.0
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { bareUses } from './bare-uses.ts'
import { evaluateCondition } from './cel.ts'

/** The names said of, taking `event.fixed` to hold null and nothing else. */
const said = (source: string) =>
    bareUses(source, 'routing.when', (path) => path[1] === 'fixed')
        .map(({ path, by }) => `${path.join('.')} ${by}`)
        .filter((each) => each.startsWith('event.x '))

describe('bareUses', () => {
    // Against the engine, over conditions made of these: what is said of fails for some values of the others.
    const atoms = [
        ...['event.x.startsWith("m")', 'size(event.x) > 0', 'event.x > "a"', 'event.x + "b" == "mb"'],
        ...['"main".contains(event.x)', 'event.x.exists(v, v == "a")', 'event.x', 'event.x == null'],
        ...[
            'event.x != "main"',
            'event.x in ["main"]',
            'has(event.x)',
            '"a" in event.x',
            'dyn(event.x) == "m"'
        ],
        ...['[event.x].size() > 0', '[].exists(i, event.x.startsWith("m"))', 'event.b', 'event.y == "main"'],
        ...['event.y.endsWith("n")', 'event.z.startsWith("m")', 'event.fixed != null', 'false', '1 == 2']
    ]
    const condition = fc.letrec<{ node: string }>((tie) => ({
        node: fc.oneof(
            { depthSize: 'small', withCrossShrink: true },
            fc.constantFrom(...atoms),
            tie('node').map((a) => `!(${a})`),
            fc
                .tuple(tie('node'), fc.constantFrom('||', '&&'), tie('node'))
                .map(([a, j, b]) => `(${a} ${j} ${b})`),
            fc.tuple(tie('node'), tie('node'), tie('node')).map(([a, b, c]) => `(${a} ? ${b} : ${c})`)
        )
    })).node
    const values = ['main', 'other'].flatMap((text) =>
        [true, false].map((b) => ({ x: null, y: text, z: text, b, fixed: null }))
    )
    const fails = (source: string, event: object) => {
        try {
            evaluateCondition(source, { event }, 'routing.when')
            return false
        } catch {
            return true
        }
    }

    it('says nothing but of a condition that the null does fail', () => {
        let warned = 0

        fc.assert(
            fc.property(condition, (source) => {
                if (said(source).length === 0) return
                warned++
                expect(
                    values.some((event) => fails(source, event)),
                    source
                ).toBe(true)
            }),
            { numRuns: 20_000, seed: 20261225 }
        )
        expect(warned).toBeGreaterThan(1000)
    }, 60_000)
})
