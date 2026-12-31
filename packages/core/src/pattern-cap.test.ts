// SPDX-License-Identifier: Apache-2.0
// What the patterns of a config may come to together (CFG-409). The patterns that spend the cap here cost much
// and compile fast: RE2 goes through literals that fold case in no time.

import { parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { compilingWithin, newPatternCap } from '@grantgate/expression'
import { describe, expect, it, vi } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS } from './config-check.ts'
import { PATTERNS_TOO_LARGE, patternCap } from './pattern-cap.ts'
import { matchingPatternsIssue, readPatterns } from './pattern-check.ts'
import { parseVersion } from './release-version.ts'

const CHAT = '0193f2c4-0000-7000-8000-00000000c4a7'
const context = {
    connections: new Map([[CHAT, { kind: 'google_chat', capabilities: ['notifier'], executorKinds: [] }]]),
    guardrails: DEFAULT_GUARDRAILS
}
const holds = (pattern: string) => `release.tag.matches("${pattern}")`

/** A pattern of some 4 million units. */
const dear = (n: number) => `(?i)${'a'.repeat(490)}-${n}`

const action = (id: string, more: Record<string, unknown> = {}, inputs: object[] = []) => ({
    id,
    label: 'Deploy',
    availability: { releaseTypes: ['web'], environments: ['staging'], ...more },
    executor: { kind: 'manual.checklist', config: {} },
    result: { mode: 'manual' },
    inputs
})

/** Actions whose conditions come to 16 dear patterns, where there is room for 14. They are checked first. */
const spenders = Array.from({ length: 8 }, (_, n) =>
    action(`spend-${n}`, { visibleWhen: `${holds(dear(2 * n))} || ${holds(dear(2 * n + 1))}` })
)

const type = (id: string, more: Record<string, unknown>) => ({
    id,
    name: id,
    detection: { sources: [{ kind: 'api' }] },
    ...more
})

/** A pattern of its own in every place that holds one, and fields whose default Grant reads by its own. */
const documentOf = (
    regex: (name: string) => string,
    glob: (name: string) => string,
    before: object[] = []
) => ({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web' },
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        type('web', {
            matching: {
                tagPattern: { value: glob('tag') },
                branches: [glob('branch')],
                paths: [glob('path')]
            },
            fields: [{ key: 'image', label: 'Image', type: 'image_ref', default: 'acme/web:v1' }]
        }),
        type('api', {
            matching: { tagPattern: { syntax: 'regex', value: regex('of-tag') } },
            version: { scheme: 'regex', pattern: regex('version') },
            enrich: { issues: { pattern: regex('issues') } }
        }),
        type('cal', {
            matching: { tagPattern: { value: 'cap-cal-*' } },
            version: { scheme: 'calver', calverFormat: 'YYYY.MM.MICRO' }
        })
    ],
    channels: [{ id: 'chat', kind: 'google_chat', connection: CHAT, target: 'spaces/AAAA' }],
    routing: [{ id: 'all', when: `project.slug.matches("${regex('route')}")`, channels: ['chat'] }],
    actions: [
        ...before,
        action('deploy', { visibleWhen: holds(regex('seen')) }, [
            { key: 'note', label: 'Note', type: 'text', validation: { pattern: regex('input') } },
            { key: 'why', label: 'Why', type: 'text', visibleWhen: holds(regex('shown')) }
        ])
    ],
    rules: [
        {
            id: 'held',
            name: 'Held',
            when: `release.tag.glob("${glob('rule')}") || pathsChanged("${glob('changed')}")`,
            // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
            then: { warn: ['deploy'] },
            reason: 'Look first'
        }
    ]
})

const good = (name: string) => `(?P<major>[0-9]+)-${name}`
const goodGlob = (name: string) => `cap-${name}-*`
/** Refused by RE2 alone, so it is told only by whoever compiles it. */
const bad = (name: string) => `(?P<major>[0-9]+)-${name}(`
const badGlob = (name: string) => `cap-${name}-[z-a]`

