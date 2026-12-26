// SPDX-License-Identifier: Apache-2.0
// What the form that creates a release reads from a published configuration, and what it sends.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PublishedConfig } from '../api.ts'
import { type FormType, fieldsToSend, offsetAt, stillFits, typesTakingManual } from './release-form.ts'

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
})

const published = (releaseTypes: unknown): PublishedConfig => ({
    revisionId: 'r-1',
    number: 1,
    publishedBy: null,
    publishedAt: null,
    document: { schemaVersion: 1, releaseTypes }
})

describe('the release types the form offers', () => {
    it('are those with a manual source, with their pattern and fields', () => {
        const types = typesTakingManual(
            published([
                {
                    id: 'web',
                    name: 'Web app',
                    detection: { sources: [{ kind: 'api' }, { kind: 'manual' }] },
                    matching: { tagPattern: { syntax: 'regex', value: 'v\\d+' } },
                    fields: [
                        { key: 'lane', label: 'Lane', type: 'enum', options: ['stable'], required: true },
                        // An empty default is no default.
                        { key: 'notes', label: 'Notes', type: 'text', default: '' },
                        { key: 'train', label: 'Train', type: 'text', default: '{{ release.tag }}' }
                    ]
                },
                { id: 'ci', name: 'Built by CI', detection: { sources: [{ kind: 'ci_run' }] } },
                // A manual source that names what a release made by hand does not have takes nothing.
                {
                    id: 'one',
                    name: 'One repository',
                    detection: { sources: [{ kind: 'manual', source: 'a' }] }
                },
                {
                    id: 'flow',
                    name: 'One workflow',
                    detection: { sources: [{ kind: 'manual', workflow: 'build.yml' }] }
                },
                { id: 'none', name: 'No source', detection: { sources: [] } }
            ])
        )

        expect(types).toEqual([
            {
                id: 'web',
                name: 'Web app',
                pattern: 'v\\d+',
                syntax: 'regex',
                fields: [
                    {
                        key: 'lane',
                        label: 'Lane',
                        type: 'enum',
                        required: true,
                        options: ['stable'],
                        hasDefault: false
                    },
                    {
                        key: 'notes',
                        label: 'Notes',
                        type: 'text',
                        required: false,
                        options: [],
                        hasDefault: false
                    },
                    {
                        key: 'train',
                        label: 'Train',
                        type: 'text',
                        required: false,
                        options: [],
                        hasDefault: true
                    }
                ]
            }
        ])
    })

    it('reads a document that says less than it should without failing', () => {
        expect(typesTakingManual(published(undefined))).toEqual([])
        expect(
            typesTakingManual(published([null, { id: 'web', detection: { sources: [{ kind: 'manual' }] } }]))
        ).toEqual([{ id: 'web', name: 'web', pattern: null, syntax: 'glob', fields: [] }])
    })
})

const field = (key: string, type: string) => ({
    key,
    label: key.toUpperCase(),
    type,
    required: false,
    options: [],
    hasDefault: false
})
const type: FormType = {
    id: 'web',
    name: 'Web app',
    pattern: null,
    syntax: 'glob',
    fields: [
        field('notes', 'text'),
        field('image', 'image_ref'),
        field('replicas', 'number'),
        field('extra', 'json'),
        field('due', 'datetime')
    ]
}

