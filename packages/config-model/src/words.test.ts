// SPDX-License-Identifier: Apache-2.0
// Every finding of a document's structure is named, so that a page can say it in another language.

import type { Words } from '@grantgate/words'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { minimal } from './examples.fixtures.ts'
import { createMigrator } from './migrate.ts'
import { parseConfig } from './parse.ts'
import { LIMITS } from './schema.ts'

type Doc = Record<string, any>
type Edit = (doc: Doc) => void

const edited = (edit: Edit) => {
    const doc = JSON.parse(JSON.stringify(minimal)) as Doc
    edit(doc)

    return doc
}
const project =
    (change: Doc): Edit =>
    (doc) => {
        Object.assign(doc.project, change)
    }
const environment =
    (change: Doc): Edit =>
    (doc) => {
        Object.assign(doc.environments[0], change)
    }
const policies = (change: Doc) => environment({ policies: change })
const action =
    (change: Doc): Edit =>
    (doc) => {
        Object.assign(doc.actions[0], change)
    }
const type =
    (change: Doc): Edit =>
    (doc) => {
        Object.assign(doc.releaseTypes[0], change)
    }
const source = (change: Doc): Edit => {
    const connection = '00000000-0000-4000-8000-000000000000'

    return (doc) => {
        doc.sources = [{ id: 'main', connection, kind: 'github', repo: 'acme/app', ...change }]
    }
}
const times = <T>(count: number, make: (index: number) => T) =>
    Array.from({ length: count }, (_, i) => make(i))

/** A change to the smallest document for every saying it can cause. */
const CAUSES: Array<[string, Edit]> = [
    ['CFG-101', (doc) => (doc.colour = 'red')],
    ['CFG-102.required', (doc) => delete doc.project.name],
    ['CFG-102.empty', project({ name: '' })],
    ['CFG-102.least', source({ repo: 'a' })],
    ['CFG-103.type', project({ name: 1 })],
    ['CFG-103.start_time', policies({ businessHours: { days: { mon: [['24:00', '24:00']] } } })],
    ['CFG-103.end_time', policies({ businessHours: { days: { mon: [['09:00', '25:00']] } } })],
    ['CFG-103.format', environment({ health: { kind: 'http', url: 'http://acme.test' } })],
    [
        'CFG-103.most',
        environment({ health: { kind: 'http', url: 'https://acme.test', expectStatus: [900] } })
    ],
    ['CFG-103.least', environment({ health: { kind: 'http', url: 'https://acme.test', expectStatus: [1] } })],
    ['CFG-103.number', action({ executor: { kind: 'manual.checklist', config: { a: Number.NaN } } })],
    ['CFG-103.schema_version', (doc) => (doc.schemaVersion = 0)],
    ['CFG-103.record_key', action({ mapping: { ['k'.repeat(201)]: 1 } })],
    ['CFG-104.id', project({ slug: 'No Good' })],
    ['CFG-104.key', action({ inputs: [{ key: 'No Good', label: 'A', type: 'string' }] })],
    ['CFG-104.name', (doc) => (doc.variables = [{ key: 'no good', value: 'x' }])],
    ['CFG-105', (doc) => doc.environments.push(doc.environments[0])],
    ['CFG-106.one_of', action({ executor: { kind: 'fax.send' } })],
    ['CFG-106.one_of', environment({ health: { kind: 'ping' } })],
    ['CFG-106.invalid', action({ inputs: [{ key: 'a', label: 'A', type: 'string', default: {} }] })],
    ['CFG-107.schema', (doc) => (doc.schemaVersion = 9)],
    ['CFG-108.format', policies({ approvals: { expiresAfter: 'soon' } })],
    ['CFG-113.items', (doc) => (doc.sources = times(11, (i) => ({ ...doc.sources[0], id: `s${i}` })))],
    ['CFG-113.characters', project({ name: 'n'.repeat(61) })],
    ['CFG-114.reserved_key', action({ mapping: { constructor: 'x' } })],
    ['CFG-400.items', (doc) => (doc.actions = times(LIMITS.actions + 1, () => doc.actions[0]))],
    [
        'CFG-401.items',
        action({ inputs: times(LIMITS.inputs + 1, (i) => ({ key: `a${i}`, label: 'A', type: 'string' })) })
    ],
    ['CFG-403.items', (doc) => (doc.rules = times(LIMITS.rules + 1, () => ({})))],
    [
        'CFG-404.items',
        (doc) => (doc.environments = times(LIMITS.environments + 1, (i) => ({ id: `e${i}`, name: 'E' })))
    ],
    ['CFG-405.items', (doc) => (doc.releaseTypes = times(LIMITS.releaseTypes + 1, () => ({})))],
    ['CFG-406.items', type({ fields: times(LIMITS.fields + 1, () => ({})) })],
    ['CFG-408.items', (doc) => (doc.channels = times(LIMITS.channels + 1, () => ({})))],
    ['CFG-407.size', project({ description: 'd'.repeat(LIMITS.documentBytes) })],
    [
        'CFG-407.depth',
        (doc) => {
            let deep: unknown = 'x'
            for (let i = 0; i < LIMITS.depth; i++) deep = { deep }
            doc.project.description = deep
        }
    ]
]

const idsOf = (words: unknown) => {
    const { id, message } = words as Words & { message?: Words[] }

    return id ? [id] : (message ?? []).map((part) => part.id)
}

describe('the words of a structure finding', () => {
    it.each(CAUSES)('names %s', (id, edit) => {
        const { issues } = parseConfig(edited(edit))

        const named = issues.filter((issue) => idsOf(issue.words ?? {}).includes(id))

        expect(named).not.toEqual([])
        expect(named.flatMap(untold)).toEqual([])
    })

    it.each([
        ['CFG-100.json', '{'],
        ['CFG-100.object', '[]'],
        ['CFG-407.size', ' '.repeat(LIMITS.documentBytes * 4 + 1)]
    ])('names %s for a text that is no document', (id, text) => {
        const [issue] = parseConfig(text).issues

        expect(issue?.words).toMatchObject({ id })
        expect(untold(issue ?? {})).toEqual([])
    })

    it('names both the header it hides and what is wrong with it', () => {
        const headers = { 'sk-acme-0123456789': Number.NaN }
        const [issue] = parseConfig(
            edited(action({ executor: { kind: 'http.request', config: { headers } } }))
        ).issues

        expect(issue?.words).toEqual({
            message: [{ id: 'config.header_at', params: { at: 1, length: 18 } }, { id: 'CFG-103.number' }]
        })
        expect(untold(issue ?? {})).toEqual([])
    })

    it('names what a migration refuses', () => {
        const { issue } = createMigrator({}, 1)({ schemaVersion: 2 })

        expect(issue?.words).toEqual({ id: 'CFG-107.schema', params: { version: 2, supported: 1 } })
    })
})
