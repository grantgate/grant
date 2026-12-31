// SPDX-License-Identifier: Apache-2.0
import { SCHEMA_VERSION } from '@grantgate/config-model'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS } from './config-check.ts'
import { patternCap } from './pattern-cap.ts'
import { readPatterns } from './pattern-check.ts'

const GITHUB = '0193f2c4-0000-7000-8000-00000000c0de'
const context = {
    connections: new Map([
        [
            GITHUB,
            { kind: 'github', capabilities: ['scm', 'executor'], executorKinds: ['github.workflow_dispatch'] }
        ]
    ]),
    guardrails: DEFAULT_GUARDRAILS
}

interface Parts {
    matching?: Record<string, unknown>
    version?: Record<string, unknown>
    enrich?: Record<string, unknown>
    inputs?: Array<Record<string, unknown>>
}

/** One release type and one action, with `parts` in them. */
const documentOf = ({ matching, version, enrich, inputs = [] }: Parts = {}) => ({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web' },
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'web-v*' }, ...matching },
            ...(version && { version }),
            ...(enrich && { enrich })
        }
    ],
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['web'], environments: ['staging'] },
            inputs,
            executor: {
                connection: GITHUB,
                kind: 'github.workflow_dispatch',
                config: { workflow: 'deploy.yml' }
            }
        }
    ]
})

const input = (validation: Record<string, unknown>, rest: Record<string, unknown> = {}) => ({
    key: 'ticket',
    label: 'Ticket',
    type: 'text',
    validation,
    ...rest
})

const checked = (parts: Parts, how: { transfer?: boolean; requireBound?: boolean } = {}) => {
    const { errors, warnings } = checkConfig(documentOf(parts), { ...context, ...how })
    // Every pattern that cannot be read is named, and told nothing its English does not say.
    const patterns = [...errors, ...warnings].filter(({ code }) => code === 'CFG-306' || code === 'CFG-409')
    expect(patterns.flatMap(untold)).toEqual([])
    const lines = (issues: typeof errors) =>
        issues
            // The document routes no event anywhere, which is not what is asked here.
            .filter((issue) => issue.code !== 'CFG-711')
            .map((issue) => `${issue.code} ${issue.path}: ${issue.message}`)

    return { errors: lines(errors), warnings: lines(warnings) }
}

const tag = (value: string, syntax = 'glob') => ({ matching: { tagPattern: { syntax, value } } })
const version = (pattern: string) => ({ version: { scheme: 'regex', pattern } })

const TAG = 'releaseTypes[web].matching.tagPattern.value'
const VERSION = 'releaseTypes[web].version.pattern'
const INPUT = 'actions[deploy].inputs[ticket].validation.pattern'

const unreadable = (path: string, detail: string) => `CFG-306 ${path}: This pattern can't be read: ${detail}.`

const says = (why: string) => `RE2 reports ${why}; correct the pattern`
const UNCLOSED = says('missing closing )')
const NO_LOOKAROUND = 'RE2 has no lookahead or lookbehind, such as `(?=…)`; write the pattern without it'
const noBackreference = (digit: string) =>
    `RE2 has no backreferences, so write out again what is to be matched again instead of \`\\${digit}\`; for the character of that number, as in a set, write \`\\x0${digit}\``
const tooMany = (count: string) =>
    `\`${count}\` asks for too many repeats: RE2 takes at most 1000, repeats inside repeats multiplied`
const BARE = says('missing closing )')
const NO_CLOSE = 'a `[` has no `]` after it; close it, or write `[[]` for a `[` itself'
const NO_SET = 'what stands between `[` and `]` is no set of characters, such as `[a-z]` or `[!0-9]`'

