// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { CALLABLE, REFUSED } from './calls.ts'
import { celDefinitions, compileCel } from './cel.ts'

describe('what a condition may call', () => {
    // A library update that adds a name, or drops one, fails here: list it, or refuse it.
    it.each(['function', 'method'] as const)('lists every %s there is, as callable or as refused', (kind) => {
        const there = celDefinitions('rule.when')
            .functions.filter(({ receiverType }) => !!receiverType === (kind === 'method'))
            .map(({ name }) => name)
            // What calls are compiled as, which nobody may write.
            .filter((name) => !name.startsWith('grant_'))

        // Renamed before the library sees it.
        if (kind === 'function') there.push('pathsChanged')

        expect([...new Set(there)].sort()).toEqual([...CALLABLE[kind], ...REFUSED[kind]].sort())
    })

    it('has on the docs page every call that CEL does not have, and no other of them', () => {
        // What the CEL language definition has, the macros among them. An optional's methods are of no use
        // without optional values.
        const cel = new Set(
            'all bool bytes contains double duration dyn endsWith exists exists_one filter getDate getDayOfMonth getDayOfWeek getDayOfYear getFullYear getHours getMilliseconds getMinutes getMonth getSeconds has int map matches size startsWith string timestamp uint hasValue none of value'.split(
                ' '
            )
        )
        // The test runs on Node; the package's own types stay free of it.
        type Fs = { readFileSync(path: string, encoding: 'utf8'): string }
        const node = globalThis as unknown as { process: { getBuiltinModule(id: 'node:fs'): Fs } }
        const { dirname } = import.meta as unknown as { dirname: string }
        const page = node.process
            .getBuiltinModule('node:fs')
            .readFileSync(`${dirname}/../../../apps/docs/src/content/docs/expressions.md`, 'utf8')
        const section = page.split('\n## What Grant adds\n')[1]?.split('\n## ')[0] ?? ''
        // A name in a code span, alone or as what is called there.
        const listed = [...section.matchAll(/`([^`]+)`/g)].flatMap(([, code]) =>
            [...(code as string).matchAll(/^(\w+)$|(\w+)\(/g)].map(
                (found) => found[1] ?? (found[2] as string)
            )
        )
        const added = [...CALLABLE.function, ...CALLABLE.method].filter((name) => !cel.has(name))

        expect([...new Set(listed)].filter((name) => !cel.has(name)).sort()).toEqual(added.sort())
    })

    it.each([
        ['release.tag.startWith("v")', 'There is no `.startWith()`; did you mean `.startsWith()`?'],
        ['siz(release.tag) > 0', 'There is no `siz()`; did you mean `size()`?'],
        ['release.tag.zzzzzz()', 'There is no `.zzzzzz()`'],
        ['startsWith(release.tag, "v")', 'There is no `startsWith()`; write `x.startsWith()`'],
        ['release.tag.semver()', 'There is no `.semver()`; write `semver(x)`']
    ])('says what is not there in %s', (source, message) => {
        expect(compileCel(source, 'rule.when').issues).toMatchObject([{ code: 'EXP-121', message }])
    })
})
