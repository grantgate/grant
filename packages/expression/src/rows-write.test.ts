// SPDX-License-Identifier: Apache-2.0
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { compileCel, evaluateCondition, LIMITS } from './cel.ts'
import {
    all,
    any,
    bare,
    branch,
    every,
    guardedBranch,
    guardedLive,
    live,
    mobile,
    patch,
    rowFor,
    textFor
} from './rows.fixtures.ts'
import { readRows } from './rows-read.ts'
import { type ConditionRow, deploymentField, isDeclaredNumber, rowOps, writeRows } from './rows-write.ts'

describe('numbers of declared fields', () => {
    it.each([
        [Number('9007199254740993'), false],
        [0.0000001, false],
        [Number('1234567890123456789012'), false],
        [-0.25, true],
        [3, true],
        [Number.POSITIVE_INFINITY, false]
    ])('accepts %s only where it can be written without changing it: %s', (value, valid) => {
        expect(isDeclaredNumber(value)).toBe(valid)
        const rows = {
            join: 'all' as const,
            items: [{ field: 'release.fields.n', op: 'is', value } as ConditionRow]
        }
        if (valid) expect(writeRows(rows, { 'release.fields.n': 'number' })).toHaveProperty('source')
        else expect(() => writeRows(rows, { 'release.fields.n': 'number' })).toThrow()
    })
})

describe('a condition written from rows', () => {
    it.each(every)('compiles: $field $op', (row) => {
        const source = textFor(all(row))

        expect(compileCel(source, 'rule.when').issues).toEqual([])
    })

    it('joins all or any, with groups joined the other way', () => {
        expect(textFor(all(patch, mobile))).toBe('release.version.patch == 0 && release.type == "mobile"')
        expect(textFor(all(patch, { group: [mobile, patch] }))).toBe(
            'release.version.patch == 0 && (release.type == "mobile" || release.version.patch == 0)'
        )
    })

    it('tests that there is something to read first, bracketed among alternatives', () => {
        expect(textFor(all(branch))).toBe(guardedBranch)
        expect(textFor(all(live, mobile))).toBe(`${guardedLive} && release.type == "mobile"`)
        expect(textFor(any(branch, live))).toBe(`(${guardedBranch}) || (${guardedLive})`)
        expect(textFor(all(mobile, { group: [branch, patch] }))).toBe(
            `release.type == "mobile" && ((${guardedBranch}) || release.version.patch == 0)`
        )
    })

    it.each(every)('answers where there is nothing to read: $field $op', (row) => {
        const holds = evaluateCondition(textFor(all(row)), bare, 'rule.when')
        const there = row.field === 'release.type' || row.field === 'release.source'
        // No branch is not "main" and is in no list; nothing else holds of what is not there. The type and
        // the source are always there, and are none of the values the rows ask for.
        const negative = ['is_not', 'not_one_of'].includes(row.op)
        const expected = there
            ? negative
            : !row.field.startsWith('environment.') && (negative || row.op === 'empty')

        expect(holds).toBe(expected)
        expect(
            evaluateCondition(
                textFor(any(row, { ...mobile, value: 'web' } as ConditionRow)),
                bare,
                'rule.when'
            )
        ).toBe(true)
    })

    it('leaves out the test of a covered row only while a row before it sees to it', () => {
        const locked: ConditionRow = { field: 'environment.protected', op: 'yes', covered: true }
        const bareLocked = 'environment.protected'
        const guardedLocked = `environment != null && ${bareLocked}`

        expect(textFor(all(live, locked))).toBe(`${guardedLive} && ${bareLocked}`)
        expect(textFor(all(live, mobile, { group: [locked, patch] }))).toContain(
            `(${bareLocked} || release.version.patch == 0)`
        )
        // Removed, moved ahead of the test, or among alternatives.
        expect(textFor(all(locked))).toBe(guardedLocked)
        expect(textFor(all(locked, live))).toBe(`${guardedLocked} && ${guardedLive}`)
        expect(textFor(any(live, locked))).toBe(`(${guardedLive}) || (${guardedLocked})`)
        expect(textFor(all({ group: [live, mobile] }, locked))).toBe(
            `((${guardedLive}) || release.type == "mobile") && ${guardedLocked}`
        )
    })

    it('writes the test once for the covered rows left when the row that had it is gone', () => {
        const locked: ConditionRow = { field: 'environment.protected', op: 'yes', covered: true }
        const named = { ...live, covered: true } as ConditionRow

        expect(textFor(all(locked, named))).toBe(
            'environment != null && environment.protected && environment.id == "production"'
        )
    })

    it('writes no bracket around a group that needs none', () => {
        expect(textFor(all(patch, { group: [mobile] }))).toBe(textFor(all(patch, mobile)))
        expect(textFor(any(patch, { group: [branch] }))).toBe(textFor(any(patch, branch)))
        expect(textFor(all({ group: [patch, mobile] }))).toBe(textFor(any(patch, mobile)))
        expect(textFor(all(patch, { group: [] }))).toBe(textFor(all(patch)))
    })

    it('says every release where there is no row', () => {
        expect(textFor(all())).toBe('true')
    })

    it('is judged as the rows say', () => {
        const source = textFor(all(patch, mobile))
        const release = { type: 'mobile', version: { patch: 0 } }

        expect(evaluateCondition(source, { release }, 'rule.when')).toBe(true)
        expect(evaluateCondition(source, { release: { ...release, type: 'web' } }, 'rule.when')).toBe(false)
    })

    it('keeps any text inside its quotes, with half of a pair replaced', () => {
        const holds = (value: string) =>
            evaluateCondition(
                textFor(all(rowFor('release.commit.branch', 'is', value))),
                { release: { commit: { branch: value.replace(/\p{Surrogate}/gu, '\uFFFD') } } },
                'rule.when'
            )

        fc.assert(
            fc.property(fc.string({ unit: 'binary', maxLength: 40 }), (value) => holds(value) === true),
            { numRuns: 500 }
        )
    })

    it.each([
        { ...patch, value: '0' },
        { ...patch, value: -1 },
        { ...patch, value: 1.5 },
        { ...patch, value: 2 ** 60 },
        { field: 'release.version.patch', op: 'is' },
        { ...mobile, op: 'above' },
        { ...mobile, op: 'empty', value: undefined },
        { ...mobile, op: 'one_of', value: [] },
        { ...mobile, op: 'not_one_of', value: 'mobile' },
        { field: 'environment.protected', op: 'yes', value: 'true' },
        { field: 'release.tag', op: 'is', value: 'v1' }
    ])('refuses to write what it would not read: $field $op $value', (row) => {
        expect(() => writeRows(all(row as ConditionRow))).toThrow('A row cannot ask')
    })

    it('writes nothing longer than a condition may be', () => {
        const text = (length: number) => rowFor('release.type', 'is', 'x'.repeat(length - 18))

        expect(textFor(all(text(LIMITS.sourceChars)))).toHaveLength(LIMITS.sourceChars)
        expect(writeRows(all(text(LIMITS.sourceChars + 1)))).toEqual({ refused: 'long' })
    })
})

