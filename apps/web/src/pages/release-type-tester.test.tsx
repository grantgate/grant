// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Tags tried on a release type (04 §8.2), with the answers of a scripted tester.
import type { Joined } from '@grantgate/words'
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TestedTag } from '../api.ts'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { coreAnswer } from '../tag-answer.fixtures.ts'
import { movedClock } from './conditions.fixtures.tsx'
import {
    asStored,
    draftAt,
    releaseAt,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type,
    waitInAct
} from './project-pages.fixtures.tsx'

scriptedPages()
movedClock()

// However a test ends: the next one reads English.
afterEach(async () => {
    await chooseLocale('en', false)
})

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const mobile = {
    id: 'mobile',
    name: 'Mobile',
    detection: { sources: [{ kind: 'api' }] },
    matching: { tagPattern: { value: 'mobile-v*' } }
}
const web = { ...mobile, id: 'web', name: 'Web app', matching: { tagPattern: { value: '*v*' } } }
const document_ = { ...starter, releaseTypes: [mobile, web] }

const version = { raw: '1.4.2', major: 1, minor: 4, patch: 2, prerelease: ['rc', '1'], build: [] }
const refused = (code: string, message = code) => ({ code, message })
/** What the server answers of a tag: each type takes what starts as its pattern here says. */
const judged = (tag: string): TestedTag => {
    const takes = { mobile: tag.startsWith('mobile-v'), web: /^\D*v\d/.test(tag) }
    const types = (['mobile', 'web'] as const).map((type) => ({
        type,
        version: takes[type] ? version : null,
        refusal: takes[type] ? null : refused('release.no_matching_type')
    }))

    return answered(tag, types)
}
/** What announcing comes to, from what each type makes of the tag by itself, as the server decides it. */
const answered = (tag: string, types: TestedTag['types']): TestedTag => {
    const takers = types.filter((each) => !each.refusal)
    const [one] = takers.length === 1 ? takers : []
    const why = takers.length > 1 ? 'release.ambiguous_type' : 'release.no_matching_type'

    return {
        tag,
        type: one?.type ?? null,
        version: one?.version ?? null,
        refusal: one ? null : refused(why),
        types
    }
}
/** As the server answers where `mobile` is the only type that may take the tag. */
const alone = (tag: string) =>
    answered(
        tag,
        judged(tag).types.map((each) =>
            each.type === 'web'
                ? { ...each, version: null, refusal: refused('release.no_matching_type') }
                : each
        )
    )
/** Asked about one type, the answer is what that type makes of the tag. */
const narrowed = (result: TestedTag, type: string): TestedTag => {
    const own = result.types.find((each) => each.type === type)
    if (!own) return result

    return { ...result, type: own.refusal ? null : type, version: own.version, refusal: own.refusal }
}
const results = (tags: string[], result: (tag: string) => TestedTag, type?: string, warning?: string) => {
    const read = tags.map((tag) => (type ? narrowed(result(tag), type) : result(tag)))

    return new Response(JSON.stringify({ ...(warning && { warning }), results: read }), {
        headers: { 'content-type': 'application/json' }
    })
}
const answers = (result: (tag: string) => TestedTag = judged, warning?: string) => {
    server.tagTest = (body) => results(body.tags, result, (body as { type?: string }).type, warning)
}
const problem = (status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/problem+json', ...headers }
    })

/** Answers as the server does of the document's types, by what announcing asks. */
const announcing = (document: unknown) => {
    const { releaseTypes } = asStored(document)
    server.tagTest = async (body) => {
        const results = await Promise.all(body.tags.map((tag) => coreAnswer(releaseTypes, tag)))
        return new Response(JSON.stringify({ results }), { headers: { 'content-type': 'application/json' } })
    }
}
/** Opens the page of `mobile` among types answered for as announcing has them. */
const among = async (...releaseTypes: object[]) => {
    announcing({ ...starter, releaseTypes })
    await open({ ...starter, releaseTypes })
}
const typedSaid = () => tester()?.querySelector('.tagtest__typed')?.textContent ?? ''
const releases = (...tags: Array<[string, string]>) => {
    server.releases = tags.map(([tag, type]) => releaseAt(tag, { type }))
}
/** Publishes the document as the server stores it, with every default written out. */
const publish = () => {
    server.published = {
        revisionId: 'r-0',
        number: 1,
        publishedAt: '2026-12-01T10:00:00.000Z',
        document: asStored(document_)
    }
}
const open = async (document: unknown = document_) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/release-types/mobile')
    await settle()
}

