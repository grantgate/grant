// SPDX-License-Identifier: Apache-2.0

import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { compileCel, conditionsOn, evaluateCel, evaluateCondition, LIMITS } from './cel.ts'
import type { ContextId } from './contexts.ts'
import type { Issue } from './issues.ts'

const facts = (more: Record<string, unknown> = {}) => ({
    release: { tag: 'v1', fields: {}, changes: [], changedPaths: ['a'], ...more },
    project: {},
    environment: { id: 'production' },
    now: new Date(0)
})

/** What `source` is first refused for, as it is compiled, or else as it is evaluated. */
function refused(source: string, more?: Record<string, unknown>, context: ContextId = 'rule.when'): Issue {
    const { program, issues } = compileCel(source, context)

    if (issues[0]) return issues[0]

    return evaluateCel(program as NonNullable<typeof program>, facts(more)).error as Issue
}

const filled = (length: number) => 'a'.repeat(length)
/** `[1]`, or a text, doubled as often as `levels` says. */
const doubled = (seed: string, levels: number) =>
    Array.from({ length: levels }).reduce<string>((inner) => `[${inner}].map(a, a + a)[0]`, seed)
const nested = (levels: number) => Array.from({ length: levels }).reduce<unknown>((inner) => [inner], 'x')

interface Case {
    id: string
    source: string
    params?: Record<string, unknown>
    more?: Record<string, unknown>
    context?: ContextId
}

