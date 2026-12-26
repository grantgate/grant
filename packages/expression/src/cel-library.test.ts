// SPDX-License-Identifier: Apache-2.0
import { Environment } from '@marcbachmann/cel-js'
import { describe, expect, it } from 'vitest'
import { guard, guarded, markProgram, registerInternals } from './cel-library.ts'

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
