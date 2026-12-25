// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { readChecklist } from './checklist.ts'

const item = { id: 'login', text: 'Log in with a test account' }

describe('readChecklist', () => {
    it('gives a checklist that says nothing its defaults: the runners, and every item required', () => {
        expect(readChecklist({})).toEqual({
            ok: true,
            checklist: { instructions: '', items: [], completedBy: 'runners', requireAllRequired: true }
        })
        expect(readChecklist({ items: [item] })).toMatchObject({
            checklist: { items: [{ ...item, required: true }] }
        })
    })

    it('reads what is written', () => {
        const config = {
            instructions: 'Before **release**: [notes](https://acme.example/notes)',
            items: [item, { id: 'note', text: 'Write it down', required: false }],
            completedBy: ['approver', 'deployer', 'approver'],
            requireAllRequired: false
        }

        expect(readChecklist(config)).toEqual({
            ok: true,
            checklist: {
                ...config,
                items: [{ ...item, required: true }, config.items[1]],
                completedBy: ['approver', 'deployer']
            }
        })
        expect(readChecklist({ completedBy: 'requester' })).toMatchObject({
            checklist: { completedBy: 'requester' }
        })
    })

    it('takes as many items and as long instructions as are allowed', () => {
        const items = Array.from({ length: 30 }, (_, index) => ({
            id: `${index}`.padEnd(100, 'x'),
            text: 'x'
        }))

        expect(readChecklist({ items, instructions: 'x'.repeat(5000) })).toMatchObject({ ok: true })
        expect(readChecklist({ items: [{ ...item, text: 'x'.repeat(5000) }] })).toMatchObject({ ok: true })
    })

    it.each<[unknown, string]>([
        [null, '`config` must be an object'],
        [[], '`config` must be an object'],
        [{ completedby: 'requester' }, '`config.completedby` is not a setting'],
        [{ instructions: 5 }, '`config.instructions` must be a text'],
        [{ instructions: 'x'.repeat(5001) }, '`config.instructions` must be a text of at most 5000'],
        [{ items: {} }, '`config.items` must be a list'],
        [{ items: Array.from({ length: 31 }, (_, index) => ({ id: `${index}`, text: 'x' })) }, 'at most 30'],
        [{ items: ['login'] }, '`config.items[0]` must be an object'],
        [{ items: [{ ...item, optional: true }] }, '`config.items[0].optional` is not a setting'],
        [{ items: [{ text: 'x' }] }, '`config.items[0].id` must be'],
        [{ items: [{ id: '', text: 'x' }] }, '`config.items[0].id` must be'],
        [{ items: [{ id: 7, text: 'x' }] }, '`config.items[0].id` must be'],
        [{ items: [{ id: 'x'.repeat(101), text: 'x' }] }, '`config.items[0].id` must be'],
        [{ items: [{ id: '__proto__', text: 'x' }] }, '`config.items[0].id` cannot be `__proto__`'],
        [{ items: [{ id: 'a\u0000', text: 'x' }] }, '`config.items[0].id` holds a NUL or half of'],
        [{ items: [{ id: '\uD800', text: 'x' }] }, '`config.items[0].id` holds a NUL or half of'],
        [{ items: [item, item] }, '`config.items[1].id` is used by an earlier item'],
        [{ items: [{ id: 'a' }] }, '`config.items[0].text` must say what to do'],
        [{ items: [{ id: 'a', text: '  ' }] }, '`config.items[0].text` must say what to do'],
        [
            { items: [{ id: 'a', text: 'x'.repeat(5001) }] },
            '`config.items[0].text` must be a text of at most 5000'
        ],
        [{ items: [{ id: 'a', text: 'x\u0000' }] }, '`config.items[0].text` holds a NUL or half of'],
        [{ instructions: 'x\uDC00' }, '`config.instructions` holds a NUL or half of'],
        [{ items: [{ ...item, required: 'yes' }] }, '`config.items[0].required` must be true or false'],
        [{ completedBy: 'anyone' }, '`config.completedBy` must be'],
        [{ completedBy: [] }, '`config.completedBy` must be'],
        [{ completedBy: ['owner'] }, '`config.completedBy` must be'],
        [{ requireAllRequired: 0 }, '`config.requireAllRequired` must be true or false']
    ])('refuses %j, naming the setting', (config, problem) => {
        expect(readChecklist(config)).toEqual({ ok: false, problem: expect.stringContaining(problem) })
    })

    // What is kept of a run must be storable, whatever the key that was refused.
    it.each([
        ['cut in the middle of a character', `${'k'.repeat(39)}😀tail`, `${'k'.repeat(39)}😀`],
        ['holding what cannot be stored', 'a\u0000b\uD800', 'a\uFFFDb\uFFFD']
    ])('names a long or odd key %s well', (_case, key, named) => {
        expect(readChecklist({ [key]: 1 })).toEqual({
            ok: false,
            problem: `\`config.${named}\` is not a setting`
        })
    })

    it('quotes no value of what it refuses', () => {
        const value = 'sentinel-value-91ac'
        const refused = [
            readChecklist({ completedBy: value }),
            readChecklist({
                items: [
                    { id: value, text: 'x' },
                    { id: value, text: 'x' }
                ]
            }),
            readChecklist({ items: [{ ...item, required: value }] })
        ]

        expect(refused.every((read) => !read.ok)).toBe(true)
        expect(JSON.stringify(refused)).not.toContain(value)
    })
})
