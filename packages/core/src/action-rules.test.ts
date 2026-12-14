// SPDX-License-Identifier: Apache-2.0
import { type Action, parseConfig, type Rule, SCHEMA_VERSION } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import {
    type ActionRuleContext,
    actionAvailability,
    evaluateActionRules,
    ruleEffectsFor
} from './action-rules.ts'

const context: ActionRuleContext = {
    project: { slug: 'web', vars: { ON_CALL: 'yes' } },
    release: { type: 'web', status: 'ready', tag: 'v1.2.3', fields: {} },
    environment: { id: 'staging' },
    now: new Date('2026-12-14T10:00:00Z')
}

const action = (availability: Partial<Action['availability']> = {}): Action => {
    const parsed = parseConfig({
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
                availability: { releaseTypes: ['web'], environments: ['staging'], ...availability },
                executor: { kind: 'manual.checklist' }
            }
        ]
    })
    const configured = parsed.config?.actions[0]

    if (!configured) throw new Error(JSON.stringify(parsed.issues))

    return configured
}

const rule = (
    id: string,
    then: Partial<Rule['then']>,
    extra: Partial<Omit<Rule, 'id' | 'then'>> = {}
): Rule => ({
    id,
    name: id,
    appliesTo: { releaseTypes: [], environments: [] },
    when: 'true',
    reason: `${id} on {{ release.tag }}`,
    // biome-ignore lint/suspicious/noThenProperty: Canonical config field; a rule is not a promise.
    then: { warn: [], disable: [], hide: [], requireApproval: [], ...then },
    ...extra
})

const effects = (rules: Rule[], id = 'ship', facts = context) =>
    ruleEffectsFor(evaluateActionRules(rules, facts), id)

const notAvailable = { visible: false, reason: 'AVAILABILITY' }

describe('action availability', () => {
    it('requires an allowed release type, status and environment before evaluating CEL', () => {
        expect(actionAvailability(action(), context)).toEqual({ visible: true })
        const ship = action({ visibleWhen: 'release.fields.missing' })
        expect(
            actionAvailability(ship, { ...context, release: { ...context.release, type: 'mobile' } })
        ).toEqual(notAvailable)
        expect(
            actionAvailability(ship, { ...context, release: { ...context.release, status: 'building' } })
        ).toEqual(notAvailable)
        expect(actionAvailability(ship, { ...context, environment: { id: 'production' } })).toEqual(
            notAvailable
        )
        expect(actionAvailability(ship, { ...context, environment: null })).toEqual(notAvailable)
        expect(
            actionAvailability(action({ releaseStatuses: ['failed'] }), {
                ...context,
                release: { ...context.release, status: 'failed' }
            })
        ).toEqual({ visible: true })
    })

    it('allows an unbound action only without an environment', () => {
        const notify = { ...action(), availability: { ...action().availability, environments: [] } }
        expect(actionAvailability(notify, { ...context, environment: null })).toEqual({ visible: true })
        expect(actionAvailability(notify, context)).toEqual(notAvailable)
    })

    it('uses the action namespace for visibleWhen and hides on false or error', () => {
        const ship = action({
            visibleWhen: `action.id == 'ship' && action.label == 'Ship' && action.style == 'default' && action.executorKind == 'manual.checklist'`
        })
        expect(actionAvailability(ship, context)).toEqual({ visible: true })
        expect(actionAvailability(action({ visibleWhen: 'false' }), context)).toEqual({
            visible: false,
            reason: 'VISIBLE_WHEN'
        })
        expect(actionAvailability(action({ visibleWhen: 'release.fields.missing' }), context)).toEqual({
            visible: false,
            reason: 'VISIBLE_WHEN',
            expressionError: expect.stringMatching(/^EXP-/)
        })
    })
})