describe('what the form sends of its fields', () => {
    it('sends what was typed, a text as it is and the rest without the spaces around it', () => {
        vi.stubEnv('TZ', 'Asia/Bangkok')

        expect(
            fieldsToSend(
                type,
                new Map([
                    ['notes', '  two words '],
                    ['image', ' acme/web:v1 '],
                    ['replicas', ' 3 '],
                    ['extra', ' [1, null] '],
                    ['due', '2026-12-26T10:30'],
                    ['not-a-field', 'x']
                ])
            )
        ).toEqual({
            fields: {
                notes: '  two words ',
                image: 'acme/web:v1',
                replicas: '3',
                extra: [1, null],
                due: '2026-12-26T10:30:00+07:00'
            },
            mistakes: {}
        })
    })

    it('leaves out what is empty, and keeps the seconds a time has', () => {
        vi.stubEnv('TZ', 'UTC')

        expect(
            fieldsToSend(
                type,
                new Map([
                    ['notes', ''],
                    ['image', '   '],
                    ['due', '2026-12-26T10:30:15']
                ])
            )
        ).toEqual({ fields: { due: '2026-12-26T10:30:15+00:00' }, mistakes: {} })
    })

    it('says to leave a JSON field empty rather than send a null, which would not be sent', () => {
        const type: FormType = {
            id: 'web',
            name: 'Web',
            pattern: null,
            syntax: 'glob',
            fields: [
                {
                    key: 'extra',
                    label: 'Extra',
                    type: 'json',
                    required: false,
                    options: [],
                    hasDefault: false
                }
            ]
        }

        expect(fieldsToSend(type, new Map([['extra', ' null ']]))).toEqual({
            fields: {},
            mistakes: { extra: 'Extra cannot be null. Leave it empty instead.' }
        })
    })

    it('refuses a local time the clocks skip, rather than send another', () => {
        vi.stubEnv('TZ', 'Europe/London')
        const type: FormType = {
            id: 'web',
            name: 'Web',
            pattern: null,
            syntax: 'glob',
            fields: [
                {
                    key: 'due',
                    label: 'Due',
                    type: 'datetime',
                    required: false,
                    options: [],
                    hasDefault: false
                }
            ]
        }

        expect(fieldsToSend(type, new Map([['due', '2026-03-29T01:30']]))).toEqual({
            fields: {},
            mistakes: { due: 'Due is a time the clocks skip in your time zone. Choose another one.' }
        })
        expect(fieldsToSend(type, new Map([['due', '2026-03-29T02:30']])).fields).toEqual({
            due: '2026-03-29T02:30:00+01:00'
        })
    })

    it('says which field is not JSON', () => {
        expect(fieldsToSend(type, new Map([['extra', '{canary}']]))).toEqual({
            fields: {},
            mistakes: { extra: 'EXTRA is not JSON. Check its quotes, commas and brackets.' }
        })
    })
})

describe('what is kept of a form when the types were published anew', () => {
    const with_ = (fields: FormType['fields']): FormType[] => [{ ...type, fields }]
    const lane = (options: string[]) => ({ ...field('lane', 'enum'), options })

    it('keeps what still has its field, of the same kind, and a choice that is still offered', () => {
        const before = with_([field('notes', 'text'), field('due', 'datetime'), field('gone', 'text')])
        const after = with_([field('notes', 'text'), field('due', 'text'), field('new', 'text')])
        const typed = new Map([
            ['web notes', 'a'],
            ['web due', '2026-12-26T10:30'],
            ['web gone', 'b'],
            ['app notes', 'of a type that is not there']
        ])

        expect([...stillFits(typed, before, after)]).toEqual([['web notes', 'a']])
        expect([
            ...stillFits(
                new Map([['web lane', 'beta']]),
                with_([lane(['beta'])]),
                with_([lane(['beta', 'x'])])
            )
        ]).toEqual([['web lane', 'beta']])
        expect([
            ...stillFits(new Map([['web lane', 'beta']]), with_([lane(['beta'])]), with_([lane(['x'])]))
        ]).toEqual([])
    })
})

describe('the offset a local time is sent with', () => {
    it.each([
        ['Europe/London', '2026-07-01T10:00', '+01:00'],
        ['Europe/London', '2026-01-01T10:00', '+00:00'],
        ['America/St_Johns', '2026-01-01T10:00', '-03:30']
    ])('is that of %s at %s', (zone, local, offset) => {
        vi.stubEnv('TZ', zone)

        expect(offsetAt(local)).toBe(offset)
    })

    it('is that of the day chosen, not of today', () => {
        vi.stubEnv('TZ', 'Europe/London')
        // Today is in winter, the day chosen in summer.
        vi.useFakeTimers({ now: new Date('2026-01-15T12:00:00Z'), toFake: ['Date'] })

        expect(fieldsToSend(type, new Map([['due', '2026-07-01T10:00']])).fields).toEqual({
            due: '2026-07-01T10:00:00+01:00'
        })
        expect(offsetAt('')).toBe('+00:00')
    })
})