const PLACES = [
    'actions[deploy].availability.visibleWhen',
    'actions[deploy].inputs[note].validation.pattern',
    'actions[deploy].inputs[why].visibleWhen',
    'releaseTypes[api].enrich.issues.pattern',
    'releaseTypes[api].matching.tagPattern.value',
    'releaseTypes[api].version.pattern',
    'releaseTypes[web].matching.branches[0]',
    'releaseTypes[web].matching.paths[0]',
    'releaseTypes[web].matching.tagPattern.value',
    'routing[all].when',
    // One for each of its two globs.
    'rules[held].when'
]

const paths = (issues: ReadonlyArray<{ path: string }>) => [...new Set(issues.map(({ path }) => path))].sort()

describe('a config whose patterns are over the cap', () => {
    const over = documentOf(bad, badGlob, spenders)
    const at = 'actions[spend-7].availability.visibleWhen'
    const refused = {
        code: 'CFG-409',
        path: at,
        message: PATTERNS_TOO_LARGE.message,
        words: PATTERNS_TOO_LARGE.words,
        severity: 'error'
    }

    it('says so once, at the first field left out, and compiles no pattern of any field after it', () => {
        const checked = checkConfig(over, context)

        expect(checked.errors).toMatchObject([refused])
        expect(checked.errors).toHaveLength(1)
        expect(checked.warnings.map(({ code }) => code)).not.toContain('CFG-306')
    })

    it('reads each of those fields where there is room', () => {
        const checked = checkConfig(documentOf(bad, badGlob), context)

        expect(paths(checked.errors)).toEqual(PLACES)
        expect(checked.errors.map(({ code }) => code)).not.toContain('CFG-409')
        expect(checkConfig(documentOf(good, goodGlob), context).errors).toEqual([])
    })

    it('does not judge a default by a pattern that was left out', () => {
        const input = {
            key: 'tag',
            label: 'Tag',
            type: 'text',
            default: 'no',
            validation: { pattern: 'cap-default-[0-9]+' }
        }
        const withDefault = (before: object[]) => ({
            ...documentOf(good, goodGlob),
            actions: [...before, action('deploy', {}, [input])]
        })

        expect(paths(checkConfig(withDefault([]), context).errors)).toEqual([
            'actions[deploy].inputs[tag].default'
        ])
        expect(checkConfig(withDefault(spenders), context).errors).toMatchObject([refused])
    })

    it('only warns in a transfer', () => {
        const checked = checkConfig(over, { ...context, transfer: true })

        expect(checked.errors).toEqual([])
        expect(checked.warnings).toContainEqual(expect.objectContaining({ code: 'CFG-409', path: at }))
    })

    // Slow by nature: a cold load and a hundred checks. A busy runner stretches it past 5 s.
    it('answers by the document alone: cold, warm, and a hundred times over', async () => {
        vi.resetModules()
        const fresh = await import('./config-check.ts')
        const check = () => fresh.checkConfig(over, context)

        const cold = check()
        // Compiles and keeps what that check left out, the conditions with what is wrong with them too.
        expect(paths(fresh.checkConfig(documentOf(bad, badGlob), context).errors)).toEqual(PLACES)
        fresh.checkConfig(documentOf(good, goodGlob, spenders.slice(7)), context)
        const warm = check()

        expect(cold.errors).toMatchObject([refused])
        expect(warm).toEqual(cold)

        for (let n = 0; n < 100; n += 1) expect(check()).toEqual(cold)
    }, 30_000)
})