describe('project action rules', () => {
    it('scopes rules by release type and environment before evaluating their conditions', () => {
        const rules = [
            rule(
                'different-type',
                { hide: ['ship'] },
                {
                    when: 'release.fields.missing',
                    appliesTo: { releaseTypes: ['mobile'], environments: [] }
                }
            ),
            rule(
                'different-env',
                { disable: ['ship'] },
                {
                    when: 'release.fields.missing',
                    appliesTo: { releaseTypes: [], environments: ['production'] }
                }
            ),
            rule('not-matched', { hide: ['ship'] }, { when: 'false' }),
            rule(
                'matched',
                { warn: ['ship'] },
                {
                    when: `release.type == 'web' && environment.id == 'staging' && project.vars.ON_CALL == 'yes' && now == timestamp('2026-12-14T10:00:00Z')`,
                    appliesTo: { releaseTypes: ['web'], environments: ['staging'] }
                }
            )
        ]

        expect(effects(rules)).toMatchObject({ visibility: 'warned', reasons: [{ ruleId: 'matched' }] })
        expect(effects(rules, 'ship', { ...context, environment: null })).toMatchObject({
            visibility: 'available',
            reasons: []
        })
        expect(
            effects([rule('global', { warn: ['ship'] }, { when: 'environment == null' })], 'ship', {
                ...context,
                environment: null
            })
        ).toMatchObject({ visibility: 'warned' })
    })

    it('keeps only the first matching recommendation and every applicable reason in document order', () => {
        const rules = evaluateActionRules(
            [
                rule('no-recommendation', { warn: ['ship'] }),
                rule('first', { recommend: 'ship' }),
                rule('second', { recommend: 'rollback', warn: ['ship'] })
            ],
            context
        )

        expect(rules.recommendedActionId).toBe('ship')
        expect(ruleEffectsFor(rules, 'ship')).toMatchObject({ visibility: 'warned', recommended: true })
        expect(ruleEffectsFor(rules, 'ship').reasons.map(({ reason }) => reason)).toEqual([
            'no-recommendation on v1.2.3',
            'first on v1.2.3',
            'second on v1.2.3'
        ])
        expect(ruleEffectsFor(rules, 'rollback')).toMatchObject({
            visibility: 'available',
            recommended: false
        })
    })

    it('takes the strongest visibility restriction without losing approval or reasons', () => {
        const rules = [
            rule('hide', { hide: ['ship'] }),
            rule('disable', { disable: ['ship', 'rollback'] }),
            rule('warn', { warn: ['ship', 'rollback'] }),
            rule('approval', { requireApproval: ['ship', 'notify'] })
        ]
        expect(effects(rules)).toMatchObject({ visibility: 'hidden', requiresApproval: true })
        expect(effects(rules).reasons.map(({ ruleId }) => ruleId)).toEqual([
            'hide',
            'disable',
            'warn',
            'approval'
        ])
        expect(effects(rules, 'rollback')).toMatchObject({ visibility: 'disabled', requiresApproval: false })
        expect(effects(rules, 'notify')).toMatchObject({ visibility: 'available', requiresApproval: true })
        expect(effects(rules, 'other').reasons).toEqual([])
    })

    it.each(['release.fields.missing', '"not a boolean"', 'actor.email == "staff@example.test"'])(
        'keeps restrictive outcomes but no recommendation when %s cannot be evaluated',
        (when) => {
            const rules = evaluateActionRules(
                [
                    rule(
                        'broken',
                        {
                            hide: ['ship'],
                            disable: ['rollback'],
                            warn: ['notify'],
                            requireApproval: ['verify'],
                            recommend: 'blocked'
                        },
                        { when, name: 'Check release' }
                    ),
                    rule('healthy', { recommend: 'healthy' })
                ],
                context
            )

            expect(rules.recommendedActionId).toBe('healthy')
            expect(ruleEffectsFor(rules, 'ship')).toMatchObject({
                visibility: 'disabled',
                reasons: [
                    {
                        ruleId: 'broken',
                        reason: 'Rule could not be evaluated: Check release',
                        expressionError: expect.stringMatching(/^EXP-/)
                    }
                ]
            })
            expect(ruleEffectsFor(rules, 'rollback').visibility).toBe('disabled')
            expect(ruleEffectsFor(rules, 'notify').visibility).toBe('warned')
            expect(ruleEffectsFor(rules, 'verify').requiresApproval).toBe(true)
            expect(ruleEffectsFor(rules, 'blocked').reasons).toEqual([])
        }
    )

    it('renders reason dates in the project time zone', () => {
        const rules = [
            rule('time', { warn: ['ship'] }, { reason: "Built at {{ release.createdAt | date('time') }}" })
        ]
        const facts = { ...context, release: { ...context.release, createdAt: context.now } }

        expect(effects(rules, 'ship', facts).reasons[0]?.reason).toBe('Built at 10:00')
        expect(
            effects(rules, 'ship', { ...facts, project: { ...facts.project, timezone: 'Asia/Bangkok' } })
                .reasons[0]?.reason
        ).toBe('Built at 17:00')
    })

    it.each(['{{ release.fields.missing }}', '{{ actor.email }}', 'x'.repeat(301)])(
        'falls back to a useful reason without discarding the matched rule',
        (reason) => {
            expect(effects([rule('warn', { warn: ['ship'] }, { reason })])).toMatchObject({
                visibility: 'warned',
                reasons: [{ reason: 'Rule "warn" matched' }]
            })
        }
    )
})
