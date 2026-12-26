// SPDX-License-Identifier: Apache-2.0
import { Environment } from '@marcbachmann/cel-js'
import { describe, expect, it, vi } from 'vitest'
import { guard, guarded, isNamed, markProgram, registerInternals } from './cel-library.ts'

describe('the guard on the library’s evaluator', () => {
    const setUp = () => {
        const env = new Environment()
        registerInternals(env)
        env.registerVariable('v', 'dyn')
        const evaluator = guard(env)
        const compiled = env.parse('v[v.key] + 1.0')
        compiled.check()
        markProgram(compiled.ast)

        return { evaluator, evaluate: () => guarded(compiled.ast, () => compiled({ v: { key: 'a', a: 1 } })) }
    }

    it('sees the keys of a program as it runs', () => {
        expect(setUp().evaluate()).toBe(2)
    })

    // Were an update of the library to run nodes some other way, what guards them would not run either.
    it('refuses an evaluation it saw nothing of', () => {
        const { evaluator, evaluate } = setUp()

        delete (evaluator as { run?: unknown }).run

        expect(evaluate).toThrow(expect.objectContaining({ code: 'EXP-203' }))
    })
})

// Grant charges for naming a value where it marked the node; the library is watched for where it does.
describe('the values the library names', () => {
    /** The names of the variables whose node is marked. */
    function marked(node: unknown, found = new Set<string>()): Set<string> {
        if (Array.isArray(node)) {
            for (const each of node) marked(each, found)
        } else if (typeof node === 'object' && node !== null && 'op' in node && 'args' in node) {
            if (node.op === 'id' && isNamed(node)) found.add(node.args as string)
            marked(node.args, found)
        }

        return found
    }

    it.each([
        '!a',
        '-a',
        ...['==', '!=', 'in', '+', '-', '*', '/', '%', '<', '<=', '>', '>='].map((op) => `a ${op} b`),
        'a || b',
        'a && b',
        'a ? b : c',
        'size(a)',
        'dyn(a)',
        'a.size()',
        'a.contains(b)',
        '[a, b]',
        '[a, b].size()',
        '{"k": a}',
        'a.k',
        'a[b]',
        'a.all(x, b)',
        'a.exists(x, b)',
        'a.exists_one(x, b)',
        'a.filter(x, b)',
        'a.map(x, b)',
        'a.map(x, b, c)'
    ])('are those of the nodes that are charged: %s', (source) => {
        const named = new Set<unknown>()
        const env = new Environment()
        registerInternals(env)
        for (const name of ['a', 'b', 'c']) env.registerVariable(name, 'dyn')
        // Watched before the guard takes hold of the evaluator.
        const probe = guard(env) as unknown as object
        const library = Object.getPrototypeOf(probe) as { debugTypeDeep: (value: unknown) => unknown }
        const { debugTypeDeep } = library
        let depth = 0

        vi.spyOn(library, 'debugTypeDeep').mockImplementation(function (this: unknown, value: unknown) {
            // What a list or a map holds is named on the way, and charged with it.
            if (depth === 0) named.add(value)
            depth += 1
            try {
                return debugTypeDeep.call(this, value)
            } finally {
                depth -= 1
            }
        })

        const compiled = env.parse(source)
        compiled.check()
        markProgram(compiled.ast)
        const seen = new Set<string>()

        // Each a map, true, false or a key, in every combination: which of them is named can turn on it.
        const values = () => [{ k: 1 }, true, false, 'k']

        for (const a of values()) {
            for (const b of values()) {
                for (const c of values()) {
                    named.clear()

                    try {
                        guarded(compiled.ast, () => compiled({ a, b, c }))
                    } catch {
                        // Most of the combinations are of the wrong kinds.
                    }

                    for (const [name, value] of Object.entries({ a, b, c })) {
                        if (typeof value === 'object' && named.has(value)) seen.add(name)
                    }
                }
            }
        }

        vi.restoreAllMocks()
        expect([...marked(compiled.ast)].sort()).toEqual([...seen].sort())
    })
})
