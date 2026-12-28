// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
import { describe, expect, it } from 'vitest'
import { readActionSearch, SECTIONS, sectionLines, sectionOf } from './action-sections.ts'

const document = {
    environments: [
        { id: 'staging', name: 'Staging' },
        { id: 'production', name: 'Production', protected: true }
    ],
    releaseTypes: [{ id: 'release', name: 'Release' }]
}
const executors = new Map([
    ['test.run', { name: 'Test run', settings: [{ key: 'workflow', type: 'text', required: true }] }]
])
const lines = (action: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    sectionLines({ id: 'deploy', ...action }, { ...document, ...extra }, executors)

describe('the sections of an action', () => {
    it('are the ten of the builder, in its order', () => {
        expect(SECTIONS.map((section) => section.title)).toEqual([
            'Basics',
            'Availability',
            'Inputs',
            'Executor',
            'Mapping',
            'Guards',
            'Lock',
            'Rules',
            'Result',
            'Notify'
        ])
    })

    it('says in a line each what an action that says little does', () => {
        expect(lines({})).toEqual({
            basics: 'deploy, a button',
            availability: 'No kind of release, without an environment',
            inputs: 'None: one press',
            executor: 'Nothing yet',
            mapping: 'No values mapped',
            guards: 'Nothing is asked',
            lock: 'One at a time per release and environment',
            rules: 'No rule names it',
            result: 'As the executor reports it, up to 2h',
            notify: 'As the project routes it'
        })
    })

    it('says what each holds', () => {
        const action = {
            style: 'danger',
            availability: {
                releaseTypes: ['release'],
                environments: ['staging', 'production'],
                visibleWhen: "release.status == 'ready'"
            },
            inputs: [{ key: 'a' }, { key: 'b' }],
            executor: { kind: 'test.run', config: { workflow: 'deploy.yml' } },
            mapping: { tag: '{{ release.tag }}' },
            lock: { scope: 'release', group: 'ship' },
            result: { mode: 'callback', timeout: '30m' },
            notify: [
                { events: ['run.finished'], channels: ['ship', 'ops'] },
                { events: ['run.started'], channels: ['ship'] }
            ]
        }
        const rules = [{ id: 'r', then: { recommend: 'deploy' } }]
        const channels = [{ id: 'ship' }, { id: 'ops' }]

        expect(lines(action, { rules, channels })).toEqual({
            basics: 'deploy, a danger button',
            availability: 'Release, on Staging and Production, with a condition',
            inputs: '2 inputs',
            executor: 'Test run, deploy.yml',
            mapping: '1 value mapped',
            guards: 'A typed confirm, a passkey and 1 approval on Production',
            lock: 'ship, one at a time per release',
            rules: '1 rule names it',
            result: 'Reported back by a callback, up to 30m',
            notify: 'Also to 2 channels'
        })
    })

    it('does not say nothing is asked where that is not known, or where more may be', () => {
        const availability = (environments: string[]) => ({ releaseTypes: ['release'], environments })
        const rules = [{ id: 'r', then: { warn: ['deploy'] } }]

        expect(lines({ availability: availability(['preview']) }).guards).toBe(
            'Not known until its environments exist'
        )
        expect(lines({ availability: availability(['staging']) }, { rules }).guards).toBe(
            'Nothing by itself; a rule may ask for more'
        )
    })

    it('says how a run of each kind is followed where the action says nothing of it', () => {
        const result = (kind: string) => lines({ executor: { kind, config: {} } }).result

        expect(result('github.workflow_dispatch')).toBe('From the provider, up to 2h')
        expect(result('http.request')).toBe('Reported back by a callback, up to 2h')
        expect(result('manual.checklist')).toBe('Said by a person, up to 2h')
        expect(result('grant.internal')).toBe('Not followed')
        expect(result('a.kind.to.come')).toBe('As the executor reports it, up to 2h')
    })

    it('says that more may be asked where something is asked already', () => {
        const availability = { releaseTypes: ['release'], environments: ['production'] }
        const rules = [{ id: 'r', then: { requireApproval: ['deploy'] } }]

        expect(lines({ availability }, { rules }).guards).toBe(
            'A confirm, a passkey and 1 approval; a rule may ask for more'
        )
    })

    it.each([
        ['environment', 'One at a time per environment'],
        ['none', 'No lock']
    ])('names no group for a lock of scope %s, which uses none', (scope, said) => {
        expect(lines({ lock: { scope, group: 'ship' } }).lock).toBe(said)
    })

    it('does not say no rule names it where the rules cannot be read', () => {
        expect(lines({}, { rules: 'patch' }).rules).toBe('The rules cannot be read')
    })

    it.each([[{ disable: 'deploy' }], [{ recommend: ['deploy'] }], [{ warn: [1] }], ['deploy'], [null]])(
        'does not say none does where what a rule does is %j',
        (then) => {
            expect(lines({}, { rules: [{ id: 'r', then }] }).rules).toBe('1 rule cannot be read')
        }
    )

    it('writes what is no text as the box does', () => {
        const executor = { kind: 'manual.checklist', config: {} }
        expect(lines({ executor, result: { timeout: { h: 2 } } }).result).toBe(
            'Said by a person, up to {"h":2}'
        )
        expect(lines({ lock: { scope: ['none'] } }).lock).toBe('["none"]')
        expect(lines({ executor, result: { timeout: '' } }).result).toBe('Said by a person, up to ""')
    })

    it('says a result that cannot be shown as what it is, and no default for a null', () => {
        expect(lines({ result: 'done' }).result).toBe('Not written as it can be shown')
        const executor = { kind: 'manual.checklist', config: {} }
        expect(lines({ executor, result: { timeout: null } }).result).toBe('Said by a person, up to null')
    })

    it('says where what it notifies cannot be shown, whole or in part', () => {
        expect(lines({ notify: 'ops' }).notify).toBe('Not written as it can be shown')
        const notify = [{ events: 'all', channels: ['ops'] }]
        expect(lines({ notify }).notify).toBe('Partly not written as it can be shown')
    })

    it('says of a channel the project has not that it is missing', () => {
        const notify = [{ events: ['run.finished'], channels: ['ship', 'gone'] }]

        expect(lines({ notify }, { channels: [{ id: 'ship' }] }).notify).toBe(
            'Also to 1 channel, missing: gone'
        )
        expect(lines({ notify }).notify).toBe('missing: ship, missing: gone')
        // Where the channels cannot be read, none is known to be missing.
        expect(lines({ notify }, { channels: 'all' }).notify).toBe('Also to 2 channels')
        expect(lines({ notify }, { channels: null }).notify).toBe('Also to 2 channels')
    })

    it('says no time for a result that is not followed', () => {
        expect(lines({ result: { mode: 'fire_and_forget', timeout: '30m' } }).result).toBe('Not followed')
    })

    it('names a kind of release by its id where its name is empty', () => {
        const releaseTypes = [{ id: 'release', name: '' }]
        const availability = { releaseTypes: ['release'], environments: [] }

        expect(lines({ availability }, { releaseTypes }).availability).toBe('release, without an environment')
    })

    it('reads words of the draft as words, whatever every object has under them', () => {
        for (const word of ['constructor', '__proto__', 'toString']) {
            const said = lines({ style: word, lock: { scope: word }, result: { mode: word } })

            expect(said.basics).toBe('deploy, a button')
            expect(said.lock.toLowerCase()).toBe(word.toLowerCase())
            expect(said.result).toBe(`${word}, up to 2h`)
            expect(sectionOf({ at: ['actions', { key: 'k' }, word] as never })).toBe('basics')
        }
    })

    it('names a place that is chosen and not there', () => {
        const availability = { releaseTypes: ['release'], environments: ['preview'] }

        expect(lines({ availability }).availability).toBe('Release, on missing: preview')
    })

    it('puts a problem in the section of the field it is about', () => {
        const at = (...rest: unknown[]) => sectionOf({ at: ['actions', { key: 'k' }, ...rest] as never })

        expect(at('label')).toBe('basics')
        expect(at('id')).toBe('basics')
        expect(at()).toBe('basics')
        expect(at('availability', 'environments', '0')).toBe('availability')
        expect(at('executor', 'config', 'workflow')).toBe('executor')
        expect(at('guards', 'run')).toBe('guards')
        expect(at('rerun')).toBe('lock')
        expect(at('mapping', 'tag')).toBe('mapping')
        expect(at('inputs', { key: 'i' }, 'key')).toBe('inputs')
        expect(at('lock')).toBe('lock')
        expect(at('result', 'mode')).toBe('result')
        expect(at('notify', { key: 'n' })).toBe('notify')
    })

    it('reads of the address only a section there is, and the key of the item pressed', () => {
        expect(readActionSearch({ section: 'guards', at: 'k3', other: 'x' })).toEqual({
            section: 'guards',
            at: 'k3'
        })
        expect(readActionSearch({ section: 'nowhere', at: 7 })).toEqual({})
    })
})