const main = () => window.document.querySelector('main') as HTMLElement
const tester = () => main().querySelector('.tagtest') as HTMLElement | null
const said = () => tester()?.textContent ?? ''
const rows = () =>
    [...(tester()?.querySelectorAll('tbody tr') ?? [])].map((row) =>
        [...row.querySelectorAll('th, td')].map((cell) => cell.textContent)
    )
const box = () => tester()?.querySelector('input') as HTMLInputElement
const tryTag = async (tag: string) => {
    await type(box(), tag)
    await act(async () => box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    await settle()
}
const asked = () =>
    sent('POST', '/release-types/test').map(
        (request) => request.body as { tags: string[]; config: string; source: { kind: string } }
    )

describe('the tag tester', () => {
    it('says of the latest releases which the type takes, with the version it reads', async () => {
        releases(['mobile-v2', 'mobile'], ['api-7', 'api'])
        answers(alone)
        await open()

        expect(asked()).toEqual([{ tags: ['mobile-v2', 'api-7'], config: 'draft', source: { kind: 'api' } }])
        expect(rows()).toEqual([
            ['mobile-v2', 'Yes', '1.4.2'],
            ['api-7', 'No', 'It does not match the tag pattern.']
        ])
        expect(said()).toContain('Mobile takes 1 of the last 2 releases.')
    })

    it('tries a typed tag, and says the version and what else takes it', async () => {
        answers()
        await open()
        expect(said()).toContain('No release in Grant yet')

        await tryTag('  mobile-v1.4.2 ')

        expect(asked().at(-1)?.tags).toEqual(['mobile-v1.4.2'])
        expect(said()).toContain('Refused')
        expect(said()).toContain('Web app also takes some of these tags, such as mobile-v1.4.2.')
        // Why it is refused, and not only that another takes it, which would read as if it went there.
        expect(said()).toContain('Web app also takes it, so it is refused when CI announces it.')
        expect(said()).not.toContain('Web app takes it.')

        await tryTag('v3')
        expect(said()).toContain('Not Mobile')
        expect(said()).toContain('Web app takes it.')
    })

    it('says the parts of the version where the type alone takes the tag', async () => {
        answers(alone)
        await open({ ...starter, releaseTypes: [mobile] })
        await tryTag('mobile-v1.4.2-rc.1')

        expect(said()).toContain('Mobile takes it')
        expect(said()).toContain('Version read: 1.4.2 · major 1 · minor 4 · patch 2 · prerelease rc.1')
    })

    it('says that the type takes a tag another type has a release of', async () => {
        releases(['mobile-v9', 'web'])
        answers(alone)
        await open({
            ...starter,
            releaseTypes: [mobile, { ...web, matching: { tagPattern: { value: 'w*' } } }]
        })

        expect(said()).toContain('This type takes mobile-v9, which is a release of Web app already.')
    })

    it('asks about a type only people make releases of as one made by hand', async () => {
        releases(['mobile-v2', 'mobile'])
        answers(judged, 'A release made by hand says no `conclusion`.')
        await open({
            ...starter,
            releaseTypes: [{ ...mobile, detection: { sources: [{ kind: 'manual' }] } }]
        })

        expect(asked()[0]?.source).toEqual({ kind: 'manual' })
        expect(said()).toContain('A release made by hand says no')
        // The form that makes one names its type, so another taking the tag refuses nothing.
        expect((asked()[0] as { type?: string }).type).toBe('mobile')
        expect(rows()).toEqual([['mobile-v2', 'Yes', '1.4.2']])
        expect(said()).not.toContain('Refused')
        expect(said()).toContain('Whoever creates a release by hand picks its type.')
    })

    it('tries the draft again once a change is saved, keeping the last answer until then', async () => {
        releases(['mobile-v2', 'mobile'])
        answers(alone)
        await open()
        const before = asked().length

        let answer = (_: Response) => {}
        server.tagTest = () => new Promise<Response>((resolve) => (answer = resolve))
        await type(main().querySelector('.ruleform input') as HTMLInputElement, 'Phones')
        await settle()
        expect(said()).toContain('Tags are tried once the draft is saved.')
        await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 1500)))
        await settle()

        // Asked and not answered yet: what was answered stays, and says that it is being asked again.
        expect(asked()).toHaveLength(before + 1)
        expect(said()).toContain('Trying the tags…')
        expect(rows()).toEqual([['mobile-v2', 'Yes', '1.4.2']])

        await act(async () => answer(results(['mobile-v2'], alone)))
        await settle()
        expect(said()).not.toContain('Trying the tags…')
        expect(said()).toContain('Phones takes 1 of the last 1 release.')
    })

    it('tries what is published where there is no draft', async () => {
        releases(['mobile-v2', 'mobile'])
        answers()
        publish()
        await render('/projects/web/configure/release-types/mobile')
        await settle()

        expect(asked()[0]?.config).toBe('published')
    })

    it('says that the draft has errors, with the first', async () => {
        releases(['mobile-v2', 'mobile'])
        server.tagTest = () =>
            problem(422, {
                code: 'config.invalid',
                detail: 'The draft cannot be read.',
                errors: [{ code: 'CFG-102', message: 'Give the action a label' }]
            })
        await open()

        expect(said()).toContain('Tags cannot be tried while the draft has errors')
        expect(said()).toContain('Give the action a label')
    })

    it('says a refusal for asking too often, and tries again when asked to', async () => {
        releases(['mobile-v2', 'mobile'])
        server.tagTest = () =>
            problem(
                429,
                { code: 'rate_limited', detail: 'You can send up to 30 tag tests per minute.' },
                { 'retry-after': '60' }
            )
        await open()

        expect(asked()).toHaveLength(1)
        expect(said()).toContain('You can send up to 30 tag tests per minute.')

        answers()
        await act(async () =>
            [...(tester()?.querySelectorAll('button') ?? [])]
                .find((b) => b.textContent === 'Try again')
                ?.click()
        )
        await settle()
        expect(rows()).toHaveLength(1)
    })

    const on = (type: typeof mobile, ...branches: string[]) => ({
        ...type,
        matching: { ...type.matching, branches }
    })
    const decides = 'The test does not know the branch a build is from, and here that decides.'

    it('says which branches give it to which, where two types are told apart by theirs', async () => {
        releases(['mobile-v2.0.0', 'mobile'])
        await among(on(mobile, 'main', 'develop'), on(web, 'release/*'))
        await tryTag('mobile-v3.0.0')

        expect(said()).not.toContain('Refused')
        expect(typedSaid()).toContain('Depends on the branch')
        expect(typedSaid()).toContain(
            `${decides} Mobile takes it from main and develop. Web app takes it from release/*. A branch that both lists match is refused. With no branch named, an announcement is refused.`
        )
        // Said once: the sentences above name the branches.
        expect(said()).not.toContain('Mobile takes only builds from')
        expect(said()).toContain('Web app also takes some of these tags, such as mobile-v3.0.0.')
        expect(said().split('Mobile takes it from main and develop.')).toHaveLength(2)
        expect(rows()).toEqual([['mobile-v2.0.0', 'Depends on the branch', '2.0.0']])
        expect(said()).toContain('Mobile takes 0 of the last 1 release. 1 more depends on the branch.')
    })

    const elsewhere = (name: string) =>
        `${name} takes it from any other branch. From main, or with no branch named, an announcement is refused.`

    it('gives the type for any branch what the one for some does not list', async () => {
        await among(mobile, on(web, 'main'))
        await tryTag('mobile-v3.0.0')

        expect(typedSaid()).toContain('Depends on the branch')
        expect(typedSaid()).toContain(elsewhere('Mobile'))
    })

    it('never gives the one for some branches a tag that one for any branch takes too', async () => {
        releases(['mobile-v2.0.0', 'mobile'])
        await among(on(mobile, 'main'), web)

        expect(rows()).toEqual([['mobile-v2.0.0', 'No', elsewhere('Web app')]])
        expect(said()).toContain('Mobile takes 0 of the last 1 release.')
        expect(said()).not.toContain('depends on the branch.')
        // With no tag typed, the warning is where who has it from where is said.
        expect(said()).toContain(
            `Web app also takes some of these tags, such as mobile-v2.0.0. ${elsewhere('Web app')}`
        )
        await tryTag('mobile-v3.0.0')
        expect(typedSaid()).toContain('Not Mobile')
        expect(typedSaid()).toContain(elsewhere('Web app'))
    })

    it('matches a branch written with a space around it to none, as announcing does', async () => {
        await among(on(mobile, 'main '), web)
        await tryTag('mobile-v3.0.0')

        expect(typedSaid()).toContain('Not Mobile')
        expect(typedSaid()).toContain(
            'Web app takes it from any other branch. With no branch named, an announcement is refused.'
        )
    })

    it('refuses what two types with the same branches take', async () => {
        releases(['mobile-v2.0.0', 'mobile'])
        await among(on(mobile, 'main'), on(web, 'main'))
        await tryTag('mobile-v3.0.0')

        expect(typedSaid()).toContain('Refused')
        expect(typedSaid()).toContain('Web app also takes it, so it is refused when CI announces it.')
        expect(said()).not.toContain('Depends on the branch')
    })

    it('says why a type does not take a tag that the branch decides between two others', async () => {
        releases(['v1.0.0', 'web'], ['mobile-v1.0.0', 'mobile'])
        const other = { ...on(web, 'release/*'), id: 'other', name: 'Other' }
        const narrow = { ...on(web, 'main'), matching: { tagPattern: { value: 'v*' }, branches: ['main'] } }
        await among(mobile, narrow, { ...other, matching: { ...narrow.matching, branches: ['release/*'] } })
        await tryTag('v2.0.0')

        expect(typedSaid()).toContain('Not Mobile')
        expect(typedSaid()).toContain('It does not match the tag pattern.')
        expect(said()).not.toContain('Depends on the branch')
        expect(rows()[0]).toEqual(['v1.0.0', 'No', 'It does not match the tag pattern.'])
        expect(said()).not.toContain('more depend')
    })

    it.each([[[]], [['main']]])(
        'does not say that two types take a tag they tie for, where this one does not, on %j',
        async (branches) => {
            const tied = (id: string) => ({
                ...web,
                id,
                name: id,
                matching: { tagPattern: { value: 'v*' }, ...(branches.length > 0 && { branches }) }
            })
            await among(mobile, tied('web'), tied('api'))
            await tryTag('v1.0.0')

            expect(typedSaid()).toContain('Refused')
            expect(typedSaid()).toContain('matches more than one release type')
            expect(typedSaid()).toContain('It does not match the tag pattern.')
            expect(typedSaid()).not.toContain('take it')
        }
    )

    it('says who has a release’s tag from where, beside a typed tag that two others share', async () => {
        releases(['mobile-v1.0.0', 'mobile'])
        const other = { ...web, id: 'other', name: 'Other', matching: { tagPattern: { value: 'v*' } } }
        await among(mobile, on(web, 'main'), on(other, 'release/*'))
        await tryTag('v2.0.0')

        expect(typedSaid()).toContain('Web app takes it from main.')
        expect(said()).toContain(
            `Web app also takes some of these tags, such as mobile-v1.0.0. ${elsewhere('Mobile')}`
        )
    })

    it('warns first of a tag that is refused whatever the branch is', async () => {
        releases(['mobile-v1.0.0', 'mobile'], ['hot-v1.0.0', 'mobile'])
        const named = (id: string, value: string, ...branches: string[]) => ({
            ...mobile,
            id,
            name: id,
            matching: { tagPattern: { value }, branches }
        })
        await among(
            { ...named('mobile', '*v*', 'main') },
            named('web', 'mobile-*', 'release/*'),
            named('hot', 'hot-*'),
            named('fix', 'hot-*')
        )

        expect(said()).toContain('hot and fix also take some of these tags, such as hot-v1.0.0.')
        expect(said()).toContain('is refused when CI announces it.')
    })

    it('says of a type that names branches that the test does not know the branch', async () => {
        releases(['mobile-v2', 'mobile'])
        answers(alone)
        await open({
            ...starter,
            releaseTypes: [{ ...mobile, matching: { ...mobile.matching, branches: ['main', 'release/*'] } }]
        })

        expect(rows()).toEqual([['mobile-v2', 'Yes', '1.4.2']])
        expect(said()).toContain('Mobile takes only builds from main and release/*.')
    })

    it('does not say a tag is taken where the answer refuses it for another reason', async () => {
        releases(['mobile-v2', 'mobile'])
        const message = 'Release type web has a tag pattern that cannot be used.'
        answers((tag) => ({
            ...alone(tag),
            type: null,
            version: null,
            refusal: refused('release.invalid_pattern', message)
        }))
        await open()
        await tryTag('mobile-v3')

        expect(said()).toContain('Refused')
        expect(said()).not.toContain('Mobile takes it')
        expect(said()).toContain('Mobile takes 0 of the last 1 release.')
        expect(rows()).toEqual([['mobile-v2', 'No', message]])
        expect(typedSaid()).toContain(message)

        // One this type refuses as well: the broken one is still what announcing says.
        await tryTag('api-7')
        expect(typedSaid()).toContain('Refused')
        expect(typedSaid()).toContain(message)
    })

    it.each([[['web', 'mobile']], [['mobile', 'web']]])(
        'does not warn of a tag this type has a release of beside another, listed as %j',
        async (types) => {
            releases(...types.map((each): [string, string] => ['mobile-v9', each]))
            answers(alone)
            await open()

            expect(rows()).toHaveLength(1)
            expect(said()).not.toContain('which is a release of')
        }
    )

    const tagged = (count: number) =>
        Array.from({ length: count }, (_, at): [string, string] => [`mobile-v${at}`, 'mobile'])

    it('leaves out a tag longer than the server reads', async () => {
        releases([`mobile-v${'9'.repeat(1100)}`, 'mobile'], ...tagged(3))
        answers(alone)
        await open()

        expect(asked()[0]?.tags).toEqual(['mobile-v0', 'mobile-v1', 'mobile-v2'])
    })

    it('asks of no more than fifty tags, a typed one that is not listed among them', async () => {
        releases(...tagged(50))
        answers(alone)
        await open()
        expect(asked()[0]?.tags).toHaveLength(50)

        // One that is listed takes no place of its own.
        await tryTag('mobile-v49')
        expect(said()).toContain('of the last 50 releases')
        await tryTag('mobile-v777')
        expect(asked().at(-1)?.tags).toHaveLength(50)
        expect(asked().at(-1)?.tags[0]).toBe('mobile-v777')
        expect(said()).toContain('of the last 49 releases')
    })

    it('waits out a short wait the server asks for, and then has the answer', async () => {
        releases(['mobile-v2', 'mobile'])
        let tries = 0
        server.tagTest = (body) => {
            tries += 1
            return tries === 1
                ? problem(
                      429,
                      { code: 'rate_limited', detail: 'One test at a time.' },
                      { 'retry-after': '4' }
                  )
                : results(body.tags, alone)
        }
        await open()
        // Not asked again before the time the server gave.
        expect(tries).toBe(1)
        await waitInAct(() => vi.advanceTimersByTimeAsync(4500))
        await settle()

        expect(tries).toBe(2)
        expect(rows()).toEqual([['mobile-v2', 'Yes', '1.4.2']])
        expect(said()).not.toContain('One test at a time.')
    })

    it('shows the first releases until all are asked for', async () => {
        releases(...Array.from({ length: 10 }, (_, at): [string, string] => [`mobile-v${at}`, 'mobile']))
        answers()
        await open()

        expect(rows()).toHaveLength(8)
        await act(async () =>
            [...(tester()?.querySelectorAll('button') ?? [])]
                .find((b) => b.textContent === 'Show all 10')
                ?.click()
        )
        expect(rows()).toHaveLength(10)
    })

    it('is not there for who may not configure', async () => {
        server.permissions = []
        publish()
        await render('/projects/web/configure/release-types/mobile')
        await settle()

        expect(tester()).toBeNull()
        expect(asked()).toEqual([])
    })

    it('says why a type cannot be used in Thai, in the words the answer names', async () => {
        await chooseLocale('th', false)
        releases(['mobile-v2', 'mobile'])
        const message = 'The tag pattern of release type web cannot be used: `(` is not a valid RE2 regex'
        const words: Joined = {
            message: [
                { id: 'release.unusable_part', params: { part: 'tag', type: 'web' } },
                { id: 'EXP-130.regex', params: { pattern: '(' } }
            ]
        }
        const refusal = { ...refused('release.invalid_pattern', message), words }
        answers((tag) => ({ ...alone(tag), type: null, version: null, refusal }))
        await open()
        await tryTag('mobile-v3')

        const thai = 'tag pattern ของ Release type web ใช้ไม่ได้: `(` ไม่ใช่ regex ของ RE2 ที่ถูกต้อง'
        expect(typedSaid()).toContain(thai)
        expect(said()).not.toContain('cannot be used')
        await chooseLocale('en', false)
    })

    it("says in Thai why this type's own settings cannot judge a tag", async () => {
        await chooseLocale('th', false)
        releases(['mobile-v2', 'mobile'])
        const message = 'The tag pattern of release type mobile cannot be used: `(` is not a valid RE2 regex'
        const words: Joined = {
            message: [
                { id: 'release.unusable_part', params: { part: 'tag', type: 'mobile' } },
                { id: 'EXP-130.regex', params: { pattern: '(' } }
            ]
        }
        const refusal = { ...refused('release.invalid_pattern', message), words }
        answers((tag) =>
            answered(
                tag,
                alone(tag).types.map((each) =>
                    each.type === 'mobile' ? { ...each, version: null, refusal } : each
                )
            )
        )
        await open()
        await tryTag('mobile-v3')

        expect(typedSaid()).toContain('tag pattern ของ Release type mobile ใช้ไม่ได้: `(` ไม่ใช่ regex')
        expect(typedSaid()).not.toContain('cannot be used')
        await chooseLocale('en', false)
    })

    it('says the first error of a draft that cannot be tried in Thai', async () => {
        await chooseLocale('th', false)
        releases(['mobile-v2', 'mobile'])
        const first = {
            code: 'CFG-102',
            message: 'Missing required field',
            words: { id: 'CFG-102.required' }
        }
        server.tagTest = () => problem(422, { code: 'config.invalid', detail: 'No.', errors: [first] })
        await open()

        expect(said()).toContain('ยังไม่ได้ใส่ค่าที่ต้องมี')
        expect(said()).not.toContain(first.message)
    })

    it("says why a published configuration cannot be read, the server's reasons marked as English", async () => {
        await chooseLocale('th', false)
        releases(['mobile-v2', 'mobile'])
        const why = 'schemaVersion 9 is newer than this server supports (1)'
        const detail = `This Grant cannot read the published configuration of project web (schemaVersion 9): ${why}`
        server.tagTest = () =>
            problem(409, {
                code: 'config.unreadable',
                detail,
                hint: 'Upgrade Grant.',
                words: { id: 'config.unreadable.published', params: { project: 'web', version: 9, why } }
            })
        await open()

        const quoted = [...main().querySelectorAll('[lang="en"]')].find((each) => each.textContent === why)
        expect(quoted?.parentElement?.textContent).toContain(`(schemaVersion 9) ไม่ได้: ${why}`)
        expect(main().textContent).toContain('ให้อัปเกรด Grant')
        expect(main().textContent).not.toContain(detail)
        await chooseLocale('en', false)
    })

    const conclusion: Joined = {
        message: [{ id: 'release.tag_test.conclusion', params: { sender: 'api' } }]
    }
    it.each([
        [conclusion, 'การแจ้ง Release ไม่ได้บอก `conclusion`', null],
        [undefined, 'No sender says a conclusion.', 'en']
    ])(
        'says in Thai what the source asked about cannot send, else as English',
        async (words, shown, lang) => {
            await chooseLocale('th', false)
            releases(['mobile-v2', 'mobile'])
            server.tagTest = (body) =>
                new Response(
                    JSON.stringify({
                        warning: 'No sender says a conclusion.',
                        ...(words && { warningWords: words }),
                        results: body.tags.map(alone)
                    }),
                    { headers: { 'content-type': 'application/json' } }
                )
            await open()

            const warning = [...main().querySelectorAll('.tagtest p.soft')].find((each) =>
                each.textContent?.includes(shown)
            )
            expect(warning).toBeDefined()
            expect(warning?.querySelector('[lang]')?.getAttribute('lang') ?? null).toBe(lang)
            await chooseLocale('en', false)
        }
    )

    it('is said in Thai', async () => {
        await chooseLocale('th', false)
        releases(['mobile-v2', 'mobile'])
        answers(alone)
        await open()

        expect(said()).toContain('ลอง Tag')
        expect(said()).toContain('Mobile รับ 1 จาก 1 Release ล่าสุด')
        await chooseLocale('en', false)
    })
})
