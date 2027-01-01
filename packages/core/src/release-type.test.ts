// SPDX-License-Identifier: Apache-2.0
import type { ReleaseType } from '@grantgate/config-model'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { matchReleaseType, resolveFields, type TagInput } from './release-type.ts'
import { releaseType } from './releases.fixtures.ts'

const api = { kind: 'api' } as const
const match = (types: ReleaseType[], tag: string, extra: Partial<TagInput> = {}) =>
    matchReleaseType(types, { tag, source: api, ...extra })

describe('matchReleaseType', () => {
    const web = releaseType('web', { pattern: 'web-v*' })
    const mobile = releaseType('mobile', { pattern: 'mobile-v*' })

    it('takes the one type whose pattern matches and whose version parses', () => {
        expect(match([web, mobile], 'mobile-v1.4.2')).toMatchObject({
            ok: true,
            type: { id: 'mobile' },
            version: { raw: '1.4.2' }
        })
    })

    it('lists the expected patterns when nothing matches (03 §7.3)', () => {
        expect(match([web, mobile], 'desktop-v1.0.0')).toEqual({
            ok: false,
            reason: 'no_match',
            expected: [
                { type: 'web', pattern: 'web-v*' },
                { type: 'mobile', pattern: 'mobile-v*' }
            ]
        })
    })

    it('says when the tag matches but carries no version of the scheme', () => {
        expect(match([web], 'web-vnext')).toEqual({
            ok: false,
            reason: 'version_unreadable',
            types: [{ type: 'web', scheme: 'semver' }]
        })
        // Another type that reads it still takes it.
        expect(
            match(
                [web, releaseType('named', { pattern: 'web-v*', version: { scheme: 'none' } })],
                'web-vnext'
            )
        ).toMatchObject({
            ok: true,
            type: { id: 'named' }
        })
    })

    it('says when no type takes releases from the source', () => {
        const tagsOnly = releaseType('web', {
            detection: { sources: [{ kind: 'scm_tag', source: 'gh', conclusion: ['success'] }] }
        })

        expect(match([tagsOnly], 'web-v1.0.0')).toEqual({
            ok: false,
            reason: 'source_not_accepted',
            types: [{ type: 'web', sources: [{ kind: 'scm_tag', source: 'gh', conclusion: 'success' }] }]
        })
        expect(match([tagsOnly], 'web-v1.0.0', { source: { kind: 'scm_tag', source: 'gh' } })).toMatchObject({
            ok: true
        })
    })

    it('tells types apart by repository and workflow, not only by kind', () => {
        const fromRepo = (id: string, source: string) =>
            releaseType(id, {
                pattern: 'v*',
                detection: {
                    sources: [{ kind: 'ci_run', source, workflow: 'release.yml', conclusion: ['success'] }]
                }
            })
        const types = [fromRepo('web', 'web-repo'), fromRepo('api', 'api-repo')]
        const from = (source: string, workflow = 'release.yml') => ({
            kind: 'ci_run' as const,
            source,
            workflow
        })

        expect(match(types, 'v1.0.0', { source: from('api-repo') })).toMatchObject({
            ok: true,
            type: { id: 'api' }
        })
        expect(match(types, 'v1.0.0', { source: from('api-repo', 'nightly.yml') })).toMatchObject({
            reason: 'source_not_accepted'
        })
    })

    it('takes a failed build only from a source that lists failure among its conclusions', () => {
        const failures = releaseType('web', {
            detection: {
                sources: [
                    { kind: 'ci_run', source: 'gh', workflow: 'ci.yml', conclusion: ['success', 'failure'] }
                ]
            }
        })
        const failed = {
            kind: 'ci_run' as const,
            source: 'gh',
            workflow: 'ci.yml',
            conclusion: 'failure' as const
        }

        expect(
            match(
                [releaseType('web', { detection: { sources: [{ ...failed, conclusion: ['success'] }] } })],
                'web-v1.0.0',
                { source: failed }
            )
        ).toMatchObject({
            reason: 'source_not_accepted'
        })
        expect(match([failures], 'web-v1.0.0', { source: failed })).toMatchObject({ ok: true })
    })

    it('refuses a build from a branch the type does not take, when the branch is known', () => {
        const main = releaseType('web', { pattern: 'web-v*', branches: ['main', 'release/*'] })

        expect(match([main], 'web-v1.0.0', { branch: 'release/1.0' })).toMatchObject({ ok: true })
        expect(match([main], 'web-v1.0.0')).toMatchObject({ ok: true })
        expect(match([main], 'web-v1.0.0', { branch: 'feature/x' })).toEqual({
            ok: false,
            reason: 'branch_not_allowed',
            branch: 'feature/x',
            types: [{ type: 'web', branches: ['main', 'release/*'] }]
        })
    })

    it('refuses a tag two types take, rather than guess', () => {
        const any = releaseType('any', { pattern: '*' })

        expect(match([web, any], 'web-v1.0.0')).toEqual({
            ok: false,
            reason: 'ambiguous',
            types: ['web', 'any']
        })
        // Naming the type settles it.
        expect(match([web, any], 'web-v1.0.0', { typeId: 'web' })).toMatchObject({
            ok: true,
            type: { id: 'web' }
        })
    })

    it('says when the named type does not exist', () => {
        expect(match([web], 'web-v1.0.0', { typeId: 'webb' })).toEqual({
            ok: false,
            reason: 'unknown_type',
            typeId: 'webb'
        })
    })

    it('anchors a regex pattern to the whole tag', () => {
        const regex = releaseType('web', { syntax: 'regex', pattern: 'web-v[0-9.]+' })

        expect(match([regex], 'web-v1.0.0')).toMatchObject({ ok: true })
        expect(match([regex], 'xweb-v1.0.0')).toMatchObject({ ok: false })
        expect(match([regex], 'web-v1.0.0-hotfix')).toMatchObject({ ok: false })
    })

    it.each([
        ['longer than 255 characters', `v1.0.0${'x'.repeat(250)}`, /longer than 255/],
        ['with NUL', 'v1.0.0\u0000', /control/],
        ['with a newline', 'v1.0.0\nx', /control/],
        ['with a lone surrogate', 'v1.0.0\ud800', /broken Unicode/],
        ['blank', ' ', /spaces/],
        ['with a trailing space', 'v1.0.0 ', /spaces at its start or end/],
        ['empty', '', /empty/]
    ])('refuses a tag %s before any pattern runs', (what, tag, message) => {
        const fault = what.startsWith('longer') ? 'long' : /blank|space/.test(what) ? 'spaces' : 'unsafe'

        expect(match([releaseType('any', { pattern: '*' })], tag)).toEqual({
            ok: false,
            reason: 'invalid_tag',
            fault,
            message: expect.stringMatching(message)
        })
    })

    it('names a type whose pattern or version format cannot be used, instead of saying nothing matched', () => {
        const brokenTag = releaseType('tags', { syntax: 'regex', pattern: 'v(' })
        const brokenVersion = releaseType('versions', {
            pattern: 'r*',
            version: { scheme: 'regex', pattern: '(?P<major' }
        })
        const brokenCalver = releaseType('calver', {
            pattern: 'c*',
            version: { scheme: 'calver', calverFormat: 'MINORMICRO' }
        })

        expect(match([brokenTag], 'v1.0.0')).toMatchObject({
            reason: 'invalid_pattern',
            types: [{ type: 'tags' }]
        })
        expect(match([brokenVersion], 'r1')).toMatchObject({
            reason: 'invalid_pattern',
            types: [{ type: 'versions', part: 'version format' }]
        })
        expect(match([brokenCalver], 'c1.2')).toMatchObject({
            reason: 'invalid_pattern',
            types: [
                {
                    type: 'calver',
                    part: 'version format',
                    message: expect.stringMatching(/calverFormat/),
                    words: { id: expect.stringMatching(/^CFG-103\.calver_/) }
                }
            ]
        })
        // The broken type might have been the one: the tag is not handed to another type that matches.
        expect(match([brokenTag, web], 'web-v1.0.0')).toMatchObject({
            reason: 'invalid_pattern',
            types: [{ type: 'tags' }]
        })
        // A branch glob that cannot be read is reported the same way, not thrown.
        expect(
            match([releaseType('web', { branches: ['release/['] })], 'web-v1.0.0', { branch: 'main' })
        ).toMatchObject({ reason: 'invalid_pattern', types: [{ type: 'web', part: 'branches' }] })
        // A version pattern RE2 compiles but that has no group to read the version from.
        expect(
            match(
                [releaseType('groups', { pattern: 'g*', version: { scheme: 'regex', pattern: '(\\d+)' } })],
                'g1'
            )
        ).toMatchObject({
            reason: 'invalid_pattern',
            types: [
                {
                    type: 'groups',
                    part: 'version format',
                    message: expect.stringMatching(/named group/),
                    words: { id: 'release.version_group' }
                }
            ]
        })
    })

    it('throws a bug on rather than blaming the settings for it', () => {
        const broken = { ...web, matching: undefined } as unknown as ReleaseType

        expect(() => match([broken], 'web-v1.0.0')).toThrow(TypeError)
    })
})

