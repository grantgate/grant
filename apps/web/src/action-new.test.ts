// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { asked, choicesOf, idFor, newAction, readSetting, type Setting } from './action-new.ts'

const setting = (key: string, over: Partial<Setting> = {}): Setting => ({
    key,
    label: key,
    help: '',
    type: 'text',
    ...over
})

describe('what an action may run', () => {
    const kinds = [
        { kind: 'ci', executors: [{ kind: 'ci.run', name: 'CI workflow' }] },
        { kind: 'chat', executors: [] }
    ]
    const connections = [
        { id: 'c-1', kind: 'ci', name: 'Acme CI' },
        { id: 'c-2', kind: 'chat', name: 'Acme chat' },
        { id: 'c-3', kind: 'ci', name: 'Other CI' }
    ]

    it('is each executor of each connection, then those that need none', () => {
        const found = choicesOf(connections, kinds, [{ kind: 'manual.list', name: 'Checklist' }])

        expect(found.map(({ label, connection, kind }) => [label, connection, kind])).toEqual([
            ['CI workflow · Acme CI', 'c-1', 'ci.run'],
            ['CI workflow · Other CI', 'c-3', 'ci.run'],
            ['Checklist', undefined, 'manual.list']
        ])
        expect(new Set(found.map((each) => each.key)).size).toBe(3)
    })
})

describe('the settings the form asks for', () => {
    const settings = [
        setting('repo', { required: true, fromSource: { kind: 'ci', field: 'repo' } }),
        setting('workflow', { required: true }),
        setting('note'),
        setting('mode', { type: 'choice', default: 'fast' }),
        setting('token', { required: true, when: { key: 'mode', is: ['safe'] } })
    ]
    const keys = (values: Record<string, unknown> = {}, sources: unknown[] = []) =>
        asked(settings, values, { sources }).map((each) => each.key)

    it('are the ones a run cannot do without', () => {
        expect(keys()).toEqual(['repo', 'workflow'])
    })

    it('leaves out what a source of the project gives, and only then', () => {
        expect(keys({}, [{ kind: 'ci', repo: 'acme/web' }])).toEqual(['workflow'])
        expect(keys({}, [{ kind: 'ci' }, { kind: 'other', repo: 'acme/web' }])).toEqual(['repo', 'workflow'])
    })

    it('adds what another answer brings', () => {
        expect(keys({ mode: 'safe' })).toEqual(['repo', 'workflow', 'token'])
    })
})

describe('what is typed into a setting', () => {
    it('is kept as the kind of value the setting takes', () => {
        expect(readSetting(setting('a'), ' deploy.yml ')).toEqual({ value: 'deploy.yml' })
        expect(readSetting(setting('a', { type: 'number' }), '30')).toEqual({ value: 30 })
        expect(readSetting(setting('a', { type: 'boolean' }), true)).toEqual({ value: true })
        expect(readSetting(setting('a', { type: 'list' }), '[{"id":"x"}]')).toEqual({ value: [{ id: 'x' }] })
        expect(readSetting(setting('a', { type: 'map' }), '{"X":"y"}')).toEqual({ value: { X: 'y' } })
    })

    it('says what to write where it cannot be taken', () => {
        const error = (type: Setting['type'], typed: string) =>
            readSetting(setting('a', { type }), typed).error

        expect(error('text', '   ')).toBe('Fill this in: a run cannot do without it.')
        expect(error('number', '2.5')).toBe('Write a whole number.')
        expect(error('number', 'two')).toBe('Write a whole number.')
        expect(error('list', '{}')).toBe('Write a JSON list, such as [ … ].')
        expect(error('group', '[]')).toBe('Write a JSON object, such as { … }.')
        expect(error('map', '{')).toBe('Write a JSON object, such as { … }.')
    })
})

describe('the id of a new action', () => {
    const taken = [{ id: 'deploy' }, { id: 'deploy-2' }]

    it('comes from what the button says, and is its own', () => {
        expect(idFor('Publish the update!', taken)).toBe('publish-the-update')
        expect(idFor('Deploy', taken)).toBe('deploy-3')
        expect(idFor('All', taken)).toBe('all-2')
    })

    it('starts with a letter and keeps within its length', () => {
        expect(idFor('2 step release', taken)).toBe('action-2-step-release')
        expect(idFor('ปล่อยของ', taken)).toBe('action')
        expect(idFor('x'.repeat(60), taken)).toHaveLength(40)
    })
})

describe('a new action', () => {
    it('says only what the form asked, so that the safe defaults stay', () => {
        const made = newAction(
            {
                label: '  Deploy ',
                releaseTypes: ['release'],
                environments: ['production'],
                choice: { key: 'k', label: 'CI', connection: 'c-1', kind: 'ci.run', settings: [] },
                config: { workflow: 'deploy.yml' }
            },
            []
        )

        expect(made).toEqual({
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['release'], environments: ['production'] },
            executor: { connection: 'c-1', kind: 'ci.run', config: { workflow: 'deploy.yml' } }
        })
    })

    it('locks by the release where it runs in no environment', () => {
        const choice = { key: 'k', label: 'Checklist', kind: 'manual.list', settings: [] }
        const made = newAction(
            { label: 'Check', releaseTypes: ['release'], environments: [], choice, config: {} },
            []
        )

        expect(made.lock).toEqual({ scope: 'release' })
        expect(made.executor).toEqual({ kind: 'manual.list', config: {} })
    })

    it('is last where others say their places, also once some between are gone', () => {
        const choice = { key: 'k', label: 'Checklist', kind: 'manual.list', settings: [] }
        const answers = { label: 'Check', releaseTypes: ['release'], environments: [], choice, config: {} }

        expect(newAction(answers, [{ id: 'a', order: 0 }, { id: 'b', order: 5 }, { id: 'c' }]).order).toBe(6)
        expect(newAction(answers, [{ id: 'a', order: 999 }]).order).toBe(999)
        // Where none says one, the place in the list is it.
        expect(newAction(answers, [{ id: 'a' }, { id: 'b' }])).not.toHaveProperty('order')
    })
})
