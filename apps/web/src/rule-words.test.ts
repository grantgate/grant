// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
import { describe, expect, it } from 'vitest'
import { failingNote, ruleSentence, sourceWord, unsaidWords } from './rule-words.ts'

const document = {
    releaseTypes: [
        { id: 'mobile', name: 'Mobile' },
        { id: 'web', name: 'Web' }
    ],
    environments: [{ id: 'production', name: 'Production' }],
    actions: [
        { id: 'native', label: 'Build native' },
        { id: 'ota', label: 'Publish update' },
        { id: 'back', label: 'Roll back' }
    ]
}
const said = (rule: object) =>
    ruleSentence(document, rule)
        .map((part) => (typeof part === 'string' ? part : 'name' in part ? part.name : `[${part.code}]`))
        .join('')
const rule = (when: string, then: object = { recommend: 'native' }, appliesTo?: object) => ({
    when,
    then,
    appliesTo
})

describe('a rule said in words', () => {
    it('says what a row asks, with what the document calls things', () => {
        expect(said(rule('release.version.patch == 0 && release.type == "mobile"'))).toBe(
            'When patch is 0 and the release type is Mobile, recommend Build native.'
        )
        expect(said(rule('release.type in ["mobile", "web", "gone"]'))).toBe(
            'When the release type is one of (Mobile, Web or gone), recommend Build native.'
        )
        expect(said(rule('release.type in ["mobile", "web"] || release.version.major == 2'))).toBe(
            'When the release type is one of (Mobile or Web) or major is 2, recommend Build native.'
        )
        expect(said(rule('!(release.type in ["mobile"])'))).toBe(
            'When the release type is not one of Mobile, recommend Build native.'
        )
        expect(
            said(rule('release.commit.branch != null && release.commit.branch.startsWith("release/")'))
        ).toBe('When the branch starts with “release/”, recommend Build native.')
        expect(
            said(rule('environment != null && environment.id == "production" && !environment.protected'))
        ).toBe(
            'When the environment is Production and the environment is not protected, recommend Build native.'
        )
    })

    it('keeps a group together', () => {
        expect(
            said(rule('release.version.patch == 0 && (release.type == "web" || release.version.major == 2)'))
        ).toBe('When patch is 0 and (the release type is Web or major is 2), recommend Build native.')
    })

    it('says where the rule applies before what it asks', () => {
        const where = { releaseTypes: ['mobile'], environments: ['production'] }

        expect(said(rule('true', { recommend: 'native' }, where))).toBe(
            'On Mobile releases in Production, recommend Build native.'
        )
        expect(said(rule('true', { recommend: 'native' }, { environments: ['production'] }))).toBe(
            'On every release in Production, recommend Build native.'
        )
        expect(said(rule('release.version.patch == 1', { recommend: 'ota' }, where))).toBe(
            'On Mobile releases in Production, when patch is 1, recommend Publish update.'
        )
        expect(
            said(
                rule(
                    'release.version.patch == 0 || release.version.major == 2',
                    { recommend: 'ota' },
                    { environments: ['production'] }
                )
            )
        ).toBe('In Production, when patch is 0 or major is 2, recommend Publish update.')
        expect(said(rule('size(release.authors) > 1', { recommend: 'ota' }, where))).toBe(
            'On Mobile releases in Production, when [size(release.authors) > 1], recommend Publish update.'
        )
        expect(said(rule('', { recommend: 'ota' }, { releaseTypes: ['web'] }))).toBe(
            'On Web releases, with no condition yet, recommend Publish update.'
        )
        expect(said(rule('true'))).toBe('On every release, recommend Build native.')
    })

    it('says every outcome, with the id of an action that is not there', () => {
        expect(
            said(
                rule('true', {
                    recommend: 'native',
                    warn: ['ota', 'back'],
                    disable: ['gone'],
                    hide: ['ota'],
                    requireApproval: ['back']
                })
            )
        ).toBe(
            'On every release, recommend Build native, warn on Publish update and Roll back, hold back gone, hide Publish update and require approval for Roll back.'
        )
        expect(said(rule('true', {}))).toBe('On every release, do nothing yet.')
    })

    it('shows the condition as written where it has no rows', () => {
        expect(said(rule('size(release.authors) > 1 // a team', { warn: ['ota'] }))).toBe(
            'When [size(release.authors) > 1 // a team], warn on Publish update.'
        )
    })

    it('tells the name of an action from the words around it', () => {
        expect(ruleSentence(document, rule('true', { recommend: 'native', warn: ['ota', 'back'] }))).toEqual([
            'On every release, ',
            'recommend ',
            { name: 'Build native' },
            ' and ',
            'warn on ',
            { name: 'Publish update' },
            ' and ',
            { name: 'Roll back' },
            '.'
        ])
    })

    it('does not read a condition not written yet as every release', () => {
        expect(said(rule(''))).toBe('With no condition yet, recommend Build native.')
        expect(said({})).toBe('With no condition yet, do nothing yet.')
    })

    it('says that it cannot be read where something is written another way', () => {
        const cannot = (what: string) =>
            `${what} cannot be read. Correct it in the JSON of the configuration.`
        const then = { recommend: 'native' }

        for (const when of [true, 1, null, ['true']]) {
            expect(said({ when, then })).toBe(cannot('Its condition'))
        }
        for (const appliesTo of [
            'mobile',
            ['mobile'],
            null,
            { releaseTypes: 'mobile' },
            { environments: [1] }
        ]) {
            expect(said({ when: 'true', then, appliesTo })).toBe(cannot('Where it applies'))
        }
        for (const does of ['native', { recommend: ['native'] }, { warn: 'ota' }]) {
            expect(said({ when: 'true', then: does })).toBe(cannot('What it does'))
        }
    })
})

