// SPDX-License-Identifier: Apache-2.0
// The comparisons conditions make between types, judged as a draft is. That the types are those of the real
// values, and that the engine answers as is said, is checked in apps/server.

import { SCHEMA_VERSION } from '@grantgate/config-model'
import { evaluateCondition } from '@grantgate/expression'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS } from './config-check.ts'

const releaseType = (id: string, fields: [string, string][]) => ({
    id,
    name: id,
    detection: { sources: [{ kind: 'api' }] },
    matching: { tagPattern: { value: `${id}-v*` } },
    fields: fields.map(([key, type]) => ({ key, label: key, type }))
})

type Place = 'rule' | 'input' | 'route' | 'action'

function documentOf(place: Place, condition: string) {
    const inputs = ['text', 'secret'].map((type) => ({ key: `a_${type}`, label: type, type }))

    return {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        variables: [{ key: 'REGION', value: 'eu' }],
        environments: [{ id: 'staging', name: 'Staging' }],
        releaseTypes: [
            releaseType('web', [
                ['count', 'number'],
                ['since', 'datetime'],
                ['meta', 'json'],
                ['both', 'number']
            ]),
            releaseType('api', [['both', 'text']])
        ],
        actions: [
            {
                id: 'ship',
                label: 'Ship',
                availability: {
                    releaseTypes: ['web'],
                    environments: ['staging'],
                    ...(place === 'action' && { visibleWhen: condition })
                },
                inputs: [
                    ...inputs,
                    ...(place === 'input'
                        ? [{ key: 'asked', label: 'A', type: 'text', visibleWhen: condition }]
                        : [])
                ],
                executor: {
                    connection: '0193f2c4-0000-7000-8000-0000000000aa',
                    kind: 'http.request',
                    config: { path: '/go' }
                }
            }
        ],
        rules:
            place === 'rule'
                ? // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then`
                  [{ id: 'gate', name: 'Gate', when: condition, then: { disable: ['ship'] }, reason: 'No.' }]
                : [],
        channels: [{ id: 'team', kind: 'webhook', target: 'TEAM_WEBHOOK_URL' }],
        routing: place === 'route' ? [{ id: 'all', when: condition, channels: ['team'] }] : []
    }
}

const checked = (condition: string, place: Place = 'rule') => {
    const all = checkConfig(documentOf(place, condition), {
        connections: new Map(),
        guardrails: DEFAULT_GUARDRAILS
    })
    // Whatever a finding here is told beside its English, the English says too.
    expect([...all.errors, ...all.warnings].filter(({ words }) => words).flatMap(untold)).toEqual([])
    // And every comparison of two types is named.
    expect(all.warnings.filter(({ code }) => code === 'CFG-302').flatMap(untold)).toEqual([])

    return all
}
/** What publishing says of the types a condition compares. */
const said = (condition: string, place: Place = 'rule') =>
    checked(condition, place)
        .warnings.filter(({ code }) => code === 'EXP-120')
        .map(({ message }) => message)

