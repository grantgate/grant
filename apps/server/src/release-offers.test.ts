// SPDX-License-Identifier: Apache-2.0
// What a release offers whoever asks: the places, the actions in them and what refuses everyone.

import { parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { type ReleaseRecord, releaseButtons } from '@grantgate/core'
import type { ProjectRow } from '@grantgate/db'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it, vi } from 'vitest'
import { releaseOffers } from './release-offers.ts'
import { budget, COSTLY } from './work-budget.fixtures.ts'

vi.mock('@grantgate/core', async (original) =>
    (await import('./work-budget.fixtures.ts')).budgetedCore(original)
)

/** A Monday. */
const NOW = new Date('2026-01-05T09:30:00Z')
const release = {
    id: '0193d1f2-0000-7000-8000-0000000000e1',
    releaseTypeId: 'web',
    tag: 'v1.2.0',
    version: { scheme: 'semver', raw: '1.2.0', major: 1, minor: 2, patch: 0, prerelease: [], build: [] },
    commitSha: null,
    ref: null,
    url: null,
    status: 'ready',
    source: 'api',
    fields: {},
    revision: 1,
    createdAt: NOW,
    supersededBy: null,
    authors: [],
    changes: [],
    changesCount: 0,
    buildUrl: null
} as unknown as ReleaseRecord
const project = { id: '0193d1f2-0000-7000-8000-0000000000b1', slug: 'web', name: 'Web' } as ProjectRow

const action = (id: string, environments: string[], visibleWhen?: string) => ({
    id,
    label: id[0]?.toUpperCase() + id.slice(1),
    availability: { releaseTypes: ['web'], environments, ...(visibleWhen && { visibleWhen }) },
    executor: { kind: 'manual.checklist' },
    ...(environments.length === 0 && { lock: { scope: 'release' } })
})
const rule = (id: string, outcomes: object, when = 'true') => ({
    id,
    name: id,
    when,
    // biome-ignore lint/suspicious/noThenProperty: Canonical config field; a rule is not a promise.
    then: outcomes,
    reason: `Reason of ${id}`
})
const weekly = { freeze: [{ id: 'w', reason: 'Weekly', cron: '0 9 * * MON', duration: '1h' }] }

function configOf({
    actions = [action('ship', ['staging', 'production'])] as object[],
    rules = [] as object[],
    policies = {}
}) {
    const { config, issues } = parseConfig({
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        environments: [
            { id: 'production', name: 'Production', order: 2, policies },
            { id: 'staging', name: 'Staging', order: 1, policies }
        ],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ],
        actions,
        rules
    })
    if (!config) throw new Error(JSON.stringify(issues))
    return config
}

const offers = (document: Parameters<typeof configOf>[0], calendarNow = NOW) =>
    releaseOffers({ deploymentRuns: [], release, config: configOf(document), project, now: NOW, calendarNow })

const found = (answered: ReturnType<typeof offers>, environment: string, id: string) => {
    const place = answered.places.find((each) => each.environment?.id === environment)
    const judged = place?.actions.find(({ offer }) => offer.id === id)
    if (!judged) throw new Error(`${id} is not offered in ${environment}`)
    return judged
}

const ids = (answered: ReturnType<typeof offers>) =>
    answered.places.map(({ environment, actions }) => [
        environment?.id ?? null,
        actions.map(({ offer }) => offer.id)
    ])

