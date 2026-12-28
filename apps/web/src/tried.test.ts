// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// The table of the rule tester, from what the server says of every rule in every place.
import { afterEach, describe, expect, it } from 'vitest'
import thBuild from '../locales/th/build.json'
import type { Judged, TestedPlace, TestedRelease } from './api.ts'
import { withKey } from './draft-document.ts'
import { i18n } from './i18n.ts'
import { tableOf } from './tried.ts'

const rule = (id: string, name: string, then: Record<string, unknown>, more: object = {}) =>
    withKey({ id, name, when: 'true', then, ...more }, id)
const action = (id: string, label: string, environments = ['staging', 'production']) => ({
    id,
    label,
    availability: { releaseTypes: ['mobile'], environments }
})
const higher = rule('higher', 'Big versions', { recommend: 'deploy' })
const mine = rule('mine', 'Patches', { recommend: 'native', warn: ['ota'], hide: ['deploy'] })
const lower = rule('lower', 'The usual', { recommend: 'ota' })
const document = {
    environments: [
        { id: 'staging', name: 'Staging' },
        { id: 'production', name: 'Production' }
    ],
    releaseTypes: [{ id: 'mobile', name: 'Mobile' }],
    actions: [
        action('native', 'Build'),
        action('ota', 'Publish'),
        action('deploy', 'Deploy'),
        action('notify', 'Notify', [])
    ],
    rules: [higher, mine, lower]
}

const all = ['staging', 'production']
const judged = (
    result: Judged['result'],
    environments: (string | null)[] = all,
    more: Partial<Judged> = {}
) => [{ result, environments, code: null, failed: null, ...more }]
const place = (environment: string | null, more: Partial<TestedPlace> = {}): TestedPlace => ({
    environment,
    offered: environment === null ? ['notify'] : ['native', 'ota', 'deploy'],
    recommendedBy: null,
    passed: [],
    ...more
})
const places = (more: Partial<TestedPlace> = {}) => all.map((environment) => place(environment, more))
const release = (
    of: { higher?: Judged[]; mine?: Judged[]; lower?: Judged[] } = {},
    more: Partial<TestedRelease> = {}
): TestedRelease => ({
    id: 'r-1',
    tag: 'mobile-v1.0.0',
    type: 'mobile',
    rules: [
        { ruleId: 'higher', judged: of.higher ?? judged('not_matched') },
        { ruleId: 'mine', judged: of.mine ?? judged('matched') },
        { ruleId: 'lower', judged: of.lower ?? judged('not_matched') }
    ],
    recommended: [],
    places: places(),
    unreadable: [],
    ...more
})
/** Recommended in these environments, by a rule. */
const recommending = (actionId: string, by: string, environments = all): Partial<TestedRelease> => ({
    recommended: environments.map((environment) => ({ environment, actionId })),
    places: all.map((environment) =>
        place(environment, { recommendedBy: environments.includes(environment) ? by : null })
    )
})
const table = (released: TestedRelease, of: object = document) => {
    const made = tableOf({ releases: [released], warnings: [], document: of }, 'mine')
    if (!made) throw new Error('no table')
    return made
}
const row = (released: TestedRelease, of?: object) => {
    const [first] = table(released, of).rows
    if (!first) throw new Error('no row')
    return first
}
const usual = { marks: [] }
const marked = (...marks: string[]) => ({ marks })