describe('a word for what the configuration or an answer holds', () => {
    it('names a source it does not know, whatever its text is', () => {
        expect(sourceWord('manual')).toBe('a person')
        for (const source of ['constructor', 'toString', '__proto__', 'other']) {
            expect(sourceWord(source)).toBe(`“${source}”`)
        }
    })

    it('says why there is no answer, with the detail where there is one', () => {
        expect(unsaidWords({ kind: 'configUnreadable' })).toContain('cannot be read. Correct the errors')
        expect(unsaidWords({ kind: 'configUnreadable', detail: 'A name is missing.' })).toContain(
            'cannot be read. A name is missing. Correct the errors'
        )
    })
})

describe('where a value is missing', () => {
    const also = (when: string, then: object = { disable: ['native'] }) =>
        failingNote(rule(when, then), document)

    it('says that what holds a button back applies there too', () => {
        expect(also('release.version.major > 2')).toBe(
            'Also where there is no version: the condition cannot be judged there.'
        )
        expect(also('release.version.major > 2', { hide: ['native'] })).toBe(
            'Also where there is no version: the condition cannot be judged there. What it hides is shown there, and held back.'
        )
        for (const outcome of ['warn', 'requireApproval']) {
            expect(also('release.commit.branch.startsWith("release/")', { [outcome]: ['native'] })).toBe(
                'Also where there is no branch: the condition cannot be judged there.'
            )
        }
        expect(also('release.version.major > 2 || release.version.minor < 1 || environment.protected')).toBe(
            'Also where there is no version or environment: the condition cannot be judged there.'
        )
    })

    it('says nothing of a rule that only recommends, nor of a row that is tested first', () => {
        expect(also('release.version.major > 2', { recommend: 'native' })).toBeUndefined()
        expect(also('release.version.major > 2', { recommend: 'native', warn: [] })).toBeUndefined()
        expect(also('release.version.major != null && release.version.major > 2')).toBeUndefined()
        // Equality says no where there is nothing to read: the condition does not fail.
        expect(also('release.version.major == 2')).toBeUndefined()
        expect(also('release.type == "web"')).toBeUndefined()
        expect(also('size(release.authors) > 1')).toBeUndefined()
    })
})
