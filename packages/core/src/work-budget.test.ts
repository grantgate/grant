// SPDX-License-Identifier: Apache-2.0
// What the conditions of one unit of work may take together: where it is spent, each is answered as one that
// could not be evaluated, and says why.

import { parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { actionAvailability, evaluateActionRules, TOO_MUCH_TOGETHER } from './action-rules.ts'
import { releaseButtons, releasePlaces } from './release-actions.ts'
import { routeEvent } from './release-card.ts'
import { release } from './run-card.fixtures.ts'
import { validateRunInputs } from './run-inputs.ts'
import { newWorkBudget } from './work-budget.ts'

const NOW = new Date('2026-12-14T10:00:00Z')
const CHAT = '0193f2c4-0000-7000-8000-00000000c4a7'
const HOLDS = 'release.tag.startsWith("v")'
const project = { id: '0193d1f2-0000-7000-8000-0000000000b1', slug: 'web', name: 'Web' }

const { config: parsed } = parseConfig({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web' },
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ],
    actions: [
        {
            id: 'ship',
            label: 'Ship',
            availability: { releaseTypes: ['web'], environments: ['staging'], visibleWhen: HOLDS },
            executor: { kind: 'manual.checklist', config: {} },
            result: { mode: 'manual' },
            inputs: [
                { key: 'note', label: 'Note', type: 'text', validation: { pattern: 'ok.*' } },
                { key: 'why', label: 'Why', type: 'text', visibleWhen: 'inputs.note == "ok"' }
            ]
        }
    ],
    rules: [
        {
            id: 'careful',
            name: 'Careful',
            when: HOLDS,
            // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
            then: { hide: ['ship'], warn: ['ship'] },
            reason: 'Careful'
        }
    ],
    channels: [{ id: 'chat', kind: 'google_chat', connection: CHAT, target: 'spaces/AAAA' }],
    routing: [{ id: 'all', when: 'event.status == "ready"', channels: ['chat'] }]
})
const config = parsed as NonNullable<typeof parsed>
const action = config.actions[0] as (typeof config.actions)[number]
const judged = { release: release(), config, project, now: NOW, deploymentRuns: [] }
const context = () => {
    const [place] = releasePlaces(judged)

    return (place as NonNullable<typeof place>).context
}
const none = () => newWorkBudget(0)

describe('where the budget of a unit of work is spent', () => {
    it('hides an action whose condition it has no room for, and says why', () => {
        expect(actionAvailability(action, context())).toEqual({ visible: true })
        expect(actionAvailability(action, context(), { work: none() })).toEqual({
            visible: false,
            reason: 'VISIBLE_WHEN',
            expressionError: 'EXP-203',
            detail: TOO_MUCH_TOGETHER
        })
    })

    it('fails a rule closed, and says why', () => {
        const { applied } = evaluateActionRules(config.rules, context(), { work: none() })

        expect(applied).toMatchObject([
            {
                ruleId: 'careful',
                expressionError: 'EXP-203',
                reason: `Rule could not be evaluated: Careful. ${TOO_MUCH_TOGETHER}`,
                outcomes: { disable: ['ship'], hide: [], warn: ['ship'] }
            }
        ])
    })

    it('offers no button, whether it was spent on the places or given to the buttons', () => {
        // Without the rule, which hides the action however much there is left.
        const free = { ...judged, config: { ...config, rules: [] }, revision: 1 }

        expect(releaseButtons(free).auto).toHaveLength(1)
        expect(releaseButtons({ ...free, work: none() }).auto).toEqual([])
    })

    it('is one for the places of a release and what is asked of them afterwards', () => {
        const work = newWorkBudget()
        const places = releasePlaces({ ...judged, work })
        const after = work.left

        releaseButtons({ ...judged, revision: 1, places })
        expect(after).toBeLessThan(newWorkBudget().left)
        expect(work.left).toBeLessThan(after)
    })

    it('recommends nothing where the rule that would say finds no room, whatever a later one kept', () => {
        const [staging] = config.environments as [(typeof config.environments)[number]]
        const recommending = (id: string, when: string, recommend: string) => ({
            ...(config.rules[0] as (typeof config.rules)[number]),
            id,
            when,
            // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
            then: { hide: [], disable: [], warn: [], requireApproval: [], recommend }
        })
        const costly = `environment.id != "" && [${Array.from({ length: 100 }, (_, n) => n)}].all(n, n >= 0)`
        const both = {
            ...config,
            environments: [staging, { ...staging, id: 'production', order: 1 }],
            rules: [recommending('first', costly, 'ship'), recommending('second', 'true', 'other')]
        }
        const places = releasePlaces({ ...judged, config: both, work: newWorkBudget(1500) })

        // At the second place the first rule finds no room; what the second answered at the first is still had.
        expect(places.map(({ rules }) => rules.recommendedActionId)).toEqual(['ship', null])
        expect(places.map(({ rules }) => [rules.recommendedBy, rules.silencedBy])).toEqual([
            ['first', undefined],
            [undefined, 'first']
        ])
    })

    it('does not search a value by its pattern, nor take a condition of an input for hiding it', () => {
        const given = context()
        const refused = (key: string, message: string) => ({
            ok: false,
            issues: [{ pointer: `/inputs/${key}`, message: expect.stringContaining(message) }]
        })

        // Too little for the compile of the pattern, which spends all of it.
        const little = newWorkBudget(1000)
        expect(validateRunInputs(action.inputs, { note: 'ok' }, given, little)).toMatchObject(
            refused('note', 'was not checked')
        )
        expect(little.left).toBeLessThan(0)
        // However long the words of the refusal are, and a message is cut in its middle past 200 characters.
        for (const work of [none(), { ...none(), why: 'too much together, '.repeat(20) }]) {
            expect(validateRunInputs(action.inputs, {}, given, work)).toMatchObject({
                ...refused('why', 'whether this input is shown'),
                untold: true
            })
        }
        expect(validateRunInputs(action.inputs, { note: 'ok' }, given).ok).toBe(true)
    })

    it('charges the compile of a pattern that inputs share once, and no share of what is kept', () => {
        const [note] = action.inputs as [(typeof action.inputs)[number], ...typeof action.inputs]
        // Compiling it takes some 14,000 units, and a check of a config asks half a million, for what it holds.
        const pattern = '[a-z]{1000}|ok'
        const inputs = ['first', 'second', 'third'].map((key) => ({
            ...note,
            key,
            validation: { ...note.validation, pattern }
        }))
        const spent = (keys: string[], work = newWorkBudget()) => {
            const all = newWorkBudget().left
            const values = Object.fromEntries(keys.map((key) => [key, 'ok']))

            expect(validateRunInputs(inputs, values, context(), work).ok).toBe(true)

            return all - work.left
        }
        const one = spent(['first'])
        const three = spent(['first', 'second', 'third'])

        expect(one).toBeLessThan(50_000)
        // The two more are searched, and not compiled.
        expect(three - one).toBeLessThan(one / 2)

        // Past what can all stay compiled, it may have to be compiled again.
        const crowded = newWorkBudget()
        crowded.share = 1
        expect(spent(['first', 'second', 'third'], crowded)).toBeGreaterThan(2 * one)
    })

    it('leaves a route out as one that could not be evaluated', () => {
        const event = { event: { type: 'release.ready', status: 'ready' } }

        expect(routeEvent(config, event).channels).toHaveLength(1)
        expect(routeEvent(config, event, undefined, none())).toMatchObject({
            channels: [],
            failed: [{ routeId: 'all', code: 'EXP-203', together: true }]
        })
    })
})
