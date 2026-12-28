// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
import { describe, expect, it } from 'vitest'
import { sentenceHasChanged, sentenceKeyOf, sentenceOf } from './action-sentence.ts'

const environments = [
    { id: 'dev', name: 'Development', color: 'cyan' },
    { id: 'staging', name: 'Staging', color: 'yellow', policies: { approvals: { required: 1 } } },
    { id: 'production', name: 'Production', color: 'orange', protected: true }
]
const document = { environments, releaseTypes: [{ id: 'release', name: 'Release' }] }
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
const sentence = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    sentenceOf(action(over), { ...document, ...extra }, undefined, executors)

describe('an action as a sentence', () => {
    it('has a shape for who presses it, one for nobody, and one for nobody named', () => {
        expect(sentenceKeyOf({ nobody: false, roles: true })).toBe('main')
        expect(sentenceKeyOf({ nobody: false, roles: false })).toBe('mainNoRole')
        expect(sentenceKeyOf({ nobody: true, roles: false })).toBe('stuck')
    })

    it('says who presses it: roles, people by number, groups, or someone', () => {
        expect(sentence().who).toEqual({ roles: ['Deployer', 'Project admin'], named: 0, changed: false })
        expect(sentence({ guards: { run: { roles: ['approver'] } } }).who.roles).toEqual(['Approver'])
        expect(
            sentence({ guards: { run: { roles: ['deployer'], users: ['a@acme.test', 'b@acme.test'] } } }).who
        ).toEqual({ roles: ['Deployer'], named: 2, changed: false })
        expect(sentence({ guards: { run: { users: ['a@acme.test'] } } }).who).toEqual({
            roles: [],
            named: 1,
            changed: false
        })
        // Groups do not count yet: they are not named beside those who do.
        expect(sentence({ guards: { run: { roles: ['deployer'], groups: ['ops'] } } }).who.roles).toEqual([
            'Deployer'
        ])
    })

    it('says that nobody can press a button whose list names groups alone', () => {
        const stuck = sentence({ guards: { run: { groups: ['ops'] } } })

        expect(stuck.key).toBe('stuck')
        expect(stuck.who).toEqual({ roles: [], named: 0, changed: false })
    })

    it('takes the kinds of release by name, and names a place that is chosen and not there', () => {
        const facts = sentence({
            ...on('production', 'preview'),
            availability: { releaseTypes: [], environments: [] }
        })

        expect(facts.release).toEqual({ kinds: [], changed: false })
        expect(sentence(on('production', 'preview')).missing).toEqual([{ id: 'preview', changed: false }])
    })

    it('says what is asked, each with the places it is asked in, and what may ask for more', () => {
        expect(sentence(on('production', 'dev', 'staging')).asks).toEqual([
            { confirm: null, passkey: false, approvals: 1, on: ['Staging'], changed: false },
            { confirm: 'dialog', passkey: true, approvals: 1, on: ['Production'], changed: false }
        ])
        expect(sentence({}, { rules: [{ id: 'late', then: { warn: ['deploy'] } }] }).also).toEqual(['rule'])
    })

    it('gives no name where an action has none, for the page to say one', () => {
        expect(sentence({ label: '', id: '' }).label).toBe('')
    })

    it('says what runs and how many inputs', () => {
        const facts = sentence({ inputs: [{ key: 'a' }, { key: 'b' }] })

        expect(facts.runs).toEqual({ name: 'Test run', value: 'deploy.yml', changed: false })
        expect(facts.inputs).toBe(2)
    })

    it('marks the parts that are not live yet, and no others', () => {
        const published = { ...document, actions: [action()] }
        const changed = action({ ...on('production', 'dev'), label: 'Ship' })
        const facts = sentenceOf(changed, document, published, executors)

        expect(sentenceOf(action(), document, published, executors).labelChanged).toBe(false)
        expect(facts.labelChanged).toBe(true)
        expect(sentenceOf(changed, document, undefined, executors).labelChanged).toBe(false)
        expect(facts.places.map((place) => place.changed)).toEqual([true, false])
    })

    it('marks what is asked and what runs when that is not what is now', () => {
        const published = { ...document, actions: [action()] }
        const guards = { approvals: { required: 2 }, run: { roles: ['approver'] } }
        const facts = sentenceOf(
            action({
                guards,
                inputs: [{ key: 'a' }],
                executor: { kind: 'test.run', config: { workflow: 'ship.yml' } }
            }),
            document,
            published,
            executors
        )

        expect(facts.who.changed).toBe(true)
        expect(facts.asks.map((ask) => ask.changed)).toEqual([true])
        expect(facts.runs.changed).toBe(true)
        expect(facts.inputsChanged).toBe(true)
    })

    it('marks only the changes the sentence draws', () => {
        const published = { ...document, actions: [action({ inputs: [{ key: 'a' }] })] }
        const noInputs = sentenceOf(action({ inputs: [] }), document, published, executors)
        expect(noInputs.inputsChanged).toBe(true)
        expect(sentenceHasChanged(noInputs)).toBe(false)

        const noKinds = sentenceOf(
            action({ availability: { releaseTypes: [], environments: [] } }),
            document,
            published,
            executors
        )
        expect(noKinds.release.changed).toBe(true)
        expect(sentenceHasChanged(noKinds)).toBe(false)

        const stuck = sentenceOf(
            action({ guards: { run: { groups: ['ops'] } } }),
            document,
            published,
            executors
        )
        expect(stuck.key).toBe('stuck')
        expect(stuck.who.changed).toBe(true)
        // It is drawn, as the “someone” nobody is yet.
        expect(sentenceHasChanged(stuck)).toBe(true)

        expect(
            sentenceHasChanged(sentenceOf(action({ label: 'Ship' }), document, published, executors))
        ).toBe(true)
    })

    it('marks every part of an action that is new since the publish', () => {
        const facts = sentenceOf(action(), document, { ...document, actions: [] }, executors)

        expect(facts.who.changed).toBe(true)
        expect(facts.labelChanged).toBe(true)
        expect(facts.release.changed).toBe(true)
        expect(facts.places.map((place) => place.changed)).toEqual([true])
        expect(facts.asks.map((ask) => ask.changed)).toEqual([true])
        expect(facts.runs.changed).toBe(true)
    })
})