describe('a comparison of two types', () => {
    it.each([
        [
            '"1" != release.version.major',
            '`"1"` is text and `release.version.major` is a number, so this `!=` is never false. Write `1 != release.version.major`.'
        ],
        [
            'release.version.major > "1"',
            '`release.version.major` is a number and `"1"` is text, which CEL cannot order, so this `>` always fails. Write `release.version.major > 1`.'
        ],
        [
            'release.tag == 1',
            '`release.tag` is text and `1` is a number, so this `==` is never true. Compare values of the same type.'
        ]
    ])('is warned of: %s', (condition, message) => {
        expect(said(condition)).toEqual([message])
    })

    it.each<[string, string]>([
        // Only a plain whole number is sure to be what was meant.
        ['release.version.major == "007"', 'is never true. Compare values of the same type.'],
        ['size(release.changes) == release.tag', '`size()` is a number and `release.tag` is text'],
        ['release.version > "1.0.0"', '`release.version` is a map and `"1.0.0"` is text, which CEL cannot'],
        ['release.changes > release.fields.meta', '`release.changes` is a list of maps, which CEL cannot'],
        ['release.succeededEnvironments == [1]', '`[1]` is a list of numbers, so this `==` is never true'],
        ['release.version.major in ["1", "2"]', 'holds text, so this `in` is never true.'],
        ['release.version.major in [release.tag]', 'so no value of `release.version.major` is found there.'],
        ['5 in project.vars', 'the keys of `project.vars` are text, so this `in` is never true.'],
        [
            'size(release.changes) in project.vars',
            '`size()` is a number and the keys of `project.vars` are text'
        ],
        ['release.commit.branch != release.version.major', 'is never false where either has a value.'],
        [
            'release.fields.count == "3"',
            'never true on releases announced from now on. Write `release.fields'
        ],
        ['release.fields.since > timestamp("2029-01-01T00:00:00Z")', '`timestamp()` is a time, which CEL'],
        ['release.tag == 1 || release.tag == 1', '`release.tag` is text'],
        // What was written is not said again where it is long, or hides or breaks a line.
        [`release.tag == 1.${'0'.repeat(70)}`, '`1` is a number'],
        [`release.version.major == "${'x'.repeat(65)}"`, 'and the other side is text'],
        ['release.version.major == "a\u202eb"', 'and the other side is text'],
        ['release.version.major == "a\tb"', '`"a\\tb"` is text'],
        ['release.tag == -\n1.5', '`-1.5` is a number']
    ])('says of %s', (condition, part) => {
        const [message, ...more] = said(condition)

        expect(more).toEqual([])
        expect(message).toContain(part)
    })

    it.each([
        'release.version.major == 1u || release.version.major > -1.5 || release.tag > "a"',
        'release.url == null || release.version.major > null || release.tag in [null]',
        // Both may be null, or both empty, and are then equal.
        '[release.url, release.buildUrl] == [null, null] || release.changedPaths == release.changes',
        'release.tag in [] && release.succeededEnvironments == []',
        // A map finds a key by how a value is spelled.
        'true in release.fields || ["tag"] in release || "a" in project.vars',
        // A name of a number may be null, which finds the key spelled so.
        'release.version.major in release.fields || release.version.minor in project.vars',
        // What the project sends, a call of no known kind and what a comprehension names.
        'release.fields.meta == 3 && release.tag.contains("a") == true',
        'release.changedPaths.exists(release, release == 1)',
        // A name there is not: the check of names speaks of it.
        'release.nope == 1 || release.fields.nope == 1 || project.vars.nope == 1'
    ])('says nothing of %s', (condition) => {
        expect(said(condition)).toEqual([])
    })

    it.each<[Place, string, number]>([
        ['input', 'actor.roles == "deployer"', 1],
        ['input', 'inputs.a_text == 1', 1],
        // A secret is never read: it is null.
        ['input', 'inputs.a_secret == 1', 0],
        ['route', 'event.release.version.major == "1"', 1],
        // A release event has no environment.
        ['route', 'event.environment == "staging"', 0],
        // `both` is a number on `web`, which `ship` releases, and text on `api`, which a route sees too.
        ['rule', 'release.fields.both == "3"', 1],
        ['input', 'release.fields.both == "3"', 1],
        ['route', 'event.release.fields.both == 3 && event.release.fields.both == "3"', 0]
    ])('judges by the names of the place, in the %s: %s', (place, condition, count) => {
        expect(said(condition, place)).toHaveLength(count)
    })
})

describe('whatever a condition compares', () => {
    const SIDES = [
        ...'release release.tag release.version["major"] release.changes release.fields["count"]'.split(' '),
        ...'environment release.nope size(release.changes) (size(release.changes)) null true'.split(' '),
        ...'duration("1h") timestamp("x") 1u 1e400 b"a" [] [[1]] [release.tag] {"a":1} -(1)'.split(' '),
        '-\n1.5',
        '1'.repeat(70),
        `"${'x'.repeat(100)}"`,
        '"a\tb\u202e\ud800`"',
        'release.changedPaths[99999999999999999999]'
    ]

    it.each(SIDES)('publishing does not throw: %s', (left) => {
        for (const [at, right] of SIDES.entries()) {
            const op = ['==', '!=', '<', '>=', 'in'][at % 5] as string

            expect(() => checked(`${left} ${op} ${right}`)).not.toThrow()
            expect(() => checked(`${right} ${op} ${left}`, 'route')).not.toThrow()
        }
        for (const op of ['==', '>', 'in']) {
            expect(() => checked(`release.version.major ${op} ${left}`)).not.toThrow()
        }
    })
})

// What waits for an id no environment has would wait for good.
describe('where a release has succeeded, asked for an environment there is not', () => {
    const warning =
        'No environment has the id `"stagin"`, so `release.succeededEnvironments` never holds it. Write the id of an environment.'

    it.each([
        '!("stagin" in release.succeededEnvironments)',
        'event.release.succeededEnvironments[0] == "stagin"',
        '"stagin" != release.succeededEnvironments[0]'
    ])('warns of %s', (condition) => {
        expect(said(condition, condition.startsWith('event') ? 'route' : 'rule')).toEqual([warning])
    })

    it.each([
        '"staging" in release.succeededEnvironments',
        'release.succeededEnvironments[0] != "staging"',
        'release.tag in ["stagin"]'
    ])('says nothing of %s', (condition) => {
        expect(said(condition)).toEqual([])
    })
})

