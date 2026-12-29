// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Tags tried on a release type (04 §8.2), with the answers of a scripted tester.
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { TestedTag } from '../api.ts'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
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
const typedSaid = () => tester()?.querySelector('.tagtest__typed')?.textContent ?? ''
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

    it('tries a typed tag, and says whether the type takes it', async () => {
        answers(alone)
        await open()
        expect(said()).toContain('No release in Grant yet')

        await tryTag('  mobile-v1.4.2 ')

        expect(asked().at(-1)?.tags).toEqual(['mobile-v1.4.2'])
        expect(typedSaid()).toContain('Mobile takes it')

        await tryTag('v3')
        expect(typedSaid()).toContain('Not Mobile')
        expect(typedSaid()).toContain('It does not match the tag pattern.')
    })

    it('says the parts of the version where the type alone takes the tag', async () => {
        answers(alone)
        await open({ ...starter, releaseTypes: [mobile] })
        await tryTag('mobile-v1.4.2-rc.1')

        expect(said()).toContain('Mobile takes it')
        expect(said()).toContain('Version read: 1.4.2 · major 1 · minor 4 · patch 2 · prerelease rc.1')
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