describe('how much a config may hold', () => {
    const types = 'feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert'
    const rule = (n: number) => ({
        id: `r${n}`,
        name: 'R',
        when: holds(`${n < 30 ? '(?i)' : ''}^(${types})(.svc${n}.)?!?: .+`),
        // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
        then: { warn: ['deploy'] },
        reason: 'Look first'
    })
    const withTypes = (releaseTypes: object[], rules: object[] = []) => ({
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        environments: [{ id: 'staging', name: 'Staging' }],
        releaseTypes,
        actions: [action('deploy')],
        rules
    })
    const codes = (document: object) => checkConfig(document, context).errors.map(({ code }) => code)

    it('takes 100 rules with a conventional-commit regex each, 30 folding case, and 50 globs', () => {
        const paths = Array.from({ length: 50 }, (_, n) => `services/svc${n}/**/*.ts`)
        const web = type('web', { matching: { tagPattern: { value: 'web-*' }, paths } })

        expect(
            codes(
                withTypes(
                    [web],
                    Array.from({ length: 100 }, (_, n) => rule(n))
                )
            )
        ).toEqual([])
    })

    it.each([
        ['800 distinct globs', 40, []],
        ['1400 distinct globs', 70, ['CFG-409']]
    ])('has room for some 900 patterns: %s', (_, each, expected) => {
        const releaseTypes = Array.from({ length: 20 }, (_, t) =>
            type(t === 0 ? 'web' : `t${t}`, {
                matching: {
                    tagPattern: { value: `n${t}-*` },
                    branches: Array.from({ length: 20 }, (_, n) => `n${each}/${t}/branch/${n}`),
                    paths: Array.from({ length: each - 20 }, (_, n) => `n${each}/${t}/path/${n}`)
                }
            })
        )

        expect(codes(withTypes(releaseTypes))).toEqual(expected)
    })

    // Slow by nature: 600 globs to read and compile. A busy runner stretches it towards 5 s.
    it('takes 600 long globs, which compile fast', () => {
        const releaseTypes = Array.from({ length: 20 }, (_, t) =>
            type(t === 0 ? 'web' : `t${t}`, {
                matching: {
                    tagPattern: { value: `long-${t}-*` },
                    paths: Array.from(
                        { length: 30 },
                        (_, n) => `long/${t}/${'directory/'.repeat(12)}${n}/**/*.ts`
                    )
                }
            })
        )

        expect(codes(withTypes(releaseTypes))).toEqual([])
    }, 30_000)

    it.each([
        ['the glob first', ['glob', 'regex']],
        ['the regex first', ['regex', 'glob']]
    ])('takes the price of a regex for one text that is both, %s', (_, order) => {
        const text = `both-${'x'.repeat(100)}`
        const tagPattern = (kind: string) =>
            kind === 'glob' ? { value: text } : { syntax: 'regex', value: `^${text}$` }
        const config = parseConfig(
            withTypes(
                order.map((kind) =>
                    type(kind === 'glob' ? 'web' : 'api', { matching: { tagPattern: tagPattern(kind) } })
                )
            )
        ).config
        // Room for the glob, and not for the regex of the same text.
        const cap = patternCap(50_000)

        if (!config) throw new Error('the document was not read')

        cap.limit(() => readPatterns(config, true, cap))

        expect(cap.unchecked()).toEqual([
            'releaseTypes',
            order.indexOf('regex'),
            'matching',
            'tagPattern',
            'value'
        ])
    })

    it('counts the search of a default by its pattern, and leaves out one it has no room for', () => {
        const withDefault = (value: string, pattern: string) => ({
            ...withTypes([type('web', { matching: { tagPattern: { value: 'web-*' } } })]),
            actions: [
                action('deploy', {}, [
                    {
                        key: 'notes',
                        label: 'Notes',
                        type: 'textarea',
                        default: value,
                        validation: { pattern }
                    }
                ])
            ]
        })
        const long = 'ab'.repeat(5000)
        const at = 'actions[deploy].inputs[notes].default'

        expect(checkConfig(withDefault(long, '[ab]*c'), context).errors).toMatchObject([
            { code: 'CFG-103', path: at }
        ])
        // Some 84,000 instructions: a search of this text takes many seconds.
        expect(checkConfig(withDefault(long, '[ab]{0,1000}'.repeat(42)), context).errors).toMatchObject([
            { code: 'CFG-409', path: at, message: PATTERNS_TOO_LARGE.message }
        ])
    })

    it('says of each pattern too long to be compiled that it is, and counts none of them', () => {
        const rules = Array.from({ length: 15 }, (_, n) => ({
            ...rule(n),
            when: holds(`(?i)${'a'.repeat(600)}-${n}`)
        }))
        const { errors } = checkConfig(
            withTypes([type('web', { matching: { tagPattern: { value: 'web-*' } } })], rules),
            context
        )

        expect(errors.map(({ code }) => code)).toEqual(Array.from({ length: 15 }, () => 'EXP-130'))
    })

    it('does not count the pattern Grant writes of a calver format', () => {
        const spent = newPatternCap(0)
        const version = compilingWithin(spent, () =>
            parseVersion('2026.12.3', { scheme: 'calver', calverFormat: 'YYYY.MM.MICRO' })
        )

        expect(version?.parts).toEqual([2026, 12, 3])
        expect(spent.refused).toBe(0)
    })
})

