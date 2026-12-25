// SPDX-License-Identifier: Apache-2.0
// What Grant does to @marcbachmann/cel-js from inside, past what an expression may be refused for. It is
// written for 8.0.0, which is pinned exactly. On an update, check that:
// - a registered function is still called with the environment's evaluator as `this`;
// - every node but the root is still evaluated through that evaluator's `run`, and is the node of the checked
//   syntax tree, in which a `[]` node keeps its key as the second of its `args`;
// - a parameter of type `ast` still registers a macro, with `typeCheck`, `evaluate` and `async`;
// - `1u` still evaluates to an object of the class every `uint` is of.
// cel.ts relies on two things more: `argTypes` on a checked call, and `start` and `end` on a node.

import { type ASTNode, type Environment, evaluate } from '@marcbachmann/cel-js'
import { ExpressionError } from './issues.ts'

interface Node {
    op: string
    args: unknown
}

interface Evaluator {
    run(node: object, context: unknown): unknown
}

/** What a macro is given to check and to run its parts with. */
interface Checker {
    check(node: Node, context: unknown): unknown
    getType(name: string): unknown
}

interface Has {
    args: Node[]
    root: Node
    names: string[]
}

const CAPTURE = 'grant_evaluator'

let captured: Evaluator | undefined
/** How many nodes the guard has seen run, in this process. */
let seen = 0
const computedKeys = new WeakSet<object>()

const isNode = (value: unknown): value is Node =>
    typeof value === 'object' && value !== null && 'op' in value && 'args' in value

const isPlain = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== 'object' || value === null) return false

    const proto = Object.getPrototypeOf(value)

    return proto === Object.prototype || proto === null
}

/** What a map holds under `name`: nothing of any other value. */
function member(value: unknown, name: string): unknown {
    if (value instanceof Map) return value.get(name)

    return isPlain(value) && Object.hasOwn(value, name) ? value[name] : undefined
}

/**
 * has() as the library has it, but for two things: it is true of a map alone, where the library finds what a
 * time or a duration inherits, and no value is given a type on the way, as in a call that takes `dyn`.
 */
const hasMacro = ({ args }: { args: Node[] }) => ({
    args,
    async: false,
    typeCheck(checker: Checker, macro: Has, context: unknown) {
        const names: string[] = []
        let node = macro.args[0] as Node

        while (node.op === '.') {
            const [object, name] = node.args as [Node, string]
            names.unshift(name)
            node = object
        }

        if (names.length === 0 || node.op !== 'id') {
            throw new ExpressionError('EXP-120', 'has() invalid argument')
        }

        checker.check(node, context)
        macro.root = node
        macro.names = names

        return checker.getType('bool')
    },
    evaluate(evaluator: Evaluator, macro: Has, context: unknown) {
        let value = evaluator.run(macro.root, context)

        for (const [at, name] of macro.names.entries()) {
            value = member(value, name)

            // All but the last have to be there, as the library has it.
            if (value === undefined && at < macro.names.length - 1) {
                throw new ExpressionError('EXP-200', `No such key: ${name}`)
            }
        }

        return value !== undefined
    }
})

/** Adds to `env` what the rest of this file needs, and the has() that `grant_has` names. */
export function registerInternals(env: Environment): Environment {
    return env
        .registerFunction(`${CAPTURE}(): bool`, function (this: unknown) {
            captured = this as Evaluator

            return true
        })
        .registerFunction('grant_has(ast): bool', hasMacro)
}

/** The class of a `uint`, which the library does not export and whose name a bundler may change. */
const UINT: object = Object.getPrototypeOf(evaluate('1u'))

/** The kinds a key may be of. A list reads as the text of its items, `["__proto__"]` as that name. */
function checkKey(key: unknown): void {
    if (key === '__proto__') {
        throw new ExpressionError('EXP-200', 'No such key: __proto__')
    }

    // A `uint` is the one number the library holds as an object.
    const uint = typeof key === 'object' && key !== null && Object.getPrototypeOf(key) === UINT

    if (!uint && !['string', 'number', 'bigint', 'boolean'].includes(typeof key)) {
        throw new ExpressionError('EXP-121', 'A key is text, a number or a bool')
    }
}

/**
 * Has the evaluator of `env` pass every node it runs by Grant, which refuses a computed key that is none:
 * what stands between `[` and `]` is compiled as written, so that its type is still checked.
 */
export function guard(env: Environment): Evaluator {
    captured = undefined
    env.parse(`${CAPTURE}()`)({})

    const evaluator = captured as Evaluator | undefined

    if (!evaluator) {
        throw new Error('The CEL library no longer hands its evaluator to a function it calls')
    }

    const { run } = evaluator

    evaluator.run = function (this: Evaluator, node, context) {
        seen += 1
        const value = run.call(this, node, context)

        if (computedKeys.has(node)) checkKey(value)

        return value
    }

    return evaluator
}

/** Marks the keys of a checked program for the guard. */
export function markKeys(node: unknown): void {
    if (Array.isArray(node)) {
        node.forEach(markKeys)
    } else if (isNode(node)) {
        if (node.op === '[]') computedKeys.add((node.args as [Node, Node])[1])

        markKeys(node.args)
    }
}

/**
 * Runs a checked program of a guarded environment, and refuses the answer should the guard have seen none of
 * it: what is not watched has no limits. The root alone is not run through the evaluator.
 */
export function guarded<T>(root: ASTNode, evaluate: () => T): T {
    const before = seen
    const value = evaluate()

    if (seen === before && [(root as Node).args].flat(2).some(isNode)) {
        throw new ExpressionError(
            'EXP-203',
            'The expression could not be held to its limits, so it is refused'
        )
    }

    return value
}