const CASES: Case[] = [
    { id: 'EXP-110', source: 'foo == 1', params: { name: 'foo' } },
    { id: 'EXP-111.name', source: 'actor.login == ""', params: { name: 'actor' } },
    { id: 'EXP-111.paths_changed', source: 'pathsChanged("a")', context: 'issue.url' },
    { id: 'EXP-120.has', source: 'has(1)' },
    { id: 'EXP-121.paths', source: 'pathsChanged("a")', more: { changedPaths: 'a' } },
    { id: 'EXP-121.glob', source: 'pathsChanged()' },
    { id: 'EXP-121.text', source: 'release.tag.matches(1)', params: { name: 'matches' } },
    { id: 'EXP-121.function', source: 'sort([1])', params: { name: 'sort()' } },
    {
        id: 'EXP-121.function_meant',
        source: 'release.tag.startWith("v")',
        params: { name: '.startWith()', meant: '.startsWith()' }
    },
    {
        id: 'EXP-121.function_other',
        source: 'contains("a", "b")',
        params: { name: 'contains()', write: 'x.contains()' }
    },
    { id: 'EXP-121.join', source: 'release.changes.join() == ""', more: { changes: [1] } },
    { id: 'EXP-121.key', source: 'release.fields[release.fields] == 1' },
    { id: 'EXP-122', source: '"a"', params: { type: 'string' } },
    { id: 'EXP-122', source: 'release.tag', params: { type: 'string' } },
    { id: 'EXP-124.grouping', source: 'true == 1 < 2' },
    { id: 'EXP-124.duration', source: 'duration("1h") + release.createdAt > duration("1h")' },
    { id: 'EXP-130.refused', source: 'type(1) == 1', params: { name: 'type()' } },
    { id: 'EXP-130.refused', source: 'release.tag.__proto__ == 1', params: { name: '__proto__' } },
    {
        id: 'EXP-130.nested',
        source: '[1].all(a, [1].all(b, [1].all(c, true)))',
        params: { max: LIMITS.comprehensionDepth }
    },
    { id: 'EXP-130.regex_reason', source: '"a".matches("(")', params: { pattern: '(' } },
    { id: 'EXP-130.too_large_condition', source: `release.tag.matches("${'(?:abcdefg){1000}'.repeat(15)}")` },
    { id: 'EXP-130.long', source: `"a".matches("${filled(513)}")`, params: { max: 512 } },
    { id: 'EXP-140', source: `"${filled(LIMITS.sourceChars)}" == ""`, params: { max: LIMITS.sourceChars } },
    { id: 'EXP-200.int', source: 'int(release.tag) > 1' },
    { id: 'EXP-200.uint', source: 'uint(release.tag) > 1u' },
    { id: 'EXP-200.double', source: 'double(release.tag) > 1.0' },
    { id: 'EXP-200.timestamp', source: 'timestamp(release.tag) > now' },
    { id: 'EXP-200.years', source: 'timestamp("0000-01-01T00:00:00Z") > now' },
    { id: 'EXP-200.duration', source: 'duration(release.tag) > duration("1s")' },
    { id: 'EXP-200.days', source: 'duration("2d") > duration("1s")', params: { hours: '48h', value: '2d' } },
    {
        id: 'EXP-200.key',
        source: 'release.fields[release.tag] == 1',
        params: { name: '__proto__' },
        more: { tag: '__proto__' }
    },
    { id: 'EXP-202.call', source: 'release.tag.substring(5) == ""', params: { what: 'substring()' } },
    {
        id: 'EXP-203.work',
        source: `release.tag.split("").all(a, ${slow()} && ${slow()})`,
        more: { tag: filled(10_000) }
    },
    {
        id: 'EXP-203.list',
        source: 'size(release.tag.split("")) > 0',
        params: { max: 10_000 },
        more: { tag: filled(10_001) }
    },
    { id: 'EXP-203.text', source: `size(${doubled('"ab"', 20)}) > 0`, params: { max: 65_536 } },
    { id: 'EXP-203.bytes', source: `size(${doubled('bytes("ab")', 20)}) > 0`, params: { max: 262_144 } },
    {
        id: 'EXP-203.nested',
        source: 'release.deep == release.deep',
        params: { max: 256 },
        more: { deep: nested(400) }
    },
    {
        id: 'EXP-203.oversized',
        source: 'release.tag == ""',
        params: { path: 'release.tag', size: 65_537, unit: 'characters', bound: 65_536 },
        more: { tag: filled(65_537) }
    },
    { id: 'EXP-206.integer', source: 'int("9223372036854775808") > 1', params: { name: 'int' } },
    { id: 'EXP-206.uint', source: 'uint(-1.5) > 1u' },
    { id: 'EXP-206.double', source: 'double("1e999") > 1.0' },
    { id: 'EXP-206.duration', source: 'duration("9999999h") > duration("1s")' },
    {
        id: 'EXP-401.invalid',
        source: 'semver(release.tag).major == 1',
        params: { value: 'v1.x' },
        more: { tag: 'v1.x' }
    },
    {
        id: 'EXP-401.large',
        source: 'semver(release.tag).major == 1',
        params: { value: '99999999999999999999.0.0', max: '9223372036854775807' },
        more: { tag: '99999999999999999999.0.0' }
    },
    { id: 'EXP-402.invalid', source: 'semverSatisfies("1.0.0", "nope")', params: { range: 'nope' } },
    {
        id: 'EXP-402.large',
        source: 'semverSatisfies("1.0.0", ">99999999999999999999")',
        params: { range: '>99999999999999999999', max: '9223372036854775807' }
    },
    { id: 'EXP-403.glob', source: '"a".glob("[")', params: { glob: '[' } },
    { id: 'EXP-403.long', source: `"a".glob("${filled(600)}")`, params: { max: 512 } },
    { id: 'EXP-404', source: 'now.getHours("Mars/Olympus") == 1', params: { zone: 'Mars/Olympus' } }
]

function slow() {
    return 'now.getHours("Asia/Bangkok") >= 0'
}

describe('the words of a refused condition', () => {
    it.each(CASES)('names $id', ({ id, source, params, more, context }) => {
        const found = refused(source, more, context)

        if (params === undefined) expect(found.words).toEqual({ id })
        else expect(found.words).toEqual({ id, params: expect.objectContaining(params) })
        expect(untold(found)).toEqual([])
    })

    // A message cut short hides the middle of what it quotes: a name is not to show it again.
    it('has no words where the cut took a name out of the message', () => {
        const found = refused(`${filled(300)} == 1`)

        expect(found.message).toContain('…')
        expect(found.words).toBeUndefined()
    })

    it('keeps them through conditionsOn() and evaluateCondition(), compiled or not', () => {
        for (const [source, id] of [
            ['foo == 1', 'EXP-110'],
            ['int(release.tag) > 1', 'EXP-200.int']
        ] as const) {
            expect(() => evaluateCondition(source, facts())).toThrow(
                expect.objectContaining({ words: expect.objectContaining({ id }) })
            )
            expect(() => conditionsOn(facts(), 'rule.when')(source)).toThrow(
                expect.objectContaining({ words: expect.objectContaining({ id }) })
            )
        }
    })
})
