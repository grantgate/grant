// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
import { describe, expect, it } from 'vitest'
import { lineKeyOf, readActionSearch, SECTIONS, sectionLines, sectionOf } from './action-sections.ts'

const document = {
    environments: [
        { id: 'dev', name: 'Development' },
        { id: 'staging', name: 'Staging', policies: { approvals: { required: 1 } } },
        { id: 'production', name: 'Production', protected: true }
    ],
    releaseTypes: [{ id: 'release', name: 'Release' }],
    channels: [{ id: 'ship' }, { id: 'ops' }]
}
const executors = new Map([
    ['test.run', { name: 'Test run', settings: [{ key: 'workflow', type: 'text', required: true }] }]
])
const lines = (action: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    sectionLines({ id: 'deploy', ...action }, { ...document, ...extra }, executors)

describe('the sections of an action', () => {
    it('are the ten of the builder, in its order, each with its title key', () => {
        expect(SECTIONS.map((section) => section.name)).toEqual([
            'basics',
            'availability',
            'inputs',
            'executor',
            'mapping',
            'guards',
            'lock',
            'rules',
            'result',
            'notify'
        ])
        expect(SECTIONS.map((section) => section.titleKey)).toEqual(
            SECTIONS.map((section) => `action.section.${section.name}`)
        )
    })

    it('says in a line each what an action that says little does', () => {
        expect(lines({})).toEqual({
            basics: { key: 'basicsHasId', values: { id: 'deploy', style: 'default' } },
            availability: {
                key: 'availabilityNone',
                values: { types: [], where: [], missing: [], condition: false }
            },
            inputs: { key: 'inputsNone', values: { count: 0 } },
            executor: { key: 'executorNone', values: { name: undefined, value: undefined } },
            mapping: { key: 'mappingNone', values: { count: 0 } },
            guards: { key: 'guardsNothing', values: { asks: [], others: [], unknown: false } },
            lock: { key: 'lock', values: { group: undefined, scope: 'release_environment' } },
            rules: { key: 'rulesNone', values: { naming: 0, unread: 0 } },
            result: { key: 'result', values: { mode: undefined, timeout: '2h' } },
            notify: { key: 'notifyRoutes', values: { there: 0, missing: [] } }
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
            notify: [{ events: ['run.finished'], channels: ['ship', 'ops'] }]
        }
        const rules = [{ id: 'r', then: { warn: ['deploy'] } }]
        const facts = lines(action, { rules })

        expect(facts.basics.key).toBe('basicsHasId')
        expect(facts.basics.values).toMatchObject({ style: 'danger' })
        expect(facts.availability).toEqual({
            key: 'availabilityAll',
            values: {
                types: ['Release'],
                where: ['Staging', 'Production'],
                missing: [],
                condition: true
            }
        })
        expect(facts.inputs).toEqual({ key: 'inputsSome', values: { count: 2 } })
        expect(facts.executor).toEqual({ key: 'executor', values: { name: 'Test run', value: 'deploy.yml' } })
        expect(facts.mapping).toEqual({ key: 'mappingSome', values: { count: 1 } })
        expect(facts.guards.key).toBe('guardsAsksMore')
        expect(facts.lock).toEqual({ key: 'lockGroup', values: { group: 'ship', scope: 'release' } })
        expect(facts.rules).toEqual({ key: 'rulesNames', values: { naming: 1, unread: 0 } })
        expect(facts.result).toEqual({ key: 'result', values: { mode: 'callback', timeout: '30m' } })
        expect(facts.notify).toEqual({ key: 'notifyAlso', values: { there: 2, missing: [] } })
    })

    it('takes the shape of what is not known, or what may ask for more', () => {
        const availability = (environments: string[]) => ({ releaseTypes: ['release'], environments })
        const rules = [{ id: 'r', then: { warn: ['deploy'] } }]

        expect(lines({ availability: availability(['preview']) }).guards.key).toBe('guardsUnknown')
        expect(lines({ availability: availability(['dev']) }, { rules }).guards.key).toBe('guardsNothingMore')
        expect(lines({ availability: availability(['production']) }, { rules }).guards.key).toBe(
            'guardsAsksMore'
        )
    })

    it('says how a run of each kind is followed where the action says nothing of it', () => {
        expect(
            lines({ executor: { kind: 'github.workflow_dispatch', config: {} } }).result.values
        ).toMatchObject({
            mode: 'provider_status'
        })
        expect(lines({ executor: { kind: 'http.request', config: {} } }).result.values?.mode).toBe('callback')
        expect(lines({ executor: { kind: 'manual.checklist', config: {} } }).result.values?.mode).toBe(
            'manual'
        )
        expect(lines({ executor: { kind: 'grant.internal', config: {} } }).result.key).toBe(
            'resultUnfollowed'
        )
        expect(
            lines({ executor: { kind: 'a.kind.to.come', config: {} } }).result.values?.mode
        ).toBeUndefined()
        expect(lines({ result: 'done' }).result.key).toBe('resultUnreadable')
    })

    it('says where what it notifies cannot be shown, and of a channel that is missing', () => {
        expect(lines({ notify: 'ops' }).notify.key).toBe('notifyUnreadable')
        expect(lines({ notify: [{ events: 'all', channels: ['ops'] }] }).notify.key).toBe('notifyPartly')
        expect(lines({ notify: [{ events: ['run.finished'], channels: ['ship', 'gone'] }] }).notify).toEqual({
            key: 'notifyBoth',
            values: { there: 1, missing: ['gone'] }
        })
    })

    it('names a place that is chosen and not there, to be said as missing', () => {
        const availability = { releaseTypes: ['release'], environments: ['preview'] }

        expect(lines({ availability }).availability).toEqual({
            key: 'availabilityAll',
            values: { types: ['Release'], where: [], missing: ['preview'], condition: false }
        })
    })

    it('calls a condition written as nothing no condition', () => {
        const availability = (visibleWhen: unknown) => ({
            releaseTypes: ['release'],
            environments: ['dev'],
            visibleWhen
        })

        expect(lines({ availability: availability('') }).availability.values?.condition).toBe(false)
        expect(lines({ availability: availability(null) }).availability.values?.condition).toBe(false)
        expect(lines({ availability: availability('true') }).availability.values?.condition).toBe(true)
    })

    it('does not say no rule names it where the rules cannot be read', () => {
        expect(lines({}, { rules: 'patch' }).rules).toEqual({
            key: 'rulesUnreadable',
            values: { naming: 0, unread: 0 }
        })
    })

    it.each([[{ disable: 'deploy' }], [{ recommend: ['deploy'] }], [{ warn: [1] }], ['deploy'], [null]])(
        'counts a rule whose outcome is %j as one that cannot be read',
        (then) => {
            expect(lines({}, { rules: [{ id: 'r', then }] }).rules).toEqual({
                key: 'rulesUnread',
                values: { naming: 0, unread: 1 }
            })
        }
    )

    it('writes what is no text as the box does', () => {
        const executor = { kind: 'manual.checklist', config: {} }

        expect(lines({ executor, result: { timeout: { h: 2 } } }).result).toEqual({
            key: 'result',
            values: { mode: 'manual', timeout: '{"h":2}' }
        })
        expect(lines({ executor, result: { timeout: '' } }).result.values?.timeout).toBe('""')
        expect(lines({ lock: { scope: ['none'] } }).lock.values).toEqual({
            group: undefined,
            scope: ['none']
        })
    })

    it('says a result that cannot be shown as what it is, and no time for one not followed', () => {
        expect(lines({ result: 'done' }).result.key).toBe('resultUnreadable')
        expect(lines({ result: { mode: 'fire_and_forget', timeout: '30m' } }).result.key).toBe(
            'resultUnfollowed'
        )
        expect(
            lines({ executor: { kind: 'manual.checklist', config: {} }, result: { timeout: null } }).result
        ).toEqual({
            key: 'result',
            values: { mode: 'manual', timeout: 'null' }
        })
    })

    it('names no group for a lock of a whole environment, or of none', () => {
        expect(lines({ lock: { scope: 'environment', group: 'ship' } }).lock.values?.group).toBeUndefined()
        expect(lines({ lock: { scope: 'none', group: 'ship' } }).lock.values?.group).toBeUndefined()
    })

    it('names a kind of release by its id where its name is empty', () => {
        const releaseTypes = [{ id: 'release', name: '' }]
        const availability = { releaseTypes: ['release'], environments: [] }

        expect(lines({ availability }, { releaseTypes }).availability).toEqual({
            key: 'availabilityKinds',
            values: { types: ['release'], where: [], missing: [], condition: false }
        })
    })

    it('reads words of the draft as words, whatever every object has under them', () => {
        for (const word of ['constructor', '__proto__', 'toString']) {
            const said = lines({ style: word, lock: { scope: word }, result: { mode: word } })

            expect(said.basics.values).toEqual({ id: 'deploy', style: word })
            expect(said.lock.values?.scope).toBe(word)
            expect(said.result.values?.mode).toBe(word)
            expect(sectionOf({ at: ['actions', { key: 'k' }, word] as never })).toBe('basics')
        }
    })

    it('does not call a channel missing where the channels cannot be read', () => {
        const notify = [{ events: ['run.finished'], channels: ['ship', 'gone'] }]

        expect(lines({ notify }, { channels: 'all' }).notify).toEqual({
            key: 'notifyAlso',
            values: { there: 2, missing: [] }
        })
        expect(lines({ notify }, { channels: null }).notify).toEqual({
            key: 'notifyAlso',
            values: { there: 2, missing: [] }
        })
        expect(lines({ notify }, { channels: [] }).notify).toEqual({
            key: 'notifyMissing',
            values: { there: 0, missing: ['ship', 'gone'] }
        })
    })

    it('puts a problem in the section of the field it is about', () => {
        const at = (...rest: unknown[]) => sectionOf({ at: ['actions', { key: 'k' }, ...rest] as never })

        expect(at('label')).toBe('basics')
        expect(at()).toBe('basics')
        expect(at('availability', 'environments', '0')).toBe('availability')
        expect(at('executor', 'config', 'workflow')).toBe('executor')
        expect(at('rerun')).toBe('lock')
        expect(at('mapping', 'tag')).toBe('mapping')
        expect(at('inputs', { key: 'i' }, 'key')).toBe('inputs')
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

describe('the key of a section line', () => {
    it('takes the shape of each', () => {
        expect(lineKeyOf.basics(true)).toBe('basicsHasId')
        expect(lineKeyOf.basics(false)).toBe('basicsNoId')
        expect(lineKeyOf.availability(true, true)).toBe('availabilityAll')
        expect(lineKeyOf.availability(true, false)).toBe('availabilityKinds')
        expect(lineKeyOf.availability(false, true)).toBe('availabilityPlaces')
        expect(lineKeyOf.availability(false, false)).toBe('availabilityNone')
        expect(lineKeyOf.inputs(1)).toBe('inputsSome')
        expect(lineKeyOf.inputs(0)).toBe('inputsNone')
        expect(lineKeyOf.executor(true)).toBe('executor')
        expect(lineKeyOf.executor(false)).toBe('executorNone')
        expect(lineKeyOf.mapping(1)).toBe('mappingSome')
        expect(lineKeyOf.mapping(0)).toBe('mappingNone')
        expect(lineKeyOf.guards(true, true, true)).toBe('guardsUnknown')
        expect(lineKeyOf.guards(false, true, false)).toBe('guardsAsks')
        expect(lineKeyOf.guards(false, false, true)).toBe('guardsNothingMore')
        expect(lineKeyOf.guards(false, false, false)).toBe('guardsNothing')
        expect(lineKeyOf.lock(false, false)).toBe('lockUnreadable')
        expect(lineKeyOf.lock(true, true)).toBe('lockGroup')
        expect(lineKeyOf.lock(true, false)).toBe('lock')
        expect(lineKeyOf.rules(false, 1, 1)).toBe('rulesUnreadable')
        expect(lineKeyOf.rules(true, 1, 0)).toBe('rulesNames')
        expect(lineKeyOf.rules(true, 0, 1)).toBe('rulesUnread')
        expect(lineKeyOf.rules(true, 1, 1)).toBe('rulesBoth')
        expect(lineKeyOf.rules(true, 0, 0)).toBe('rulesNone')
        expect(lineKeyOf.result(false, false)).toBe('resultUnreadable')
        expect(lineKeyOf.result(true, true)).toBe('resultUnfollowed')
        expect(lineKeyOf.result(true, false)).toBe('result')
        expect(lineKeyOf.notify('no', 0, 0)).toBe('notifyUnreadable')
        expect(lineKeyOf.notify('partly', 0, 0)).toBe('notifyPartly')
        expect(lineKeyOf.notify('yes', 0, 0)).toBe('notifyRoutes')
        expect(lineKeyOf.notify('yes', 2, 0)).toBe('notifyAlso')
        expect(lineKeyOf.notify('yes', 0, 1)).toBe('notifyMissing')
        expect(lineKeyOf.notify('yes', 1, 1)).toBe('notifyBoth')
    })
})
