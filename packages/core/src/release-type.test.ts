// SPDX-License-Identifier: Apache-2.0
import type { ReleaseType } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { matchReleaseType, resolveFields } from './release-type.ts'
import { releaseType } from './releases.fixtures.ts'

describe('matchReleaseType', () => {
    const web = releaseType('web', { pattern: 'web-v*' })
    const mobile = releaseType('mobile', { pattern: 'mobile-v*' })

    it('takes the one type whose pattern matches and whose version parses', () => {
        const match = matchReleaseType([web, mobile], 'mobile-v1.4.2', 'api')

        expect(match).toMatchObject({ ok: true, type: { id: 'mobile' }, version: { raw: '1.4.2' } })
    })

    it('lists the expected patterns when nothing matches (03 §7.3)', () => {
        expect(matchReleaseType([web, mobile], 'desktop-v1.0.0', 'api')).toEqual({
            ok: false,
            reason: 'no_match',
            expected: [
                { type: 'web', pattern: 'web-v*' },
                { type: 'mobile', pattern: 'mobile-v*' }
            ]
        })
    })

    it('does not match a tag whose version does not parse', () => {
        expect(matchReleaseType([web], 'web-vnext', 'api')).toMatchObject({ ok: false, reason: 'no_match' })
    })

    it('only considers types that take releases from the source', () => {
        const tagsOnly = releaseType('web', {
            detection: { sources: [{ kind: 'scm_tag', source: 'gh', conclusion: ['success'] }] }
        })

        expect(matchReleaseType([tagsOnly], 'web-v1.0.0', 'api')).toEqual({
            ok: false,
            reason: 'no_match',
            expected: []
        })
        expect(matchReleaseType([tagsOnly], 'web-v1.0.0', 'scm_tag')).toMatchObject({ ok: true })
    })

    it('refuses a tag two types take, rather than guess', () => {
        const any = releaseType('any', { pattern: '*' })

        expect(matchReleaseType([web, any], 'web-v1.0.0', 'api')).toEqual({
            ok: false,
            reason: 'ambiguous',
            types: ['web', 'any']
        })
        // Naming the type settles it.
        expect(matchReleaseType([web, any], 'web-v1.0.0', 'api', 'web')).toMatchObject({
            ok: true,
            type: { id: 'web' }
        })
    })

    it('anchors a regex pattern to the whole tag', () => {
        const regex = releaseType('web', { syntax: 'regex', pattern: 'web-v[0-9.]+' })

        expect(matchReleaseType([regex], 'web-v1.0.0', 'api')).toMatchObject({ ok: true })
        expect(matchReleaseType([regex], 'xweb-v1.0.0', 'api')).toMatchObject({ ok: false })
        expect(matchReleaseType([regex], 'web-v1.0.0-hotfix', 'api')).toMatchObject({ ok: false })
    })

    it('refuses a tag longer than 255 characters before any pattern runs', () => {
        expect(
            matchReleaseType([releaseType('any', { pattern: '*' })], `v1.0.0${'x'.repeat(250)}`, 'api')
        ).toMatchObject({
            ok: false
        })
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
        expect(resolved.warnings).toEqual([expect.objectContaining({ field: 'artifact' })])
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
        ['datetime', { type: 'datetime' }, '2026-12-08T10:00:00Z', '2026-12-08 10:00'],
        ['json', { type: 'json' }, { a: [1, 2] }, { big: 'x'.repeat(17 * 1024) }],
        ['text', { type: 'text' }, 'ok', { not: 'text' }]
    ] as const)('checks %s values', (_, def, good, bad) => {
        const ok = resolveFields([field(def as never)], { fields: { artifact: good } }, {})
        const wrong = resolveFields([field(def as never)], { fields: { artifact: bad } }, {})

        expect(ok.issues).toEqual([])
        expect(ok.fields.artifact).toBeDefined()
        expect(wrong.issues).toEqual([
            expect.objectContaining({ field: 'artifact', message: expect.stringMatching(/^Artifact /) })
        ])
    })

    it('stores numbers as numbers', () => {
        expect(resolveFields([field({ type: 'number' })], { fields: { artifact: '42' } }, {}).fields).toEqual(
            { artifact: 42 }
        )
    })
})