describe('a row of where a release is deployed', () => {
    const notYet = (place: string): ConditionRow => ({
        field: deploymentField(place),
        op: 'is_not',
        value: 'succeeded'
    })
    const nowhere = { status: null, runNumber: null, finishedAt: null }
    const facts = (place: string, status: string | null) => ({
        release: { deployments: { [place]: { ...nowhere, status } } }
    })

    it.each([
        ['staging', 'release.deployments.staging.status != "succeeded"'],
        ['pre-prod', 'release.deployments["pre-prod"].status != "succeeded"'],
        // A word of CEL is no name after a dot.
        ['in', 'release.deployments["in"].status != "succeeded"']
    ])('is written for %s so that CEL reads it, and read back', (place, source) => {
        expect(textFor(all(notYet(place)))).toBe(source)
        expect(compileCel(source, 'rule.when').issues).toEqual([])
        expect(readRows(source)).toEqual({ rows: all(notYet(place)) })
        expect(evaluateCondition(source, facts(place, null), 'rule.when')).toBe(true)
        expect(evaluateCondition(source, facts(place, 'failed'), 'rule.when')).toBe(true)
        expect(evaluateCondition(source, facts(place, 'succeeded'), 'rule.when')).toBe(false)
    })

    it('can ask whether the release has been there at all, in a route too', () => {
        const field = deploymentField('staging')
        const source = 'event.release.deployments.staging.status == null'
        const row: ConditionRow = { field: `event.${field}`, op: 'empty' }

        expect(rowOps(field)).toEqual(['is', 'is_not', 'one_of', 'not_one_of', 'empty', 'not_empty'])
        expect(textFor(all(row))).toBe(source)
        expect(readRows(source, {}, 'event')).toEqual({ rows: all(row) })
    })

    it('leaves as text what a row would write another way', () => {
        expect(readRows('release.deployments["staging"].status == "failed"')).toEqual({ refused: 'written' })
        expect(readRows('release.deployments.staging.runNumber == 1')).toMatchObject({ refused: 'field' })
    })
})