describe('what a release offers whoever asks', () => {
    it('offers what a card of the release offers, the recommended first, and tells which are hidden', () => {
        const document = {
            actions: [
                action('audit', ['staging']),
                action('notify', ['staging', 'production']),
                action('native', ['staging']),
                action('later', ['staging'], 'false'),
                action('tag', [])
            ],
            rules: [
                rule('best', { recommend: 'notify' }),
                rule('off', { disable: ['audit'] }),
                rule('gone', { hide: ['native'] })
            ]
        }

        const answered = offers(document)

        expect(ids(answered)).toEqual([
            ['staging', ['notify', 'audit', 'native']],
            ['production', ['notify']],
            [null, ['tag']]
        ])
        const card = releaseButtons({
            deploymentRuns: [],
            release,
            config: configOf(document),
            project,
            now: NOW,
            revision: 1
        })
        for (const { environment, actions } of answered.places) {
            expect(
                actions.filter(({ refused }) => !refused).map(({ offer }) => [offer.id, offer.recommended])
            ).toEqual(
                card.auto
                    .filter(({ payload }) => payload?.environmentId === environment?.id)
                    .map(({ payload, recommended }) => [payload?.actionId, recommended])
            )
        }
        expect(found(answered, 'staging', 'notify').offer.recommendReason).toBe('Reason of best')
        expect(found(answered, 'staging', 'native').offer.hidden).toBe(true)
        expect(found(answered, 'staging', 'audit').offer).not.toHaveProperty('hidden')
    })

    it('offers an action whose own condition cannot be evaluated, refused with why', () => {
        const answered = offers({
            actions: [action('ship', ['staging'], 'has(release.commit.message)')],
            rules: [rule('best', { recommend: 'ship' })]
        })

        const { offer, refused } = found(answered, 'staging', 'ship')

        expect(offer.recommended).toBe(false)
        expect(refused).toEqual({
            code: 'run.unavailable',
            title: 'Action unavailable',
            detail: 'The condition of this action is broken: for this release it could not be evaluated, or did not give true or false (EXP-200). A project builder has to correct it and publish.',
            words: { id: 'run.unavailable.broken', params: { code: 'EXP-200' } }
        })
    })

    it.each([
        ['a rule', { rules: [rule('off', { disable: ['ship'] }, `!(${COSTLY}) && environment.id != ""`)] }],
        [
            'the action’s own condition',
            {
                actions: [action('ship', ['staging', 'production'], `${COSTLY} && environment.id != ""`)]
            }
        ]
    ])('shows nothing that %s found no room to judge, and says so', (_, document) => {
        budget.units = 1500

        const answered = offers(document)

        expect(ids(answered)).toEqual([
            ['staging', ['ship']],
            ['production', []]
        ])
        expect(found(answered, 'staging', 'ship').refused).toBeNull()
        expect(answered.incomplete).toContain('Some actions are not shown')
    })

    it('says that a recommendation may be missing where its rule found no room', () => {
        budget.units = 1500

        const answered = offers({
            rules: [
                rule('first', { warn: ['ship'] }, `!(${COSTLY})`),
                rule('best', { recommend: 'ship' }, `${COSTLY} && true`)
            ]
        })

        expect(ids(answered)).toEqual([
            ['staging', ['ship']],
            ['production', ['ship']]
        ])
        expect(found(answered, 'staging', 'ship').offer.recommended).toBe(false)
        expect(answered.incomplete).toContain('A recommendation may be missing')
    })

    it('says why a condition could not be read where a value of the release is too large', () => {
        const fields = { images: Array(1001).fill('x') }

        const answered = releaseOffers({
            deploymentRuns: [],
            release: { ...release, fields },
            config: configOf({ actions: [action('ship', ['staging'], 'true')] }),
            project,
            now: NOW,
            calendarNow: NOW
        })

        const judged = found(answered, 'staging', 'ship')
        expect(judged.refused).toMatchObject({ code: 'run.unavailable' })
        expect(judged.tooLarge?.words).toContain('`release.fields.images`')
    })

    it('reads the calendars at the time given for them', () => {
        const window = {
            id: 'f',
            reason: 'Later',
            start: '2026-01-06T00:00:00Z',
            end: '2026-01-07T00:00:00Z'
        }

        const answered = offers({ policies: { freezeDates: [window] } }, new Date('2026-01-06T12:00:00Z'))

        expect(found(answered, 'staging', 'ship').refused).toMatchObject({
            code: 'run.freeze_active',
            freezeEndsAt: '2026-01-07T00:00:00.000Z'
        })
    })

    it('says that a calendar cannot be read only where something would run there', () => {
        const answered = offers(
            { actions: [action('ship', ['staging'])], policies: weekly },
            new Date('0000-06-01T00:00:00Z')
        )

        expect(answered.places).toMatchObject([
            { environment: { id: 'staging' }, blocked: { code: 'run.policy_unavailable' }, actions: [] },
            { environment: { id: 'production' }, blocked: null, actions: [] }
        ])
    })
})

