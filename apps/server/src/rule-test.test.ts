// SPDX-License-Identifier: Apache-2.0
// POST /api/v1/projects/{project}/rules/test on SQLite: what the rules of a draft say of a project's releases.

import { type ProjectConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { parseVersion, versionSortKey } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { z } from 'zod'
import { asIfSent } from './rate-limit.fixtures.ts'
import type { releaseActionsAnswer } from './release-action-routes.docs.ts'
import type { rulesTested } from './rule-test.docs.ts'
import type { RuleTestOptions } from './rule-test.ts'
import {
    appFor,
    BASE,
    clock,
    grant,
    ids,
    orgId,
    person,
    projectId,
    publish,
    releaseId,
    requester,
    requestTime,
    rev,
    rows,
    setUp,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import { budget, COSTLY } from './work-budget.fixtures.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

vi.mock('@grantgate/core', async (original) =>
    (await import('./work-budget.fixtures.ts')).budgetedCore(original)
)

type Tested = z.infer<typeof rulesTested>
type Actions = z.infer<typeof releaseActionsAnswer>

const production = { id: 'production', name: 'Production' }
const action = (id: string) => ({
    id,
    label: id,
    availability: { releaseTypes: ['web'], environments: ['staging', 'production'] },
    executor: { kind: 'manual.checklist' }
})
const rule = (id: string, outcomes: object, when = 'true', more: object = {}) => ({
    id,
    name: id,
    when,
    // biome-ignore lint/suspicious/noThenProperty: Canonical config field; a rule is not a promise.
    then: outcomes,
    reason: `Reason of ${id}`,
    ...more
})
/** A published configuration with two environments, two actions and these rules. */
const configured = (rules: object[]) =>
    publish({ environments: [production], actions: [action('native')], rules })

beforeEach(async () => {
    await setUp()
    await configured([])
})
afterEach(tearDown)

const build = (overrides: Partial<RuleTestOptions['store']> = {}) =>
    appFor({
        ruleTest: { store: { ...store, ...overrides }, roles: store, clock },
        releaseActions: { store, clock }
    })

async function tried(
    body: unknown = {},
    { by = requester as string | null, app = build(), project = 'web', headers = {} } = {}
) {
    const response = await app.request(`${BASE}/api/v1/projects/${project}/rules/test`, {
        method: 'POST',
        headers: {
            origin: BASE,
            'content-type': 'application/json',
            ...(by && { cookie: `__Host-grant_session=${by}` }),
            ...headers
        },
        body: typeof body === 'string' ? body : JSON.stringify(body)
    })
    const answered = (await response.json()) as Tested & { code?: string; errors?: { code: string }[] }
    return { http: response.status, headers: response.headers, body: answered }
}

const published = async () => (await store.getPublished(projectId))?.document as ProjectConfig

/** The published document with these rules, as a builder would send it unsaved. */
async function withRules(rules: object[]) {
    return { ...structuredClone(await published()), rules }
}

/** Opens a draft of the published document with these rules. */
async function draft(rules: object[]) {
    const id = ids.next()
    const document = await withRules(rules)
    const written = { id, orgId, projectId, baseRevisionId: rev, document, schemaVersion: SCHEMA_VERSION }
    await store.openDraft({ ...written, authorId: requester, now: requestTime })
    return id
}

async function announced(tag: string, after: number, releaseTypeId = 'web', fields = {}) {
    const id = ids.next()
    const version = parseVersion(tag, { scheme: 'semver' })
    if (!version) throw new Error(`${tag} is not valid semver`)
    const createdAt = new Date(requestTime.getTime() + after * 1000)
    await store.createRelease(
        {
            id,
            orgId,
            projectId,
            releaseTypeId,
            tag,
            version,
            versionSort: versionSortKey(version, createdAt),
            commitSha: null,
            ref: null,
            url: null,
            status: 'ready',
            source: 'api',
            fields,
            revision: 1,
            configRevisionId: rev,
            announcedBy: 'token:ci',
            readyAt: createdAt,
            createdAt
        },
        { events: [], jobs: [] }
    )
    return id
}

const tags = ({ releases }: Tested) => releases.map(({ tag }) => tag)
/** Of each release, what one rule says, as `result:environment,…` for each group. */
const saidBy = ({ releases }: Tested, ruleId: string) =>
    releases.map(({ rules }) =>
        rules
            ?.find((each) => each.ruleId === ruleId)
            ?.judged.map(({ result, environments }) => `${result}:${environments.join(',')}`)
    )

const patch = rule('patch', { recommend: 'native' }, 'release.version.patch == 0')

describe('testing the rules of a draft', () => {
    it('says what publishing would find wrong with each rule, with no release to try', async () => {
        const document = await withRules([
            patch,
            rule('broken', { warn: ['ship'] }, 'release.tag =='),
            rule('named', { warn: ['ship'] }, 'true', { reason: '{{ nothing.here }}' })
        ])

        const none = await tried({ document, releaseTypes: [] })
        const some = await tried({ document })

        expect([none.http, none.body.releases]).toEqual([200, []])
        expect(none.body.rules).toEqual(some.body.rules)
        expect(none.body.rules.map(({ ruleId, problems }) => [ruleId, problems.length > 0])).toEqual([
            ['patch', false],
            ['broken', true],
            ['named', true]
        ])
        expect(none.body.rules[1]?.problems[0]).toMatchObject({
            code: expect.stringMatching(/^EXP-/),
            severity: 'error',
            path: 'rules[broken].when',
            pointer: ['rules', 1, 'when'],
            range: { start: expect.any(Number), end: expect.any(Number) }
        })
        expect(none.body.rules[2]?.problems[0]?.pointer).toEqual(['rules', 2, 'reason'])
        // The rules that read are still judged beside the one that does not.
        expect([saidBy(some.body, 'patch'), saidBy(some.body, 'broken')]).toEqual([
            [['matched:staging,production']],
            [['not_judged:staging,production']]
        ])
    })

    it('says of each rule and release whether it matched, and what would be recommended', async () => {
        await announced('v1.3.1', 10)
        const revisionId = await draft([patch, rule('careful', { warn: ['ship'] })])

        const { http, headers, body } = await tried()

        expect(http).toBe(200)
        expect(headers.get('cache-control')).toBe('no-store')
        expect(body.revisionId).toBe(revisionId)
        expect(body.warnings).toEqual([])
        expect(body.releases[1]).toEqual({
            id: releaseId,
            places: ['staging', 'production'].map((environment) => ({
                environment,
                offered: environment === 'staging' ? ['ship', 'native'] : ['native'],
                recommendedBy: 'patch',
                passed: []
            })),
            tag: 'v1.2.0',
            type: 'web',
            status: 'ready',
            rules: [
                {
                    ruleId: 'patch',
                    judged: [
                        {
                            result: 'matched',
                            environments: ['staging', 'production'],
                            reason: 'Reason of patch',
                            code: null,
                            failed: null
                        }
                    ]
                },
                {
                    ruleId: 'careful',
                    judged: [
                        {
                            result: 'matched',
                            environments: ['staging', 'production'],
                            reason: 'Reason of careful',
                            code: null,
                            failed: null
                        }
                    ]
                }
            ],
            recommended: [
                { environment: 'staging', actionId: 'native', reason: 'Reason of patch' },
                { environment: 'production', actionId: 'native', reason: 'Reason of patch' }
            ],
            unreadable: []
        })
        expect(tags(body)).toEqual(['v1.3.1', 'v1.2.0'])
        expect(saidBy(body, 'patch')).toEqual([
            ['not_matched:staging,production'],
            ['matched:staging,production']
        ])
        expect(body.releases[0]?.recommended).toEqual([])
    })

    it('judges a document that is not saved in place of the draft', async () => {
        await draft([patch])

        const { body } = await tried({ document: await withRules([rule('unsaved', { warn: ['ship'] })]) })

        expect(body.revisionId).toBeNull()
        expect(body.releases[0]?.rules?.map(({ ruleId }) => ruleId)).toEqual(['unsaved'])
    })

    it('tells apart the environments that differ, and leaves out where a rule does not apply', async () => {
        const document = await withRules([
            rule('there', { warn: ['ship'] }, 'environment.id == "production"'),
            rule('only', { warn: ['ship'] }, 'true', { appliesTo: { environments: ['production'] } }),
            rule('nowhere', { warn: ['ship'] }, 'true', { appliesTo: { releaseTypes: ['other'] } })
        ])

        const { body } = await tried({ document })

        expect(saidBy(body, 'there')).toEqual([['not_matched:staging', 'matched:production']])
        expect(saidBy(body, 'only')).toEqual([['matched:production']])
        expect(saidBy(body, 'nowhere')).toEqual([[]])
    })

    it('says that a condition could not be judged, and why, and recommends nothing by it', async () => {
        const broken = rule('broken', { recommend: 'native' }, 'release.authors.size() > 0')

        const { body } = await tried({ document: await withRules([broken]) })

        expect(body.releases[0]?.rules?.[0]?.judged).toEqual([
            {
                result: 'not_judged',
                environments: ['staging', 'production'],
                reason: 'Rule could not be evaluated: broken',
                code: expect.stringMatching(/^EXP-\d+$/),
                failed: 'when'
            }
        ])
        expect(body.releases[0]?.recommended).toEqual([])
    })

    it('says that a matched rule’s reason could not be written', async () => {
        const reason = "{{ release.tag | date('time') }}"
        const mute = rule('mute', { recommend: 'native' }, 'true', { reason })

        const { body } = await tried({ document: await withRules([mute]) })

        expect(body.releases[0]?.rules?.[0]?.judged).toEqual([
            {
                result: 'matched',
                environments: ['staging', 'production'],
                reason: 'Rule "mute" matched',
                code: expect.stringMatching(/^TPL-\d+$/),
                failed: 'reason'
            }
        ])
        expect(body.releases[0]?.recommended).toHaveLength(2)
    })

    it('recommends nothing of an archived project, and says so', async () => {
        const document = await withRules([patch])
        await store.setProjectArchived(orgId, projectId, true, requestTime)

        const { body } = await tried({ document })

        expect(saidBy(body, 'patch')).toEqual([['matched:staging,production']])
        expect(body.releases[0]?.recommended).toEqual([])
        expect(body.releases[0]?.places).toEqual(
            ['staging', 'production'].map((environment) => ({
                environment,
                offered: [],
                recommendedBy: null,
                passed: []
            }))
        )
        expect(body.warnings).toEqual([expect.stringContaining('archived')])
        expect(body.warningWords).toEqual([{ id: 'project.archived.rules_test' }])
    })

    it('asks nothing of the actions of an archived project, which would leave releases unjudged', async () => {
        budget.units = 1500
        const costly = action('costly')
        const slow = { ...costly, availability: { ...costly.availability, visibleWhen: COSTLY } }
        for (let n = 1; n <= 3; n++) await announced(`v2.0.${n}`, n)
        const document = await withRules([patch])
        await store.setProjectArchived(orgId, projectId, true, requestTime)

        const { body } = await tried({ document: { ...document, actions: [...document.actions, slow] } })

        expect(body.releases.map(({ rules }) => rules !== null)).toEqual([true, true, true, true])
    })

    it('says which environments have a calendar that cannot be read', async () => {
        const document = await withRules([patch])
        const never = { id: 'never', cron: '0 0 31 FEB *', duration: '1h', reason: 'Never' }
        const [, second] = document.environments as ProjectConfig['environments']
        Object.assign(second?.policies ?? {}, { freeze: [never] })

        const { body } = await tried({ document })

        expect(body.releases[0]?.unreadable).toEqual(['production'])
        expect(saidBy(body, 'patch')).toEqual([['matched:staging']])
        expect(body.releases[0]?.recommended.map(({ environment }) => environment)).toEqual(['staging'])
        expect(body.releases[0]?.places?.map(({ environment }) => environment)).not.toContain('production')
    })

    it('tries a release typed by hand first, as an announcement of it would be read', async () => {
        const document = await withRules([patch])

        const { body } = await tried({ document, sample: { tag: 'v9.0.1' } })

        expect(body.releases.map(({ id, tag }) => [id, tag])).toEqual([
            [null, 'v9.0.1'],
            [releaseId, 'v1.2.0']
        ])
        expect(saidBy(body, 'patch')[0]).toEqual(['not_matched:staging,production'])
        expect(rows('SELECT id FROM release')).toHaveLength(1)
        expect(await tried({ document, sample: { tag: 'nightly' } })).toMatchObject({
            http: 422,
            body: {
                code: 'release.no_matching_type',
                words: {
                    title: [{ id: 'release.sample_refused' }],
                    message: [{ id: 'release.no_matching_type.any' }],
                    hint: [{ id: 'release.no_matching_type.expected' }]
                }
            }
        })
    })

    it('names each warning of a sample, in the order of the warnings', async () => {
        const document = await withRules([patch])
        const [type] = document.releaseTypes as [ProjectConfig['releaseTypes'][number]]
        const field = { label: 'A field', type: 'text', required: false, default: null }
        type.fields = [
            { ...field, key: 'image', required: true },
            { ...field, key: 'note', default: '{{ release.tag | nope }}' }
        ] as unknown as typeof type.fields
        type.lifecycle = { ...type.lifecycle, readyOn: 'fields_complete' }

        const { body } = await tried({ document, sample: { tag: 'v9.0.1' } })

        expect(body.warnings).toEqual([
            expect.stringContaining('default could not render: '),
            expect.stringContaining('image is required before')
        ])
        expect(body.warningWords).toEqual([
            { id: 'release.default_not_rendered', params: { why: expect.any(String) } },
            { id: 'release.field_waits', params: { field: 'image', by: 'announce' } }
        ])
    })

    it('tries the latest ten releases of the types the rules apply to, or of those named', async () => {
        const document = await withRules([patch])
        document.releaseTypes.push({
            ...(document.releaseTypes[0] as ProjectConfig['releaseTypes'][number]),
            id: 'mobile',
            matching: { tagPattern: { syntax: 'glob', value: 'm*' }, branches: [], paths: [] }
        })
        for (let n = 1; n <= 11; n++) await announced(`v2.0.${n}`, n)
        await announced('v3.0.0', 100, 'mobile')

        const every = await tried({ document })
        const applied = await tried({
            document: {
                ...document,
                rules: [
                    rule('patch', { warn: ['ship'] }, 'true', { appliesTo: { releaseTypes: ['mobile'] } })
                ]
            }
        })
        const named = await tried({ document, releaseTypes: ['mobile'] })
        const mistyped = await tried({ document, releaseTypes: ['mobile', 'mobil'] })
        const none = await tried({ document, releaseTypes: [] })

        expect(tags(every.body)).toEqual(['v3.0.0', ...[11, 10, 9, 8, 7, 6, 5, 4, 3].map((n) => `v2.0.${n}`)])
        expect(tags(applied.body)).toEqual(['v3.0.0'])
        expect(tags(named.body)).toEqual(['v3.0.0'])
        expect(none.body.releases).toEqual([])
        expect(mistyped).toMatchObject({
            http: 422,
            body: { code: 'validation.failed', errors: [{ pointer: '/releaseTypes/1' }] }
        })
        expect((mistyped.body as { detail?: string }).detail).toContain('no release type mobil. ')
        expect(mistyped.body).toMatchObject({
            words: { id: 'validation.failed.rule_types', params: { absent: ['mobil'] } }
        })
    })

    it('says of a published configuration what the release’s own page says', async () => {
        const rules = [
            patch,
            rule('there', { warn: ['native'] }, 'environment.id == "production"'),
            rule('second', { recommend: 'ship' }, 'environment.id == "production"')
        ]
        await configured(rules)
        const app = build()

        const { body } = await tried({ document: await published() }, { app })
        const response = await app.request(`${BASE}/api/v1/releases/${releaseId}/actions`, {
            headers: { cookie: `__Host-grant_session=${requester}` }
        })
        const page = (await response.json()) as Actions

        const offered = page.places.flatMap(({ environment, actions }) =>
            actions.flatMap(({ id, recommended, recommendReason }) =>
                recommended
                    ? [{ environment: environment?.id ?? null, actionId: id, reason: recommendReason }]
                    : []
            )
        )
        expect(offered.length).toBe(2)
        expect(body.releases[0]?.recommended).toEqual(offered)
        const warned = page.places.flatMap(({ environment, actions }) =>
            actions.flatMap(({ warnings }) => warnings.map(({ ruleId }) => `${ruleId}:${environment?.id}`))
        )
        expect(warned).toEqual(['there:production'])
        expect(saidBy(body, 'there')).toEqual([['not_matched:staging', 'matched:production']])
    })

    /** Of the first release, in production: what has a button, whose recommendation shows, and what did not. */
    async function inProduction(rules: object[], actions: object[] = []) {
        const document = await withRules(rules)
        const { body } = await tried({
            document: { ...document, actions: [...document.actions, ...actions] }
        })
        const found = body.releases[0]?.places?.find(({ environment }) => environment === 'production')

        return { ...found, recommended: body.releases[0]?.recommended }
    }

    it('names the rule whose recommendation shows, and the actions that have a button', async () => {
        const found = await inProduction([patch, rule('also', { recommend: 'native' })])

        expect(found).toMatchObject({ offered: expect.arrayContaining(['native']), recommendedBy: 'patch' })
        // It asks for what the first asks for: it has not been passed over.
        expect(found.passed).toEqual([])
    })

    it('says which earlier rule outranks a recommendation, whether or not that one came to anything', async () => {
        // `ship` has no button in production, and the rule that recommends it is first all the same.
        const found = await inProduction([rule('first', { recommend: 'ship' }), patch])

        expect(found).toMatchObject({
            recommendedBy: null,
            passed: [
                { ruleId: 'first', reason: 'not_offered', by: null },
                { ruleId: 'patch', reason: 'outranked', by: 'first' }
            ]
        })
    })

    it('says which rule holds a recommended action back, for every rule that recommends it', async () => {
        const rules = [patch, rule('also', { recommend: 'native' }), rule('stop', { disable: ['native'] })]
        const found = await inProduction(rules)

        expect(found).toMatchObject({
            offered: expect.arrayContaining(['native']),
            recommendedBy: null,
            passed: [
                { ruleId: 'patch', reason: 'held', by: 'stop' },
                { ruleId: 'also', reason: 'held', by: 'stop' }
            ]
        })
    })

    it('says that a recommended action has no button, by its own condition', async () => {
        const never = action('never')
        const hidden = { ...never, availability: { ...never.availability, visibleWhen: 'false' } }

        const found = await inProduction([rule('wants', { recommend: 'never' })], [hidden])

        expect(found.offered).not.toContain('never')
        expect(found.passed).toEqual([{ ruleId: 'wants', reason: 'not_offered', by: null }])
    })

    it('says that an action whose own condition cannot be judged is not judged', async () => {
        const unread = action('unread')
        const failing = {
            ...unread,
            availability: { ...unread.availability, visibleWhen: 'release.version.patch / 0 == 1' }
        }

        const found = await inProduction([rule('wants', { recommend: 'unread' })], [failing])

        expect(found.offered).not.toContain('unread')
        expect(found.passed).toEqual([{ ruleId: 'wants', reason: 'not_judged', by: null }])
    })

    // Room at the first environment and not at the second, for a condition that reads the environment.
    const HEAVY = `environment.id != "" && ${COSTLY}`

    // Where it has room, a rule that disables the action holds it back, and one that warns does not.
    it.each([
        ['disables', { disable: ['native'] }, []],
        ['only warns on', { warn: ['native'] }, ['staging']]
    ])('recommends nothing where a rule that %s the action found no room', async (_, outcomes, shown) => {
        budget.units = 1500

        const found = await inProduction([patch, rule('spent', outcomes, HEAVY)])

        expect(found.offered).not.toContain('native')
        expect(found).toMatchObject({
            recommendedBy: null,
            passed: [{ ruleId: 'patch', reason: 'too_much', by: 'spent' }]
        })
        expect(found.recommended?.map(({ environment }) => environment)).toEqual(shown)
    })

    it('says that a rule that was judged holds an action, whatever else found no room', async () => {
        budget.units = 1500
        const rules = [
            patch,
            rule('stop', { disable: ['native'] }),
            rule('spent', { warn: ['native'] }, HEAVY)
        ]

        const found = await inProduction(rules)

        expect(found.offered).not.toContain('native')
        expect(found.passed).toEqual([{ ruleId: 'patch', reason: 'held', by: 'stop' }])
    })

    it('names no rule where the action’s own condition is what found no room', async () => {
        budget.units = 1500
        const heavy = action('heavy')
        const slow = { ...heavy, availability: { ...heavy.availability, visibleWhen: HEAVY } }

        const found = await inProduction([rule('wants', { recommend: 'heavy' })], [slow])

        expect(found.offered).not.toContain('heavy')
        expect(found.passed).toEqual([{ ruleId: 'wants', reason: 'too_much', by: null }])
        expect(found.recommended?.map(({ environment }) => environment)).toEqual(['staging'])
    })

    it('says that a rule without room silences the recommendations after it', async () => {
        // What `patch` answered at the first environment is still had at the second.
        budget.units = 1500
        const heavy = rule('heavy', { recommend: 'ship' }, HEAVY)

        const found = await inProduction([heavy, patch])

        expect(found).toMatchObject({
            recommendedBy: null,
            passed: [{ ruleId: 'patch', reason: 'too_much', by: 'heavy' }]
        })
    })

    /** Of one rule, in the first release: why each group of places could not be judged. */
    const limits = ({ releases }: Tested, ruleId: string) =>
        releases[0]?.rules
            ?.find((each) => each.ruleId === ruleId)
            ?.judged.map(({ result, code, limit, environments }) => [result, code, limit, environments])

    it('says whether a condition found no room for itself, or after the others', async () => {
        budget.units = 1500
        const all = ['staging', 'production']
        const document = await withRules([
            rule('heavy', { warn: ['ship'] }, COSTLY),
            rule('after', { warn: ['ship'] }, `environment.id != "" && ${COSTLY}`)
        ])

        const { body } = await tried({ document })

        expect(limits(body, 'heavy')).toEqual([['matched', null, undefined, all]])
        expect(limits(body, 'after')).toEqual([['not_judged', 'EXP-203', 'together', all]])
    })

    it('says that it is the release that sent too much to be read', async () => {
        await announced('v2.0.0', 1, 'web', { note: 'x'.repeat(100_001) })
        const document = await withRules([rule('reads', { warn: ['ship'] }, 'release.fields.note != ""')])

        const { body } = await tried({ document })

        expect(limits(body, 'reads')).toEqual([
            ['not_judged', 'EXP-203', 'release', ['staging', 'production']]
        ])
    })

    it('says of a condition that reads the environment what comes of it where there is none', async () => {
        const loose = { ...action('loose'), availability: { releaseTypes: ['web'], environments: [] } }
        const document = await withRules([rule('there', { warn: ['ship'] }, 'environment.id == "staging"')])

        const { body } = await tried({ document: { ...document, actions: [...document.actions, loose] } })

        expect(limits(body, 'there')).toEqual([
            ['matched', null, undefined, ['staging']],
            ['not_matched', null, undefined, ['production']],
            ['not_judged', 'EXP-200', undefined, [null]]
        ])
    })

    it('judges no more releases than one request may take, and says which were left', async () => {
        const document = await withRules([rule('costly', { warn: ['ship'] }, `!(${COSTLY})`)])
        for (let n = 1; n <= 3; n++) await announced(`v2.0.${n}`, n)
        budget.units = 1500

        const { body } = await tried({ document })

        expect(body.releases.map(({ rules }) => rules !== null)).toEqual([true, true, false, false])
        expect(body.releases[2]).toMatchObject({ recommended: [], unreadable: [] })
    })

    it('answers only who may configure the project', async () => {
        await draft([patch])
        const member = person('member')
        await grant(member, ['deployer'])

        expect(await tried({}, { by: member })).toMatchObject({
            http: 403,
            body: { code: 'auth.forbidden', words: { id: 'auth.forbidden.configure_rules' } }
        })
        expect((await tried({}, { by: null })).http).toBe(401)
        expect((await tried({}, { by: person('owner', { org: ids.next() }) })).http).toBe(404)
        expect((await tried({}, { headers: { origin: 'https://elsewhere.test' } })).http).toBe(403)
        await grant(member, ['builder'])
        expect((await tried({}, { by: member })).http).toBe(200)
    })

    it('says what is wrong with what it was sent', async () => {
        const none = await tried()
        expect(none).toMatchObject({ http: 404, body: { code: 'config.no_draft' } })
        // This route takes no `config`: it says what it does take.
        expect((none.body as { detail?: string }).detail).toContain('as `document`')
        expect(await tried('not json')).toMatchObject({
            http: 422,
            body: { code: 'validation.failed', words: { id: 'validation.failed.rule_test' } }
        })
        expect(await tried({ config: 'published' })).toMatchObject({ http: 422 })
        expect(await tried({ document: { schemaVersion: SCHEMA_VERSION } })).toMatchObject({
            http: 422,
            body: { code: 'config.invalid', words: { id: 'config.invalid.rule_document' } }
        })
        expect(await tried(`{"document": "${'x'.repeat(520 * 1024)}"}`)).toMatchObject({
            http: 413,
            body: { code: 'request.too_large', words: { id: 'request.too_large.rule_test' } }
        })
        expect((await tried({ document: await published() }, { project: 'other' })).http).toBe(404)
    })

    it('makes no sample by patterns over their limit', async () => {
        const document = await withRules([patch])
        const [type] = document.releaseTypes as [ProjectConfig['releaseTypes'][number]]
        // Each takes a large share of what a configuration may have, and there is room for three.
        document.releaseTypes = Array.from({ length: 4 }, (_, t) => ({
            ...type,
            id: t === 0 ? 'web' : `web-${t}`,
            matching: {
                ...type.matching,
                tagPattern: { syntax: 'regex' as const, value: `${'.{1000}'.repeat(60)}-${t}` }
            }
        }))

        expect(await tried({ document, sample: { tag: 'v1.0.0' } })).toMatchObject({
            http: 422,
            body: {
                code: 'config.invalid',
                words: { id: 'config.invalid.sample_patterns' },
                errors: [{ code: 'CFG-409' }]
            }
        })
        // Without one, no tag is matched and there is nothing to compile.
        expect((await tried({ document })).http).toBe(200)
    })

    it('takes 30 tests a minute from a person', async () => {
        const app = build()
        const document = await published()
        const mine = () => tried({ document }, { app })
        expect((await asIfSent(29, mine)).http).toBe(200)
        expect((await mine()).http).toBe(200)

        const over = await mine()

        expect(over).toMatchObject({
            http: 429,
            body: { code: 'rate_limited', words: { id: 'rate_limited.rule_tests', params: { max: 30 } } }
        })
        expect(over.headers.get('retry-after')).toBe('60')
    })

    it('runs one test at a time', async () => {
        let held: () => void = () => {}
        const waited = new Promise<void>((resolve) => {
            held = resolve
        })
        let reading: () => void = () => {}
        const begun = new Promise<void>((resolve) => {
            reading = resolve
        })
        const app = build({
            listLatestReleases: async (scope, query) => {
                reading()
                await waited
                return store.listLatestReleases(scope, query)
            }
        })
        const document = await published()

        const first = tried({ document }, { app })
        await begun
        const second = await tried({ document }, { app })
        held()

        expect(second).toMatchObject({
            http: 429,
            body: { code: 'rate_limited', words: { id: 'rate_limited.rule_test_running' } }
        })
        expect(second.headers.get('retry-after')).toBe('5')
        expect((await first).http).toBe(200)
        expect((await tried({ document }, { app })).http).toBe(200)
    })

    it('writes nothing', async () => {
        await draft([patch])
        const kept = () =>
            JSON.stringify(
                ['run', 'job', 'release', 'release_event', 'config_revision', 'project'].map((table) =>
                    rows(`SELECT * FROM ${table}`)
                )
            )
        const before = kept()

        expect((await tried({ sample: { tag: 'v5.0.0' } })).http).toBe(200)
        expect(kept()).toBe(before)
    })
})