describe('the patterns that matching a tag compiles', () => {
    /** A regex of some 16 million units, which compiles fast: there is room for 3 of them. */
    const costly = (n: number) => `(?P<major>1)${'.{1000}'.repeat(60)}-${n}`
    const costlyTag = (n: number) => ({ tagPattern: { syntax: 'regex', value: costly(n) } })
    const times = <Item>(length: number, each: (n: number) => Item) =>
        Array.from({ length }, (_, n) => each(n))
    const configOf = (releaseTypes: object[]) => ({
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        environments: [{ id: 'staging', name: 'Staging' }],
        releaseTypes,
        actions: [action('deploy')]
    })
    async function judged(releaseTypes: object[]) {
        const { config } = parseConfig(configOf(releaseTypes))
        const pace = vi.fn(async () => {})
        const issue = await matchingPatternsIssue(config as NonNullable<typeof config>, pace)

        return { issue, pauses: pace.mock.calls.length }
    }

    it('counts tag and version patterns, and names the first left out', async () => {
        const releaseTypes = [
            ...times(3, (n) => type(`t${n}`, { matching: costlyTag(n) })),
            type('web', {
                matching: { tagPattern: { value: 'v*' } },
                version: { scheme: 'regex', pattern: costly(3) }
            })
        ]

        expect((await judged(releaseTypes)).issue).toMatchObject({
            code: 'CFG-409',
            path: 'releaseTypes[web].version.pattern',
            words: { id: 'CFG-409.matching' }
        })
        expect((await judged(releaseTypes.slice(0, 3))).issue).toBeUndefined()
    })

    it('counts branch patterns', async () => {
        const releaseTypes = times(20, (t) =>
            type(t === 0 ? 'web' : `t${t}`, {
                matching: {
                    ...(t < 3 ? costlyTag(t) : { tagPattern: { value: `v${t}-*` } }),
                    branches: times(20, (b) => `branch-${t}-${b}`)
                }
            })
        )

        expect((await judged(releaseTypes)).issue).toMatchObject({
            code: 'CFG-409',
            path: expect.stringMatching(/^releaseTypes\[t\d+\]\.matching\.branches/)
        })
    })

    it('counts nothing else of a configuration', async () => {
        const releaseTypes = times(20, (t) =>
            type(t === 0 ? 'web' : `t${t}`, {
                matching: { tagPattern: { value: `v${t}-*` }, paths: times(50, (p) => `dir-${t}/${p}`) },
                enrich: { issues: { pattern: costly(t) } }
            })
        )

        expect(checkConfig(configOf(releaseTypes), context).errors).toContainEqual(
            expect.objectContaining({ code: 'CFG-409' })
        )
        expect((await judged(releaseTypes)).issue).toBeUndefined()
    })

    it('counts a pattern once, and leaves one that cannot be read to matching', async () => {
        const releaseTypes = times(20, (t) =>
            type(t === 0 ? 'web' : `t${t}`, {
                matching: { ...costlyTag(0), branches: times(20, () => 'main') }
            })
        )
        const broken = type('broken', {
            matching: { tagPattern: { syntax: 'regex', value: '(?=x)' }, branches: ['['] }
        })

        expect((await judged([...releaseTypes.slice(0, 19), broken])).issue).toBeUndefined()
    })

    it('lets other work run before each release type', async () => {
        const releaseTypes = times(4, (t) =>
            type(t === 0 ? 'web' : `t${t}`, { matching: { tagPattern: { value: 'v*' } } })
        )

        expect((await judged(releaseTypes)).pauses).toBe(4)
    })
})