describe('a name taken for true or false (CFG-302)', () => {
    const found = (condition: string, place: Place = 'rule', transfer = false) => {
        const { errors, warnings } = checkConfig(documentOf(place, condition), {
            connections: new Map(),
            guardrails: DEFAULT_GUARDRAILS,
            transfer
        })
        const of = (issues: typeof errors) =>
            issues.filter(({ code }) => code === 'CFG-302').map(({ message }) => message)

        return { errors: of(errors), warnings: of(warnings) }
    }
    const taken = (name: string, what: string, instead = 'Compare it with a value of its type.') =>
        `\`${name}\` is ${what}, and is used here where only true or false will do. ${instead}`
    const beside = (name: string, what: string) =>
        taken(name, what).replace(
            'will do.',
            'will do, so the condition fails wherever the rest of it does not decide.'
        )
    /** Whether the engine ever answers, over every value of the two names that are true or false. */
    const answers = (condition: string) =>
        [true, false].some((guarded) =>
            [true, false].some((frozen) => {
                try {
                    evaluateCondition(condition, {
                        environment: { protected: guarded, frozen },
                        release: { tag: 'v1', id: 'r', fields: {} }
                    })
                    return true
                } catch {
                    return false
                }
            })
        )

    it.each<[Place, string, string]>([
        ['rule', 'release.tag', taken('release.tag', 'text')],
        ['rule', 'release.version.major', taken('release.version.major', 'a number')],
        ['rule', 'release.createdAt', taken('release.createdAt', 'a time')],
        ['rule', 'release.changes[0].message', taken('release.changes[0].message', 'text')],
        [
            'rule',
            'release.changes',
            taken(
                'release.changes',
                'a list',
                'Say what is to hold of it, such as how many it has with `size()`.'
            )
        ],
        [
            'rule',
            'release.deployments.staging',
            taken('release.deployments.staging', 'a map', 'Compare a value under it.')
        ],
        ['rule', 'project.vars.REGION', taken('project.vars.REGION', 'text')],
        ['action', 'environment.name', taken('environment.name', 'text')],
        ['input', 'inputs.a_text', taken('inputs.a_text', 'text')],
        ['route', 'event.release.tag', taken('event.release.tag', 'text')]
    ])('refuses it alone as a condition of a %s: %s', (place, condition, message) => {
        expect(found(condition, place)).toEqual({ errors: [message], warnings: [] })
    })

    it.each([
        '!release.tag',
        '!!release.tag',
        'release.tag ? true : false',
        'release.tag || release.tag',
        'release.tag && release.tag',
        '!(release.tag || !release.tag)',
        'environment.protected ? release.tag : release.tag',
        // The test fails it, whatever the branch that is the same name would do.
        'release.tag ? release.tag : false'
    ])('refuses it once where nothing else can decide: %s', (condition) => {
        expect(found(condition)).toEqual({ errors: [taken('release.tag', 'text')], warnings: [] })
        expect(answers(condition)).toBe(false)
    })

    it('refuses each of two names where both sides are such', () => {
        expect(found('release.tag || release.id')).toEqual({
            errors: [taken('release.tag', 'text'), taken('release.id', 'text')],
            warnings: []
        })
    })

    it.each([
        'environment.protected || release.tag',
        'release.tag || environment.frozen',
        'environment.protected && release.tag',
        'environment.protected ? release.tag : false',
        'environment.protected ? true : release.tag',
        '!(environment.protected && !release.tag)'
    ])('only warns where another side can decide: %s', (condition) => {
        expect(found(condition)).toEqual({ errors: [], warnings: [beside('release.tag', 'text')] })
        expect(answers(condition)).toBe(true)
    })

    it('only warns beside a side whose type is not certain', () => {
        const json = found('release.tag || release.fields.meta')
        const field = found('release.tag || release.fields.count')

        expect(json).toEqual({ errors: [], warnings: [beside('release.tag', 'text')] })
        expect(field).toEqual({
            errors: [],
            warnings: [
                beside('release.tag', 'text'),
                taken('release.fields.count', 'a number on releases announced from now on')
            ]
        })
    })

    it.each<[Place, string]>([
        ['rule', 'environment.protected && !release.changesTruncated'],
        ['rule', 'release.tag == "v1" || size(release.changes) > 0'],
        ['rule', 'has(release.tag) && release.changes.exists(c, c.message == "a")'],
        ['rule', 'dyn(release.tag)'],
        // What a JSON field holds is the project's own, and two release types give `both` two types.
        ['rule', 'release.fields.meta || release.fields.meta.on'],
        ['route', 'event.release.fields.both'],
        ['rule', 'release.nothing'],
        ['input', 'inputs.a_secret']
    ])('says nothing where the type is true or false, or is not known: %s %s', (place, condition) => {
        expect(found(condition, place)).toEqual({ errors: [], warnings: [] })
    })

    it.each<[Place, string, string]>([
        ['rule', 'release.fields.count', 'a number'],
        ['route', 'event.release.fields.since', 'text']
    ])('only warns of a field of a release, in a %s', (place, name, what) => {
        const message = taken(name, `${what} on releases announced from now on`)

        expect(found(name, place)).toEqual({ errors: [], warnings: [message] })
    })

    it('only warns when a configuration is exported or imported, for the new draft to repair', () => {
        expect(found('release.tag', 'rule', true)).toEqual({
            errors: [],
            warnings: [taken('release.tag', 'text')]
        })
    })
})
