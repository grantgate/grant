// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// What each rule of the list did on the last answer of the rule tester.
import { describe, expect, it } from 'vitest'
import type { Judged, TestedPlace, TestedRelease } from './api.ts'
import { withKey } from './draft-document.ts'
import { countsOf } from './tried.ts'

const rule = (id: string, then: Record<string, unknown>, appliesTo: Record<string, unknown> = {}) =>
    withKey({ id, name: id, when: 'true', then, appliesTo }, id)

const judged = (
    result: Judged['result'],
    environments = ['production'],
    more: Partial<Judged> = {}
): Judged => ({ result, environments, code: null, failed: null, ...more })

const release = (
    tag: string,
    rules: TestedRelease['rules'],
    more: Partial<TestedRelease> = {}
): TestedRelease => ({
    id: tag,
    tag,
    type: 'release',
    rules,
    recommended: [],
    unreadable: [],
    ...more
})

const results = (ids: string[], each: Record<string, Judged[]>): TestedRelease['rules'] =>
    ids.map((id) => ({ ruleId: id, judged: each[id] ?? [] }))

const counts = (rules: Record<string, unknown>[], releases: TestedRelease[]) =>
    countsOf({ releases, warnings: [], document: { rules } })

describe('what each rule did on the last releases', () => {
    it('counts matches for rules that recommend and for those that only warn or hold back', () => {
        const rules = [
            rule('rec', { recommend: 'deploy' }),
            rule('warn', { warn: ['deploy'] }),
            rule('care', { requireApproval: ['deploy'] })
        ]
        const ids = ['rec', 'warn', 'care']
        const releases = [
            release(
                'v1',
                results(ids, {
                    rec: [judged('matched')],
                    warn: [judged('matched')],
                    care: [judged('matched')]
                })
            ),
            release(
                'v2',
                results(ids, {
                    rec: [judged('not_matched')],
                    warn: [judged('matched')],
                    care: [judged('not_judged', ['production'], { limit: 'together' })]
                })
            ),
            release(
                'v3',
                results(ids, {
                    rec: [judged('matched')],
                    warn: [judged('not_matched')],
                    care: [judged('matched')]
                })
            )
        ]
        const found = counts(rules, releases)

        expect(found.get('rec')).toEqual({
            recommends: true,
            total: 3,
            matched: 2,
            recommended: 0,
            notJudged: 0
        })
        expect(found.get('warn')).toEqual({
            recommends: false,
            total: 3,
            matched: 2,
            recommended: 0,
            notJudged: 0
        })
        expect(found.get('care')).toEqual({
            recommends: false,
            total: 3,
            matched: 2,
            recommended: 0,
            notJudged: 1
        })
    })

    it('counts only the releases whose shown recommendation, in a place, is this rule’s', () => {
        const rules = [rule('early', { recommend: 'deploy' }), rule('mine', { recommend: 'ota' })]
        const ids = ['early', 'mine']
        const place = (
            environment: string,
            recommendedBy: string | null,
            passed: TestedPlace['passed'] = []
        ) => ({
            environment,
            offered: ['deploy', 'ota'],
            recommendedBy,
            passed
        })
        const releases = [
            // Outranked by an earlier rule.
            release('v1', results(ids, { early: [judged('matched')], mine: [judged('matched')] }), {
                recommended: [{ environment: 'production', actionId: 'deploy' }],
                places: [place('production', 'early', [{ ruleId: 'mine', reason: 'outranked', by: 'early' }])]
            }),
            // Its own recommendation is shown.
            release('v2', results(ids, { early: [judged('not_matched')], mine: [judged('matched')] }), {
                recommended: [{ environment: 'production', actionId: 'ota' }],
                places: [place('production', 'mine')]
            }),
            // Its action is not offered.
            release('v3', results(ids, { early: [judged('not_matched')], mine: [judged('matched')] }), {
                recommended: [],
                places: [place('production', null, [{ ruleId: 'mine', reason: 'not_offered', by: null }])]
            }),
            // Another rule holds its action back.
            release('v4', results(ids, { early: [judged('not_matched')], mine: [judged('matched')] }), {
                recommended: [],
                places: [place('production', null, [{ ruleId: 'mine', reason: 'held', by: 'early' }])]
            }),
            // Two environments differ: this rule shows its recommendation in staging only.
            release('v5', results(ids, { early: [judged('matched')], mine: [judged('matched')] }), {
                recommended: [
                    { environment: 'staging', actionId: 'ota' },
                    { environment: 'production', actionId: 'deploy' }
                ],
                places: [
                    place('staging', 'mine'),
                    place('production', 'early', [{ ruleId: 'mine', reason: 'outranked', by: 'early' }])
                ]
            })
        ]
        const found = counts(rules, releases)

        expect(found.get('early')).toMatchObject({ matched: 2, recommended: 2 })
        expect(found.get('mine')).toMatchObject({ matched: 5, recommended: 2 })
    })

    it.each([
        ['warns', { warn: ['deploy'] }],
        ['holds back', { disable: ['deploy'] }],
        ['hides', { hide: ['deploy'] }],
        ['requires approval', { requireApproval: ['deploy'] }]
    ])('counts matches for a rule that only %s', (_, then) => {
        const rules = [rule('only', then)]
        const releases = [
            release('v1', results(['only'], { only: [judged('matched')] })),
            release('v2', results(['only'], { only: [judged('not_matched')] }))
        ]

        expect(counts(rules, releases).get('only')).toEqual({
            recommends: false,
            total: 2,
            matched: 1,
            recommended: 0,
            notJudged: 0
        })
    })

    it('counts a release it was not tried on for room, or could not read, as not judged', () => {
        const rules = [
            rule('mobile', { recommend: 'deploy' }, { releaseTypes: ['mobile'] }),
            rule('production', { warn: ['deploy'] }, { environments: ['production'] })
        ]
        const blank = (ruleId: string) => ({ ruleId, judged: [] })
        const releases = [
            release('m1', null, { type: 'mobile' }),
            release('w1', null, { type: 'web' }),
            release('m2', [blank('mobile'), blank('production')], {
                type: 'mobile',
                unreadable: ['production']
            }),
            release('w2', [blank('mobile'), blank('production')], {
                type: 'web',
                unreadable: ['staging']
            })
        ]
        const found = counts(rules, releases)

        // m1 and m2 are mobile; m2 could not be read in production.
        expect(found.get('mobile')).toEqual({
            recommends: true,
            total: 4,
            matched: 0,
            recommended: 0,
            notJudged: 2
        })
        // m1, w1 and m2 could not be read or tried in production; w2 only has an unreadable staging.
        expect(found.get('production')).toEqual({
            recommends: false,
            total: 4,
            matched: 0,
            recommended: 0,
            notJudged: 3
        })
    })

    it('counts a release as matched where it matched anywhere, even if another place was not judged', () => {
        const rules = [rule('rec', { recommend: 'deploy' })]
        const releases = [
            release('v1', [
                {
                    ruleId: 'rec',
                    judged: [
                        judged('matched', ['production']),
                        judged('not_judged', ['staging'], { code: 'EXP-203', limit: 'release' })
                    ]
                }
            ])
        ]

        expect(counts(rules, releases).get('rec')).toMatchObject({ matched: 1, notJudged: 0 })
    })

    it('leaves a rule without a condition out of the counts, as its page does', () => {
        const rules = [
            withKey({ id: 'absent', name: 'Absent', then: { recommend: 'deploy' } }, 'absent'),
            withKey({ id: 'blank', name: 'Blank', when: '  ', then: { recommend: 'deploy' } }, 'blank'),
            rule('ready', { recommend: 'deploy' })
        ]
        const found = counts(rules, [release('v1', [])])

        expect(found.has('absent')).toBe(false)
        expect(found.has('blank')).toBe(false)
        expect(found.has('ready')).toBe(true)
    })

    it('counts an unreadable environment only where the rule has a button to judge', () => {
        const deploy = {
            id: 'deploy',
            label: 'Deploy',
            availability: { environments: ['staging'] }
        }
        const rules = [rule('mine', { recommend: 'deploy' })]
        const releases = [
            release('v1', [{ ruleId: 'mine', judged: [] }], { unreadable: ['production', 'staging'] })
        ]
        const found = countsOf({
            releases,
            warnings: [],
            document: { rules, actions: [deploy], environments: [] }
        })

        expect(found.get('mine')?.notJudged).toBe(1)
    })

    it('leaves a rule out of the map where the document item has no key', () => {
        const releases = [release('v1', [])]
        const found = counts([{ id: 'plain', then: { recommend: 'deploy' } }], releases)

        expect(found.size).toBe(0)
    })
})
