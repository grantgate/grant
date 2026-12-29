// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// What the tag tester says a tag comes to, held against what announcing does with it from every branch.
import { parseConfig } from '@grantgate/config-model'
import { matchTag } from '@grantgate/core'
import { describe, expect, it } from 'vitest'
import { starterDocument } from './draft-data.ts'
import { coreAnswer } from './tag-answer.fixtures.ts'
import { tagVerdict, type Verdict } from './tag-verdict.ts'

/** A type's branch list; null where its pattern does not take the tag. */
type Branches = readonly string[] | null

const TAG = 'v1.0.0'
/** A real branch that each listed glob matches; none where no branch can. */
const REAL: Record<string, string | undefined> = {
    main: 'main',
    'release/*': 'release/2.0',
    'release/1*': 'release/1.5',
    'release/?': 'release/7',
    '*': 'solo',
    '**': 'any/where',
    'main ': undefined,
    'main, develop': undefined,
    'refs/heads/main': undefined,
    '[': undefined
}
/** Globs of the named cases alone: a negated class may be read as matching more of another than it does. */
const ONCE: Record<string, string> = { '[mn]ain': 'main', 'v[!0-9]': 'va', '*/*': 'any/where' }
/** Two that no list names, without a slash and with. */
const OTHERS = ['other', 'team/other']
const real = { ...REAL, ...ONCE }
const NAMED = [undefined, ...Object.values(real).filter((each) => each !== undefined), ...OTHERS]

const typesOf = (lists: Record<string, Branches>) => {
    const releaseTypes = Object.entries(lists).map(([id, branches]) => ({
        id,
        name: id.toUpperCase(),
        detection: { sources: [{ kind: 'api' }, { kind: 'manual' }] },
        matching: { tagPattern: { value: branches ? 'v*' : 'x*' }, ...(branches && { branches }) }
    }))
    const { config } = parseConfig({ ...starterDocument(1, { slug: 'web', name: 'Web' }), releaseTypes })
    if (!config) throw new Error(`Not a configuration: ${JSON.stringify(lists)}`)

    return config.releaseTypes
}

/** Each type's verdict, having held all it says against announcing from each branch. */
async function held(lists: Record<string, Branches>) {
    const releaseTypes = typesOf(lists)
    const branchesOf = (id: string) => lists[id] ?? []
    const announced = (branch: string | undefined) => {
        const match = matchTag({
            releaseTypes,
            source: { kind: 'api' },
            tag: TAG,
            ref: branch === undefined ? undefined : `refs/heads/${branch}`
        })
        return match.ok ? match.type.id : null
    }
    const answer = await coreAnswer(releaseTypes, TAG)
    const truth = NAMED.map(announced)
    const verdicts: Record<string, Verdict> = {}

    for (const id of Object.keys(lists)) {
        const { verdict, split } = tagVerdict(answer, id, branchesOf)
        verdicts[id] = verdict

        // With no branch named it is this one's; else some branch's; else some other's; else nobody's.
        const expected =
            truth[0] === id
                ? 'takes'
                : truth.includes(id)
                  ? 'depends'
                  : truth.some(Boolean) || answer.refusal?.code !== 'release.ambiguous_type'
                    ? 'not'
                    : 'refused'
        expect([lists, id, verdict]).toEqual([lists, id, expected])

        for (const { type, branches } of split?.from ?? []) {
            for (const glob of branches) {
                if (real[glob]) expect([lists, glob, announced(real[glob])]).toEqual([lists, glob, type])
            }
        }
        for (const glob of split?.refused ?? []) {
            if (real[glob]) expect([lists, glob, announced(real[glob])]).toEqual([lists, glob, null])
        }
        // A branch no list names goes to the type that takes any, and it is said which.
        for (const other of split ? OTHERS : []) {
            const got = announced(other)
            if (got && branchesOf(got).length === 0) expect([lists, split?.elsewhere]).toEqual([lists, got])
        }
    }

    return verdicts
}

const EVERY: Branches[] = [...Object.keys(REAL).map((glob) => [glob]), ['main', 'release/*'], []]

describe('what a tag comes to over every branch', () => {
    it.each<[string, Record<string, Branches>, Record<string, Verdict>]>([
        ['each with its own branches', { a: ['main'], b: ['release/*'] }, { a: 'depends', b: 'depends' }],
        ['one for some branches, one for any', { a: ['main'], b: [] }, { a: 'not', b: 'depends' }],
        ['two with the same branches', { a: ['main'], b: ['main'] }, { a: 'refused', b: 'refused' }],
        ['one list in the other', { a: ['main'], b: ['main', 'release/*'] }, { a: 'not', b: 'depends' }],
        ['two for any and one for some', { a: [], b: [], c: ['main'] }, { a: 'refused', c: 'refused' }],
        [
            'one that the pattern keeps out',
            { a: ['main'], b: ['release/*'], c: null },
            { c: 'not', a: 'depends' }
        ],
        ['one kept out, where nobody can have it', { a: [], b: [], c: null }, { c: 'refused' }],
        ['one alone, for some branches', { a: ['main'], b: null }, { a: 'takes', b: 'not' }],
        ['a class of characters', { a: ['[mn]ain'], b: ['release/*'] }, { a: 'depends', b: 'depends' }],
        ['a class of all but some', { a: ['v[!0-9]'], b: ['release/*'] }, { a: 'depends', b: 'depends' }],
        ['one for every name with a slash, one for any', { a: ['*/*'], b: [] }, { a: 'not', b: 'depends' }]
    ])('%s', async (_, lists, verdicts) => {
        expect(await held(lists)).toMatchObject(verdicts)
    })

    it('says of two types told apart by their branches what announcing does from each', async () => {
        const each = [...EVERY, null]

        for (const a of each) for (const b of each) await held({ a, b })
    })

    it('says it of three that all take the tag', async () => {
        for (const a of EVERY) for (const b of EVERY) for (const c of EVERY) await held({ a, b, c })
    }, 60_000)

    it('refuses for every type where one of them cannot be read', async () => {
        const [a, b] = typesOf({ a: null, b: [] })
        const broken = { ...b, matching: { ...b?.matching, tagPattern: { syntax: 'regex', value: '(' } } }
        const answer = await coreAnswer([a, broken] as never, TAG)

        // `a` refuses the tag itself, and still the broken one is what announcing says.
        expect(tagVerdict(answer, 'a', () => []).verdict).toBe('refused')
    })

    it('has nothing of branches to say by hand, where the type is named', async () => {
        const answer = await coreAnswer(typesOf({ a: ['main'], b: [] }), TAG, 'a')

        expect(tagVerdict(answer, 'a', () => ['main'])).toEqual({ verdict: 'takes' })
    })
})
