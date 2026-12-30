// SPDX-License-Identifier: Apache-2.0
import {
    type Action,
    bindExport,
    EXPORT_VERSION,
    parseConfig,
    type Rule,
    readExport,
    SCHEMA_VERSION,
    UNRECORDED_RELEASE_FACTS
} from '@grantgate/config-model'
import { ROW_FIELDS } from '@grantgate/expression/rows'
import { describe, expect, it } from 'vitest'
import {
    type ActionRuleContext,
    actionAvailability,
    actionRuleVersion,
    evaluateActionRules,
    offeredEffects,
    ruleEffectsFor,
    tooLargeToRead
} from './action-rules.ts'
import { checkConfig, DEFAULT_GUARDRAILS } from './config-check.ts'
import type { IdGenerator } from './ports.ts'
import { releaseNamespace } from './release-card.ts'
import { matchReleaseType } from './release-type.ts'
import { versionSortKey } from './release-version.ts'
import { memoryReleases } from './releases.fixtures.ts'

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

describe('a release with a value too large to read', () => {
    const long = 'x'.repeat(64 * 1024 + 1)
    const holding = (release: object): ActionRuleContext => ({
        ...context,
        release: { ...context.release, ...release }
    })
    const words = (named: string) =>
        `Something in this release is too large for the conditions to be read: \`${named}\`.`
    const read = (named: string) => ({
        words: words(named),
        field: named,
        advice: 'Send less in it when the release is announced.'
    })

    it.each<[object, string]>([
        [{ tag: long }, 'release.tag'],
        [{ changes: [{ message: long }] }, 'release.changes.message'],
        [{ fields: { images: Array(1001).fill('x') } }, 'release.fields.images'],
        // What is under a custom field is the release's own: a key there may be anything at all.
        [{ fields: { payload: { 'someone@acme.test': long } } }, 'release.fields.payload']
    ])('is what the refusal of a button is laid on: %#', (release, named) => {
        expect(actionAvailability(action({ visibleWhen: 'true' }), holding(release))).toEqual({
            visible: false,
            reason: 'VISIBLE_WHEN',
            expressionError: 'EXP-203',
            tooLarge: read(named)
        })
    })

    it('is told of by each rule that could not be read for it', () => {
        const facts = holding({ fields: { images: Array(1001).fill('x') } })
        const gate = rule('gate', { disable: ['ship'] }, { when: 'false', name: 'Gate' })

        expect(effects([gate], 'ship', facts)).toMatchObject({
            visibility: 'disabled',
            reasons: [
                {
                    reason: `Rule could not be evaluated: Gate. ${words('release.fields.images')}`,
                    expressionError: 'EXP-203',
                    tooLarge: read('release.fields.images')
                }
            ]
        })
    })

    it.each([
        'actor.name',
        'project.name',
        'environment.variables.note',
        'event.actor.name',
        'event.run.requestedBy.name'
    ])('is named in neutral words, without advice, where it is `%s`', (path) => {
        expect(tooLargeToRead(path)).toEqual({
            words: `A value the conditions are given is too large for them to be read: \`${path}\`.`,
            field: path
        })
    })

    it('is not what a condition that makes too much of a value is laid on', () => {
        const facts = holding({ fields: { note: 'x'.repeat(20_000) } })
        const visibleWhen = 'release.tag.replace("", release.fields.note) == ""'

        expect(actionAvailability(action({ visibleWhen }), facts)).toEqual({
            visible: false,
            reason: 'VISIBLE_WHEN',
            expressionError: 'EXP-203'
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

    it('lets the first rule that recommends win, in each environment for itself', () => {
        const rules = [
            rule(
                'production',
                { recommend: 'rollback' },
                { appliesTo: { releaseTypes: [], environments: ['production'] } }
            ),
            rule('broken', { recommend: 'notify' }, { when: 'release.fields.missing' }),
            rule('unmatched', { recommend: 'notify' }, { when: 'false' }),
            rule('everywhere', { recommend: 'ship' }),
            rule('later', { recommend: 'rollback' })
        ]
        const at = (id: string) =>
            evaluateActionRules(rules, { ...context, environment: { id } }).recommendedActionId

        expect(at('staging')).toBe('ship')
        expect(at('production')).toBe('rollback')
    })

    it('recommends nothing where the first such action is not offered: no later rule takes its place', () => {
        const rules = [rule('first', { recommend: 'ship' }), rule('second', { recommend: 'rollback' })]
        const offered = (list: Rule[], facts: ActionRuleContext, id: string) =>
            offeredEffects({ ...action(), id }, facts, evaluateActionRules(list, facts))
        const stopped = [...rules, rule('stop', { disable: ['ship'] })]
        const elsewhere = { ...context, environment: { id: 'production' } }

        expect(offered(stopped, context, 'ship')).toBeUndefined()
        expect(offered(stopped, context, 'rollback')).toMatchObject({ recommended: false })
        // The action is not available in production, and the second rule's is still not the recommended one.
        expect(offered(rules, elsewhere, 'ship')).toBeUndefined()
        expect(evaluateActionRules(rules, elsewhere).recommendedActionId).toBe('ship')
    })

    it('has a row for no fact of a release that Grant does not record', () => {
        // What stands under an unrecorded fact too, as `deployments.<id>.status` does (condition-nulls.ts).
        const unrecorded = Object.keys(ROW_FIELDS).filter((field) => {
            const [namespace, ...steps] = field.split('.')

            return (
                namespace === 'release' &&
                steps.some((_, at) => UNRECORDED_RELEASE_FACTS.has(steps.slice(0, at + 1).join('.')))
            )
        })

        expect(unrecorded).toEqual([])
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

    it.each([
        ['{{ release.fields.missing }}', undefined],
        ['{{ actor.email }}', expect.stringMatching(/^TPL-\d+$/)],
        ['x'.repeat(301), 'TPL-132']
    ])(
        'falls back to a useful reason without discarding the matched rule, and says what failed',
        (reason, failed) => {
            const said = effects([rule('warn', { warn: ['ship'] }, { reason })])

            expect(said).toMatchObject({ visibility: 'warned', reasons: [{ reason: 'Rule "warn" matched' }] })
            expect(said.reasons[0]?.reasonError).toEqual(failed)
        }
    )
})

describe('recommendations from an imported project', () => {
    it('preserves missing components as null and exposes known components as CEL integers', () => {
        const version = {
            raw: '2.3',
            scheme: 'calver',
            major: 2,
            minor: 3,
            patch: null,
            prerelease: null,
            build: null
        } as const
        expect(actionRuleVersion(version)).toEqual({ ...version, major: 2n, minor: 3n })
    })

    it('recommends native at patch zero and the update action at later patches', async () => {
        const envelope = JSON.parse(
            JSON.stringify({
                kind: 'grant.project',
                exportVersion: EXPORT_VERSION,
                grantVersion: '0.1.0',
                document: {
                    schemaVersion: SCHEMA_VERSION,
                    project: { slug: 'mobile', name: 'Mobile' },
                    environments: [{ id: 'staging', name: 'Staging' }],
                    releaseTypes: [
                        {
                            id: 'mobile',
                            name: 'Mobile',
                            detection: { sources: [{ kind: 'api' }] },
                            matching: { tagPattern: { value: 'v*' } }
                        }
                    ],
                    actions: ['native', 'update'].map((id) => ({
                        id,
                        label: id,
                        availability: { releaseTypes: ['mobile'], environments: ['staging'] },
                        executor: { kind: 'manual.checklist' }
                    })),
                    rules: [
                        rule(
                            'native-at-zero',
                            { recommend: 'native' },
                            {
                                when: 'release.version.patch == 0',
                                appliesTo: { releaseTypes: ['mobile'], environments: ['staging'] }
                            }
                        ),
                        rule(
                            'update-after-zero',
                            { recommend: 'update' },
                            {
                                when: 'release.version.patch != 0',
                                appliesTo: { releaseTypes: ['mobile'], environments: ['staging'] }
                            }
                        )
                    ]
                }
            })
        )
        const bound = bindExport(readExport(envelope), {})
        expect(bound.issues).toEqual([])
        const { config, issues } = parseConfig(bound.document)
        expect(issues).toEqual([])
        if (!config) throw new Error('Imported configuration is missing')
        expect(
            checkConfig(bound.document, { connections: new Map(), guardrails: DEFAULT_GUARDRAILS }).errors
        ).toEqual([])

        const releases = memoryReleases()
        let nextId = 0
        const ids: IdGenerator = {
            next: () => `00000000-0000-7000-8000-${String(++nextId).padStart(12, '0')}`
        }

        for (const [tag, expected] of [
            ['v2.3.0', 'native'],
            ['v2.3.1', 'update']
        ] as const) {
            const matched = matchReleaseType(config.releaseTypes, { tag, source: { kind: 'api' } })
            if (!matched.ok) throw new Error(`Imported release type did not match ${tag}: ${matched.reason}`)
            const created = await releases.createRelease(
                {
                    id: ids.next(),
                    orgId: 'org',
                    projectId: config.project.slug,
                    releaseTypeId: matched.type.id,
                    tag,
                    version: matched.version,
                    versionSort: versionSortKey(matched.version, context.now),
                    commitSha: null,
                    ref: null,
                    url: null,
                    status: 'ready',
                    source: 'api',
                    fields: {},
                    revision: 1,
                    configRevisionId: 'published',
                    announcedBy: 'token:test',
                    readyAt: context.now,
                    createdAt: context.now
                },
                { events: [], jobs: [] }
            )
            if (!created.created) throw new Error(`Could not create fixture release for ${tag}`)
            const release = releaseNamespace(created.release, config, [])
            const facts: ActionRuleContext = {
                ...context,
                project: config.project,
                release: { ...release, version: actionRuleVersion(release.version) }
            }
            const result = evaluateActionRules(config.rules, facts)
            expect(result.recommendedActionId).toBe(expected)
            expect(
                result.applied.map(({ ruleId, expressionError }) => ({ ruleId, expressionError }))
            ).toEqual(
                [expected === 'native' ? 'native-at-zero' : 'update-after-zero'].map((ruleId) => ({
                    ruleId,
                    expressionError: undefined
                }))
            )
            expect(
                config.actions
                    .filter(
                        (action) =>
                            actionAvailability(action, facts).visible &&
                            ruleEffectsFor(result, action.id).recommended
                    )
                    .map(({ id }) => id)
            ).toEqual([expected])
            expect(
                evaluateActionRules(config.rules, { ...facts, environment: { id: 'other' } })
                    .recommendedActionId
            ).toBeNull()
        }
    })
})
