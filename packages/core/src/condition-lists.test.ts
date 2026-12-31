// SPDX-License-Identifier: Apache-2.0
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS } from './config-check.ts'
import { configOf } from './run-card.fixtures.ts'

/** What publishing says of the lists in one condition: a rule's, a button's, a form input's or a route's. */
function said(of: { rule?: string; shown?: string; asked?: string; route?: string }) {
    const { rule, shown, asked, route } = of
    const config = configOf((document) => {
        if (shown)
            document.actions[0].availability = { ...document.actions[0].availability, visibleWhen: shown }
        if (asked) {
            document.actions[0].inputs.push({ key: 'note', label: 'Note', type: 'text', visibleWhen: asked })
        }
        if (rule) {
            // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
            const gate = { when: rule, then: { disable: ['ship'] }, reason: 'No.' }
            document.rules = [{ id: 'gate', name: 'Gate', ...gate }]
        }
        if (route) document.routing = [{ id: 'all', when: route, channels: ['releases'] }]
    })
    const { errors, warnings } = checkConfig(config, {
        connections: new Map(),
        guardrails: DEFAULT_GUARDRAILS
    })

    const found = [...errors, ...warnings].filter(({ code }) => code === 'EXP-123')
    // All of them are named, and told nothing their English does not say.
    expect(found.flatMap(untold)).toEqual([])

    return found.map(({ message }) => message)
}

describe('a list of a release that a condition cannot take as told', () => {
    it.each([
        ['release.changesTruncated == true', 'changesTruncated', '=='],
        ['release.changesTruncated != true', 'changesTruncated', '!='],
        ['release.changesTruncated in [true]', 'changesTruncated', 'in'],
        ['release.authors == []', 'authors', '=='],
        ['[] != release.authors', 'authors', '!=']
    ])('warns that %s answers where nothing was sent, with the guard', (rule, fact, op) => {
        const messages = said({ rule })

        expect(messages).toHaveLength(1)
        expect(messages[0]).toContain(`\`release.${fact}\` is null`)
        expect(messages[0]).toContain(`\`${op}\` answers there all the same`)
        expect(messages[0]).toContain(`\`release.${fact} == null || …\``)
    })

    it.each(['has(release.changes)', 'has(release.authors)', '"changesTruncated" in release'])(
        'warns that %s is true where nothing was sent',
        (rule) => {
            const messages = said({ rule })

            expect(messages).toHaveLength(1)
            expect(messages[0]).toContain('is true of it all the same')
            expect(messages[0]).toContain('!= null`')
        }
    )

    it.each([
        'release.changes == null || release.changesTruncated == true',
        'release.authors != null && release.authors == []',
        'release.changes == null',
        'release.authors != null && has(release.authors)',
        '"Ann" in release.authors',
        'release.tag == "v1"'
    ])('says nothing to %s, which has asked or does not answer', (rule) => {
        expect(said({ rule })).toEqual([])
    })

    it.each([
        'release.changes.exists(c, c.message == "x")',
        'release.changes == null || release.changes.all(c, c.pr != null)',
        '"x" in release.changes',
        'size(release.changes) > 50 && release.changes.exists(c, c.pr == 1)'
    ])('warns that %s may miss what was cut', (rule) => {
        expect(said({ rule })).toEqual([expect.stringContaining('may miss an older one')])
    })

    it.each([
        'release.changesTruncated || release.changes.exists(c, c.message == "x")',
        'release.changes != null && release.changes[0].message == "x"',
        'release.changes != null',
        'release.changes != null && release.changes != []',
        'release.changes == null || release.changes == []',
        'size(release.changes) > project.revision',
        'size(release.changes) > 300 || release.changesTruncated'
    ])('says nothing of the cut to %s', (rule) => {
        expect(said({ rule })).toEqual([])
    })

    // A condition is given at most 250: these answer of a longer list as they would of the list itself.
    it.each([
        'size(release.changes) > 50',
        'size(release.changes) > 249',
        'size(release.changes) >= 250',
        'size(release.changes) < 250',
        'size(release.changes) <= 249',
        'size(release.changes) == 249',
        '250 > size(release.changes)',
        '250 <= size(release.changes)'
    ])('says nothing of %s, which a cut list answers rightly', (comparison) => {
        expect(said({ rule: `release.changes != null && ${comparison}` })).toEqual([])
    })

    it.each([
        'size(release.changes) > 250',
        'size(release.changes) >= 251',
        'size(release.changes) < 251',
        'size(release.changes) <= 250',
        'size(release.changes) == 250',
        'size(release.changes) != 300',
        'release.changes.size() >= 300',
        '1000 < size(release.changes)',
        '250 >= size(release.changes)'
    ])('warns that %s answers wrong of a longer list', (comparison) => {
        expect(said({ rule: `release.changes != null && ${comparison}` })).toEqual([
            expect.stringContaining('A condition is given at most 250 changes')
        ])
    })

    // True shows a button or an input, so a guard is the other way round there.
    it.each<['shown' | 'asked']>([['shown'], ['asked']])(
        'gives a visibleWhen (%s) the guard that hides',
        (place) => {
            const [message] = said({ [place]: 'release.changes.exists(c, c.pr == 1)' })

            expect(message).toContain('`(…) && !release.changesTruncated`')
            expect(message).not.toContain('`|| release.changesTruncated`')
        }
    )

    it('gives a rule the guard that holds, in parentheses beside a check for null', () => {
        const [message] = said({ rule: 'release.changes.exists(c, c.pr == 1)' })

        expect(message).toContain('`|| release.changesTruncated`')
        expect(message).toContain('`release.changes != null && (… || release.changesTruncated)`')
    })

    it('asks the same of a visibleWhen, and nothing of a route', () => {
        expect(said({ shown: 'release.changesTruncated == false' })).toHaveLength(1)
        expect(said({ asked: 'release.changes.exists(c, c.pr == 1)' })).toHaveLength(1)
        expect(
            said({ route: 'event.release.changes == [] && event.release.changesTruncated == false' })
        ).toEqual([])
    })
})
