// SPDX-License-Identifier: Apache-2.0

import { untold } from '@grantgate/connector-sdk/testing'
import { describe, expect, it } from 'vitest'
import { readChecklist, validateChecklist } from './checklist.ts'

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

    it.each<[unknown, string, string]>([
        [null, '`config` must be an object', 'config'],
        [[], '`config` must be an object', 'config'],
        [{ completedby: 'requester' }, '`config.completedby` is not a setting', 'config'],
        [{ instructions: 5 }, '`config.instructions` must be a text', 'config.instructions'],
        [
            { instructions: 'x'.repeat(5001) },
            '`config.instructions` must be a text of at most 5000',
            'config.instructions'
        ],
        [{ items: {} }, '`config.items` must be a list', 'config.items'],
        [
            { items: Array.from({ length: 31 }, (_, index) => ({ id: `${index}`, text: 'x' })) },
            'at most 30',
            'config.items'
        ],
        [{ items: ['login'] }, '`config.items[0]` must be an object', 'config.items.0'],
        [
            { items: [{ ...item, optional: true }] },
            '`config.items[0].optional` is not a setting',
            'config.items.0'
        ],
        [{ items: [{ text: 'x' }] }, '`config.items[0].id` must be', 'config.items.0.id'],
        [{ items: [{ id: '', text: 'x' }] }, '`config.items[0].id` must be', 'config.items.0.id'],
        [{ items: [{ id: 7, text: 'x' }] }, '`config.items[0].id` must be', 'config.items.0.id'],
        [
            { items: [{ id: 'x'.repeat(101), text: 'x' }] },
            '`config.items[0].id` must be',
            'config.items.0.id'
        ],
        [
            { items: [{ id: '__proto__', text: 'x' }] },
            '`config.items[0].id` cannot be `__proto__`',
            'config.items.0.id'
        ],
        [
            { items: [{ id: 'a\u0000', text: 'x' }] },
            '`config.items[0].id` holds a NUL or half of',
            'config.items.0.id'
        ],
        [
            { items: [{ id: '\uD800', text: 'x' }] },
            '`config.items[0].id` holds a NUL or half of',
            'config.items.0.id'
        ],
        [{ items: [item, item] }, '`config.items[1].id` is used by an earlier item', 'config.items.1.id'],
        [{ items: [{ id: 'a' }] }, '`config.items[0].text` must say what to do', 'config.items.0.text'],
        [
            { items: [{ id: 'a', text: '  ' }] },
            '`config.items[0].text` must say what to do',
            'config.items.0.text'
        ],
        [
            { items: [{ id: 'a', text: 'x'.repeat(5001) }] },
            '`config.items[0].text` must be a text of at most 5000',
            'config.items.0.text'
        ],
        [
            { items: [{ id: 'a', text: 'x\u0000' }] },
            '`config.items[0].text` holds a NUL or half of',
            'config.items.0.text'
        ],
        [{ instructions: 'x\uDC00' }, '`config.instructions` holds a NUL or half of', 'config.instructions'],
        [
            { items: [{ ...item, required: 'yes' }] },
            '`config.items[0].required` must be true or false',
            'config.items.0.required'
        ],
        [{ completedBy: 'anyone' }, '`config.completedBy` must be', 'config.completedBy'],
        [{ completedBy: [] }, '`config.completedBy` must be', 'config.completedBy'],
        [{ completedBy: ['owner'] }, '`config.completedBy` must be', 'config.completedBy'],
        [
            { requireAllRequired: 0 },
            '`config.requireAllRequired` must be true or false',
            'config.requireAllRequired'
        ]
    ])('refuses %j, naming the setting', (config, problem, path) => {
        const read = readChecklist(config)

        expect(read).toEqual({
            ok: false,
            problem: expect.stringContaining(problem),
            path,
            words: {
                id: expect.stringMatching(/^executor\.manual\.unusable_checklist\./),
                params: expect.anything()
            }
        })
        // And a configuration is told the same, by the same name, with nothing its English does not say.
        const [issue] = validateChecklist({ config, mappingKeys: [] })
        expect(issue?.words).toEqual((read as { words: unknown }).words)
        expect(untold(issue as NonNullable<typeof issue>)).toEqual([])
    })

    // What is kept of a run must be storable, whatever the key that was refused.
    it.each([
        ['cut in the middle of a character', `${'k'.repeat(39)}😀tail`, `${'k'.repeat(39)}😀`],
        ['holding what cannot be stored', 'a\u0000b\uD800', 'a\uFFFDb\uFFFD']
    ])('names a long or odd key %s well', (_case, key, named) => {
        expect(readChecklist({ [key]: 1 })).toEqual({
            ok: false,
            problem: `\`config.${named}\` is not a setting`,
            // The object that holds it: a written key may have dots, which a path cannot carry.
            path: 'config',
            words: { id: 'executor.manual.unusable_checklist.unknown', params: { at: 'config', key: named } }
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

describe('validateChecklist', () => {
    const check = (config: unknown) => validateChecklist({ config, mappingKeys: [] })

    it('finds nothing wrong with a checklist a run can be worked through', () => {
        expect([check({}), check({ items: [item], completedBy: 'requester' })]).toEqual([[], []])
    })

    it('says of one a run would refuse what the run would say, and at which setting', () => {
        expect(check({ items: [item, item] })).toEqual([
            {
                code: 'executor.manual.unusable_checklist',
                severity: 'error',
                message: '`config.items[1].id` is used by an earlier item: give each its own.',
                words: {
                    id: 'executor.manual.unusable_checklist.duplicate',
                    params: { at: 'config.items[1].id' }
                },
                path: 'config.items.1.id'
            }
        ])
    })
})