describe('resolveFields', () => {
    const field = (def: Partial<ReleaseType['fields'][number]>) =>
        ({
            key: 'artifact',
            label: 'Artifact',
            type: 'text',
            required: false,
            default: null,
            showOnCard: true,
            showOnList: false,
            ...def
        }) as ReleaseType['fields'][number]

    it('reads fields.<key> by default, or the `from` path', () => {
        expect(
            resolveFields(
                [field({}), field({ key: 'runtime', label: 'Runtime', from: 'build.runtime' })],
                { fields: { artifact: 'app.aab' }, build: { runtime: '1.4' } },
                {}
            ).fields
        ).toEqual({ artifact: 'app.aab', runtime: '1.4' })
    })

    it('renders a default from the release when the payload has no value', () => {
        const resolved = resolveFields(
            [field({ default: '{{ release.version.major }}.{{ release.version.minor }}' })],
            {},
            { version: { major: 1, minor: 4 } }
        )

        expect(resolved.fields).toEqual({ artifact: '1.4' })
    })

    it('keeps going with a warning when a default cannot render', () => {
        const resolved = resolveFields([field({ default: '{{ release.tag | nope }}' })], {}, { tag: 'v1' })

        expect(resolved.fields).toEqual({})
        const [warning] = resolved.warnings
        const why = warning?.message.replace('default could not render: ', '')
        expect(resolved.warnings).toEqual([
            {
                field: 'artifact',
                message: `default could not render: ${why}`,
                words: { id: 'release.default_not_rendered', params: { why } }
            }
        ])
    })

    it('lists missing required fields', () => {
        expect(resolveFields([field({ required: true })], { fields: { artifact: '' } }, {}).missing).toEqual([
            'artifact'
        ])
    })

    it('does not read a path through the prototype', () => {
        expect(resolveFields([field({ from: 'constructor.name' })], {}, {}).fields).toEqual({})
    })

    it.each([
        ['url', { type: 'url' }, 'https://cdn.example.com/a', 'http://cdn.example.com/a'],
        ['number', { type: 'number' }, '42', 'many'],
        ['enum', { type: 'enum', options: ['internal', 'public'] }, 'public', 'secret'],
        ['image_ref', { type: 'image_ref' }, 'ghcr.io/acme/web:1.4.2', 'not an image'],
        [
            'image_ref pinned',
            { type: 'image_ref' },
            `ghcr.io/acme/web:1.4.2@sha256:${'a'.repeat(64)}`,
            'ghcr.io/acme/web'
        ],
        [
            'image_ref by digest',
            { type: 'image_ref' },
            `localhost:5000/web@sha256:${'b'.repeat(64)}`,
            'web:1.0@sha256:short'
        ],
        [
            'image_ref with double separators',
            { type: 'image_ref' },
            'Registry.Example-Host.com/team/my--service:1.0',
            'Team/app:1'
        ],
        ['image_ref with __', { type: 'image_ref' }, 'my_org__app:2', 'my_org___app:2'],
        ['image_ref with no registry', { type: 'image_ref' }, 'acme/web:v1.4.2', 'v1.4.2'],
        ['image_ref of a name alone', { type: 'image_ref' }, 'acme/web:v1', 'web-1.4.2'],
        [
            'image_ref in lowercase',
            { type: 'image_ref' },
            'registry.example.com/acme/web:v1.4.2',
            'registry.example.com/Acme/Web:v1.4.2'
        ],
        ['datetime', { type: 'datetime' }, '2026-12-08T10:00:00Z', '2026-12-08 10:00'],
        ['json', { type: 'json' }, { a: [1, 2] }, { big: 'x'.repeat(17 * 1024) }],
        ['text', { type: 'text' }, 'ok', { not: 'text' }],
        ['text without NUL', { type: 'text' }, 'two\nlines', 'a\u0000b'],
        ['json without NUL', { type: 'json' }, { a: 'x\\u0000' }, { a: ['x\u0000'] }],
        ['json keys without NUL', { type: 'json' }, { a: 1 }, { 'a\u0000': 1 }],
        ['text without broken Unicode', { type: 'text' }, 'ok \ud83d\ude80', 'app\ud800'],
        ['json without broken Unicode', { type: 'json' }, { a: '\ud83d\ude80' }, { a: ['\udc00x'] }],
        [
            'url without control characters',
            { type: 'url' },
            'https://cdn.example.com/a',
            'https://cdn.example.com/\u0000'
        ]
    ] as const)('checks %s values', (_, def, good, bad) => {
        const ok = resolveFields([field(def as never)], { fields: { artifact: good } }, {})
        const wrong = resolveFields([field(def as never)], { fields: { artifact: bad } }, {})

        expect(ok.issues).toEqual([])
        expect(ok.fields.artifact).toBeDefined()
        expect(wrong.issues).toEqual([
            expect.objectContaining({ field: 'artifact', message: expect.stringMatching(/^Artifact /) })
        ])
    })

    it('keeps a stored value the payload leaves out, before rendering a default', () => {
        const defs = [
            field({ default: '{{ release.tag }}' }),
            field({ key: 'size', label: 'Size', type: 'number' })
        ]

        expect(
            resolveFields(defs, { fields: { size: 2 } }, { tag: 'v2' }, { artifact: 'app.aab', size: 1 })
                .fields
        ).toEqual({
            artifact: 'app.aab',
            size: 2
        })
        expect(resolveFields(defs, {}, { tag: 'v2' }, {})).toMatchObject({
            fields: { artifact: 'v2' },
            given: []
        })
        expect(resolveFields(defs, { fields: { size: 2 } }, {}, { artifact: 'a' }).given).toEqual(['size'])
    })

    it('keeps a stored value as it is, even if the rules changed since', () => {
        const channel = field({
            key: 'channel',
            label: 'Channel',
            type: 'enum',
            options: ['internal', 'public']
        })

        expect(resolveFields([channel], {}, {}, { channel: 'beta' })).toMatchObject({
            fields: { channel: 'beta' },
            issues: []
        })
        // What the caller sends is still checked.
        expect(resolveFields([channel], { fields: { channel: 'beta' } }, {}, {}).issues).toHaveLength(1)
    })

    it('leaves out a default that does not fit, with a warning, instead of refusing', () => {
        const resolved = resolveFields(
            [field({ type: 'number', default: '{{ release.tag }}' })],
            {},
            { tag: 'v1' }
        )

        expect(resolved).toMatchObject({ fields: {}, issues: [], warnings: [{ field: 'artifact' }] })
    })

    it.each([
        ['long', { type: 'text' }, 'a'.repeat(2001), { max: 2000 }],
        ['unsafe', { type: 'text' }, 'a\u0001', undefined],
        ['url', { type: 'url' }, 'v1', undefined],
        ['number', { type: 'number' }, 'v1', undefined],
        [
            'enum',
            { type: 'enum', options: ['internal', 'public'] },
            'v1',
            { options: ['internal', 'public'] }
        ],
        ['image_ref', { type: 'image_ref' }, 'not an image', undefined],
        ['json_size', { type: 'json' }, 'a'.repeat(17_000), { kb: 16 }],
        ['json_unsafe', { type: 'json' }, 'a\u0000', undefined],
        ['datetime', { type: 'datetime' }, 'v1', undefined]
    ] as const)('names the warning of a default that is %s', (name, def, tag, params) => {
        const { warnings } = resolveFields(
            [field({ ...def, default: '{{ release.tag }}' } as Parameters<typeof field>[0])],
            {},
            { tag }
        )

        expect(warnings).toEqual([
            {
                field: 'artifact',
                message: expect.stringMatching(/^default must /),
                words: { id: `release.default_unfit.${name}`, ...(params && { params }) }
            }
        ])
    })

    it('warns about a field the type does not have', () => {
        expect(
            resolveFields(
                [field({}), field({ key: 'x', label: 'X', from: 'fields.renamed' })],
                {
                    fields: { artifact: 'a', renamed: 'r', artifcat: 'typo' }
                },
                {}
            ).warnings
        ).toEqual([
            {
                field: 'artifcat',
                message: 'artifcat is not a field of this release type and was ignored',
                words: { id: 'release.field_unknown', params: { field: 'artifcat' } }
            }
        ])
        expect(
            resolveFields(
                [field({ from: 'fields.docker.image' })],
                { fields: { docker: { image: 'x' } } },
                {}
            )
        ).toMatchObject({ fields: { artifact: 'x' }, warnings: [] })
    })

    it.each(['0x10', '0b11', '0o7', ' ', 'Infinity'])('refuses %j as a number', (text) => {
        expect(
            resolveFields([field({ type: 'number' })], { fields: { artifact: text } }, {}).issues
        ).toHaveLength(1)
    })

    it('refuses JSON nested deeper than 64 levels with an issue, not a crash', () => {
        let deep: unknown = []

        for (let level = 0; level < 6000; level += 1) {
            deep = [deep]
        }

        expect(resolveFields([field({ type: 'json' })], { fields: { artifact: deep } }, {}).issues).toEqual([
            {
                field: 'artifact',
                message: 'Artifact must be JSON nested at most 64 levels deep',
                words: { id: 'release.field_invalid.json_depth', params: { label: 'Artifact', depth: 64 } }
            }
        ])
    })

    it.each([
        ['text', { type: 'text' }, { a: 1 }],
        ['long', { type: 'text' }, 'x'.repeat(100_000)],
        ['unsafe', { type: 'text' }, 'a\u0000b'],
        ['url', { type: 'url' }, 'http://acme.test'],
        ['number', { type: 'number' }, 'ten'],
        ['enum', { type: 'enum', options: ['blue', 'green'] }, 'red'],
        ['image_ref', { type: 'image_ref' }, 'Not An Image'],
        ['json_size', { type: 'json' }, 'x'.repeat(100_000)],
        ['json_unsafe', { type: 'json' }, { a: '\u0000' }],
        ['datetime', { type: 'datetime' }, 'tomorrow']
    ] as const)('names why a %s value that was sent is refused', (variant, def, value) => {
        const { issues } = resolveFields(
            [field(def as Partial<ReleaseType['fields'][number]>)],
            { fields: { artifact: value } },
            {}
        )
        const [issue] = issues

        expect(issue?.words).toMatchObject({
            id: `release.field_invalid.${variant}`,
            params: { label: 'Artifact' }
        })
        expect(untold(issue ?? {})).toEqual([])
    })

    it('stores a time as one instant in one form', () => {
        const at = (text: string) =>
            resolveFields([field({ type: 'datetime' })], { fields: { artifact: text } }, {}).fields.artifact

        expect(at('2026-12-08T17:00:00+07:00')).toBe('2026-12-08T10:00:00.000Z')
        expect(at('2026-12-08T10:00:00Z')).toBe(at('2026-12-08T10:00:00.000Z'))
    })

    it('warns about a key with a dot in it that no path reads', () => {
        expect(
            resolveFields(
                [field({ from: 'fields.docker.image' })],
                { fields: { 'docker.image': 'reg/app:1' } },
                {}
            ).warnings
        ).toEqual([expect.objectContaining({ field: 'docker.image' })])
    })

    it('stores numbers as numbers', () => {
        expect(resolveFields([field({ type: 'number' })], { fields: { artifact: '42' } }, {}).fields).toEqual(
            { artifact: 42 }
        )
    })
})
