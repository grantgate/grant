// SPDX-License-Identifier: Apache-2.0
// What a workflow file says it takes when it is dispatched. The file is written by whoever can push to the
// repository, so it is taken as untrusted: capped in size, and never turned into a value as a whole, which
// for a small file can hold the server for minutes (collections used as keys) or take memory without end
// (aliases). Only what stands under on.workflow_dispatch.inputs is read, node by node.

import { isAlias, isCollection, isMap, isNode, isPair, isScalar, isSeq, parseDocument } from 'yaml'

/** Far more than a person writes into a workflow. Parsing it holds the server, in proportion to its size. */
export const MAX_WORKFLOW_BYTES = 64 * 1024
export const MAX_INPUTS = 100
export const MAX_OPTIONS = 100

export interface DeclaredInput {
    name: string
    type: string | undefined
    required: boolean
    description: string | undefined
    /**
     * The value as GitHub has it, or null where that cannot be told from the file. Undefined where it declares
     * none.
     */
    default: string | null | undefined
    /** Each as `default` is, one more than `MAX_OPTIONS` where there are more; undefined where it lists none. */
    options: (string | null)[] | undefined
    /** It says something here that is not understood: a setting, a type or a `required` of another shape. */
    unread: boolean
}

export type WorkflowFile =
    /** `cut`: it declares inputs that are not among these. */
    | { inputs: DeclaredInput[]; cut: boolean }
    /** `trigger`: it has no `workflow_dispatch`. `yaml`: it cannot be read. */
    | { fault: 'trigger' | 'yaml' }

/** The node an alias stands for, and any other node itself. */
type Resolve = (node: unknown) => unknown

/**
 * Undefined where an alias stands for nothing. Walked once with a list: the library looks through the whole
 * document for each alias, and by recursion.
 */
function aliasesOf(root: unknown): Resolve | undefined {
    const anchored = new Map<string, unknown>()
    const targets = new Map<unknown, unknown>()
    const pending = [root]

    while (pending.length > 0) {
        const node = pending.pop()

        if (isAlias(node)) {
            const target = anchored.get(node.source)

            if (target === undefined) return undefined
            targets.set(node, target)
        } else if (isPair(node)) {
            pending.push(node.value, node.key)
        } else if (isNode(node)) {
            if (node.anchor) anchored.set(node.anchor, node)
            if (isCollection(node)) {
                for (let at = node.items.length - 1; at >= 0; at -= 1) pending.push(node.items[at])
            }
        }
    }

    return (node) => (isAlias(node) ? targets.get(node) : node)
}

/** What a mapping holds under `key`, the last where it is written twice; undefined where it has no such key. */
function under(map: unknown, key: string, resolve: Resolve): unknown {
    if (!isMap(map)) return undefined

    for (let at = map.items.length - 1; at >= 0; at -= 1) {
        const pair = map.items[at]
        const named = resolve(pair?.key)

        if (isScalar(named) && named.value === key) return resolve(pair?.value) ?? null
    }

    return undefined
}

const stringOf = (node: unknown) =>
    isScalar(node) && typeof node.value === 'string' ? node.value : undefined

/** Whether a key is not there, or holds nothing. */
const absent = (node: unknown) =>
    node === undefined || node === null || (isScalar(node) && node.value === null)

/**
 * Whether a number's text is how it would be printed again: of no more digits than are certain to survive,
 * and not in a range where an exponent is written for it.
 */
const printsAsWritten = (value: number, source: string) =>
    String(value) === source &&
    source.replace(/^-?[0.]*/, '').replace('.', '').length <= 15 &&
    (value === 0 || (Math.abs(value) >= 1e-4 && Math.abs(value) < 1e15))

/**
 * A value as text, or null where what GitHub makes of it cannot be told: its documentation says nothing of a
 * number or a boolean left unquoted, and `1.10`, `007` or `True` may reach a run as `1.1`, `7` or `true`.
 */
function written(node: unknown): string | null {
    if (!isScalar(node)) return null

    const { value, source } = node

    if (typeof value === 'string') return value
    if (typeof value === 'boolean') return String(value) === source ? source : null

    return typeof value === 'number' && source !== undefined && printsAsWritten(value, source) ? source : null
}

function inputOf(name: string, spec: unknown, resolve: Resolve): DeclaredInput {
    const preset = under(spec, 'default', resolve)
    const type = under(spec, 'type', resolve)
    const options = under(spec, 'options', resolve)
    const required = under(spec, 'required', resolve)
    const flag = isScalar(required) ? required.value : undefined

    return {
        name,
        type: stringOf(type),
        required: flag === true,
        description: stringOf(under(spec, 'description', resolve)),
        default: absent(preset) ? undefined : written(preset),
        options: isSeq(options)
            ? options.items.slice(0, MAX_OPTIONS + 1).map((each) => written(resolve(each)))
            : undefined,
        unread:
            !(absent(spec) || isMap(spec)) ||
            !(absent(type) || stringOf(type) !== undefined) ||
            !(absent(required) || typeof flag === 'boolean')
    }
}

/** What `on:` says of `workflow_dispatch`: its settings, or undefined where the workflow has no such trigger. */
function dispatchOf(on: unknown, resolve: Resolve): unknown {
    const named = (node: unknown) => stringOf(resolve(node)) === 'workflow_dispatch'

    if (isScalar(on)) return named(on) ? null : undefined
    if (isSeq(on)) return on.items.some(named) ? null : undefined

    return under(on, 'workflow_dispatch', resolve)
}

/** The document's top node, or undefined where it is not YAML that can be read. */
function parsed(text: string): { contents: unknown } | undefined {
    try {
        const { errors, contents } = parseDocument(text, {
            // Under version 1.2, `on` is the word and not the boolean of 1.1.
            version: '1.2',
            schema: 'core',
            uniqueKeys: false,
            prettyErrors: false,
            // The library's warnings quote the file, to the process's own log.
            logLevel: 'error'
        })

        return errors.length === 0 ? { contents } : undefined
    } catch {
        return undefined
    }
}

export function readWorkflow(text: string): WorkflowFile {
    const document = parsed(text)
    const resolve = document && aliasesOf(document.contents)

    if (!document || !resolve) return { fault: 'yaml' }

    const dispatch = dispatchOf(under(document.contents, 'on', resolve), resolve)

    if (dispatch === undefined) return { fault: 'trigger' }

    const declared = under(dispatch, 'inputs', resolve)
    const specs = new Map<string, unknown>()
    // What stands where a mapping belongs, and is none, may hold what is then not told.
    let cut = !(absent(dispatch) || isMap(dispatch)) || !(absent(declared) || isMap(declared))

    for (const pair of isMap(declared) ? declared.items : []) {
        const key = resolve(pair.key)

        if (isScalar(key) && key.source !== undefined) specs.set(key.source, resolve(pair.value))
        else cut = true
    }

    return {
        inputs: [...specs].slice(0, MAX_INPUTS).map(([name, spec]) => inputOf(name, spec, resolve)),
        cut: cut || specs.size > MAX_INPUTS
    }
}