describe('what a rule does to the releases', () => {
    it('marks each button it says something of, in the order of the actions', () => {
        const made = table(release({}, recommending('native', 'mine')))

        expect(made.actions.map(({ name }) => name)).toEqual(['Build', 'Publish', 'Deploy'])
        expect(made.rows[0]?.cells).toEqual([[marked('recommended')], [marked('warn')], [marked('hide')]])
        expect(made.rows[0]).toMatchObject({ why: [], elsewhere: [] })
        expect(made.clash).toBeUndefined()
    })

    it('looks for a button only in the places its action runs in', () => {
        const without = place(null, { passed: [{ ruleId: 'mine', reason: 'not_offered', by: null }] })
        const found = row(
            release(
                { mine: judged('matched', [...all, null]) },
                {
                    ...recommending('native', 'mine'),
                    places: [...places({ recommendedBy: 'mine' }), without]
                }
            )
        )

        expect(found.cells).toEqual([[marked('recommended')], [marked('warn')], [marked('hide')]])
        expect(found.elsewhere).toEqual([])
    })

    it.each(['matched', 'not_matched'] as const)('says a button is not offered, %s', (result) => {
        const found = row(release({ mine: judged(result) }, { places: places({ offered: ['native'] }) }))

        expect(found.cells[1]).toEqual([{ marks: [], state: 'absent' }])
        expect(found.cells[2]).toEqual([{ marks: [], state: 'absent' }])
    })

    it('names the rule that holds its recommendation back, and no rule that only came first', () => {
        const passed = [{ ruleId: 'mine', reason: 'held' as const, by: 'lower' }]

        const found = row(release({ higher: judged('matched') }, { places: places({ passed }) }))

        expect(found.elsewhere).toEqual(['Not recommended: “The usual” holds it back'])
    })

    it('says which rule found no room, which silences those after it', () => {
        const passed = [{ ruleId: 'mine', reason: 'too_much' as const, by: 'higher' }]

        const found = row(release({}, { places: places({ passed }) }))

        expect(found.elsewhere).toEqual([
            'Not recommended: the conditions together take too much, from “Big versions” on'
        ])
    })

    it.each([
        ['not_offered', 'its button is not offered'],
        ['not_judged', 'the condition of its button cannot be judged'],
        ['too_much', 'the conditions together take too much']
    ] as const)('says that nothing stands in the way but the button itself (%s)', (reason, words) => {
        const passed = [{ ruleId: 'mine', reason, by: null }]

        const found = row(release({}, { places: places({ offered: ['ota'], passed }) }))

        expect(found.elsewhere).toEqual([`Not recommended: ${words}`])
    })

    it('says which rule has its way where a higher one recommends something else', () => {
        const passed = [{ ruleId: 'mine', reason: 'outranked' as const, by: 'higher' }]
        const made = table(
            release(
                { higher: judged('matched') },
                {
                    recommended: all.map((environment) => ({ environment, actionId: 'deploy' })),
                    places: places({ recommendedBy: 'higher', passed })
                }
            )
        )

        expect(made.rows[0]?.cells[0]).toEqual([marked('passed')])
        expect(made.rows[0]?.elsewhere).toEqual(['Recommends Deploy, by “Big versions”'])
        expect(made.clash).toEqual({
            tag: 'mobile-v1.0.0',
            mine: 'Build',
            rule: 'Big versions',
            theirs: 'Deploy',
            mineWins: false
        })
    })

    it('says so too where this rule is the higher of two', () => {
        const passed = [{ ruleId: 'lower', reason: 'outranked' as const, by: 'mine' }]

        const made = table(
            release(
                { lower: judged('matched') },
                { ...recommending('native', 'mine'), places: places({ recommendedBy: 'mine', passed }) }
            )
        )

        expect(made.clash).toMatchObject({ rule: 'The usual', theirs: 'Publish', mineWins: true })
        expect(made.rows[0]?.elsewhere).toEqual([])
    })

    it('says in which environment, where the others recommend nothing', () => {
        const found = row(
            release({ mine: judged('not_matched') }, recommending('deploy', 'higher', ['staging']))
        )

        expect(found.elsewhere).toEqual(['Recommends Deploy, by “Big versions” in Staging'])
    })

    it('calls a rule as the draft does, not as the copy the server was sent', () => {
        const nameless = { ...document, rules: [rule('higher', '', { recommend: 'deploy' }), mine, lower] }

        const found = row(
            release({ mine: judged('not_matched') }, recommending('deploy', 'higher')),
            nameless
        )

        expect(found.elsewhere).toEqual(['Recommends Deploy, by “higher”'])
    })

    it.each([
        [judged('not_matched'), ['The condition is not met.']],
        [[], ['This rule does not look at this release.']]
    ])('leaves the buttons as usual, and says why', (said, why) => {
        const found = row(release({ mine: said }))

        expect(found.why).toEqual(why)
        expect(found.cells).toEqual([[usual], [usual], [usual]])
    })

    it('says of a calendar that cannot be read that the rule is not judged there', () => {
        const only = rule(
            'mine',
            'Patches',
            { warn: ['ota'] },
            { appliesTo: { environments: ['production'] } }
        )

        const found = row(release({ mine: [] }, { places: [place('staging')], unreadable: ['production'] }), {
            ...document,
            rules: [higher, only, lower]
        })

        expect(found.why).toEqual(['Not judged in Production: its calendar cannot be read.'])
        expect(found.cells).toEqual([[{ marks: [], state: 'unjudged' }]])
    })

    it.each([
        ['EXP-200', 'it reads something this release does not have. Test for that first.'],
        ['EXP-201', 'it divides by zero. Test the divisor first.'],
        ['EXP-203', 'it takes too much. Make it simpler.'],
        ['EXP-999', 'it fails for this release (EXP-999). Change it, then try again.']
    ])('keeps what it holds back where it cannot be judged (%s), and says why', (code, words) => {
        const found = row(release({ mine: judged('not_judged', all, { code, failed: 'when' }) }))

        expect(found.why).toEqual([`Could not be judged: ${words}`])
        expect(found.cells).toEqual([[usual], [marked('warn')], [marked('disable')]])
    })

    it.each([
        [
            'together',
            'the conditions together had taken all that one release may. This one may be fine: simplify the others.'
        ],
        [
            'release',
            'something in this release is too large to be read. Send less in it when the release is announced.'
        ]
    ] as const)('says when there was no room for want of what is not this rule (%s)', (limit, words) => {
        const found = row(release({ mine: judged('not_judged', all, { code: 'EXP-203', limit }) }))

        expect(found.why).toEqual([`Could not be judged: ${words}`])
    })

    it('says a button is not judged, not missing, where the rules together left no room for it', () => {
        // The server offers none of what a rule that found no room holds back or warns on.
        const released = release(
            { mine: judged('not_judged', all, { code: 'EXP-203', limit: 'together', failed: 'when' }) },
            { places: places({ offered: ['native'] }) }
        )

        const unjudged = [{ marks: [], state: 'unjudged' }]
        expect(row(released).cells).toEqual([[usual], unjudged, unjudged])
    })

    const reads = (then: Record<string, unknown>, when = 'environment.id == "production"', more = {}) => ({
        ...document,
        rules: [higher, { ...rule('mine', 'There', then, more), when }, lower]
    })
    const nowhere = judged('not_judged', [null], { code: 'EXP-200', failed: 'when' })
    const everywhere = [place('staging'), place('production'), place(null)]

    it('says nothing of a place that none of its buttons is in', () => {
        const said = [...judged('not_matched', ['staging']), ...judged('matched', ['production']), ...nowhere]
        const released = release({ mine: said }, { places: everywhere })

        expect(row(released, reads({ warn: ['ota'] })).why).toEqual([
            'The condition is not met in Staging. Met in Production.'
        ])
        // A rule that names no button is about every place.
        expect(row(released, reads({})).why[0]).toContain('actions without an environment')
    })

    it('says of a place without an environment that it is the environment that is missing', () => {
        const released = release({ mine: nowhere }, { places: everywhere })

        expect(row(released, reads({ warn: ['notify'] })).why).toEqual([
            'Not judged for actions without an environment: it reads the environment. Test for that first.'
        ])
        expect(row(released, reads({ warn: ['notify'] }, 'release.fields.x == 1')).why).toEqual([
            'Could not be judged: it reads something this release does not have. Test for that first.'
        ])
    })

    it('says so where every place it looks at has none of its buttons', () => {
        const only = { ...document, actions: [action('ota', 'Publish', ['staging'])] }
        const made = reads({ warn: ['ota'] }, 'true', { appliesTo: { environments: ['production'] } })

        const found = row(release({ mine: judged('matched', ['production']) }), {
            ...only,
            rules: made.rules
        })

        expect(found.why).toEqual(['Its buttons are in places this rule does not look at.'])
    })

    it('speaks of places where one the rule looks at cannot be read and none of its buttons is in it', () => {
        const only = { ...document, actions: [action('ota', 'Publish', ['staging'])] }
        const made = reads({ warn: ['ota'] }, 'true', { appliesTo: { environments: ['production'] } })
        const released = release({ mine: [] }, { places: [place('staging')], unreadable: ['production'] })

        const found = row(released, { ...only, rules: made.rules })

        expect(found.why).toEqual(['Its buttons are in places this rule does not look at.'])
    })

    it('says that the reason of a matched rule could not be written', () => {
        const found = row(release({ mine: judged('matched', all, { code: 'TPL-132', failed: 'reason' }) }))

        expect(found.why).toEqual([
            'Its reason could not be written (TPL-132), so a release page only says that the rule matched.'
        ])
    })

    afterEach(async () => {
        await i18n.changeLanguage('en')
    })

    it('says the places before the advice in Thai, with one place out of two', async () => {
        i18n.addResourceBundle('th', 'build', thBuild)
        await i18n.changeLanguage('th')
        const said = [
            ...judged('not_judged', ['staging'], { code: 'EXP-201' }),
            ...judged('matched', ['production'])
        ]
        const found = row(release({ mine: said }))

        expect(found.why).toEqual([
            'ตัดสินไม่ได้ใน Staging: เงื่อนไขหารด้วยศูนย์ ให้ตรวจตัวหารก่อน ตรงเงื่อนไขใน Production'
        ])
        await i18n.changeLanguage('en')
    })

    it('tells environments apart where they differ', () => {
        const said = [...judged('matched', ['staging']), ...judged('not_matched', ['production'])]
        const found = row(release({ mine: said }))

        expect(found.why).toEqual(['Met in Staging. The condition is not met in Production.'])
        expect(found.cells[1]).toEqual([
            { marks: ['warn'], places: 'Staging' },
            { marks: [], places: 'Production' }
        ])
    })

    it('says of a release that was never tried that nothing is known of it', () => {
        const made = table(release({}, { rules: null, places: undefined }))

        expect(made.rows[0]?.why).toEqual(['Not tried: the releases before it took all that one test may.'])
        expect(made.rows[0]?.cells.map((cell) => cell[0]?.state)).toEqual(['untried', 'untried', 'untried'])
    })

    it('has no table for a rule the document tried does not have', () => {
        expect(tableOf({ releases: [], warnings: [], document }, 'gone')).toBeUndefined()
    })
})