describe('CFG-306: a pattern that cannot be read', () => {
    it.each<[string, Parts, string, string]>([
        ['a tag regex', tag('web-(', 'regex'), TAG, UNCLOSED],
        ['a tag glob with a `[` left open', tag('web-['), TAG, NO_CLOSE],
        ['a tag glob with a range backwards', tag('web-[z-a]'), TAG, NO_SET],
        ['a tag glob with an empty set', tag('web-[]'), TAG, NO_SET],
        [
            'a tag glob that makes too long a regex',
            tag(`web-${'?'.repeat(200)}`),
            TAG,
            'this glob is too long: the regex it makes may have at most 512 characters; write a shorter one'
        ],
        [
            'a later branch glob',
            { matching: { tagPattern: { value: 'web-v*' }, branches: ['main', 'release/['] } },
            'releaseTypes[web].matching.branches[1]',
            NO_CLOSE
        ],
        ['a version pattern', version('(?P<major>\\d+'), VERSION, says('missing closing )')],
        ['a lookahead', version('(?P<major>\\d+)(?=-rc)'), VERSION, NO_LOOKAROUND],
        ['a lookahead after a backslash', tag('a\\\\(?!x)', 'regex'), TAG, NO_LOOKAROUND],
        ['a lookbehind', version('(?<!x)(?P<major>\\d+)'), VERSION, NO_LOOKAROUND],
        ['a lookbehind that is all there is', tag('(?<=a)b', 'regex'), TAG, NO_LOOKAROUND],
        ['a backreference that is all there is', tag('\\1', 'regex'), TAG, noBackreference('1')],
        ['an octal escape of one digit in a set', tag('x[\\1-\\5]y', 'regex'), TAG, noBackreference('1')],
        [
            'counted repeats that are too large to write out',
            tag('(?:abcdefghij){1000}'.repeat(11), 'regex'),
            TAG,
            'Regex is too large: with its counted repetitions, such as {1000}, it counts as more than 100,000 steps, alternatives that begin alike each in full; use smaller counts'
        ],
        ['a backreference', version('(?P<major>\\d+)-\\1'), VERSION, noBackreference('1')],
        [
            'a backreference by name',
            tag('(?<a>x)\\k<a>', 'regex'),
            TAG,
            'RE2 has no backreferences, such as `\\k<name>`; write out again what is to be matched again'
        ],
        ['more repeats than RE2 takes', tag('a{1001}', 'regex'), TAG, tooMany('{1001}')],
        ['repeats that multiply past it', tag('(a{100}){100}', 'regex'), TAG, tooMany('{100}')],
        ['what reads as a lookahead inside a set', tag('[(?=]+(', 'regex'), TAG, says('missing closing )')],
        ...[
            ['a group name used twice', '(?P<a>x)(?P<a>y)', 'duplicate capture group name `a`'],
            ['\\Z', 'x\\Z', 'invalid escape sequence `\\Z`'],
            ['\\h', 'x\\h', 'invalid escape sequence `\\h`'],
            ['\\u', '\\u0041', 'invalid escape sequence `\\u`'],
            ['an atomic group', '(?>a)', 'invalid or unsupported Perl syntax `(?>`'],
            ['the x flag', '(?x)a', 'invalid or unsupported Perl syntax `(?x`'],
            ['a set’s range backwards', '[z-a]', 'invalid character class range `z-a`'],
            ['a backreference as Python writes it', '(?P=major)', 'invalid or unsupported Perl syntax `(?P`'],
            ['a long name of a class', '\\p{Letter}', 'invalid character class range'],
            ['counts in the wrong order', 'a{5,2}', 'invalid repeat count `{5,2}`']
        ].map(([name, pattern, why]): [string, Parts, string, string] => [
            name as string,
            tag(pattern as string, 'regex'),
            TAG,
            says(why as string)
        ]),
        [
            'a version pattern whose group RE2 does not see',
            version('\\(?P<major>\\d+'),
            VERSION,
            'RE2 finds no group named `major` or `value` in it, so no tag would have a version; write one, such as `(?P<major>\\d+)`'
        ],
        [
            'the pattern of issue keys',
            { enrich: { issues: { pattern: '[A-Z' } } },
            'releaseTypes[web].enrich.issues.pattern',
            says('missing closing ]')
        ],
        [
            'the pattern of a text input',
            { inputs: [input({ pattern: '*-1' })] },
            INPUT,
            says('missing argument to repetition operator `*`')
        ],
        [
            'the pattern of an input that does not use it',
            { inputs: [input({ pattern: '(' }, { type: 'select', options: { static: [option('a')] } })] },
            INPUT,
            BARE
        ]
    ])('refuses %s, at its path', (_, parts, path, detail) => {
        expect(checked(parts).errors).toEqual([unreadable(path, detail)])
    })

    it('says a regex that is too large by its own id, as the sentence is Grant’s', () => {
        const pattern = tag('(?:abcdefghij){1000}'.repeat(11), 'regex')
        const { errors } = checkConfig(documentOf(pattern), context)

        expect(errors.find(({ code }) => code === 'CFG-306')?.words).toEqual({ id: 'CFG-306.too_large' })
    })

    // A sentence of the engine that no rule above puts its own way is named by the engine's id. A config of
    // this kind stops at its own limit of 512 characters, so the pattern is given past it.
    it('names what the engine says of a regex that is too long to be read', () => {
        const matching = { tagPattern: { syntax: 'regex', value: 'a'.repeat(513) }, branches: [], paths: [] }
        const long = {
            releaseTypes: [
                { matching, version: { scheme: 'semver' }, enrich: { issues: { pattern: null } } }
            ],
            actions: []
        } as never
        const [refused] = readPatterns(long, true, patternCap()).refused

        expect(refused?.words).toEqual({
            message: [{ id: 'CFG-306.unreadable' }, { id: 'EXP-130.long', params: { max: 512 } }]
        })
    })

    it('refuses a glob of changed paths, besides saying that paths are not matched yet', () => {
        const { errors, warnings } = checked({
            matching: { tagPattern: { value: 'web-v*' }, paths: ['src/**', 'src/['] }
        })

        expect(errors).toEqual([unreadable('releaseTypes[web].matching.paths[1]', NO_CLOSE)])
        expect(warnings).toEqual([expect.stringMatching(/^CFG-715 releaseTypes\[web\]\.matching\.paths: /)])
    })

    it('passes what RE2 does read', () => {
        const parts: Parts = {
            matching: {
                tagPattern: { syntax: 'regex', value: '^web-v(?<rest>[0-9.]+)$' },
                branches: ['main', 'release/[0-9]*', 'hotfix/[!a]', 'odd/[[]x]']
            },
            ...version('(?<major>\\d+)\\.\\\\1(?P<value>\\d{1,1000})'),
            enrich: { issues: { pattern: '(?i)[a-z]+-\\d+' } },
            inputs: [input({ pattern: '[[:alpha:]]+' }, { default: 'abc' })]
        }

        expect(checked(parts)).toEqual({ errors: [], warnings: [] })
    })

    it('leaves a version pattern that names no group to the reading of the document', () => {
        expect(checked(version('(\\d+')).errors).toEqual([
            expect.stringMatching(/^CFG-103 .*version\.pattern: The version pattern needs a named group/)
        ])
    })

    it('only warns in a transfer, so what was published before can be moved', () => {
        const parts = { ...tag('web-['), inputs: [input({ pattern: '(' })] }

        expect(checked(parts, { transfer: true })).toEqual({
            errors: [],
            warnings: [unreadable(TAG, NO_CLOSE), unreadable(INPUT, BARE)]
        })
    })

    it('does not blame the default of an input for the pattern', () => {
        const parts = { inputs: [input({ pattern: '(' }, { default: 'T-1' })] }

        expect(checked(parts).errors).toEqual([unreadable(INPUT, BARE)])
    })

    it('still refuses a default that is wrong for another reason', () => {
        const parts = { inputs: [input({ pattern: '(', maxLength: 2 }, { default: 'T-100' })] }

        expect(checked(parts).errors).toEqual([
            unreadable(INPUT, BARE),
            expect.stringMatching(/^CFG-103 actions\[deploy\]\.inputs\[ticket\]\.default: A run that keeps/)
        ])
    })

    it('refuses a default that a pattern it can read does not take', () => {
        const parts = { inputs: [input({ pattern: 'T-\\d+' }, { default: 'none' })] }

        expect(checked(parts).errors).toEqual([
            'CFG-103 actions[deploy].inputs[ticket].default: A run that keeps this default would be refused. Enter a value that matches the configured pattern.'
        ])
    })

    it('leaves a pattern that is still to be bound unread, and its default with it', () => {
        const parts = { inputs: [input({ pattern: '${TICKET}' }, { default: 'T-1' })] }

        expect(checked(parts, { transfer: true, requireBound: false })).toEqual({ errors: [], warnings: [] })
    })

    it('reads a pattern that only holds a placeholder as it stands, since that stays', () => {
        const parts = { matching: { tagPattern: { value: 'web-v*' }, branches: ['release/[${FROM}-${TO}]'] } }

        expect(checked(parts, { transfer: true, requireBound: false })).toEqual({
            errors: [],
            warnings: [unreadable('releaseTypes[web].matching.branches[0]', NO_SET)]
        })
    })
})

function option(value: string) {
    return { value, label: value }
}
