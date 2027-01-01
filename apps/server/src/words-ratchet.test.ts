// SPDX-License-Identifier: Apache-2.0
// While what the server says is being given ids: how many sentences each file still writes outside said().
// A number never rises. A new sentence that a person reads is written inside said(), with an id of the
// registry (packages/words) and its Thai (packages/words/locales/th.json).

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the sources under test are written as strings

import { readdirSync, readFileSync } from 'node:fs'
import { type Node, type SourceFile, SyntaxKind } from 'typescript/unstable/ast'
import {
    isBinaryExpression,
    isCallExpression,
    isConditionalExpression,
    isIdentifier,
    isNewExpression,
    isNoSubstitutionTemplateLiteral,
    isObjectLiteralExpression,
    isPropertyAccessExpression,
    isPropertyAssignment,
    isShorthandPropertyAssignment,
    isSpreadAssignment,
    isStringLiteral,
    isTemplateExpression,
    isVariableDeclaration
} from 'typescript/unstable/ast/is'
import { createVirtualFileSystem } from 'typescript/unstable/fs'
import { API } from 'typescript/unstable/sync'
import { describe, expect, it } from 'vitest'
import listed from './words-ratchet.json' with { type: 'json' }

/** The properties of an answer that a person reads. */
const FIELDS = new Set(['title', 'detail', 'hint', 'message', 'reason'])
/** Two words or more: a code, such as `AVAILABILITY`, is one. */
const SENTENCE = /\S\s+\S/
/** A comparison gives no words to what it chooses between. */
const COMPARISONS = new Set([
    SyntaxKind.EqualsEqualsEqualsToken,
    SyntaxKind.ExclamationEqualsEqualsToken,
    SyntaxKind.EqualsEqualsToken,
    SyntaxKind.ExclamationEqualsToken
])

const isSaid = (node: Node) =>
    isCallExpression(node) && isIdentifier(node.expression) && node.expression.text === 'said'

/** The variables that are given to said() as its answer, or spread into it: what they hold is worded. */
function answers(file: SourceFile): Set<string> {
    const names = new Set<string>()
    function visit(node: Node) {
        if (isCallExpression(node) && isSaid(node)) {
            const answer = node.arguments[1]
            const spread =
                answer && isObjectLiteralExpression(answer)
                    ? answer.properties.flatMap((each) => (isSpreadAssignment(each) ? [each.expression] : []))
                    : []
            for (const each of [answer, ...spread]) if (each && isIdentifier(each)) names.add(each.text)
        }
        node.forEachChild(visit)
    }
    file.forEachChild(visit)

    return names
}

/**
 * How many sentences of a file are given to such a property without an id: in the property itself, or in a
 * variable of the file that ends up in one.
 */
function sentences(file: SourceFile): number {
    const worded = answers(file)
    const found = new Set<number>()
    /** The variables a property is given. A set read while it grows: what they are built from is read too. */
    const given = new Set<string>()
    const variables: Array<[name: string, value: Node]> = []

    /** What a property is given. */
    function value(node: Node) {
        if (isSaid(node)) return
        if (isNewExpression(node) && isIdentifier(node.expression) && node.expression.text.endsWith('Error'))
            return
        if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) {
            if (SENTENCE.test(node.text)) found.add(node.pos)
        } else if (isTemplateExpression(node)) {
            // One sentence, whatever stands in its gaps.
            const words = [node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)]
            if (SENTENCE.test(words.join('…'))) found.add(node.pos)
        } else if (isIdentifier(node)) given.add(node.text)
        else if (isConditionalExpression(node)) {
            value(node.whenTrue)
            value(node.whenFalse)
        } else if (isCallExpression(node)) for (const each of node.arguments) value(each)
        else if (isPropertyAssignment(node)) value(node.initializer)
        else if (isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind)) return
        else if (!isPropertyAccessExpression(node)) node.forEachChild(value)
    }

    function visit(node: Node) {
        if (isSaid(node)) return
        if (isVariableDeclaration(node) && isIdentifier(node.name) && node.initializer) {
            if (worded.has(node.name.text)) return
            variables.push([node.name.text, node.initializer])
        }
        if (isPropertyAssignment(node) && isIdentifier(node.name) && FIELDS.has(node.name.text)) {
            value(node.initializer)
        }
        if (isShorthandPropertyAssignment(node) && isIdentifier(node.name) && FIELDS.has(node.name.text)) {
            given.add(node.name.text)
        }
        node.forEachChild(visit)
    }

    file.forEachChild(visit)
    for (const name of given) {
        for (const [declared, built] of variables) if (declared === name) value(built)
    }

    return found.size
}

