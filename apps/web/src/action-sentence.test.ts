// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
import { describe, expect, it } from 'vitest'
import { type Part, sentenceOf } from './action-sentence.ts'

const environments = [
    { id: 'dev', name: 'Development', color: 'cyan' },
    { id: 'staging', name: 'Staging', color: 'yellow', policies: { approvals: { required: 1 } } },
    { id: 'production', name: 'Production', color: 'orange', protected: true }
]
const releaseTypes = [
    { id: 'release', name: 'Release' },
    { id: 'ota', name: 'OTA' }
]
const document = { environments, releaseTypes }
const executors = new Map([
    ['test.run', { name: 'Test run', settings: [{ key: 'workflow', type: 'text', required: true }] }]
])
const action = (over: Record<string, unknown> = {}) => ({
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'test.run', config: { workflow: 'deploy.yml' } },
    ...over
})
const on = (...ids: string[]) => ({ availability: { releaseTypes: ['release'], environments: ids } })
const said = (parts: readonly Part[]) =>
    parts.map((part) => (typeof part === 'string' ? part : part.text)).join('')
const marked = (parts: readonly Part[]) =>
    parts.flatMap((part) => (typeof part !== 'string' && part.changed ? [part.text] : []))
const sentence = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    sentenceOf(action(over), { ...document, ...extra }, undefined, executors)

describe('an action as a sentence', () => {
    it('says who presses what, where, what they are asked and what runs', () => {
        expect(said(sentence())).toBe(
            'When a Deployer or Project admin presses Deploy on a Release release in Production, ' +
                'Grant asks for a confirm, a passkey and 1 approval, then runs deploy.yml.'
        )
    })

    it('says where each thing is asked, when the places do not ask the same', () => {
        const inputs = [{ key: 'a' }, { key: 'b' }]

        expect(said(sentence({ ...on('production', 'dev', 'staging'), inputs }))).toBe(
            'When a Deployer or Project admin presses Deploy on a Release release in Development, Staging or ' +
                'Production, Grant asks for 1 approval on Staging and for a confirm, a passkey and 1 approval ' +
                'on Production, then runs deploy.yml with 2 inputs.'
        )
    })

    it('says neither where nor what is asked, where there is none', () => {
        const checklist = { executor: { kind: 'other.kind', config: {} }, inputs: [{ key: 'a' }] }

        expect(said(sentence({ ...on(), ...checklist }))).toBe(
            'When a Deployer or Project admin presses Deploy on a Release release, ' +
                'Grant runs other.kind with 1 input.'
        )
        expect(said(sentence({ ...on(), executor: undefined }))).toContain('Grant runs nothing yet.')
    })

    it('names who may press it: roles, people by number, groups, or someone', () => {
        const run = (principals: Record<string, unknown>) =>
            said(sentence({ guards: { run: principals } })).split(' presses ')[0]

        expect(run({ roles: ['approver'] })).toBe('When an Approver')
        expect(run({ roles: ['deployer'], users: ['a@acme.test', 'b@acme.test'] })).toBe(
            'When a Deployer or one of 2 named people'
        )
        expect(run({ users: ['a@acme.test'] })).toBe('When 1 named person')
        // Groups do not count yet: they are not named beside those who do.
        expect(run({ roles: ['deployer'], groups: ['ops'] })).toBe('When a Deployer')
        // Nobody named is as left out, as the server has it.
        expect(run({ roles: [], users: [] })).toBe('When a Deployer or Project admin')
    })

    it('says that nobody can press a button whose list names groups alone', () => {
        expect(said(sentence({ guards: { run: { groups: ['ops'] } } }))).toContain(
            'Nobody can press it yet. When someone presses Deploy on a Release release in Production, Grant'
        )
    })

    it('says a role as it is written where it is none, whatever every object has under it', () => {
        expect(said(sentence({ guards: { run: { roles: ['constructor'] } } }))).toContain(
            'When a constructor presses'
        )
    })

    it('takes the kinds of release by name, each with its article', () => {
        const types = { availability: { releaseTypes: ['ota', 'release'], environments: [] } }

        expect(said(sentence(types))).toContain('on an OTA or Release release,')
        expect(said(sentence({ availability: { releaseTypes: [], environments: [] } }))).toContain(
            'on a release of no kind yet,'
        )
    })

    it('names a place that is chosen and not there', () => {
        const parts = sentence(on('production', 'preview'))

        expect(said(parts)).toContain('in Production or missing: preview, ')
    })

    it('says that a rule may ask for more, after it all', () => {
        const rules = [{ id: 'late', then: { warn: ['deploy'] } }]

        expect(said(sentence({}, { rules }))).toMatch(/runs deploy\.yml\. A rule may ask for more\.$/)
    })

    it('leads each part to the section that holds it', () => {
        const parts = sentence({ ...on('production'), inputs: [{ key: 'a' }] })
        const sections = parts.flatMap((part) => (typeof part === 'string' ? [] : [part.section]))

        expect(sections).toEqual([
            'guards',
            'basics',
            'availability',
            'availability',
            'guards',
            'executor',
            'inputs'
        ])
        expect(parts.filter((part) => typeof part !== 'string' && part.place)).toMatchObject([
            { place: { id: 'production', color: 'orange' } }
        ])
    })

    it('marks the parts that are not live yet, and no others', () => {
        const published = { ...document, actions: [action()] }
        const changed = action({ ...on('production', 'dev'), label: 'Ship' })

        expect(marked(sentenceOf(action(), document, published, executors))).toEqual([])
        expect(marked(sentenceOf(changed, document, published, executors))).toEqual(['Ship', 'Development'])
        expect(marked(sentenceOf(changed, document, undefined, executors))).toEqual([])
    })

    it('marks what is asked, when that is not what is asked now', () => {
        const published = { ...document, actions: [action()] }
        const guards = { approvals: { required: 2 }, run: { roles: ['approver'] } }
        const inputs = [{ key: 'a' }]
        const executor = { kind: 'test.run', config: { workflow: 'ship.yml' } }

        expect(
            marked(sentenceOf(action({ guards, inputs, executor }), document, published, executors))
        ).toEqual(['Approver', 'a confirm, a passkey and 2 approvals', 'ship.yml', '1 input'])
    })

    it('marks every part of an action that is new since the publish', () => {
        const published = { ...document, actions: [] }
        const parts = sentenceOf(action(), document, published, executors)

        expect(marked(parts)).toEqual([
            'Deployer or Project admin',
            'Deploy',
            'Release',
            'Production',
            'a confirm, a passkey and 1 approval',
            'deploy.yml'
        ])
    })
})
