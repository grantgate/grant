// SPDX-License-Identifier: Apache-2.0
// What names each sentence of a finding about what a condition compares, is given or takes, so that a page can
// say it in another language. That the English is what it was is the business of the other tests.

import type { ConfigIssue } from '@grantgate/config-model'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS } from './config-check.ts'
import { configOf } from './run-card.fixtures.ts'

/** The findings of these codes where `condition` is that of a rule. */
function about(condition: string, codes: RegExp) {
    const config = configOf((document) => {
        document.rules = [
            // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
            { id: 'gate', name: 'Gate', when: condition, then: { disable: ['ship'] }, reason: 'No.' }
        ]
    })
    const { errors, warnings } = checkConfig(config, {
        connections: new Map(),
        guardrails: DEFAULT_GUARDRAILS
    })
    const found = [...errors, ...warnings].filter(({ code }) => codes.test(code))

    expect(found.flatMap(untold)).toEqual([])

    return found
}

const named = ({ words }: ConfigIssue) =>
    !words
        ? []
        : 'id' in words
          ? [words.id]
          : (words.message ?? []).map((each) => ('id' in each ? each.id : each.english))

describe('what names the sentences of a finding about a condition', () => {
    it.each([
        [
            'release.version.major == "1"',
            /^EXP-120/,
            ['types.side', 'types.side', 'types.never', 'types.write']
        ],
        ['release.tag > 1', /^EXP-120/, ['types.side', 'types.side', 'types.unordered', 'types.same']],
        [
            'release.tag.size() in project',
            /^EXP-120/,
            ['types.side', 'types.and_keys', 'types.never_in', 'types.same']
        ],
        ['"nope" in release.succeededEnvironments', /^EXP-120/, ['EXP-120.no_environment']],
        ['release.authors', /^CFG-302/, ['CFG-302']],
        ['release.changes == []', /^EXP-123/, ['EXP-123.compared']],
        [
            'release.changes != null && release.changes.exists(c, c.pr == 1)',
            /^EXP-123/,
            ['EXP-123.missed', 'lists.guard_rule']
        ],
        [
            'release.url.startsWith("https")',
            /^EXP-121/,
            ['nulls.taken', 'condition.so.rule', 'condition.effect.disabled', 'condition.guard']
        ]
    ])('names what `%s` is told', (condition, codes, ids) => {
        expect(about(condition, codes).map(named)).toEqual([ids])
    })

    it('says by what a null fails, where something takes it by name', () => {
        const [finding] = about('release.url.startsWith("https")', /^EXP-121/)

        expect(finding?.words).toMatchObject({
            message: [{ params: { name: 'release.url', by: 'startsWith', named: 'yes' } }, {}, {}, {}]
        })
    })

    it('says which side is which, and of what kind', () => {
        const [finding] = about('release.version.major == "1"', /^EXP-120/)

        expect(finding?.words).toMatchObject({
            message: [
                { params: { code: 'release.version.major', what: 'code', kind: 'number', lead: 'none' } },
                { params: { code: '"1"', kind: 'string', items: 'none', lead: 'and' } },
                { params: { op: '==', answer: 'true', unset: 'no' } },
                { params: { code: 'release.version.major == 1' } }
            ]
        })
    })
})