/** The count of each of these sources, by the parser of TypeScript. */
function counted(sources: Record<string, string>): Record<string, number> {
    const files = Object.fromEntries(Object.entries(sources).map(([path, source]) => [`/v/${path}`, source]))
    const config = { compilerOptions: { noLib: true, noResolve: true }, files: Object.keys(sources) }
    const api = new API({
        cwd: '/v',
        fs: createVirtualFileSystem({ ...files, '/v/tsconfig.json': JSON.stringify(config) })
    })
    try {
        const project = api.updateSnapshot({ openProjects: ['/v/tsconfig.json'] }).getProjects()[0]

        return Object.fromEntries(
            Object.keys(sources).map((path) => {
                const file = project?.program.getSourceFile(`/v/${path}`)
                if (!file) throw new Error(`${path} was not parsed`)

                return [path, sentences(file)]
            })
        )
    } finally {
        api.close()
    }
}

const root = new URL('../../../', import.meta.url)
/** The folders whose sentences are being given ids. */
const FOLDERS = ['apps/server/src', 'packages/core/src']

const written = () =>
    Object.fromEntries(
        FOLDERS.flatMap((folder) =>
            readdirSync(new URL(`${folder}/`, root), { recursive: true, encoding: 'utf8' })
                .filter((name) => name.endsWith('.ts') && !/\.(test|docs|fixtures)\.ts$|testing/.test(name))
                .map((name) => `${folder}/${name}`)
                .map((path) => [path, readFileSync(new URL(path, root), 'utf8')])
        )
    )

const count = (source: string) => counted({ 'a.ts': source })['a.ts']

describe('sentences without an id', () => {
    const worded = "said('x.y', { title: 'Held by another run', detail: `Run ${n} holds it.` })"

    it('are none inside said(), called plainly or spread', () => {
        expect(count(`const a = ${worded}`)).toBe(0)
        expect(count(`const a = { status: 409, code: 'run.lock_conflict', ...${worded} }`)).toBe(0)
    })

    it('are those of the properties once said() is taken away', () => {
        expect(count("const a = { status: 409, title: 'Held by another run', detail: `Run ${n}.` }")).toBe(2)
    })

    it('are one for a template, whatever is nested in it, and one for each choice', () => {
        expect(count("const a = { detail: `Run ${x ? `number ${n} of it` : 'that one'} holds it.` }")).toBe(1)
        expect(count("const a = { hint: x === 'a b' ? 'Wait for it.' : 'Try it again.' }")).toBe(2)
    })

    it('are found in a variable that ends up in a property', () => {
        const source = [
            "const since = 'Recorded a while ago.'",
            'const detail = x ? `Run ${n} holds it.` : since',
            'const a = { detail }'
        ].join('\n')

        expect(count(source)).toBe(2)
    })

    it('are none in a variable that said() is given, and are counted once it is not', () => {
        const source = "const text = { title: 'Held by another run', detail: `Run ${n} holds it.` }"

        expect(count(`${source}\nconst a = said('x.y', text)`)).toBe(0)
        expect(count(`${source}\nconst a = said('x.y', { params: { n }, ...text })`)).toBe(0)
        expect(count(`${source}\nconst a = { status: 409, ...text }`)).toBe(2)
    })

    it('are not codes, errors thrown, comments or other strings', () => {
        const source = [
            "// detail: 'Never a comment like this.'",
            "const a = { reason: 'AVAILABILITY', message: new Error('lost its way') }",
            "const b = 'a query of many words'",
            "throw new Error('Never an error of the program.')"
        ].join('\n')

        expect(count(source)).toBe(0)
    })

    // A sentence given an id may leave its number higher than need be, which nothing minds.
    it('are no more in any file than are listed', () => {
        const risen = Object.entries(counted(written())).flatMap(([path, now]) => {
            const before = (listed as Record<string, number>)[path] ?? 0

            return now > before ? [`${path}: ${now} sentences without an id, where ${before} are listed`] : []
        })

        expect(risen).toEqual([])
    })
})