describe('the words beside each refusal', () => {
    const images = { ...release, fields: { images: Array(1001).fill('x') } }
    const refused = (document: Parameters<typeof configOf>[0], more: object = {}) => {
        const answered = releaseOffers({
            deploymentRuns: [],
            release,
            config: configOf({ actions: [action('ship', ['staging'])], ...document }),
            project,
            now: NOW,
            calendarNow: NOW,
            ...more
        })

        return answered.places[0]?.blocked ?? found(answered, 'staging', 'ship').refused
    }
    const nightShift = { businessHours: { days: {}, outside: 'block' } }
    const badDate = new Date('0000-06-01T00:00:00Z')

    it.each([
        ['outside business hours', { policies: nightShift }, {}, 'run.freeze_active.outside_hours'],
        ['frozen', { policies: weekly }, {}, 'run.freeze_active.frozen'],
        ['a rule', { rules: [rule('off', { disable: ['ship'] })] }, {}, 'run.rule_blocked.ask'],
        [
            'a rule of a draft',
            { rules: [rule('off', { disable: ['ship'] })] },
            { draft: true },
            'run.rule_blocked.draft'
        ],
        [
            'a rule that a large release keeps from being read',
            { rules: [rule('off', { disable: ['ship'] })] },
            { release: images },
            'run.rule_blocked.too_large_release'
        ],
        [
            'a condition that a large release keeps from being read',
            { actions: [action('ship', ['staging'], 'true')] },
            { release: images },
            'run.unavailable.too_large_release'
        ],
        [
            'a condition of a draft that is broken',
            { actions: [action('ship', ['staging'], 'has(release.commit.message)')] },
            { draft: true },
            'run.unavailable.broken_draft'
        ],
        ['a calendar', { policies: weekly }, { calendarNow: badDate }, 'run.policy_unavailable.ask'],
        [
            'a freeze of a draft that cannot be read',
            { policies: weekly },
            { calendarNow: badDate, draft: true },
            'run.policy_unavailable.draft_items'
        ]
    ])('names what is said of %s, with nothing the English does not hold', (_, document, more, id) => {
        const answer = refused(document, more)

        expect(answer?.words?.id).toBe(id)
        expect(untold(answer ?? {})).toEqual([])
        if (answer && 'reasons' in answer) {
            expect(answer.reasons.flatMap((reason) => (reason.words ? untold(reason) : []))).toEqual([])
        }
    })

    it('names what Grant says of a rule that cannot be evaluated, but no writer’s reason', () => {
        const answer = refused({
            rules: [
                rule('broken', { disable: ['ship'] }, 'has(release.commit.message)'),
                rule('off', { disable: ['ship'] })
            ]
        })

        expect(answer).toMatchObject({
            reasons: [
                { words: { id: 'rule.unevaluable.plain', params: { name: 'broken' } } },
                { reason: 'Reason of off' }
            ]
        })
        expect(JSON.stringify(answer)).not.toContain('rule.matched')
    })

    it('sends no words for a reason that had a credential taken out of it', () => {
        const name = `grant_ci_${'a1'.repeat(16)}`
        const answer = refused({
            rules: [{ ...rule('broken', { disable: ['ship'] }, 'has(release.commit.message)'), name }]
        })

        expect(JSON.stringify(answer)).not.toContain(name)
    })
})
