// SPDX-License-Identifier: Apache-2.0
// The rows of a route's condition, which reads the event it is judged by (07 §4.8).
import { describe, expect, it } from 'vitest'
import { evaluateCondition } from './cel.ts'
import { readRows } from './rows-read.ts'
import { type ConditionRow, EVENT_FIELDS, ROW_FIELDS, rowOps, textOf } from './rows-write.ts'

const declared = { 'event.release.fields.target': 'text' } as const
const names = [
    ...Object.keys(EVENT_FIELDS),
    ...Object.keys(ROW_FIELDS).map((field) => `event.${field}`),
    ...Object.keys(declared)
]
const valueFor = (field: string, op: string) => {
    if (['yes', 'no', 'empty', 'not_empty'].includes(op)) return undefined
    if (field.includes('version.m') || field.endsWith('patch')) return 1

    return op === 'one_of' || op === 'not_one_of' ? ['a', 'b'] : 'a'
}
const every = names.flatMap((field) =>
    rowOps(field, declared).map((op) => {
        const value = valueFor(field, op)

        return { field, op, ...(value !== undefined && { value }) } as ConditionRow
    })
)
/** An event of a release, which has no environment, and nothing that may be missing. */
const bare = {
    event: {
        type: 'release.ready',
        status: 'ready',
        release: {
            type: 'web',
            source: 'api',
            version: { major: null, minor: null, patch: null, prerelease: null },
            commit: { branch: null },
            fields: {}
        },
        environment: null
    }
}

describe('a route’s condition as rows', () => {
    it('writes every row as one that reads back the same, and fails on no event that lacks something', () => {
        for (const row of every) {
            const rows = { join: 'all' as const, items: [row] }
            const source = textOf(rows, declared)

            expect(readRows(source, declared, 'event'), source).toEqual({ rows })
            expect(() => evaluateCondition(source, bare, 'routing.when'), source).not.toThrow()
        }
    })

    it('asks whether the event has an environment before it asks about one', () => {
        const source = textOf({
            join: 'all',
            items: [{ field: 'event.environment.id', op: 'is', value: 'production' }]
        })

        expect(source).toBe('event.environment != null && event.environment.id == "production"')
        expect(evaluateCondition(source, bare, 'routing.when')).toBe(false)
    })

    it('says of several rows what they say', () => {
        const rows = {
            join: 'all' as const,
            items: [
                { field: 'event.type', op: 'is', value: 'run.finished' },
                { group: [{ field: 'event.status', op: 'is', value: 'failed' } as ConditionRow] },
                { field: 'event.environment.protected', op: 'yes' }
            ] as ConditionRow[]
        }

        expect(readRows(textOf(rows), {}, 'event')).toMatchObject({ rows: { join: 'all' } })
    })

    it.each([
        ['release', 'release.fields.target == "x"', { 'release.fields.target': 'text' } as const],
        ['event', 'event.release.fields.target == "x"', declared]
    ] as const)('shows a declared field written by hand with no guard, of a %s', (scope, source, fields) => {
        expect(readRows(source, fields, scope)).toMatchObject({
            rows: { items: [{ op: 'is', value: 'x' }] }
        })
    })

    it('takes no name of a rule, and a rule takes none of an event', () => {
        expect(readRows('release.type == "web"', {}, 'event')).toEqual({
            refused: 'field',
            name: 'release.type'
        })
        expect(readRows('event.type == "release.ready"')).toEqual({ refused: 'field', name: 'event.type' })
        expect(readRows('event.release.version.patch == 0')).toEqual({
            refused: 'field',
            name: 'event.release.version.patch'
        })
    })

    it('leaves what names something else of an event as text', () => {
        expect(readRows('event.actor.name == "a"', {}, 'event')).toEqual({
            refused: 'field',
            name: 'event.actor.name'
        })
        // No plain name stands behind the two that only an event has.
        expect(readRows('status == "a"', {}, 'event')).toMatchObject({ refused: 'field' })
    })
})
