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
