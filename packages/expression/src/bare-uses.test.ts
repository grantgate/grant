// SPDX-License-Identifier: Apache-2.0
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { bareUses, orSides } from './bare-uses.ts'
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

    it('says of a yes or no given as it stands, and of a list looked into, where told which those are', () => {
        const of = (kind: 'yes-or-no' | 'list', source: string) =>
            bareUses(
                source,
                'routing.when',
                () => false,
                (path) => (path[1] === 'x' ? kind : undefined)
            ).map(({ path, by }) => `${path.join('.')} ${by}`)

        for (const [kind, source, by] of [
            ['yes-or-no', 'event.x', ''],
            ['yes-or-no', '!event.x', '!'],
            ['yes-or-no', 'event.y == "a" || event.x', '||'],
            ['list', '"a" in event.x', 'in'],
            ['yes-or-no', 'event.x ? true : false', '?:'],
            ['yes-or-no', '!event.x ? true : false', '!'],
            ['yes-or-no', 'event.y == "b" && (event.x ? true : false)', '?:']
        ] as const) {
            expect([source, of(kind, source)]).toEqual([source, [`event.x ${by}`]])
            // It does fail there.
            expect(() => evaluateCondition(source, { event: { x: null, y: 'b' } }, 'routing.when')).toThrow()
        }
        for (const [kind, source] of [
            ['yes-or-no', 'event.x == true'],
            ['yes-or-no', 'event.x != null && event.x'],
            ['list', 'event.x != null && "a" in event.x'],
            ['list', 'event.x in ["a"]'],
            ['yes-or-no', 'event.x == null || (event.x ? true : false)']
        ] as const) {
            expect([source, of(kind, source)]).toEqual([source, []])
        }
        expect(said('"a" in event.x')).toEqual([])
    })

    it('says of a read through an entry of a list, whatever takes it, where told which names are such', () => {
        const of = (source: string) =>
            bareUses(
                source,
                'routing.when',
                () => false,
                (path) => (path[1] === 'x' && path.length > 2 ? 'entry' : undefined)
            ).map(({ path, by }) => `${path.join('.')} ${by}`)

        for (const [source, by] of [
            ['event.x[0].a == "b"', ''],
            ['event.x[0].a == null', ''],
            ['event.x[0].a != "b"', ''],
            ['event.x[0].a.startsWith("b")', 'startsWith']
        ] as const) {
            expect([source, of(source)]).toEqual([source, [`event.x.0.a ${by}`]])
            expect(() => evaluateCondition(source, { event: { x: null } }, 'routing.when')).toThrow()
        }
        for (const source of [
            'event.x != null && event.x[0].a == "b"',
            'event.x == null || event.x[0].a == "b"'
        ]) {
            expect([source, of(source)]).toEqual([source, []])
        }
    })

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

describe('orSides', () => {
    it('tells of each side of a top `||` what it is alone and what it compares with null', () => {
        const source =
            'event.a != null && event.b > 1 && null != event.c || !event.d || event.e == null || event.f.g'

        expect(orSides(source, 'routing.when')).toEqual([
            {
                notNull: [
                    ['event', 'a'],
                    ['event', 'c']
                ]
            },
            { alone: ['event', 'd'], notNull: [] },
            { isNull: ['event', 'e'], notNull: [] },
            { alone: ['event', 'f', 'g'], notNull: [] }
        ])
        expect(orSides('event.a != null && (event.b || event.c)', 'routing.when')).toEqual([
            { notNull: [['event', 'a']] }
        ])
        expect(orSides('event.a ==', 'routing.when')).toEqual([])
    })
})
