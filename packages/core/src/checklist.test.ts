// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
    type ChecklistPerson,
    type ChecklistRules,
    checklistTicks,
    mayWorkOnChecklist,
    missingForSuccess
} from './checklist.ts'

const items = [
    { id: 'login', required: true },
    { id: 'note', required: false },
    { id: 'constructor', required: true }
]
const tick = { by: 'user:alice', at: '2030-01-07T09:00:00.000Z' }

describe('checklistTicks', () => {
    it('reads who ticked which items of the checklist, and when', () => {
        const kept = { items: { login: tick, gone: tick }, renderedText: {} }

        expect([...checklistTicks({ items }, kept)]).toEqual([['login', tick]])
    })

    it.each([
        ['nothing is kept', null],
        ['no items are kept', {}],
        ['a mark says nobody', { items: { login: { at: tick.at }, note: true, constructor: null } }]
    ])('reads none when %s', (_case, kept) => {
        expect(checklistTicks({ items }, kept).size).toBe(0)
    })
})

describe('missingForSuccess', () => {
    const missing = (ticked: string[], requireAllRequired = true) =>
        missingForSuccess({ items, requireAllRequired }, new Map(ticked.map((id) => [id, tick]))).map(
            ({ id }) => id
        )

    it('is the required items not ticked, in order', () => {
        expect(missing([])).toEqual(['login', 'constructor'])
        expect(missing(['constructor', 'note'])).toEqual(['login'])
        expect(missing(['login', 'constructor'])).toEqual([])
    })

    it('is nothing when success does not need them', () => {
        expect(missing([], false)).toEqual([])
    })
})

describe('mayWorkOnChecklist', () => {
    const person = (patch: Partial<ChecklistPerson>): ChecklistPerson => ({
        isRequester: false,
        mayRun: false,
        roles: [],
        ...patch
    })

    it.each<[ChecklistRules['completedBy'], Partial<ChecklistPerson>, boolean]>([
        ['runners', { mayRun: true }, true],
        ['runners', { isRequester: true, roles: ['approver'] }, false],
        ['requester', { isRequester: true, mayRun: true }, true],
        ['requester', { isRequester: true }, false],
        ['requester', { mayRun: true }, false],
        // A listed role needs no right to run the action.
        [['approver'], { roles: ['approver', 'viewer'] }, true],
        [['approver', 'builder'], { roles: ['builder'] }, true],
        [['approver'], { isRequester: true, mayRun: true, roles: ['deployer'] }, false]
    ])('by %j lets %j work on it: %s', (completedBy, patch, may) => {
        expect(mayWorkOnChecklist(completedBy, person(patch))).toBe(may)
    })
})
